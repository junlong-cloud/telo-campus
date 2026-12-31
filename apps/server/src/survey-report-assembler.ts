import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import * as XLSX from 'xlsx';
import { isSchoolInProvince } from './official-college-parser.js';
import { detectPythonRuntime } from './project-sandbox.js';

const execFileAsync = promisify(execFile);

// ============================================================================
// Vocational-Bachelor Survey Report Deterministic Assembler & Empirical Refill
// (V7 Base Engineering: Strong LLM writes Parts 1–4 prose ONLY; program splices
//  locked Appendices 1–14 + compiles evidence_sources.json footnotes + supports
//  Stage 1.5 empirical questionnaire Excel/CSV refill with zero hallucination.)
// ============================================================================

export interface EvidenceSourceItem {
  id: string;
  refId?: string;
  idAliases?: string[];
  aliases?: string[];
  mergedFrom?: string[];
  mergedMembers?: Array<string | { id?: string; refId?: string; url?: string; title?: string }>;
  tier?: number | string;
  dimension?: string;
  agency: string;
  publisher?: string;
  organization?: string;
  source?: string;
  title: string;
  docNo?: string;
  period?: string;
  date?: string;
  publishDate?: string;
  url?: string;
  usedIn?: string[] | string;
}

export interface SurveyReportMeta {
  majorCode: string;
  majorName: string;
  educationLevel?: string;
  studyYears?: number;
  degree?: string;
  serviceProvince?: string;
  serviceCity?: string;
  organization?: string;
  version?: string;
  stageLabel?: string;
  dataCutoffDate?: string;
  changeSummary?: string;
  postClusters?: string[];
  coreCourseExamples?: {
    zk?: string[];
    bk?: string[];
    ug?: string[];
  };
}

export interface ReportVersionLedgerEntry {
  version: string;
  stageLabel: string;
  dataCutoffDate: string;
  updatedAt: string;
  changeSummary: string;
  reportMdFile?: string;
  reportDocxFile?: string;
  changedAttachments?: string[];
  archivedToKbId?: string | null;
  archivedKbName?: string | null;
  archivedAt?: string | null;
}

export interface ReportVersionLedger {
  majorCode: string;
  majorName: string;
  currentVersion: string;
  currentDataCutoffDate: string;
  entries: ReportVersionLedgerEntry[];
}

export interface FieldPhotoItem {
  fileName: string;
  caption?: string;
  category?: string;
  shotDateLocation?: string;
}

export interface AssembleSurveyReportInput {
  mainBodyMd: string;
  evidenceSources?: EvidenceSourceItem[] | string;
  attachmentFiles?: Record<string, string>;
  fieldPhotos?: FieldPhotoItem[];
  meta: SurveyReportMeta;
  options?: {
    stripBackticks?: boolean;
    appendStandardQuestionnaires?: boolean;
    sanitizeForPublication?: boolean;
  };
}

export interface AssembleSurveyReportGate {
  usedFootnoteIds: string[];
  missingFootnoteIds: string[];
  unusedSourceIds: string[];
  inlineBareUrlInProseCount: number;
  aiMetaJargonHits: string[];
  systemLeakHits: string[];
  pendingNetCount: number;
  appendicesResolved: number[];
  appendicesFromTemplates: number[];
  passed: boolean;
}

export interface AssembleSurveyReportResult {
  assembledMarkdown: string;
  stats: {
    mainBodyChars: number;
    appendicesChars: number;
    footnotesChars: number;
    totalChars: number;
    strongModelOutputSavedPct: number;
    footnotesCompiled: number;
    appendicesCount: number;
  };
  gate: AssembleSurveyReportGate;
}

export interface TabularSurveyInput {
  rows: Array<Record<string, unknown>>;
  issuedCount?: number;
}

export interface RefillSurveyInput {
  reportMd: string;
  enterpriseSurvey?: TabularSurveyInput;
  collegeSurvey?: TabularSurveyInput;
  graduateSurvey?: TabularSurveyInput;
  fieldPhotos?: FieldPhotoItem[];
}

export interface EmpiricalChartSpec {
  id: string;
  title: string;
  chartType: 'bar' | 'hbar' | 'stacked-bar';
  unit: string;
  sourceLabel: string;
  series: Array<{ label: string; value: number; count?: number }>;
}

export interface RefillSurveyResult {
  refilledMarkdown: string;
  empiricalStats: {
    enterprise?: {
      issuedCount: number;
      validCount: number;
      recoveryRatePct: number;
      digitalStages: Array<{ label: string; count: number; pct: number }>;
      scarcePostClusters: Array<{ label: string; count: number; pct: number }>;
      salaryBands: Array<{ label: string; count: number; pct: number }>;
    };
    college?: {
      issuedCount: number;
      validCount: number;
      recoveryRatePct: number;
      labRatings: Array<{ label: string; count: number; pct: number }>;
      avgCourseHours: Array<{ category: string; theoryHours: number; practiceHours: number }>;
    };
    graduate?: {
      issuedCount: number;
      validCount: number;
      recoveryRatePct: number;
      jobMatchGoodPct: number;
      careerMobilityTrackedCount: number;
      satisfactionGoodPctByDim: Array<{ dimension: string; goodPct: number }>;
      topImprovementSuggestions: Array<{ label: string; count: number; pct: number }>;
    };
  };
  chartSpecs: EmpiricalChartSpec[];
  embeddedChartIds: string[];
  embeddedPhotoCount: number;
  replacedGapCount: number;
  remainingGapCount: number;
}

const AI_META_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'L0底座', re: /L0\s*底座/g },
  { label: '零待联网', re: /零待联网/g },
  { label: '铁律声明', re: /铁律声明/g },
  { label: '核验状态一览表', re: /核验状态一览表/g },
  { label: '脚本实算回填', re: /脚本实算回填/g },
  { label: '多源官方联网核验法', re: /多源官方联网核验法/g },
  { label: '已配齐标准化量表', re: /已配齐\s*\d+\s*题标准化量表/g },
  { label: '本底稿严格执行', re: /本底稿严格执行/g }
];

const OFFICIAL_PUBLICATION_LEAK_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'kb://内部协议', re: /kb:\/\/[^\s）)\]]+/gi },
  { label: 'project://内部协议', re: /project:\/\/[^\s）)\]]+/gi },
  { label: '本体库/本体系统词', re: /本体(?:知识)?库|本体快照|本体确认态|专业本体|本体公开权威标准/g },
  { label: '知识库内部词', re: /知识库文档|已挂知识库|本地知识库|知识库/g },
  { label: '项目口径卡', re: /项目口径卡|共享口径卡|口径卡/g },
  { label: '证据账本/内部JSON', re: /证据账本|evidence_sources\.json|evidence_[A-Za-z0-9_-]+\.json|project-context\.md/gi },
  { label: '脚本实算/程序直拼', re: /脚本实算|脚本复核|脚本核算|程序直拼/g },
  { label: '内部核验/批次词', re: /原文(?:要点)?核到|摘要核到|第\s*[1-3一二三]\s*批审定|隔离域|概念实例|待联网采集|项目已审定|本轮未取得|本轮检索|【待核[^】]*】/g },
  { label: 'AI生成痕迹', re: /由\s*AI\s*生成|大模型生成|强模型撰写|助手落盘/gi }
];

export function sanitizeChartSourceLabel(raw: string, meta?: Pick<SurveyReportMeta, 'majorName' | 'majorCode' | 'organization'>): string {
  let s = String(raw || '').trim();
  if (!s) return '';
  const schoolOrg = meta?.organization || (meta?.majorName ? `${meta.majorName}专业建设调研组` : '专业建设调研组');
  s = s
    .replace(/kb:\/\/[^\s，。；、）)]+/gi, '')
    .replace(/project:\/\/[^\s，。；、）)]+/gi, '')
    .replace(/A3\s*表\s*\d+-\d+/g, '省内高校公开本科招生计划统计')
    .replace(/C2\s*原文未给出\s*1[—-]5\s*数值[，,]?\s*/g, '')
    .replace(/本图分值为按该梯度作的序级判读[，,]?\s*/g, '本图分值为教研组依据三类层次定位梯次形成的对比研判值，')
    .replace(/序级判读/g, '梯次研判')
    .replace(/(?:gxt\s*转载页[，,]?\s*)/gi, '')
    .replace(/[，,；;、]?\s*由\s*[\d.,÷×+\-]+\s*脚本(?:实算|复核|核算)/g, '')
    .replace(/[，,；;、]?\s*脚本(?:按[^）)，,；;]+)?(?:实算|复核|核算)/g, '')
    .replace(/[，,；;、]?\s*(?:原文(?:要点)?核到|摘要核到待复核|摘要核到)[：:]?/g, '')
    .replace(/[，,；;、]?\s*(?:取\s*\d+\s*学时)?经第\s*[1-3一二三]\s*批审定/g, '')
    .replace(/[，,；;、]?\s*经项目口径卡核定/g, '')
    .replace(/[ABC][1-3]\s*[一二三四五六七八九十]+(?:（[一二三四五六七八九十\d]+）)*[、，,]?/g, '')
    .replace(/[ABC][1-3]-\d+(?:\s*\/\s*[ABC][1-3]-\d+)*(?:\s*(?:复算|脚本复核|核定))*[、，,]?/g, '')
    .replace(/依据\s*[ABC][1-3]\s*已审定/g, '依据专业核心')
    .replace(/按已审定高职专科层/g, '按高职专科层')
    .replace(/(?:山东科技职业大学\s*[·・]?\s*)?(?:专业)?本体库(?:已审定实例)?/g, '学校现行专业人才培养方案及教学计划')
    .replace(/知识库(?:文档)?/g, '公开标准与学校专业建设资料')
    .replace(/项目口径卡/g, schoolOrg)
    .replace(/原件未入库/g, '原件待核对')
    .replace(/【待学校补充[：:][^】]*】/g, '（待学校补充核定）')
    .replace(/（[，,；;、\s]*）/g, '')
    .replace(/\([，,；;、\s]*\)/g, '')
    .replace(/（[，,；;、\s]+/g, '（')
    .replace(/[，,；;、\s]+）/g, '）')
    .replace(/[、，,]\s*（/g, '（')
    .replace(/[；;]{2,}/g, '；')
    .replace(/[，,]{2,}/g, '，')
    .replace(/[、]{2,}/g, '、')
    .replace(/数据来源[：:]\s*[；;，,、]+/g, '数据来源：')
    .replace(/数据来源[：:]\s*（/g, `数据来源：${schoolOrg}核查统计（`)
    .replace(/[；;，,、]+$/g, '')
    .trim();
  if (s === '数据来源：' || s.length < 6) {
    return `数据来源：${schoolOrg}公开资料核查与整理`;
  }
  return s;
}

export function isInternalSelfFootnote(src: EvidenceSourceItem, meta: SurveyReportMeta): boolean {
  let rawUrl = String(src.url || '').trim();
  if (!/^https?:\/\//i.test(rawUrl) && Array.isArray(src.mergedMembers)) {
    for (const mem of src.mergedMembers) {
      if (mem && typeof mem === 'object' && typeof mem.url === 'string' && /^https?:\/\//i.test(mem.url.trim())) {
        rawUrl = mem.url.trim();
        break;
      }
    }
  }
  // Any source with a real external public http(s) URL is verifiable and should be kept as a footnote
  if (/^https?:\/\//i.test(rawUrl)) return false;

  const agency = String(src.agency || src.publisher || src.organization || src.source || '').trim();
  const title = String(src.title || '').trim();
  const combined = `${agency} ${title} ${src.docNo || ''} ${src.period || ''}`;

  // External national / provincial / municipal / industry / peer-college authoritative sources are kept
  const externalAuthoritativeRe =
    /教育部|工信部|工业和信息化部|人社部|人力资源|发改委|国家统计局|海关总署|商务部|财政部|市场监管|国家数据局|科技部|国务院|省人民政府|省政府|省工信厅|省教育厅|省发改委|省商务厅|省人社厅|省科技厅|省统计局|市政府|市人民政府|市工信局|市商务局|市人社局|市统计局|行业协会|联合会|产业联盟|学会|职教集团|大众日报|齐鲁网|人民网|新华|中国纺织报|科创中国|职业分类大典|国家职业技能标准|专业简介|专业教学标准|教职成|工信部联|鲁工信|招生网|招生信息网|教育招生考试院/;
  if (
    externalAuthoritativeRe.test(agency) ||
    /职业分类大典|国家职业技能标准|专业简介（2022|专业教学标准|教职成〔|工信部联|鲁工信/.test(title)
  ) {
    return false;
  }

  // Own-school / ontology / teaching-group / internal-gap self-citations do not belong in page-bottom footnotes
  const ownSchoolOrInternalRe =
    /本体库|专业本体|本体知识库|校本已审定|学校专业建设档案|项目口径卡|口径卡|本项目教研|教研建议|专业建设调研组|待补清单|待核实|待学校提供|待回收|现设方案基准|有效统计集|模块重构|已审定条目|概念实例|语义口径/;
  if (ownSchoolOrInternalRe.test(combined)) return true;
  if (meta.organization && agency.includes(meta.organization)) return true;
  if (/山东科技职业大学/.test(agency) && !/招生|公报|年报/.test(title)) return true;
  if (!agency || agency === '—') return true;
  return false;
}

export function sanitizeOfficialFootnote(src: EvidenceSourceItem, meta: SurveyReportMeta): string {
  const schoolPlanLabel = `《${meta.majorName}${meta.majorCode ? `（${meta.majorCode}）` : ''}专业现行人才培养方案与教学计划》`;
  const schoolOrg = meta.organization || `${meta.majorName}专业建设调研组`;
  let agency = String(src.agency || src.publisher || src.organization || src.source || '').trim();
  let title = String(src.title || '').trim();
  let docNo = String(src.docNo || '').trim();
  let period = String(src.period || src.date || src.publishDate || '').trim();
  let rawUrl = String(src.url || '').trim();
  if (!/^https?:\/\//i.test(rawUrl) && Array.isArray(src.mergedMembers)) {
    for (const mem of src.mergedMembers) {
      if (mem && typeof mem === 'object' && typeof mem.url === 'string' && /^https?:\/\//i.test(mem.url.trim())) {
        rawUrl = mem.url.trim();
        break;
      }
    }
  }
  const publicUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';

  const isInternalSchoolRef =
    /本体库|本体知识库|专业本体|项目口径卡|口径卡|kb:\/\/major|project-context|确认态/i.test(`${agency} ${title} ${docNo} ${period} ${rawUrl}`);
  const isInternalBatchRef =
    /^(?:[ABC][1-3]-|本项目\s*[ABC][1-3]|project:\/\/)/i.test(`${title} ${agency} ${rawUrl}`);

  const cleanField = (val: string): string =>
    val
      .replace(/知识库文档[：:][^\s｜|]*/g, '')
      .replace(/kb:\/\/[^\s｜|）)]+/gi, '')
      .replace(/project:\/\/[^\s｜|）)]+/gi, '')
      .replace(/（?检索日期?\s*\d{4}-\d{2}-\d{2}）?/g, '')
      .replace(/（?\d{4}-\d{2}-\d{2}\s*检索）?/g, '')
      .replace(/（现任期）/g, '')
      .replace(/（转载）/g, '')
      .replace(/（网易转载）/g, '')
      .replace(/（按\s*tier\s*标注）/gi, '')
      .replace(/确认态[（(]\s*Confirmed\s*[)）]/gi, '')
      .replace(/确认态/g, '')
      .replace(/(?:原文(?:要点)?核到|摘要核到待复核|摘要核到)/g, '')
      .replace(/(?:山科职本)?(?:\d{6}\s*)?(?:专业)?本体(?:知识)?库(?:已审定实例)?[（(]?[^）)]*[）)]?[：:]?/g, schoolOrg)
      .replace(/山科职本专业本体(?:知识库)?/g, schoolOrg)
      .replace(/专业本体(?:知识)?库|本体库\s*\d{4}\s*版|本体库|专业本体/g, '学校专业建设档案')
      .replace(/语义已审定/g, '现行标准')
      .replace(/已审定计算口径/g, '核算标准')
      .replace(/语义口径「([^」]+)」/g, '$1（现行规范）')
      .replace(/概念实例「([^」]+)」/g, `${meta.majorName}专业$1汇编`)
      .replace(/实例(?=\s*\d+\s*条|）)/g, '条目')
      .replace(/知识库/g, '公开政策与标准资料')
      .replace(/项目口径卡|共享口径卡|口径卡/g, '')
      .replace(/本项目\s*[ABC][1-3]《([^》]+)》/g, '《$1》')
      .replace(/本项目教研专家组|本项目教研组/g, schoolOrg)
      .replace(/[ABC][1-3]-[^｜|\s》]+\.md/g, '')
      .replace(/(?:^|(?<=《))[ABC][1-3]-/g, '')
      .replace(/[ABC][1-3]-G\d+(?:\s*至\s*[ABC][1-3]-G\d+)?/g, '')
      .replace(/待补清单\s*$/g, '专业调研待补充核实事项清单')
      .replace(/[ABC][1-3]\s*附件引用件/g, '')
      .replace(/（?[ABC][1-3]\s*附件[^）)]*）?/g, '')
      .replace(/\s*落盘/g, '')
      .replace(/本轮未回收[，,]?\s*问卷底稿见\s*C1[^｜|]*/g, '专业建设调研问卷设计底稿（待学校组织回收统计）')
      .replace(/待回收（[^）]+）/g, schoolOrg)
      .replace(/核验状态[^｜|]*/g, '')
      .replace(/《\s*》|〈\s*〉|（\s*）|\(\s*\)/g, '')
      .replace(/^[—\-–\s]+$/g, '')
      .replace(/[，,、；;]\s*$/g, '')
      .replace(/^\s*[，,、；;]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  agency = cleanField(agency);
  title = cleanField(title);
  docNo = cleanField(docNo);
  period = cleanField(period);

  if (isInternalSchoolRef && !/教育部|工信部|人社部|人力资源|省政府|省工信厅|省教育厅|潍坊市/.test(agency)) {
    agency = agency.replace(/[·・/]\s*$/, '').trim() || schoolOrg;
    if (!title || /现设方案基准|63\s*门专业课程|196\s*人/.test(title)) {
      title = schoolPlanLabel;
    }
  }
  if (!title && docNo) {
    title = docNo;
    docNo = '';
  }
  if (isInternalBatchRef && !title) {
    title = `${meta.majorName}专业调研专题汇总表`;
  }
  if (!agency || agency === '—') agency = schoolOrg;

  // Follow GB/T 15834: avoid nested double guillemets 《关于印发《...》的通知》 -> 《关于印发〈...〉的通知》
  let titlePart = '';
  if (title) {
    let cleanedTitle = title.replace(/^（([^（）]+)）$/, '$1').trim();
    if (cleanedTitle.startsWith('《') && cleanedTitle.endsWith('》')) {
      cleanedTitle = cleanedTitle.slice(1, -1);
    } else if (/^《[^《》]+》[（(][^）)]+[）)]$/.test(cleanedTitle)) {
      cleanedTitle = cleanedTitle.replace(/^《([^《》]+)》([（(][^）)]+[）)])$/, '$1$2');
    }
    const normalizedInner = cleanedTitle.replace(/《/g, '〈').replace(/》/g, '〉').replace(/〈\s*〉/g, '').trim();
    if (normalizedInner) titlePart = `《${normalizedInner}》`;
  }

  const metaTail = [docNo && !titlePart.includes(docNo) ? docNo : '', period && !titlePart.includes(period) ? period : '']
    .filter(Boolean)
    .join('，');
  const suffix = metaTail ? `（${metaTail}）` : '';
  const urlTail = publicUrl ? `，[${publicUrl}](${publicUrl})` : '';
  return `数据来源：${agency}${titlePart ? `：${titlePart}` : ''}${suffix}${urlTail}`;
}

export function stripInternalVerificationColumns(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().includes('|') && i + 1 < lines.length && /^\|?\s*:?-{1,}:?\s*\|/.test(lines[i + 1]!.trim())) {
      const tblLines = [line, lines[i + 1]!];
      let j = i + 2;
      while (j < lines.length && lines[j]!.trim().includes('|')) {
        tblLines.push(lines[j]!);
        j++;
      }
      const splitCells = (l: string) => {
        const t = l.trim().replace(/^\|/, '').replace(/\|$/, '');
        return t.split('|').map((c) => c.trim());
      };
      const hdrs = splitCells(tblLines[0]!);
      const lastHdr = (hdrs[hdrs.length - 1] || '').replace(/\*\*/g, '').trim();
      const dataCellsInLastCol = tblLines
        .slice(2)
        .map((tl) => splitCells(tl)[hdrs.length - 1] || '')
        .filter(Boolean);
      const internalSourceCellCount = dataCellsInLastCol.filter((c) =>
        /^(?:〔S[^〕]+〕|S-[ABC]\d-\d+|S\d{1,3}|[ABC][1-3]-\d{1,3}|A[1-3]\s*表|B[1-3]\s*表|C[1-2]\s*表|本附件表|试算|【待核实】|[-—~～]|[\s、，,;；（）()二手的原件待复核已核实算表述待核原文]+)+$/.test(
          c
        ) || /(?:〔S[^〕]+〕|S-[ABC]\d-\d+|(?<![A-Za-z0-9_^-])(?:S\d{1,3}|[ABC][1-3]-\d{1,3})(?![A-Za-z0-9_-])|A[1-3]\s*表\s*\d+)/.test(c)
      ).length;
      const isEvidenceCodeCol = /^(?:证据|证据编号|佐证|佐证编号|编号)$/.test(lastHdr);
      const isInternalSourceOnlyCol =
        ((hdrs.length >= 4 && /^(?:来源|信源|数据来源|依据来源)$/.test(lastHdr)) ||
          (hdrs.length >= 3 && isEvidenceCodeCol)) &&
        (dataCellsInLastCol.length === 0 || internalSourceCellCount / dataCellsInLastCol.length >= 0.5);
      const dropLast =
        (hdrs.length >= 4 && /^(?:核验状态|核实状态|核查情况[:：]?|状态)$/.test(lastHdr)) ||
        isInternalSourceOnlyCol;
      const cleanedTbl = tblLines.map((tl, rowIdx) => {
        let cells = splitCells(tl);
        if (dropLast && cells.length >= hdrs.length) {
          cells = cells.slice(0, hdrs.length - 1);
        }
        if (rowIdx >= 2) {
          cells = cells.map((c) =>
            c
              .replace(/｜\s*(?:\*\*)?(?:原文(?:要点)?核到|仅核到摘要|摘要核到|检索\s*\d{4}-\d{2}-\d{2})[^|]*/g, '')
              .replace(/（\s*(?:网易)?转载\s*）/g, '')
              .replace(/，\s*网易转载/g, '')
              .replace(/官网入口[，,]?\s*待点验/g, '官网公开页面')
              .replace(/[，,、\s]*发文字号待点验/g, '（发文字号以公文原件为准）')
              .replace(/[，,、\s]*待点验/g, '')
              .replace(/（沿用\s*[ABC][1-3][^）]*）/g, '')
              .replace(/（[ABC][1-3]\s*[一二三四五六七八九十（()）0-9\s]+）/g, '')
              .replace(/（见\s*[ABC][1-3][^）]*）/g, '')
              .replace(/〔S(?:-[A-Za-z0-9-]+|\d+)〕/g, '')
              .replace(/(?<![A-Za-z0-9_^-])S-[ABC]\d-\d{1,3}(?![A-Za-z0-9_-])/g, '')
              .replace(/[、，,\s]*(?:见\s*)?(?:附件\s*)?[ABC][1-3]\s*(?:表\s*\d+[-—]\d+|第\s*[\d.一二三四五六七八九十]+\s*节)/g, '')
              .replace(/（\s*）/g, '')
              .replace(/二手源[，,]?\s*(?:\*\*)?原件待复核(?:\*\*)?/g, '公开媒体报道')
              .replace(/[✅⚠️⛔]\s*/g, '')
              .trim()
          );
        }
        return `| ${cells.join(' | ')} |`;
      });
      out.push(...cleanedTbl);
      i = j;
      continue;
    }
    out.push(line);
    i++;
  }
  return out.join('\n');
}

export function sanitizeOfficialProse(md: string, meta: SurveyReportMeta): string {
  const schoolPlan = `本校${meta.majorName}专业现行教学计划与专业建设档案`;
  const schoolOrg = meta.organization || `${meta.majorName}专业建设调研组`;
  const cleaned = md
    // Strip redundant Markdown blockquote data-source callouts (> 数据来源：...) that render as boxes under charts
    .replace(/^\s*>\s*(?:数据来源|来源|注[:：]\s*数据来源)[:：][^\n]*$/gm, '')
    // Strip internal draft metadata header lines from batch attachments
    .replace(
      /^\s*(?:\*\*)?(?:专业名称与代码|办学层次与学制|编制单位|数据截止日期|使用说明|专业|学校|服务面向|检索日期|配套证据账本|配套调研依据汇编|证据规则|数据口径|产出日期)(?:\*\*)?[:：][^\n]*$/gm,
      ''
    )
    // Strip internal audit / red-team notes blockquotes inside attachments
    .replace(/^\s*>\s*(?:\*\*)?(?:口径差异留痕|交叉校验|口径留痕|红线提示|读表口径|代码口径留痕|应用型本科列口径|编制说明|说明[:：]\s*本表只列)[^\n]*$/gm, '')
    // Strip internal workflow / AI meta-disclaimer paragraphs that never belong in an official MOE submission report
    .replace(/^\s*需要说明一处实证限制[:：][^\n]*$/gm, '')
    .replace(/^\s*本次调研限于[^\n]*进入下一阶段编制。?\s*$/gm, '')
    .replace(/[，,、\s]*发文字号待点验/g, '（发文字号以公文原件为准）')
    .replace(/[，,、\s]*待点验/g, '')
    .replace(/（沿用\s*[ABC][1-3][^）]*）/g, '')
    .replace(/（[ABC][1-3]\s*[一二三四五六七八九十（()）0-9\s]+）/g, '')
    .replace(/（见\s*(?:附件\s*)?[ABC][1-3][^）]*）/g, '')
    .replace(/〔S(?:-[A-Za-z0-9-]+|\d+)〕/g, '')
    .replace(/【[ABC][1-3]-\d{1,3}】/g, '')
    .replace(/[，,]?\s*见第[一二三四五六七八九十\d]+章\s*W\d+/g, '')
    .replace(/(?<![A-Za-z0-9_^-])S-[ABC]\d-\d{1,3}(?![A-Za-z0-9_-])/g, '')
    .replace(/(?:见\s*)?(?:附件\s*)?[ABC][1-3]\s*(表\s*\d+(?:[-—]\d+){2})/g, '$1')
    .replace(/(?:见\s*)?(?:附件\s*)?[ABC][1-3]\s*(?:表\s*\d+[-—]\d+|第\s*[\d.一二三四五六七八九十]+\s*节)/g, '本报告相关对照表')
    .replace(/表\s*A[12]\s*[-—–]\s*(?:\d+|x|X)/g, '表1-1')
    .replace(/表\s*B2\s*[-—–]\s*(?:\d+|x|X)/g, '表3-2-1')
    .replace(/表\s*C2\s*[-—–]\s*(?:\d+|x|X)/g, '表8-1')
    .replace(/表\s*A8\s*[-—–]\s*(?:\d+|x|X)/g, '表8-1')
    .replace(/表\s*A(\d{1,2})\s*[-—–]\s*(\d+)/g, '表$1-$2')
    .replace(/表\s*[ABC][1-3]\s*[-—–]\s*(?:\d+|x|X)/g, '相关附件明细表')
    .replace(/待联网采集公开人培/g, '【待补充：相关院校公开培养方案原件】')
    .replace(/隔离域/g, '校本专业档案')
    .replace(/概念实例/g, '专业条目')
    .replace(/第\s*[1-3]\s*批附件/g, '本调研阶段成果')
    .replace(/第\s*[1-3]\s*批(?=产业|企业|课程|实训|调研|问卷)/g, '专项')
    .replace(/（\s*）/g, '')
    .replace(/原文条款/g, '标准条款')
    .replace(/kb:\/\/[^\s）)\]，。；、]+/gi, '')
    .replace(/project:\/\/[^\s）)\]，。；、]+/gi, '')
    .replace(/知识库文档[：:]\s*/g, '')
    .replace(/(?:挂载的)?(?:山科职本)?(?:专业)?本体(?:知识)?库(?:已审定实例)?/g, schoolPlan)
    .replace(/本体库确认态|本体确认态|本体快照|本体库|本体公开权威标准(?:与学校专业档案)?/g, schoolPlan)
    .replace(/专业本体/g, '专业课程与岗位对应体系')
    .replace(/已挂知识库|本地知识库|文本库确认态|文本库|知识库/g, '公开权威标准与学校专业档案')
    .replace(/项目已审定标杆院校清单/g, '相关院校公开招生与专业建设资料')
    .replace(/项目已审定/g, '公开核查')
    .replace(/本轮(?:检索)?未取得/g, '本次调研暂未取得')
    .replace(/本轮(?:调研|检索|工作)?/g, '本次调研')
    .replace(/由科研处在定稿前逐家复核/g, '公开口径以企业官网及最新年报为准')
    .replace(/官网发布日期待核/g, '官网发布日期【待补充：发布机构官网】')
    .replace(/【待核原件】/g, '【待补充：教务处核对原件】')
    .replace(/【待核\s*([^】]+)】/g, '【待补充：教务处核对 $1】')
    .replace(/项目口径卡|共享口径卡|口径卡/g, `${schoolOrg}核定口径`)
    .replace(/evidence_sources\.json|evidence_[A-Za-z0-9_-]+\.json|sources_[A-Za-z0-9_-]+\.json|project-context\.md|stage1_summary\.json/gi, '调研依据汇编')
    .replace(/第\s*[1-3]\s*批补采(?:增补)?[:：]?\s*/g, '')
    .replace(/^\s*\*\*链接升级说明[^\n]*$/gm, '')
    .replace(/证据账本/g, '调研依据汇编')
    .replace(/脚本实算回填|脚本实算|脚本复核|脚本核算/g, '统计核算')
    .replace(/程序直拼/g, '汇总整理')
    .replace(/走?分支\s*B（降级溯源路径）|分支\s*B/g, '参照《职业教育专业简介（2022年修订）》及相近专业国家教学标准路径')
    .replace(/（已审定）|确认态/g, '现行有效口径')
    .replace(/(?:经)?第\s*[1-3一二三]\s*批审定/g, '经调研组核定')
    .replace(/原文(?:要点)?核到(?:（[^）]*）)?/g, '已核查原文')
    .replace(/摘要核到待复核|摘要核到/g, '公开摘要参考')
    .replace(/（可直接派单）/g, '')
    .replace(/序级判读/g, '梯次研判')
    .replace(/落盘至项目目录|真实落盘|已落盘|落盘/g, '整理归档')
    .replace(/(?:红队|打回|稿件|退回|二次|首轮|本轮|一轮|精准(?:局部)?|定向)返修/g, '修订完善')
    .replace(/核验状态[：:]?\s*/g, '核查情况：')
    .replace(/待补核/g, '待进一步核查')
    .replace(/^\s*---\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  return stripInternalVerificationColumns(cleaned);
}

function stripInternalDraftSubsections(sectionMd: string): string {
  const lines = sectionMd.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let skippingLevel = 0;
  for (const line of lines) {
    const hm = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (hm) {
      const lvl = hm[1]!.length;
      const headingTitle = hm[2]!.trim();
      if (skippingLevel > 0 && lvl <= skippingLevel) {
        skippingLevel = 0;
      }
      if (
        /^(?:(?:[一二三四五六七八九十]+|\d+(?:\.\d+)?)[、.．\s]\s*)?(?:编制口径|编制说明|说明|院校选取口径|收录规则|数据规则|引用来源清单|参考来源清单|待补充与待审定|待补充清单|待审定清单|待补清单|使用提示|待补与缺口|缺口与待补|数据缺口与待补清单|缺口清单|证据核验状态汇总|已检索路径|自检清单|内部口径|本轮结论|与第\s*[1-3]\s*批附件的衔接|附[:：]\s*本卷统计口径与处理规则)/.test(
          headingTitle
        )
      ) {
        skippingLevel = lvl;
        continue;
      }
    }
    if (skippingLevel > 0) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

/**
 * Deterministically merges multi-chapter main-body files (`正文_01..正文_05`) while
 * globally renumbering per-chapter local footnotes (`[^1]..[^k]`) to sequential `[^1]..[^N]`.
 * Prevents silent footnote overwrite/mismatch when independent chapter files each start at `[^1]`.
 */
export function mergeMainBodyPartsWithRenumberedFootnotes(parts: string[]): {
  merged: string;
  totalFootnotes: number;
  renumbered: boolean;
} {
  const cleanParts = parts.map((p) => String(p || '').replace(/\r\n/g, '\n').trim()).filter(Boolean);
  if (cleanParts.length <= 1) {
    const single = cleanParts[0] || '';
    const singleDefs = (single.match(/^\[\^([^\s\]]+)\]:/gm) || []).length;
    return { merged: single, totalFootnotes: singleDefs, renumbered: false };
  }

  let nextId = 1;
  let anyRenumbered = false;
  const mergedBodies: string[] = [];
  const mergedDefs: string[] = [];

  for (const part of cleanParts) {
    const lines = part.split('\n');
    const localDefs = new Map<string, string>();
    const defOrder: string[] = [];
    const bodyLines: string[] = [];
    for (const line of lines) {
      const m = /^\[\^([^\s\]]+)\]:\s*(.*)$/.exec(line.trim());
      if (m) {
        const lid = m[1]!.trim();
        const text = m[2]!.trim();
        if (!localDefs.has(lid)) defOrder.push(lid);
        localDefs.set(lid, text);
      } else {
        bodyLines.push(line);
      }
    }

    let bodyText = bodyLines.join('\n').trim();
    if (localDefs.size > 0) {
      const localMap = new Map<string, string>();
      for (const m of bodyText.matchAll(/\[\^([^\s\]]+)\]/g)) {
        const lid = m[1]!.trim();
        if (localDefs.has(lid) && !localMap.has(lid)) {
          const gid = String(nextId++);
          if (gid !== lid) anyRenumbered = true;
          localMap.set(lid, gid);
        }
      }
      for (const lid of defOrder) {
        if (!localMap.has(lid)) {
          const gid = String(nextId++);
          if (gid !== lid) anyRenumbered = true;
          localMap.set(lid, gid);
        }
      }
      bodyText = bodyText.replace(/\[\^([^\s\]]+)\]/g, (full, rawId: string) => {
        const lid = rawId.trim();
        const mapped = localMap.get(lid);
        return mapped ? `[^${mapped}]` : full;
      });
      for (const [lid, gid] of localMap.entries()) {
        mergedDefs.push(`[^${gid}]: ${localDefs.get(lid) || ''}`);
      }
    }
    mergedBodies.push(bodyText);
  }

  const combinedBody = mergedBodies.filter(Boolean).join('\n\n').trim();
  const merged =
    mergedDefs.length > 0 ? `${combinedBody}\n\n${mergedDefs.join('\n')}` : combinedBody;
  return { merged, totalFootnotes: mergedDefs.length, renumbered: anyRenumbered };
}

export function buildNextVersionTag(existingEntries: ReportVersionLedgerEntry[], bump: 'minor' | 'major' = 'minor'): string {
  if (!existingEntries || existingEntries.length === 0) return 'V1.0';
  const last = existingEntries[existingEntries.length - 1]!.version || 'V1.0';
  const m = /^V(\d+)\.(\d+)$/i.exec(last.trim());
  if (!m) return bump === 'major' ? 'V2.0' : 'V1.1';
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return bump === 'major' ? `V${major + 1}.0` : `V${major}.${minor + 1}`;
}

export function upsertReportVersionLedger(
  existingRaw: string | null | undefined,
  meta: Pick<SurveyReportMeta, 'majorCode' | 'majorName'>,
  entry: ReportVersionLedgerEntry
): ReportVersionLedger {
  let ledger: ReportVersionLedger = {
    majorCode: meta.majorCode,
    majorName: meta.majorName,
    currentVersion: entry.version,
    currentDataCutoffDate: entry.dataCutoffDate,
    entries: []
  };
  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw) as Partial<ReportVersionLedger>;
      if (parsed && Array.isArray(parsed.entries)) {
        ledger.entries = parsed.entries;
      }
    } catch {
      // start fresh ledger if malformed
    }
  }
  const idx = ledger.entries.findIndex((e) => e.version === entry.version);
  if (idx >= 0) {
    ledger.entries[idx] = { ...ledger.entries[idx], ...entry };
  } else {
    ledger.entries.push(entry);
  }
  ledger.currentVersion = entry.version;
  ledger.currentDataCutoffDate = entry.dataCutoffDate;
  return ledger;
}

const APPENDIX_TITLES: Record<number, string> = {
  1: '相关政策文件与国家标准明细表',
  2: '调研行业组织明细表',
  3: '代表性调研企业信息表',
  4: '同类调研院校明细表',
  5: '全国各地代表性龙头企业高端技能岗位需求情况',
  6: '本省重点龙头与产教融合企业高端技能岗位需求情况',
  7: '本市特色集群代表企业高端技能岗位需求情况',
  8: '应用型本科、职业本科与高职专科三维对比分析表',
  9: '行业、企业人才需求调研问卷',
  10: '同类院校专业建设调研问卷',
  11: '毕业生就业与职业发展跟踪调研问卷',
  12: '同类院校深度访谈大纲',
  13: '行业企业深度访谈大纲',
  14: '实地调研与专家论证现场照片归档页'
};

function collectSourceAliasKeys(item: EvidenceSourceItem): string[] {
  const keys = new Set<string>();
  const add = (v: unknown) => {
    const s = String(v || '').trim();
    if (s) keys.add(s);
  };
  add(item.id);
  add(item.refId);
  for (const a of item.idAliases || []) add(a);
  for (const a of item.aliases || []) add(a);
  for (const a of item.mergedFrom || []) add(a);
  for (const m of item.mergedMembers || []) {
    if (typeof m === 'string') add(m);
    else if (m && typeof m === 'object') {
      add(m.id);
      add(m.refId);
    }
  }
  return [...keys];
}

export function parseEvidenceSourcesInput(raw?: EvidenceSourceItem[] | string): EvidenceSourceItem[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .filter((x) => x && String(x.id || '').trim().length > 0)
      .map((x) => {
        let resolvedUrl = String(x.url || '').trim();
        if (!/^https?:\/\//i.test(resolvedUrl) && Array.isArray(x.mergedMembers)) {
          for (const mem of x.mergedMembers) {
            if (mem && typeof mem === 'object' && typeof mem.url === 'string' && /^https?:\/\//i.test(mem.url.trim())) {
              resolvedUrl = mem.url.trim();
              break;
            }
          }
        }
        return {
          ...x,
          id: String(x.id).trim(),
          agency: String(x.agency || x.publisher || x.organization || x.source || '').trim(),
          title: String(x.title || '').trim(),
          period: x.period || x.date || x.publishDate,
          url: resolvedUrl || x.url
        };
      })
      .filter((x) => x.agency.length > 0 || x.title.length > 0);
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parseEvidenceSourcesInput(parsed);
    if (parsed && Array.isArray(parsed.sources)) return parseEvidenceSourcesInput(parsed.sources);
    if (parsed && Array.isArray(parsed.items)) return parseEvidenceSourcesInput(parsed.items);
  } catch {
    // ignore malformed json
  }
  return [];
}

function stripInlineBackticksOutsideCodeFences(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let inCode = false;
  return lines
    .map((line) => {
      if (line.trim().startsWith('```')) {
        inCode = !inCode;
        return line;
      }
      if (inCode) return line;
      return line.replace(/`([^`\n]+)`/g, '$1');
    })
    .join('\n');
}

function stripExistingFootnoteDefs(md: string): { body: string; inlineDefs: Map<string, string> } {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  const inlineDefs = new Map<string, string>();
  let inCode = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCode = !inCode;
      kept.push(line);
      continue;
    }
    if (!inCode) {
      const m = /^\[\^([^\s\]]+)\]:\s*(.+)$/.exec(trimmed);
      if (m) {
        inlineDefs.set(m[1]!.trim(), m[2]!.trim());
        continue;
      }
    }
    kept.push(line);
  }
  return { body: kept.join('\n').trimEnd(), inlineDefs };
}

function extractExplicitAppendixSection(md: string, num: number): string | null {
  const normalized = md.replace(/\r\n/g, '\n');
  // 1) Explicit HTML comment marker <!-- APPENDIX:N --> ... <!-- /APPENDIX:N -->
  const markerRe = new RegExp(`<!--\\s*APPENDIX:${num}\\s*-->([\\s\\S]*?)<!--\\s*/APPENDIX:${num}\\s*-->`, 'i');
  const markerHit = markerRe.exec(normalized);
  if (markerHit && markerHit[1]?.trim()) {
    return markerHit[1].trim();
  }
  // 2) Heading "## 附件 N：..." or "### 附件 N：..."
  const headingRe = new RegExp(`^(#{1,3})\\s*(?:附件|附录)\\s*${num}(?:[:：\\s][^\\n]*)?$`, 'm');
  const startMatch = headingRe.exec(normalized);
  if (!startMatch) return null;
  const headingLevel = startMatch[1]!.length;
  const startIdx = startMatch.index;
  const beforeStart = normalized.slice(0, startIdx).replace(/^\s*(?:---+\s*)*$/, '').trim();
  const afterStart = normalized.slice(startIdx + startMatch[0].length);
  // If the file itself starts with "## 附件 N：..." (whole-file appendix), do NOT truncate at internal "## 一、/## 二、" subheadings;
  // only stop if another explicit "## 附件 M" begins later in the same file.
  const nextHeadingRe =
    beforeStart.length === 0
      ? /^#{1,3}\s*(?:附件|附录)\s*\d+(?:[:：\s][^\n]*)?$/m
      : new RegExp(`^#{1,${headingLevel}}\\s+`, 'm');
  const nextMatch = nextHeadingRe.exec(afterStart);
  const block = nextMatch
    ? normalized.slice(startIdx, startIdx + startMatch[0].length + nextMatch.index)
    : normalized.slice(startIdx);
  // Normalize heading level to ## 附件 N：...
  return block.replace(/^#{1,3}\s*/, '## ').trim();
}

function parseAllMarkdownTableBlocks(
  md: string
): Array<{ caption: string; table: string; heading: string; sectionHeading: string; headerRow: string }> {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const blocks: Array<{ caption: string; table: string; heading: string; sectionHeading: string; headerRow: string }> =
    [];
  let sectionHeading = '';
  let currentHeading = '';
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (/^#{1,2}\s+/.test(trimmed)) {
      sectionHeading = trimmed;
      currentHeading = trimmed;
      continue;
    }
    if (/^#{3,4}\s+/.test(trimmed)) {
      currentHeading = trimmed;
      continue;
    }
    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?\s*:?-{1,}:?\s*\|/.test(lines[i + 1]!.trim())) {
      const prevLine = i > 0 ? lines[i - 1]!.trim() : '';
      const prev2Line = i > 1 && !prevLine ? lines[i - 2]!.trim() : '';
      const cleanCap = (s: string) => s.replace(/^\*\*|\*\*$/g, '').trim();
      const caption = /^\*{0,2}表\s*\S+/.test(prevLine)
        ? cleanCap(prevLine)
        : /^\*{0,2}表\s*\S+/.test(prev2Line)
          ? cleanCap(prev2Line)
          : '';
      const tblLines = [lines[i]!, lines[i + 1]!];
      let j = i + 2;
      while (j < lines.length && lines[j]!.trim().includes('|')) {
        tblLines.push(lines[j]!);
        j++;
      }
      blocks.push({
        caption,
        table: tblLines.join('\n'),
        heading: currentHeading,
        sectionHeading,
        headerRow: lines[i]!
      });
      i = j - 1;
    }
  }
  return blocks;
}

function filterMarkdownTableRows(
  tableBlock: string,
  predicate: (rowLine: string) => boolean,
  minMatchedRows = 1
): string | null {
  const lines = tableBlock.replace(/\r\n/g, '\n').split('\n');
  const tblStart = lines.findIndex((l, idx) => l.trim().includes('|') && idx + 1 < lines.length && /^\|?\s*:?-{1,}:?\s*\|/.test(lines[idx + 1]!.trim()));
  if (tblStart < 0) return null;
  const prefix = lines.slice(0, tblStart);
  const hdr = lines[tblStart]!;
  const sep = lines[tblStart + 1]!;
  const bodyRows = lines.slice(tblStart + 2).filter((l) => l.trim().includes('|'));
  const kept = bodyRows.filter(predicate);
  if (kept.length < minMatchedRows) return null;
  const firstHdrCell = hdr.trim().replace(/^\|/, '').replace(/\|$/, '').split('|')[0]?.replace(/\*\*/g, '').trim() || '';
  const renumbered = /^序号$/.test(firstHdrCell)
    ? kept.map((row, idx) => row.replace(/^(\s*\|\s*)\d+(\s*\|)/, `$1${idx + 1}$2`))
    : kept;
  return [...prefix, hdr, sep, ...renumbered].join('\n').trim();
}

function extractFirstMarkdownTableBlock(
  md: string,
  keywordPattern?: RegExp,
  excludePattern?: RegExp,
  allowFallbackToFirst = true
): string | null {
  let blocks = parseAllMarkdownTableBlocks(md);
  if (excludePattern) {
    const filtered = blocks.filter(
      (b) => !excludePattern.test(`${b.sectionHeading}\n${b.heading}\n${b.caption}\n${b.headerRow}`)
    );
    if (filtered.length > 0) blocks = filtered;
  }
  if (blocks.length === 0) return null;
  if (!keywordPattern) {
    const first = blocks[0]!;
    return first.caption ? `${first.caption}\n\n${first.table}` : first.table;
  }
  // Prefer matching the parent section heading + table subheading + caption + table header row first
  const byHeader = blocks.find((b) =>
    keywordPattern.test(`${b.sectionHeading}\n${b.heading}\n${b.caption}\n${b.headerRow}`)
  );
  const chosen =
    byHeader ||
    blocks.find((b) => keywordPattern.test(`${b.sectionHeading}\n${b.heading}\n${b.caption}\n${b.table}`)) ||
    (allowFallbackToFirst ? blocks[0]! : null);
  if (!chosen) return null;
  return chosen.caption ? `${chosen.caption}\n\n${chosen.table}` : chosen.table;
}

function extractAppendix8ThreeTierTable(md: string): string | null {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const blocks: Array<{ caption: string; table: string; heading: string; score: number }> = [];
  let currentHeading = '';
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (/^#{1,4}\s+/.test(trimmed)) {
      currentHeading = trimmed;
      continue;
    }
    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?\s*:?-{1,}:?\s*\|/.test(lines[i + 1]!.trim())) {
      const prevLine = i > 0 ? lines[i - 1]!.trim() : '';
      const prev2Line = i > 1 && !prevLine ? lines[i - 2]!.trim() : '';
      const cleanCap = (s: string) => s.replace(/^\*\*|\*\*$/g, '').trim();
      const caption = /^\*{0,2}表\s*\S+/.test(prevLine)
        ? cleanCap(prevLine)
        : /^\*{0,2}表\s*\S+/.test(prev2Line)
          ? cleanCap(prev2Line)
          : '';
      const tblLines = [lines[i]!, lines[i + 1]!];
      let j = i + 2;
      while (j < lines.length && lines[j]!.trim().includes('|')) {
        tblLines.push(lines[j]!);
        j++;
      }
      const table = tblLines.join('\n');
      const headerRow = tblLines[0] || '';
      const combined = `${currentHeading}\n${caption}\n${table}`;
      const tierHits = ['高职专科', '职业本科', '应用型本科', '普通本科'].filter((kw) =>
        combined.includes(kw)
      ).length;
      const isFiveDimMatrix =
        /典型工作任务/.test(headerRow) && /职业能力|核心能力/.test(headerRow) && tierHits < 2;
      let score = tierHits * 10;
      if (/附件\s*8|三类层次|三维对比|层次对照|错位定位/.test(`${currentHeading} ${caption}`)) score += 25;
      if (/高职专科/.test(headerRow) && /应用型本科|普通本科/.test(headerRow)) score += 30;
      if (isFiveDimMatrix) score -= 40;
      blocks.push({ caption, table, heading: currentHeading, score });
      i = j - 1;
    }
  }
  if (blocks.length === 0) return null;
  blocks.sort((a, b) => b.score - a.score);
  const chosen = blocks[0]!;
  if (chosen.score <= 0) return null;
  return chosen.caption ? `${chosen.caption}\n\n${chosen.table}` : chosen.table;
}

export function reconcileMarkdownChartReferences(markdown: string, availablePngFiles: string[]): string {
  if (!markdown || availablePngFiles.length === 0) return markdown;
  const availableSet = new Set(availablePngFiles.map((f) => f.trim()));
  const byChartIndex = new Map<string, string>();
  for (const fn of availablePngFiles) {
    const clean = fn.trim();
    const m = /^(chart_(\d+))(?:_[^.]+)?\.png$/i.exec(clean);
    if (m && m[2]) {
      // Prefer exact match if both exist, else store rendered filename by index
      if (!byChartIndex.has(m[2])) {
        byChartIndex.set(m[2], clean);
      }
    }
  }
  return markdown.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt, targetRaw) => {
    const cleanTarget = String(targetRaw || '').trim();
    if (availableSet.has(cleanTarget)) return full;
    const base = path.basename(cleanTarget);
    if (availableSet.has(base)) return `![${alt}](${base})`;
    const idxMatch = /^chart_(\d+)(?:_[^.]+)?\.png$/i.exec(base);
    if (idxMatch && idxMatch[1]) {
      const mapped = byChartIndex.get(idxMatch[1]);
      if (mapped) return `![${alt}](${mapped})`;
    }
    return full;
  });
}

function findBatchFileContent(files: Record<string, string>, pattern: RegExp): string | null {
  const entries = Object.entries(files).filter(([name, content]) => content && content.trim() && !/_bak_/i.test(name));
  // Prefer exact batch-code file match (e.g. A2 / 附件A2 / B1 / 附件B1) over generic keyword fallback so "附件A2_政策依据与产业需求分析" never shadows "附件B1_产业需求..."
  const codeMatch = /\b([ABC][1-3])\b/.exec(pattern.source);
  if (codeMatch) {
    const exactCodeRe = new RegExp(`^(?:附件\\s*)?${codeMatch[1]}[-_\\s]`, 'i');
    for (const [name, content] of entries) {
      if (exactCodeRe.test(name)) return content;
    }
  }
  for (const [name, content] of entries) {
    if (pattern.test(name)) {
      return content;
    }
  }
  return null;
}

function ensureAppendix8CourseRow(sectionMd: string, meta: SurveyReportMeta): string {
  if (/代表性(?:专业)?(?:核心)?课程|专业核心课程对比|主干课程对比|专业核心课/.test(sectionMd)) {
    return sectionMd;
  }
  const zkCourses =
    meta.coreCourseExamples?.zk?.join('、') ||
    `${meta.majorName}基础实务、常规工艺与操作实训、基础软件绘图与生产跟单`;
  const bkCourses =
    meta.coreCourseExamples?.bk?.join('、') ||
    `${meta.majorName}数字化设计、智能建模与参数化技术、数字化工艺优化、智能化生产管理（IE/MES）与真实订单综合实训`;
  const ugCourses =
    meta.coreCourseExamples?.ug?.join('、') ||
    `${meta.majorName}工程基础理论、材料理化性能实验、工程系统建模与学科综合设计`;

  const lines = sectionMd.split('\n');
  let lastTableIdx = -1;
  let colCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (t.startsWith('|') && t.endsWith('|')) {
      lastTableIdx = i;
      colCount = t.split('|').length - 2;
    }
  }
  if (lastTableIdx !== -1 && colCount === 4) {
    const row = `| 8. 代表性核心课程对比 | ${zkCourses} | **${bkCourses}** | ${ugCourses} |`;
    lines.splice(lastTableIdx + 1, 0, row);
    return lines.join('\n');
  }
  if (lastTableIdx !== -1 && colCount === 3) {
    const row = `| 代表性核心课程对比 | ${ugCourses} | **${bkCourses}** |`;
    lines.splice(lastTableIdx + 1, 0, row);
    return lines.join('\n');
  }
  return sectionMd;
}

function buildStandardAppendix9(meta: SurveyReportMeta): string {
  const mLabel = `${meta.majorName}（${meta.majorCode}）`;
  const level = meta.educationLevel || '职业本科';
  const posts =
    meta.postClusters && meta.postClusters.length > 0
      ? meta.postClusters.join(' / ')
      : '产品设计与数字化研发 / 核心技术建模 / 工艺优化与品控 / 智能生产与现场管理';

  return [
    `## 附件 9：行业、企业人才需求调研问卷（标准可印发版）`,
    '',
    `> 致行业、企业各位专家与人力资源负责人：您好！为精准对接产业数智化与绿色化升级对高层次技术技能人才的需求，科学论证${mLabel}${level}专业设置与课程体系，特开展本次专项调研。本问卷数据仅用于专业建设研究，严格保密。衷心感谢您的支持！`,
    '',
    '### 模块一：企业基本情况（第 1–5 题）',
    '1. **企业全称（选填）及所在省市**：企业名称 ________________ ｜ 所在省市 ____________',
    '2. **企业性质与资质类型（可多选）**：□ 规模以上骨干企业  □ 上市公司  □ 国家级/省级制造业单项冠军  □ 产教融合型企业  □ 专精特新“小巨人”/中小企业  □ 其他 ________',
    '3. **企业员工总规模（单选）**：□ 100 人以下  □ 100–499 人  □ 500–1999 人  □ 2000–4999 人  □ 5000 人及以上',
    '4. **企业主营业务与核心产品/服务领域**：________________________________',
    '5. **企业当前数字化、智能化转型所处阶段（单选）**：□ 已建成智能工厂/数字化车间并全链贯通  □ 核心业务环节已数字化改造  □ 正在试点建设中  □ 筹备规划阶段  □ 尚未启动',
    '',
    '### 模块二：高端技术技能人才需求规模与结构（第 6–11 题）',
    `6. **贵企业对${meta.majorName}相关技术岗位当前紧缺程度（单选）**：□ 非常紧缺  □ 较为紧缺  □ 基本平衡  □ 相对饱和`,
    `7. **未来 3 年贵企业年均计划招聘本领域技术技能人才约 ____ 人**；最倾向招聘的学历层次（多选）：□ 高职专科  □ 职业本科（四年制）  □ 应用型普通本科  □ 硕士及以上`,
    `8. **贵企业目前紧缺的核心岗位群（多选，参考范围：${posts}）**：________________________________`,
    '9. **贵企业认为过去录用的高职专科生与普通本科生在生产一线最突出的短板分别是（多选）**：',
    '   - 高职专科生短板：□ 复杂工程问题分析深度不足  □ 数字化/智能化工具应用弱  □ 跨部门协同与技术改进能力不足  □ 其他 ________',
    '   - 普通本科生短板：□ 生产一线实操与工艺脱节、上手慢  □ 基层产线留存意愿偏低  □ 缺乏标准工时/成本/现场管理实战经验  □ 其他 ________',
    `10. **面向${mLabel}${level}毕业生，贵企业给出的初任税前月薪区间（单选）**：□ 5000 元以下  □ 5000–6500 元  □ 6500–8000 元  □ 8000–10000 元  □ 10000 元以上`,
    '11. **入职 3 年成长为骨干工程师后的预期月薪区间（单选）**：□ 6000–8000 元  □ 8000–10000 元  □ 10000–15000 元  □ 15000 元以上',
    '',
    '### 模块三：岗位核心技能、工具栈与评价方式（第 12–17 题）',
    '12. **贵企业一线研发、工艺与生产环节高频使用的核心工业软件、系统或智能装备**：________________________________',
    '13. **贵企业对本专业职业本科毕业生最看重的 5–6 项核心能力（简选或列出）**：________________________________',
    '14. **除专业技能外，贵企业最看重的综合职业素养（多选）**：□ 解决现场突发复杂问题的抗压与分析能力  □ 精益降耗与质量合规意识  □ 持续学习新软件/AI 工具的能力  □ 团队沟通与带教能力  □ 工匠精神与安全生产意识',
    '15. **贵企业招聘或晋升时高度认可的国家职业技能等级证书（OSTA）或行业认证**：________________________________',
    '16. **贵企业是否认可高校以“企业真实工艺改进方案、新产品样机研发、产线优化报告或专利”替代传统学术毕业论文？（单选）**：□ 非常认可  □ 比较认可  □ 一般  □ 仍看重传统论文',
    '17. **未来 3–5 年，贵企业哪些新技术落地将最显著改变一线岗位要求（简答）**：________________________________',
    '',
    '### 模块四：校企合作与课程共建建议（第 18–22 题）',
    '18. **贵企业愿意与职业本科院校开展哪类深度合作（多选）**：□ 参与专业建设与人培论证  □ 联合开设订单班/现场工程师班  □ 派出高工/技能大师担任兼职教师  □ 共编活页式/工作手册式/数字教材  □ 接纳 6 个月岗位实习  □ 提供真实工程难题作为毕业设计课题  □ 共建教学工厂或研发中心',
    '19. **贵企业接纳学生开展 6 个月岗位实习时，最希望学校前置强化哪项准备（多选）**：□ 工业级软件熟练度  □ 真实订单质量与节拍意识  □ 安全生产与职场沟通  □ 工艺文件读图与成本核算基础',
    '20. **贵企业认为高校现有课程中最急需增开或强化的 3 门核心课程**：________________________________',
    '21. **贵企业是否愿意每年提供脱敏后的真实企业项目、工艺单或数据案例用于课程教学？（单选）**：□ 非常愿意  □ 视保密协议而定  □ 暂不方便',
    `22. **对${mLabel}${level}人才培养的其他宝贵意见与建议**：________________________________`
  ].join('\n');
}

function buildStandardAppendix10(meta: SurveyReportMeta): string {
  const mLabel = `${meta.majorName}（${meta.majorCode}）`;
  const level = meta.educationLevel || '职业本科';
  return [
    `## 附件 10：同类院校专业建设调研问卷（含 6 类课程学时填报表）`,
    '',
    `> 致各兄弟院校专业负责人与骨干教师：您好！为全面了解同类院校在${meta.majorName}及相关专业建设中的课程结构、实践学时、实训条件与产教融合经验，特设计本问卷，烦请拨冗填答！`,
    '',
    '### 模块一：院校与专业基本情况（第 1–4 题）',
    '1. **贵校办学类型（单选）**：□ 研究型/综合本科  □ 应用型普通本科  □ 职业技术大学（职业本科）  □ 高职专科院校',
    '2. **贵校开设的相关专业全称、代码、修业年限及授予学位**：____________________________',
    '3. **贵校本专业近 3 年年度招生计划与实际报到率**：2024年 ____ 人（报到率 ____%）；2025年 ____ 人（报到率 ____%）；2026年 ____ 人（报到率 ____%）',
    '4. **您的职务与从教年限**：□ 学院/系负责人  □ 专业带头人  □ 骨干专任教师  □ 实训中心主任 ｜ 从教 ____ 年',
    '',
    '### 模块二：培养目标、课程学时结构与实践教学（第 5–10 题）',
    '5. **贵校本专业现行人才培养方案总学分与总学时**：总学分 ____ 学分；总学时 ____ 学时（每学分折合 ____ 学时）',
    '6. **贵校现行方案 6 类课程理论与实践学时分布填报表**（请按实填写，用于同类院校课程结构对比）：',
    '',
    '表10-1 同类院校现行专业课程类别及学时分配填报表',
    '',
    '| 学时类别 | 公共必修课 | 公共选修课 | 专业基础课 | 专业核心课 | 专业拓展/选修课 | 集中实践环节 |',
    '| :--- | :-: | :-: | :-: | :-: | :-: | :-: |',
    '| 理论学时（节） |  |  |  |  |  |  |',
    '| 实践学时（节） |  |  |  |  |  |  |',
    '',
    '7. **贵校现行实践性教学学时占总学时比例（单选）**：□ >65%  □ 60%–65%  □ 50%–59%  □ 不足 50%',
    '8. **贵校近 3 年新开设或重点升级的数智化专业课程名称**：________________________________',
    '9. **贵校在“课证融通”与学分置换方面对接的国家职业技能等级证书（OSTA）或行业证书**：________________________________',
    '10. **贵校毕业设计/毕业论文改革现状（单选）**：□ 已全面推行工艺改进/新产品样机/工程优化等非论文型毕业设计  □ 论文与工程设计双轨并行  □ 仍以传统学术毕业论文为主',
    '',
    '### 模块三：实训条件与“双师”师资队伍（第 11–14 题）',
    '11. **贵校现有校内核心专业实训室清单及数智化装备情况**：________________________________',
    '12. **您对贵校现有校内实训条件和校外实训基地的总体评价（单选）**：□ 满意，装备先进且支撑科研实践  □ 基本满足常规教学但缺数智升级装备  □ 工位或面积偏紧  □ 设备陈旧不足急需更新',
    '13. **贵校本专业师资队伍结构**：专业生师比约 ____:1；双师型占比约 ____%；博士占比约 ____%；企业兼职教师承担专业课时占比约 ____%',
    '14. **贵校专任教师下企实践与企业兼职导师聘任中遇到的主要难点（多选）**：□ 教学任务重脱产难  □ 兼职课酬与企业高工预期有差距  □ 企业导师教学能力需系统培训  □ 校企科研转化激励不足',
    '',
    '### 模块四：就业出口与职业本科特色建议（第 15–18 题）',
    '15. **贵校本专业近 3 届毕业生毕业去向落实率、专业对口率及升学率**：去向落实率 ____%；专业对口率 ____%；升学/考研占比 ____%',
    '16. **毕业生主要就业区域与核心岗位去向**：________________________________',
    `17. **您认为${mLabel}${level}相对普通本科与高职专科最应打造的 2–3 项不可替代特色（简答）**：________________________________`,
    '18. **对本专业模块化课程重构、教材开发与产教融合建设的其他建议**：________________________________'
  ].join('\n');
}

function buildStandardAppendix11(meta: SurveyReportMeta): string {
  const mLabel = `${meta.majorName}（${meta.majorCode}）`;
  const level = meta.educationLevel || '职业本科';
  return [
    `## 附件 11：毕业生就业与职业发展跟踪调研问卷（含三阶段岗位迁徙追踪）`,
    '',
    `> 亲爱的校友：您好！母校正推进${mLabel}${level}专业建设与课程体系改革，您的真实岗位迁徙轨迹和职场反馈对优化人才培养至关重要。本问卷约需 3 分钟，数据严格匿名，衷心感谢支持！`,
    '',
    '1. **毕业年份与毕业专业**：____ 届 ｜ 专业名称 ________________',
    '2. **当前工作所在省市**：________ 省 ________ 市',
    '3. **当前工作单位性质（单选）**：□ 国有企业  □ 民营龙头/规上制造企业  □ 科技/研发/软件企业  □ 外资/合资企业  □ 自主创业  □ 攻读硕士研究生  □ 其他',
    '4. **初次就业岗位名称、工作年限及主要工作任务**：初任岗位 ________________ ｜ 任职 ____ 年 ｜ 主要任务 ________________',
    '5. **第一次岗位变迁（晋升或转岗）名称、年限及新增能力要求**（未换岗填“无”）：一次变迁岗位 ________________ ｜ 任职 ____ 年 ｜ 新增要求 ________________',
    '6. **第二次岗位变迁（晋升或转岗）名称、年限及新增能力要求**（未换岗填“无”）：二次变迁岗位 ________________ ｜ 任职 ____ 年 ｜ 新增要求 ________________',
    '7. **当前岗位所属工作领域与现职岗位名称**：________________________________',
    '8. **当前工作与所学专业对口度（单选）**：□ 完全对口  □ 比较对口  □ 有一定相关性  □ 基本不对口',
    '9. **当前税前月均薪酬区间（单选）**：□ 4000 元以下  □ 4000–5500 元  □ 5500–7000 元  □ 7000–9000 元  □ 9000–12000 元  □ 12000 元以上',
    '10. **刚入职前 6 个月，您感到在校期间最欠缺的 3 项实战能力（多选，限选 3 项）**：□ 专业数智软件/AI 工具应用  □ 复杂工程问题分析与实战经验  □ 先进装备/自动化工艺实操  □ 成本/工时核算与质量管控  □ 现场生产管理与 MES/IE 系统应用  □ 跨部门沟通与项目管理能力',
    '11. **在校期间所学的专业知识与实践技能能否快速胜任岗位要求（单选）**：□ 完全胜任  □ 基本胜任  □ 有所涉及但需企业二次培训  □ 差距较大',
    '12. **您在校期间考取的哪类职业技能等级证书或行业认证对求职或晋升帮助最大**：________________________________',
    '13. **对母校专业培养 5 个维度的满意度评价（请逐行单选：好 / 较好 / 一般 / 差）**：',
    '    - 实验实训设备与软件先进度：□ 好  □ 较好  □ 一般  □ 差',
    '    - 专业理论课程实用性与前沿性：□ 好  □ 较好  □ 一般  □ 差',
    '    - 校内实践项目与企业真任务贴合度：□ 好  □ 较好  □ 一般  □ 差',
    '    - 岗位实习组织与企业导师指导质量：□ 好  □ 较好  □ 一般  □ 差',
    '    - 专任教师与企业兼职教师授课水平：□ 好  □ 较好  □ 一般  □ 差',
    '14. **您认为专业课程最应该在哪方面改进（多选）**：□ 提升教学内容与数智转型的适用性  □ 增强课程与企业岗位需求的针对性  □ 强化数字化/智能化工程能力培养  □ 增加企业真实项目任务实践环节  □ 加强技术创新与综合分析能力培养',
    '15. **您在当前工作中高频使用的 2–3 款核心专业软件、系统或装备名称**：________________________________',
    '16. **结合职场感受，您认为职业本科毕业生相对高职专科生最需要强化哪些高阶能力**：________________________________',
    '17. **您认为母校课程中最应精简或更新改造的内容**：________________________________',
    '18. **如果重读一次大学，您最希望在校内增加哪类实战项目（单选）**：□ 完整走完企业真实生产订单全流程  □ 参与企业技术改造横向课题  □ 全国职业技能大赛集训  □ 提前进入企业现场工程师班',
    `19. **对母校${mLabel}${level}人才培养的一句核心建议**：________________________________`
  ].join('\n');
}

function buildStandardAppendix12(meta: SurveyReportMeta): string {
  const mLabel = `${meta.majorName}（${meta.majorCode}）`;
  const level = meta.educationLevel || '职业本科';
  return [
    `## 附件 12：同类院校深度访谈大纲`,
    '',
    '### 一、访谈目的与对象分层',
    `- **访谈目的**：深入获取兄弟院校未公开的专业建设经验、课程学时博弈逻辑、实践学时（≥60%）落地路径、双师师资达标策略与毕业设计改革实效。`,
    `- **访谈对象**：分层覆盖全国已开设同类${level}高校、本省普通/应用型本科高校及本省高水平高职专科院校（共 6–9 所）的二级学院院长、专业带头人或实训中心主任。`,
    '',
    '### 二、核心深度访谈提纲（10 题）',
    `1. 贵校${meta.majorName}（或相近专业）设立/升格时的产业论证主线是什么？近 3 年生源结构与招生计划发生了哪些变化？`,
    '2. 在人才培养方案制订中，贵校如何从课程内容与能力评价上真正拉开职业本科与高职专科、普通本科的差距？',
    '3. 面对职业本科实践性教学学时原则上 ≥60% 的刚性要求，贵校如何统筹理实一体课程、校内教学工厂与 6 个月岗位实习的学时配比？',
    '4. 行业前沿数字化工具、人工智能与智能化生产管理分别以何种课程载体融入教学？遇到了哪些师资或软件授权瓶颈？',
    '5. 贵校推行工艺改进、新产品样机或产线优化类非论文型毕业设计时，答辩评分标准与上级抽检合规是如何把关的？',
    '6. 对照教职成厅〔2021〕1号博士占比 ≥15%、双师 ≥50%、兼职承担专业课 ≥20% 等要求，贵校有哪些切实可行的引才与激励机制？',
    '7. 在对接国家职业分类大典与 OSTA 职业技能等级证书方面，贵校如何落地“课证融通”与学分认定？',
    '8. 贵校校内生产性实训基地或教学工厂如何解决设备折旧快、运维成本高与真实订单导入难三大痛点？',
    '9. 贵校近 3 届毕业生在龙头企业的初任岗位、起薪区间、岗位迁徙路径及用人单位核心反馈是什么？',
    `10. 结合教职成〔2026〕1号关键要素改革与能力图谱要求，对推进${mLabel}专业建设最关键的 3 条避坑建议是什么？`,
    '',
    '### 三、实施流程与纪要归档',
    '- 会前 3 个工作日发送提纲并预研受访院校官网公开简介；会中 45–60 分钟半结构化访谈并追问具体制度与量化案例；会后 24 小时形成《院校访谈纪要》经受访者核对归档。'
  ].join('\n');
}

function buildStandardAppendix13(meta: SurveyReportMeta): string {
  const mLabel = `${meta.majorName}（${meta.majorCode}）`;
  const level = meta.educationLevel || '职业本科';
  return [
    `## 附件 13：行业企业深度访谈大纲`,
    '',
    '### 一、访谈目的与受访角色',
    `- **访谈目的**：穿透企业真实研发中心与生产线，核实${mLabel}面向岗位群的最新技术迭代、年度编制缺口、薪资定档及校企协同育人诉求。`,
    '- **建议访谈对象（10–15 家）**：覆盖本市及本省规上龙头、上市、产教融合型与专精特新企业的三类角色——① 研发/技术总监；② 工艺/生产/现场工程主管；③ 人力资源总监。',
    '',
    '### 二、分角色深度访谈提纲（12 题）',
    '**（一）研发与技术总监**',
    '1. 贵企业近 2 年在数字化设计、智能装备与绿色工艺上的最大突破与当前最卡脖子的工程难题是什么？',
    '2. 从产品企划研发到批量投产，哪些环节已全面数字化？哪些环节仍依赖资深技术骨干经验？',
    '3. 面向未来 3–5 年，贵企业对新入职技术工程师的核心工业软件工具链有哪些刚性熟练度要求？',
    '',
    '**（二）工艺与智能制造/现场工程主管**',
    '4. 批量试产与柔性快反切换中最常出现的复杂工艺或质量瓶颈有哪些？需要怎样的工程分析能力？',
    '5. 贵企业数字化车间、自动化专机与 MES/APS 系统的实际覆盖率如何？现场最缺哪类既懂工艺又懂流程优化的工程师？',
    '6. 职业本科高年级学生进厂开展 6 个月岗位实习时，入厂前 30 天最容易暴露哪 3 个实操短板？',
    '7. 贵企业是否愿意开放脱敏后的真实企业工艺规程、标准工时或产线改进案例，联合高校共编项目工单式活页教材？',
    '',
    '**（三）人力资源总监**',
    '8. 未来 3 年贵企业在核心技术岗位群上的年均招聘编制是多少？对高职专科、职业本科、普通本科在定岗、起薪与 3 年晋升上有哪些实质差异？',
    '9. 过去录用的高校毕业生在贵企业 1 年内留存率如何？留不住或上手慢的主要原因是什么？',
    '10. 面试招聘时，贵企业更看重哪些证明材料（真实项目作品集、核心软件实操、OSTA 技能证书、企业实习经历）？',
    `11. 贵企业参与${level}“三组长”专业建设、派高工担任兼职教师（承担 ≥20% 专业课时）及共建现场工程师班的核心合作条件是什么？`,
    '12. 贵企业能否每年提供 5–10 个真实工程改进课题作为职业本科学生的毕业设计真题？',
    '',
    '### 三、企业产线实地观察清单（走访必记 5 项）',
    '1. 研发设计区核心工业软件与数字资产管理运行现状；2. 关键工序智能装备与自动化专机配置；3. 现场工艺标准卡（电子 SOP）与节拍平衡看板；4. MES/APS 生产执行与质量溯源监测界面；5. 绿色节能、环保检测与安全生产合规现场。'
  ].join('\n');
}

function buildStandardAppendix14(meta: SurveyReportMeta): string {
  return [
    `## 附件 14：实地调研与专家论证现场照片归档页`,
    '',
    '### 一、实地调研与专家论证现场照片归档区（待学校实地走访后替换占位框）',
    '',
    `表14-1 ${meta.majorName}专业实地调研与专家论证现场照片归档清单`,
    '',
    '| 照片编号 | 归档类别 | 建议拍摄/归档场景说明 | 拍摄时间与地点 | 照片归档状态 |',
    '| :-: | :--- | :--- | :--- | :--- |',
    '| PHOTO-01 | 龙头企业实地走访 | 赴本市/本省代表性龙头企业智能车间考察与技术座谈现场 | 【待学校补充：走访日期与企业名称】 | 【待学校补充：替换实拍照片】 |',
    '| PHOTO-02 | 企业技术专家访谈 | 与企业研发总监、工艺及现场工程主管深度访谈合影 | 【待学校补充：访谈日期与受访企业】 | 【待学校补充：替换实拍照片】 |',
    '| PHOTO-03 | 同类院校考察交流 | 赴同类职业本科/普通本科/高职院校实训中心考察与课程研讨现场 | 【待学校补充：考察日期与兄弟院校】 | 【待学校补充：替换实拍照片】 |',
    '| PHOTO-04 | 行业协会与专家论证会 | 专业建设指导委员会（“三组长”团队）对本调研报告论证评审现场 | 【待学校补充：论证会日期与会议室】 | 【待学校补充：替换实拍照片】 |',
    '',
    '### 二、校本待补充数据分部门采集台账',
    '',
    '表14-2 校本待补充数据分部门采集责任台账',
    '',
    '| 序号 | 缺口编号 | 涉及章节/附件 | 校内待补数据口径 | 责任部门 | 建议采集路径与交付件 |',
    '| :-: | :-: | :--- | :--- | :--- | :--- |',
    '| 1 | GAP-SCHOOL-01 | 第三部分、附件 3/5/6/7 | 本校自有合作企业台账、年度校招编制数与企业问卷（附件 9）回收统计 | 专业所在院系 + 产教融合处 | 发放附件 9 企业问卷，回收汇总后补充企业实证统计与图表 |',
    '| 2 | GAP-SCHOOL-02 | 第三部分、附件 4/10 | 兄弟院校未公开内部课程学时填报表及近 3 年报到细账 | 招生就业处 + 专业教研室 | 发放附件 10 院校问卷并结合附件 12 访谈纪要回填 |',
    '| 3 | GAP-SCHOOL-03 | 第三部分（三） | 本校现有专业实训室面积、工位数、设备原值与软件并发授权台账 | 资产处 + 实训中心 | 导出固定资产与实训室台账回填实训对标表 |',
    '| 4 | GAP-SCHOOL-04 | 第三部分（四） | 本校专兼职师资花名册（生师比、高职称、博士、双师、兼职课时占比与下企实践） | 人事处 + 教务处 + 院系 | 导出师资结构表对照教职成厅〔2021〕1号逐项核算达标情况 |',
    '| 5 | GAP-SCHOOL-05 | 第三部分（四）、附件 11/14 | 本校近 3 届毕业生跟踪问卷（附件 11）回收统计及实地调研/论证会现场照片（附件 14） | 招生就业处 + 院系 | 回收附件 11 毕业生跟踪问卷并汇总分析，补充附件 14 实地调研现场照片后定稿 |'
  ].join('\n');
}

function buildAppendixPlaceholder(num: number, meta: SurveyReportMeta): string {
  const title = APPENDIX_TITLES[num] || `支撑附件 ${num}`;
  return [
    `## 附件 ${num}：${title}`,
    '',
    `【待补充：请先完成对应分批附件（A1–C2）并在其中落盘「${title}」结构化表格后重新拼装（专业：${meta.majorName} ${meta.majorCode}）】`
  ].join('\n');
}

function resolveAppendixSection(
  num: number,
  attachmentFiles: Record<string, string>,
  meta: SurveyReportMeta,
  appendStandardQuestionnaires: boolean
): { markdown: string; fromTemplate: boolean } {
  // 1. Direct file match (e.g. appendix_01.md or 附件1-xxx.md)
  const padded = String(num).padStart(2, '0');
  const directFile = findBatchFileContent(
    attachmentFiles,
    new RegExp(`^(?:appendix[_-]?0?${num}|附件\\s*0?${num}|附录\\s*0?${num})(?:[^0-9]|\\.|$)`, 'i')
  );
  if (directFile) {
    let md = directFile.trim();
    if (/^#\s+(?:附件|附录)\s*\d+/.test(md)) {
      md = md.replace(/^#\s+/, '## ');
    } else if (!/^##\s*(?:附件|附录)\s*\d+/.test(md)) {
      md = `## 附件 ${num}：${APPENDIX_TITLES[num]}\n\n${md}`;
    }
    if (num === 8) md = ensureAppendix8CourseRow(md, meta);
    return { markdown: md, fromTemplate: false };
  }

  // 2. Explicit "## 附件 N" or "<!-- APPENDIX:N -->" inside any A1-C2 batch file
  // Guard:
  // - For tabular Appendices 1–8, reject empty header-only stubs (0 markdown table rows) so fallback pulls real tables.
  // - For canonical Appendices 9–13 (9=企业问卷, 10=院校问卷, 11=毕业生问卷, 12=院校访谈大纲, 13=企业访谈大纲),
  //   enforce semantic title alignment so a custom C1 heading like "## 附件 9：校本条件对标表" NEVER shifts questionnaires by +1!
  const hasMarkdownTable = (s: string) => /^\|?\s*:?-{1,}:?\s*\|/m.test(s);
  const canonical9to13Matchers: Record<number, { accept: RegExp; reject?: RegExp }> = {
    9: { accept: /(?:行业|企业).*问卷/, reject: /校本条件|办学条件|对标表|院校.*问卷|学校.*问卷|毕业生.*问卷/ },
    10: { accept: /(?:同类)?(?:院校|学校).*问卷/, reject: /企业.*问卷|毕业生.*问卷/ },
    11: { accept: /毕业生.*问卷/, reject: /企业.*问卷|院校.*问卷|学校.*问卷/ },
    12: { accept: /(?:同类)?(?:院校|学校).*访谈/, reject: /^##\s*附件\s*\d+[^\n]*(?:企业|行业)[^\n]*访谈(?!.*(?:院校|学校))/ },
    13: { accept: /(?:行业|企业).*访谈/, reject: /^##\s*附件\s*\d+[^\n]*(?:院校|学校)[^\n]*访谈(?!.*(?:企业|行业))/ }
  };
  const splitCombinedInterviewOutline = (rawSection: string, targetNum: 12 | 13): string | null => {
    const firstLine = rawSection.split('\n')[0] || '';
    const isCombined = /(?:企业|行业)/.test(rawSection) && /(?:院校|学校)/.test(rawSection) && /访谈/.test(firstLine);
    if (!isCombined) return null;
    const subParts = rawSection.split(/(?=^###\s+)/m).slice(1);
    const wantedRe = targetNum === 12 ? /(?:院校|学校).*访谈/ : /(?:企业|行业).*访谈/;
    const matchedSub = subParts.find((p) => wantedRe.test(p.split('\n')[0] || ''));
    if (!matchedSub) return null;
    const bodyWithoutSubHdr = matchedSub.replace(/^###\s+[^\n]*\n?/, '').trim();
    return `## 附件 ${targetNum}：${APPENDIX_TITLES[targetNum]}\n\n${bodyWithoutSubHdr}`;
  };
  const activeAttachmentContents = Object.entries(attachmentFiles)
    .filter(([name, content]) => content && content.trim() && !/_bak_|^_tmp_|^_backup|^tmp_/i.test(name))
    .map(([, content]) => content);
  if (num >= 9 && num <= 13) {
    const rule = canonical9to13Matchers[num]!;
    // First try exact slot match if its heading semantically fits canonical slot num
    for (const content of activeAttachmentContents) {
      const extracted = extractExplicitAppendixSection(content, num);
      if (!extracted) continue;
      const firstLine = extracted.split('\n')[0] || '';
      if (num === 12 || num === 13) {
        const splitOut = splitCombinedInterviewOutline(extracted, num);
        if (splitOut) return { markdown: splitOut, fromTemplate: false };
      }
      if (rule.accept.test(firstLine) && (!rule.reject || !rule.reject.test(firstLine))) {
        return { markdown: extracted, fromTemplate: false };
      }
    }
    // Second try semantic recovery across shifted "## 附件 9..14" sections (e.g. C1 shifted 9→10, 10→11, 11→12, 12/13→13)
    for (const content of activeAttachmentContents) {
      for (let cand = 9; cand <= 14; cand++) {
        if (cand === num) continue;
        const extracted = extractExplicitAppendixSection(content, cand);
        if (!extracted) continue;
        const firstLine = extracted.split('\n')[0] || '';
        if (num === 12 || num === 13) {
          const splitOut = splitCombinedInterviewOutline(extracted, num);
          if (splitOut) return { markdown: splitOut, fromTemplate: false };
        }
        if (rule.accept.test(firstLine) && (!rule.reject || !rule.reject.test(firstLine))) {
          const renumbered = extracted.replace(
            /^##\s*(?:附件|附录)\s*\d+/,
            `## 附件 ${num}`
          );
          return { markdown: renumbered, fromTemplate: false };
        }
      }
    }
  } else {
    for (const content of activeAttachmentContents) {
      const extracted = extractExplicitAppendixSection(content, num);
      if (extracted && (num >= 9 || hasMarkdownTable(extracted))) {
        return {
          markdown: num === 8 ? ensureAppendix8CourseRow(extracted, meta) : extracted,
          fromTemplate: false
        };
      }
    }
  }

  // 3. Smart fallback extraction from standard A1-C2 files for Appendices 1–8
  const excludeGapAndSources = /待补充|待审定|引用来源清单|缺口|责任部门|风险提示/;
  if (num === 1) {
    const a2 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?A2[-_\s]|政策清单|政策依据/i);
    if (a2) {
      const tbl = extractFirstMarkdownTableBlock(a2, /政策文件|文件名称|文号|国家政策/, excludeGapAndSources);
      if (tbl) return { markdown: `## 附件 1：${APPENDIX_TITLES[1]}\n\n${tbl}`, fromTemplate: false };
    }
  } else if (num === 2) {
    const b1 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?B1[-_\s]|产业发展|产业实数|产业需求/i);
    if (b1) {
      const rawTbl = extractFirstMarkdownTableBlock(b1, /行业协会|行业组织|职教集团|产教融合共同体|组织全称|组织明细/, excludeGapAndSources, false);
      if (rawTbl) {
        // Pure organization tables (header explicitly names 组织全称 / 行业组织 / 组织名称) must NEVER have rows stripped
        const hdrLine = rawTbl.split('\n').find((l) => l.trim().startsWith('|')) || '';
        const isPureOrgTable = /组织全称|行业组织名称|组织名称/.test(hdrLine) && !/企业名称|龙头企业/.test(hdrLine);
        if (isPureOrgTable) {
          return { markdown: `## 附件 2：${APPENDIX_TITLES[2]}\n\n${rawTbl}`, fromTemplate: false };
        }
        // If B1 combined industry orgs & enterprises in one table, slice ONLY org/association/bureau rows for Appendix 2
        const orgOnly = filterMarkdownTableRows(rawTbl, (r) => /行业组织|产业组织|协会|联合会|联盟|学会|研究会|标准化技术委员会|标委会|职教集团|产教联合体|工信局|实训平台|创新中心/.test(r));
        const hasEnterpriseRows = /龙头|集团|股份|有限公司|工厂|科技/.test(rawTbl);
        const chosen = orgOnly && hasEnterpriseRows ? orgOnly : rawTbl;
        return { markdown: `## 附件 2：${APPENDIX_TITLES[2]}\n\n${chosen}`, fromTemplate: false };
      }
    }
    return {
      markdown: [
        `## 附件 2：${APPENDIX_TITLES[2]}`,
        '',
        '| 序号 | 行业组织名称 | 行业组织类型 | 行业组织所属范围 |',
        '| :---: | :--- | :--- | :--- |',
        `| 1 | 【待学校补充：请补录对接的全国/省/市级${meta.majorName}相关行业协会、产教融合共同体或职教集团名录】 | 行业协会 / 产教联合体 | 全国 / ${meta.serviceProvince || '本省'} / ${meta.serviceCity || '本市'} |`
      ].join('\n'),
      fromTemplate: true
    };
  } else if (num === 3) {
    const b1 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?B1[-_\s]|产业发展|产业实数|产业需求/i);
    if (b1) {
      const rawTbl = extractFirstMarkdownTableBlock(
        b1,
        /龙头.*企业|代表性.*企业|重点企业|企业名录|企业名称|行业协会.*龙头企业/,
        excludeGapAndSources,
        false
      );
      if (rawTbl) {
        // Only strip org rows when B1 actually mixed industry organizations into the same table; never drop pure enterprise rows!
        const hasMixedOrgRows = /行业组织|产业组织|行业协会|联合会|职教集团|产教联合体|工信局/.test(rawTbl);
        const entOnly = hasMixedOrgRows
          ? filterMarkdownTableRows(rawTbl, (r) => !/行业组织|产业组织|行业协会|联合会|职教集团|产教联合体|工信局/.test(r))
          : null;
        const chosen = entOnly || rawTbl;
        return { markdown: `## 附件 3：${APPENDIX_TITLES[3]}\n\n${chosen}`, fromTemplate: false };
      }
    }
  } else if (num === 4) {
    const a3 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?A3[-_\s]|院校/i);
    if (a3) {
      const tbl = extractFirstMarkdownTableBlock(a3, /同类调研院校明细|院校名称|学校名称/, excludeGapAndSources);
      if (tbl) return { markdown: `## 附件 4：${APPENDIX_TITLES[4]}\n\n${tbl}`, fromTemplate: false };
    }
  } else if (num === 5 || num === 6 || num === 7) {
    const b1 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?B1[-_\s]|产业发展|产业实数|产业需求/i);
    if (b1) {
      // Exclude cross-tier comparison tables whose header contains 全国 + 省 + 市 together, and gap/source tables
      const tierExcl = /待补充|待审定|引用来源清单|缺口|责任部门|关键结构指标对比/;
      const blocks = parseAllMarkdownTableBlocks(b1).filter(
        (b) => !tierExcl.test(`${b.sectionHeading}\n${b.heading}\n${b.caption}\n${b.headerRow}`)
      );
      const provBase = (meta.serviceProvince || '山东').replace(/(?:省|市|自治区)$/, '');
      const cityBase = (meta.serviceCity || '潍坊').replace(/市$/, '');
      const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const dedicatedKw =
        num === 5
          ? /全国各地|全国龙头|国家级.*集群|全国层面|全国.*企业/
          : num === 6
            ? new RegExp(`省级口径|本省重点|${escRe(provBase)}省?（省级|${escRe(provBase)}省?层面|全省龙头|省内.*企业`)
            : new RegExp(`地市级|县市区|本市特色|${escRe(cityBase)}市?（地市|${escRe(cityBase)}市?层面|本市.*企业`);
      const dedicated = blocks.find(
        (b) =>
          dedicatedKw.test(`${b.sectionHeading}\n${b.heading}\n${b.caption}`) &&
          !(b.headerRow.includes('全国') && b.headerRow.includes('省') && b.headerRow.includes('市'))
      );
      if (dedicated) {
        const txt = dedicated.caption ? `${dedicated.caption}\n\n${dedicated.table}` : dedicated.table;
        return { markdown: `## 附件 ${num}：${APPENDIX_TITLES[num]}\n\n${txt}`, fromTemplate: false };
      }
      // Otherwise slice distinct tier rows from combined B1 enterprise/cluster/industry tables so 5/6/7 NEVER duplicate
      const provRowRe = new RegExp(`^\\|\\s*(?:\\*\\*)?(?:全省龙头|本省龙头|${escRe(provBase)}省?|全省|本省|省级)`);
      const cityRowRe = new RegExp(`^\\|\\s*(?:\\*\\*)?(?:${escRe(cityBase)}龙头|${escRe(cityBase)}市?|本市|地市|诸城|高密|昌邑|寒亭|青州)`);
      const rowPred =
        num === 5
          ? (r: string) => /^\|\s*(?:\*\*)?全国(?:\*\*|\s*\|)/.test(r.trim())
          : num === 6
            ? (r: string) => provRowRe.test(r.trim())
            : (r: string) => cityRowRe.test(r.trim());
      // Prefer enterprise tables for 6/7 and national industry base table for 5 (avoiding repeating Appendix 2 org rows)
      const ranked = [...blocks].sort((a, b) => {
        const score = (x: typeof a) =>
          num === 5
            ? (/底座|产业实数|规模/.test(`${x.sectionHeading} ${x.heading}`) ? 25 : 0) +
              (/龙头|企业|集群/.test(`${x.sectionHeading} ${x.heading}`) ? 10 : 0)
            : (/龙头企业|企业名录/.test(`${x.sectionHeading} ${x.heading}`) ? 25 : 0) +
              (/集群|园区/.test(`${x.sectionHeading} ${x.heading}`) ? 15 : 0) +
              (/底座|产业实数|规模/.test(`${x.sectionHeading} ${x.heading}`) ? 10 : 0);
        return score(b) - score(a);
      });
      for (const blk of ranked) {
        const sliced = filterMarkdownTableRows(blk.table, rowPred, 1);
        if (sliced) {
          return { markdown: `## 附件 ${num}：${APPENDIX_TITLES[num]}\n\n${sliced}`, fromTemplate: false };
        }
      }
    }
  } else if (num === 8) {
    const c2 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?C2[-_\s]|能力项|课程建议|五维转化|三维层次/i);
    if (c2) {
      const tbl =
        extractAppendix8ThreeTierTable(c2) ||
        extractFirstMarkdownTableBlock(c2, /三维对比|高职专科.*应用型本科|三类层次/);
      if (tbl) {
        const md = ensureAppendix8CourseRow(`## 附件 8：${APPENDIX_TITLES[8]}\n\n${tbl}`, meta);
        return { markdown: md, fromTemplate: false };
      }
    }
  }

  // 4. Standardized V7 questionnaires & archival templates for Appendices 9–14
  if (appendStandardQuestionnaires) {
    if (num === 9) return { markdown: buildStandardAppendix9(meta), fromTemplate: true };
    if (num === 10) return { markdown: buildStandardAppendix10(meta), fromTemplate: true };
    if (num === 11) return { markdown: buildStandardAppendix11(meta), fromTemplate: true };
    if (num === 12) return { markdown: buildStandardAppendix12(meta), fromTemplate: true };
    if (num === 13) return { markdown: buildStandardAppendix13(meta), fromTemplate: true };
    if (num === 14) return { markdown: buildStandardAppendix14(meta), fromTemplate: true };
  }

  return { markdown: buildAppendixPlaceholder(num, meta), fromTemplate: true };
}

function countMarkdownTableDataRows(tableMd: string): number {
  const lines = tableMd
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|'));
  return Math.max(0, lines.length - 2);
}

function projectCollegeDirectoryTableTo4Cols(tableMd: string): string {
  const lines = tableMd
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|'));
  if (lines.length < 3) return tableMd;
  const split = (l: string) =>
    l
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
  const hdr = split(lines[0]!);
  const nameIdx = hdr.findIndex((h) => /院校全称|院校名称|学校名称|高校名称/.test(h));
  const typeIdx = hdr.findIndex((h) => /学校类型|办学类型|院校层次|办学层次|层次.*性质|层次类别|类别/.test(h));
  const locIdx = hdr.findIndex((h) => /所在地|地区|省市|城市/.test(h));
  if (nameIdx < 0 || typeIdx < 0 || locIdx < 0) return tableMd;

  const rows: string[] = [
    '| 序号 | 学校名称 | 学校类型 | 学校所在地 |',
    '| :---: | :--- | :--- | :--- |'
  ];
  const seenNames = new Set<string>();
  let seq = 0;
  for (let i = 2; i < lines.length; i++) {
    const cells = split(lines[i]!);
    const name = (cells[nameIdx] || '').replace(/\*\*/g, '').trim();
    if (!name || /^(?:合计|总计|—|-)$/.test(name)) continue;
    // Avoid listing the same university twice (e.g. upgraded vocational university appearing under both 职业本科 & 高职专科)
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    seq += 1;
    const type = (cells[typeIdx] || '').replace(/\*\*/g, '').trim() || '同类院校';
    const loc = (cells[locIdx] || '').replace(/\*\*/g, '').trim() || '—';
    rows.push(`| ${seq} | ${name} | ${type} | ${loc} |`);
  }
  return seq >= 6 ? rows.join('\n') : tableMd;
}

function pivotLongEnrollmentTableToWide(tableMd: string): string | null {
  const lines = tableMd
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|'));
  if (lines.length < 5) return null;
  const split = (l: string) =>
    l
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
  const hdr = split(lines[0]!);
  const schIdx = hdr.findIndex((h) => /学校|院校/.test(h));
  const majIdx = hdr.findIndex((h) => /专业/.test(h));
  const yrIdx = hdr.findIndex((h) => /年度|年份/.test(h));
  const planIdx = hdr.findIndex((h) => /招生计划|计划数|人数/.test(h));
  if (schIdx < 0 || yrIdx < 0 || planIdx < 0) return null;

  const yearsSet = new Set<string>();
  const rowOrder: string[] = [];
  const bySchool = new Map<string, { major: string; byYear: Record<string, string> }>();
  const totalsByYear: Record<string, string> = {};

  for (let i = 2; i < lines.length; i++) {
    const cells = split(lines[i]!);
    const sch = (cells[schIdx] || '').replace(/\*\*/g, '').trim();
    const yrM = /(202[1-6])/.exec(cells[yrIdx] || '');
    if (!sch || !yrM) continue;
    const yr = yrM[1]!;
    if (Number(yr) < 2022) continue; // Keep standard 2022–2026 5-year window
    yearsSet.add(yr);
    const val = (cells[planIdx] || '').trim() || '未公开';
    if (/^合计/.test(sch)) {
      totalsByYear[yr] = val.replace(/（已公开分项合计[^）]*）/g, '').trim();
      continue;
    }
    const maj = majIdx >= 0 ? (cells[majIdx] || '').trim() : '相关本科专业';
    if (!bySchool.has(sch)) {
      rowOrder.push(sch);
      bySchool.set(sch, { major: maj, byYear: {} });
    }
    bySchool.get(sch)!.byYear[yr] = val;
  }

  const years = Array.from(yearsSet).sort();
  if (years.length < 3 || rowOrder.length < 2) return null;
  const out: string[] = [
    `| 序号 | 学校名称 | 专业名称 | ${years.map((y) => `${y}年招生计划`).join(' | ')} |`,
    `| :---: | :--- | :--- | ${years.map(() => ':---:').join(' | ')} |`
  ];
  rowOrder.forEach((sch, idx) => {
    const rec = bySchool.get(sch)!;
    out.push(`| ${idx + 1} | ${sch} | ${rec.major} | ${years.map((y) => rec.byYear[y] || '未公开').join(' | ')} |`);
  });
  if (Object.keys(totalsByYear).length > 0) {
    out.push(`| 合计 | 已公开分项合计 | — | ${years.map((y) => totalsByYear[y] || '未公开').join(' | ')} |`);
  }
  return out.join('\n');
}

function simplifyEnrollmentCellToTotal(raw: string): string {
  const s = String(raw || '').trim();
  if (!s || /^[-—/]+$/.test(s)) return '-';
  if (/未投档/.test(s)) return '-';
  if (/未公开|未单列计划数|未列计划数/.test(s)) return '未公开';
  // Collapse split expressions like "53＋地方专项5", "20 + 校企合作23", "60＋春季高考25", "地方专项20" into a single crisp integer
  if (/^\d+$/.test(s)) return s;
  if (/(?:地方专项|校企合作|春季高考|春考|中外合作|普通类|\+|＋)/.test(s)) {
    const nums = s.match(/\d+/g);
    if (nums && nums.length > 0) {
      const total = nums.reduce((acc, n) => acc + Number(n), 0);
      if (Number.isFinite(total) && total > 0) return String(total);
    }
  }
  return s;
}

function normalizeProvincialEnrollmentTable(tableMd: string, serviceProvince?: string): string {
  const lines = tableMd
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|'));
  if (lines.length < 3) return tableMd;
  const split = (l: string) =>
    l
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
  const hdr = split(lines[0]!);
  const keepCols = hdr
    .map((h, idx) => ({ h, idx }))
    .filter(({ h }) => !/^(?:数值状态|数据状态|状态|来源|信源|核验状态)$/.test(h.replace(/\*\*/g, '').trim()))
    .map(({ idx }) => idx);
  const cleanHdr = keepCols.map((i) => hdr[i] || '');
  const schCol = cleanHdr.findIndex((h) => /学校|院校/.test(h));
  const yearColIdxs = cleanHdr
    .map((h, idx) => ({ h, idx }))
    .filter(({ h }) => /202[1-6]/.test(h))
    .map(({ idx }) => idx);
  if (schCol < 0 || yearColIdxs.length < 3) return tableMd;

  const dataRows: string[][] = [];
  for (let i = 2; i < lines.length; i++) {
    const rawCells = split(lines[i]!);
    const cells = keepCols.map((idx) => rawCells[idx] ?? '');
    const sch = (cells[schCol] || '').replace(/\*\*/g, '').trim();
    const first = (cells[0] || '').replace(/\*\*/g, '').trim();
    if (!sch && !first) continue;
    if (/(?:合计|总计|小计)/.test(first) || /(?:合计|总计|小计)/.test(sch)) continue;
    // Drop out-of-province schools when serviceProvince is known (表3-3-2 only covers provincial schools)
    if (serviceProvince && sch && !isSchoolInProvince(sch, serviceProvince)) {
      // Only filter if at least 2 other provincial rows exist (checked after loop)
      continue;
    }
    for (const yi of yearColIdxs) {
      cells[yi] = simplifyEnrollmentCellToTotal(cells[yi] || '');
    }
    dataRows.push(cells);
  }

  // Fallback: if filtering dropped everything (e.g. synthetic test names like 示例高校), keep original rows with simplified cells
  if (dataRows.length === 0) {
    for (let i = 2; i < lines.length; i++) {
      const rawCells = split(lines[i]!);
      const cells = keepCols.map((idx) => rawCells[idx] ?? '');
      const first = (cells[0] || '').replace(/\*\*/g, '').trim();
      const sch = (cells[schCol] || '').replace(/\*\*/g, '').trim();
      if (/(?:合计|总计|小计)/.test(first) || /(?:合计|总计|小计)/.test(sch)) continue;
      for (const yi of yearColIdxs) {
        cells[yi] = simplifyEnrollmentCellToTotal(cells[yi] || '');
      }
      dataRows.push(cells);
    }
  }

  const sep = cleanHdr.map((_, idx) => (idx === 0 || yearColIdxs.includes(idx) ? ':---:' : ':---'));
  const outLines: string[] = [`| ${cleanHdr.join(' | ')} |`, `| ${sep.join(' | ')} |`];
  const colSums = new Map<number, number>();
  const colHasNum = new Map<number, boolean>();
  for (const yi of yearColIdxs) {
    colSums.set(yi, 0);
    colHasNum.set(yi, false);
  }
  dataRows.forEach((cells, idx) => {
    if (cleanHdr[0] && /序号/.test(cleanHdr[0])) cells[0] = String(idx + 1);
    for (const yi of yearColIdxs) {
      const v = cells[yi] || '';
      if (/^\d+$/.test(v)) {
        colSums.set(yi, (colSums.get(yi) || 0) + Number(v));
        colHasNum.set(yi, true);
      }
    }
    outLines.push(`| ${cells.join(' | ')} |`);
  });
  const totalCells = cleanHdr.map((_, idx) => {
    if (idx === 0) return '合计';
    if (yearColIdxs.includes(idx)) return colHasNum.get(idx) ? String(colSums.get(idx) || 0) : '未公开';
    return '—';
  });
  outLines.push(`| ${totalCells.join(' | ')} |`);
  return outLines.join('\n');
}

function extractCorePart3TablesFromAttachments(
  attachmentFiles: Record<string, string>,
  meta: SurveyReportMeta,
  sanitizeForPublication: boolean
): { table321: string | null; table331: string | null; table332: string | null } {
  const cleanTbl = (raw: string): string => {
    const { body } = stripExistingFootnoteDefs(raw);
    return sanitizeForPublication ? sanitizeOfficialProse(body, meta).trim() : body.trim();
  };

  // 1) 表3-2-1: Full 3-tier job-task-competency matrix from B2 (序号 | 岗位类型 | 岗位名称 | 典型工作任务 | 职业岗位能力)
  let table321: string | null = null;
  const b2 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?B2[-_\s]|岗位.*任务|岗位能力/i);
  if (b2) {
    const blocks = parseAllMarkdownTableBlocks(b2).filter(
      (b) =>
        !/待补充|待审定|引用来源|缺口/.test(`${b.sectionHeading}\n${b.heading}\n${b.caption}`) &&
        /典型工作任务/.test(b.headerRow) &&
        /职业岗位能力|岗位能力|核心能力/.test(b.headerRow)
    );
    blocks.sort((a, b) => {
      const score = (x: typeof a) =>
        countMarkdownTableDataRows(x.table) * 10 +
        (/3-2-1|就业岗位典型工作任务|三层|总表|对比表/.test(`${x.sectionHeading} ${x.heading} ${x.caption}`) ? 35 : 0) +
        (/岗位名称/.test(x.headerRow) ? 20 : 0);
      return score(b) - score(a);
    });
    const best = blocks[0];
    if (best && countMarkdownTableDataRows(best.table) >= 6) {
      const tbl = cleanTbl(best.table);
      const cap = `表3-2-1 ${meta.majorName}相关企业就业岗位典型工作任务分析对比表`;
      table321 = `${cap}\n\n${tbl}`;
    }
  }

  // 2) 表3-3-1 (individual college list) & 表3-3-2 (5-year provincial enrollment table) from A3
  let table331: string | null = null;
  let table332: string | null = null;
  const a3 = findBatchFileContent(attachmentFiles, /^(?:附件\s*)?A3[-_\s]|院校/i);
  if (a3) {
    const blocks = parseAllMarkdownTableBlocks(a3).filter(
      (b) => !/待补充|待审定|引用来源|缺口|线索对账/.test(`${b.sectionHeading}\n${b.heading}\n${b.caption}`)
    );
    // 表3-3-1: individual colleges table (NOT multi-year enrollment with >=3 separate year columns, NOT 3-tier summary)
    const countSeparateYearCols = (hdrRow: string) =>
      hdrRow
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .filter((c) => /^\s*202[1-6](?:\s*年|\s*招生|\s*$)/.test(c.trim())).length;
    const dirCandidates = blocks
      .filter(
        (b) =>
          /院校名称|学校名称/.test(b.headerRow) &&
          countSeparateYearCols(b.headerRow) < 3 &&
          countMarkdownTableDataRows(b.table) >= 8
      )
      .sort((a, b) => {
        const score = (x: typeof a) =>
          (/3-3-1|调研院校名单/.test(`${x.heading} ${x.caption}`) ? 500 : 0) + countMarkdownTableDataRows(x.table);
        return score(b) - score(a);
      });
    if (dirCandidates[0]) {
      const projected = projectCollegeDirectoryTableTo4Cols(cleanTbl(dirCandidates[0].table));
      table331 = `表3-3-1 调研院校名单\n\n${projected}`;
    }

    // 表3-3-2: multi-year provincial undergraduate enrollment plan table (supports both wide 5-yr table AND vertical long table auto-pivot!)
    const enrollCandidates = blocks
      .filter((b) => {
        const yrMatches = b.headerRow.match(/202[1-6]/g) || [];
        return yrMatches.length >= 3 && /学校|院校/.test(b.headerRow);
      })
      .sort((a, b) => countMarkdownTableDataRows(b.table) - countMarkdownTableDataRows(a.table));
    const longEnrollCandidate =
      !enrollCandidates[0]
        ? blocks.find(
            (b) =>
              /学校|院校/.test(b.headerRow) &&
              /年度|年份/.test(b.headerRow) &&
              /招生计划|计划数/.test(b.headerRow)
          )
        : null;
    if (enrollCandidates[0] || longEnrollCandidate) {
      const rawEnroll = enrollCandidates[0]
        ? cleanTbl(enrollCandidates[0].table)
        : pivotLongEnrollmentTableToWide(cleanTbl(longEnrollCandidate!.table)) || '';
      if (rawEnroll) {
        const compactEnroll = normalizeProvincialEnrollmentTable(rawEnroll, meta.serviceProvince);
        const provShort = (meta.serviceProvince || '本省').replace(/省$/, '');
        table332 = `表3-3-2 ${provShort}${meta.majorName}相关专业本科院校及专业、人数一览表\n\n${compactEnroll}`;
      }
    }
  }

  return { table321, table331, table332 };
}

function spliceCoreTableIntoMainBody(
  mainMd: string,
  opts: {
    markerRe: RegExp;
    captionRe: RegExp;
    replacementBlock: string;
    shouldUpgradeExisting: (existingTableText: string) => boolean;
    fallbackInsertBeforeRe: RegExp;
  }
): string {
  // 1) Explicit placeholder marker <!-- TABLE:3-2-1 -->
  if (opts.markerRe.test(mainMd)) {
    return mainMd.replace(opts.markerRe, `\n\n${opts.replacementBlock}\n\n`).replace(/\n{3,}/g, '\n\n');
  }

  // 2) Existing caption + markdown table block (auto-upgrade if shrunken/lazy)
  const lines = mainMd.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!opts.captionRe.test(trimmed)) continue;
    let tblStart = i + 1;
    while (tblStart < lines.length && !lines[tblStart]!.trim()) tblStart++;
    if (
      tblStart + 1 < lines.length &&
      lines[tblStart]!.trim().startsWith('|') &&
      /^\|?\s*:?-{1,}:?\s*\|/.test(lines[tblStart + 1]!.trim())
    ) {
      let tblEnd = tblStart + 2;
      while (tblEnd < lines.length && lines[tblEnd]!.trim().startsWith('|')) tblEnd++;
      const existingText = lines.slice(i, tblEnd).join('\n');
      if (opts.shouldUpgradeExisting(existingText)) {
        const before = lines.slice(0, i).join('\n').trimEnd();
        const after = lines.slice(tblEnd).join('\n').trimStart();
        return `${before}\n\n${opts.replacementBlock}\n\n${after}`.replace(/\n{3,}/g, '\n\n');
      }
      return mainMd;
    }
  }

  // 3) Completely missing from Part 3 -> insert cleanly before anchor heading
  const m = opts.fallbackInsertBeforeRe.exec(mainMd);
  if (m) {
    const idx = m.index;
    return `${mainMd.slice(0, idx).trimEnd()}\n\n${opts.replacementBlock}\n\n${mainMd.slice(idx).trimStart()}`;
  }
  return mainMd;
}

function normalizeAppendixTableNumbers(sectionMd: string, appendixNum: number): string {
  const lines = sectionMd.replace(/\r\n/g, '\n').split('\n');
  let seq = 0;
  const codeMap = new Map<string, string>();
  const captionRe = /^(\s*(?:#{2,4}\s+)?(?:\*\*)?(?:(?:[一二三四五六七八九十]+|\d+(?:\.\d+)?)[、.．\s]\s*)?)(表\s*([ABC]\d+|A\d+|\d+)\s*[-—–]\s*(\d+|x|X))(?=\s|　|[：:]|$|\*\*)/;

  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('|')) return line;
    const m = captionRe.exec(line);
    if (!m) return line;
    const afterMatch = line.slice(m.index + m[0].length).trim();
    // Skip table notes like "表 B1-1 注：..." so they don't advance seq; they'll be remapped in pass 2
    if (/^(?:表?注|说明)\s*[：:①1]/.test(afterMatch)) return line;
    seq += 1;
    const newLabel = `表${appendixNum}-${seq}`;
    const rawKey = `${m[3]!.toUpperCase()}-${m[4]!.toUpperCase()}`;
    if (!codeMap.has(rawKey)) codeMap.set(rawKey, newLabel);
    return `${m[1]}${newLabel}${line.slice(m.index + m[0].length)}`;
  });

  let out = rewritten.join('\n');
  // Pass 2: rewrite inline back-references inside the same appendix (e.g., "表 B1-1 注：" -> "表2-1 注：")
  for (const [rawKey, newLabel] of codeMap.entries()) {
    const [prefix, idxPart] = rawKey.split('-');
    const escPrefix = prefix!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escIdx = idxPart!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`表\\s*${escPrefix}\\s*[-—–]\\s*${escIdx}(?![\\d-])`, 'gi'), newLabel);
  }
  // Pass 3: catch any remaining unmapped batch-code table references inside this appendix
  out = out.replace(/表\s*(?:[ABC][1-3]|A(?:[1-9]|1[0-4]))\s*[-—–]\s*(?:\d+|x|X)(?![\d-])/gi, `表${appendixNum}-1`);
  return out;
}

export function assembleSurveyReport(input: AssembleSurveyReportInput): AssembleSurveyReportResult {
  const stripBackticks = input.options?.stripBackticks !== false;
  const appendStandardQuestionnaires = input.options?.appendStandardQuestionnaires !== false;
  const sanitizeForPublication = input.options?.sanitizeForPublication !== false;
  const sources = parseEvidenceSourcesInput(input.evidenceSources);
  const sourceMap = new Map<string, EvidenceSourceItem>();
  for (const s of sources) {
    sourceMap.set(String(s.id).trim(), s);
    for (const aliasKey of collectSourceAliasKeys(s)) {
      if (!sourceMap.has(aliasKey)) sourceMap.set(aliasKey, s);
    }
  }

  // Keep ONLY Parts 1-4 from strong-model mainBodyMd (strip any accidentally appended # 附件 tail)
  const rawMain = (input.mainBodyMd || '').replace(/\r\n/g, '\n');
  const strippedTail = rawMain.split(/^\s*#\s+附\s*[录件]/m)[0] || rawMain;
  const { body: bodyWithoutDefs, inlineDefs } = stripExistingFootnoteDefs(strippedTail);
  let cleanMainBody = stripBackticks ? stripInlineBackticksOutsideCodeFences(bodyWithoutDefs) : bodyWithoutDefs;
  if (sanitizeForPublication) {
    cleanMainBody = sanitizeOfficialProse(cleanMainBody, input.meta);
  }

  // Deterministically splice/upgrade the 3 core Part-3 benchmark tables from approved B2 & A3
  // so doc-writer can NEVER shrink 12-row task matrices or 14-school lists into lazy 3-row stubs.
  const attachmentFiles = input.attachmentFiles || {};
  const coreTables = extractCorePart3TablesFromAttachments(attachmentFiles, input.meta, sanitizeForPublication);
  if (coreTables.table321) {
    cleanMainBody = spliceCoreTableIntoMainBody(cleanMainBody, {
      markerRe: /<!--\s*TABLE:3-2-1\s*-->/i,
      captionRe: /^(?:\*\*)?表\s*3-2-1\b/,
      replacementBlock: coreTables.table321,
      shouldUpgradeExisting: (existing) =>
        countMarkdownTableDataRows(existing) < 8 || !/典型工作任务/.test(existing) || !/职业岗位能力|岗位能力/.test(existing),
      fallbackInsertBeforeRe: /^##\s+三、院校调研分析/m
    });
  }
  if (coreTables.table331) {
    cleanMainBody = spliceCoreTableIntoMainBody(cleanMainBody, {
      markerRe: /<!--\s*TABLE:3-3-1\s*-->/i,
      captionRe: /^(?:\*\*)?表\s*3-3-1\b/,
      replacementBlock: coreTables.table331,
      shouldUpgradeExisting: (existing) =>
        countMarkdownTableDataRows(existing) < 8 || /逐校名单见附件|见附件\s*4/.test(existing),
      fallbackInsertBeforeRe: /^###\s+（一）.*供给情况/m
    });
  }
  if (coreTables.table332) {
    cleanMainBody = spliceCoreTableIntoMainBody(cleanMainBody, {
      markerRe: /<!--\s*TABLE:3-3-2\s*-->/i,
      captionRe: /^(?:\*\*)?表\s*3-3-2\b/,
      replacementBlock: coreTables.table332,
      shouldUpgradeExisting: (existing) => {
        const yrs = existing.match(/202[1-6]/g) || [];
        return yrs.length < 3 || /【待学校补充[:：]\s*招生就业处】/.test(existing);
      },
      fallbackInsertBeforeRe: /^###\s+（二）.*人才培养目标定位分析/m
    });
  }

  // Assemble Appendices 1-14 deterministically from approved batch files + V7 templates
  const appendixSections: string[] = [];
  const appendicesResolved: number[] = [];
  const appendicesFromTemplates: number[] = [];

  for (let num = 1; num <= 14; num++) {
    const resolved = resolveAppendixSection(num, attachmentFiles, input.meta, appendStandardQuestionnaires);
    const { body: appBodyNoDefs, inlineDefs: appInlineDefs } = stripExistingFootnoteDefs(resolved.markdown);
    for (const [k, v] of appInlineDefs.entries()) {
      if (!inlineDefs.has(k)) inlineDefs.set(k, v);
    }
    let cleanedSection = stripBackticks
      ? stripInlineBackticksOutsideCodeFences(appBodyNoDefs)
      : appBodyNoDefs;
    if (sanitizeForPublication) {
      cleanedSection = stripInternalDraftSubsections(cleanedSection);
      cleanedSection = normalizeAppendixTableNumbers(cleanedSection, num);
      if (num === 8) {
        if (!/表\s*8-2/.test(cleanedSection.replace(/（详表见表\s*8-2）/g, ''))) {
          cleanedSection = cleanedSection.replace(/（详表见表\s*8-2）/g, '');
        }
        if (!/表\s*8-3/.test(cleanedSection.replace(/（详表见表\s*8-3）/g, ''))) {
          cleanedSection = cleanedSection.replace(/（详表见表\s*8-3）/g, '');
        }
      }
      cleanedSection = sanitizeOfficialProse(cleanedSection, input.meta);
      // Normalize top appendix heading: remove internal batch codes like "· B1" and collapse duplicate "## 附件 N" wrappers
      const lines = cleanedSection.split('\n');
      const appHeadingRe = new RegExp(`^#{1,3}\\s*(?:附件|附录)\\s*${num}(?:\\s*[·・:：].*)?$`);
      const firstIdx = lines.findIndex((l) => appHeadingRe.test(l.trim()));
      if (firstIdx >= 0) {
        const secondIdx = lines.findIndex((l, i) => i > firstIdx && appHeadingRe.test(l.trim()));
        if (secondIdx > firstIdx) {
          // Drop the redundant outer wrapper heading (e.g. "## 附件 1 · 国家与区域产教政策清单") and keep the canonical inner heading
          lines.splice(firstIdx, 1);
        }
        const activeIdx = lines.findIndex((l) => appHeadingRe.test(l.trim()));
        if (activeIdx >= 0) {
          lines[activeIdx] = lines[activeIdx]!
            .replace(/^#{1,3}\s*/, '## ')
            .replace(/\s*[·・]\s*[ABC][1-3]\s+/g, '：')
            .replace(/\s*[·・]\s*/g, '：');
          // Demote any inner H2 headings inside the appendix body to H3 (and H3 to H4) so they don't pollute top-level TOC
          const hasInnerH2 = lines.some((l, i) => i > activeIdx && /^##\s+/.test(l.trim()));
          if (hasInnerH2) {
            for (let li = activeIdx + 1; li < lines.length; li++) {
              const t = lines[li]!.trim();
              if (/^###\s+/.test(t)) {
                lines[li] = lines[li]!.replace(/^(\s*)###\s+/, '$1#### ');
              } else if (/^##\s+/.test(t)) {
                lines[li] = lines[li]!.replace(/^(\s*)##\s+/, '$1### ');
              }
            }
          }
          // For Appendix 5 extracted from a full multi-section B1 file, strip subsections already placed in Appendices 2/3/6/7
          if (num === 5 && hasInnerH2) {
            const deduped: string[] = [];
            let skipLvl = 0;
            for (let li = 0; li < lines.length; li++) {
              const l = lines[li]!;
              const hm = li > activeIdx ? /^(#{3,4})\s+(.+)$/.exec(l.trim()) : null;
              if (hm) {
                const lvl = hm[1]!.length;
                const hTitle = hm[2]!.trim();
                if (skipLvl > 0 && lvl <= skipLvl) skipLvl = 0;
                if (
                  /^(?:\d+(?:\.\d+)?\.?\s*)?(?:.*龙头\/链主企业名录|.*行业协会.*名录|山东省（省级口径）|潍坊市（地市级口径）)/.test(
                    hTitle
                  )
                ) {
                  skipLvl = lvl;
                  continue;
                }
              }
              if (skipLvl > 0) continue;
              deduped.push(l);
            }
            lines.length = 0;
            lines.push(...deduped);
          }
        }
        cleanedSection = lines.join('\n').trim();
      }
    }
    appendixSections.push(cleanedSection.trim());
    appendicesResolved.push(num);
    if (resolved.fromTemplate) appendicesFromTemplates.push(num);
  }

  const appendicesBlockRaw = [
    '# 附件 全套支撑文件、名录、标准化调研工具与归档页（附件 1–14）',
    '',
    ...appendixSections.flatMap((sec) => [sec, ''])
  ]
    .join('\n')
    .trimEnd();
  const appendicesBlock =
    input.fieldPhotos && input.fieldPhotos.length > 0
      ? embedFieldPhotosIntoAppendix14(appendicesBlockRaw, input.fieldPhotos).markdown
      : appendicesBlockRaw;

  // Deterministic Footnote Compilation (supports numeric & alphanumeric IDs + idAliases,
  // drops self-referential internal/school-ontology footnotes during publication assembly,
  // and normalizes remaining external/authoritative citations into clean sequential [^1]..[^N] with clickable URLs)
  let combinedWithoutDefs = `${cleanMainBody}\n\n${appendicesBlock}`;
  const rawUsedOrder: string[] = [];
  const rawUsedSet = new Set<string>();
  for (const m of combinedWithoutDefs.matchAll(/\[\^([^\s\]]+)\]/g)) {
    const key = m[1]!.trim();
    if (!rawUsedSet.has(key)) {
      rawUsedSet.add(key);
      rawUsedOrder.push(key);
    }
  }

  const droppedSelfKeys = new Set<string>();
  if (sanitizeForPublication) {
    for (const key of rawUsedOrder) {
      const src = sourceMap.get(key);
      if (src && isInternalSelfFootnote(src, input.meta)) {
        droppedSelfKeys.add(key);
      } else if (!src && inlineDefs.has(key)) {
        const defText = inlineDefs.get(key)!;
        if (
          !/https?:\/\//i.test(defText) &&
          /校本已审定|学校专业建设档案|本体库|专业本体|项目口径卡|本项目教研/.test(defText)
        ) {
          droppedSelfKeys.add(key);
        }
      }
    }
  }

  const usedOrder = rawUsedOrder.filter((k) => !droppedSelfKeys.has(k));
  const usedSet = new Set(usedOrder);
  const needsRewrite = droppedSelfKeys.size > 0 || usedOrder.some((k) => !/^\d+$/.test(k));
  const keyToOutputId = new Map<string, string>();
  usedOrder.forEach((origKey, idx) => {
    keyToOutputId.set(origKey, needsRewrite ? String(idx + 1) : origKey);
  });
  if (needsRewrite) {
    combinedWithoutDefs = combinedWithoutDefs.replace(/\[\^([^\s\]]+)\]/g, (_full, rawKey: string) => {
      const k = rawKey.trim();
      if (droppedSelfKeys.has(k)) return '';
      const mapped = keyToOutputId.get(k);
      return mapped ? `[^${mapped}]` : _full;
    });
  }

  // Build a deep-URL backfill catalog from all attachmentFiles so bare homepage shells in footnotes
  // (e.g. http://www.shandong.gov.cn) can be upgraded when an exact verified deep URL exists in attachments
  const attachmentDeepUrls: Array<{ url: string; host: string; context: string }> = [];
  if (sanitizeForPublication) {
    for (const [fName, fText] of Object.entries(attachmentFiles)) {
      if (!fText || /_bak_|^_tmp_|^_backup/i.test(fName)) continue;
      for (const line of fText.split('\n')) {
        for (const um of line.matchAll(/https?:\/\/[^\s)\]>'"，。；、）]+/g)) {
          const url = um[0].replace(/[.,;:!?。，；：！？]+$/, '');
          try {
            const u = new URL(url);
            if (u.pathname && u.pathname !== '/' && u.pathname.length > 2) {
              attachmentDeepUrls.push({ url, host: u.hostname.toLowerCase(), context: line });
            }
          } catch {
            // ignore malformed
          }
        }
      }
    }
  }
  const upgradeHomepageUrlInFootnote = (fnText: string): string => {
    if (attachmentDeepUrls.length === 0) return fnText;
    return fnText.replace(/\[([^\]]+)\]\((https?:\/\/[^/\s)]+\/?)\)/g, (full, label: string, bareUrl: string) => {
      try {
        const bareHost = new URL(bareUrl).hostname.toLowerCase().replace(/^www\./, '');
        const cands = attachmentDeepUrls.filter((c) => {
          const ch = c.host.replace(/^www\./, '');
          return ch === bareHost || ch.endsWith(`.${bareHost}`) || bareHost.endsWith(`.${ch}`);
        });
        if (cands.length === 0) return full;
        const keywords = Array.from(fnText.matchAll(/[\u4e00-\u9fa5]{2,8}|202[1-6]/g)).map((m) => m[0]);
        let best = cands[0]!;
        let bestScore = -1;
        for (const c of cands) {
          let score = 0;
          for (const kw of keywords) {
            if (kw.length >= 2 && c.context.includes(kw)) score += kw.length >= 4 ? 3 : 1;
          }
          if (score > bestScore) {
            bestScore = score;
            best = c;
          }
        }
        return bestScore >= 2 ? `[${label}](${best.url})` : full;
      } catch {
        return full;
      }
    });
  };

  // Compile, normalize prefix, backfill deep URLs, and deduplicate identical footnotes into sequential [^1]..[^N]
  const rawFormattedByKey = new Map<string, string>();
  const missingFootnoteIds: string[] = [];
  for (const key of usedOrder) {
    const src = sourceMap.get(key);
    if (src) {
      let formatted = sanitizeForPublication
        ? sanitizeOfficialFootnote(src, input.meta)
        : `数据来源：${src.url ? `[${src.agency}](${src.url})` : src.agency}${src.title ? `（${src.title}）` : ''}`;
      if (sanitizeForPublication) formatted = upgradeHomepageUrlInFootnote(formatted);
      rawFormattedByKey.set(key, formatted);
    } else if (inlineDefs.has(key)) {
      let defRaw = inlineDefs.get(key)!;
      if (sanitizeForPublication) {
        defRaw = sanitizeOfficialProse(defRaw, input.meta).trim();
        defRaw = upgradeHomepageUrlInFootnote(defRaw);
        if (defRaw && !/^数据来源[:：]/.test(defRaw)) {
          defRaw = `数据来源：${defRaw}`;
        }
      }
      rawFormattedByKey.set(key, defRaw);
    } else {
      missingFootnoteIds.push(key);
    }
  }

  const textToCanonicalId = new Map<string, string>();
  const dedupKeyToOutId = new Map<string, string>();
  const footnoteLines: string[] = [];
  let canonicalSeq = 0;
  for (const key of usedOrder) {
    const text = rawFormattedByKey.get(key);
    if (text === undefined) continue;
    const normSig = sanitizeForPublication ? text.replace(/\s+/g, '').trim() : `${key}::${text}`;
    const existingId = textToCanonicalId.get(normSig);
    if (existingId) {
      dedupKeyToOutId.set(key, existingId);
    } else {
      canonicalSeq += 1;
      const newId = sanitizeForPublication ? String(canonicalSeq) : (keyToOutputId.get(key) || key);
      textToCanonicalId.set(normSig, newId);
      dedupKeyToOutId.set(key, newId);
      footnoteLines.push(`[^${newId}]: ${text}`);
    }
  }
  const hasDedupChange = usedOrder.some((k) => {
    const prevOut = keyToOutputId.get(k) || k;
    const nextOut = dedupKeyToOutId.get(k) || prevOut;
    return prevOut !== nextOut;
  });
  if (hasDedupChange) {
    const prevOutToNextOut = new Map<string, string>();
    for (const k of usedOrder) {
      const prevOut = keyToOutputId.get(k) || k;
      const nextOut = dedupKeyToOutId.get(k) || prevOut;
      prevOutToNextOut.set(prevOut, nextOut);
    }
    combinedWithoutDefs = combinedWithoutDefs.replace(/\[\^([^\s\]]+)\]/g, (_full, curId: string) => {
      const mapped = prevOutToNextOut.get(curId.trim());
      return mapped ? `[^${mapped}]` : _full;
    });
  }

  const unusedSourceIds = sources
    .map((s) => String(s.id).trim())
    .filter((id) => {
      const src = sourceMap.get(id);
      if (usedSet.has(id)) return false;
      if (src && collectSourceAliasKeys(src).some((k) => usedSet.has(k))) return false;
      return true;
    });

  const footnotesBlock = footnoteLines.join('\n');
  const assembledMarkdown = footnotesBlock
    ? `${combinedWithoutDefs}\n\n${footnotesBlock}\n`
    : `${combinedWithoutDefs}\n`;

  // Audit prose hygiene (bare URLs in narrative prose, AI meta-jargon, internal system leaks, 【待联网】)
  let inlineBareUrlInProseCount = 0;
  for (const rawLine of cleanMainBody.split('\n')) {
    const t = rawLine.trim();
    if (!t || t.startsWith('|') || t.startsWith('[^') || t.startsWith('![')) continue;
    const withoutMdLinks = t.replace(/\[[^\]]+\]\(https?:\/\/[^\s)]+\)/g, '');
    const bareUrls = withoutMdLinks.match(/https?:\/\/[^\s<>"'，。；、）】\]]+/g) || [];
    inlineBareUrlInProseCount += bareUrls.length;
  }

  const aiMetaJargonHits: string[] = [];
  for (const pat of AI_META_PATTERNS) {
    if (pat.re.test(assembledMarkdown)) {
      aiMetaJargonHits.push(pat.label);
    }
    pat.re.lastIndex = 0;
  }

  const systemLeakHits: string[] = [];
  for (const pat of OFFICIAL_PUBLICATION_LEAK_PATTERNS) {
    if (pat.re.test(assembledMarkdown)) {
      systemLeakHits.push(pat.label);
    }
    pat.re.lastIndex = 0;
  }

  const pendingNetCount = (assembledMarkdown.match(/【待联网[^】]{0,140}】/g) || []).length;
  const mainBodyChars = cleanMainBody.length;
  const appendicesChars = appendicesBlock.length;
  const footnotesChars = footnotesBlock.length;
  const totalChars = assembledMarkdown.length;
  const strongModelOutputSavedPct =
    totalChars > 0 ? Math.round(((appendicesChars + footnotesChars) / totalChars) * 100) : 0;

  const passed =
    missingFootnoteIds.length === 0 &&
    inlineBareUrlInProseCount === 0 &&
    aiMetaJargonHits.length === 0 &&
    systemLeakHits.length === 0 &&
    pendingNetCount === 0;

  return {
    assembledMarkdown,
    stats: {
      mainBodyChars,
      appendicesChars,
      footnotesChars,
      totalChars,
      strongModelOutputSavedPct,
      footnotesCompiled: footnoteLines.length,
      appendicesCount: appendicesResolved.length
    },
    gate: {
      usedFootnoteIds: usedOrder,
      missingFootnoteIds,
      unusedSourceIds,
      inlineBareUrlInProseCount,
      aiMetaJargonHits,
      systemLeakHits,
      pendingNetCount,
      appendicesResolved,
      appendicesFromTemplates,
      passed
    }
  };
}

// ============================================================================
// Stage 1.5: Empirical Questionnaire Tabular Parsing & Deterministic Refill
// ============================================================================

export function parseTabularBuffer(buffer: Buffer, fileName: string): Array<Record<string, unknown>> {
  const lower = (fileName || '').toLowerCase();
  if (lower.endsWith('.json')) {
    const parsed = JSON.parse(buffer.toString('utf8'));
    if (Array.isArray(parsed)) return parsed as Array<Record<string, unknown>>;
    if (parsed && Array.isArray(parsed.rows)) return parsed.rows as Array<Record<string, unknown>>;
    return [];
  }
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const firstSheetName = wb.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = wb.Sheets[firstSheetName];
  if (!sheet) return [];
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
}

function pickColumnValue(row: Record<string, unknown>, pattern: RegExp): string {
  for (const [k, v] of Object.entries(row)) {
    if (pattern.test(k)) {
      return String(v ?? '').trim();
    }
  }
  return '';
}

function pickNumericValue(row: Record<string, unknown>, pattern: RegExp): number | null {
  const raw = pickColumnValue(row, pattern);
  if (!raw) return null;
  const n = Number(raw.replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function countDistribution(
  values: string[],
  denominator: number,
  splitMulti = false
): Array<{ label: string; count: number; pct: number }> {
  const map = new Map<string, number>();
  for (const raw of values) {
    if (!raw) continue;
    const parts = splitMulti
      ? raw
          .split(/[、，,;；/|]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [raw.trim()];
    for (const p of parts) {
      map.set(p, (map.get(p) || 0) + 1);
    }
  }
  const denom = Math.max(1, denominator);
  return Array.from(map.entries())
    .map(([label, count]) => ({
      label,
      count,
      pct: Math.round((count / denom) * 1000) / 10
    }))
    .sort((a, b) => b.count - a.count);
}

const DEFAULT_PHOTO_CATEGORIES = [
  '龙头企业实地走访',
  '企业技术专家访谈',
  '同类院校考察交流',
  '行业协会与专家论证会'
];

function inferFieldPhotoCategory(photo: FieldPhotoItem, idx: number): string {
  if (photo.category && photo.category.trim()) return photo.category.trim();
  const hint = `${photo.fileName} ${photo.caption || ''}`;
  if (/论证|评审|专家会|协会|会议/.test(hint)) return '行业协会与专家论证会';
  if (/院校|高校|学院|大学|兄弟/.test(hint)) return '同类院校考察交流';
  if (/访谈|座谈|合影|总监|主管/.test(hint)) return '企业技术专家访谈';
  if (/企业|车间|工厂|产线|走访|实地/.test(hint)) return '龙头企业实地走访';
  return DEFAULT_PHOTO_CATEGORIES[idx % DEFAULT_PHOTO_CATEGORIES.length]!;
}

export function embedFieldPhotosIntoAppendix14(
  md: string,
  fieldPhotos?: FieldPhotoItem[]
): { markdown: string; embeddedCount: number; replacedGapCount: number } {
  const photos = (fieldPhotos || []).filter((p) => p && String(p.fileName || '').trim().length > 0);
  if (photos.length === 0) {
    return { markdown: md, embeddedCount: 0, replacedGapCount: 0 };
  }
  const normalized = md.replace(/\r\n/g, '\n');
  const app14Re = /^##\s*(?:附件|附录)\s*14[：:\s].*$/m;
  const app14Match = app14Re.exec(normalized);
  if (!app14Match) {
    // Append clean Appendix 14 gallery if missing
    const galleryLines = [
      '',
      '## 附件 14：实地调研与专家论证现场照片归档页',
      '',
      '### 一、实地调研与专家论证现场实拍照片归档',
      '',
      ...photos.flatMap((p, idx) => {
        const cat = inferFieldPhotoCategory(p, idx);
        const cap = (p.caption || path.parse(p.fileName).name).trim();
        const loc = p.shotDateLocation ? `（${p.shotDateLocation.trim()}）` : '';
        return [`![图14-${idx + 1} ${cat}——${cap}${loc}](${p.fileName.trim()})`, ''];
      })
    ].join('\n');
    return { markdown: `${normalized.trimEnd()}\n${galleryLines}`, embeddedCount: photos.length, replacedGapCount: 0 };
  }

  const startIdx = app14Match.index;
  const afterStart = normalized.slice(startIdx + app14Match[0].length);
  // Stop at next top-level heading (# or ## that is not part of Appendix 14) or footnote defs block
  const endMatch = /^(?:#{1,2}\s+(?!附件\s*14)|\[\^[^\s\]]+\]:)/m.exec(afterStart);
  const endIdx = endMatch ? startIdx + app14Match[0].length + endMatch.index : normalized.length;
  let section = normalized.slice(startIdx, endIdx);
  let replacedGapCount = 0;

  // 1) Update table rows PHOTO-01..PHOTO-04 (or append PHOTO-05+)
  const tableRows: string[] = [];
  photos.forEach((p, idx) => {
    const code = `PHOTO-${String(idx + 1).padStart(2, '0')}`;
    const cat = inferFieldPhotoCategory(p, idx);
    const desc = (p.caption || path.parse(p.fileName).name).trim();
    const loc = (p.shotDateLocation || '实地调研归档').trim();
    const status = `已归档实拍照片（${p.fileName.trim()}）`;
    tableRows.push(`| ${code} | ${cat} | ${desc} | ${loc} | ${status} |`);
  });

  const photoTableBlockRe = /(\|\s*照片编号\s*\|[^\n]*\n\|\s*[:\-]+\s*\|[^\n]*\n)((?:\|\s*PHOTO-\d+\s*\|[^\n]*\n?)+)/;
  const tblHit = photoTableBlockRe.exec(section);
  if (tblHit) {
    const oldRows = tblHit[2]!;
    replacedGapCount += (oldRows.match(/【待学校补充[^】]*】/g) || []).length;
    section = section.replace(photoTableBlockRe, `${tblHit[1]}${tableRows.join('\n')}\n`);
  }

  // Clean subtitle "(待学校实地走访后替换占位框)" once real photos are embedded
  section = section.replace(/（待学校实地走访后替换占位框）/g, '（已归档实拍照片）');

  // 2) Insert/replace actual embedded Markdown images block right after 表A14-1 (before ### 二、)
  const galleryMarkerStart = '<!-- FIELD_PHOTOS_GALLERY_START -->';
  const galleryMarkerEnd = '<!-- FIELD_PHOTOS_GALLERY_END -->';
  const galleryBlock = [
    galleryMarkerStart,
    '#### 实地调研与专家论证现场实拍图集',
    '',
    ...photos.flatMap((p, idx) => {
      const cat = inferFieldPhotoCategory(p, idx);
      const cap = (p.caption || path.parse(p.fileName).name).trim();
      const loc = p.shotDateLocation ? `（${p.shotDateLocation.trim()}）` : '';
      return [`![图14-${idx + 1} ${cat}——${cap}${loc}](${p.fileName.trim()})`, ''];
    }),
    galleryMarkerEnd
  ].join('\n');

  const existingGalleryRe = /<!-- FIELD_PHOTOS_GALLERY_START -->[\s\S]*?<!-- FIELD_PHOTOS_GALLERY_END -->/;
  if (existingGalleryRe.test(section)) {
    section = section.replace(existingGalleryRe, galleryBlock);
  } else {
    const sec2Idx = section.search(/^###\s*二、/m);
    if (sec2Idx >= 0) {
      section = `${section.slice(0, sec2Idx).trimEnd()}\n\n${galleryBlock}\n\n${section.slice(sec2Idx)}`;
    } else {
      section = `${section.trimEnd()}\n\n${galleryBlock}\n`;
    }
  }

  const updated = `${normalized.slice(0, startIdx)}${section}${normalized.slice(endIdx)}`;
  return { markdown: updated, embeddedCount: photos.length, replacedGapCount };
}

function insertEmpiricalChartsIntoPart3(
  md: string,
  chartSpecs: EmpiricalChartSpec[],
  graduateSummary?: string
): { markdown: string; embeddedChartIds: string[] } {
  if (!chartSpecs || chartSpecs.length === 0) {
    return { markdown: md, embeddedChartIds: [] };
  }
  const normalized = md.replace(/\r\n/g, '\n');
  const appSplitIdx = normalized.search(/^\s*#\s+附\s*[录件]/m);
  let mainPart = appSplitIdx >= 0 ? normalized.slice(0, appSplitIdx) : normalized;
  const tailPart = appSplitIdx >= 0 ? normalized.slice(appSplitIdx) : '';
  const embeddedChartIds: string[] = [];

  const insertAtSubsectionEnd = (
    headingRe: RegExp,
    block: string,
    fallbackBeforePart4: boolean
  ): boolean => {
    const lines = mainPart.split('\n');
    let part3Start = lines.findIndex((l) => /^#{1,2}\s*第三部分/.test(l.trim()));
    if (part3Start < 0) part3Start = 0;
    let part4Start = lines.findIndex((l, i) => i > part3Start && /^#{1,2}\s*第四部分/.test(l.trim()));
    if (part4Start < 0) part4Start = lines.length;

    let matchIdx = -1;
    let matchLevel = 3;
    for (let i = part3Start; i < part4Start; i++) {
      const hm = /^(#{2,4})\s+(.+)$/.exec(lines[i]!.trim());
      if (hm && headingRe.test(hm[2]!)) {
        matchIdx = i;
        matchLevel = hm[1]!.length;
        break;
      }
    }

    if (matchIdx >= 0) {
      let insertPos = part4Start;
      for (let i = matchIdx + 1; i < part4Start; i++) {
        const hm = /^(#{1,4})\s+/.exec(lines[i]!.trim());
        if (hm && hm[1]!.length <= matchLevel) {
          insertPos = i;
          break;
        }
      }
      lines.splice(insertPos, 0, '', block, '');
      mainPart = lines.join('\n');
      return true;
    }

    if (fallbackBeforePart4) {
      lines.splice(part4Start, 0, '', block, '');
      mainPart = lines.join('\n');
      return true;
    }
    return false;
  };

  // Group charts by survey type so they land inside the exact matching Part 3 subsection
  const entCharts = chartSpecs.filter((c) => c.id.startsWith('chart_emp_1') || c.id.startsWith('chart_emp_2'));
  const colCharts = chartSpecs.filter((c) => c.id.startsWith('chart_emp_3'));
  const gradCharts = chartSpecs.filter((c) => c.id.startsWith('chart_emp_4'));

  if (entCharts.length > 0) {
    const toInsert = entCharts.filter((c) => !mainPart.includes(`(${c.id}.png)`));
    if (toInsert.length > 0) {
      const block = toInsert
        .map((c, i) => `![图 3-实证-${i + 1} ${c.title}](${c.id}.png)`)
        .join('\n\n');
      if (insertAtSubsectionEnd(/企业|岗位群|用人单位/, block, true)) {
        toInsert.forEach((c) => embeddedChartIds.push(c.id));
      }
    }
  }

  if (colCharts.length > 0) {
    const toInsert = colCharts.filter((c) => !mainPart.includes(`(${c.id}.png)`));
    if (toInsert.length > 0) {
      const block = toInsert
        .map((c) => `![图 3-实证-3 ${c.title}](${c.id}.png)`)
        .join('\n\n');
      if (insertAtSubsectionEnd(/院校|实训|三维定位|对标/, block, true)) {
        toInsert.forEach((c) => embeddedChartIds.push(c.id));
      }
    }
  }

  if (gradCharts.length > 0) {
    const toInsert = gradCharts.filter((c) => !mainPart.includes(`(${c.id}.png)`));
    if (toInsert.length > 0) {
      const imgs = toInsert.map((c) => `![图 3-实证-4 ${c.title}](${c.id}.png)`).join('\n\n');
      const hasGradHeading = /^#{2,4}\s+.*(?:毕业生|就业|校友)/m.test(mainPart);
      const block = hasGradHeading
        ? imgs
        : ['### 四、毕业生就业与培养质量跟踪实证分析', '', graduateSummary || '', '', imgs]
            .filter((x, i, arr) => x !== '' || (i > 0 && arr[i - 1] !== ''))
            .join('\n');
      if (insertAtSubsectionEnd(/毕业生|就业|校友/, block, true)) {
        toInsert.forEach((c) => embeddedChartIds.push(c.id));
      }
    }
  }

  return { markdown: `${mainPart.trimEnd()}${tailPart ? `\n\n${tailPart}` : '\n'}`, embeddedChartIds };
}

export function buildSchoolSupplementChecklist(md: string, opts?: { versionTag?: string }): string {
  const text = md || '';
  const items: string[] = [];

  const needEnterprise =
    /【待学校补充[^】]*(?:企业[^】]*(?:问卷|回收|家数)|附件\s*9|三类问卷)[^】]*】/.test(text) ||
    !text.includes('chart_emp_1_digital_stage.png');
  const needCollege =
    /【待学校补充[^】]*(?:院校[^】]*(?:问卷|回收|学时)|附件\s*10|三类问卷)[^】]*】/.test(text) ||
    !text.includes('chart_emp_3_lab_rating.png');
  const needGraduate =
    /【待学校补充[^】]*(?:毕业生|校友|附件\s*11|三类问卷)[^】]*】/.test(text) ||
    !text.includes('chart_emp_4_grad_feedback.png');
  const needLedgers =
    /【待学校补充[^】]*(?:实训|师资|花名册|资产|设备|人事|访谈纪要)[^】]*】/.test(text);
  const needPhotos =
    /【待学校补充[^】]*(?:照片|走访日期|访谈日期|考察日期|论证会日期)[^】]*】/.test(text) ||
    !text.includes('FIELD_PHOTOS_GALLERY_START');

  if (needEnterprise) {
    items.push('1. **企业调研回收表**（Excel / CSV，问卷星导出）→ 对应 **附件 9**（自动重算并插图入正文第三部分）｜联系：**专业教研室 / 产教融合处**');
  }
  if (needCollege) {
    items.push('2. **同类院校调研回收表**（Excel / CSV）→ 对应 **附件 10**（自动补齐院校对比与实证图）｜联系：**专业教研室 / 招生就业处**');
  }
  if (needGraduate) {
    items.push('3. **毕业生跟踪回收表**（Excel / CSV）→ 对应 **附件 11**（自动补齐就业追踪与改进建议图）｜联系：**招生就业处 / 辅导员**');
  }
  if (needLedgers) {
    items.push('4. **实训室台账、师资花名册与访谈纪要**（Excel / Word）→ 对应 **正文第三部分实训/师资对标、附件 3/4 与附件 12/13**｜联系：**资产处、实训中心、人事处**');
  }
  if (needPhotos) {
    items.push('5. **实地走访与专家论证现场照片**（JPG / PNG，4–8 张，文件名标清场景）→ 对应 **附件 14**（自动替换占位框并嵌入 Word）｜联系：**调研组老师**');
  }

  if (items.length === 0) {
    return '全部校本问卷、台账与附件 14 现场照片均已归档补齐，当前版本已具备专家论证定稿条件。';
  }
  const nextVerHint = opts?.versionTag === 'V1.0' ? 'V1.1 / V2.0' : '新版';
  return [
    `### 下一步：校本实证补充回传清单（收齐任意一项直接拖进对话框即可自动更新升级 ${nextVerHint}）`,
    ...items
  ].join('\n');
}

export function refillSurveyDataFromTables(input: RefillSurveyInput): RefillSurveyResult {
  let md = (input.reportMd || '').replace(/\r\n/g, '\n');
  const empiricalStats: RefillSurveyResult['empiricalStats'] = {};
  const chartSpecs: EmpiricalChartSpec[] = [];
  let replacedGapCount = 0;

  const replaceMatchingGap = (pattern: RegExp, replacementText: string) => {
    md = md.replace(pattern, () => {
      replacedGapCount += 1;
      return replacementText;
    });
  };

  // 1. Enterprise empirical survey
  if (input.enterpriseSurvey && input.enterpriseSurvey.rows.length > 0) {
    const rows = input.enterpriseSurvey.rows;
    const validCount = rows.length;
    const issuedCount = Math.max(validCount, input.enterpriseSurvey.issuedCount || validCount);
    const recoveryRatePct = Math.round((validCount / issuedCount) * 1000) / 10;

    const digitalStages = countDistribution(
      rows.map((r) => pickColumnValue(r, /数字化|转型阶段|digital/i)),
      validCount,
      false
    );
    const scarcePostClusters = countDistribution(
      rows.map((r) => pickColumnValue(r, /紧缺岗位|岗位群|岗位需求|post/i)),
      validCount,
      true
    );
    const salaryBands = countDistribution(
      rows.map((r) => pickColumnValue(r, /初任月薪|起薪|薪酬|salary/i)),
      validCount,
      false
    );

    empiricalStats.enterprise = {
      issuedCount,
      validCount,
      recoveryRatePct,
      digitalStages,
      scarcePostClusters,
      salaryBands
    };

    if (digitalStages.length > 0) {
      chartSpecs.push({
        id: 'chart_emp_1_digital_stage',
        title: `受访企业数字化转型实施阶段分布（N=${validCount}）`,
        chartType: 'bar',
        unit: '%',
        sourceLabel: `企业调研回收统计（发放 ${issuedCount} 份，有效回收 ${validCount} 份）`,
        series: digitalStages.map((d) => ({ label: d.label, value: d.pct, count: d.count }))
      });
    }
    if (scarcePostClusters.length > 0) {
      chartSpecs.push({
        id: 'chart_emp_2_scarce_posts',
        title: `企业转型升级重点紧缺岗位群占比（N=${validCount}）`,
        chartType: 'hbar',
        unit: '%',
        sourceLabel: `企业调研回收统计（有效样本 N=${validCount}）`,
        series: scarcePostClusters.slice(0, 8).map((d) => ({ label: d.label, value: d.pct, count: d.count }))
      });
    }

    const stageSummary = digitalStages.map((d) => `${d.label}占 ${d.pct}%（${d.count} 家）`).join('，');
    const postSummary = scarcePostClusters
      .slice(0, 4)
      .map((d) => `${d.label}（${d.pct}%）`)
      .join('、');
    const salarySummary = salaryBands
      .slice(0, 3)
      .map((d) => `${d.label}占 ${d.pct}%`)
      .join('、');

    replaceMatchingGap(
      /【待学校补充：[^】]*(?:企业[^】]*(?:问卷|回收|家数)|附件\s*9)[^】]*】/g,
      `（本次共发放企业调研问卷 ${issuedCount} 份，回收有效问卷 ${validCount} 份，有效回收率 ${recoveryRatePct}%${stageSummary ? `；其中数字化转型情况为${stageSummary}` : ''}${postSummary ? `；最紧缺岗位集中在${postSummary}` : ''}${salarySummary ? `；初任月薪集中于${salarySummary}` : ''}）`
    );
  }

  // 2. College empirical survey
  if (input.collegeSurvey && input.collegeSurvey.rows.length > 0) {
    const rows = input.collegeSurvey.rows;
    const validCount = rows.length;
    const issuedCount = Math.max(validCount, input.collegeSurvey.issuedCount || validCount);
    const recoveryRatePct = Math.round((validCount / issuedCount) * 1000) / 10;

    const labRatings = countDistribution(
      rows.map((r) => pickColumnValue(r, /实训评价|实训条件|实训满意度|labRating/i)),
      validCount,
      false
    );

    const courseCategories: Array<{ label: string; theoryRe: RegExp; practiceRe: RegExp }> = [
      { label: '公共必修课', theoryRe: /公共必修.*理论/i, practiceRe: /公共必修.*实践/i },
      { label: '公共选修课', theoryRe: /公共选修.*理论/i, practiceRe: /公共选修.*实践/i },
      { label: '专业基础课', theoryRe: /专业基础.*理论/i, practiceRe: /专业基础.*实践/i },
      { label: '专业核心课', theoryRe: /专业核心.*理论/i, practiceRe: /专业核心.*实践/i },
      { label: '专业拓展课', theoryRe: /专业(?:拓展|选修).*理论/i, practiceRe: /专业(?:拓展|选修).*实践/i },
      { label: '集中实践环节', theoryRe: /(?:集中)?实践环节.*理论/i, practiceRe: /(?:集中)?实践环节.*(?:实践|学时)/i }
    ];
    const avgCourseHours: Array<{ category: string; theoryHours: number; practiceHours: number }> = [];
    for (const cat of courseCategories) {
      const thVals = rows.map((r) => pickNumericValue(r, cat.theoryRe)).filter((n): n is number => n !== null);
      const prVals = rows.map((r) => pickNumericValue(r, cat.practiceRe)).filter((n): n is number => n !== null);
      if (thVals.length > 0 || prVals.length > 0) {
        avgCourseHours.push({
          category: cat.label,
          theoryHours: thVals.length > 0 ? Math.round((thVals.reduce((a, b) => a + b, 0) / thVals.length) * 10) / 10 : 0,
          practiceHours: prVals.length > 0 ? Math.round((prVals.reduce((a, b) => a + b, 0) / prVals.length) * 10) / 10 : 0
        });
      }
    }

    empiricalStats.college = {
      issuedCount,
      validCount,
      recoveryRatePct,
      labRatings,
      avgCourseHours
    };

    if (labRatings.length > 0) {
      chartSpecs.push({
        id: 'chart_emp_3_lab_rating',
        title: `同类院校实习实训条件评价分布（N=${validCount}）`,
        chartType: 'bar',
        unit: '%',
        sourceLabel: `同类院校问卷统计（发放 ${issuedCount} 份，有效回收 ${validCount} 份）`,
        series: labRatings.map((d) => ({ label: d.label, value: d.pct, count: d.count }))
      });
    }

    const labSummary = labRatings.map((d) => `${d.label}占 ${d.pct}%`).join('，');
    replaceMatchingGap(
      /【待学校补充：[^】]*(?:院校[^】]*(?:问卷|回收|学时)|附件\s*10)[^】]*】/g,
      `（本次共发放同类院校调研问卷 ${issuedCount} 份，回收有效问卷 ${validCount} 份，有效回收率 ${recoveryRatePct}%${labSummary ? `；实训条件评价分布为${labSummary}` : ''}）`
    );
  }

  // 3. Graduate empirical survey
  if (input.graduateSurvey && input.graduateSurvey.rows.length > 0) {
    const rows = input.graduateSurvey.rows;
    const validCount = rows.length;
    const issuedCount = Math.max(validCount, input.graduateSurvey.issuedCount || validCount);
    const recoveryRatePct = Math.round((validCount / issuedCount) * 1000) / 10;

    const goodMatchCount = rows.filter((r) =>
      /完全对口|比较对口|联系密切/i.test(pickColumnValue(r, /对口|match/i))
    ).length;
    const jobMatchGoodPct = Math.round((goodMatchCount / validCount) * 1000) / 10;

    const careerMobilityTrackedCount = rows.filter((r) => {
      const init = pickColumnValue(r, /初任|初就业/i);
      const m1 = pickColumnValue(r, /一次变迁|首次变迁/i);
      return Boolean(init) || (Boolean(m1) && m1 !== '无');
    }).length;

    const satDims: Array<{ label: string; re: RegExp }> = [
      { label: '实验实训设备', re: /实训设备|实验.*设备/i },
      { label: '专业理论内容', re: /理论内容|理论课程/i },
      { label: '校内实践项目', re: /实践项目|实践内容/i },
      { label: '岗位实习指导', re: /岗位实习|实习指导/i },
      { label: '教师授课水平', re: /教师.*水平|授课水平/i }
    ];
    const satisfactionGoodPctByDim: Array<{ dimension: string; goodPct: number }> = [];
    for (const d of satDims) {
      const nonEmpty = rows.map((r) => pickColumnValue(r, d.re)).filter(Boolean);
      if (nonEmpty.length > 0) {
        const good = nonEmpty.filter((v) => /^(?:好|较好|非常满意|比较满意|满意)$/.test(v)).length;
        satisfactionGoodPctByDim.push({
          dimension: d.label,
          goodPct: Math.round((good / nonEmpty.length) * 1000) / 10
        });
      }
    }

    const topImprovementSuggestions = countDistribution(
      rows.map((r) => pickColumnValue(r, /改进建议|课程改进|教学建议|suggestion/i)),
      validCount,
      true
    );

    empiricalStats.graduate = {
      issuedCount,
      validCount,
      recoveryRatePct,
      jobMatchGoodPct,
      careerMobilityTrackedCount,
      satisfactionGoodPctByDim,
      topImprovementSuggestions
    };

    if (topImprovementSuggestions.length > 0) {
      chartSpecs.push({
        id: 'chart_emp_4_grad_feedback',
        title: `毕业生对专业课程与实践改进建议占比（N=${validCount}）`,
        chartType: 'hbar',
        unit: '%',
        sourceLabel: `毕业生跟踪问卷统计（有效样本 N=${validCount}）`,
        series: topImprovementSuggestions.slice(0, 6).map((d) => ({ label: d.label, value: d.pct, count: d.count }))
      });
    }

    const sugSummary = topImprovementSuggestions
      .slice(0, 3)
      .map((s) => `${s.label}（${s.pct}%）`)
      .join('、');
    replaceMatchingGap(
      /【待学校补充：[^】]*(?:毕业生|校友|附件\s*11)[^】]*】/g,
      `（本次共回收近三届毕业生有效跟踪问卷 ${validCount} 份，有效回收率 ${recoveryRatePct}%，专业对口及比较对口比例达 ${jobMatchGoodPct}%${sugSummary ? `；毕业生呼声最高的教学改进方向依次为${sugSummary}` : ''}）`
    );
  }

  // Combined questionnaire gap in Part 2 (when >=1 survey dataset provided)
  if (empiricalStats.enterprise || empiricalStats.college || empiricalStats.graduate) {
    const parts: string[] = [];
    if (empiricalStats.enterprise) {
      parts.push(
        `行业企业问卷发放 ${empiricalStats.enterprise.issuedCount} 份、有效回收 ${empiricalStats.enterprise.validCount} 份（有效回收率 ${empiricalStats.enterprise.recoveryRatePct}%）`
      );
    }
    if (empiricalStats.college) {
      parts.push(
        `同类院校问卷发放 ${empiricalStats.college.issuedCount} 份、有效回收 ${empiricalStats.college.validCount} 份（有效回收率 ${empiricalStats.college.recoveryRatePct}%）`
      );
    }
    if (empiricalStats.graduate) {
      parts.push(
        `毕业生跟踪问卷发放 ${empiricalStats.graduate.issuedCount} 份、有效回收 ${empiricalStats.graduate.validCount} 份（有效回收率 ${empiricalStats.graduate.recoveryRatePct}%）`
      );
    }
    replaceMatchingGap(
      /【待学校补充：[^】]*三类问卷[^】]*】/g,
      `（实测回收统计：${parts.join('；')}）`
    );
  }

  // 4. Auto-insert rendered empirical chart image references directly into Part 3 subsections
  const gradNarrative = empiricalStats.graduate
    ? `本次共回收毕业生有效跟踪问卷 ${empiricalStats.graduate.validCount} 份（有效回收率 ${empiricalStats.graduate.recoveryRatePct}%），专业对口及比较对口比例达 ${empiricalStats.graduate.jobMatchGoodPct}%。`
    : undefined;
  const chartEmbedRes = insertEmpiricalChartsIntoPart3(md, chartSpecs, gradNarrative);
  md = chartEmbedRes.markdown;

  // 5. Auto-embed uploaded field visit / review meeting photos directly into Appendix 14
  let embeddedPhotoCount = 0;
  if (input.fieldPhotos && input.fieldPhotos.length > 0) {
    const photoRes = embedFieldPhotosIntoAppendix14(md, input.fieldPhotos);
    md = photoRes.markdown;
    embeddedPhotoCount = photoRes.embeddedCount;
    replacedGapCount += photoRes.replacedGapCount;
  }

  const remainingGapCount = (md.match(/【待[^】]{2,140}】/g) || []).length;

  return {
    refilledMarkdown: md,
    empiricalStats,
    chartSpecs,
    embeddedChartIds: chartEmbedRes.embeddedChartIds,
    embeddedPhotoCount,
    replacedGapCount,
    remainingGapCount
  };
}

// ============================================================================
// Bundled Skill Chart Renderer Bridge (assets/skills/campus-bk-research/scripts/render_survey_charts.py)
// ============================================================================

export interface RenderedSurveyChartItem {
  fileName: string;
  chartType: string;
  sizeBytes: number;
}

export interface RunSurveyChartRendererResult {
  ok: boolean;
  rendered: RenderedSurveyChartItem[];
  fontUsed?: string;
  scriptPath: string;
  error?: string;
}

export async function runBundledSurveyChartRenderer(opts: {
  repoRoot: string;
  specJsonPath: string;
  outputDir: string;
  timeoutMs?: number;
}): Promise<RunSurveyChartRendererResult> {
  const scriptPath = path.join(
    opts.repoRoot,
    'assets',
    'skills',
    'campus-bk-research',
    'scripts',
    'render_survey_charts.py'
  );
  if (!fs.existsSync(scriptPath)) {
    return {
      ok: false,
      rendered: [],
      scriptPath,
      error: `未找到内置图表生成脚本：${scriptPath}`
    };
  }
  const py = detectPythonRuntime();
  if (!py) {
    return {
      ok: false,
      rendered: [],
      scriptPath,
      error: '当前运行环境未检测到可用的 Python 解释器，已跳过自动出图（可稍后用纯 Node 或安装 Python + Pillow 后渲染）。'
    };
  }

  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '',
    SYSTEMROOT: process.env.SYSTEMROOT || '',
    WINDIR: process.env.WINDIR || '',
    TEMP: process.env.TEMP || '',
    TMP: process.env.TMP || '',
    HOME: process.env.HOME || process.env.USERPROFILE || '',
    USERPROFILE: process.env.USERPROFILE || '',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1'
  };

  try {
    const { stdout } = await execFileAsync(
      py.bin,
      [...py.baseArgs, scriptPath, opts.specJsonPath, opts.outputDir],
      {
        cwd: opts.outputDir,
        env: cleanEnv,
        timeout: opts.timeoutMs ?? 45_000,
        maxBuffer: 2 * 1024 * 1024
      }
    );
    const trimmed = String(stdout || '').trim();
    const lastLine = trimmed.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || trimmed;
    const parsed = JSON.parse(lastLine) as {
      ok?: boolean;
      rendered?: RenderedSurveyChartItem[];
      errors?: string[];
      fontUsed?: string;
    };
    const rendered = Array.isArray(parsed.rendered) ? parsed.rendered : [];
    const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
    const ok = typeof parsed.ok === 'boolean' ? parsed.ok : rendered.length > 0 && errors.length === 0;
    return {
      ok,
      rendered,
      fontUsed: parsed.fontUsed,
      scriptPath,
      error: ok ? undefined : errors.join('; ') || '图表渲染未输出有效图片'
    };
  } catch (err: any) {
    const stderr = String(err?.stderr || err?.message || '图表渲染执行失败').trim();
    return {
      ok: false,
      rendered: [],
      scriptPath,
      error: stderr.slice(0, 600)
    };
  }
}

// ============================================================================
// Layer 1 Deterministic Machine-Audit Hard Gate (Zero-Token Pre-Check for Assembly & Reviewer)
// ============================================================================

export interface MachineAuditCheckRow {
  category: '结构骨架' | '格式体例' | '净度底线' | '口径勾稽' | '溯源核验';
  item: string;
  severity: 'pass' | 'warn' | 'fatal';
  detail: string;
}

export interface SurveyReportMachineAudit {
  passed: boolean;
  fatalCount: number;
  warnCount: number;
  passCount: number;
  mainBodyChars: number;
  boldLeadRatePct: number;
  boldLeadCount: number;
  cZoneParaCount: number;
  tableCellFootnoteCount: number;
  missingFootnoteCount: number;
  inlineBareUrlCount: number;
  appendicesCount: number;
  numericConflicts: string[];
  rows: MachineAuditCheckRow[];
}

export function auditSurveyReportMachineGate(markdown: string): SurveyReportMachineAudit {
  const normalized = String(markdown || '').replace(/\r\n/g, '\n');
  const mainBody = normalized.split(/^\s*(?:#\s+附\s*[录件]|##\s*附件\s*1\b)/m)[0] || normalized;
  const rows: MachineAuditCheckRow[] = [];

  // 1. Structure checks
  const requiredParts = ['第一部分', '第二部分', '第三部分', '第四部分'];
  const missingParts = requiredParts.filter((p) => !new RegExp(`^#\\s+${p}`, 'm').test(mainBody));
  const duplicateParts = requiredParts.filter((p) => (mainBody.match(new RegExp(`^#\\s+${p}`, 'gm')) || []).length > 1);
  rows.push({
    category: '结构骨架',
    item: '四大部分一级标题齐全且不重复',
    severity: missingParts.length === 0 && duplicateParts.length === 0 ? 'pass' : 'fatal',
    detail:
      missingParts.length === 0 && duplicateParts.length === 0
        ? '第一至四部分一级标题齐全且唯一'
        : [
            missingParts.length ? `缺少：${missingParts.join('、')}` : '',
            duplicateParts.length ? `重复出现一级标题（如含“续”）：${duplicateParts.join('、')}` : ''
          ]
            .filter(Boolean)
            .join('；')
  });

  const requiredSections = [
    { label: '调研背景', re: /^##\s+.*调研背景/m },
    { label: '调研目标', re: /^##\s+.*调研目标/m },
    { label: '调研内容', re: /^##\s+.*调研内容/m },
    { label: '调查对象', re: /^##\s+.*调查对象/m },
    { label: '调研方法与数据来源', re: /^##\s+.*调研方法/m },
    { label: '行业调研分析', re: /^##\s+.*行业调研分析/m },
    { label: '企业调研分析', re: /^##\s+.*企业调研分析/m },
    { label: '院校调研分析', re: /^##\s+.*院校调研分析/m },
    { label: '专业设置必要性', re: /^##\s+.*专业设置必要性/m },
    { label: '岗位能力需求分析', re: /^##\s+.*岗位能力/m },
    { label: '人才培养路径', re: /^##\s+.*(?:人才培养路径|课程转化)/m }
  ];
  const missingSec = requiredSections.filter((s) => !s.re.test(mainBody)).map((s) => s.label);
  rows.push({
    category: '结构骨架',
    item: '核心二级目录对齐标准骨架',
    severity: missingSec.length === 0 ? 'pass' : missingSec.length <= 2 ? 'warn' : 'fatal',
    detail: missingSec.length === 0 ? '11 项核心二级标题全部对齐' : `缺失或改名：${missingSec.join('、')}`
  });

  const sliceSection = (src: string, startRe: RegExp, endRe?: RegExp): string => {
    const sm = startRe.exec(src);
    if (!sm) return '';
    const from = sm.index;
    if (!endRe) return src.slice(from);
    const tail = src.slice(from + sm[0].length);
    const em = endRe.exec(tail);
    return em ? src.slice(from, from + sm[0].length + em.index) : src.slice(from);
  };

  const part4Body = sliceSection(mainBody, /^#\s+第四部分[^\n]*/m);
  const hasPart4PendingChapter = /^#{2,3}\s+.*(?:待补充|待补调研|待完善清单)/m.test(part4Body);
  rows.push({
    category: '结构骨架',
    item: '第四部分末尾无违规“待补充事项”章',
    severity: hasPart4PendingChapter ? 'fatal' : 'pass',
    detail: hasPart4PendingChapter ? '检测到第四部分末尾新增了“待补充”类章节，须移至附件 14 归档台账' : '未见第四部分违规待补章'
  });

  // 1b. Locked Part-1 structure (NO ### subheadings under 调研背景/调研目标) & macro-industry opening (NO internal 758/branch-B chatter)
  const part1Body = sliceSection(mainBody, /^#\s+第一部分[^\n]*/m, /^#\s+第二部分/m);
  if (part1Body) {
    const part1Subheadings = (part1Body.match(/^###\s+[^\n]+/gm) || []).map((s) => s.trim());
    const bgBody = sliceSection(part1Body, /^##\s+一、调研背景[^\n]*/m, /^##\s+二、调研目标/m) || part1Body;
    const part1ProcessChatter =
      bgBody.match(
        /758\s*项|覆盖率|另行锚定|降级溯源|降级路径|法定办学层次|样本框|待审定|提示不改方案|不据此下结论|专业简介为定性体例|填报平台[^\n。]{0,20}校验规则|分支\s*[AB]/g
      ) || [];
    const bgParas = bgBody
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('>') && l.length >= 25);
    const bgFirstPara = bgParas[0];
    const bloatedBgParas = bgParas.filter((p) => p.replace(/\[\^[^\]]+\]/g, '').length > 340);
    const veryBloatedBgParas = bgParas.filter((p) => p.replace(/\[\^[^\]]+\]/g, '').length > 420);
    const badOpeningLead =
      bgFirstPara &&
      /^(?:\*\*)?(?:职业本科|教育法|政策依据|标准依据|国家教学标准|教育部办公厅|本专业尚未印发)/.test(bgFirstPara);
    const p1Issues: string[] = [];
    if (part1Subheadings.length > 0) {
      p1Issues.push(`第一部分擅自增设三级子标题（${part1Subheadings.slice(0, 3).join('、')}），须删除并直写5段宏观背景+4条目标`);
    }
    if (badOpeningLead) {
      p1Issues.push('调研背景首段从教务法规/专业合规切入，须改为从中国及区域宏观产业规模优势切入');
    }
    if (part1ProcessChatter.length > 0) {
      const uniq = Array.from(new Set(part1ProcessChatter)).slice(0, 5).join('、');
      p1Issues.push(`调研背景混入内部标准核查/工作纪律废话（${uniq}），此类内容只留附件A1不入正文`);
    }
    if (bloatedBgParas.length > 0) {
      const maxLen = Math.max(...bloatedBgParas.map((p) => p.replace(/\[\^[^\]]+\]/g, '').length));
      p1Issues.push(`调研背景有 ${bloatedBgParas.length} 段偏长（最长 ${maxLen} 字），每段宜控制在 180–280 字（不超 320 字），细项留第三部分展开`);
    }
    rows.push({
      category: '结构骨架',
      item: '第一部分无多余子标题、开篇宏观精炼（每段≤320字、零内部废话）',
      severity:
        part1Subheadings.length > 0 || badOpeningLead || part1ProcessChatter.length > 0 || veryBloatedBgParas.length > 0
          ? 'fatal'
          : bloatedBgParas.length > 0
            ? 'warn'
            : 'pass',
      detail:
        p1Issues.length === 0
          ? '第一部分无三级子标题，开篇由宏观产业规模逐层精炼递进，无内部过程废话'
          : p1Issues.join('；')
    });
  }

  // 1c. Locked Level-3 skeleton check on Part 3 & Part 4 (only enforced when Part 3/4 use Level-3 headings)
  const part3Body = sliceSection(mainBody, /^#\s+第三部分[^\n]*/m, /^#\s+第四部分/m);
  const hasRichL3 = /^###\s+/m.test(part3Body) || /^###\s+/m.test(part4Body);
  if (hasRichL3) {
    const requiredL3 = [
      { label: '国家战略和区域经济发展要求', re: /^###\s+.*国家战略和区域经济发展要求/m, scope: part3Body },
      { label: '行业高端技能人才需求', re: /^###\s+.*行业高端技能人才需求/m, scope: part3Body },
      { label: '企业发展现状', re: /^###\s+.*企业发展现状/m, scope: part3Body },
      { label: '企业高端技能岗位需求情况', re: /^###\s+.*岗位需求情况/m, scope: part3Body },
      { label: '企业高端技能岗位能力需求情况', re: /^###\s+.*岗位能力需求情况/m, scope: part3Body },
      { label: '人才供给情况', re: /^###\s+.*供给情况/m, scope: part3Body },
      { label: '人才培养目标定位分析', re: /^###\s+.*人才培养目标定位分析/m, scope: part3Body },
      { label: '实习实训建设情况', re: /^###\s+.*实习实训建设情况/m, scope: part3Body },
      { label: '课程开设情况', re: /^###\s+.*课程开设情况/m, scope: part3Body },
      { label: '毕业生就业反馈情况', re: /^###\s+.*毕业生就业反馈情况/m, scope: part3Body },
      { label: '高端技能人才紧缺', re: /^###\s+.*高端技能人才紧缺/m, scope: part4Body },
      { label: '院校人才供应不足', re: /^###\s+.*供应不足/m, scope: part4Body },
      { label: '专业结构与课程体系', re: /^###\s+.*专业结构与课程体系/m, scope: part4Body },
      { label: '教学改革', re: /^###\s+.*教学改革/m, scope: part4Body }
    ].filter((x) => Boolean(x.scope));
    const missingL3 = requiredL3.filter((x) => !x.re.test(x.scope)).map((x) => x.label);
    rows.push({
      category: '结构骨架',
      item: '第三、四部分固定三级大纲对齐（严禁擅改或删减标准小节）',
      severity: missingL3.length === 0 ? 'pass' : missingL3.length <= 2 ? 'warn' : 'fatal',
      detail: missingL3.length === 0 ? `${requiredL3.length} 项固定三级标题全部对齐` : `缺失或擅改：${missingL3.join('、')}`
    });

    // 1d. Core 3 Part-3 benchmark tables integrity (表3-2-1 12-row tasks, 表3-3-1 individual schools, 表3-3-2 5-year enrollment)
    const part3Tables = parseAllMarkdownTableBlocks(part3Body);
    const t321All = part3Tables.filter((b) => /3-2-1/.test(b.caption) || (/典型工作任务/.test(b.headerRow) && /岗位能力/.test(b.headerRow)));
    const t321 = t321All[0];
    const t331 = part3Tables.find((b) => /3-3-1/.test(b.caption) || (/学校名称|院校名称/.test(b.headerRow) && !/202[1-6]/.test(b.headerRow)));
    const t332 = part3Tables.find((b) => /3-3-2/.test(b.caption) || ((b.headerRow.match(/202[1-6]/g) || []).length >= 3 && /学校|院校/.test(b.headerRow)));
    const coreTableIssues: string[] = [];
    if (!t321) {
      coreTableIssues.push('缺失表3-2-1（就业岗位典型工作任务分析对比表）');
    } else {
      if (t321All.length > 1) {
        coreTableIssues.push(`表3-2-1在正文重复出现 ${t321All.length} 次，须合并保留唯一一张`);
      }
      if (countMarkdownTableDataRows(t321.table) < 8 || !/典型工作任务/.test(t321.headerRow) || !/职业岗位能力|岗位能力/.test(t321.headerRow)) {
        coreTableIssues.push(`表3-2-1被缩水（当前仅 ${countMarkdownTableDataRows(t321.table)} 行或缺少「典型工作任务/职业岗位能力」列，须保留完整三层次矩阵≥9行）`);
      }
    }
    if (!t331) {
      coreTableIssues.push('缺失表3-3-1（调研院校名单）');
    } else if (countMarkdownTableDataRows(t331.table) < 8 || /逐校名单见附件|见附件\s*4/.test(t331.table)) {
      coreTableIssues.push(`表3-3-1被偷懒缩成汇总行（当前 ${countMarkdownTableDataRows(t331.table)} 行或含「见附件4」，须逐校列出≥10所院校）`);
    }
    if (!t332) {
      coreTableIssues.push('缺失表3-3-2（本省相关专业本科院校及近5年招生计划一览表）');
    } else {
      const yrs = t332.headerRow.match(/202[1-6]/g) || [];
      if (yrs.length < 3) {
        coreTableIssues.push('表3-3-2缺少近3–5年分年招生计划列');
      }
      if (/【待学校补充[:：]\s*招生就业处】/.test(t332.table)) {
        coreTableIssues.push('表3-3-2误将外校公开招生人数甩给本校「招生就业处」，须联网逐校查实或标「待调研组核对省招考院志愿指南」');
      }
    }
    rows.push({
      category: '结构骨架',
      item: '第三部分 3 张核心大表齐备无缩水（表3-2-1/表3-3-1/表3-3-2）',
      severity: coreTableIssues.length === 0 ? 'pass' : 'fatal',
      detail:
        coreTableIssues.length === 0
          ? `表3-2-1（${countMarkdownTableDataRows(t321!.table)}行）、表3-3-1（${countMarkdownTableDataRows(t331!.table)}校）、表3-3-2（${countMarkdownTableDataRows(t332!.table)}行）全部完整达标`
          : coreTableIssues.join('；')
    });
  }

  // 2. Formatting checks
  let tableCellFootnoteCount = 0;
  let inlineBareUrlCount = 0;
  let redundantSourceBoxCount = 0;
  let backtickLeakCount = 0;
  let inCode = false;
  for (const rawLine of mainBody.split('\n')) {
    const t = rawLine.trim();
    if (t.startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !t) continue;
    if (t.startsWith('|')) {
      const m = t.match(/\[\^[^\s\]]+\]/g);
      if (m) tableCellFootnoteCount += m.length;
      continue;
    }
    if (/^>\s*(?:数据来源|来源|注[:：]\s*数据来源)[:：]/.test(t)) {
      redundantSourceBoxCount += 1;
    }
    if (!t.startsWith('[^') && !t.startsWith('![')) {
      const withoutMdLinks = t.replace(/\[[^\]]+\]\(https?:\/\/[^\s)]+\)/g, '');
      const bare = withoutMdLinks.match(/https?:\/\/[^\s<>"'，。；、）】\]]+/g);
      if (bare) inlineBareUrlCount += bare.length;
    }
    if (/`[^`\n]+`/.test(t)) {
      backtickLeakCount += 1;
    }
  }

  // Bold-lead sentence conciseness & coverage across C-zone (Part 1-一, Part 3, Part 4)
  // Benchmark rule: bold leads must be crisp 6–18 char single sentences (max 22 chars, NO long comma-compound sentences!)
  let inCZone = false;
  let cZoneParaCount = 0;
  let boldLeadCount = 0;
  const overlongBoldLeads: string[] = [];
  for (const rawLine of mainBody.split('\n')) {
    const t = rawLine.trim();
    if (/^#\s+第一部分/.test(t)) inCZone = true;
    else if (/^##\s+二、调研目标/.test(t) || /^#\s+第二部分/.test(t)) inCZone = false;
    else if (/^#\s+第三部分/.test(t) || /^#\s+第四部分/.test(t)) inCZone = true;
    if (!inCZone || !t) continue;
    if (/^(?:#|\||>|!\[|[-*+]\s|\d+[.、]\s|\[\^|表\s*\d|图\s*\d|注[:：]|表注[:：])/.test(t)) continue;
    if (t.length < 45) continue;
    cZoneParaCount += 1;
    const bm = /^\*\*([^*]{4,80})\*\*/.exec(t);
    if (bm) {
      boldLeadCount += 1;
      const leadRaw = bm[1]!.trim();
      const leadCore = leadRaw.replace(/[。：:]+$/g, '').trim();
      const isPolicyTitleLead = /^《[^》]+》/.test(leadCore) || /^中共中央|国务院《/.test(leadCore);
      const isClusterLabelLead = /^[\u4e00-\u9fa5A-Za-z0-9]{2,10}类$/.test(leadCore);
      if (!isPolicyTitleLead && !isClusterLabelLead) {
        if (leadCore.length > 22 || (leadCore.length > 16 && /[，,]/.test(leadCore))) {
          overlongBoldLeads.push(`${leadCore.slice(0, 26)}${leadCore.length > 26 ? '…' : ''}（${leadCore.length}字）`);
        }
      }
    }
  }
  const boldLeadRatePct = cZoneParaCount > 0 ? Math.round((boldLeadCount / cZoneParaCount) * 100) : 100;

  rows.push({
    category: '格式体例',
    item: 'C类论证区段首短句加粗规范（6–18字凝练单句，上限22字）',
    severity:
      overlongBoldLeads.length > 0
        ? 'fatal'
        : cZoneParaCount === 0 || boldLeadRatePct >= 45
          ? 'pass'
          : boldLeadRatePct >= 25
            ? 'warn'
            : 'fatal',
    detail:
      overlongBoldLeads.length > 0
        ? `检出 ${overlongBoldLeads.length} 处段首加粗过长或含逗号复句（如：${overlongBoldLeads.slice(0, 2).join('；')}），须精炼至 6–18 字单句（上限22字）`
        : cZoneParaCount > 0
          ? `已加粗 ${boldLeadCount}/${cZoneParaCount} 段（${boldLeadRatePct}%），全部符合 ≤22 字凝练短句规范`
          : '未识别到长论证段'
  });
  rows.push({
    category: '格式体例',
    item: '正文表格单元格内零脚注（防跨页断档）',
    severity: tableCellFootnoteCount === 0 ? 'pass' : 'fatal',
    detail:
      tableCellFootnoteCount === 0
        ? '正文表格内 0 处脚注'
        : `检测到 ${tableCellFootnoteCount} 处脚注嵌在表格单元格内，须移至表前正文或表注`
  });

  // Footnote ref vs def check (also catches duplicate [^id]: definitions from un-renumbered chapter merges)
  const defs = new Set<string>();
  const defLines: string[] = [];
  const duplicateDefs = new Set<string>();
  const refs = new Set<string>();
  for (const m of normalized.matchAll(/^\[\^([^\s\]]+)\]:\s*(.*)$/gm)) {
    const id = m[1]!.trim();
    if (defs.has(id)) duplicateDefs.add(id);
    defs.add(id);
    defLines.push(m[2]!.trim());
  }
  for (const m of normalized.replace(/^\[\^([^\s\]]+)\]:.*$/gm, '').matchAll(/\[\^([^\s\]]+)\]/g)) {
    refs.add(m[1]!.trim());
  }
  const missingFn = [...refs].filter((id) => !defs.has(id));
  rows.push({
    category: '格式体例',
    item: '页底脚注配对完整且正文零裸链/零冗余框/零反引号',
    severity:
      missingFn.length === 0 &&
      duplicateDefs.size === 0 &&
      inlineBareUrlCount === 0 &&
      redundantSourceBoxCount === 0 &&
      backtickLeakCount === 0
        ? 'pass'
        : missingFn.length > 0 || duplicateDefs.size > 0 || inlineBareUrlCount > 0
          ? 'fatal'
          : 'warn',
    detail: `孤立脚注=${missingFn.length}、重复脚注定义=${duplicateDefs.size}、正文裸链=${inlineBareUrlCount}、冗余来源框=${redundantSourceBoxCount}、反引号行=${backtickLeakCount}`
  });

  // Check verifiable external source deep URLs (for full reports with >= 8 footnotes)
  if (defLines.length >= 8) {
    let deepUrlFnCount = 0;
    let homepageOnlyFnCount = 0;
    let noUrlFnCount = 0;
    let externalWebLikeCount = 0;
    for (const dl of defLines) {
      if (/新闻发布会|行动计划|行动方案|招生计划|备案结果|投档|公报|报告|官网|工信厅|考试院|统计局|新闻网|大会/.test(dl)) {
        externalWebLikeCount += 1;
      }
      const urls = dl.match(/https?:\/\/[^\s)\]>'"，。；、）]+/g) || [];
      if (urls.length === 0) {
        noUrlFnCount += 1;
      } else {
        const hasDeep = urls.some((u) => {
          try {
            const p = new URL(u).pathname;
            return Boolean(p && p !== '/' && p.length > 2);
          } catch {
            return false;
          }
        });
        if (hasDeep) deepUrlFnCount += 1;
        else homepageOnlyFnCount += 1;
      }
    }
    const app1Sec = normalized.split(/(?=^##\s*附件\s*1\b)/m)[1]?.split(/(?=^##\s*附件\s*2\b)/m)[0] || '';
    const app1UrlCount = (app1Sec.match(/https?:\/\/[^\s)\]>|]+/g) || []).length;
    const missingDeepLinksFatal = externalWebLikeCount >= 4 && deepUrlFnCount === 0;
    const weakLinksWarn = !missingDeepLinksFatal && ((homepageOnlyFnCount > deepUrlFnCount) || (Boolean(app1Sec) && app1UrlCount === 0));
    rows.push({
      category: '溯源核验',
      item: '外部调研数据来源附可核验原文深链接（严禁无链接或全降级为官网首页壳）',
      severity: missingDeepLinksFatal ? 'fatal' : weakLinksWarn ? 'warn' : 'pass',
      detail: `共 ${defLines.length} 条脚注（含原文深链=${deepUrlFnCount}、仅首页壳=${homepageOnlyFnCount}、无链接=${noUrlFnCount}）${app1Sec ? `；附件1含链接=${app1UrlCount}条` : ''}`
    });
  }

  // 3. Hygiene & Appendices checks
  const aiHits: string[] = [];
  for (const pat of AI_META_PATTERNS) {
    if (pat.re.test(normalized)) aiHits.push(pat.label);
    pat.re.lastIndex = 0;
  }
  const leakHits: string[] = [];
  for (const pat of OFFICIAL_PUBLICATION_LEAK_PATTERNS) {
    if (pat.re.test(normalized)) leakHits.push(pat.label);
    pat.re.lastIndex = 0;
  }
  if (/修订完善率/.test(normalized)) {
    leakHits.push('误把制造业「返修率」替换为「修订完善率」');
  }
  const surveysUncollected = /尚未收回有效样本|问卷发放数[^。\n]{0,24}待学校补充|三套调研问卷[^。\n]{0,16}尚未回收/.test(mainBody);
  const app3Sec = normalized.split(/(?=^##\s*附件\s*3\b)/m)[1]?.split(/(?=^##\s*附件\s*4\b)/m)[0] || '';
  if (surveysUncollected && /\|\s*企业问卷\s*[+＋]\s*深度访谈\s*\|/.test(app3Sec)) {
    leakHits.push('正文声明问卷未回收但附件3调研方式写成已完成态「企业问卷＋深度访谈」');
  }
  const pendingNetCount = (normalized.match(/【待联网[^】]{0,140}】/g) || []).length;
  const internalCodeLeaks = (
    normalized.match(
      /〔S(?:-[A-Za-z0-9-]+|\d+)〕|【[ABC][1-3]-\d{1,3}】|(?<![A-Za-z0-9_^-])S-[ABC]\d-\d{1,3}(?![A-Za-z0-9_-])|附件\s*[ABC][1-3]\s*表\s*\d+|表\s*(?:[ABC][1-3]|A(?:[1-9]|1[0-4]))\s*[-—–]\s*(?:\d+|x|X)(?![\d-])|见第[一二三四五六七八九十\d]+章\s*W\d+|\|\s*S\d{1,3}(?:\s*[、,，]\s*S\d{1,3})*(?:\s*（[^）|]{1,12}）)?\s*\|$/gm
    ) || []
  ).length;
  rows.push({
    category: '净度底线',
    item: '零系统/草稿词泄露、零内部信源码、零AI元话术、零待联网',
    severity:
      aiHits.length === 0 && leakHits.length === 0 && pendingNetCount === 0 && internalCodeLeaks === 0
        ? 'pass'
        : 'fatal',
    detail:
      aiHits.length === 0 && leakHits.length === 0 && pendingNetCount === 0 && internalCodeLeaks === 0
        ? '0 系统词泄露、0 内部信源码、0 AI 元话术、0 【待联网】'
        : `AI元话术=${aiHits.join('、') || '无'}；系统词=${leakHits.join('、') || '无'}；内部码=${internalCodeLeaks}处；待联网=${pendingNetCount}`
  });

  const appNums = new Set<number>();
  const appSections = normalized.split(/(?=^##\s*附件\s*\d+)/m).slice(1);
  const emptyTabularApps: number[] = [];
  const app567Bodies: Array<{ num: number; sig: string }> = [];
  for (const sec of appSections) {
    const hm = /^##\s*附件\s*(\d+)/m.exec(sec);
    if (!hm) continue;
    const n = Number(hm[1]);
    if (n >= 1 && n <= 14) appNums.add(n);
    if (n >= 1 && n <= 8 && !/^\|?\s*:?-{1,}:?\s*\|/m.test(sec)) {
      emptyTabularApps.push(n);
    }
    if (n === 5 || n === 6 || n === 7) {
      const tblOnly = sec
        .split('\n')
        .filter((l) => l.trim().startsWith('|'))
        .join('\n')
        .trim();
      if (tblOnly.length > 40) app567Bodies.push({ num: n, sig: tblOnly });
    }
  }
  const dupApp567 =
    app567Bodies.length >= 2 && new Set(app567Bodies.map((x) => x.sig)).size < app567Bodies.length;
  const hasAnyAppendix = appNums.size > 0;
  rows.push({
    category: '净度底线',
    item: '附件 1–14 完整齐备且 1–8 表体非空/不重复',
    severity:
      !hasAnyAppendix
        ? 'pass'
        : emptyTabularApps.length > 0 || dupApp567
          ? 'fatal'
          : appNums.size === 14
            ? 'pass'
            : 'warn',
    detail: !hasAnyAppendix
      ? '当前文件为纯正文（1–4 部分），拼装后自动补齐 14 份附件'
      : [
          `已识别 ${appNums.size}/14 份附件`,
          emptyTabularApps.length > 0 ? `空表附件：附件 ${emptyTabularApps.join('、')}` : '',
          dupApp567 ? '附件 5/6/7 存在逐字重复表格' : ''
        ]
          .filter(Boolean)
          .join('；')
  });

  // 4. Cross-section numeric consistency checks
  const numericConflicts: string[] = [];
  const provEntNums = new Set<number>();
  for (const m of normalized.matchAll(/(?:全省|本省|山东省?)[^。；\n]{0,18}(?:规模以上|规上)[^。；\n]{0,14}企业[^。；\n]{0,10}?(\d[\d,]{2,5})\s*家/g)) {
    const val = Number(m[1]!.replace(/,/g, ''));
    if (Number.isFinite(val) && val >= 200) provEntNums.add(val);
  }
  const sortedEnt = [...provEntNums].sort((a, b) => a - b);
  if (sortedEnt.length >= 2) {
    const lo = sortedEnt[0]!;
    const hi = sortedEnt[sortedEnt.length - 1]!;
    if (hi / lo <= 1.2) {
      numericConflicts.push(`省级规上企业数存在多套近似口径并存：${sortedEnt.map((n) => `${n.toLocaleString()}家`).join(' vs ')}`);
    }
  }
  const pracPcts = new Set<string>();
  for (const m of normalized.matchAll(/(?<![核基拓模板块包])实践性教学学时占比(?:达到|为|实算为?|约)?\s*(\d{2}\.\d{1,2})%/g)) {
    pracPcts.add(m[1]!);
  }
  if (pracPcts.size >= 2) {
    numericConflicts.push(`实践学时占比存在多组实算数值并存：${[...pracPcts].map((p) => `${p}%`).join(' vs ')}`);
  }
  if (normalized.includes('550108') && normalized.includes('480402')) {
    numericConflicts.push('同时出现旧版高职代码 550108 与 2021 版现行代码 480402，建议统一为 480402');
  }
  if (normalized.includes('580410') && (normalized.includes('480402') || normalized.includes('服装设计与工艺'))) {
    numericConflicts.push('检出误拼高职专科专业代码 580410，现行《职业教育专业目录（2021年）》服装设计与工艺代码应为 480402');
  }
  const wrongCertTermHits = (
    mainBody.match(/(?<!不得写[作为]?[「“]?国家)(?<!不得写[作为]?[「“]?)(?<!非)职业资格证书/g) || []
  ).length;
  if (wrongCertTermHits > 0) {
    numericConflicts.push(`正文出现 ${wrongCertTermHits} 处「职业资格证书」，技能类评价证书应统一规范表述为「职业技能等级证书」`);
  }
  rows.push({
    category: '口径勾稽',
    item: '全篇核心数字与专业代码前后一致',
    severity: numericConflicts.length === 0 ? 'pass' : 'warn',
    detail: numericConflicts.length === 0 ? '未检出跨章节核心数字或专业代码冲突' : numericConflicts.join('；')
  });

  const fatalCount = rows.filter((r) => r.severity === 'fatal').length;
  const warnCount = rows.filter((r) => r.severity === 'warn').length;
  const passCount = rows.filter((r) => r.severity === 'pass').length;

  return {
    passed: fatalCount === 0,
    fatalCount,
    warnCount,
    passCount,
    mainBodyChars: mainBody.trim().length,
    boldLeadRatePct,
    boldLeadCount,
    cZoneParaCount,
    tableCellFootnoteCount,
    missingFootnoteCount: missingFn.length,
    inlineBareUrlCount,
    appendicesCount: appNums.size,
    numericConflicts,
    rows
  };
}

export function formatMachineAuditMarkdown(audit: SurveyReportMachineAudit): string {
  const icon = (s: MachineAuditCheckRow['severity']) =>
    s === 'pass' ? '通过' : s === 'warn' ? '需关注' : '一票否决';
  const lines = [
    `### 第一层：程序自动机审硬表（${audit.passed ? '通过' : `拦截：${audit.fatalCount} 项致命`} · 致命 ${audit.fatalCount} / 关注 ${audit.warnCount} / 通过 ${audit.passCount} · 正文 ${audit.mainBodyChars.toLocaleString()} 字）`,
    '',
    '| 维度 | 机审项 | 判定 | 核查实情 |',
    '| :--- | :--- | :---: | :--- |',
    ...audit.rows.map((r) => `| ${r.category} | ${r.item} | ${icon(r.severity)} | ${r.detail} |`)
  ];
  return lines.join('\n');
}
