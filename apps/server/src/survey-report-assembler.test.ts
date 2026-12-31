import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import * as XLSX from 'xlsx';
import { createServer } from './app.js';
import { getBotByIdOrSlug } from './bots.js';
import { listProjectFilesForUser, readProjectFileBufferByNameForUser, upsertProjectFileForUser } from './files.js';
import { buildProDocxBuffer } from './office-engine.js';
import { extractDocxStructuredPreview } from './doc-extract.js';
import { readZipArchive } from './pptx-studio.js';
import { auditSurveyDocxBuffer } from './survey-bot-eval.js';
import { HarnessGuard } from './harness/guard.js';
import { shouldSpillToolOutput } from './harness/tool-spill.js';
import {
  assembleSurveyReport,
  auditSurveyReportMachineGate,
  buildNextVersionTag,
  buildSchoolSupplementChecklist,
  embedFieldPhotosIntoAppendix14,
  formatMachineAuditMarkdown,
  mergeMainBodyPartsWithRenumberedFootnotes,
  parseTabularBuffer,
  reconcileMarkdownChartReferences,
  refillSurveyDataFromTables,
  runBundledSurveyChartRenderer,
  sanitizeChartSourceLabel,
  sanitizeOfficialProse,
  upsertReportVersionLedger,
  type EvidenceSourceItem
} from './survey-report-assembler.js';

function makeXlsxBuffer(rows: Array<Record<string, unknown>>): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

function makeOpenAiToolSse(toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): string {
  const chunks = toolCalls.map((tc, idx) =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-v7-test',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'mock-strong',
      choices: [
        {
          index: 0,
          delta: {
            role: idx === 0 ? 'assistant' : undefined,
            tool_calls: [
              {
                index: idx,
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
              }
            ]
          },
          finish_reason: null
        }
      ]
    })}\n\n`
  );
  chunks.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-v7-test',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'mock-strong',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
    })}\n\n`
  );
  chunks.push('data: [DONE]\n\n');
  return chunks.join('');
}

function makeOpenAiTextSse(text: string): string {
  return [
    `data: ${JSON.stringify({
      id: 'chatcmpl-v7-test',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'mock-strong',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-v7-test',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'mock-strong',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');
}

test('V7 assembleSurveyReport: deterministically splices 14 appendices, compiles footnotes, upgrades App 8/10/11 & passes Word audit', async () => {
  const evidenceSources: EvidenceSourceItem[] = [
    {
      id: '1',
      tier: 1,
      agency: '国家统计局',
      title: '2026年装备制造业规上工业运行公报',
      url: 'https://www.stats.gov.cn/'
    },
    {
      id: '2',
      tier: 1,
      agency: '中华人民共和国教育部',
      title: '758项新版职业教育专业教学标准（2025年2月）',
      url: 'http://www.moe.gov.cn/jyb_xwfb/gzdt_gzdt/s5987/202502/t20250211_1178746.html'
    },
    {
      id: '3',
      tier: 4,
      agency: '山东省教育招生考试院',
      title: '2022—2026年山东省智能制造类本科招生计划',
      url: 'https://www.sdzk.cn/'
    }
  ];

  const mainBodyMd = [
    '# 第一部分 调研背景及目标',
    '',
    '## 一、调研背景',
    '2026 年全国装备制造业增加值保持稳健增长[^1]，依据教育部 2025 版职业本科专业教学标准[^2]及山东省近五年招生供给核算[^3]，开设智能制造工程技术（`260102`）专业具备现实紧迫性。',
    '',
    '## 二、调研目标',
    '1. 摸清区域智能制造产业趋势与人才缺口。',
    '2. 论证专业设置与核心课程模块合理性。',
    '',
    '# 第二部分 调研基本情况',
    '',
    '围绕行业、企业与院校三轨开展文献查阅、访谈与问卷调研【待学校补充：三类问卷实际发放与回收份数】，同步核查本校师资现状【待学校补充：人事处专兼职师资花名册】。',
    '',
    '# 第三部分 调研分析',
    '',
    '## 一、行业与政策标准分析',
    '对照职业分类大典 2-02-38-05S 与 6-31-07-03S，清晰区分高职专科与职业本科层次边界。',
    '',
    '## 二、企业岗位与院校供给算账',
    '面向智能产线集成与数字化运维岗位群，本省本科年度供给远低于区域缺口[^3]。企业一线数字化阶段与岗位缺口待回收校本问卷进一步核验【待学校补充：企业问卷回收统计】。',
    '',
    '# 第四部分 调研结论与人才培养转化路径',
    '',
    '基于“项目工作室 + 教学工厂 + 科研平台”载体与三阶递进模式构建模块化课程体系。'
  ].join('\n');

  const attachmentFiles: Record<string, string> = {
    'A2-国家与区域产教政策清单.md': [
      '## 附件 1：相关政策文件与国家标准明细表',
      '',
      '表A1-1 核心政策与标准明细表',
      '',
      '| 序号 | 文件名称 | 官方网址 |',
      '| :-: | :--- | :--- |',
      '| 1 | 758项新版职业教育专业教学标准 | http://www.moe.gov.cn/jyb_xwfb/gzdt_gzdt/s5987/202502/t20250211_1178746.html |'
    ].join('\n'),
    'A3-同类院校建设对标表.md': [
      '## 附件 4：同类调研院校明细表',
      '',
      '表A4-1 同类院校对标表',
      '',
      '| 序号 | 院校名称 | 办学类型 | 官方网址 |',
      '| :-: | :--- | :-: | :--- |',
      '| 1 | 山东科技职业大学 | 职业本科 | https://www.sdvcst.edu.cn/ |'
    ].join('\n'),
    'B1-区域产业发展与技术升级分析.md': [
      '## 附件 2：调研行业组织明细表',
      '',
      '| 序号 | 组织名称 | 官网 |',
      '| :-: | :--- | :--- |',
      '| 1 | 中国机械工业联合会 | http://www.cmif.org.cn/ |',
      '',
      '## 附件 3：代表性调研企业信息表',
      '',
      '| 序号 | 企业名称 | 官网 |',
      '| :-: | :--- | :--- |',
      '| 1 | 潍柴动力股份有限公司 | https://www.weichai.com/ |',
      '',
      '## 附件 5：全国各地代表性龙头企业高端技能岗位需求情况',
      '',
      '| 序号 | 企业 | 核心岗位 |',
      '| :-: | :--- | :--- |',
      '| 1 | 汇川技术 | 智能产线集成工程师* |',
      '',
      '## 附件 6：本省重点龙头与产教融合企业高端技能岗位需求情况',
      '',
      '| 序号 | 企业 | 核心岗位 |',
      '| :-: | :--- | :--- |',
      '| 1 | 海尔卡奥斯 | 工业互联网运维工程师* |',
      '',
      '## 附件 7：本市特色集群代表企业高端技能岗位需求情况',
      '',
      '| 序号 | 企业 | 核心岗位 |',
      '| :-: | :--- | :--- |',
      '| 1 | 潍柴动力 | 数字孪生与MES现场工程师* |'
    ].join('\n'),
    'C2-下游人培能力项与课程建议清单.md': [
      '## 附件 8：应用型本科、职业本科与高职专科三维对比分析表',
      '',
      '| 维度 | 高职专科 | 职业本科 | 应用型本科 |',
      '| :--- | :--- | :--- | :--- |',
      '| 1. 工程问题分析 | 常规设备运维 | **复杂产线故障诊断与优化** | 机理建模与科研分析 |'
    ].join('\n')
  };

  const result = assembleSurveyReport({
    mainBodyMd,
    evidenceSources,
    attachmentFiles,
    meta: {
      majorCode: '260102',
      majorName: '智能制造工程技术',
      educationLevel: '职业本科',
      studyYears: 4,
      degree: '工学学士',
      serviceProvince: '山东省',
      serviceCity: '潍坊市',
      coreCourseExamples: {
        zk: ['PLC 基础应用', '常规数控加工'],
        bk: ['工业机器人系统集成', '数字孪生与智能产线运维', 'MES/APS 生产调度'],
        ug: ['机械设计原理', '控制工程基础']
      }
    }
  });

  assert.equal(result.gate.passed, true, `assembly gate should pass: ${JSON.stringify(result.gate)}`);
  assert.equal(result.stats.appendicesCount, 14);
  assert.equal(result.stats.footnotesCompiled, 3);
  assert.ok(result.stats.strongModelOutputSavedPct >= 50, `expected >=50% strong model output saved, got ${result.stats.strongModelOutputSavedPct}%`);
  assert.ok(result.assembledMarkdown.includes('代表性核心课程对比'), 'Appendix 8 must auto-include representative core courses comparison row');
  assert.ok(result.assembledMarkdown.includes('表10-1 同类院校现行专业课程类别及学时分配填报表'), 'Appendix 10 must include 6-category theory/practice hours table');
  assert.ok(
    result.assembledMarkdown.includes('第一次岗位变迁') && result.assembledMarkdown.includes('第二次岗位变迁'),
    'Appendix 11 must separate 3-stage career progression questions'
  );
  assert.ok(!result.assembledMarkdown.includes('`260102`'), 'inline code backticks must be stripped from formal prose');

  // Verify native Word export passes full audit
  const buf = await buildProDocxBuffer({
    title: '职业本科专业人才需求调研报告',
    subtitle: '智能制造工程技术（260102）',
    includeCover: true,
    includeToc: true,
    markdownBody: result.assembledMarkdown
  });
  const audit = auditSurveyDocxBuffer(buf, result.assembledMarkdown);
  assert.equal(audit.footnoteRefCount, 4);
  assert.equal(audit.footnoteDefCount, 4);
  assert.equal(audit.rawFootnoteLeakCount, 0);
  assert.equal(audit.rawMarkdownLeakCount, 0);
  assert.equal(audit.inlineBareUrlInProseCount, 0);
  assert.equal(audit.aiMetaJargonCount, 0);
  assert.equal(audit.appendixCount, 14);
});

test('V7 assembleSurveyReport: gate fails closed on orphan footnotes, prose bare URLs, AI meta-jargon & 【待联网】', () => {
  const res = assembleSurveyReport({
    mainBodyMd: [
      '# 第一部分 调研背景',
      '据官网 https://example.com 统计，产量增长 3%[^99]，本底稿严格执行零待联网与 L0 底座核验状态一览表，另有一项【待联网核验：某数据】。'
    ].join('\n'),
    evidenceSources: [{ id: '1', agency: '国家统计局', title: '运行公报', url: 'https://www.stats.gov.cn/' }],
    meta: { majorCode: '280402', majorName: '服装工程技术' }
  });
  assert.equal(res.gate.passed, false);
  assert.deepEqual(res.gate.missingFootnoteIds, ['99']);
  assert.equal(res.gate.inlineBareUrlInProseCount, 1);
  assert.ok(res.gate.aiMetaJargonHits.length >= 3);
  assert.equal(res.gate.pendingNetCount, 1);
});

test('V7 Stage 1.5 refillSurveyDataFromTables: parses real .xlsx buffers, calculates exact stats, preserves non-survey gaps & builds 4 chartSpecs', () => {
  const entBuf = makeXlsxBuffer([
    { 企业名称: '企业A', 数字化阶段: '已建成智能工厂', 紧缺岗位: '3D产品设计、智能制造IE', 初任月薪: '6500-8000元' },
    { 企业名称: '企业B', 数字化阶段: '已建成智能工厂', 紧缺岗位: '智能制造IE、数字工艺师', 初任月薪: '8000-10000元' },
    { 企业名称: '企业C', 数字化阶段: '核心环节已改造', 紧缺岗位: '智能样板建模师', 初任月薪: '6500-8000元' },
    { 企业名称: '企业D', 数字化阶段: '筹备规划阶段', 紧缺岗位: '3D产品设计', 初任月薪: '5000-6500元' }
  ]);
  const colBuf = makeXlsxBuffer([
    {
      院校名称: '院校A',
      实训条件评价: '基本满足常规教学但缺数智升级装备',
      公共必修理论学时: 600,
      公共必修实践学时: 200,
      专业核心理论学时: 400,
      专业核心实践学时: 600
    },
    {
      院校名称: '院校B',
      实训条件评价: '装备先进且充足',
      公共必修理论学时: 580,
      公共必修实践学时: 220,
      专业核心理论学时: 360,
      专业核心实践学时: 640
    }
  ]);
  const gradBuf = makeXlsxBuffer([
    {
      毕业年份: 2024,
      初就业岗位: '制版助理',
      一次变迁岗位: '智能样板建模师',
      专业对口度: '完全对口',
      实验实训设备满意度: '好',
      教师授课水平满意度: '较好',
      课程改进建议: '增加企业真实项目实践、强化数字化设计能力'
    },
    {
      毕业年份: 2025,
      初就业岗位: '工艺跟单',
      一次变迁岗位: '无',
      专业对口度: '比较对口',
      实验实训设备满意度: '较好',
      教师授课水平满意度: '好',
      课程改进建议: '增加企业真实项目实践'
    }
  ]);

  const baseMd = [
    '二、调研方法：三类问卷回收情况【待学校补充：三类问卷实际发放份数与回收份数】。',
    '企业一线统计【待学校补充：发放附件 9 企业问卷统计汇总】。',
    '同类院校问卷【待学校补充：发放附件 10 院校问卷统计】。',
    '毕业生反馈【待学校补充：招就处毕业生问卷回收统计】。',
    '师资核验【待学校补充：人事处专兼职师资花名册】。',
    '实地照片【待学校补充：替换实拍照片】。'
  ].join('\n');

  const refilled = refillSurveyDataFromTables({
    reportMd: baseMd,
    enterpriseSurvey: { rows: parseTabularBuffer(entBuf, 'ent.xlsx'), issuedCount: 5 },
    collegeSurvey: { rows: parseTabularBuffer(colBuf, 'col.xlsx'), issuedCount: 2 },
    graduateSurvey: { rows: parseTabularBuffer(gradBuf, 'grad.xlsx'), issuedCount: 2 }
  });

  assert.equal(refilled.empiricalStats.enterprise?.recoveryRatePct, 80);
  assert.equal(refilled.empiricalStats.enterprise?.digitalStages[0]?.pct, 50);
  assert.equal(refilled.empiricalStats.college?.avgCourseHours.find((x) => x.category === '专业核心课')?.practiceHours, 620);
  assert.equal(refilled.empiricalStats.graduate?.jobMatchGoodPct, 100);
  assert.equal(refilled.empiricalStats.graduate?.careerMobilityTrackedCount, 2);
  assert.equal(refilled.chartSpecs.length, 4, 'must produce all 4 empirical chart specs');
  assert.equal(refilled.replacedGapCount, 4, 'must replace all 4 questionnaire-type gaps');
  assert.equal(refilled.remainingGapCount, 2, 'must preserve non-questionnaire gaps (faculty roster & field photos)');
  assert.ok(refilled.refilledMarkdown.includes('【待学校补充：人事处专兼职师资花名册】'));
  assert.ok(refilled.refilledMarkdown.includes('有效回收率 80%'));
});

test('V7 server runtime integration: assemble_survey_report (assemble + refill_survey) & export_office_document(sourceFileName) while keeping telo-bot <= 18 tools', async () => {
  let mockTurn = 0;
  const mockLlm = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      mockTurn += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (mockTurn === 1) {
        res.end(
          makeOpenAiToolSse([
            {
              id: 'call_v7_assemble',
              name: 'assemble_survey_report',
              arguments: {
                mode: 'assemble',
                mainBodyFileName: '报告正文_1至4部分.md',
                chartsSpecFileName: 'survey_charts_spec.json',
                majorCode: '260102',
                majorName: '智能制造工程技术',
                outputMdFileName: '智能制造调研终稿.md',
                exportDocxFileName: '智能制造调研终稿.docx'
              }
            }
          ])
        );
        return;
      }
      if (mockTurn === 2) {
        res.end(
          makeOpenAiToolSse([
            {
              id: 'call_v7_refill',
              name: 'assemble_survey_report',
              arguments: {
                mode: 'refill_survey',
                reportFileName: '智能制造调研终稿.md',
                enterpriseSurveyFile: '企业问卷回收.xlsx',
                enterpriseIssuedCount: 4,
                outputMdFileName: '智能制造调研终稿_回填版.md',
                exportDocxFileName: '智能制造调研终稿_回填版.docx'
              }
            }
          ])
        );
        return;
      }
      if (mockTurn === 3) {
        res.end(
          makeOpenAiToolSse([
            {
              id: 'call_v7_zero_copy',
              name: 'export_office_document',
              arguments: {
                format: 'docx',
                fileName: '零拷贝直出.docx',
                title: '零拷贝直出报告',
                includeCover: true,
                includeToc: true,
                sourceFileName: '智能制造调研终稿_回填版.md'
              }
            }
          ])
        );
        return;
      }
      res.end(makeOpenAiTextSse('已完成确定性拼装、问卷回填与零拷贝导出。'));
    });
  });

  await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockLlm.address() as AddressInfo;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v7-runtime-'));
  const bundle = createServer({ dataDir });
  const httpServer = await new Promise<http.Server>((resolve, reject) => {
    const srv = bundle.app.listen(0, '127.0.0.1', () => resolve(srv));
    srv.once('error', reject);
  });
  const addr = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Login as default admin
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
    const loginJson = (await loginRes.json()) as any;
    const user = loginJson.user;

    // Verify telo-bot tool count stays strictly <= 18
    const chief = getBotByIdOrSlug(bundle.appDb, user.tenantId, 'telo-bot')!;
    assert.ok(chief.toolIds.length <= 18, `telo-bot must stay lean (<=18), got ${chief.toolIds.length}`);

    // 2. Configure mock provider
    const provRes = await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'V7RuntimeMock',
        baseUrl: `http://127.0.0.1:${mockAddr.port}/v1`,
        apiKey: 'sk-test',
        models: ['mock-strong'],
        isDefault: true
      })
    });
    assert.equal(provRes.status, 201);

    // 3. Create project & seed strong-model prose + evidence_sources.json + A2 + enterprise survey xlsx
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'V7拼装实测项目' })
    });
    const proj = ((await projRes.json()) as any).project;
    const seed = (name: string, buf: Buffer | string) =>
      upsertProjectFileForUser(bundle.appDb, user.tenantId, user.id, proj.id, name, typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf);

    seed(
      '报告正文_1至4部分.md',
      [
        '# 第一部分 调研背景及目标',
        '2026年装备制造增速稳健[^1]。',
        '# 第二部分 调研基本情况',
        '企业调研回收情况【待学校补充：企业问卷回收统计】；师资【待学校补充：人事处花名册】。',
        '# 第三部分 调研分析',
        '高职专科与职业本科区分，对接职业分类大典 6-31-07-03S。',
        '',
        '![图3-1-1 智能制造三类层次能力定位[^1]](chart_demo_radar.png)',
        '',
        '# 第四部分 调研结论与人才培养转化路径',
        '提出模块化课程建议。'
      ].join('\n')
    );
    seed(
      'evidence_sources.json',
      JSON.stringify({ sources: [{ id: '1', agency: '国家统计局', title: '2026运行数据', url: 'https://www.stats.gov.cn/' }] })
    );
    seed(
      'A2-国家与区域产教政策清单.md',
      '## 附件 1：相关政策文件与国家标准明细表\n\n| 序号 | 政策 | 网址 |\n| :-: | :--- | :--- |\n| 1 | 2025教学标准 | https://www.moe.gov.cn/ |'
    );
    seed(
      'survey_charts_spec.json',
      JSON.stringify({
        charts: [
          {
            id: 'chart_demo_radar',
            fileName: 'chart_demo_radar.png',
            chartType: 'radar_7dim',
            title: '智能制造工程技术三类层次 7 维能力定位',
            subtitle: '测试内置技能图表脚本一键渲染并嵌入 Word',
            series: [
              { name: '应用型本科', values: [4.6, 4.2, 4.8, 3.8, 3.0, 4.2, 4.4], color: 'gold' },
              { name: '职业本科', values: [4.3, 4.6, 4.1, 4.9, 4.8, 4.4, 4.5], color: 'blue', highlight: true },
              { name: '高职专科', values: [2.6, 2.8, 2.0, 3.1, 4.4, 3.0, 2.6], color: 'teal' }
            ],
            cards: [
              { title: '职业本科', color: 'blue', highlight: true, desc: '• 数智工具与现场实操双高峰' },
              { title: '高职专科', color: 'teal', desc: '• 偏常规设备操作与基层执行' },
              { title: '应用型本科', color: 'gold', desc: '• 偏学科机理建模与科研分析' }
            ]
          }
        ]
      })
    );
    seed(
      '企业问卷回收.xlsx',
      makeXlsxBuffer([
        { 企业名称: '潍柴', 数字化阶段: '已建成智能工厂', 紧缺岗位: '智能产线集成工程师', 初任月薪: '8000-10000元' },
        { 企业名称: '歌尔', 数字化阶段: '核心环节已改造', 紧缺岗位: 'MES运维工程师', 初任月薪: '8000-10000元' }
      ])
    );

    // 4. Open doc-writer DM channel, bind to project & run 1 turn executing all 3 V7 tools
    const docBot = getBotByIdOrSlug(bundle.appDb, user.tenantId, 'doc-writer')!;
    assert.ok(docBot, 'doc-writer bot must exist');
    const dmRes = await fetch(`${baseUrl}/api/channels/dm/${docBot.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({})
    });
    assert.ok(dmRes.ok, `expected /api/channels/dm/${docBot.id} to succeed, got ${dmRes.status}`);
    const docDm = ((await dmRes.json()) as { channel: { id: string } }).channel;
    assert.ok(docDm?.id, '文档助手 DM channel must be created');
    bundle.appDb.db.prepare('UPDATE chat_channels SET project_id = ? WHERE id = ?').run(proj.id, docDm.id);

    const msgRes = await fetch(`${baseUrl}/api/channels/${docDm.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '请执行确定性拼装、问卷回填并用零拷贝导出Word', model: 'mock-strong' })
    });
    assert.equal(msgRes.status, 200);
    await msgRes.text();

    const files = listProjectFilesForUser(bundle.appDb, user.tenantId, user.id, proj.id).map((f) => f.name);
    for (const expected of [
      'chart_demo_radar.png',
      '智能制造调研终稿.md',
      '智能制造调研终稿.docx',
      '智能制造调研终稿_回填版.md',
      '智能制造调研终稿_回填版.docx',
      'survey_empirical_stats.json',
      'survey_empirical_charts.json',
      'chart_emp_1_digital_stage.png',
      'chart_emp_2_scarce_posts.png',
      '零拷贝直出.docx'
    ]) {
      assert.ok(files.includes(expected), `expected output file ${expected} in project, got ${files.join(', ')}`);
    }

    const refilledMd = readProjectFileBufferByNameForUser(
      bundle.appDb,
      user.tenantId,
      user.id,
      proj.id,
      '智能制造调研终稿_回填版.md'
    )!.buffer.toString('utf8');
    const statsJson = readProjectFileBufferByNameForUser(
      bundle.appDb,
      user.tenantId,
      user.id,
      proj.id,
      'survey_empirical_stats.json'
    )!.buffer.toString('utf8');
    assert.ok(
      refilledMd.includes('有效回收率 50%'),
      `refilled markdown must inject real 2/4 = 50% recovery rate; stats=${statsJson}; head=${refilledMd.slice(0, 260)}`
    );
    assert.ok(refilledMd.includes('【待学校补充：人事处花名册】'), 'non-survey gap must stay intact');

    const zeroCopyDocx = readProjectFileBufferByNameForUser(
      bundle.appDb,
      user.tenantId,
      user.id,
      proj.id,
      '零拷贝直出.docx'
    )!.buffer;
    const z = readZipArchive(zeroCopyDocx);
    assert.ok(z.has('word/footnotes.xml'), 'zero-copy exported docx must contain native word/footnotes.xml');
    const audit = auditSurveyDocxBuffer(zeroCopyDocx, refilledMd);
    assert.equal(
      audit.embeddedMediaCount,
      3,
      'initial chart + 2 auto-inserted empirical survey charts must all embed cleanly into Word'
    );
    assert.equal(audit.footnoteRefCount, 2);
    assert.equal(audit.footnoteDefCount, 2);
    assert.equal(audit.appendixCount, 14);
    assert.equal(audit.rawMarkdownLeakCount, 0);
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    mockLlm.closeAllConnections?.();
    await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    bundle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('V7 bundled skill script render_survey_charts.py: renders all 9 universal chart types to valid anti-aliased PNGs', async () => {
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v7-allcharts-'));
  try {
    const specPath = path.join(tmpOut, 'all_9_charts.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        charts: [
          {
            id: 'c1',
            chartType: 'diverging_bar',
            title: '装备制造业运行分化',
            items: [
              { label: '出口增速', value: 7.4, color: 'teal' },
              { label: '固定资产投资', value: -4.2, color: 'coral' }
            ]
          },
          {
            id: 'c2',
            chartType: 'dual_panel_bar',
            title: '国家与省域政策量化目标',
            panels: [
              { title: '国家2027', items: [{ label: '场景', value: 500, color: 'navy' }, { label: '标杆', value: 1000, color: 'blue' }] },
              { title: '省域2030', items: [{ label: '单项冠军', value: 80, color: 'teal' }, { label: '专精特新', value: 500, color: 'gold' }] }
            ]
          },
          {
            id: 'c3',
            chartType: 'stacked_hours',
            title: '参考学时结构对比',
            items: [
              { label: '高职专科', practice: 1400, theory: 1400, practicePct: 50 },
              { label: '职业本科', practice: 2160, theory: 1440, practicePct: 60 }
            ]
          },
          {
            id: 'c4',
            chartType: 'horizontal_threshold',
            title: '职业本科量化硬门槛',
            legends: [{ label: '学时红线', color: 'teal' }, { label: '师资门槛', color: 'blue' }],
            items: [{ label: '实践学时占比', value: 60, color: 'teal' }, { label: '双师占比', value: 50, color: 'blue' }]
          },
          {
            id: 'c5',
            chartType: 'vertical_bar',
            title: '实训室面积配置',
            unit: '㎡',
            items: [{ label: '智能产线室', value: 180, color: 'navy' }, { label: '数字孪生室', value: 120, color: 'blue' }]
          },
          {
            id: 'c6',
            chartType: 'cluster_dashboard',
            title: '省市产业集群格局',
            kpis: [
              { value: '2,909 家', title: '全省规上企业', sub: '数字化 >90%', color: 'navy' },
              { value: '547 家', title: '本市规上企业', sub: '占全省 18.8%', color: 'blue' }
            ],
            leftBars: [{ label: '数字化覆盖率', pct: 90, valueLabel: '>90%', color: 'blue' }],
            clusters: [{ title: '高新片区', desc: '智能产线与工业软件集聚', color: 'teal' }]
          },
          {
            id: 'c7',
            chartType: 'enrollment_supply',
            title: '省内本科招生供给对比',
            rows: [
              { school: '高校A', major: '智能制造（080213T）', value: 80, note: '80 人（常规批）', color: 'blue' },
              { school: '职大B', major: '智能制造工程技术（260102）', value: null, note: '全省首批职本布点', highlight: true }
            ],
            callouts: [{ big: '80 人', head: '已核实年招生', body: '远低于区域需求', color: 'navy' }]
          },
          {
            id: 'c8',
            chartType: 'radar_7dim',
            title: '三类层次 7 维工程能力对比',
            series: [
              { name: '应用型本科', values: [4.7, 4.2, 4.8, 3.8, 3.0, 4.2, 4.5], color: 'gold' },
              { name: '职业本科', values: [4.3, 4.6, 4.1, 4.9, 4.8, 4.4, 4.5], color: 'blue', highlight: true },
              { name: '高职专科', values: [2.5, 2.8, 1.9, 3.0, 4.3, 3.0, 2.5], color: 'teal' }
            ],
            cards: [{ title: '职业本科', color: 'blue', highlight: true, desc: '• 现代数智工具与现场实操双突出' }]
          },
          {
            id: 'c9',
            chartType: 'hbar',
            title: '企业紧缺岗位实证占比',
            unit: '%',
            series: [{ label: '智能产线集成工程师', value: 75, count: 15 }, { label: 'MES运维工程师', value: 60, count: 12 }]
          }
        ]
      }),
      'utf8'
    );

    const res = await runBundledSurveyChartRenderer({
      repoRoot,
      specJsonPath: specPath,
      outputDir: tmpOut
    });
    assert.equal(res.ok, true, `bundled chart renderer failed: ${res.error}`);
    assert.equal(res.rendered.length, 9, 'must render all 9 chart types');
    for (const item of res.rendered) {
      const p = path.join(tmpOut, item.fileName);
      assert.ok(fs.existsSync(p), `missing PNG ${item.fileName}`);
      const buf = fs.readFileSync(p);
      assert.equal(buf.readUInt32BE(0), 0x89504e47, `${item.fileName} must have valid PNG signature`);
      assert.ok(buf.length > 5000, `${item.fileName} PNG should be non-trivial (${buf.length}B)`);
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('v0.21.2 Survey fixes: null-safe chart rendering, chart filename auto-reconciliation, and Appendix 8 3-tier table selection', async () => {
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v0212-survey-'));
  try {
    // 1. Explicit null values in horizontal_threshold / vertical_bar / cluster_dashboard must render cleanly (no TypeError)
    const specPath = path.join(tmpOut, 'null_safe_spec.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        charts: [
          {
            id: 'chart_2',
            fileName: 'chart_2_redlines.png',
            chartType: 'horizontal_threshold',
            title: '五大红线与待核实指标',
            unit: '%',
            items: [
              { label: '实践学时下限', value: 60 },
              { label: '口径B按课程明细折算', value: null, valueLabel: '【待教务处核定】' }
            ]
          },
          {
            id: 'chart_4',
            fileName: 'chart_4_practice_ratio.png',
            chartType: 'vertical_bar',
            title: '实践学时双口径对比',
            unit: '%',
            items: [
              { label: '口径A（本体确认态）', value: 62.6 },
              { label: '口径B（63门明细）', value: null, valueLabel: '待核' }
            ]
          }
        ]
      }),
      'utf8'
    );
    const chartRes = await runBundledSurveyChartRenderer({ repoRoot, specJsonPath: specPath, outputDir: tmpOut });
    assert.equal(chartRes.ok, true, `null-safe chart renderer failed: ${chartRes.error}`);
    assert.equal(chartRes.rendered.length, 2);

    // 2. reconcileMarkdownChartReferences aligns shorthand chart_2.png -> chart_2_redlines.png
    const aligned = reconcileMarkdownChartReferences(
      '![图2 红线对比](chart_2.png)\n![图4 实践对比](chart_4.png)',
      ['chart_2_redlines.png', 'chart_4_practice_ratio.png']
    );
    assert.ok(aligned.includes('](chart_2_redlines.png)'));
    assert.ok(aligned.includes('](chart_4_practice_ratio.png)'));

    // 3. Appendix 8 must pick the 3-tier comparison table rather than the earlier 5-dim job-task matrix in C2
    const c2Md = [
      '# C2 岗任能证课五维转化与三类层次对照',
      '## 一、岗位-任务-能力-证书-课程五维转化主表',
      '| 岗位 | 典型工作任务 | 职业能力 | 职业技能等级证书 | 职业本科支撑课程 |',
      '| --- | --- | --- | --- | --- |',
      '| 智能制版工程师 | 3D打版 | 工业版型修正 | 服装制版师四级 | 3D服装虚拟仿真 |',
      '',
      '## 二、三类教育层次三维对比分析表',
      '| 比较维度 | 高职专科 | 职业本科 | 应用型本科 |',
      '| --- | --- | --- | --- |',
      '| 培养定位 | 技能操作型 | **高层次技术技能工程型** | 学科应用工程型 |',
      '| 实践学时占比 | ≥50% | **>60%** | 约30%–35% |'
    ].join('\n');
    const assembled = assembleSurveyReport({
      mainBodyMd: '# 正文\n## 第一部分\n内容[^1]。',
      evidenceSources: [{ id: '1', title: '测试依据', agency: '教育部' }],
      attachmentFiles: { 'C2-岗任能证课五维转化与三类层次对照.md': c2Md },
      meta: { majorCode: '280402', majorName: '服装工程技术', educationLevel: '职业本科' }
    });
    const app8Section = assembled.assembledMarkdown.split('## 附件 8：')[1]?.split('## 附件 9：')[0] || '';
    assert.ok(app8Section.includes('高职专科') && app8Section.includes('应用型本科'), 'Appendix 8 must contain 3-tier comparison table');
    assert.ok(!app8Section.includes('典型工作任务'), 'Appendix 8 must NOT grab the 5-dimensional job-task table');
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('v0.21.3 MOE-submission hygiene: zero kb://, ontology, script, or batch-ID leaks across prose, alphanumeric footnotes, charts & version ledger', () => {
  const dirtyBody = [
    '# 第一部分 调研背景及目标',
    '依据挂载的山科职本专业本体库确认态数据，并经项目口径卡核定与脚本实算，本专业实践学时占比 62.60%[^B1-07]，参考国家职业分类大典[^A1-02]。',
    '本专业走分支 B（降级溯源路径）完成标准锚定，详细条目已落盘至 evidence_sources.json。'
  ].join('\n\n');

  const dirtySources: EvidenceSourceItem[] = [
    {
      id: 'SRC-01',
      idAliases: ['B1-07'],
      agency: '山东科技职业大学 · 专业本体库（280402 服装工程技术）',
      title: '280402 专业本体库已审定实例：63 门专业课程',
      url: 'kb://kbf_fa07f3026ec84e7c'
    },
    {
      id: 'A1-02',
      agency: '人力资源和社会保障部',
      title: '《中华人民共和国职业分类大典（2022年版）》',
      period: '2022年',
      url: 'https://www.mohrss.gov.cn/SYrlzyhshbzb/zcfg/flfg/202209/t20220928_466100.html'
    }
  ];

  const dirtyA2 = [
    '# A2 政策清单',
    '## 编制口径',
    '本附件由项目口径卡生成，待补与缺口见下。',
    '## 附件 1：相关政策文件与国家标准明细表',
    '| 序号 | 文件名 | 发文单位 |',
    '| :-: | --- | --- |',
    '| 1 | 教职成〔2026〕1号 | 教育部 |',
    '## 三、待补与缺口',
    '本轮还有 17 条链接待补核。'
  ].join('\n');

  const res = assembleSurveyReport({
    mainBodyMd: dirtyBody,
    evidenceSources: dirtySources,
    attachmentFiles: { 'A2-政策清单.md': dirtyA2 },
    meta: {
      majorCode: '280402',
      majorName: '服装工程技术',
      educationLevel: '职业本科',
      organization: '山东科技职业大学服装工程技术专业建设调研组',
      version: 'V1.0',
      stageLabel: '公开调研送审底稿',
      dataCutoffDate: '2026-12-28'
    }
  });

  assert.equal(res.gate.missingFootnoteIds.length, 0, 'alphanumeric idAliases must resolve with 0 missing footnotes');
  assert.equal(res.gate.systemLeakHits.length, 0, `expected 0 system leaks, got: ${res.gate.systemLeakHits.join(', ')}`);
  assert.ok(!res.assembledMarkdown.includes('kb://'), 'kb:// internal URI must be stripped');
  assert.ok(!res.assembledMarkdown.includes('本体库'), '本体库 must be stripped');
  assert.ok(!res.assembledMarkdown.includes('知识库'), '知识库 must be stripped');
  assert.ok(!res.assembledMarkdown.includes('口径卡'), '口径卡 must be stripped');
  assert.ok(!res.assembledMarkdown.includes('脚本实算'), '脚本实算 must be stripped');
  assert.ok(!res.assembledMarkdown.includes('evidence_sources.json'), 'internal json filename must be stripped');
  assert.ok(!res.assembledMarkdown.includes('待补与缺口'), 'internal draft subsection must be stripped from Appendix 1');
  assert.ok(
    res.assembledMarkdown.includes('[^1]:') && !res.assembledMarkdown.includes('[^2]:'),
    'internal own-school ontology footnote must be dropped, leaving only verifiable external footnote [^1]'
  );
  assert.ok(
    res.assembledMarkdown.includes('[https://www.mohrss.gov.cn/'),
    'external verifiable footnote must display clickable https:// URL'
  );
  assert.ok(!res.assembledMarkdown.includes('学校专业建设档案'), 'dropped own-school footnote text must not appear in footnotes');

  // Chart sourceLabel sanitization
  const cleanChartSrc = sanitizeChartSourceLabel(
    '数据来源：B2 三（二）、C1-12 脚本复核（组合学时 400），经项目口径卡核定、B1-14 复算，经第 3 批审定，由 547÷2,875 脚本实算',
    { majorName: '服装工程技术', majorCode: '280402', organization: '山东科技职业大学服装工程技术专业建设调研组' }
  );
  assert.ok(!/脚本|口径卡|第\s*3\s*批|C1-12|B1-14/.test(cleanChartSrc), `chart source still leaked internal jargon: ${cleanChartSrc}`);

  // Version & data cutoff ledger progression
  const v1 = upsertReportVersionLedger(
    null,
    { majorCode: '280402', majorName: '服装工程技术' },
    { version: 'V1.0', stageLabel: '公开调研送审底稿', dataCutoffDate: '2026-12-28', updatedAt: '2026-12-28T00:00:00Z', changeSummary: '首版公开调研底稿' }
  );
  assert.equal(buildNextVersionTag(v1.entries, 'minor'), 'V1.1');
  assert.equal(buildNextVersionTag(v1.entries, 'major'), 'V2.0');
  const v2 = upsertReportVersionLedger(
    JSON.stringify(v1),
    { majorCode: '280402', majorName: '服装工程技术' },
    { version: 'V2.0', stageLabel: '问卷实证版', dataCutoffDate: '2027-03-15', updatedAt: '2027-03-15T00:00:00Z', changeSummary: '回填三套回收问卷' }
  );
  assert.equal(v2.entries.length, 2);
  assert.equal(v2.currentVersion, 'V2.0');
  assert.equal(v2.currentDataCutoffDate, '2027-03-15');
});

test('v0.21.4 V1.0->V2.0 refill loop: post-assembly checklist, auto-insert 4 empirical charts in Part 3 & embed Appendix 14 field photos into real DOCX', async () => {
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v214-refill-'));
  try {
    // 1. Assemble initial V1.0 draft with pending gaps
    const assembled = assembleSurveyReport({
      mainBodyMd: [
        '## 第一部分 调研背景及目标',
        '山东省服装产业规模全国领先[^1]。',
        '## 第二部分 调研基本情况',
        '三类问卷回收进展【待学校补充：三类问卷回收统计】。',
        '## 第三部分 调研分析',
        '### 一、政策标准与行业调研分析',
        '国家与省级政策支持数字化转型[^1]。',
        '### 二、企业岗位群与证岗课需求分析',
        '企业调研回收详情【待学校补充：企业问卷回收统计（附件 9）】。',
        '### 三、同类院校供给格局与三维定位对比',
        '兄弟院校实训与课程学时【待学校补充：同类院校问卷回收统计（附件 10）】；本校实训室台账【待学校补充：资产处实训室台账】。',
        '## 第四部分 调研结论与课程转化建议',
        '提出课程模块转化方案。'
      ].join('\n\n'),
      evidenceSources: [{ id: '1', agency: '山东省工信厅', title: '《山东省纺织服装产业高质量发展行动计划（2026—2030年）》' }],
      attachmentFiles: {},
      meta: { majorCode: '280402', majorName: '服装工程技术', educationLevel: '职业本科' }
    });

    // Checklist on V1.0 must surface all 5 items mapped to Attachments 9, 10, 11, 12/13, 14
    const v1Checklist = buildSchoolSupplementChecklist(assembled.assembledMarkdown, { versionTag: 'V1.0' });
    assert.ok(v1Checklist.includes('附件 9') && v1Checklist.includes('附件 10') && v1Checklist.includes('附件 11'));
    assert.ok(v1Checklist.includes('附件 12/13') && v1Checklist.includes('附件 14'));

    // 2. Refill with all 3 surveys + 2 real field photos
    const refilled = refillSurveyDataFromTables({
      reportMd: assembled.assembledMarkdown,
      enterpriseSurvey: {
        issuedCount: 100,
        rows: [
          { 数字化转型阶段: '局部智能产线', 紧缺岗位群: '智能制版工程师;IE工艺工程师', 初任月薪: '6000-8000元' },
          { 数字化转型阶段: '全面数字化车间', 紧缺岗位群: '智能制版工程师', 初任月薪: '8000元以上' }
        ]
      },
      collegeSurvey: {
        issuedCount: 40,
        rows: [
          { 实训条件评价: '良好', 专业核心课理论学时: 320, 专业核心课实践学时: 480 },
          { 实训条件评价: '优秀', 专业核心课理论学时: 300, 专业核心课实践学时: 500 }
        ]
      },
      graduateSurvey: {
        issuedCount: 120,
        rows: [
          { 专业对口情况: '完全对口', 初任岗位: '3D制版助理', 一次变迁岗位: '智能制版主管', 教学改进建议: '增加3D虚拟仿真项目;增加企业真题实训' },
          { 专业对口情况: '比较对口', 初任岗位: 'IE工艺员', 一次变迁岗位: '精益主管', 教学改进建议: '增加3D虚拟仿真项目' }
        ]
      },
      fieldPhotos: [
        { fileName: 'photo_01_lutai.png', caption: '赴鲁泰纺织智能车间调研', shotDateLocation: '2027-03-10 · 淄博' },
        { fileName: 'photo_02_review.png', caption: '专业建设指导委员会专家论证会', shotDateLocation: '2027-03-18 · 潍坊' }
      ]
    });

    assert.equal(refilled.embeddedChartIds.length, 4, `expected 4 empirical charts auto-inserted in Part 3, got ${refilled.embeddedChartIds.join(',')}`);
    assert.equal(refilled.embeddedPhotoCount, 2);
    for (const cid of ['chart_emp_1_digital_stage', 'chart_emp_2_scarce_posts', 'chart_emp_3_lab_rating', 'chart_emp_4_grad_feedback']) {
      assert.ok(refilled.refilledMarkdown.includes(`(${cid}.png)`), `missing embedded chart ${cid}.png in Part 3`);
    }
    assert.ok(refilled.refilledMarkdown.includes('](photo_01_lutai.png)'), 'Appendix 14 must embed photo_01_lutai.png');
    assert.ok(refilled.refilledMarkdown.includes('](photo_02_review.png)'), 'Appendix 14 must embed photo_02_review.png');
    assert.ok(refilled.refilledMarkdown.includes('已归档实拍照片（photo_01_lutai.png）'));

    // Idempotency check: re-running embedFieldPhotosIntoAppendix14 must not duplicate gallery
    const again = embedFieldPhotosIntoAppendix14(refilled.refilledMarkdown, [
      { fileName: 'photo_01_lutai.png', caption: '赴鲁泰纺织智能车间调研' }
    ]);
    assert.equal((again.markdown.match(/FIELD_PHOTOS_GALLERY_START/g) || []).length, 1);

    // Checklist after refill should drop Attachments 9, 10, 11, 14 and only keep remaining ledger item
    const v2Checklist = buildSchoolSupplementChecklist(refilled.refilledMarkdown, { versionTag: 'V2.0' });
    assert.ok(!v2Checklist.includes('附件 9') && !v2Checklist.includes('附件 10') && !v2Checklist.includes('附件 11') && !v2Checklist.includes('附件 14'));
    assert.ok(v2Checklist.includes('实训室台账'), 'still missing lab ledger should remain on checklist');

    // 3. Render real 4 empirical PNGs + write 2 valid 1x1 PNG field photos, build real DOCX, verify all 6 images land in word/media/
    const specPath = path.join(tmpDir, 'survey_empirical_charts.json');
    fs.writeFileSync(specPath, JSON.stringify(refilled.chartSpecs, null, 2), 'utf8');
    const renderRes = await runBundledSurveyChartRenderer({ repoRoot, specJsonPath: specPath, outputDir: tmpDir });
    assert.equal(renderRes.ok, true, `empirical chart renderer failed: ${renderRes.error}`);
    assert.equal(renderRes.rendered.length, 4);

    // Write 2 genuinely distinct valid 1x1 PNG binaries (red & blue) so docx does not content-deduplicate media
    const redPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const bluePng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzbpFsPDAAAAAElFTkSuQmCC',
      'base64'
    );
    fs.writeFileSync(path.join(tmpDir, 'photo_01_lutai.png'), redPng);
    fs.writeFileSync(path.join(tmpDir, 'photo_02_review.png'), bluePng);

    const docxBuf = await buildProDocxBuffer({
      title: '职业本科专业人才需求调研报告',
      subtitle: '服装工程技术专业（四年制） · 2027级V2.0（问卷实证版）',
      includeCover: true,
      includeToc: true,
      projectDir: tmpDir,
      markdownBody: refilled.refilledMarkdown
    });
    const zip = readZipArchive(docxBuf);
    const mediaFiles = [...zip.keys()].filter((k) => k.startsWith('word/media/'));
    const docXml = zip.get('word/document.xml')?.toString('utf8') || '';
    const drawingCount = (docXml.match(/<w:drawing>/g) || []).length;
    assert.equal(
      mediaFiles.length,
      6,
      `expected 6 distinct embedded images (4 empirical charts + 2 Appendix 14 photos), got ${mediaFiles.length}: ${mediaFiles.join(', ')}`
    );
    assert.equal(drawingCount, 6, `expected 6 <w:drawing> elements in document.xml, got ${drawingCount}`);

    // 4. Duplicate figure caption dedup check: ![图 3-1 标题](img) followed by explicit "图 3-1 标题[^1][^2]" must emit strictly ONE caption while preserving footnotes
    const dedupDocx = await buildProDocxBuffer({
      title: '测试去重图题',
      includeCover: false,
      includeToc: false,
      projectDir: tmpDir,
      markdownBody: [
        '## 第三部分 调研分析',
        '',
        '![图 3-1 山东与潍坊纺织服装产业基础及县域集群格局](photo_01_lutai.png)',
        '',
        '图 3-1 山东与潍坊纺织服装产业基础及县域集群格局[^1][^2]',
        '',
        '[^1]: 数据来源：山东省工信厅新闻发布会（2026年）',
        '[^2]: 数据来源：潍坊市工信局（2025年）'
      ].join('\n')
    });
    const dedupZip = readZipArchive(dedupDocx);
    const dedupDocXml = dedupZip.get('word/document.xml')?.toString('utf8') || '';
    const capMatches = dedupDocXml.match(/山东与潍坊纺织服装产业基础及县域集群格局/g) || [];
    assert.equal(capMatches.length, 1, `expected strictly 1 deduplicated figure caption, got ${capMatches.length}`);
    const fnRefMatches = dedupDocXml.match(/<w:footnoteReference /g) || [];
    assert.equal(fnRefMatches.length, 2, `explicit caption footnotes [^1][^2] must be preserved, got ${fnRefMatches.length}`);

    // 5. campus-official style profile check: Zhai-parity cover logo + Chinese date + GB/T 9704 fonts + zero yellow quote boxes + non-italic Heading4 + clean Appendix TOC
    const officialMd = [
      '# 第一部分  调研背景及目标',
      '## 一、调研背景',
      '### （一）国家战略和区域经济发展要求',
      '#### 1.国家战略要求',
      '**产业规模位居全国前列。**山东省规上企业2,875家[^1]。',
      '> 数据来源：冗余引用框不应出现在公文版 Word 中',
      '# 附件 全套支撑文件（附件 1–14）',
      '## 附件 1：相关政策文件与国家标准明细表',
      '### 表 1-1 不应污染目录的附件内部子表题',
      '[^1]: 数据来源：大众日报（2026-01），[https://example.gov.cn/1](https://example.gov.cn/1)'
    ].join('\n\n');
    const officialBuf = await buildProDocxBuffer({
      title: '服装工程技术四年制职业教育本科专业调研报告',
      coverTitleLines: ['服装工程技术四年制', '职业教育本科专业调研报告'],
      organization: '山东科技职业大学',
      date: '2026年12月',
      includeCover: true,
      includeToc: true,
      styleProfile: 'campus-official',
      repoRoot,
      projectDir: tmpDir,
      markdownBody: officialMd
    });
    const offZip = readZipArchive(officialBuf);
    const offXml = offZip.get('word/document.xml')?.toString('utf8') || '';
    const offStylesXml = offZip.get('word/styles.xml')?.toString('utf8') || '';
    const offMedia = [...offZip.keys()].filter((k) => k.startsWith('word/media/'));
    assert.ok(offMedia.length >= 1, 'campus-official cover must embed bundled shanke-logo.png');
    assert.ok(offXml.includes('二〇二六年十二月'), 'campus-official cover must convert date to Chinese official numerals');
    assert.ok(offXml.includes('华文中宋') && offXml.includes('仿宋_GB2312'), 'campus-official must use 华文中宋 and 仿宋_GB2312');
    assert.ok(!offXml.includes('FAF8F2') && !offXml.includes('D99B10'), 'campus-official must have zero yellow quote boxes or gold borders');
    assert.ok(!offXml.includes('冗余引用框不应出现在公文版'), 'campus-official must drop > 数据来源 blockquotes');
    assert.ok(
      offStylesXml.includes('w:styleId="Heading4"') && !/<w:style[^>]*w:styleId="Heading4"[\s\S]*?<w:i\s*\/>/.test(offStylesXml),
      'campus-official Heading4 style must explicitly disable italics'
    );
    const tocRefs = (offXml.match(/PAGEREF toc_sec_\d+/g) || []).length;
    assert.equal(tocRefs, 4, `Appendix banner & H3/H4 inside appendix must stay out of official TOC; expected 4 TOC entries, got ${tocRefs}`);
    assert.ok(!offXml.includes('附件 全套支撑文件'), 'campus-official must omit the redundant Appendix banner cover line');

    // 6. Appendix metadata & verification column stripping regression check
    const rawDraftApp = [
      '# 附件 1 · A2 国家与区域产教政策清单',
      '**专业**：服装工程技术（280402）',
      '**检索日期**：2026-12-28',
      '**配套证据账本**：evidence_A2A3.json',
      '| 序号 | 文件名称 | 文号 | 官网链接 | 核验状态 |',
      '| --- | --- | --- | --- | --- |',
      '| A2-01 | 省级规划 | 省级规划文件，发文字号待点验 | https://example.gov.cn | ✅ 官网入口，待点验 |'
    ].join('\n');
    const cleanDraftApp = assembleSurveyReport({
      mainBodyMd: '# 第一部分 调研背景及目标\n\n正文测试。',
      attachmentFiles: { 'A2-国家与区域产教政策清单.md': rawDraftApp },
      meta: { majorCode: '280402', majorName: '服装工程技术', organization: '山东科技职业大学' },
      options: { sanitizeForPublication: true, appendStandardQuestionnaires: false }
    });
    assert.ok(!cleanDraftApp.assembledMarkdown.includes('evidence_A2A3.json'), 'must strip evidence_A2A3.json');
    assert.ok(!cleanDraftApp.assembledMarkdown.includes('检索日期'), 'must strip draft 检索日期 header');
    assert.ok(!cleanDraftApp.assembledMarkdown.includes('核验状态'), 'must strip trailing 核验状态 table column');
    assert.ok(!cleanDraftApp.assembledMarkdown.includes('待点验'), 'must strip 待点验 draft markers');
    assert.ok(!cleanDraftApp.assembledMarkdown.includes('✅'), 'must strip status emojis in official tables');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Test 9: Layer-1 Machine-Audit Hard Gate, Reviewer audit mode & Harness skill-ref spill thresholds', async () => {
  // 1. Smart spill thresholds: read_skill_reference (<=32KB) and read_project_file (<=18KB) stay unspilled, noisy web_search (>6KB) still spills
  const spec16k = '规'.repeat(16_000);
  const attach14k = '附'.repeat(14_000);
  const web8k = '网'.repeat(8_000);
  assert.equal(shouldSpillToolOutput('read_skill_reference', spec16k), false, '16KB skill reference must not spill');
  assert.equal(shouldSpillToolOutput('load_skill_guide', spec16k), false, '16KB skill guide must not spill');
  assert.equal(shouldSpillToolOutput('read_project_file', attach14k), false, '14KB project attachment must not spill');
  assert.equal(shouldSpillToolOutput('web_search', web8k), true, '8KB noisy web_search must still spill');
  const guardCheck = new HarnessGuard();
  assert.equal(guardCheck.truncateToolText(spec16k, 32_000), spec16k, 'skill reference up to 32KB must never be middle-truncated');
  assert.ok(guardCheck.truncateToolText(web8k).includes('Harness 自动截断中间'), 'default 6KB limit still truncates noisy web output');

  // 2. Machine-Audit Hard Gate catches defects cleanly
  const badDraft = [
    '# 第一部分  调研背景及目标',
    '## 一、调研背景',
    '山东省规模以上纺织服装企业达到 2,909 家，同时另一处统计显示全省规上纺织服装企业为 2,875 家，本段故意没有段首加粗并且长度超过四十五个中文字符用于触发检测。',
    '# 第二部分  调研基本情况',
    '## 一、调研内容',
    '# 第三部分  调研分析',
    '## 一、行业调研分析',
    '| 院校 | 说明 |',
    '| --- | --- |',
    '| 东华大学[^1] | 普通本科 |',
    '# 第四部分  调研结论',
    '## 一、专业设置必要性',
    '## 四、下一步待补充调研事项',
    '[^1]: 数据来源：东华大学官网（2026年），[https://www.dhu.edu.cn](https://www.dhu.edu.cn)'
  ].join('\n\n');
  const badAudit = auditSurveyReportMachineGate(badDraft);
  assert.equal(badAudit.passed, false, 'defective draft must fail Layer-1 machine audit');
  assert.equal(badAudit.tableCellFootnoteCount, 1, 'must catch 1 footnote inside table cell');
  assert.ok(badAudit.numericConflicts.some((c) => c.includes('2,875') && c.includes('2,909')), 'must catch 2,875 vs 2,909 enterprise count conflict');
  assert.ok(formatMachineAuditMarkdown(badAudit).includes('一票否决'), 'formatted table must mark fatal violations');

  // 2b. Catch empty tabular appendix, duplicate App 5/6/7 tables, duplicate H1 part & 〔Sxx〕 leaks
  const badAppAudit = auditSurveyReportMachineGate([
    '# 第一部分  调研背景及目标',
    '## 一、调研背景',
    '# 第三部分  调研分析',
    '# 第三部分  调研分析（续）',
    '引用内部码〔S-C2-04〕和 S-B1-15。',
    '## 附件 1：政策清单',
    '仅剩 3 行元信息，无表格。',
    '## 附件 5：全国企业',
    '| 指标 | 数值 |\n| --- | --- |\n| 山东省规上纺织服装企业总数及核心数据统计表 | 2875家 |',
    '## 附件 6：本省企业',
    '| 指标 | 数值 |\n| --- | --- |\n| 山东省规上纺织服装企业总数及核心数据统计表 | 2875家 |'
  ].join('\n\n'));
  assert.equal(badAppAudit.passed, false);
  assert.ok(badAppAudit.rows.some((r) => r.detail.includes('重复出现一级标题')), 'must catch duplicate # 第三部分');
  assert.ok(badAppAudit.rows.some((r) => r.detail.includes('空表附件：附件 1')), 'must catch empty Appendix 1');
  assert.ok(badAppAudit.rows.some((r) => r.detail.includes('逐字重复表格')), 'must catch duplicate App 5/6 tables');
  assert.ok(badAppAudit.rows.some((r) => r.detail.includes('内部码=2处')), 'must catch 〔S-C2-04〕 & S-B1-15');

  // 3. Machine-Audit Hard Gate passes clean official 4-part draft
  const goodDraft = [
    '# 第一部分  调研背景及目标',
    '## 一、调研背景',
    '**产业规模位居全国前列。**2024 年山东省规模以上纺织服装企业达 2,875 家，实现营业收入 3,276.04 亿元，数字化转型加速推进[^1]。',
    '## 二、调研目标',
    '本次调研围绕区域产业发展现状与高端技能人才需求开展。',
    '# 第二部分  调研基本情况',
    '## 一、调研内容',
    '围绕行业、企业、院校三个维度开展调研。',
    '## 二、调查对象',
    '涵盖行业协会、龙头企业与同类高校。',
    '## 三、调研方法与数据来源',
    '综合运用访谈法、实地调研法、问卷法与分析法。',
    '# 第三部分  调研分析',
    '## 一、行业调研分析',
    '**国家政策持续支持行业数智升级。**国家和省级行动计划明确提出推进全链条数字化改造，加快培养高端技能人才[^1]。',
    '## 二、企业调研分析',
    '**龙头企业数智转型对复合人才需求迫切。**四类核心岗位群全面向数字化设计、智能制版、数字化工艺与智能生产升级。',
    '## 三、院校调研分析',
    '**省内本科供给规模有限。**本校实践性教学学时占比实算达到 62.60%，高于 60% 的职业本科国家底线，具备显著先发优势。',
    '# 第四部分  调研结论',
    '## 一、专业设置必要性',
    '**开设本专业契合区域产业转型升级刚性需求。**区域 2,875 家规上企业亟需大批职业本科层次现场工程技术人才支撑。',
    '## 二、岗位能力需求分析',
    '**核心岗位聚焦数智融合与复杂工程问题解决。**聚焦产品设计、版型创新、工艺优化与智能生产四大岗位群能力要求。',
    '## 三、人才培养路径',
    '**构建模块化课程体系与三阶递进实训载体。**紧扣四大岗位群强化实践教学与课证融通，保障职业本科培养质量。',
    '[^1]: 数据来源：山东省工业和信息化厅（2026年），[http://gxt.shandong.gov.cn](http://gxt.shandong.gov.cn)'
  ].join('\n\n');
  const goodAudit = auditSurveyReportMachineGate(goodDraft);
  assert.equal(goodAudit.passed, true, `clean draft should pass machine audit: ${formatMachineAuditMarkdown(goodAudit)}`);
  assert.equal(goodAudit.fatalCount, 0);
  assert.equal(goodAudit.tableCellFootnoteCount, 0);
  assert.ok(goodAudit.boldLeadRatePct >= 90, `expected high bold-lead coverage, got ${goodAudit.boldLeadRatePct}%`);

  // 4. Whole-file "## 附件 1" & "## 附件 4" followed by "## 一、/## 二、" must NOT truncate into 5 metadata lines,
  // and combined B1 tables must slice cleanly into distinct Appendices 2, 3, 5, 6, 7 with zero internal source codes.
  const wholeFileA2 = [
    '## 附件 1：相关政策文件与国家标准明细表',
    '**专业名称与代码**：服装工程技术（280402）',
    '**办学层次与学制**：职业本科·四年',
    '**编制单位**：山东科技职业大学专业调研组',
    '**数据截止日期**：2026 年 12 月 29 日',
    '**使用说明**：本附件为调研阶段第 1 批附件，表内〔S1〕对应第六节。',
    '## 一、编制口径与四层结构',
    '内部收录规则。',
    '## 二、政策文件基本信息表',
    '| 序号 | 文件名称 | 文号 | 核实状态 |',
    '| --- | --- | --- | --- |',
    '| S1 | 《中华人民共和国职业教育法》 | 主席令第一一二号 | 已核 |',
    '## 六、引用来源清单',
    '| 编号 | 链接 |',
    '| --- | --- |',
    '| S1 | https://www.npc.gov.cn/ |'
  ].join('\n');
  const wholeFileA3 = [
    '## 附件 4：同类调研院校明细表',
    '**专业名称与代码**：服装工程技术（280402）',
    '**使用说明**：本附件为调研阶段第 1 批附件。',
    '## 一、院校选取口径与三分类',
    '选取规则。',
    '## 二、同类调研院校明细（14 所）',
    '| 序号 | 院校名称 | 所在地 | 来源 |',
    '| --- | --- | --- | --- |',
    '| 1 | 东华大学 | 上海 | 〔S15〕 |'
  ].join('\n');
  const combinedB1 = [
    '## 附件 B1：产业需求与人才缺口测算',
    '## 二、三级产业底座',
    '| 层级 | 指标 | 数值 | 来源 |',
    '| --- | --- | --- | --- |',
    '| 全国 | 规上纺织营收 | 49,532.1 亿元 | S-B1-01 |',
    '| 山东省 | 规上企业数 | 2,875 家 | S-B1-04 |',
    '| 潍坊市 | 规上企业数 | 547 家 | S-B1-08 |',
    '## 五、行业协会与龙头企业名录',
    '### 表 5-1 行业协会、产业组织与龙头企业',
    '| 类别 | 名称 | 关键事实/定位 | 来源 |',
    '| --- | --- | --- | --- |',
    '| 全国性行业组织 | 中国纺织工业联合会 | 行业规划主体〔S11〕 | S-B1-15、A2 表 2-1 |',
    '| 潍坊龙头 | 孚日集团 | 高密家纺龙头 | S-B1-10 |',
    '| 全省龙头 | 迪尚集团 | 威海工装龙头 | S-B1-07 |',
    '## 八、待补充与待审定清单',
    '### 8.2 待补充（责任部门）',
    '| 序号 | 缺口 | 责任部门 |',
    '| --- | --- | --- |',
    '| 1 | 潍坊市规上纺织服装企业名录 | 校企合作处 |'
  ].join('\n');
  const sampleC2 = [
    '## 一、三维层次对比',
    '| 对比维度 | 高职专科 | 职业本科 | 应用型本科 |',
    '| --- | --- | --- | --- |',
    '| 培养目标 | 规范执行 | 复杂工程问题解决〔S-C2-04〕 | 机理研发 |'
  ].join('\n');
  const fixedAsm = assembleSurveyReport({
    mainBodyMd: goodDraft,
    attachmentFiles: {
      'A2-国家与区域产教政策清单.md': wholeFileA2,
      'A3-同类院校建设对标表.md': wholeFileA3,
      'B1-产业需求与人才缺口测算.md': combinedB1,
      'C2-三维层次对比与岗任能证课五维转化.md': sampleC2
    },
    meta: { majorCode: '280402', majorName: '服装工程技术', organization: '山东科技职业大学' },
    options: { sanitizeForPublication: true, appendStandardQuestionnaires: true }
  });
  const fixedAudit = auditSurveyReportMachineGate(fixedAsm.assembledMarkdown);
  assert.equal(fixedAudit.passed, true, `re-assembled whole-file A2/A3 + combined B1 must pass Layer-1 gate: ${formatMachineAuditMarkdown(fixedAudit)}`);
  assert.ok(fixedAsm.assembledMarkdown.includes('《中华人民共和国职业教育法》'), 'Appendix 1 must keep full policy table from whole-file A2');
  assert.ok(fixedAsm.assembledMarkdown.includes('东华大学'), 'Appendix 4 must keep full college table from whole-file A3');
  assert.ok(!fixedAsm.assembledMarkdown.includes('使用说明：本附件为调研阶段'), 'must strip draft 使用说明 header');
  assert.ok(!fixedAsm.assembledMarkdown.includes('S-B1-15') && !fixedAsm.assembledMarkdown.includes('〔S11〕') && !fixedAsm.assembledMarkdown.includes('〔S-C2-04〕'), 'must strip internal source codes');
  assert.ok(!fixedAsm.assembledMarkdown.includes('A2 表 2-1'), 'must strip A2 表 2-1 internal cross-ref from Appendix 2');
  const app3Sec = fixedAsm.assembledMarkdown.split('## 附件 3：')[1]?.split('## 附件 4：')[0] || '';
  assert.ok(app3Sec.includes('孚日集团') && !app3Sec.includes('责任部门'), 'Appendix 3 must pull real enterprises, never the gap table');
  const app5Sec = fixedAsm.assembledMarkdown.split('## 附件 5：')[1]?.split('## 附件 6：')[0] || '';
  const app6Sec = fixedAsm.assembledMarkdown.split('## 附件 6：')[1]?.split('## 附件 7：')[0] || '';
  const app7Sec = fixedAsm.assembledMarkdown.split('## 附件 7：')[1]?.split('## 附件 8：')[0] || '';
  assert.ok(app5Sec.includes('49,532.1') || app5Sec.includes('中国纺织工业联合会'), 'Appendix 5 must hold national rows');
  assert.ok(app6Sec.includes('迪尚集团'), 'Appendix 6 must hold provincial rows');
  assert.ok(app7Sec.includes('孚日集团'), 'Appendix 7 must hold municipal rows');
  assert.notEqual(app5Sec.trim(), app6Sec.trim());
  assert.notEqual(app6Sec.trim(), app7Sec.trim());

  // 5. Locked Part-1 macro opening & concise <=22-char bold-lead gate check:
  // Must REJECT Image-2 style Part-1 (### subheadings, bureaucratic opening, 36-char comma bold lead, 758/18.88%/另行锚定)
  const badPart1Draft = [
    '# 第一部分  调研背景及目标',
    '## 一、调研背景',
    '### （一）政策依据与专业设置要求',
    '**职业本科已是法定办学层次，专业设置须以区域产业需求与岗位需求论证为前提。**2022年修订的《职业教育法》将本科层次职业教育列入法定职业教育层次。',
    '**本专业尚未印发 2025 版国家教学标准，需求论证的标准依据须另行锚定。**教育部于2025年2月印发758项新版职业教育专业教学标准，覆盖率为 64÷339＝18.88%。',
    '## 二、调研目标',
    '1. 摸清区域产业发展现状。'
  ].join('\n\n');
  const badP1Audit = auditSurveyReportMachineGate(badPart1Draft);
  assert.equal(badP1Audit.passed, false);
  assert.ok(badP1Audit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('擅自增设三级子标题')), 'must block ### subheadings inside Part 1');
  assert.ok(badP1Audit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('758')), 'must block 758/覆盖率/另行锚定 internal chatter in Part 1');
  assert.ok(badP1Audit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('段首加粗过长')), 'must block overlong comma-compound bold leads (>22 chars)');

  // 5b. Bloated Part-1 paragraph (>420 chars) & wrong '职业资格证书' terminology check
  const bloatedPart1 = [
    '# 第一部分  调研背景及目标',
    '## 一、调研背景',
    `**生产规模全球第一。**${'中国纺织服装产业规模居全球前列，山东及潍坊全产业链协同发展。'.repeat(18)}`,
    '## 二、调研目标',
    '1. 理清服装制版师等职业资格证书的等级衔接。'
  ].join('\n\n');
  const bloatedAudit = auditSurveyReportMachineGate(bloatedPart1);
  assert.equal(bloatedAudit.passed, false, '450+ char bloated Part-1 paragraph must fail hard gate');
  assert.ok(bloatedAudit.rows.some((r) => r.detail.includes('偏长')), 'must flag bloated Part-1 paragraph');
  assert.ok(bloatedAudit.numericConflicts.some((c) => c.includes('职业资格证书')), 'must catch 职业资格证书 misuse');

  // 6. Deterministic splicing & auto-upgrade of core Part-3 tables (表3-2-1, 表3-3-1, 表3-3-2) from B2 & A3
  const richB2 = [
    '# B2 岗位能力阶梯与典型工作任务',
    '表3-2-1 服装企业就业岗位典型工作任务分析对比表',
    '| 序号 | 岗位类型 | 岗位名称 | 典型工作任务 | 职业岗位能力 |',
    '| :---: | :--- | :--- | :--- | :--- |',
    ...Array.from({ length: 12 }, (_, idx) => {
      const grp = ['产品设计类', '版型创新类', '工艺优化类', '智能生产类'][Math.floor(idx / 3)];
      const tier = ['助理岗', '核心岗*', '研发岗'][idx % 3];
      return `| ${idx + 1} | ${grp} | ${grp}${tier} | 1.任务A<br>2.任务B<br>3.任务C | 1.能力A<br>2.能力B<br>3.能力C |`;
    })
  ].join('\n');
  const richA3 = [
    '# A3 同类院校建设对标表',
    '## 附件 4：同类调研院校明细表',
    '| 序号 | 院校名称 | 学校类型 | 所在地 | 来源 |',
    '| :---: | :--- | :--- | :--- | :---: |',
    ...Array.from({ length: 12 }, (_, idx) => `| ${idx + 1} | 示例高校${idx + 1} | 公办本科 | 山东省 | 〔S${idx + 15}〕 |`),
    '### 山东省同类本科近5年招生计划',
    '| 序号 | 学校名称 | 专业名称 | 2022年招生计划 | 2023年招生计划 | 2024年招生计划 | 2025年招生计划 | 2026年招生计划 | 来源 |',
    '| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
    '| 1 | 青岛大学 | 服装设计与工程 | 90 | 84 | 24 | 40 | 30 | S19 |',
    '| 2 | 德州学院 | 服装设计与工程 | 87 | 40 | 40 | 81 | 81 | S21 |',
    '| 合计 | — | — | 177 | 124 | 64 | 121 | 111 | — |'
  ].join('\n');
  const lazyMain = [
    '# 第一部分  调研背景及目标',
    '## 一、调研背景',
    '**生产规模全球第一。**中国是全球最大的纺织服装生产国与出口国，山东规上企业2,875家。',
    '## 二、调研目标',
    '1. 摸清产业需求底数。',
    '# 第二部分  调研基本情况',
    '## 一、调研内容',
    '调研行业、企业、院校。',
    '## 二、调查对象',
    '行业组织、企业、院校。',
    '## 三、调研方法与数据来源',
    '访谈法、实地法、问卷法、分析法。',
    '# 第三部分  调研分析',
    '## 一、行业调研分析',
    '### （一）国家战略和区域经济发展要求',
    '**国家政策支持产业发展。**推动全链条数字化转型。',
    '### （二）行业高端技能人才需求',
    '**行业高端技能人才紧缺。**复合人才需求持续增长。',
    '## 二、企业调研分析',
    '### （一）企业发展现状',
    '**企业数智转型加速。**产线升级推进。',
    '### （二）企业高端技能岗位需求情况',
    '聚焦四大岗位群。',
    '### （三）企业高端技能岗位能力需求情况',
    '表3-2-1 简表\n| 岗位群 | 说明 |\n| --- | --- |\n| 产品设计类 | 缩水一行 |',
    '## 三、院校调研分析',
    '表3-3-1 调研院校名单\n| 层次 | 名单 |\n| --- | --- |\n| 本科 | 逐校名单见附件 4 |',
    '### （一）本专业高端技能人才供给情况',
    '表3-3-2 招生计划\n| 院校 | 招生计划 |\n| --- | --- |\n| 青岛大学 | 【待学校补充：招生就业处】 |',
    '### （二）人才培养目标定位分析',
    '定位职业本科。',
    '### （三）实习实训建设情况',
    '对标实训标准。',
    '### （四）课程开设情况',
    '实践性教学学时占比 62.60%。',
    '### （五）毕业生就业反馈情况',
    '详见附件 11。',
    '# 第四部分  调研结论',
    '## 一、专业设置必要性',
    '### （一）高端技能人才紧缺，难以满足区域产业转型升级的现实需要',
    '**需求持续释放。**急需高端技能人才。',
    '### （二）院校高端技能人才供应不足',
    '**供给层次错配。**职业本科布点稀少。',
    '## 二、岗位能力需求分析',
    '**能力向数智复合跃迁。**聚焦四大岗位群。',
    '## 三、人才培养路径',
    '### （一）专业结构与课程体系',
    '**构建模块化课程体系。**对接核心岗位。',
    '### （二）教学改革',
    '**推进五金建设革新。**落实三阶递进。'
  ].join('\n\n');

  // Before splicing, Layer-1 audit must catch all 3 lazy shrunken tables + 招生就业处 misattribution
  const lazyAudit = auditSurveyReportMachineGate(lazyMain);
  assert.equal(lazyAudit.passed, false);
  assert.ok(lazyAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('表3-2-1被缩水')), 'must catch shrunken 表3-2-1');
  assert.ok(lazyAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('表3-3-1被偷懒缩成汇总行')), 'must catch lazy 表3-3-1');
  assert.ok(lazyAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('招生就业处')), 'must catch external enrollment dumped on 招生就业处');

  // After deterministic assembleSurveyReport with full A2/A3/B1/B2/C2, all 3 core tables & 14 appendices pass 100%!
  const upgradedAsm = assembleSurveyReport({
    mainBodyMd: lazyMain,
    attachmentFiles: {
      'A2-国家与区域产教政策清单.md': wholeFileA2,
      'A3-同类院校建设对标表.md': richA3,
      'B1-产业需求与人才缺口测算.md': combinedB1,
      'B2-岗位能力阶梯与典型工作任务.md': richB2,
      'C2-三维层次对比与岗任能证课五维转化.md': sampleC2
    },
    meta: { majorCode: '280402', majorName: '服装工程技术', serviceProvince: '山东省', organization: '山东科技职业大学' },
    options: { sanitizeForPublication: true, appendStandardQuestionnaires: true }
  });
  const upgradedAudit = auditSurveyReportMachineGate(upgradedAsm.assembledMarkdown);
  assert.equal(upgradedAudit.passed, true, `auto-spliced 3 core tables must pass Layer-1 gate: ${formatMachineAuditMarkdown(upgradedAudit)}`);
  assert.ok(upgradedAsm.assembledMarkdown.includes('示例高校12'), '表3-3-1 must list all 12 individual colleges');
  assert.ok(upgradedAsm.assembledMarkdown.includes('| 90 | 84 | 24 | 40 | 30 |'), '表3-3-2 must preserve 5-year enrollment numbers');
  assert.ok(upgradedAsm.assembledMarkdown.includes('智能生产类研发岗'), '表3-2-1 must preserve all 12 rows from B2');

  // 7. V2112 blind-test regressions: strip 证据 S42–S50 col, keep 山东凯泰超纤 in Appendix 3,
  //    prevent Appendix 2 metrics mis-routing, and realign shifted C1 Appendix 9–13 slots
  const v2112B1 = [
    '# B1 产业与岗位需求调研',
    '### 表1 产业规模总表',
    '| 层级 | 指标 | 数值 | 年份与口径 | 证据 |',
    '| --- | --- | --- | --- | --- |',
    '| 全国 | 规上纺织营收 | 49,532.1亿元 | 2024年 | S47 |',
    '| 全省 | 规上纺织服装企业 | 2,909家 | 2026年1月 | S43 |',
    '| 潍坊市 | 规上服装企业 | 547家 | 2025年 | S42 |',
    '### 表4 山东省纺织服装重点企业名录表（3 家）',
    '| 序号 | 企业名称 | 所在地 | 主营方向 | 相关性 | 证据 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1 | 魏桥纺织 | 滨州市 | 棉纺 | 工艺 | S43 |',
    '| 2 | 山东凯泰超纤 | 潍坊昌邑市柳疃镇 | 超纤绒面革 | 材料检测 | S46 |',
    '| 3 | 富润纺织 | 潍坊昌邑市 | 印染 | 印染工艺 | S46 |'
  ].join('\n');
  const shiftedC1 = [
    '# C1 校本条件与问卷',
    '## 附件 9：校本条件对标表（填报台账）',
    '| 序号 | 指标 | 填报值 |',
    '| --- | --- | --- |',
    '| 1 | 实训室 | 待补 |',
    '## 附件 10：行业企业调研问卷（企业卷·26 题）',
    '1. 企业所属行业（单选）',
    '## 附件 11：同类院校调研问卷（院校卷·25 题）',
    '1. 贵校名称',
    '## 附件 12：毕业生跟踪调研问卷（26 题）',
    '1. 毕业年份',
    '## 附件 13：深度访谈大纲（企业版·院校版）',
    '### （一）行业企业深度访谈大纲',
    '1. 企业用工结构变化？',
    '### （二）同类院校深度访谈大纲',
    '1. 贵校课程学时分配？'
  ].join('\n');
  const cleanV2112 = assembleSurveyReport({
    mainBodyMd: lazyMain,
    attachmentFiles: {
      'A2-国家与区域产教政策清单.md': wholeFileA2,
      'A3-同类院校建设对标表.md': richA3,
      'B1-产业与岗位需求调研.md': v2112B1,
      'B2-就业岗位与典型工作任务分析.md': richB2,
      'C1-校本条件与问卷调研诊断.md': shiftedC1,
      'C2-下游人培能力项与课程建议清单.md': sampleC2
    },
    meta: { majorCode: '280402', majorName: '服装工程技术', serviceProvince: '山东省', serviceCity: '潍坊市', organization: '山东科技职业大学' },
    options: { sanitizeForPublication: true, appendStandardQuestionnaires: true }
  });
  assert.ok(!/\|\s*S4[36]\s*\|/.test(cleanV2112.assembledMarkdown), '证据 column with S43/S46 must be stripped');
  assert.ok(cleanV2112.assembledMarkdown.includes('山东凯泰超纤'), 'Appendix 3 must preserve 山东凯泰超纤 without dropping non-keyword rows');
  const app2Block = cleanV2112.assembledMarkdown.split('## 附件 2：')[1]?.split('## 附件 3：')[0] || '';
  assert.ok(app2Block.includes('行业组织名称') && !app2Block.includes('2,909家'), 'Appendix 2 must not mis-route Table 1 metrics');
  const app9Block = cleanV2112.assembledMarkdown.split('## 附件 9：')[1]?.split('## 附件 10：')[0] || '';
  const app12Block = cleanV2112.assembledMarkdown.split('## 附件 12：')[1]?.split('## 附件 13：')[0] || '';
  const app13Block = cleanV2112.assembledMarkdown.split('## 附件 13：')[1]?.split('## 附件 14：')[0] || '';
  assert.ok(app9Block.includes('企业所属行业') && !app9Block.includes('校本条件对标表'), 'Appendix 9 must realign to enterprise questionnaire');
  assert.ok(app12Block.includes('贵校课程学时分配') && !app12Block.includes('企业用工结构变化'), 'Appendix 12 must contain only college interview outline');
  assert.ok(app13Block.includes('企业用工结构变化') && !app13Block.includes('贵校课程学时分配'), 'Appendix 13 must contain only enterprise interview outline');
  const cleanV2112Audit = auditSurveyReportMachineGate(cleanV2112.assembledMarkdown);
  assert.equal(cleanV2112Audit.passed, true, `patched V2112 assembly must pass Layer-1 gate: ${formatMachineAuditMarkdown(cleanV2112Audit)}`);

  // 8. 5-block per-chapter footnote global renumbering (prevents 35/54 footnote mismatch caught by 260304 Red-Team Reviewer!)
  const ch1 = '# 第一部分\n全国产量增长 28%[^1]，出口强劲[^2]。\n\n[^1]: 国家数据局2025\n[^2]: 海关总署2025';
  const ch2 = '# 第三部分\n山东核心产业 1900 亿[^1]，机器人增长 77.8%[^2]，外部引用[^S99]。\n\n[^1]: 山东省工信厅2026\n[^2]: 山东省统计口径2026';
  const mergedFns = mergeMainBodyPartsWithRenumberedFootnotes([ch1, ch2]);
  assert.equal(mergedFns.renumbered, true);
  assert.equal(mergedFns.totalFootnotes, 4);
  assert.ok(mergedFns.merged.includes('全国产量增长 28%[^1]') && mergedFns.merged.includes('[^1]: 国家数据局2025'));
  assert.ok(mergedFns.merged.includes('山东核心产业 1900 亿[^3]') && mergedFns.merged.includes('[^3]: 山东省工信厅2026'));
  assert.ok(mergedFns.merged.includes('机器人增长 77.8%[^4]') && mergedFns.merged.includes('[^4]: 山东省统计口径2026'));
  assert.ok(mergedFns.merged.includes('外部引用[^S99]'), 'external ledger footnote IDs must stay untouched');
  // Duplicate [^1]: defs must trigger Layer-1 fatal gate
  const dupFnAudit = auditSurveyReportMachineGate(`${ch1}\n\n${ch2}`);
  assert.ok(dupFnAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('重复脚注定义=2')), 'must flag duplicate footnote definitions as fatal');

  // 9. V1.2 Red-Team leak guard: 本体知识库 must not leave orphan 本体; 项目已审定 / 本轮未取得 / 【待核】 must be sanitized and caught by Layer-1; _bak_ files must never shadow active appendices
  const leakDraft = '2026年（见本体知识库收录原文，官网发布日期待核）；来源：项目已审定标杆院校清单；本轮未取得标准正文，数值【待核原件】；工业机器人本体装配。';
  const cleanedLeak = sanitizeOfficialProse(leakDraft, { majorCode: '260304', majorName: '机器人技术', organization: '山东科技职业大学' });
  assert.ok(!/本体公开权威标准|本体知识库|项目已审定|本轮未取得|【待核/.test(cleanedLeak), `sanitizer must clear all residual internal phrases, got: ${cleanedLeak}`);
  assert.ok(cleanedLeak.includes('工业机器人本体装配'), 'must preserve legitimate technical term 机器人本体');
  const leakAudit = auditSurveyReportMachineGate(`# 第一部分\n${leakDraft}\n`);
  assert.ok(leakAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('本体库/本体系统词')), 'Layer-1 must flag 本体知识库');
  assert.ok(leakAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('内部核验/批次词')), 'Layer-1 must flag 项目已审定/本轮未取得/待核');

  // 10. Appendix batch-code table number auto-renumbering (表 A2-1 -> 表1-1, 表 B1-1 -> 表2-1, 表 C2-1 -> 表8-1, 表A10-1 -> 表10-1, 表A14-1/2 -> 表14-1/2)
  const batchCodeAssembled = assembleSurveyReport({
    mainBodyMd: lazyMain,
    attachmentFiles: {
      '附件A2_政策依据.md': '## 附件 1：国家与区域产教政策清单\n\n**表 A2-1 国家层面主要政策依据**\n\n| 序号 | 政策文件 | 网址 |\n| :-: | :--- | :--- |\n| 1 | 关键要素改革意见 | https://www.moe.gov.cn/ |\n\n表 A2-1 注：以上为公开政策。',
      '附件B1_产业需求.md': '## 二、权威行业组织\n\n**表 B1-1 权威行业组织明细**\n\n| 序号 | 组织全称 | 级别 |\n| :-: | :--- | :-: |\n| 1 | 中国机械工业联合会 | 全国 |\n\n表 B1-1 注：公开核查。',
      '附件C2_三维层次.md': '## 附件 8：三类教育层次三维定位区分总表\n\n**表 C2-1 三类教育层次三维定位区分总表**\n\n| 序号 | 区分维度 | 高职专科 | 职业本科 | 应用型本科 |\n| :-: | :--- | :--- | :--- | :--- |\n| 1 | 培养目标 | 规范执行 | 复杂工程问题解决 | 机理研发 |\n\n表 C2-1 注：对照表。'
    },
    meta: { majorCode: '280402', majorName: '服装工程技术', serviceProvince: '山东省', serviceCity: '潍坊市', organization: '山东科技职业大学' },
    options: { sanitizeForPublication: true, appendStandardQuestionnaires: true }
  });
  assert.ok(batchCodeAssembled.assembledMarkdown.includes('**表1-1 国家层面主要政策依据**'), 'Appendix 1 must rewrite 表 A2-1 -> 表1-1');
  assert.ok(batchCodeAssembled.assembledMarkdown.includes('表1-1 注：以上为公开政策'), 'Appendix 1 inline ref 表 A2-1 注 must rewrite -> 表1-1 注');
  assert.ok(batchCodeAssembled.assembledMarkdown.includes('表2-1 权威行业组织明细'), 'Appendix 2 must rewrite 表 B1-1 -> 表2-1');
  assert.ok(batchCodeAssembled.assembledMarkdown.includes('**表8-1 三类教育层次三维定位区分总表**'), 'Appendix 8 must rewrite 表 C2-1 -> 表8-1');
  assert.ok(batchCodeAssembled.assembledMarkdown.includes('表10-1 同类院校现行专业课程类别及学时分配填报表'), 'Appendix 10 must use 表10-1');
  assert.ok(batchCodeAssembled.assembledMarkdown.includes('表14-1 服装工程技术专业实地调研与专家论证现场照片归档清单'), 'Appendix 14 must use 表14-1');
  assert.ok(batchCodeAssembled.assembledMarkdown.includes('表14-2 校本待补充数据分部门采集责任台账'), 'Appendix 14 must use 表14-2');
  assert.ok(!/表\s*(?:A2-1|B1-1|C2-1|A10-1|A14-1|A14-2)/.test(batchCodeAssembled.assembledMarkdown), 'no batch-code table numbers may remain after assembly');
  const batchTableLeakGate = auditSurveyReportMachineGate('# 第一部分\n测试\n\n## 附件 2：行业组织\n\n**表 B1-1 行业组织明细**\n');
  assert.ok(batchTableLeakGate.rows.some((r) => r.severity === 'fatal' && r.detail.includes('内部码=')), 'Layer-1 must catch leaked 表 B1-1');

  // 11. Deep-URL backfill, footnote dedup, 返修率 preservation, Appendix 8 dedup, Layer-1 link/contradiction fatal gates, and DOCX preview footnotes
  const repairPreserved = sanitizeOfficialProse('通过工艺优化降低返修率，经红队返修后本轮形成终稿。', {
    majorCode: '280402',
    majorName: '服装工程技术',
    organization: '山东科技职业大学'
  });
  assert.ok(repairPreserved.includes('降低返修率'), 'must preserve manufacturing term 返修率');
  assert.ok(!repairPreserved.includes('修订完善率'), 'must NEVER mangle 返修率 into 修订完善率');
  assert.ok(repairPreserved.includes('修订完善') && !repairPreserved.includes('本轮'), 'must clean 红队返修 and 本轮');

  const dedupMain = [
    '# 第一部分  调研背景及目标',
    '全省纺织企业 5 万家[^1]，数字化转型覆盖率 95%[^2]，政策明确 2030 目标[^3]。',
    '[^1]: 数据来源：[山东省人民政府新闻办公室](http://www.shandong.gov.cn)（“十四五”时期经济社会发展成就新闻发布会，2026年1月13日）',
    '[^2]: 数据来源：[山东省人民政府新闻办公室](http://www.shandong.gov.cn)（“十四五”时期经济社会发展成就新闻发布会，2026年1月13日）',
    '[^3]: 山东省工业和信息化厅《山东省纺织服装产业高质量发展行动计划（2026—2030年）》'
  ].join('\n\n');
  const dedupAsm = assembleSurveyReport({
    mainBodyMd: dedupMain,
    attachmentFiles: {
      'B1-产业调研.md': '发布会原文：http://xm.shandong.gov.cn/art/2026/1/14/art_24617_10350177.html （山东省人民政府新闻办公室“十四五”时期经济社会发展成就新闻发布会，2026年1月13日）',
      'C2-三维对照.md': '## 附件 8：应用型本科、职业本科与高职专科三维对比分析表\n\n| 定位维度 | 高职专科层 | 职业本科层 | 普通本科层 |\n| :--- | :--- | :--- | :--- |\n| 代表性专业核心课程对照（详表见表 8-3） | 服装结构设计 | 女装版型设计、服装IE技术 | 服装材料学 |'
    },
    meta: { majorCode: '280402', majorName: '服装工程技术', serviceProvince: '山东省', organization: '山东科技职业大学' },
    options: { sanitizeForPublication: true, appendStandardQuestionnaires: false }
  });
  assert.equal(dedupAsm.stats.footnotesCompiled, 2, 'identical footnotes [^1] and [^2] must deduplicate into 2 total defs');
  assert.ok(dedupAsm.assembledMarkdown.includes('http://xm.shandong.gov.cn/art/2026/1/14/art_24617_10350177.html'), 'bare homepage URL must auto-upgrade to verified deep URL from B1');
  assert.ok(dedupAsm.assembledMarkdown.includes('[^2]: 数据来源：山东省工业和信息化厅'), 'missing 数据来源： prefix must auto-normalize');
  assert.ok(!dedupAsm.assembledMarkdown.includes('8. 代表性核心课程对比'), 'Appendix 8 must NOT append duplicate course row when 代表性专业核心课程对照 exists');
  assert.ok(!dedupAsm.assembledMarkdown.includes('详表见表 8-3'), 'dangling 表 8-3 ref must be stripped when absent');

  // Layer-1 must flag 0 deep URLs across >=8 external footnotes as FATAL, and flag 修订完善率 & Appendix 3 completed-survey contradiction
  const badLinksMd = [
    '# 第一部分  调研背景及目标',
    '尚未收回有效样本，问卷发放数【待学校补充：招生就业处】，降低修订完善率。' +
      Array.from({ length: 8 }, (_, i) => `数据${i + 1}[^${i + 1}]`).join('；'),
    '## 附件 3：代表性调研企业信息表',
    '| 序号 | 企业名称 | 调研方式 |',
    '| :-: | :--- | :--- |',
    '| 1 | 鲁泰纺织 | 企业问卷＋深度访谈 |',
    ...Array.from({ length: 8 }, (_, i) => `[^${i + 1}]: 数据来源：[省工信厅](http://gxt.shandong.gov.cn)（2026年行动计划新闻发布会第${i + 1}项）`)
  ].join('\n');
  const badLinksAudit = auditSurveyReportMachineGate(badLinksMd);
  assert.ok(badLinksAudit.rows.some((r) => r.category === '溯源核验' && r.severity === 'fatal' && r.detail.includes('含原文深链=0')), 'Layer-1 must reject reports with 0 verifiable deep URLs as FATAL');
  assert.ok(badLinksAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('返修率')), 'Layer-1 must flag 修订完善率');
  assert.ok(badLinksAudit.rows.some((r) => r.severity === 'fatal' && r.detail.includes('已完成态')), 'Layer-1 must flag Appendix 3 completed-survey contradiction');

  // DOCX build + extractDocxStructuredPreview must preserve clickable footnotes & visible URLs
  const fnDocx = await buildProDocxBuffer({
    title: '脚注链接核验',
    markdownBody: '# 第一部分\n\n全省企业 5 万家[^1]。\n\n[^1]: 数据来源：[省政府新闻办](http://xm.shandong.gov.cn/art/2026/1/14/art_24617_10350177.html)（2026年发布会）',
    styleProfile: 'campus-official'
  });
  const fnPrev = extractDocxStructuredPreview(fnDocx);
  assert.ok(fnPrev && fnPrev.footnotes && fnPrev.footnotes.length === 1, 'extractDocxStructuredPreview must include parsed footnotes[]');
  assert.ok(fnPrev.footnotes[0]!.runs.some((r) => r.href === 'http://xm.shandong.gov.cn/art/2026/1/14/art_24617_10350177.html'), 'DOCX preview footnote must carry clickable href');
  assert.ok(fnPrev.footnotes[0]!.text.includes('http://xm.shandong.gov.cn/art/2026/1/14/art_24617_10350177.html'), 'Word footnote must display verifiable URL visibly');
  assert.ok(fnPrev.blocks.some((b) => (b.runs || []).some((r) => r.sup && r.footnoteId === 1)), 'DOCX preview body must carry superscript footnote ref');
});
