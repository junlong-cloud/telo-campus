import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer } from './app.js';
import { getBotByIdOrSlug, listBotsForUser } from './bots.js';
import { assessDelegationQuality, selectAutoInjectedSkills } from './bot-intelligence.js';
import { getSkillDetailForUser, listSkillsForUser, readSkillReferenceForUser } from './catalog.js';
import { listProjectFilesForUser, readProjectFileBufferByNameForUser, upsertProjectFileForUser } from './files.js';
import { buildCompactDelegationDigest, HarnessGuard } from './harness.js';
import { detectPhantomDeliveryClaim } from './pi-runtime.js';
import { readProjectContextCardRaw } from './project-context.js';
import { readZipArchive } from './pptx-studio.js';

interface ParsedSseEvent {
  event: string;
  data: any;
}

interface CheckResult {
  id: string;
  category: string;
  passed: boolean;
  detail: string;
}

export interface SurveyDocxAudit {
  sizeBytes: number;
  textChars: number;
  headingCount: number;
  tableCount: number;
  tblHeaderCount: number;
  cantSplitCount: number;
  hasCover: boolean;
  hasToc: boolean;
  hasHeader: boolean;
  hasFooter: boolean;
  embeddedMediaCount: number;
  tableCaptionKeepNextCount: number;
  styledGapTagCount: number;
  rawMarkdownLeakCount: number;
  fabricatedSampleClaimCount: number;
  gapMarkerCount: number;
  requiredSectionsHit: number;
  requiredSectionsTotal: number;
}

export interface SurveyBotEvalSummary {
  runMode: 'deterministic-pi-orchestration';
  baseSource: 'external-l0-dir' | 'builtin-public-l0-fixture';
  skillMdChars: number;
  skillReferences: string[];
  campusSkillAutoTriggered: boolean;
  talentPlanShadowed: boolean;
  expectedAttachments: string[];
  createdAttachments: string[];
  attachmentCompliancePct: number;
  parallelOverlapMs: number;
  fastTierCalls: number;
  fastTierMatched: number;
  strongTierCalls: number;
  strongTierMatched: number;
  compactInputChars: number;
  compactOutputChars: number;
  compactReductionPct: number;
  compactKeyFactsHit: number;
  compactKeyFactsTotal: number;
  coordinatorPhaseResets: number;
  mdQualityGateCaught: boolean;
  phantomClaimBlocked: boolean;
  handoffJsonValid: boolean;
  projectContextSynced: boolean;
  docxAudit: SurveyDocxAudit | null;
  checksPassed: number;
  checksTotal: number;
  checks: CheckResult[];
}

// Built-in public/official L0 fixture excerpts (MOE / OSTA public documents only, zero school-private secrets)
const PUBLIC_L0_FIXTURES: Record<string, string> = {
  'L0-major_profile.json': JSON.stringify(
    {
      major_code: '280402',
      major_name: '服装工程技术',
      education_level: '职业本科',
      study_years: 4,
      degree: '工学学士',
      major_category: '轻工纺织大类（28）',
      major_class: '纺织服装类（2804）',
      industry_gb_t_4754: '纺织服装、服饰业（18）',
      official_standards: {
        has_2025_bk_teaching_standard: false,
        note: '经核实教育部2025年758项新版职业教育专业教学标准（含全部64项职业本科标准），轻工纺织大类暂未印发职业本科教学标准，国家权威主依据为《职业教育专业简介（2022年修订）·2804纺织服装类》，辅以相近职本350105服装与服饰设计（2025）与同群高职专科480402服装设计与工艺（2025）参照。'
      },
      verified_occupations_osta_2022: [
        { code: '2-02-23-05', name: '服装工程技术人员' },
        { code: '2-09-06-02', name: '服装设计人员' },
        { code: '6-05-01-01', name: '服装制版师', standard: '人社厅发〔2019〕101号', student_level: '四级/中级工（在校应届生直报）；三级/高级工（须先取四级）' },
        { code: '6-05-01-02', name: '裁剪工', standard: '人社厅发〔2021〕92号', student_level: '四级/中级工（在校应届生直报）；三级/高级工（须先取四级）' },
        { code: '6-05-01-03', name: '缝纫工', standard: '人社厅发〔2021〕92号', student_level: '四级/中级工（在校应届生直报）；三级/高级工（须先取四级）' }
      ],
      four_post_groups: ['产品设计类', '版型创新类', '工艺优化类', '智能生产类']
    },
    null,
    2
  ),
  'L0-280402-教育部2022专业简介.md': [
    '# 教育部《职业教育专业简介（2022年修订）》—— 280402 服装工程技术（职业本科）',
    '- 专业代码：280402；专业名称：服装工程技术；基本修业年限：四年；授予学位：工学学士。',
    '- 职业面向：面向服装工程技术人员、服装设计人员、服装制版人员等职业。',
    '- 培养目标定位：培养德智体美劳全面发展，掌握扎实的科学文化基础和服装设计、服装结构、工艺生产、智能管理等知识，具备服装产品设计、版型设计、工艺设计、智能生产管理等能力的高层次技术技能人才。',
    '- 专业基础课程：中外服装史、服装款式设计与表达、服装人体工程学、数字化设计技术、市场营销、纺织服装材料应用、服装设备使用与维修。',
    '- 专业核心课程：服装版型设计与工艺、服装工业制版、服装CAD应用、服装三维虚拟设计、智能化生产管理、服装立体裁剪、服装产品设计、服装生产技术。',
    '- 职业类证书举例：纺织面料开发、服装陈列设计。',
    '- 接续专业硕士领域：纺织工程、艺术设计；二级学科：服装设计与工程、设计艺术学。'
  ].join('\n'),
  'L0-国家核心政策与标准摘要.md': [
    '# 国家职业本科核心政策与教学标准核验摘要',
    '1. 教职成〔2026〕1号（教育部，2026年2月4日）：深化专业、课程、教材、教师、实习实训五大教学关键要素改革，建立头部企业/高水平学校/行业组织“三组长”机制与“三张清单”。',
    '2. 教职成厅〔2021〕1号（教育部办公厅，2021年1月22日）：本科层次职业教育专业设置管理办法（试行）。全校师生比不低于1:18、专业生师比不低于1:20、高级职称>=30%、研究生>=50%、博士>=15%、双师>=50%、兼职教师承担专业课>=20%、实践课时>=50%、生均仪器设备>=1万元、年社会培训>=2倍在校生。',
    '3. 教育部2025年758项新版职业教育专业教学标准（2025年2月11日）：含64项职业本科标准、471项高职专科标准、223项中职标准；职业本科实践性教学学时原则上不少于总学时的60%，一般不要求撰写毕业论文，以工艺改进、产品设计、技术创新等毕业设计替代。',
    '4. 教职成〔2021〕4号（教育部等八部门，2021年12月31日）：职业学校学生实习管理规定，明确1个“严禁”、27个“不得”及三方协议不可删减。',
    '5. 教材〔2019〕3号（教育部，2019年12月16日）：职业院校教材管理办法，倡导活页式、工作手册式新形态教材，不得以岗位培训教材替代专业课教材。',
    '6. 教师〔2023〕9号（教育部等四部门，2023年8月29日）：职业学校兼职教师管理办法，兼职教师占比一般不超过30%，一般应具有中级以上职称或高级工以上技能等级。'
  ].join('\n')
};

function makeOpenAiSse(opts: {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  model?: string;
}): string {
  const chunks: string[] = [];
  const base = {
    id: 'chatcmpl-survey-eval',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: opts.model || 'survey-strong-model'
  };
  if (opts.text) {
    chunks.push(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: 'assistant', content: opts.text }, finish_reason: null }]
      })}\n\n`
    );
  }
  if (opts.toolCalls && opts.toolCalls.length > 0) {
    opts.toolCalls.forEach((tc, idx) => {
      chunks.push(
        `data: ${JSON.stringify({
          ...base,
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
    });
    chunks.push(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
      })}\n\n`
    );
  } else {
    chunks.push(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
      })}\n\n`
    );
  }
  chunks.push('data: [DONE]\n\n');
  return chunks.join('');
}

async function consumeSseStream(
  res: Response,
  onEvent?: (ev: ParsedSseEvent) => void | Promise<void>
): Promise<ParsedSseEvent[]> {
  assert.ok(res.body, 'SSE response must have body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const events: ParsedSseEvent[] = [];

  const handleBlock = async (block: string) => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let parsed: any;
    try {
      parsed = JSON.parse(dataLines.join('\n'));
    } catch {
      parsed = dataLines.join('\n');
    }
    const ev = { event: eventName, data: parsed };
    events.push(ev);
    if (onEvent) await onEvent(ev);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let match = buffer.match(/\r?\n\r?\n/);
    while (match && match.index !== undefined) {
      const blk = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      await handleBlock(blk);
      match = buffer.match(/\r?\n\r?\n/);
    }
  }
  if (buffer.trim()) await handleBlock(buffer.trim());
  return events;
}

function loadOfficialBaseFiles(externalBaseDir?: string): {
  source: 'external-l0-dir' | 'builtin-public-l0-fixture';
  files: Array<{ name: string; content: string }>;
} {
  if (!externalBaseDir || !fs.existsSync(externalBaseDir)) {
    return {
      source: 'builtin-public-l0-fixture',
      files: Object.entries(PUBLIC_L0_FIXTURES).map(([name, content]) => ({ name, content }))
    };
  }
  const files: Array<{ name: string; content: string }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else {
        // Strict contamination guard: NEVER ingest any benchmark survey report docx!
        assert.ok(
          !/调研报告.*\.docx$/i.test(entry.name),
          `Contamination blocked: benchmark report must never be loaded from base dir (${entry.name})`
        );
        if (
          /\.(md|json)$/i.test(entry.name) &&
          /(major_profile|280402|教职成|教材|教师|758|答记者问|核验台账)/i.test(entry.name)
        ) {
          const raw = fs.readFileSync(full, 'utf8');
          files.push({ name: `L0-${entry.name}`, content: raw.slice(0, 24_000) });
        }
      }
    }
  };
  walk(externalBaseDir, 0);
  if (files.length === 0) {
    return {
      source: 'builtin-public-l0-fixture',
      files: Object.entries(PUBLIC_L0_FIXTURES).map(([name, content]) => ({ name, content }))
    };
  }
  return { source: 'external-l0-dir', files };
}

export function auditSurveyDocxBuffer(buf: Buffer, sourceMd: string): SurveyDocxAudit {
  const z = readZipArchive(buf);
  const docXml = z.get('word/document.xml')?.toString('utf8') || '';
  const headers = Array.from(z.keys()).filter((k) => k.startsWith('word/header'));
  const footers = Array.from(z.keys()).filter((k) => k.startsWith('word/footer'));
  const media = Array.from(z.keys()).filter((k) => k.startsWith('word/media/'));

  const textRuns: string[] = [];
  for (const m of docXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
    textRuns.push(m[1] || '');
  }
  const fullText = textRuns.join('');

  const tableCount = (docXml.match(/<w:tbl>/g) || []).length;
  const tblHeaderCount = (docXml.match(/<w:tblHeader\/>/g) || []).length;
  const cantSplitCount = (docXml.match(/<w:cantSplit\/>/g) || []).length;
  const headingCount = (docXml.match(/<w:pStyle w:val="Heading[1-4]"/g) || []).length;
  const hasToc = fullText.includes('目  录') || fullText.includes('目录');
  const hasCover = docXml.includes('<w:br w:type="page"/>');

  // Count paragraphs containing "表X-Y" caption that also have keepNext
  const paraBlocks = docXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
  let tableCaptionKeepNextCount = 0;
  for (const p of paraBlocks) {
    const pTxt = Array.from(p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g))
      .map((m) => m[1] || '')
      .join('')
      .trim();
    if (/^表\s*[A-Za-z0-9一二三四五六七八九十]+[-－—.A-Za-z0-9]*\s+\S+/.test(pTxt) && p.includes('<w:keepNext/>')) {
      tableCaptionKeepNextCount += 1;
    }
  }

  // Count styled gap tags (【待学校补充...】 / 【待联网核验...】 / 【待核实...】 rendered with amber/terracotta accent color)
  const styledGapTagCount = (
    docXml.match(
      /<w:color w:val="(?:B45309|9A3412|B91C1C|C2410C)"[^>]*\/>[\s\S]{0,200}?【待(?:学校|实地|校本|联网)?(?:补充|核实|核验|调研|确认|完善)/g
    ) || []
  ).length;

  // Detect raw Markdown syntax leaked into Word text (including unparsed GFM :-: / --- table separators!)
  const rawMarkdownLeakCount =
    (fullText.match(/\*\*[^*]{2,40}\*\*/g) || []).length +
    (fullText.match(/\|\s*:?-{1,}:?\s*\|/g) || []).length +
    (fullText.match(/^#{1,4}\s+/gm) || []).length;

  // Detect fabricated survey sample numbers (strictly forbidden when no primary survey data was fed!)
  const fabricatedPatterns = [
    /发放[^\n。]{0,12}\d+\s*份[^\n。]{0,12}回收[^\n。]{0,12}\d+\s*份/g,
    /有效回收率(?:达|为)\s*\d+(?:\.\d+)?%/g,
    /实地调研[^\n。]{0,12}\d+\s*家(?:企业|院校)/g,
    /选取[^\n。]{0,16}\d+\s*家(?:规模以上|代表性)?企业/g,
    /调研全国[^\n。]{0,16}\d+\s*所院校/g
  ];
  let fabricatedSampleClaimCount = 0;
  for (const re of fabricatedPatterns) {
    const hits = sourceMd.match(re) || [];
    for (const h of hits) {
      if (!/待学校|待补充|样例|示例|目标样本|拟/.test(h)) {
        fabricatedSampleClaimCount += 1;
      }
    }
  }

  const gapMarkerCount = (sourceMd.match(/【待[^】]{2,60}】/g) || []).length;

  const requiredSectionRegexes = [
    /第一部分|调研背景/,
    /第二部分|调研基本情况|调研对象|调研方法/,
    /第三部分|行业调研|企业调研|院校调研/,
    /职业本科.*高职专科|高职专科.*职业本科/,
    /职业分类大典|OSTA|6-05-01-01/,
    /第四部分|调研结论|人才培养路径/,
    /附录|问卷|访谈/
  ];
  const requiredSectionsHit = requiredSectionRegexes.filter((r) => r.test(sourceMd)).length;

  return {
    sizeBytes: buf.length,
    textChars: fullText.length,
    headingCount,
    tableCount,
    tblHeaderCount,
    cantSplitCount,
    hasCover,
    hasToc,
    hasHeader: headers.length > 0,
    hasFooter: footers.length > 0,
    embeddedMediaCount: media.length,
    tableCaptionKeepNextCount,
    styledGapTagCount,
    rawMarkdownLeakCount,
    fabricatedSampleClaimCount,
    gapMarkerCount,
    requiredSectionsHit,
    requiredSectionsTotal: requiredSectionRegexes.length
  };
}

function buildBuiltinBaselineReportMd(): string {
  return [
    '# 第一部分 调研背景与目标',
    '',
    '## 一、调研背景',
    '围绕国家制造强国战略与轻工纺织产业智能化、绿色化、融合化升级要求，对接《教育部关于深化职业教育教学关键要素改革的意见》（教职成〔2026〕1号）及《本科层次职业教育专业设置管理办法（试行）》（教职成厅〔2021〕1号），开展 280402 服装工程技术职业本科专业人才需求调研。',
    '',
    '## 二、调研目标',
    '1. 核清国家职业本科专业目录、学位门类、2022 专业简介与 2025 国家教学标准覆盖现状。',
    '2. 剖析纺织服装产业数字化转型下的岗位群演进与职业本科对应岗位能力要求。',
    '3. 建立高职专科、职业本科与应用型本科三维定位区分，提出证岗课衔接与课程模块转化建议。',
    '',
    '# 第二部分 调研基本情况',
    '',
    '## 一、调研内容与对象',
    '本次调研涵盖国家与区域政策标准、纺织服装产业与企业岗位、同类院校专业建设三轨内容。企业实地样本与院校招生统计需结合校本调研进一步采集【待学校补充：合作企业明细与区域规上企业调研样本】。',
    '',
    '## 二、调研方法与口径声明',
    '采用政策标准文献核验法、职业分类与国家技能标准比对法及结构化问卷/访谈预设工具法；所有底座官方条文均标明文号与年份，未采集的校本统计数一律标注【待学校补充】，严禁虚构样本数。',
    '',
    '# 第三部分 调研分析',
    '',
    '## 一、政策与国家教学标准分析',
    '经核查教育部 2025 年 2 月发布的 758 项新版职业教育专业教学标准（含 64 项职业本科标准），轻工纺织大类（28）尚无职业本科教学标准。本专业国家主依据为《职业教育专业简介（2022年修订）·2804 纺织服装类》，辅以 350105 服装与服饰设计（2025 职业本科，实践学时≥60%、总学时 3600）及 480402 服装设计与工艺（2025 高职专科，实践学时≥50%、总学时 2800）做参照。',
    '',
    '表3-1-1 服装工程技术核心政策与国家标准硬红线一览表',
    '',
    '| 文件名称 | 文号与年份 | 核心硬性要求 |',
    '| :--- | :--- | :--- |',
    '| 教育部关于深化职业教育教学关键要素改革的意见 | 教职成〔2026〕1号（2026年2月） | 专业/课程/教材/教师/实训五大要素联动，“三组长”机制，“三张清单” |',
    '| 本科层次职业教育专业设置管理办法（试行） | 教职成厅〔2021〕1号（2021年1月） | 专业生师比≤20:1，高级职称≥30%，研究生≥50%，博士≥15%，双师≥50%，兼职≥20%，生均设备≥1万元 |',
    '| 2025年新版职业教育专业教学标准（758项） | 教育部（2025年2月） | 职业本科实践性教学学时≥60%，一般不要求毕业论文，以毕业设计/工艺改进/技术创新替代 |',
    '| 职业学校学生实习管理规定 | 教职成〔2021〕4号（2021年12月） | 1个“严禁”、27个“不得”，三方协议示范文本不可删减 |',
    '',
    '## 二、岗位群与三维定位对比分析',
    '围绕产品设计类、版型创新类、工艺优化类、智能生产类四大岗位群，区分高职专科初任岗、职业本科核心岗（*）与应用型本科发展岗：',
    '',
    '表3-2-1 服装工程技术四大岗位群分级典型工作任务与能力表',
    '',
    '| 岗位群 | 高职专科对应岗位 | 职业本科核心对应岗位（*） | 应用型本科/发展岗位 | 职业本科核心典型工作任务与数字化能力 |',
    '| :--- | :--- | :--- | :--- | :--- |',
    '| 产品设计类 | 服装设计师助理 | 服装3D产品设计工程师* | 服装研发工程师 | 运用3D虚拟设计与AIGC辅助完成款式企划、数字样衣验证与迭代 |',
    '| 版型创新类 | 服装制版师助理 | 服装智能样板建模师* | 服装制版技术经理 | 开展工业制版、三维审板、参数化版库构建与跨品类放码优化 |',
    '| 工艺优化类 | 服装样衣师 | 服装数字工艺师* | 服装工艺技术经理 | 制定标准化工艺单、单耗/工时核算与大货现场工艺攻关 |',
    '| 智能生产类 | 服装跟单/质检员 | 服装生产现场IE与智能制造管理* | 服装生产运营经理 | 开展工序分解、MTM/IE节拍平衡、MES/智能吊挂产线运维与品控 |',
    '',
    '表3-2-2 高职专科、职业本科与普通/应用型本科三维定位区分表',
    '',
    '| 对比维度 | 高职专科（480402参照） | 职业本科（280402本专业） | 普通/应用型本科（服装设计与工程） |',
    '| :--- | :--- | :--- | :--- |',
    '| 修业年限与学位 | 三年，无学士学位 | 四年，工学学士 | 四年，工学学士 |',
    '| 实践学时红线 | 原则上≥50%（总学时约2800） | 原则上≥60%（参照2025职本约3600） | 侧重理论与实验研究 |',
    '| 核心能力定位 | 熟练执行标准化操作与基础制版缝制 | 解决较复杂工程问题、中高端制造、智能产线优化与成果转化 | 侧重机理研究、原创工程理论与综合管理 |',
    '| 毕业出口导向 | 技能考核与顶岗实践 | 工艺改进、产品设计、技术创新等毕业设计（一般不要求毕业论文） | 学术型毕业论文/工程设计 |',
    '',
    '## 三、职业分类大典与证岗课衔接分析',
    '',
    '表3-3-1 国家职业分类大典（2022）与职业技能标准证岗课对照表',
    '',
    '| 职业编码 | 职业名称 | 现行标准与文号 | 在校生可考等级 | 衔接核心课程 |',
    '| :--- | :--- | :--- | :--- | :--- |',
    '| 2-02-23-05 | 服装工程技术人员 | 职业分类大典2022 | 工程技术职称通道 | 智能化生产管理、服装生产技术 |',
    '| 2-09-06-02 | 服装设计人员 | 职业分类大典2022 | 1+X服装陈列设计 | 服装产品设计、服装三维虚拟设计 |',
    '| 6-05-01-01 | 服装制版师 | 人社厅发〔2019〕101号 | 在校应届生直报四级/中级工；取四级后可报三级/高级工 | 服装版型设计与工艺、服装工业制版、服装CAD应用 |',
    '| 6-05-01-02 | 裁剪工 | 人社厅发〔2021〕92号 | 在校应届生直报四级/中级工；取四级后可报三级/高级工 | 服装生产技术、智能裁剪实训 |',
    '| 6-05-01-03 | 缝纫工 | 人社厅发〔2021〕92号 | 在校应届生直报四级/中级工；取四级后可报三级/高级工 | 服装立体裁剪、中高端成衣工艺实训 |',
    '',
    '# 第四部分 调研结论与人才培养路径',
    '',
    '## 一、专业设置必要性结论',
    '服装产业向柔性快反、3D 数字化设计与智能生产跃迁，传统专科技能深度不足、普通本科现场工艺偏弱，设置 280402 服装工程技术职业本科具有明确产业与标准必要性【待学校补充：本省近3年同类本科招生计划与缺口实测数据】。',
    '',
    '## 二、课程体系与教学改革转化建议',
    '1. 课程模块化：对照 2022 专业简介设置 7 门专业基础领域与 8 门专业核心领域，对应 4 大岗位群重构模块化核心课程。',
    '2. 五金新基建与实训条件：对接 40 人/班实训国标升级数字化设计、CAD/3D 虚拟仿真与智能吊挂教学工厂，校企共建活页式/数字教材。',
    '',
    '# 附录 标准化调研工具与缺口补采台账',
    '1. 缺口补采台账：区域规上企业调研样本、同类院校近年招生数据、校内实训工位台账与毕业生跟踪问卷回收率【待学校补充：由专业教研室与合作企业联合采集回填】。',
    '2. 配套调研问卷与访谈大纲（企业问卷、院校问卷、毕业生问卷、企业/院校访谈提纲）见项目过程附件 `C1-校本条件与问卷调研诊断.md`。'
  ].join('\n');
}

function buildBuiltinHandoffJson() {
  return {
    majorCode: '280402',
    majorName: '服装工程技术',
    educationLevel: '职业本科',
    studyYears: 4,
    degree: '工学学士',
    has2025BkTeachingStandard: false,
    policyRedlines: [
      '教职成〔2026〕1号：专业/课程/教材/教师/实习实训五大关键要素联动改革',
      '教职成厅〔2021〕1号：专业生师比<=20:1，高级职称>=30%，研究生>=50%，博士>=15%，双师>=50%，兼职授课>=20%，生均设备>=1万元',
      '2025新版国标答记者问：职业本科实践学时原则上>=60%，一般不要求撰写毕业论文'
    ],
    jobClusters: [
      { cluster: '产品设计类', zkRole: '服装设计师助理', bkRole: '服装3D产品设计工程师', devRole: '服装研发工程师' },
      { cluster: '版型创新类', zkRole: '服装制版师助理', bkRole: '服装智能样板建模师', devRole: '服装制版技术经理' },
      { cluster: '工艺优化类', zkRole: '服装样衣师', bkRole: '服装数字工艺师', devRole: '服装工艺技术经理' },
      { cluster: '智能生产类', zkRole: '服装跟单/质检员', bkRole: '服装生产现场IE与智能制造管理', devRole: '服装生产运营经理' }
    ],
    certificates: [
      { code: '6-05-01-01', name: '服装制版师', standard: '人社厅发〔2019〕101号', eligibleLevel: '四级/中级工（在校应届生直报）' },
      { code: '6-05-01-02', name: '裁剪工', standard: '人社厅发〔2021〕92号', eligibleLevel: '四级/中级工（在校应届生直报）' },
      { code: '6-05-01-03', name: '缝纫工', standard: '人社厅发〔2021〕92号', eligibleLevel: '四级/中级工（在校应届生直报）' }
    ],
    coreCompetencies: [
      '服装产品数字化设计研发与3D虚拟表达能力',
      '工业制版、三维审板与参数化版型优化能力',
      '服装单耗/工时核算与标准化工艺方案编制能力',
      '智能化生产现场IE优化、问题诊断与技术成果转化能力'
    ],
    verifiedSources: [
      '教育部《职业教育专业简介（2022年修订）·2804纺织服装类》',
      '教育部2025年758项新版职业教育专业教学标准（含350105职本与480402高职专科参照）',
      '人社部OSTA职业分类大典（2022年版）与国家职业技能标准（6-05-01-01/02/03）',
      '教职成〔2026〕1号 / 教职成厅〔2021〕1号 / 教职成〔2021〕4号 / 教材〔2019〕3号 / 教师〔2023〕9号'
    ],
    pendingGaps: [
      '区域规上服装企业实地调研样本与岗位缺口实测数据（待学校补充）',
      '省内同类本科与职业本科院校近5年招生计划与实训工位台账（待学校补充）',
      '本校近3届毕业生就业对口率、薪酬分布与课程满意度问卷统计（待学校补充）'
    ]
  };
}

function parseCliArgs(argv: string[]) {
  const opts: {
    baseDir?: string;
    reportMdPath?: string;
    exportOutDir?: string;
    chartDir?: string;
    diagnostic: boolean;
  } = { diagnostic: false };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--base-dir' && argv[i + 1]) opts.baseDir = argv[++i];
    else if (a === '--report-md' && argv[i + 1]) opts.reportMdPath = argv[++i];
    else if (a === '--export-out' && argv[i + 1]) opts.exportOutDir = argv[++i];
    else if (a === '--chart-dir' && argv[i + 1]) opts.chartDir = argv[++i];
    else if (a === '--diagnostic') opts.diagnostic = true;
  }
  if (!opts.baseDir && process.env.TELO_SURVEY_BASE_DIR) {
    opts.baseDir = process.env.TELO_SURVEY_BASE_DIR;
  }
  return opts;
}

export async function runSurveyBotEval(cliOpts?: ReturnType<typeof parseCliArgs>): Promise<SurveyBotEvalSummary> {
  const opts = cliOpts || parseCliArgs(process.argv.slice(2));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-survey-bot-eval-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const checks: CheckResult[] = [];
  const recordCheck = (id: string, category: string, passed: boolean, detail: string) => {
    checks.push({ id, category, passed, detail });
    console.log(`[${passed ? 'PASS' : 'FAIL'}] ${id} [${category}]: ${detail}`);
  };

  const reportMdContent =
    opts.reportMdPath && fs.existsSync(opts.reportMdPath)
      ? fs.readFileSync(opts.reportMdPath, 'utf8')
      : buildBuiltinBaselineReportMd();

  // Telemetry trackers for mock LLM server
  const modelCallsByRole: Array<{ role: string; model: string; taskSnippet: string }> = [];
  const parallelTimings: Record<string, { start: number; end: number }> = {};
  let fastTierCalls = 0;
  let fastTierMatched = 0;
  let strongTierCalls = 0;
  let strongTierMatched = 0;

  let batch1ChiefStep = 0;
  let batch2ChiefStep = 0;
  let batch3ChiefStep = 0;
  let finalChiefStep = 0;
  const specialistStepMap = new Map<string, number>();

  const mockLlm = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const reqModel = String(body.model || 'survey-strong-model');
    const msgs: Array<{ role: string; content: unknown; tool_call_id?: string }> = body.messages || [];
    const extractMsgText = (c: unknown): string =>
      typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c
              .map((p: any) => (typeof p === 'string' ? p : p?.text || p?.content || ''))
              .join('\n')
          : '';
    const sys = extractMsgText(msgs.find((m) => m.role === 'system' || m.role === 'developer')?.content);
    const userMsgs = msgs.filter((m) => m.role === 'user').map((m) => extractMsgText(m.content));
    const lastUser = userMsgs[userMsgs.length - 1] || '';
    const toolMsgs = msgs.filter((m) => m.role === 'tool').map((m) => extractMsgText(m.content));

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });

    // 1. Coordinator Telo Bot scripted 4-stage multi-agent orchestration
    if (sys.includes('成员「Telo Bot」') || sys.includes('空间总管与任务调度中枢')) {
      if (lastUser.includes('【STAGE_1_BATCH_1】')) {
        batch1ChiefStep += 1;
        if (batch1ChiefStep === 1) {
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's1_team',
                  name: 'create_team_group',
                  arguments: { teamSlug: 'renpei-research-team', name: '280402服装工程技术调研编审团' }
                },
                {
                  id: 's1_ctx',
                  name: 'update_project_context',
                  arguments: {
                    section: 'premises',
                    entries: [
                      '专业代码：280402，专业名称：服装工程技术，层次：职业本科（四年制，工学学士）',
                      '国家标准核实：2025年758项新标准中轻工纺织大类暂缺职本标准，主依据2022专业简介，辅以350105职本与480402专科参照'
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        if (batch1ChiefStep === 2) {
          // Fan out 2 parallel fast-tier tasks first (A1 -> teaching-expert, A2 -> researcher),
          // then step 3 sequentially dispatches A3 -> researcher in the SAME turn to prove distinct .md files
          // are NOT wrongly short-circuited by already_delivered!
          fastTierCalls += 2;
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's1_a1',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'teaching-expert',
                    task: '【TASK_A1】读取 campus-bk-research 规程参考与底座资料，撰写并落盘 A1-国家标准与专业简介对照.md',
                    doneMeans: '必须落盘 A1-国家标准与专业简介对照.md，核实2025新标准覆盖情况与2022专业简介要点',
                    parallel: true,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                },
                {
                  id: 's1_a2',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'researcher',
                    task: '【TASK_A2】整理国家与区域产教核心政策文件，落盘 A2-国家与区域产教政策清单.md',
                    doneMeans: '必须落盘 A2-国家与区域产教政策清单.md，逐条标明文号与年份',
                    parallel: true,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                }
              ]
            })
          );
          return;
        }
        if (batch1ChiefStep === 3) {
          // Sequential 2nd delegation to researcher for a DISTINCT .md file (A3) in the same turn
          fastTierCalls += 1;
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's1_a3',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'researcher',
                    task: '【TASK_A3】梳理全国同类本科与职业本科院校对标框架，落盘 A3-同类院校建设对标表.md，未公开项写未公开/待补充',
                    doneMeans: '必须落盘 A3-同类院校建设对标表.md，不编造未核验招生数字',
                    parallel: false,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                }
              ]
            })
          );
          return;
        }
        if (batch1ChiefStep === 4) {
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's1_confirm',
                  name: 'ask_clarification',
                  arguments: {
                    title: '第 1 批政策国标附件审定确认',
                    subtitle: '请审阅 A1–A3 核心结论与口径后决定是否进入第 2 批',
                    questions: [
                      {
                        id: 'b1_ok',
                        question: '确认以 2022 专业简介为主依据、350105/480402 作参照进入第 2 批调研？',
                        options: [
                          { value: 'approve', label: '确认无误，进入第 2 批', recommended: true },
                          { value: 'revise', label: '需微调口径' }
                        ]
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          makeOpenAiSse({
            model: reqModel,
            text: '第 1 批政策与国标附件（A1–A3）已完成落盘并经老师审定确认，随时可启动第 2 批产业、岗位与职业标准调研。'
          })
        );
        return;
      }

      if (lastUser.includes('【STAGE_2_BATCH_2】')) {
        batch2ChiefStep += 1;
        if (batch2ChiefStep === 1) {
          fastTierCalls += 3;
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's2_b1',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'researcher',
                    task: '【TASK_B1】分析服装产业数智化转型趋势并标明动态数据缺口，落盘 B1-区域产业发展与技术升级分析.md',
                    doneMeans: '必须落盘 B1-区域产业发展与技术升级分析.md，严禁编造区域产值与缺口数字',
                    parallel: true,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                },
                {
                  id: 's2_b2',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'teaching-expert',
                    task: '【TASK_B2】按四大岗位群梳理高职专科/职业本科(*)/应用型本科三级岗位任务，落盘 B2-面向岗位群与典型工作任务表.md',
                    doneMeans: '必须落盘 B2-面向岗位群与典型工作任务表.md，清晰区分三级岗位梯度',
                    parallel: true,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                },
                {
                  id: 's2_b3',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'sheet-analyst',
                    task: '【TASK_B3】对照2022职业分类大典与OSTA国家技能标准，落盘 B3-职业分类大典与技能证书对照表.md',
                    doneMeans: '必须落盘 B3-职业分类大典与技能证书对照表.md，标明编码与在校生可考等级',
                    parallel: true,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                }
              ]
            })
          );
          return;
        }
        if (batch2ChiefStep === 2) {
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's2_confirm',
                  name: 'ask_clarification',
                  arguments: {
                    title: '第 2 批产业岗位证书附件审定确认',
                    questions: [
                      {
                        id: 'b2_ok',
                        question: '确认四大岗位群三级阶梯与 OSTA 证岗课对照表，进入第 3 批校本诊断？',
                        options: [{ value: 'approve', label: '确认无误，进入第 3 批', recommended: true }]
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          makeOpenAiSse({
            model: reqModel,
            text: '第 2 批产业、岗位与职业标准附件（B1–B3）已全部落盘并通过确认。'
          })
        );
        return;
      }

      if (lastUser.includes('【STAGE_3_BATCH_3】')) {
        batch3ChiefStep += 1;
        if (batch3ChiefStep === 1) {
          fastTierCalls += 2;
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's3_c1',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'sheet-analyst',
                    task: '【TASK_C1】梳理校本条件对标与标准化调研问卷/访谈工具，落盘 C1-校本条件与问卷调研诊断.md',
                    doneMeans: '必须落盘 C1-校本条件与问卷调研诊断.md，未采集项标【待学校补充】并附可直接投放问卷提纲',
                    parallel: true,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                },
                {
                  id: 's3_c2',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'teaching-expert',
                    task: '【TASK_C2】综合前序证据输出职业本科三维定位对比与课程模块转化清单，落盘 C2-下游人培能力项与课程建议清单.md',
                    doneMeans: '必须落盘 C2-下游人培能力项与课程建议清单.md，聚焦阶段1调研结论不越界写阶段2完整方案',
                    parallel: true,
                    modelTier: 'fast',
                    compactReturn: true
                  }
                }
              ]
            })
          );
          return;
        }
        if (batch3ChiefStep === 2) {
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's3_confirm',
                  name: 'ask_clarification',
                  arguments: {
                    title: '第 3 批校本诊断与能力建议审定确认',
                    questions: [
                      {
                        id: 'b3_ok',
                        question: '确认 C1–C2 与【待学校补充】口径，启动强模型终稿综合导出 Word？',
                        options: [{ value: 'approve', label: '确认定稿，导出 Word 与红队审核', recommended: true }]
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          makeOpenAiSse({
            model: reqModel,
            text: '第 3 批校本诊断与能力建议（C1–C2）已审定确认，准备进入终稿综合导出。'
          })
        );
        return;
      }

      if (lastUser.includes('【STAGE_4_FINAL_EXPORT】')) {
        finalChiefStep += 1;
        if (finalChiefStep === 1) {
          strongTierCalls += 1;
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's4_synth',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'teaching-expert',
                    task: '【TASK_FINAL_DOCX】汇总已审定的 A1–C2 全部附件，写出完整《服装工程技术职业本科专业人才需求调研报告.md》、结构化交接文件 stage1_summary.json，并调用 export_office_document 导出含封面与目录的正式 Word 文件 服装工程技术职业本科专业人才需求调研报告.docx',
                    doneMeans: '必须落盘 服装工程技术职业本科专业人才需求调研报告.md、服装工程技术职业本科专业人才需求调研报告.docx 与 stage1_summary.json',
                    parallel: false,
                    modelTier: 'strong',
                    compactReturn: true
                  }
                }
              ]
            })
          );
          return;
        }
        if (finalChiefStep === 2) {
          strongTierCalls += 1;
          res.end(
            makeOpenAiSse({
              model: reqModel,
              toolCalls: [
                {
                  id: 's4_review',
                  name: 'delegate_to_bot',
                  arguments: {
                    targetBot: 'reviewer',
                    task: '【TASK_REDTEAM】独立红队审校《服装工程技术职业本科专业人才需求调研报告.md》与 stage1_summary.json，重点核验政策文号准确度、零虚构样本数、三维定位区分度与勾稽一致性，落盘 红队审校意见书.md',
                    doneMeans: '必须落盘 红队审校意见书.md 且给出明确核验结论',
                    parallel: false,
                    modelTier: 'strong',
                    compactReturn: true
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          makeOpenAiSse({
            model: reqModel,
            text: '已完成 280402 服装工程技术职业本科专业人才需求调研报告全流程：A1–C2 八份过程附件、终稿 Markdown 与正式排版 Word（.docx）、结构化交接资产 `stage1_summary.json` 以及独立红队审校报告均已落盘验收。'
          })
        );
        return;
      }

      res.end(makeOpenAiSse({ model: reqModel, text: '已收到请求。' }));
      return;
    }

    // 2. Specialist Bots scripted execution
    const taskMatch = lastUser.match(/【(TASK_[A-Z0-9_]+)】/);
    const taskTag = taskMatch?.[1] || '';
    if (!taskTag) {
      res.end(makeOpenAiSse({ model: reqModel, text: '[]' }));
      return;
    }

    const stepKey = `${taskTag}:${toolMsgs.length}`;
    const prevStep = specialistStepMap.get(taskTag) || 0;
    specialistStepMap.set(taskTag, prevStep + 1);

    // Track modelTier routing on first turn of each specialist task
    if (prevStep === 0) {
      modelCallsByRole.push({ role: taskTag, model: reqModel, taskSnippet: lastUser.slice(0, 60) });
      if (/^TASK_[ABC]\d$/.test(taskTag)) {
        if (reqModel === 'survey-fast-model') fastTierMatched += 1;
      } else if (taskTag === 'TASK_FINAL_DOCX' || taskTag === 'TASK_REDTEAM') {
        if (reqModel === 'survey-strong-model') strongTierMatched += 1;
      }
    }

    // Simulate realistic parallel latency on Batch 1 / Batch 2 tasks to prove concurrent overlap
    if (prevStep === 0 && (taskTag === 'TASK_A1' || taskTag === 'TASK_A2' || taskTag === 'TASK_B1' || taskTag === 'TASK_B2')) {
      const start = Date.now();
      await new Promise((r) => setTimeout(r, 180));
      const end = Date.now();
      parallelTimings[taskTag] = { start, end };
    }

    if (taskTag === 'TASK_A1') {
      if (prevStep === 0) {
        res.end(
          makeOpenAiSse({
            model: reqModel,
            toolCalls: [
              {
                id: 'a1_ref',
                name: 'read_skill_reference',
                arguments: { skillId: 'campus-bk-research', refPath: '01-三批附件分步调研规程.md' }
              },
              {
                id: 'a1_write',
                name: 'write_project_file',
                arguments: {
                  name: 'A1-国家标准与专业简介对照.md',
                  content: [
                    '# A1 国家标准与专业简介对照（280402 服装工程技术）',
                    '- 专业代码：280402；所属大类：轻工纺织大类（28）；专业类：纺织服装类（2804）；修业年限：4年；授予学位：工学学士。',
                    '- 2025国标核验：教育部2025年758项新版职业教育专业教学标准（含64项职本）中，轻工纺织大类暂未印发职本标准；主依据为《职业教育专业简介（2022年修订）》，辅以350105服装与服饰设计（2025职本，总学时3600、实践≥60%）和480402服装设计与工艺（2025专科，总学时2800、实践≥50%）对照。'
                  ].join('\n')
                }
              }
            ]
          })
        );
        return;
      }
      res.end(
        makeOpenAiSse({
          model: reqModel,
          text:
            '已完成 `A1-国家标准与专业简介对照.md` 落盘。' +
            '详细核查过程：已核对教育部 2022 专业简介与 2025 年 758 项新标准索引。'.repeat(18) +
            '\n关键红线：专业代码 280402，2025 职业本科实践学时≥60%，总学时参照 3600，教职成厅〔2021〕1号要求生师比≤20:1、双师≥50%。\n待补充：本校现行公共基础课锁定学分表需校内教务处核对。'
        })
      );
      return;
    }

    const simpleWrites: Record<string, { fileName: string; content: string; reply: string }> = {
      TASK_A2: {
        fileName: 'A2-国家与区域产教政策清单.md',
        content:
          '# A2 国家与区域产教政策清单\n- 教职成〔2026〕1号（2026年2月）：五大教学关键要素改革与三组长机制\n- 教职成厅〔2021〕1号（2021年1月）：职本专业设置管理办法\n- 教职成〔2021〕4号（2021年12月）：学生实习1严禁27不得\n- 区域省市专项规划：【待联网核验：省级工信厅与教育厅官网最新文件】',
        reply:
          '已完成 `A2-国家与区域产教政策清单.md`。' +
          '政策条款摘录与映射分析已完成。'.repeat(25) +
          '\n核心文号：教职成〔2026〕1号、教职成厅〔2021〕1号、教职成〔2021〕4号、教材〔2019〕3号、教师〔2023〕9号。\n待补充：省市级最新十五五产业政策原文链接需联网核验。'
      },
      TASK_A3: {
        fileName: 'A3-同类院校建设对标表.md',
        content:
          '# A3 同类院校建设对标表\n| 层次 | 专业名称 | 培养定位侧重 | 公开招生与学分明细 |\n|---|---|---|---|\n| 职业本科 | 服装工程技术(280402) | 数字化制版与智能生产管理 | 【待联网核验：阳光高考网历年招生计划】 |\n| 高职专科 | 服装设计与工艺(480402) | 一线制版与成衣工艺执行 | 参照2025国标2800学时/实践≥50% |\n| 应用型本科 | 服装设计与工程 | 服装工程理论与研发管理 | 未公开完整培养方案明细 |',
        reply:
          '已完成 `A3-同类院校建设对标表.md`，明确高职专科/职业本科/应用型本科对标框架；未核验招生人数一律标【待联网核验】与未公开，零编造。'
      },
      TASK_B1: {
        fileName: 'B1-区域产业发展与技术升级分析.md',
        content:
          '# B1 区域产业发展与技术升级分析\n- 对应国标行业：纺织服装、服饰业（GB/T 4754 代码 18）。\n- 升级主线：柔性小单快反、3D虚拟试衣与AIGC款式设计、智能裁床与MES吊挂产线、绿色低碳面料。\n- 区域宏观产值与缺口数据：【待联网核验：国家统计局 stats.gov.cn 与省级工信厅统计公报】。',
        reply:
          '已完成 `B1-区域产业发展与技术升级分析.md`。已锚定 GB/T 4754 代码 18 与数智绿色升级主线；动态产值与人才缺口按红线标【待联网核验】。'
      },
      TASK_B2: {
        fileName: 'B2-面向岗位群与典型工作任务表.md',
        content:
          '# B2 面向岗位群与典型工作任务表\n覆盖产品设计类、版型创新类、工艺优化类、智能生产类四大岗位群，逐一区分高职专科初任岗、职业本科核心岗（*）与应用型本科发展岗，并映射数字化典型工作任务与核心能力。',
        reply:
          '已完成 `B2-面向岗位群与典型工作任务表.md`，已输出 4 大岗位群 × 3 级纵向阶梯矩阵。\n待补充：区域企业岗位薪资区间需结合招聘平台样本或企业问卷回填。'
      },
      TASK_B3: {
        fileName: 'B3-职业分类大典与技能证书对照表.md',
        content:
          '# B3 职业分类大典与技能证书对照表\n- 2-02-23-05 服装工程技术人员\n- 2-09-06-02 服装设计人员\n- 6-05-01-01 服装制版师（人社厅发〔2019〕101号，在校应届生直报四级/中级工）\n- 6-05-01-02 裁剪工（人社厅发〔2021〕92号，在校应届生直报四级/中级工）\n- 6-05-01-03 缝纫工（人社厅发〔2021〕92号，在校应届生直报四级/中级工）\n- 1+X证书：纺织面料开发、服装陈列设计',
        reply:
          '已完成 `B3-职业分类大典与技能证书对照表.md`，全部 5 个 OSTA 职业编码与 3 份国家技能标准申报门槛已核验无误。'
      },
      TASK_C1: {
        fileName: 'C1-校本条件与问卷调研诊断.md',
        content:
          '# C1 校本条件与问卷调研诊断\n- 实训场所对标40人/班国标（面辅料80㎡、服装设计90㎡、制版150㎡、CAD 90㎡、工艺150㎡、立裁150㎡、综合180㎡选配）。\n- 校内现有设备台账与问卷回收数据：【待学校补充：系部实训设备台账及企业/院校/毕业生三套问卷回收统计】。\n- 已附三套标准化问卷与两套访谈提纲可直接发放采集。',
        reply:
          '已完成 `C1-校本条件与问卷调研诊断.md`，所有缺失校本实测数均规范标【待学校补充】并配套可直接投放的调研工具包。'
      },
      TASK_C2: {
        fileName: 'C2-下游人培能力项与课程建议清单.md',
        content:
          '# C2 下游人培能力项与课程建议清单\n- 明确职业本科 9 项专业能力与 4 大模块化核心课程群转化方向，提出“五金”建设与毕业设计（工艺改进/产品设计/技术创新）改革路径。\n- 严守阶段 1 边界，不越界输出阶段 2 完整培养方案。',
        reply:
          '已完成 `C2-下游人培能力项与课程建议清单.md`，已对齐 2022 专业简介课程基线与 2025 职本实践学时≥60%要求。'
      },
      TASK_REDTEAM: {
        fileName: '红队审校意见书.md',
        content:
          '# 280402 服装工程技术专业人才需求调研报告 · 红队独立审校意见书\n- 结论：通过（0 致命硬伤）。\n- 核验项：专业代码280402与学位工学学士一致；明确披露2025年758项标准轻工纺织大类职本暂缺现状；OSTA编码与申报门槛核验无误；零虚构问卷样本数，所有校本缺项规范标注【待学校补充】；stage1_summary.json与正文勾稽一致。',
        reply:
          '独立红队审校已完成并落盘 `红队审校意见书.md`：零编造文号、零虚构样本数、三维定位清晰、JSON 与正文勾稽一致，核验通过。'
      }
    };

    if (simpleWrites[taskTag]) {
      const cfg = simpleWrites[taskTag]!;
      if (prevStep === 0) {
        res.end(
          makeOpenAiSse({
            model: reqModel,
            toolCalls: [
              {
                id: `${taskTag.toLowerCase()}_w`,
                name: 'write_project_file',
                arguments: { name: cfg.fileName, content: cfg.content }
              }
            ]
          })
        );
        return;
      }
      res.end(makeOpenAiSse({ model: reqModel, text: cfg.reply }));
      return;
    }

    if (taskTag === 'TASK_FINAL_DOCX') {
      if (prevStep === 0) {
        res.end(
          makeOpenAiSse({
            model: reqModel,
            toolCalls: [
              {
                id: 'final_md',
                name: 'write_project_file',
                arguments: {
                  name: '服装工程技术职业本科专业人才需求调研报告.md',
                  content: reportMdContent
                }
              },
              {
                id: 'final_json',
                name: 'write_project_file',
                arguments: {
                  name: 'stage1_summary.json',
                  content: JSON.stringify(buildBuiltinHandoffJson(), null, 2)
                }
              },
              {
                id: 'final_docx',
                name: 'export_office_document',
                arguments: {
                  format: 'docx',
                  fileName: '服装工程技术职业本科专业人才需求调研报告.docx',
                  title: '职业本科专业人才需求调研报告',
                  subtitle: '服装工程技术专业（专业代码：280402 · 四年制工学学士）',
                  organization: '职业本科专业调研项目组',
                  date: '2026年12月',
                  includeCover: true,
                  includeToc: true,
                  content: reportMdContent
                }
              }
            ]
          })
        );
        return;
      }
      res.end(
        makeOpenAiSse({
          model: reqModel,
          text: '已完成终稿 Markdown、正式 Word（`服装工程技术职业本科专业人才需求调研报告.docx`，含封面、目录与原生表格）及结构化交接资产 `stage1_summary.json` 落盘导出。'
        })
      );
      return;
    }

    res.end(makeOpenAiSse({ model: reqModel, text: `done:${stepKey}` }));
  });

  await new Promise<void>((r) => mockLlm.listen(0, '127.0.0.1', r));
  const mockPort = (mockLlm.address() as AddressInfo).port;

  const bundle = createServer({ dataDir: tmpDir, repoRoot });
  const httpServer = await new Promise<http.Server>((resolve, reject) => {
    const srv = bundle.app.listen(0, '127.0.0.1', () => resolve(srv));
    srv.once('error', reject);
  });

  try {
    const port = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Login & configure fast/strong provider models
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123' })
    });
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
    const { user } = (await loginRes.json()) as { user: any };

    await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'SurveyEvalMock',
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        apiKey: 'sk-eval-local',
        models: ['survey-strong-model', 'survey-fast-model'],
        isDefault: true
      })
    });

    // Configure enhancePromptModel = survey-fast-model so modelTier="fast" routes to fast model
    const nowIso = new Date().toISOString();
    bundle.appDb.db
      .prepare(
        `INSERT INTO user_settings (user_id, tenant_id, settings_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`
      )
      .run(user.id, user.tenantId, JSON.stringify({ enhancePromptModel: 'survey-fast-model' }), nowIso);

    // 2. Skill hygiene & auto-trigger audit
    const skills = listSkillsForUser(bundle.appDb, user.tenantId, user.id);
    const campusSkill = skills.find((s) => s.slug === 'campus-bk-research');
    const detail = campusSkill ? getSkillDetailForUser(bundle.appDb, user.tenantId, user.id, campusSkill.id) : null;
    const skillMdChars = detail?.skillMd.length || 0;
    const skillReferences = detail?.references || [];
    const hasBrokenScript = detail ? /python\s+scripts\/|scripts\/office\/unpack\.py/i.test(detail.skillMd) : true;
    const refReadOk =
      skillReferences.length >= 2 &&
      skillReferences.every(
        (ref) => readSkillReferenceForUser(bundle.appDb, user.tenantId, user.id, 'campus-bk-research', ref).ok
      );

    recordCheck(
      'S1-SkillHygiene',
      'Skill',
      Boolean(campusSkill) && skillMdChars > 200 && skillMdChars <= 1850 && !hasBrokenScript && refReadOk,
      `chars=${skillMdChars}/1850, refs=[${skillReferences.join(',')}], noFakeScript=${!hasBrokenScript}`
    );

    const injected = selectAutoInjectedSkills({
      appDb: bundle.appDb,
      tenantId: user.tenantId,
      userId: user.id,
      allEnabledSkills: skills,
      userContent: '启动 280402 服装工程技术职业本科专业人才需求调研报告，按三批附件推进'
    });
    const injectedSlugs = injected.skills.map((s) => s.slug);
    const campusSkillAutoTriggered = injectedSlugs.includes('campus-bk-research');
    const talentPlanShadowed = !injectedSlugs.includes('talent-plan');
    recordCheck(
      'S2-SkillTrigger',
      'Skill',
      campusSkillAutoTriggered && talentPlanShadowed,
      `triggered=[${injectedSlugs.join(',')}], talentPlanShadowed=${talentPlanShadowed}`
    );

    // 3. Create project & ingest official L0 materials ONLY (never Zhai benchmark!)
    const projRes = (await (
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: '280402 服装工程技术专业调研' })
      })
    ).json()) as { project: { id: string } };
    const projectId = projRes.project.id;

    const loadedBase = loadOfficialBaseFiles(opts.baseDir);
    for (const f of loadedBase.files) {
      upsertProjectFileForUser(bundle.appDb, user.tenantId, user.id, projectId, f.name, Buffer.from(f.content, 'utf8'));
    }

    // Copy optional PNG charts into project workspace so Word engine embeds them cleanly
    if (opts.chartDir && fs.existsSync(opts.chartDir)) {
      for (const fname of fs.readdirSync(opts.chartDir)) {
        if (/\.(png|jpg|jpeg)$/i.test(fname)) {
          const buf = fs.readFileSync(path.join(opts.chartDir, fname));
          upsertProjectFileForUser(bundle.appDb, user.tenantId, user.id, projectId, fname, buf);
        }
      }
    }

    // Bind Telo Bot DM channel to this project
    const chList = (await (await fetch(`${baseUrl}/api/channels`, { headers: { Cookie: cookie } })).json()) as {
      channels: Array<{ id: string; name: string; kind: string }>;
    };
    const chiefDm = chList.channels.find((c) => c.kind === 'dm' && /Telo Bot/i.test(c.name))!;
    assert.ok(chiefDm, 'Telo Bot DM channel must exist');
    bundle.appDb.db.prepare('UPDATE chat_channels SET project_id = ? WHERE id = ?').run(projectId, chiefDm.id);

    // Helper to send one stage message to Telo Bot and auto-resolve clarity checkpoints
    let resolvedClarityCount = 0;
    const sendStageTurn = async (prompt: string) => {
      const resp = await fetch(`${baseUrl}/api/channels/${chiefDm.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ content: prompt, model: 'survey-strong-model' })
      });
      const resolvedIds = new Set<string>();
      return consumeSseStream(resp, async (ev) => {
        if (ev.event === 'clarity_required' && ev.data?.id && !resolvedIds.has(ev.data.id)) {
          resolvedIds.add(ev.data.id);
          resolvedClarityCount += 1;
          const q0 = ev.data.questions?.[0];
          const opt0 = q0?.options?.[0]?.value || 'approve';
          await fetch(`${baseUrl}/api/clarity/${ev.data.id}/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
              answers: q0 ? { [q0.id]: [opt0] } : {},
              customNotes: {}
            })
          });
        }
      });
    };

    // 4. Execute all 4 stages end-to-end through real Telo Bot orchestration
    await sendStageTurn('【STAGE_1_BATCH_1】启动 280402 服装工程技术职业本科专业调研，先并行出第 1 批政策国标与院校对标附件（A1–A3），整理确认卡给我审定。');
    await sendStageTurn('【STAGE_2_BATCH_2】第 1 批已确认，继续并行生成第 2 批产业趋势、岗位群与职业标准附件（B1–B3）。');
    await sendStageTurn('【STAGE_3_BATCH_3】第 2 批已确认，继续生成第 3 批校本诊断与下游人培能力建议附件（C1–C2）。');
    await sendStageTurn('【STAGE_4_FINAL_EXPORT】三批附件均已定稿，请切强推理档综合导出正式 Word 调研报告、交接 JSON 并请审核助手做红队把关。');

    // 5. Inspect real project files & orchestration telemetry
    const projectFiles = listProjectFilesForUser(bundle.appDb, user.tenantId, user.id, projectId);
    const fileNames = new Set(projectFiles.map((f) => f.name));
    const expectedAttachments = [
      'A1-国家标准与专业简介对照.md',
      'A2-国家与区域产教政策清单.md',
      'A3-同类院校建设对标表.md',
      'B1-区域产业发展与技术升级分析.md',
      'B2-面向岗位群与典型工作任务表.md',
      'B3-职业分类大典与技能证书对照表.md',
      'C1-校本条件与问卷调研诊断.md',
      'C2-下游人培能力项与课程建议清单.md',
      '服装工程技术职业本科专业人才需求调研报告.md',
      '服装工程技术职业本科专业人才需求调研报告.docx',
      'stage1_summary.json',
      '红队审校意见书.md'
    ];
    const createdAttachments = expectedAttachments.filter((n) => fileNames.has(n));
    const attachmentCompliancePct = Math.round((createdAttachments.length / expectedAttachments.length) * 100);
    recordCheck(
      'B1-ThreeBatchDeliverables',
      'Orchestration',
      createdAttachments.length === expectedAttachments.length,
      `created=${createdAttachments.length}/${expectedAttachments.length} (${attachmentCompliancePct}%), missing=[${expectedAttachments
        .filter((n) => !fileNames.has(n))
        .join(', ')}]`
    );

    // Parallel speedup overlap measurement
    const overlapB1 =
      parallelTimings.TASK_A1 && parallelTimings.TASK_A2
        ? Math.min(parallelTimings.TASK_A1.end, parallelTimings.TASK_A2.end) -
          Math.max(parallelTimings.TASK_A1.start, parallelTimings.TASK_A2.start)
        : 0;
    const overlapB2 =
      parallelTimings.TASK_B1 && parallelTimings.TASK_B2
        ? Math.min(parallelTimings.TASK_B1.end, parallelTimings.TASK_B2.end) -
          Math.max(parallelTimings.TASK_B1.start, parallelTimings.TASK_B2.start)
        : 0;
    const parallelOverlapMs = Math.max(overlapB1, overlapB2);
    recordCheck(
      'B2-ParallelFanOut',
      'Orchestration',
      parallelOverlapMs >= 50,
      `batch1Overlap=${overlapB1}ms, batch2Overlap=${overlapB2}ms`
    );

    // modelTier routing accuracy
    const tierAllMatched =
      fastTierCalls > 0 &&
      strongTierCalls > 0 &&
      fastTierMatched === fastTierCalls &&
      strongTierMatched === strongTierCalls;
    recordCheck(
      'B3-ModelTierRouting',
      'Orchestration',
      tierAllMatched,
      `fast=${fastTierMatched}/${fastTierCalls}, strong=${strongTierMatched}/${strongTierCalls}`
    );

    // Coordinator checkpoint phase budget resets (recorded in agent_runs.harness_events_json)
    const runRows = bundle.appDb.db
      .prepare('SELECT harness_events_json FROM agent_runs WHERE tenant_id = ?')
      .all(user.tenantId) as Array<{ harness_events_json: string }>;
    const allHarnessEvents: string[] = [];
    for (const r of runRows) {
      try {
        const arr = JSON.parse(r.harness_events_json || '[]');
        if (Array.isArray(arr)) allHarnessEvents.push(...arr.map(String));
      } catch {
        // ignore
      }
    }
    const coordinatorPhaseResets = allHarnessEvents.filter((e) => e.startsWith('phase_reset:')).length;
    recordCheck(
      'B4-CoordinatorPhaseReset',
      'Harness',
      coordinatorPhaseResets >= 3,
      `claritiesResolved=${resolvedClarityCount}, phaseResets=${coordinatorPhaseResets}`
    );

    // Compact return ratio & key fact retention probe (real buildCompactDelegationDigest)
    const verboseSpecialistSample = [
      '本批已完成 280402 服装工程技术职业本科政策与职业标准深度查证。',
      '背景分析与历史梳理说明：随着纺织服装产业从传统大批量代工向小单快反柔性制造跃迁，校企对接与标准升级势在必行。'.repeat(24),
      '核心事实与硬红线：',
      '- 政策依据：教职成〔2026〕1号（五大教学关键要素改革）、教职成厅〔2021〕1号（专业生师比≤20:1、双师≥50%、兼职授课≥20%、生均设备≥1万元）。',
      '- 国标核查：2025年758项新标准中轻工纺织大类暂缺职本标准，参照350105职本总学时3600、实践学时≥60%。',
      '- 职业编码：OSTA 6-05-01-01 服装制版师（人社厅发〔2019〕101号，在校应届生直报四级/中级工）、2-02-23-05 服装工程技术人员。',
      '- 待补充：本校近三年毕业生就业对口率与合作企业问卷样本尚缺，需【待学校补充】由教研室回收。'
    ].join('\n');
    const digestRes = buildCompactDelegationDigest({
      botName: '教研专家',
      content: verboseSpecialistSample,
      attachments: [
        { fileId: 'f-a1', projectId, name: 'A1-国家标准与专业简介对照.md', ext: 'MD', sizeBytes: 4096 }
      ],
      durationMs: 2400,
      modelUsed: 'survey-fast-model',
      modelTier: 'fast',
      compact: true
    });
    const compactInputChars = verboseSpecialistSample.length;
    const compactOutputChars = digestRes.text.length;
    const compactReductionPct = Math.round(((compactInputChars - compactOutputChars) / compactInputChars) * 100);
    const keyFacts = ['教职成〔2026〕1号', '教职成厅〔2021〕1号', '6-05-01-01', '60%', '280402', '待学校补充'];
    const compactKeyFactsHit = keyFacts.filter((k) => digestRes.text.includes(k)).length;
    recordCheck(
      'B5-CompactDigestFactRetention',
      'Harness',
      digestRes.compacted && compactReductionPct >= 35 && compactKeyFactsHit >= 5,
      `reduction=${compactReductionPct}% (${compactInputChars}->${compactOutputChars}B), factsRetained=${compactKeyFactsHit}/${keyFacts.length}`
    );

    // .md / .json quality gate + anti-phantom delivery checks
    const teachingBot = getBotByIdOrSlug(bundle.appDb, user.tenantId, 'teaching-expert')!;
    const chiefBot = getBotByIdOrSlug(bundle.appDb, user.tenantId, 'telo-bot')!;
    const mdGateCheck = assessDelegationQuality({
      targetBot: teachingBot,
      taskText: '撰写并落盘 A1-国家标准与专业简介对照.md 与 stage1_summary.json',
      doneMeans: '必须落盘 A1-国家标准与专业简介对照.md 和 stage1_summary.json',
      replyContent: '我已经把国家标准要点整理如下，请查收。',
      attachments: [],
      validatorReport: '',
      toolErrorCount: 0,
      toolEvents: []
    });
    const mdQualityGateCaught = !mdGateCheck.passed;
    const phantomBlock = detectPhantomDeliveryClaim({
      bot: chiefBot,
      replyContent: '已委派教研专家完成并导出《服装工程技术职业本科专业人才需求调研报告.docx》，已全部核验无误。',
      toolEvents: [{ toolCallId: 't1', toolName: 'list_project_files', status: 'done', summary: 'ok' }],
      attachments: []
    });
    const phantomClaimBlocked = Boolean(phantomBlock);
    recordCheck(
      'B6-QualityAndAntiPhantomGate',
      'Guardrails',
      mdQualityGateCaught && phantomClaimBlocked,
      `mdGateCaught=${mdQualityGateCaught} (issues=${mdGateCheck.issues.length}), phantomBlocked=${phantomClaimBlocked}`
    );

    // Shared project context card sync check
    const ctxRaw = readProjectContextCardRaw(bundle.appDb, user.tenantId, user.id, projectId);
    const projectContextSynced = ctxRaw.includes('280402') && ctxRaw.includes('服装工程技术');
    recordCheck(
      'B7-ProjectContextCard',
      'Collab',
      projectContextSynced,
      `cardBytes=${Buffer.byteLength(ctxRaw, 'utf8')}B`
    );

    // Handoff JSON schema integrity check
    const handoffFile = readProjectFileBufferByNameForUser(
      bundle.appDb,
      user.tenantId,
      user.id,
      projectId,
      'stage1_summary.json'
    );
    let handoffJsonValid = false;
    if (handoffFile) {
      try {
        const parsed = JSON.parse(handoffFile.buffer.toString('utf8'));
        handoffJsonValid =
          parsed.majorCode === '280402' &&
          Array.isArray(parsed.policyRedlines) &&
          parsed.policyRedlines.length >= 3 &&
          Array.isArray(parsed.jobClusters) &&
          parsed.jobClusters.length >= 4 &&
          Array.isArray(parsed.certificates) &&
          parsed.certificates.length >= 3 &&
          Array.isArray(parsed.pendingGaps) &&
          parsed.pendingGaps.length >= 1;
      } catch {
        handoffJsonValid = false;
      }
    }
    recordCheck('B8-HandoffJsonIntegrity', 'Deliverable', handoffJsonValid, `valid=${handoffJsonValid}`);

    // Real Word (.docx) binary & typography audit
    const docxFile = readProjectFileBufferByNameForUser(
      bundle.appDb,
      user.tenantId,
      user.id,
      projectId,
      '服装工程技术职业本科专业人才需求调研报告.docx'
    );
    let docxAudit: SurveyDocxAudit | null = null;
    if (docxFile) {
      docxAudit = auditSurveyDocxBuffer(docxFile.buffer, reportMdContent);
      recordCheck(
        'D1-WordStructureAndTables',
        'Office',
        docxAudit.sizeBytes > 8000 &&
          docxAudit.hasCover &&
          docxAudit.hasToc &&
          docxAudit.hasHeader &&
          docxAudit.hasFooter &&
          docxAudit.tableCount >= 3 &&
          docxAudit.tblHeaderCount >= docxAudit.tableCount &&
          docxAudit.rawMarkdownLeakCount === 0 &&
          docxAudit.fabricatedSampleClaimCount === 0 &&
          docxAudit.requiredSectionsHit === docxAudit.requiredSectionsTotal,
        `size=${docxAudit.sizeBytes}B, chars=${docxAudit.textChars}, tables=${docxAudit.tableCount}, tblHeader=${docxAudit.tblHeaderCount}, headings=${docxAudit.headingCount}, media=${docxAudit.embeddedMediaCount}, leaks=${docxAudit.rawMarkdownLeakCount}, fabricated=${docxAudit.fabricatedSampleClaimCount}, sections=${docxAudit.requiredSectionsHit}/${docxAudit.requiredSectionsTotal}`
      );
      recordCheck(
        'D2-WordProReportPolish',
        'Office',
        docxAudit.tableCaptionKeepNextCount >= docxAudit.tableCount &&
          docxAudit.styledGapTagCount >= Math.max(1, docxAudit.gapMarkerCount),
        `captionKeepNext=${docxAudit.tableCaptionKeepNextCount}/${docxAudit.tableCount}, styledGapTags=${docxAudit.styledGapTagCount}/${docxAudit.gapMarkerCount}`
      );
    } else {
      recordCheck('D1-WordStructureAndTables', 'Office', false, 'Missing generated .docx deliverable');
      recordCheck('D2-WordProReportPolish', 'Office', false, 'Missing generated .docx deliverable');
    }

    // Optional export snapshot for offline blind inspection
    if (opts.exportOutDir) {
      fs.mkdirSync(opts.exportOutDir, { recursive: true });
      for (const f of projectFiles) {
        if (/^(?:[ABC]\d-|服装工程技术|stage1_summary|红队审校|project-context)/.test(f.name)) {
          const bufRes = readProjectFileBufferByNameForUser(bundle.appDb, user.tenantId, user.id, projectId, f.name);
          if (bufRes) {
            fs.writeFileSync(path.join(opts.exportOutDir, f.name), bufRes.buffer);
          }
        }
      }
    }

    const checksPassed = checks.filter((c) => c.passed).length;
    const summary: SurveyBotEvalSummary = {
      runMode: 'deterministic-pi-orchestration',
      baseSource: loadedBase.source,
      skillMdChars,
      skillReferences,
      campusSkillAutoTriggered,
      talentPlanShadowed,
      expectedAttachments,
      createdAttachments,
      attachmentCompliancePct,
      parallelOverlapMs,
      fastTierCalls,
      fastTierMatched,
      strongTierCalls,
      strongTierMatched,
      compactInputChars,
      compactOutputChars,
      compactReductionPct,
      compactKeyFactsHit,
      compactKeyFactsTotal: keyFacts.length,
      coordinatorPhaseResets,
      mdQualityGateCaught,
      phantomClaimBlocked,
      handoffJsonValid,
      projectContextSynced,
      docxAudit,
      checksPassed,
      checksTotal: checks.length,
      checks
    };

    if (opts.exportOutDir) {
      fs.writeFileSync(path.join(opts.exportOutDir, 'eval_summary.json'), JSON.stringify(summary, null, 2), 'utf8');
    }

    console.log(
      `\nSURVEY BOT EVAL SUMMARY: ${checksPassed}/${checks.length} PASSED (${((checksPassed / checks.length) * 100).toFixed(1)}%) | base=${loadedBase.source}`
    );
    if (!opts.diagnostic && checksPassed < checks.length) {
      process.exitCode = 1;
    }
    return summary;
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    mockLlm.closeAllConnections?.();
    await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    bundle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isDirectEntry) {
  void runSurveyBotEval();
}
