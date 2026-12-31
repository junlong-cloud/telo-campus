import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import {
  extractOfficialSpreadsheetLinksFromHtml,
  inferCollegeLevel,
  isSchoolInProvince,
  parseEnrollmentWorkbookBuffer,
  parseOfficialCollegeData
} from './official-college-parser.js';

function makeXlsxBuffer(rows: unknown[][], sheetName = 'Sheet1'): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

test('extractOfficialSpreadsheetLinksFromHtml resolves relative .xls/.xlsx/.csv links and deduplicates', () => {
  const html = `
    <html><body>
      <a href="/Floadup/file/20250719/plan2025.xls">山东省2025年普通类常规批第1次志愿投档情况表.xls</a>
      <a href="/Floadup/file/20250719/plan2025.xls">重复链接</a>
      <a href="./files/bk_2024.xlsx?v=1">2024年招生计划表</a>
      <a href="/news/page.html">普通网页</a>
    </body></html>
  `;
  const links = extractOfficialSpreadsheetLinksFromHtml(html, 'https://www.sdzk.cn/NewsInfo.aspx?NewsID=6996');
  assert.equal(links.length, 2);
  assert.equal(links[0]!.url, 'https://www.sdzk.cn/Floadup/file/20250719/plan2025.xls');
  assert.equal(links[0]!.ext, 'xls');
  assert.equal(links[1]!.url, 'https://www.sdzk.cn/files/bk_2024.xlsx?v=1');
  assert.equal(links[1]!.ext, 'xlsx');
});

test('parseEnrollmentWorkbookBuffer handles SDZK single-year regular, shifted 2026 batch-2, spring & multi-year wide tables', () => {
  // 1) SDZK 2025 Batch 1 (4-col with 投档计划数)
  const buf2025 = makeXlsxBuffer([
    ['山东省2025年普通类常规批第1次志愿投档情况表', '', '', ''],
    ['专业代号及名称', '院校代号及名称', '投档计划数', '最低位次'],
    ['37服装设计与工程', 'A448德州学院', 81, 179579],
    ['A4服装设计与工程', 'A908山东工艺美术学院', 60, 184399],
    ['7J服装设计与工程(地方专项计划)', 'B065青岛大学', 10, 147598],
    ['77服装设计与工程', 'C332烟台南山学院', 16, 210636],
    ['0Y服装工程技术', 'F203河北科技工程职业技术大学', 3, 180861],
    ['11服装与服饰设计', 'A453泰山学院', 40, 190000]
  ]);
  const res2025 = parseEnrollmentWorkbookBuffer(buf2025, '2025常规批1次.xlsx', {
    majorKeywords: ['服装设计与工程', '服装工程技术'],
    excludeKeywords: ['服装与服饰设计'],
    targetProvince: '山东省',
    vocationalMajorNames: ['服装工程技术']
  });
  assert.equal(res2025.detectedYear, 2025);
  assert.equal(res2025.hasPlanColumn, true);
  assert.equal(res2025.matchedRows.length, 5, 'must exclude 服装与服饰设计 and match all 5 valid rows');
  const dz = res2025.matchedRows.find((r) => r.schoolName === '德州学院');
  assert.ok(dz && dz.planCount === 81 && dz.inTargetProvince && dz.level === '普通本科');
  const qd = res2025.matchedRows.find((r) => r.schoolName === '青岛大学');
  assert.ok(qd && qd.planCount === 10 && qd.planNote === '地方专项计划' && qd.inTargetProvince);
  const hb = res2025.matchedRows.find((r) => r.schoolName === '河北科技工程职业技术大学');
  assert.ok(hb && hb.planCount === 3 && !hb.inTargetProvince && hb.level === '职业本科');

  // 2) SDZK 2026 Batch 2 shifted columns (col 0 = 层次, col 1 = 专业, col 2 = 院校, no 计划数)
  const buf2026B2 = makeXlsxBuffer([
    ['山东省2026年普通类常规批第2次志愿投档情况表', '', '', '', ''],
    ['层次', '专业代号及名称', '院校代号及名称', '选考科目要求', '最低位次'],
    ['专科', '16 服装设计与工艺', 'C819山东科技职业大学', '不限', 445281],
    ['专科', '09 服装设计与工艺', 'D855济南工程职业技术学院', '不限', 516942]
  ]);
  const res2026B2 = parseEnrollmentWorkbookBuffer(buf2026B2, '2026常规批2次.xlsx', {
    majorKeywords: ['服装设计与工艺'],
    targetProvince: '山东省'
  });
  assert.equal(res2026B2.detectedYear, 2026);
  assert.equal(res2026B2.hasPlanColumn, false);
  assert.equal(res2026B2.matchedRows.length, 2);
  assert.equal(res2026B2.matchedRows[0]!.level, '高职专科');
  assert.equal(res2026B2.matchedRows[1]!.schoolName, '济南工程职业技术学院');

  // 3) Teacher-uploaded multi-year wide table (2022-2026)
  const bufWide = makeXlsxBuffer([
    ['表3-3-2 山东服装工程技术相关专业本科院校及专业、人数一览表', '', '', '', '', '', '', ''],
    ['序号', '学校名称', '专业名称', '2022年招生计划', '2023年招生计划', '2024年招生计划', '2025年招生计划', '2026年招生计划'],
    [1, '青岛大学', '服装设计与工程', 90, 84, 24, 40, 30],
    [2, '泰山学院', '服装设计与工程', 40, 33, 32, 30, 40],
    [3, '山东科技职业大学', '服装工程技术', '-', '-', '-', '-', 40],
    ['合计', '合计', '合计', 130, 117, 56, 70, 110]
  ]);
  const resWide = parseEnrollmentWorkbookBuffer(bufWide, '志愿指南汇总2022-2026.xlsx', {
    majorKeywords: ['服装设计与工程', '服装工程技术'],
    targetProvince: '山东省',
    vocationalMajorNames: ['服装工程技术']
  });
  assert.equal(resWide.hasPlanColumn, true);
  assert.equal(resWide.matchedRows.length, 11, '5+5+1 numeric year cells across 3 schools, excluding 合计 row');
  const ts2026 = resWide.matchedRows.find((r) => r.schoolName === '泰山学院' && r.year === 2026);
  assert.ok(ts2026 && ts2026.planCount === 40 && ts2026.inTargetProvince);
  const sk2026 = resWide.matchedRows.find((r) => r.schoolName === '山东科技职业大学' && r.year === 2026);
  assert.ok(sk2026 && sk2026.planCount === 40 && sk2026.level === '职业本科');
});

test('parseOfficialCollegeData aggregates local multi-year + single-year sheets cleanly offline', async () => {
  const buf2024 = makeXlsxBuffer([
    ['山东省2024年普通类常规批第1次志愿投档情况表', '', '', ''],
    ['专业代号及名称', '院校代号及名称', '投档计划数', '最低位次'],
    ['34服装设计与工程', 'A448德州学院', 40, 176285],
    ['A4服装设计与工程', 'A908山东工艺美术学院', 30, 182161],
    ['47服装工程技术', 'F203河北科技工程职业技术大学', 3, 180150]
  ]);
  const bufSpring2025 = makeXlsxBuffer([
    ['山东省2025年春季高考本科批第1次志愿投档情况表', '', '', '', ''],
    ['专业类别', '专业代号及名称', '院校代号及名称', '投档计划数', '最低位次'],
    ['服装', 'A4服装设计与工程', 'A908山东工艺美术学院', 25, 25],
    ['服装', 'H5服装设计与工程', 'C332烟台南山学院', 43, 108]
  ]);
  const out = await parseOfficialCollegeData({
    majorName: '服装工程技术',
    majorCode: '280402',
    relatedUgMajorNames: ['服装设计与工程'],
    excludeMajorNames: ['服装与服饰设计'],
    province: '山东省',
    hostSchool: '山东科技职业大学',
    autoDiscoverOfficialSources: false,
    localFiles: [
      { fileName: '山东省2024年普通类常规批第1次志愿投档情况表.xlsx', buffer: buf2024 },
      { fileName: '山东省2025年春季高考本科批第1次志愿投档情况表.xlsx', buffer: bufSpring2025 }
    ]
  });
  assert.equal(out.ok, true);
  assert.equal(out.provincialOrdinaryBachelors.length, 3);
  assert.ok(out.discoveredVocationalBachelors.some((x) => x.schoolName === '河北科技工程职业技术大学' && !x.inTargetProvince));
  assert.ok(out.discoveredVocationalBachelors.some((x) => x.schoolName === '山东科技职业大学' && x.inTargetProvince));
  assert.ok(out.markdownReport.includes('| 德州学院 | 服装设计与工程 | - | - | 40 | - | - |'));
  assert.ok(out.markdownReport.includes('| 山东工艺美术学院 | 服装设计与工程 | - | - | 30 | 25 | - |'));
  assert.ok(out.markdownReport.includes('| 合计 | — | — | 未公开 | 未公开 | 70 | 68 | 未公开 |'));
  assert.ok(!out.markdownReport.includes('+ 地方专项') && !out.markdownReport.includes('+ 校企') && !out.markdownReport.includes('春考25'));
  // 表3-3-2 section must strictly exclude out-of-province schools (河北科技工程职业技术大学 only in Section 三.2, not 表3-3-2)
  const table332Block = out.markdownReport.split('## 二、')[1]?.split('## 三、')[0] || '';
  assert.ok(!table332Block.includes('河北科技工程职业技术大学'), '表3-3-2 must only include provincial schools');
  assert.ok(!out.markdownReport.includes('【待学校补充：招生就业处】'));
});

test('province & college-level classifiers handle Shandong & cross-province schools accurately', () => {
  assert.equal(isSchoolInProvince('泰山学院', '山东省'), true);
  assert.equal(isSchoolInProvince('青岛大学', '山东省'), true);
  assert.equal(isSchoolInProvince('烟台南山学院', '山东省'), true);
  assert.equal(isSchoolInProvince('河北科技工程职业技术大学', '山东省'), false);
  assert.equal(isSchoolInProvince('浙江理工大学', '浙江省'), true);
  assert.equal(inferCollegeLevel('山东科技职业大学', '', '服装工程技术', ['服装工程技术']), '职业本科');
  assert.equal(inferCollegeLevel('山东科技职业大学', '专科', '服装设计与工艺', ['服装工程技术']), '高职专科');
  assert.equal(inferCollegeLevel('青岛职业技术学院', '', '服装设计与工艺', ['服装工程技术']), '高职专科');
  assert.equal(inferCollegeLevel('德州学院', '', '服装设计与工程', ['服装工程技术']), '普通本科');
});
