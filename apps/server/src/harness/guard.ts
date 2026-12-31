import {
  BOT_CAPABILITY_GROUPS,
  type BotCapabilityKey,
  type BotCapabilityPolicy,
  type BotDTO,
  type ChannelAttachmentDTO,
  type RunMode,
  type RuntimeCapabilitiesDTO,
  type ToolCatalogItemDTO,
  type ToolEventDTO
} from '@teachcub/shared';

export { BOT_CAPABILITY_GROUPS };

// ============================================================================
// Harness Guard, Tool Catalog, Delegation Digest, Phantom Guard & Extensible Hooks
// ============================================================================

const TOOL_TO_CAPABILITY_GROUP = new Map<string, BotCapabilityKey>();
for (const grp of BOT_CAPABILITY_GROUPS) {
  for (const tid of grp.toolIds) {
    TOOL_TO_CAPABILITY_GROUP.set(tid, grp.key);
  }
}

export function isToolDisabledByCapabilityPolicy(
  policy: BotCapabilityPolicy | undefined | null,
  toolId: string
): boolean {
  if (!policy) return false;
  const key = TOOL_TO_CAPABILITY_GROUP.get(toolId);
  if (!key) return false;
  return policy[key] === 'disabled';
}

export const PI_NATIVE_FILE_TOOLS = [
  'read_project_file',
  'write_project_file',
  'edit_project_file',
  'list_project_files',
  'find_project_files',
  'search_project_files'
] as const;

export const ALL_TOOL_CATALOG: ToolCatalogItemDTO[] = [
  {
    id: 'read_project_file',
    name: 'read',
    label: '读取文件（分段）',
    group: 'pi-native',
    description: 'Pi 原生 read：读取项目内文本/文档内容，支持按起止行号分段阅读大文件。'
  },
  {
    id: 'read_tool_spill',
    name: 'read_tool_spill',
    label: '回查落盘大结果',
    group: 'pi-native',
    description: '按编号（如 spill_01）关键词检索或分段精读当前会话已落盘的超大工具输出原文。'
  },
  {
    id: 'write_project_file',
    name: 'write',
    label: '新建/写入文件',
    group: 'pi-native',
    description: 'Pi 原生 write：在项目目录内新建或覆写文件，写前自动存快照并走审批保护。',
    isWrite: true
  },
  {
    id: 'edit_project_file',
    name: 'edit',
    label: '精准局部改稿',
    group: 'pi-native',
    description: 'Pi 原生 edit：按片段精确修改文件局部内容，不破坏其他章节，写前自动快照。',
    isWrite: true
  },
  {
    id: 'list_project_files',
    name: 'ls',
    label: '列项目目录',
    group: 'pi-native',
    description: 'Pi 原生 ls：查看当前项目工作区内全部文件清单、类型、大小与更新时间。'
  },
  {
    id: 'find_project_files',
    name: 'find',
    label: '按名查找文件',
    group: 'pi-native',
    description: 'Pi 原生 find：按通配符、扩展名或关键词快速定位项目内目标文件。'
  },
  {
    id: 'search_project_files',
    name: 'grep',
    label: '全文检索内容',
    group: 'pi-native',
    description: 'Pi 原生 grep：支持普通关键词与正则在项目文件内跨文件检索并返回精确行号。'
  },
  {
    id: 'rename_project_file',
    name: 'rename',
    label: '安全重命名/归档',
    group: 'campus-safe',
    description: '在项目目录内规范重命名文件（只移不删，不静默丢弃原件）。',
    isWrite: true
  },
  {
    id: 'export_office_document',
    name: 'export_office',
    label: '导出 Word / Excel 成品',
    group: 'campus-safe',
    description: '在安全沙箱内生成可直接下载打开的标准 .docx 文档或 .xlsx 电子表格（支持从项目内 Markdown 文件零拷贝直出 .docx 与原生页底脚注）。',
    isWrite: true
  },
  {
    id: 'assemble_survey_report',
    name: 'assemble_survey_report',
    label: '调研终稿确定性拼装、一键出图与问卷回填',
    group: 'campus-safe',
    description: '由程序把强模型撰写的正文（1–4部分）与前三批已审定附件（1–14）、9类通用高清图表及 evidence_sources.json 页底脚注无损拼装并一键导 Word；并支持阶段 1.5 上传回收问卷 Excel/CSV 自动重算统计、替换【待学校补充】并自动出实证图。',
    isWrite: true
  },
  {
    id: 'parse_official_college_data',
    name: 'parse_official_college_data',
    label: '解析官方院校备案库与招考表格',
    group: 'campus-safe',
    description: '直连教育部全国职业院校专业设置管理平台官方备案库，并自动下载/解析省教育招生考试院及本地上传的 .xls/.xlsx/.csv 投档与招生计划原表，输出零遗漏、零编造的院校全集与近5年招生计划对照表。'
  },
  {
    id: 'create_pptx_deck',
    name: 'create_pptx',
    label: '制作可编辑 PPT (.pptx)',
    group: 'campus-safe',
    description: '按结构化大纲与 4 套高校主题色板直接生成 16:9 原生可编辑 .pptx 演示文稿（含 6 种版式与演讲者备注），写入项目并自动留存快照。',
    isWrite: true
  },
  {
    id: 'extract_lesson_media',
    name: 'extract_lesson_media',
    label: '教案/课件按小节精准拆图',
    group: 'campus-safe',
    description: '从教师上传的 .docx 教案或 .pptx 课件中按所属小节精准提取真实原图（严禁跨小节借图），写入 assets/teacher/ 与清单。',
    isWrite: true
  },
  {
    id: 'render_microcourse',
    name: 'render_microcourse',
    label: '渲染 AI 动画微课成片与交互课件',
    group: 'campus-safe',
    description: '对通过 8 项防偷懒质检的 storyboard.json 执行 20 积木分段缓存渲染，输出 1080p BT.709 成片 MP4、无配乐干轨 WAV、2×2 关键帧质检拼图与同源交互动态课件 HTML。',
    isWrite: true
  },
  {
    id: 'read_pptx_deck',
    name: 'read_pptx',
    label: '读取 PPT 逐页结构',
    group: 'campus-safe',
    description: '解析项目内 .pptx 演示文稿的页序、标题、要点、双栏、表格与演讲者备注，兼容本平台制作与外部上传文件。'
  },
  {
    id: 'edit_pptx_deck',
    name: 'edit_pptx',
    label: '局部修改 PPT 指定页',
    group: 'campus-safe',
    description: '对项目内已有 .pptx 做精细局部修改（改指定页、插页、删页、重排或切换主题色），原样保留未改动页面，写前自动存版本快照。',
    isWrite: true
  },
  {
    id: 'patch_docx_section',
    name: 'patch_docx',
    label: '局部修改 Word 段落/章节',
    group: 'campus-safe',
    description: '对项目内已有 .docx 按块号、章节标题或关键词做无损局部改写，保留红头、页眉页脚、样式与其余表格，改前自动留存快照。',
    isWrite: true
  },
  {
    id: 'patch_xlsx_cells',
    name: 'patch_xlsx',
    label: '局部修改 Excel 单元格',
    group: 'campus-safe',
    description: '对项目内已有 .xlsx 按工作表与 A1 坐标无损修改单元格数值或公式，保留其余工作表、样式与公式，改前自动留存快照。',
    isWrite: true
  },
  {
    id: 'manage_task_checklist',
    name: 'checklist',
    label: '任务进度清单',
    group: 'campus-safe',
    description: '维护多步任务的阶段进度与人工停点确认项，防止长任务遗漏步骤。'
  },
  {
    id: 'search_knowledge_base',
    name: 'kb_search',
    label: '知识库混合检索',
    group: 'campus-safe',
    description: '检索当前空间已授权知识库与隔离文档引擎，返回带精确出处的原文片段。'
  },
  {
    id: 'read_knowledge_base_file',
    name: 'kb_read',
    label: '知识库精读原文',
    group: 'campus-safe',
    description: '按文档名/编号或关键词连续读取知识库文档的完整章节与相邻段落，避免长条文被切片截断。'
  },
  {
    id: 'query_campus_ontology',
    name: 'ontology_query',
    label: '专业本体与语义口径查询',
    group: 'campus-safe',
    description: '按当前用户专业权限实时查询内置/独立本体 Docker 的语义计算公式、本体关系网以及课程/岗位/标杆院校全量实例。'
  },
  {
    id: 'run_role_validator',
    name: 'validator',
    label: '高校规范质检脚本',
    group: 'campus-safe',
    description: '白名单执行人培/省厅7表/教案/课件/评审五类离线 Python 确定性校验脚本。'
  },
  {
    id: 'run_project_script',
    name: 'script',
    label: '项目计算与数据处理脚本',
    group: 'campus-safe',
    description: '在当前项目目录内静默运行受控 Node.js（内置 xlsx 库）或 Python 脚本，完成精确核算、跨表对账、PDF/表格深度解析与成品自检。'
  },
  {
    id: 'run_local_command',
    name: 'local_shell',
    label: '本机终端与系统排障（分级授权）',
    group: 'campus-safe',
    description: '仅桌面端开放：只读系统/网络/进程/Git 诊断与项目内构建测试自动静默执行；安装软件、结束进程、改系统配置或越出项目修改须经用户点击批准；永久拦截高危破坏命令。'
  },
  {
    id: 'load_skill_guide',
    name: 'skill_guide',
    label: '按需加载技能规范',
    group: 'campus-safe',
    description: '渐进式读取已启用技能的完整作业规程，避免一次性撑爆上下文。'
  },
  {
    id: 'delegate_to_bot',
    name: 'delegate',
    label: '委派其他助手执行',
    group: 'orchestration',
    description: '总协调者或获授权 Bot 将子任务精准派给专职助手异步执行并收回结果。'
  },
  {
    id: 'ask_clarification',
    name: 'clarify',
    label: '结构化澄清卡片',
    group: 'orchestration',
    description: '需求或职责模糊时，在对话内弹出可点选的澄清卡片确认关键选项后再推进。'
  },
  {
    id: 'list_workspace_resources',
    name: 'workspace_overview',
    label: '查看空间资源概览',
    group: 'orchestration',
    description: '只读盘点当前空间的全部助手、专家团模板、项目、知识库、定时任务与消息群聊。'
  },
  {
    id: 'create_or_update_bot',
    name: 'manage_bot',
    label: '新建或更新专职助手',
    group: 'orchestration',
    description: '在对话中直接创建带小猩猩形象的新助手（含私聊入口）或更新已有助手配置。',
    isWrite: true
  },
  {
    id: 'create_team_group',
    name: 'create_group',
    label: '组建多助手协作群',
    group: 'orchestration',
    description: '根据目标一键拉起多 Bot 工作群/专家团并实时刷新左侧消息列表。',
    isWrite: true
  },
  {
    id: 'manage_scheduled_task',
    name: 'scheduled_tasks',
    label: '管理空间定时任务',
    group: 'orchestration',
    description: '在对话中查看、新建、启停或删除定时任务并自动校验 Cron 周期。',
    isWrite: true
  },
  {
    id: 'search_personal_memory',
    name: 'search_memory',
    label: '查阅个人记忆页',
    group: 'orchestration',
    description: '检索用户个人长期记忆页完整正文与原话溯源，严格遵循个人记忆隐私开关。'
  },
  {
    id: 'save_personal_memory',
    name: 'save_memory',
    label: '记录或更新个人记忆',
    group: 'orchestration',
    description: '提炼并增量写入干净的个人记忆页（同步留存原话溯源与历史版本）。',
    isWrite: true
  },
  {
    id: 'save_bot_note',
    name: 'bot_note',
    label: '记录助手岗位备忘',
    group: 'orchestration',
    description: '将工作规矩（rule）、踩坑教训（lesson）或已确认业务背景（background）写入本助手专属岗位备忘，下次开工自动生效。'
  },
  {
    id: 'fetch_url',
    name: 'web_reader',
    label: '网页正文抓取',
    group: 'plugin',
    description: '抓取高校通知、政策公告与论文网页正文，内置内网地址拦截防护。'
  },
  {
    id: 'web_search',
    name: 'web_search',
    label: '联网实时检索',
    group: 'plugin',
    description: '检索全网高校政策、学术资讯与公开网页摘要并返回出处链接。'
  },
  {
    id: 'fetch_webpage',
    name: 'fetch_webpage',
    label: '联网读取网页正文',
    group: 'plugin',
    description: '抓取并清洗目标网页正文；遇到前端动态渲染页自动回退至浏览器完整渲染。'
  },
  {
    id: 'browser_navigate',
    name: 'browser_navigate',
    label: '浏览器打开网页',
    group: 'plugin',
    description: '在右侧边栏内嵌浏览器中打开目标网址并实时同步截图与交互元素清单。'
  },
  {
    id: 'browser_click',
    name: 'browser_click',
    label: '浏览器点击交互',
    group: 'plugin',
    description: '按元素文字、选择器或坐标点击内嵌浏览器页面按钮与链接，并回传最新画面。'
  },
  {
    id: 'browser_type',
    name: 'browser_type',
    label: '浏览器填表输入',
    group: 'plugin',
    description: '向内嵌浏览器指定输入框键入内容（可选自动回车提交）并同步最新页面状态。'
  },
  {
    id: 'browser_read_page',
    name: 'browser_read_page',
    label: '读取浏览器当前页',
    group: 'plugin',
    description: '读取右侧边栏内嵌浏览器当前打开页面的标题、网址、正文与交互控件。'
  },
  {
    id: 'format_academic_citation',
    name: 'citation',
    label: '国标学术引文排版',
    group: 'plugin',
    description: '按 GB/T 7714 / APA / MLA 自动规范化参考文献条目。'
  },
  {
    id: 'export_ics_calendar',
    name: 'ics_calendar',
    label: '导出课表日程 (.ics)',
    group: 'plugin',
    description: '将课程安排或教研会议生成通用日历文件写入项目。',
    isWrite: true
  },
  {
    id: 'generate_quiz_sheet',
    name: 'quiz_gen',
    label: '智能组卷与答案',
    group: 'plugin',
    description: '按章节与难度生成随堂测验卷与参考答案。',
    isWrite: true
  },
  {
    id: 'analyze_csv_table',
    name: 'table_stats',
    label: '表格统计与清洗',
    group: 'plugin',
    description: '对项目内 CSV/表格数据做列汇总、均值/极值统计与格式转换。'
  },
  {
    id: 'call_custom_connector',
    name: 'http_mcp',
    label: '自定义 HTTP 连接器',
    group: 'plugin',
    description: '对接校内教务、科研或自定义 HTTP MCP 扩展端点。'
  }
];

export function getRuntimeCapabilities(): RuntimeCapabilitiesDTO {
  const target = process.env.TELO_RUNTIME_TARGET === 'desktop' ? 'desktop' : 'web';
  return {
    target,
    localFolderMount: target === 'desktop',
    nativeOfficeOpen: target === 'desktop',
    localBashTool: target === 'desktop',
    officeExport: true,
    piNativeFileTools: [...PI_NATIVE_FILE_TOOLS]
  };
}

export interface HarnessBudgetConfig {
  maxTurns: number;
  timeoutMs: number;
  tokenBudget: number;
  maxConsecutiveToolErrors: number;
  maxToolOutputChars: number;
  contextCompactTriggerChars: number;
  delegationWallBudgetMs: number;
  contextPhaseCompactRatio: number;
  contextHardCompactRatio: number;
  contextHighWatermarkRatio: number;
}

export const DEFAULT_HARNESS_BUDGET: HarnessBudgetConfig = {
  maxTurns: 24,
  timeoutMs: 270_000,
  tokenBudget: 120_000,
  maxConsecutiveToolErrors: 3,
  maxToolOutputChars: 6000,
  contextCompactTriggerChars: 36_000,
  delegationWallBudgetMs: 540_000,
  contextPhaseCompactRatio: 0.5,
  contextHardCompactRatio: 0.72,
  contextHighWatermarkRatio: 0.85
};

export const PHASE_BOUNDARY_TOOLS = new Set([
  'delegate_to_bot',
  'export_office_document',
  'assemble_survey_report',
  'create_pptx_deck',
  'edit_pptx_deck',
  'extract_lesson_media',
  'render_microcourse',
  'patch_docx_section',
  'patch_xlsx_cells',
  'write_project_file',
  'run_role_validator',
  'run_project_script'
]);

export const PHASE_BOUNDARY_LABELS: Record<string, string> = {
  delegate_to_bot: '专职委派收回',
  export_office_document: 'Word/Excel 导出完成',
  assemble_survey_report: '调研终稿拼装与回填完成',
  create_pptx_deck: 'PPTX 生成完成',
  edit_pptx_deck: 'PPTX 改页完成',
  extract_lesson_media: '教案按小节拆图完成',
  render_microcourse: 'AI 动画微课成片渲染完成',
  patch_docx_section: 'Word 局部改稿完成',
  patch_xlsx_cells: 'Excel 局部改表完成',
  write_project_file: '阶段文件落盘',
  run_role_validator: '规范校验完成',
  run_project_script: '脚本核算完成'
};

const FINAL_DELIVERY_WRITE_TOOLS = new Set([
  'write_project_file',
  'edit_project_file',
  'assemble_survey_report',
  'export_office_document',
  'create_pptx_deck',
  'edit_pptx_deck',
  'extract_lesson_media',
  'render_microcourse'
]);

export class HarnessGuard {
  public readonly config: HarnessBudgetConfig;
  public turnsUsed = 0;
  public estimatedTokensUsed = 0;
  public lastTurnInputTokens = 0;
  public totalCacheReadTokens = 0;
  public totalCacheWriteTokens = 0;
  public toolPrunedCount = 0;
  public toolPrunedSavedChars = 0;
  public phaseBoundaryPending = false;
  public lastCompletedPhaseTool = '';
  public highWatermarkNotified = false;
  public readonly startedAtMs = Date.now();
  public phaseResets = 0;
  public readonly harnessEvents: string[] = [];
  private phaseAnchorMs = this.startedAtMs;
  private consecutiveErrorsByTool = new Map<string, number>();
  private deliveryGraceUsed = 0;
  private pausedMs = 0;
  private pauseDepth = 0;
  private pauseStartedAtMs: number | null = null;
  private delegationWallMs = 0;
  private delegationDepth = 0;
  private delegationStartedAtMs: number | null = null;

  constructor(overrides?: Partial<HarnessBudgetConfig>) {
    this.config = {
      ...DEFAULT_HARNESS_BUDGET,
      ...(overrides || {})
    };
    this.config.maxTurns = Math.max(2, Math.min(48, this.config.maxTurns));
  }

  public getElapsedActiveMs(nowMs = Date.now()): number {
    const inFlightPaused =
      this.pauseDepth > 0 && this.pauseStartedAtMs !== null
        ? Math.max(0, nowMs - this.pauseStartedAtMs)
        : 0;
    return Math.max(0, nowMs - this.phaseAnchorMs - this.pausedMs - inFlightPaused);
  }

  public resetPhaseBudget(phaseLabel: string, extraTurns = 8): void {
    const now = Date.now();
    this.phaseAnchorMs = now;
    this.pausedMs = 0;
    if (this.pauseDepth > 0) {
      this.pauseStartedAtMs = now;
    }
    this.highWatermarkNotified = false;
    this.phaseBoundaryPending = false;
    if (this.phaseResets < 3 && extraTurns > 0) {
      this.config.maxTurns = Math.min(48, Math.max(this.config.maxTurns, this.turnsUsed + extraTurns));
    }
    this.phaseResets += 1;
    const tag = String(phaseLabel || 'stage').trim().slice(0, 40) || 'stage';
    this.recordEvent(`phase_reset:${tag}`);
  }

  public pauseClock(): void {
    if (this.pauseDepth === 0) {
      this.pauseStartedAtMs = Date.now();
    }
    this.pauseDepth += 1;
  }

  public resumeClock(): void {
    if (this.pauseDepth <= 0) return;
    this.pauseDepth -= 1;
    if (this.pauseDepth === 0 && this.pauseStartedAtMs !== null) {
      this.pausedMs += Math.max(0, Date.now() - this.pauseStartedAtMs);
      this.pauseStartedAtMs = null;
    }
  }

  public async runPaused<T>(fn: () => Promise<T>): Promise<T> {
    this.pauseClock();
    try {
      return await fn();
    } finally {
      this.resumeClock();
    }
  }

  public getDelegationWallMs(nowMs = Date.now()): number {
    const inFlight =
      this.delegationDepth > 0 && this.delegationStartedAtMs !== null
        ? Math.max(0, nowMs - this.delegationStartedAtMs)
        : 0;
    return Math.max(0, this.delegationWallMs + inFlight);
  }

  public async runDelegationPaused<T>(fn: () => Promise<T>): Promise<T> {
    this.pauseClock();
    if (this.delegationDepth === 0) {
      this.delegationStartedAtMs = Date.now();
    }
    this.delegationDepth += 1;
    try {
      return await fn();
    } finally {
      this.delegationDepth = Math.max(0, this.delegationDepth - 1);
      if (this.delegationDepth === 0 && this.delegationStartedAtMs !== null) {
        this.delegationWallMs += Math.max(0, Date.now() - this.delegationStartedAtMs);
        this.delegationStartedAtMs = null;
      }
      this.resumeClock();
    }
  }

  public recordEvent(ev: string): void {
    if (!this.harnessEvents.includes(ev)) {
      this.harnessEvents.push(ev);
    }
  }

  public grantReworkGraceTurns(extraTurns = 6): void {
    if (extraTurns <= 0) return;
    this.config.maxTurns = Math.min(54, Math.max(this.config.maxTurns, this.turnsUsed + extraTurns));
    this.highWatermarkNotified = false;
    this.deliveryGraceUsed = 0;
    this.recordEvent('rework_grace_turns');
  }

  public getRemainingTurnsWarning(toolName: string): string | null {
    if (this.config.maxTurns < 8) return null;
    if (FINAL_DELIVERY_WRITE_TOOLS.has(toolName)) return null;
    const remaining = this.config.maxTurns - this.turnsUsed;
    if (remaining >= 1 && remaining <= 3) {
      return `\n[Harness 步数预警：当前仅剩 ${remaining} 步工具额度，请立刻停止继续读文件或检索，马上调用 write_project_file / assemble_survey_report 将已有成果落盘！]`;
    }
    return null;
  }

  public checkBeforeTool(toolName: string): { block: true; reason: string } | null {
    const elapsed = this.getElapsedActiveMs();
    if (elapsed > this.config.timeoutMs) {
      this.recordEvent('timeout_guard_triggered');
      return {
        block: true,
        reason: `本次任务已超出单次运行时限（${Math.round(this.config.timeoutMs / 1000)} 秒），请先汇总当前已完成进度与待继续事项。`
      };
    }
    if (this.turnsUsed >= this.config.maxTurns) {
      if (this.config.maxTurns >= 6 && FINAL_DELIVERY_WRITE_TOOLS.has(toolName) && this.deliveryGraceUsed < 3) {
        this.deliveryGraceUsed += 1;
        this.recordEvent('delivery_write_grace');
        return null;
      }
      this.recordEvent('max_turns_guard_triggered');
      return {
        block: true,
        reason: `本次执行已达到最大步数上限（${this.config.maxTurns} 步），请停止继续调用工具，整理现有成果并说明下一步建议。`
      };
    }
    if (this.estimatedTokensUsed > this.config.tokenBudget) {
      this.recordEvent('token_budget_guard_triggered');
      return {
        block: true,
        reason: `本次任务已接近单轮 Token 预算上限（${this.config.tokenBudget}），请直接总结现有结果。`
      };
    }
    const errCount = this.consecutiveErrorsByTool.get(toolName) || 0;
    if (errCount >= this.config.maxConsecutiveToolErrors) {
      this.recordEvent(`loop_breaker:${toolName}`);
      return {
        block: true,
        reason: `工具 ${toolName} 已连续失败 ${errCount} 次，Harness 已自动熔断以防死循环。请换用其他方法，或向用户说明具体卡点。`
      };
    }
    return null;
  }

  public recordToolOutcome(toolName: string, isError: boolean): void {
    if (isError) {
      this.consecutiveErrorsByTool.set(toolName, (this.consecutiveErrorsByTool.get(toolName) || 0) + 1);
    } else {
      this.consecutiveErrorsByTool.delete(toolName);
      if (PHASE_BOUNDARY_TOOLS.has(toolName)) {
        this.phaseBoundaryPending = true;
        this.lastCompletedPhaseTool = toolName;
      }
    }
  }

  public consumePhaseBoundary(): string | null {
    if (!this.phaseBoundaryPending) return null;
    this.phaseBoundaryPending = false;
    return this.lastCompletedPhaseTool || 'milestone';
  }

  public recordTurnUsage(
    promptTokens: number,
    completionTokens: number,
    opts?: { cacheReadTokens?: number; cacheWriteTokens?: number }
  ): void {
    this.turnsUsed += 1;
    const pTok = Math.max(0, Number(promptTokens) || 0);
    const cTok = Math.max(0, Number(completionTokens) || 0);
    const cacheRead = Math.max(0, Number(opts?.cacheReadTokens) || 0);
    const cacheWrite = Math.max(0, Number(opts?.cacheWriteTokens) || 0);
    this.estimatedTokensUsed += pTok + cTok;
    this.totalCacheReadTokens += cacheRead;
    this.totalCacheWriteTokens += cacheWrite;
    const turnOccupancy = pTok + cacheRead + cacheWrite;
    if (turnOccupancy > 0) {
      this.lastTurnInputTokens = turnOccupancy;
    }
  }

  public getContextOccupancyRatio(modelContextWindow?: number): number {
    if (
      this.lastTurnInputTokens <= 0 ||
      typeof modelContextWindow !== 'number' ||
      !Number.isFinite(modelContextWindow) ||
      modelContextWindow <= 0
    ) {
      return 0;
    }
    return this.lastTurnInputTokens / modelContextWindow;
  }

  public truncateToolText(raw: string, maxCharsOverride?: number): string {
    const limit =
      typeof maxCharsOverride === 'number' && Number.isFinite(maxCharsOverride) && maxCharsOverride > 0
        ? Math.max(this.config.maxToolOutputChars, Math.floor(maxCharsOverride))
        : this.config.maxToolOutputChars;
    if (raw.length <= limit) return raw;
    this.recordEvent('tool_output_truncated');
    const head = raw.slice(0, Math.floor(limit * 0.72));
    const tail = raw.slice(-Math.floor(limit * 0.2));
    return `${head}\n\n...（Harness 自动截断中间 ${raw.length - head.length - tail.length} 字符以保护上下文；如需细节请用 read_project_file 分段读取）...\n\n${tail}`;
  }
}

// ============================================================================
// Lightweight Extensible Lifecycle Hook Registry (DSH Plugin-Inspired)
// ============================================================================

export interface HarnessBeforeToolHookInput {
  toolName: string;
  args: unknown;
  sessionId: string;
  botSlug?: string;
}

export interface HarnessAfterToolHookInput {
  toolName: string;
  args: unknown;
  isError: boolean;
  sessionId: string;
  botSlug?: string;
}

export interface HarnessHookPlugin {
  name: string;
  beforeToolCall?: (
    input: HarnessBeforeToolHookInput
  ) => Promise<{ block: true; reason: string } | void> | { block: true; reason: string } | void;
  afterToolCall?: (input: HarnessAfterToolHookInput) => Promise<void> | void;
}

export class HarnessHookRegistry {
  private plugins: HarnessHookPlugin[] = [];

  register(plugin: HarnessHookPlugin): () => void {
    this.plugins = this.plugins.filter((p) => p.name !== plugin.name);
    this.plugins.push(plugin);
    return () => {
      this.plugins = this.plugins.filter((p) => p.name !== plugin.name);
    };
  }

  listNames(): string[] {
    return this.plugins.map((p) => p.name);
  }

  async runBeforeToolCall(input: HarnessBeforeToolHookInput): Promise<{ block: true; reason: string } | null> {
    for (const p of this.plugins) {
      if (!p.beforeToolCall) continue;
      const verdict = await p.beforeToolCall(input);
      if (verdict && verdict.block) return verdict;
    }
    return null;
  }

  async runAfterToolCall(input: HarnessAfterToolHookInput): Promise<void> {
    for (const p of this.plugins) {
      if (!p.afterToolCall) continue;
      await p.afterToolCall(input);
    }
  }
}

export const globalHarnessHooks = new HarnessHookRegistry();

export function resolveContextCompactTriggerChars(
  contextWindow?: number,
  fallbackChars = DEFAULT_HARNESS_BUDGET.contextCompactTriggerChars
): number {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return Math.max(28_000, Math.min(90_000, fallbackChars));
  }
  const scaled = Math.round(contextWindow * 0.55);
  return Math.max(28_000, Math.min(90_000, scaled));
}

export interface CompactDelegationDigestInput {
  botName: string;
  content: string;
  attachments: ChannelAttachmentDTO[];
  validatorReport?: string;
  reworkCount?: number;
  channelId?: string;
  channelName?: string;
  channelKind?: 'dm' | 'group';
  durationMs: number;
  modelUsed?: string;
  modelTier?: 'default' | 'fast' | 'strong';
  compact?: boolean;
  maxSummaryChars?: number;
}

export function buildCompactDelegationDigest(opts: CompactDelegationDigestInput): {
  text: string;
  compacted: boolean;
} {
  const clean = String(opts.content || '').trim();
  const maxSummaryChars = Math.max(240, Math.min(1800, opts.maxSummaryChars ?? 650));
  const shouldCompact =
    opts.compact !== undefined
      ? Boolean(opts.compact)
      : opts.attachments.length > 0 || clean.length > 1200;

  const durationText = opts.durationMs < 100 ? '<0.1s' : `${(opts.durationMs / 1000).toFixed(1)}s`;
  const tierLabel =
    opts.modelTier === 'fast'
      ? ' · 轻量快速档'
      : opts.modelTier === 'strong'
        ? ' · 强推理档'
        : '';
  const modelLabel = opts.modelUsed ? ` · ${opts.modelUsed}` : '';

  let bodyText = clean;
  let compacted = false;

  if (shouldCompact && clean.length > maxSummaryChars) {
    compacted = true;
    const lines = clean
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const pendingLines = lines.filter((l) =>
      /【待[^】]*】|待补充|待确认|待核实|待核验|待联网核验|待核查|缺失|未查到|缺口|风险|提醒|建议下一步|请确认/.test(l)
    );
    const pendingSet = new Set(pendingLines);
    const factLineRe =
      /(?:〔\d{4}〕\d+号|(?<!\d)\d-\d{2}-\d{2}-\d{2}(?:[SL/]+)?|\b\d{6}\b|[≥≤>=<]\s*\d+(?:\.\d+)?%|\d+\s*(?:学时|学分|万元|人\/班|家|所|个月|类)|1:\d+|GB\/T\s*\d+|实训室|核心|红线|结论|政策依据|国标核查|职业编码|岗位群|证书)/;
    const keyFactLines = lines.filter((l) => !pendingSet.has(l) && factLineRe.test(l));

    const maxPendingBlock = pendingLines.length > 0 ? 190 : 0;
    const maxFactBlock = keyFactLines.length > 0 ? 340 : 0;
    const headBudget = Math.max(150, maxSummaryChars - maxPendingBlock - Math.min(220, maxFactBlock));
    const head = clean.slice(0, headBudget).trimEnd();
    const keptFacts = keyFactLines
      .filter((l) => !head.includes(l.slice(0, 32)))
      .slice(0, 5)
      .map((l) => `- ${l.replace(/^[-•*]\s*/, '').slice(0, 140)}`);
    const factBlock =
      keptFacts.length > 0 ? `\n\n关键核实事实与指标：\n${keptFacts.join('\n')}` : '';
    const pendingBlock =
      pendingLines.length > 0
        ? `\n\n待确认/缺口要点：\n${pendingLines
            .slice(0, 4)
            .map((l) => `- ${l.replace(/^[-•*]\s*/, '').slice(0, 130)}`)
            .join('\n')}`
        : '';
    bodyText = `核心结论摘要（原文共 ${clean.length} 字，已保真瘦身回传以节省总管上下文）：\n${head}…${factBlock}${pendingBlock}`;
  }

  const attHint =
    opts.attachments.length > 0
      ? `\n\n交付文件：${opts.attachments.map((a) => a.name).join('、')}`
      : '';
  const reworkHint =
    (opts.reworkCount || 0) > 0
      ? '\n\n自动验收记录：首轮存在缺项，已自动打回补修并完成闭环。'
      : '';
  const valHint = opts.validatorReport ? `\n\n自动质检记录：${opts.validatorReport}` : '';
  const chanHint = opts.channelId
    ? `\n\n完整记录已同步至${opts.channelKind === 'group' ? '专家群' : '私聊'}「${opts.channelName || opts.botName}」（channelId: \`${opts.channelId}\`）`
    : '';
  const isIntermediateStageAttachment =
    opts.attachments.length > 0 &&
    opts.attachments.every(
      (a) => /^(?:[ABC]\d-|stage\d+_summary\.json|chart_)/i.test(a.name) || /\.(?:md|json|png)$/i.test(a.name)
    );
  const convergenceHint =
    opts.attachments.length > 0
      ? isIntermediateStageAttachment
        ? '\n\n（协作提示：该专家已落盘上述阶段附件；若为分批调研中间稿，请按规程汇总确认卡或继续委派下一环节/审核助手；若已全部完工则直接向用户整合交付。）'
        : '\n\n（交付提示：该专家已落盘上述成品文件；若已满足用户核心要求，请直接基于现有成果整合汇报，不要重复委派同一专家，也无需再转交其他助手做额外润色/复核。）'
      : '';

  return {
    text: `【${opts.botName} 已完成委派任务（耗时 ${durationText}${modelLabel}${tierLabel}）】\n${bodyText}${attHint}${reworkHint}${valHint}${chanHint}${convergenceHint}`,
    compacted
  };
}

export function buildRollingGroupSummary(
  prevSummary: string,
  userAsk: string,
  botName: string,
  botReply: string,
  filesTouched: string[]
): string {
  const prevLines = prevSummary
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-5);
  const cleanAsk = userAsk.replace(/\s+/g, ' ').trim().slice(0, 80);
  const firstReplyLine =
    botReply
      .split('\n')
      .map((l) => l.replace(/^#+\s*/, '').replace(/\*\*(.+?)\*\*/g, '$1').trim())
      .find((l) => l.length >= 6) || botReply.trim();
  const cleanReply = firstReplyLine
    .replace(/\s+/g, ' ')
    .replace(/[：:]+$/u, '')
    .slice(0, 90);
  const fileNote = filesTouched.length > 0 ? ` · 交付 ${filesTouched.slice(0, 3).join('、')}` : '';
  const entry = `${botName}｜${cleanAsk} → ${cleanReply}${fileNote}`;
  return [...prevLines, entry].slice(-6).join('\n').slice(0, 900);
}

const BINARY_VALIDATOR_EXTS = new Set(['.docx', '.xlsx', '.pptx', '.pdf', '.zip', '.png', '.jpg', '.jpeg']);

export function guardBinaryValidatorInput(
  validator: string,
  filePath: string
): { ok: true } | { ok: false; message: string } {
  const m = /(\.[a-z0-9]+)$/i.exec(String(filePath || '').trim());
  const ext = m ? m[1].toLowerCase() : '';
  if (validator === 'check_provincial_7tables') {
    if (!ext || ext === '.xlsx' || ext === '.xlsm' || ext === '.csv' || ext === '.json' || !BINARY_VALIDATOR_EXTS.has(ext)) {
      return { ok: true };
    }
    return {
      ok: false,
      message: `校验脚本 check_provincial_7tables.py 仅支持省厅导入表 .xlsx/.csv/.json 或项目目录，不支持二进制 ${ext}。`
    };
  }
  if (validator === 'storyboard_check') {
    if (ext === '.json') {
      return { ok: true };
    }
    return {
      ok: false,
      message: `校验脚本 storyboard_check 仅用于核验结构化微课分镜单（.json），不支持 ${ext || '非 JSON 文件'}。请传入项目内的 storyboard.json。`
    };
  }
  if (!ext || !BINARY_VALIDATOR_EXTS.has(ext)) {
    return { ok: true };
  }
  if (validator === 'deck_check' && ext === '.pptx') {
    return {
      ok: false,
      message:
        'deck_check.py 仅用于校验 Markdown 课件大纲文本；检查已生成的 .pptx 请直接调用 `read_pptx_deck` 核验页数、版式与字数密度，切勿重复把 .pptx 传入 run_role_validator。'
    };
  }
  return {
    ok: false,
    message: `校验脚本 ${validator}.py 仅接受纯文本文件（.md/.csv/.txt），不支持直接读取二进制 ${ext}。请改用 \`run_project_script\`（Node.js 读取 docx/xlsx）或先对项目内的 Markdown/CSV 源稿运行校验。`
  };
}

export function shouldAutoRunValidator(validatorName: string | null | undefined, fileName: string): boolean {
  if (!validatorName || !fileName) return false;
  if (validatorName === 'check_plan') {
    return /\.csv$/i.test(fileName);
  }
  if (validatorName === 'storyboard_check') {
    return /\.json$/i.test(fileName);
  }
  return /\.(md|csv|txt)$/i.test(fileName);
}

export function detectPhantomDeliveryClaim(opts: {
  bot?: BotDTO | null;
  replyContent: string;
  toolEvents: ToolEventDTO[];
  attachments: ChannelAttachmentDTO[];
}): string | null {
  const text = String(opts.replyContent || '').trim();
  if (!text || text.length < 24) return null;

  const calledDelegate = opts.toolEvents.some((t) => t.toolName === 'delegate_to_bot' && t.status === 'done');
  const calledFileWrite = opts.toolEvents.some(
    (t) =>
      t.status === 'done' &&
      [
        'write_project_file',
        'edit_project_file',
        'export_office_document',
        'assemble_survey_report',
        'create_pptx_deck',
        'edit_pptx_deck',
        'extract_lesson_media',
        'render_microcourse',
        'run_project_script'
      ].includes(t.toolName)
  );

  if (/\[系统回执[·・:：]\s*本轮实际已调用工具/.test(text)) {
    return '你刚才在正文里仿写了系统自动生成的 `[系统回执·本轮实际已调用工具：...]`，但本轮实际并未执行相应工具调用！严禁伪造工具回执或扮演执行结果。请立刻真实调用对应工具完成任务后再回复。';
  }

  if (
    opts.bot?.roleType === 'coordinator' &&
    !calledDelegate &&
    /(?:已派|已委派|并行派发|派出.{0,8}助手|两位助手都报告|三位助手都报告|交回了|收到产物|已逐页核验|演示助手交回|教研专家交回|文档助手交回|财务交回|法务交回|标书助手交回|科研专家交回|审核助手交回|表格助手交回|成长导师交回|已全部保存到项目目录|已全部写入项目目录|list_project_files\s*实测)/.test(
      text
    )
  ) {
    return '你刚才仅在文字中声称已委派专职助手并收到/核验了产物，但本轮实际并未调用 `delegate_to_bot` 工具！严禁口头扮演委派与验收过程。请立刻真实调用 `delegate_to_bot` 派活给对应专职助手并收回真实产物后再汇报。';
  }

  if (
    !calledFileWrite &&
    !calledDelegate &&
    opts.attachments.length === 0 &&
    (/(?:已生成|已导出|已落盘|已交付|已保存|已写入|已追加|已更新|全部保存|全部写入|交回了)[^\n。]{0,48}\.(?:pptx|docx|xlsx|md|markdown|json|csv|png|jpg|html|pdf)\b/i.test(
      text
    ) ||
      /\.(?:pptx|docx|xlsx|md|markdown|json|csv|png|jpg|html|pdf)\b[^\n]{0,48}(?:✅\s*(?:已保存|已写入|已落盘|已追加|已导出|已生成)|已保存到项目目录|已写入项目目录|已真实落盘)/i.test(
        text
      ))
  ) {
    return '你刚才在文字中声称已保存、写入或导出了项目文件（.md/.json/.docx/.xlsx/.pptx/.png 等），但本轮实际并未调用任何文件写入、导出或委派工具，项目目录中没有任何新产物！请立刻调用对应工具真实生成并落盘文件后再回复。';
  }

  return null;
}

/**
 * v0.20.1 Unified Tool Execution Policy Guard:
 * Single source of truth enforced in `beforeToolCall` so a tool hidden from a Bot's
 * exposed list or disallowed in `plan` mode can never be invoked even via hallucinated names.
 */
export function checkToolExecutionPolicy(opts: {
  toolName: string;
  exposedToolNames: ReadonlySet<string>;
  mode: RunMode;
  writeTools: ReadonlySet<string>;
}): { block: true; reason: string } | null {
  if (!opts.exposedToolNames.has(opts.toolName)) {
    return {
      block: true,
      reason: `工具「${opts.toolName}」未向当前助手或当前权限范围开放，已由统一策略层拦截执行。`
    };
  }
  if (opts.mode === 'plan' && opts.writeTools.has(opts.toolName)) {
    return {
      block: true,
      reason: '当前处于「规划」模式，写入类工具已由统一策略层拦截，请先与用户确认方案后再切回智能体模式。'
    };
  }
  return null;
}
