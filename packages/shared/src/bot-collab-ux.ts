import type { ChannelAttachmentDTO } from './index.js';

export type DeliverableTier = 'deliverable' | 'draft';

export interface DeliverablePartitionResult<T> {
  deliverables: T[];
  drafts: T[];
}

export interface PhasedReviewInfoDTO {
  stageTitle: string;
  batchNumber: number | null;
  files: ChannelAttachmentDTO[];
  keyPoints: string[];
  confirmLabel: string;
  confirmPrompt: string;
  revisePrefill: string;
}

export interface PreferenceSuggestionDTO {
  id: string;
  content: string;
  categoryLabel: string;
  targetBotId?: string | null;
  targetBotName?: string | null;
}

const SCRIPT_AND_TEMP_EXTS = new Set([
  'py',
  'pyc',
  'pyo',
  'mjs',
  'cjs',
  'js',
  'jsx',
  'ts',
  'tsx',
  'sh',
  'bash',
  'zsh',
  'bat',
  'cmd',
  'ps1',
  'tmp',
  'temp',
  'bak',
  'swp',
  'swo',
  'log',
  'out',
  'err',
  'map',
  'lock',
  'env',
  'sql',
  'ini',
  'cfg'
]);

const OFFICE_AND_REPORT_EXTS = new Set([
  'docx',
  'doc',
  'pdf',
  'pptx',
  'ppt',
  'xlsx',
  'xls'
]);

const IMAGE_DELIVERABLE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif']);
const MEDIA_DELIVERABLE_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'wav', 'mp3', 'm4a']);

const INTERNAL_WORKSPACE_FILES = new Set([
  'project-context.md',
  'agents.md',
  'claude.md',
  'package.json',
  'package-lock.json',
  'tsconfig.json'
]);

const DRAFT_DIR_RE = /(?:^|\/)(?:\.tmp|tmp|temp|scripts|logs|cache|drafts|scratch|__pycache__|node_modules)\//i;
const SCRATCH_PREFIX_RE = /^(?:_|~|\.|zz-|tmp[-_]|temp[-_]|debug[-_]|scratch[-_]|test[-_])/i;
const FINAL_OVERRIDE_RE = /(?:终稿|定稿|正式版|正式稿|交付版|省厅导出|final)/i;
const DRAFT_NAME_RE =
  /(?:草稿|过程稿|中间稿|中间结果|中间数据|工作底稿|临时|脚本|日志|调试|缓存|原始抓取|未整理|backup|draft|wip|scratch|intermediate|debug|raw[-_]|helper[-_]|build[-_]|convert[-_]|extract[-_]|verify[-_]|check[-_])/i;
const HANDOFF_JSON_RE = /(?:^|\/)handoff\/[^/]+\.json$|^(?:handoff|stage\d+[_-]?summary|.*[_-]handoff)\.json$/i;
const STRUCTURED_DATA_DELIVERABLE_RE = /(?:handoff|交接|报告|方案|清单|汇总|指标|对照|大纲|教案|看板|原型|可视化|课件|微课|动画|仿真|summary|report)/i;

/**
 * Classifies a project/message file into:
 * - `'deliverable'`: final/phased teacher-facing deliverables (Word/PDF/PPT/Excel, formal/phased Markdown, `handoff/*.json`, charts)
 * - `'draft'`: process scripts, temp files, logs, intermediate drafts & internal scratch artifacts
 */
export function classifyDeliverableFile(name: string, extHint?: string): DeliverableTier {
  const normalizedPath = String(name || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalizedPath) return 'draft';

  const base = normalizedPath.split('/').pop() || normalizedPath;
  const lowerPath = normalizedPath.toLowerCase();
  const lowerBase = base.toLowerCase();

  const dotIdx = lowerBase.lastIndexOf('.');
  const parsedExt = dotIdx > 0 && dotIdx < lowerBase.length - 1 ? lowerBase.slice(dotIdx + 1) : '';
  const ext = (parsedExt || String(extHint || '').replace(/^\./, '').toLowerCase()).trim();

  // 1. Explicit handoff JSON assets are always deliverables (e.g. handoff/stage1_summary.json)
  if (HANDOFF_JSON_RE.test(lowerPath) || HANDOFF_JSON_RE.test(lowerBase)) {
    return 'deliverable';
  }

  // 2. Scripts, temp files, logs, and internal workspace metadata -> process drafts/scripts
  if (SCRIPT_AND_TEMP_EXTS.has(ext)) {
    return 'draft';
  }
  if (INTERNAL_WORKSPACE_FILES.has(lowerBase)) {
    return 'draft';
  }
  if (SCRATCH_PREFIX_RE.test(lowerBase)) {
    return 'draft';
  }
  if (DRAFT_DIR_RE.test(lowerPath) && !FINAL_OVERRIDE_RE.test(lowerBase)) {
    return 'draft';
  }
  if (DRAFT_NAME_RE.test(lowerBase) && !FINAL_OVERRIDE_RE.test(lowerBase)) {
    return 'draft';
  }

  // 3. Formal Office documents, PDF, PPT, Excel -> final deliverables
  if (OFFICE_AND_REPORT_EXTS.has(ext)) {
    return 'deliverable';
  }

  // 4. Formal Markdown & phased research Markdown attachments -> deliverables
  if (ext === 'md' || ext === 'markdown') {
    return 'deliverable';
  }

  // 5. Visual charts / diagrams, rendered microcourse video/audio & clean CSV data -> deliverables
  if (IMAGE_DELIVERABLE_EXTS.has(ext) || MEDIA_DELIVERABLE_EXTS.has(ext) || ext === 'csv') {
    return 'deliverable';
  }

  // 6. HTML / JSON / TXT / XML / YAML: only deliverables if explicitly named as report/handoff/prototype
  if (ext === 'html' || ext === 'htm' || ext === 'json' || ext === 'txt' || ext === 'xml' || ext === 'yml' || ext === 'yaml') {
    return STRUCTURED_DATA_DELIVERABLE_RE.test(lowerBase) ? 'deliverable' : 'draft';
  }

  return 'draft';
}

export function partitionDeliverableFiles<T extends { name: string; ext?: string }>(
  items: T[]
): DeliverablePartitionResult<T> {
  const deliverables: T[] = [];
  const drafts: T[] = [];
  for (const item of items || []) {
    if (!item || !item.name) continue;
    if (classifyDeliverableFile(item.name, item.ext) === 'deliverable') {
      deliverables.push(item);
    } else {
      drafts.push(item);
    }
  }
  return { deliverables, drafts };
}

function parseChineseOrArabicStageNum(raw: string): number | null {
  const map: Record<string, number> = {
    '1': 1,
    '2': 2,
    '3': 3,
    '4': 4,
    '5': 5,
    '6': 6,
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6
  };
  return map[raw] ?? null;
}

function cleanPointText(raw: string): string {
  return String(raw || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[-*•·\d.)、]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const PHASE_STAGE_CUE_RE =
  /第\s*([一二三四五六1-6])\s*(批|阶段)|(?:Batch|阶段)\s*([1-6])|(?:attachments\/)?([A-C])[1-9][-—_]/i;

const WAITING_REVIEW_CUE_RE =
  /待审定|待确认|请(?:老师|您|你|先)?(?:审定|审阅|确认|核定|拍板|决定|定夺|选择)|审阅确认|审定后|确认无误|确认后(?:再|即|我将|即可|便)?(?:继续|启动|进入|推进|综合|汇总|导出|生成)|如需微调|如需修改|继续下一批|启动下一批|推进下一批|进入下一批|进入下一阶段|下一批(?:调研|附件)?|等你确认|拍板后再|确认卡|审定卡/;

const FILE_ONLY_BULLET_RE = /^(?:attachments\/)?[\u4e00-\u9fa5A-Za-z0-9._-]+\.(?:md|docx|xlsx|pptx|pdf|json|csv)\s*$/i;

/**
 * Detects whether a completed bot/assistant message represents a phased batch deliverable
 * awaiting teacher review and extracts structured stage metadata, clickable batch files,
 * and 3-5 concise verification points.
 */
export function detectPhasedReview(opts: {
  content: string;
  attachments?: ChannelAttachmentDTO[];
}): PhasedReviewInfoDTO | null {
  const content = String(opts.content || '').trim();
  if (content.length < 40) return null;

  const { deliverables } = partitionDeliverableFiles(opts.attachments || []);
  const hasWaitingCue = WAITING_REVIEW_CUE_RE.test(content);
  const stageMatch = PHASE_STAGE_CUE_RE.exec(content);

  const fileNameBatchNums = deliverables
    .map((f) => /^(?:attachments\/)?([A-C])[1-9][-—_]/i.exec(f.name))
    .filter((m): m is RegExpExecArray => Boolean(m && m[1]))
    .map((m) => {
      const letter = m[1]!.toUpperCase();
      return letter === 'A' ? 1 : letter === 'B' ? 2 : 3;
    });
  const maxFileBatch = fileNameBatchNums.length > 0 ? Math.max(...fileNameBatchNums) : null;
  const fileNameBatchMatch = maxFileBatch !== null;
  const hasFinalDocx = deliverables.some((f) => /\.docx$/i.test(f.name) || (f.ext || '').toLowerCase() === 'docx');
  const isBlockedFailure = /未落盘|核查未通过|进度受阻/.test(content) && !fileNameBatchMatch;

  // Trigger when explicit review cue is present OR when genuine batch attachment files (A1-A3 / B1-B3 / C1-C2)
  // landed cleanly before final Word export (so teacher always gets the 1-click A/B review card).
  if (isBlockedFailure) return null;
  if (!hasWaitingCue && !(fileNameBatchMatch && !hasFinalDocx)) return null;
  if (!stageMatch && deliverables.length === 0) return null;

  let batchNumber: number | null = null;
  let stageUnit: '批' | '阶段' = '批';
  if (maxFileBatch !== null) {
    // Ground truth: highest batch letter among newly attached deliverables (C > B > A)
    // Prevents prose recaps like "第 1 批已确认，第 2 批已补齐" from misclassifying Batch 2 as Batch 1!
    batchNumber = maxFileBatch;
    stageUnit = '批';
  } else {
    const completedBatchMatch =
      /(?:第\s*([一二三四五六1-6])\s*(批|阶段)[^。\n]{0,24}(?:已(?:全部)?(?:整理|补齐|完成|生成|保存|落盘)|待审定|要点)|(?:缺少的是|本轮补齐)第\s*([一二三四五六1-6])\s*(批|阶段))/.exec(
        content
      );
    if (completedBatchMatch) {
      const numRaw = completedBatchMatch[1] || completedBatchMatch[3];
      const unitRaw = completedBatchMatch[2] || completedBatchMatch[4];
      batchNumber = numRaw ? parseChineseOrArabicStageNum(numRaw) : null;
      stageUnit = unitRaw === '阶段' ? '阶段' : '批';
    } else if (stageMatch) {
      if (stageMatch[1]) {
        batchNumber = parseChineseOrArabicStageNum(stageMatch[1]);
        stageUnit = stageMatch[2] === '阶段' ? '阶段' : '批';
      } else if (stageMatch[3]) {
        batchNumber = parseChineseOrArabicStageNum(stageMatch[3]);
        stageUnit = '阶段';
      } else if (stageMatch[4]) {
        const letter = stageMatch[4].toUpperCase();
        batchNumber = letter === 'A' ? 1 : letter === 'B' ? 2 : letter === 'C' ? 3 : null;
        stageUnit = '批';
      }
    }
  }

  // If no batch number and no markdown/office deliverable, skip to avoid noisy false positives
  const hasDocDeliverable = deliverables.some((f) => {
    const ext = (f.ext || f.name.split('.').pop() || '').toLowerCase();
    return ['md', 'markdown', 'docx', 'doc', 'pdf', 'xlsx', 'pptx'].includes(ext);
  });
  if (batchNumber === null && !hasDocDeliverable) return null;

  // Extract optional subtitle ONLY for the current batchNumber (never pull a future batch's subtitle from "之后我推进第 3 批（...）"!)
  let stageSubtitle = '';
  const subRe = /第\s*([一二三四五六1-6])\s*(?:批|阶段)\s*[（(：:]\s*([\u4e00-\u9fa5A-Za-z0-9、与及\s-]{2,18})[）)]?/g;
  for (const sm of content.matchAll(subRe)) {
    const matchedNum = parseChineseOrArabicStageNum(sm[1]!);
    if (batchNumber !== null && matchedNum !== batchNumber) continue;
    const before = content.slice(Math.max(0, (sm.index ?? 0) - 14), sm.index ?? 0);
    if (/(?:之后|随后|接着|下[一]?[轮步批]|推进|启动|进入|继续(?:完成|推进)?|再做)$/.test(before.trim())) continue;
    const cleanedSub = cleanPointText(sm[2]!).replace(/[：:，,。.]$/, '');
    if (cleanedSub && !/附件|待审|确认/.test(cleanedSub)) {
      stageSubtitle = cleanedSub;
      break;
    }
  }

  const stageLabelCore =
    batchNumber !== null
      ? stageUnit === '阶段'
        ? `第 ${batchNumber} 阶段成果`
        : `第 ${batchNumber} 批附件`
      : '本批阶段成果';

  const stageTitle = stageSubtitle
    ? `${stageLabelCore}待审定 · ${stageSubtitle}`
    : `${stageLabelCore}待审定`;

  // Extract 3-5 concise verification points prioritizing review/finding/gap bullets
  const lines = content.split(/\r?\n/);
  const priorityPoints: string[] = [];
  const generalPoints: string[] = [];
  let inPrioritySection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^#{1,4}\s+/.test(trimmed) || /^\*\*[^*]{2,24}\*\*[:：]?$/.test(trimmed)) {
      const heading = cleanPointText(trimmed.replace(/^#{1,4}\s+/, ''));
      inPrioritySection = /核实|发现|要点|摘要|缺口|待拍板|待补充|待确认|核心|结论|差异/.test(heading);
      continue;
    }

    const isBullet = /^(?:[-*•·]|\d+[.)、])\s+/.test(trimmed);
    if (!isBullet) continue;

    const cleaned = cleanPointText(trimmed);
    if (!cleaned || cleaned.length < 8) continue;
    if (FILE_ONLY_BULLET_RE.test(cleaned)) continue;
    if (/^(?:下一步|确认无误|如需微调|请确认是否)/.test(cleaned) && cleaned.length < 28) continue;

    const clipped = cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
    if (inPrioritySection || /【待补充】|【待核实】|待确认|红线|学分|实践|占比|标准|岗位|证书/.test(cleaned)) {
      priorityPoints.push(clipped);
    } else {
      generalPoints.push(clipped);
    }
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (pt: string) => {
    const key = pt.slice(0, 20).toLowerCase();
    if (!pt || seen.has(key)) return;
    seen.add(key);
    deduped.push(pt);
  };

  for (const pt of priorityPoints) {
    if (deduped.length >= 5) break;
    pushUnique(pt);
  }
  for (const pt of generalPoints) {
    if (deduped.length >= 5) break;
    pushUnique(pt);
  }

  // Fallback to informative sentences if fewer than 2 bullets were found
  if (deduped.length < 2) {
    const sentences = content
      .replace(/^#{1,4}\s+.*$/gm, '')
      .split(/[。！？\n]+/)
      .map((s) => cleanPointText(s))
      .filter((s) => s.length >= 12 && s.length <= 90 && !FILE_ONLY_BULLET_RE.test(s));
    for (const s of sentences) {
      if (deduped.length >= 3) break;
      pushUnique(s.length > 72 ? `${s.slice(0, 71)}…` : s);
    }
  }

  const isFinalBatchBeforeReport =
    batchNumber === 3 && !/第\s*[四4]\s*批/.test(content);

  const confirmLabel = isFinalBatchBeforeReport ? '确认并生成正式终稿' : '确认并继续下一批';
  const confirmPrompt = isFinalBatchBeforeReport
    ? `第 3 批附件已审阅确认，请综合前序各批附件生成正式调研报告 Word 版本。`
    : batchNumber !== null
      ? `${stageLabelCore}已审阅确认，请按当前口径继续推进第 ${batchNumber + 1} ${stageUnit}。`
      : '本批阶段成果已审阅确认，请继续推进下一批。';

  const revisePrefill = `关于「${stageLabelCore}」，我想先微调以下几点：\n1. `;

  return {
    stageTitle,
    batchNumber,
    files: deliverables,
    keyPoints: deduped.slice(0, 5),
    confirmLabel,
    confirmPrompt,
    revisePrefill
  };
}

const TRANSIENT_NOISE_RE =
  /\[测试\]|【测试】|测试一下|测试用|单元测试|压测|演练|假装你是|假设你是|角色扮演|cosplay|__DELEGATE|__SANDBOX/i;

function stableShortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `pref_${(h >>> 0).toString(36)}`;
}

function normalizeForOverlap(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s，。、；：！？""''（）()【】\[\]《》.,;:!?-]/g, '');
}

function isDuplicatePreference(candidate: string, existingMemories: string[]): boolean {
  const normCand = normalizeForOverlap(candidate);
  if (!normCand) return true;
  for (const mem of existingMemories) {
    const normMem = normalizeForOverlap(mem);
    if (!normMem) continue;
    if (normMem === normCand || normMem.includes(normCand) || normCand.includes(normMem)) {
      return true;
    }
    // Check 2-gram overlap ratio
    if (normCand.length >= 8 && normMem.length >= 8) {
      const grams = new Set<string>();
      for (let i = 0; i <= normCand.length - 2; i += 1) grams.add(normCand.slice(i, i + 2));
      let hits = 0;
      for (const g of grams) {
        if (normMem.includes(g)) hits += 1;
      }
      if (grams.size > 0 && hits / grams.size >= 0.72) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Distills at most ONE concrete, restrained habit/format preference suggestion after a completed delivery.
 * Returns null for casual chat, test prompts, or preferences already remembered by the teacher.
 */
export function extractPreferenceSuggestion(opts: {
  userText: string;
  assistantText: string;
  attachmentNames?: string[];
  existingMemories?: string[];
  targetBotId?: string | null;
  targetBotName?: string | null;
}): PreferenceSuggestionDTO | null {
  const userText = String(opts.userText || '').trim();
  const assistantText = String(opts.assistantText || '').trim();
  const attachmentNames = (opts.attachmentNames || []).filter(Boolean);
  const existingMemories = opts.existingMemories || [];

  if (!userText && attachmentNames.length === 0) return null;
  if (TRANSIENT_NOISE_RE.test(userText)) return null;
  if (assistantText.length < 60 && attachmentNames.length === 0) return null;
  if (/执行失败|执行异常|尚未配置模型密钥|请求失败/.test(assistantText.slice(0, 120))) return null;

  const combined = `${userText}\n${assistantText.slice(0, 600)}\n${attachmentNames.join(' ')}`;

  const makeResult = (content: string, categoryLabel: string): PreferenceSuggestionDTO | null => {
    const clean = content.replace(/^记住偏好[：:]\s*/, '').trim().slice(0, 64);
    if (clean.length < 8) return null;
    if (isDuplicatePreference(clean, existingMemories)) return null;
    return {
      id: stableShortHash(clean),
      content: clean,
      categoryLabel,
      targetBotId: opts.targetBotId ?? null,
      targetBotName: opts.targetBotName ?? null
    };
  };

  // 1. High-signal higher-ed concrete formatting & workflow patterns from teacher's request/feedback
  if (/省厅/.test(userText) && /(?:7\s*张表|七张表|附表|顺序|模板|格式)/.test(userText)) {
    const tableNumMatch = userText.match(/(\d+|七|八|六|五)\s*张表/);
    const label = tableNumMatch
      ? `调研报告附表优先按省厅 ${tableNumMatch[1]} 张表顺序排列`
      : '调研报告与附表优先按省厅标准模板顺序排列';
    return makeResult(label, '排版偏好');
  }

  if (/(?:分批|三批|分阶段)/.test(userText) && /(?:附件|审定|确认|Markdown|md)/i.test(combined)) {
    return makeResult('专业调研先分批产出 Markdown 附件审定，定稿后再综合导出正式文档', '协作节奏');
  }

  if (/(?:2025|国标|国家教学标准)/.test(userText) && /(?:实践|学时|学分|红线|占比)/.test(combined)) {
    return makeResult('人培与调研文档优先对照最新国家教学标准并核验学分与实践占比红线', '教研习惯');
  }

  if (/(?:不编造|标明来源|标注年份|待补充|待核实)/.test(userText)) {
    return makeResult('数据指标必须标明来源与年份，缺失项统一标注【待学校补充】不编造', '教研习惯');
  }

  if (/(?:BOPPPS|思政|理实一体|项目化)/.test(userText) && /(?:教案|课程|大纲|教学设计)/.test(combined)) {
    const methodMatch = userText.match(/(BOPPPS|理实一体|项目化|任务驱动)/i);
    const method = methodMatch ? methodMatch[1] : '理实一体';
    return makeResult(`课程教案优先采用${method}结构，并同步融入课程思政与考核要点`, '教研习惯');
  }

  if (/PPT|幻灯片|课件/i.test(userText) && /(?:每页|字数|简洁|要点|表格|图表|学术|商务)/.test(userText)) {
    return makeResult('制作汇报课件时优先保持每页要点精炼、多用结构化图表少堆大段文字', '排版偏好');
  }

  // 2. Explicit user formatting / ordering / correction preference clause in userText
  const explicitHabitMatch = userText.match(
    /(?:以后|默认|优先|统一|一律|请按|按照|采用|保持|别再|不要再|每次都)([\u4e00-\u9fa5A-Za-z0-9《》“”「」·、/+_-]{6,38}(?:顺序|排列|格式|模板|口径|风格|结构|排版|导出|呈现|汇报|标注|对照|汇总|方式|要求))/
  );
  if (explicitHabitMatch && explicitHabitMatch[0]) {
    const phrase = explicitHabitMatch[0]
      .replace(/^(?:以后|请)/, '')
      .replace(/[，。！？、；：]+$/, '')
      .trim();
    if (phrase.length >= 8) {
      return makeResult(phrase, '排版偏好');
    }
  }

  // v0.21.3: Do NOT spam a preference bar on routine batch-confirm clicks or ordinary file outputs
  // when the teacher did not explicitly express a reusable personal preference or correction.
  return null;
}

/**
 * Produces a concise, teacher-readable 1-line title for a delegated subtask.
 */
export function deriveDelegationTaskTitle(taskPrompt: string, fallbackBotName?: string): string {
  const firstLine = String(taskPrompt || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || '';
  const cleaned = cleanPointText(firstLine)
    .replace(/（__[A-Z0-9_]+__）|\(__[A-Z0-9_]+__\)|__[A-Z0-9_]+__/g, '')
    .replace(/^请(?:帮我|协助|优先)?/, '')
    .trim();
  if (!cleaned) {
    return fallbackBotName ? `${fallbackBotName} 子任务` : '专家协作子任务';
  }
  return cleaned.length > 44 ? `${cleaned.slice(0, 43)}…` : cleaned;
}
