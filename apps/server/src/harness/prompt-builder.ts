import crypto from 'node:crypto';
import type { BotDTO, RunMode } from '@teachcub/shared';

// ============================================================================
// Prefix-Cache-Friendly Two-Zone System Prompt Builder (DSH + DeepSeek-Flash)
// Zone 1 (Static Prefix): Byte-identical across turns -> maximizes KV cache hits
// Zone 2 (Dynamic Suffix): Per-turn KB, memory, active skills & context cards
// ============================================================================

export const PREFIX_CACHE_BOUNDARY_MARKER = '<!-- TELO_DYNAMIC_CONTEXT_BELOW -->';

export interface SystemPromptInput {
  globalInstructions: string;
  mode: RunMode;
  projectId: string | null;
  bot?: BotDTO | null;
  premisesGateSection?: string;
  botNotesSection?: string;
  projectContextSection?: string;
  delegateRosterSection?: string;
  expertSection?: string;
  autoSkillsBlock?: string;
  skillsSummary?: string;
  connectorsSummary?: string;
  invokedSkillsBlock?: string;
  memorySection?: string;
  kbContextBlock?: string;
  hasKnowledgeBase?: boolean;
  extraContextBlock?: string;
  hasBrowserEngine?: boolean;
  hasProjectScript?: boolean;
  hasLocalShell?: boolean;
  prefixCacheOptimization?: boolean;
  currentDateOverride?: string;
}

export interface BuiltSystemPromptResult {
  fullPrompt: string;
  staticPrefix: string;
  dynamicSuffix: string;
  staticPrefixHash: string;
  staticRatioPct: number;
}

export function formatCurrentSystemDate(now = new Date()): string {
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}（${weekdays[now.getDay()] || ''}）`;
}

export function buildStructuredSystemPrompt(opts: SystemPromptInput): BuiltSystemPromptResult {
  const staticParts: string[] = [];
  const dynamicParts: string[] = [];
  const dateLabel = opts.currentDateOverride || formatCurrentSystemDate();

  // ---- ZONE 1: Stable Static Prefix (High KV Prefix Cache Hit Rate) ----
  if (opts.bot) {
    staticParts.push(
      `你是 Telo 成员「${opts.bot.name}」（${opts.bot.shortTitle || '专职助手'}），像一位靠谱、懂行的资深同事，用简洁自然的中文直接交付结果；缺真实数据时标【待补充】，绝不编造。`,
      `## 岗位灵魂与职责\n${opts.bot.duty}`
    );
    if (opts.premisesGateSection) {
      staticParts.push(opts.premisesGateSection);
    }
    if (opts.bot.backgroundNotes.trim()) {
      staticParts.push(`## 判断品味与底线\n${opts.bot.backgroundNotes.trim()}`);
    }
    if (opts.bot.workflowHint.trim()) {
      staticParts.push(`## 建议推进节奏\n${opts.bot.workflowHint.trim()}`);
    }
  } else {
    staticParts.push(
      '你是 Telo 高校 AI 工作助手，使用简洁自然、条理清晰的中文协助师生与教职员工完成日常工作。',
      '缺少真实数据或依据时必须明确标注【待补充】，不要编造事实或引用。'
    );
  }

  if (opts.delegateRosterSection) {
    staticParts.push(opts.delegateRosterSection);
  }

  if (opts.mode === 'plan') {
    staticParts.push('当前处于「规划」模式：请先拆解步骤、明确方案与待确认项，不要直接修改或写入项目文件，也不执行项目脚本。');
  } else if (opts.mode === 'goal') {
    staticParts.push('当前处于「目标」模式：请围绕最终目标拆步推进、核验结果并交付完整可直接使用内容。');
  }

  if (opts.projectId) {
    staticParts.push(
      '当前会话已绑定项目工作区，可按需使用文件工具与 Word/Excel/PPT 成品工具；涉及跨助手共享口径、核心数字或基线文件索引时，可调用 `update_project_context` 更新项目口径卡 `project-context.md`。' +
        (opts.hasProjectScript
          ? '同时已启用静默脚本沙箱 `run_project_script`（内置 Node.js 与 `exceljs`/`xlsx`/`docx` 库，免弹窗审批）：凡涉及表格合计、公式工作簿、学分学时核算、跨表对账或成品自检，优先写短脚本实算，不靠心算。'
          : '')
    );
  }

  if (opts.hasLocalShell) {
    staticParts.push(
      '本机终端与电脑排障能力（`run_local_command`，桌面端三级授权）：\n' +
        '- 只读系统/网络/端口/进程/磁盘/日志/Git 诊断，以及当前项目目录内的常规构建、测试与脚本运行，会**自动静默执行**，排查电脑或代码问题务必先拿真实命令输出再下结论。\n' +
        '- 涉及安装软件或依赖、结束进程、刷新 DNS/改系统配置或修改项目外文件时，系统会自动弹出确认卡请用户点击「批准」——调用前先用大白话说清原因与影响。\n' +
        '- 高危破坏命令已被底层永久拦截；遇登录、密码、管理员 UAC 弹窗或验证码，立刻停手请用户本人完成。'
    );
  } else if (opts.bot?.slug === 'product-dev') {
    staticParts.push(
      '环境提示：当前运行在网页端，本机终端排障工具仅在 Telo 桌面端开放。项目内代码与数据处理请优先用 `run_project_script`；涉及本机电脑排查时，请给出清晰可复制的只读诊断命令或提示用户在 Telo 桌面端执行。'
    );
  }

  if (opts.hasBrowserEngine) {
    staticParts.push(
      '联网取证规则：查公开政策、新闻、标准与官网时，务必优先用 `web_search`（关键词精炼短小，支持 site: 限官网）+ `fetch_webpage` 直接抽正文；**不要**为常规公开检索打开侧边栏浏览器。仅当页面需登录、动态交互、轻量抓取无正文或可视化预览/改 HTML 时才用 `browser_*` 工具；遇登录框或验证码立即请用户在右侧画面亲自完成。'
    );
  }

  if (opts.hasKnowledgeBase) {
    staticParts.push(
      '## 知识库查证与出处规范\n' +
        '1. 若检索片段在长条款或表格处被截断，**直接调用 `read_knowledge_base_file`** 读相邻段落或全文，绝不让用户重复上传。\n' +
        '2. 依据知识库原文回答时标注 `[出处：知识库名 / 文件名 #片段N]`（标签内不加粗或拆断）；撰写正式公文或教育部上报级专业调研报告时除外，改按技能规范使用页底脚注或正式文件全称，严禁保留「知识库名/#片段N」内部标签；原文未提及则如实说明「原文没有提及」。'
    );
  }

  if (opts.expertSection) {
    staticParts.push(opts.expertSection);
  }
  if (opts.skillsSummary) {
    staticParts.push(
      `其他可用技能索引（按需调用 load_skill_guide 读取完整规程）：\n${opts.skillsSummary}`
    );
  }
  if (opts.connectorsSummary) {
    staticParts.push(
      `已接入的外部连接器工具（可直接调用）：\n${opts.connectorsSummary}`
    );
  }
  if (opts.globalInstructions.trim()) {
    staticParts.push(`用户全局指令：\n${opts.globalInstructions.trim()}`);
  }
  // Day-granularity date sits at the end of static prefix (constant all day, never busts intra-day cache)
  staticParts.push(`当前系统日期：${dateLabel}。涉及文件命名、日程推算或时效判断时以此日期为准，严禁编造过往年份。`);

  // ---- ZONE 2: Dynamic Per-Turn Context Suffix (Changes turn-to-turn without invalidating Zone 1) ----
  if (opts.botNotesSection) {
    dynamicParts.push(opts.botNotesSection);
  }
  if (opts.projectContextSection) {
    dynamicParts.push(opts.projectContextSection);
  }
  if (opts.invokedSkillsBlock) {
    dynamicParts.push(opts.invokedSkillsBlock);
  }
  if (opts.autoSkillsBlock) {
    dynamicParts.push(opts.autoSkillsBlock);
  }
  if (opts.extraContextBlock) {
    dynamicParts.push(opts.extraContextBlock);
  }
  if (opts.memorySection) {
    dynamicParts.push(opts.memorySection);
  }
  if (opts.kbContextBlock) {
    dynamicParts.push(opts.kbContextBlock);
  }

  const staticPrefix = staticParts.join('\n\n');
  const dynamicSuffix = dynamicParts.join('\n\n');
  const fullPrompt = dynamicSuffix
    ? `${staticPrefix}\n\n${PREFIX_CACHE_BOUNDARY_MARKER}\n\n${dynamicSuffix}`
    : staticPrefix;
  const staticPrefixHash = crypto.createHash('sha256').update(staticPrefix).digest('hex').slice(0, 16);
  const staticRatioPct = fullPrompt.length > 0 ? Math.round((staticPrefix.length / fullPrompt.length) * 100) : 100;

  return {
    fullPrompt,
    staticPrefix,
    dynamicSuffix,
    staticPrefixHash,
    staticRatioPct
  };
}

export function buildSystemPrompt(opts: SystemPromptInput): string {
  return buildStructuredSystemPrompt(opts).fullPrompt;
}
