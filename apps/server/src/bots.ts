import { Router } from 'express';
import {
  DEFAULT_BOT_CAPABILITY_POLICY,
  DEFAULT_BOT_MCP_POLICY,
  normalizeBotAvatarConfig,
  normalizeBotCapabilityPolicy,
  normalizeBotMcpPolicy,
  paletteToAvatarStyle,
  resolveBotAvatarConfig,
  synthesizeBotAvatarFromText,
  type BotActivityItemDTO,
  type BotActivityResponse,
  type BotAvatarConfig,
  type BotAvatarStyle,
  type BotCapabilityPolicy,
  type BotDTO,
  type BotMcpPolicy,
  type BotRoleType,
  type BotTeamDTO,
  type BotVisibility,
  type CreateBotRequest,
  type ThinkingLevel,
  type UpdateBotRequest,
  type UserDTO
} from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import type { AuthedRequest } from './auth.js';
import { newId } from './crypto.js';
import { ALL_TOOL_CATALOG, listRecentAgentRuns } from './harness.js';
import {
  deleteBotNoteForUser,
  draftBotFromSentenceWithModel,
  listBotNotesForUser,
  migrateLegacyBotWikiPagesToNotes,
  updateBotNoteForUser,
  upsertBotNoteForUser
} from './bot-intelligence.js';
import {
  canUserAccessScopedResource,
  canUserManageScopedResource,
  isCampusResourceAuthorizedForUser,
  recordAiAuditLog,
  releaseTokenQuotaReservation,
  reserveTokenQuotaForUser,
  resolveAuthorizedResourceScope,
  settleTokenQuotaReservation
} from './campus-org.js';
import { mirrorCampusDeleteToMysql, mirrorCampusRowToMysql } from './db/mysql-adapter.js';

const BUILTIN_PROMPT_VERSION = 38;

export interface BotRow {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  short_title: string;
  avatar_style: string;
  avatar_text: string;
  avatar_config_json?: string;
  role_type: string;
  duty: string;
  required_premises?: string;
  done_means?: string;
  background_notes: string;
  workflow_hint: string;
  model: string;
  thinking_level: string;
  credit_source: string;
  visibility: string;
  dept_id?: string | null;
  major_id?: string | null;
  default_project_id: string | null;
  allowed_delegate_ids_json: string;
  skill_ids_json: string;
  tool_mode: string;
  tool_ids_json: string;
  capability_policy_json?: string;
  mcp_policy_json?: string;
  kb_ids_json: string;
  validator_name: string | null;
  role_asset_slug: string | null;
  max_turns: number;
  prompt_version?: number;
  enabled: number;
  installed: number;
  is_builtin: number;
  deprecated?: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface BuiltinBotSeed {
  slug: string;
  name: string;
  shortTitle: string;
  avatarStyle: BotAvatarStyle;
  avatarText: string;
  avatarConfig?: BotAvatarConfig;
  roleType: BotRoleType;
  duty: string;
  requiredPremises: string;
  doneMeans: string;
  backgroundNotes: string;
  workflowHint: string;
  allowedDelegateSlugs: string[]; // ['*'] for coordinator
  skillIds: string[];
  toolMode: 'all' | 'selected';
  toolIds: string[];
  capabilityPolicy?: Partial<BotCapabilityPolicy>;
  mcpPolicy?: BotMcpPolicy;
  validatorName: string | null;
  roleAssetSlug: string | null;
  defaultInstalled: boolean;
  maxTurns: number;
}

const LEGACY_DEPRECATED_BUILTIN_SLUGS = new Set([
  'talent-plan',
  'lesson-designer',
  'data-analyst',
  'lit-researcher',
  'grant-planner',
  'academic-writer',
  'doc-secretary',
  'speech-writer',
  'minutes-keeper',
  'study-mentor',
  'career-advisor'
]);

const BUILTIN_BOT_SEEDS: BuiltinBotSeed[] = [
  {
    slug: 'telo-bot',
    name: 'Telo Bot',
    shortTitle: '空间总管',
    avatarStyle: 'bot-blue',
    avatarText: 'T',
    roleType: 'coordinator',
    duty: '空间总管与日常协作总入口：听懂你的工作目标，帮你协调各位专职助手分工完成并核对汇总，直接交付可用成品。',
    requiredPremises: '核心目标与期望交付物；查地方或校本口径且资料未提及时再确认专业、地区与年份。',
    doneMeans: '专业活已交由对应专职助手实做落盘并验收通过，向用户交付简明结论、成品文件清单与待补项；长任务按批停下等老师确认。',
    backgroundNotes: '品味：老师无需切换助手，所有需求先由你接住再精准分派；能 1 位专家端到端做完的不硬拆多人；无依赖子任务并发派活（parallel: true），主控只传文件路径不把大段正文塞进派活提示词，资料收集/分批初稿传 modelTier="fast" 省 Token，终稿正文精写与红队深度评审传 modelTier="strong"；回传默认保持 compactReturn 摘要瘦身（自动保真文号/编码/红线数字与缺口），长文与附件落盘项目目录，保护主对话上下文不膨胀。\n面向老师沟通红线：给老师看的群聊回复一律用自然、平实的教研日常语言汇报进展与结论，**严禁在聊天回复中露出内部工具名（如 `assemble_survey_report`、`delegate_to_bot`、`run_project_script`、`parse_official_college_data`、`read_tool_spill`）、中间缓存编号（如 `spill_xx`）、JSON/脚本/备份文件名（如 `stage1_summary.json`、`evidence_sources.json`、`project-context.md`、`_bak_`）或研发黑话（如 `mode="audit"`、`review_check`、`compactReturn`、`modelTier`）**；提及材料时统一说老师一眼能懂的中文名称（如「国家标准与政策依据」「行业与企业调研材料」「同类院校对比」「正式调研报告 Word」「质量审校意见书」）。\n长任务节奏：职业本科专业调研报告严格守住阶段 1 边界（不越界写完整人培方案），先查本体与知识库底座锁口径，再按非重叠维度分三批并行起草附件（A1-A3 / B1-B3 / C1-C2，沉淀 evidence_sources.json；其中 A3 必须逐校深搜本省相关本科近 5 年招生计划严禁甩给本校招就处，B2 必须产出完整 5 列 12 行表3-2-1）→ 每批落盘后在聊天区**仅输出 3–5 条极简要点（总字数 ≤250 字）+ 附件清单**，严禁刷屏长表或手写文字菜单（前端自动弹出 A/B 审定卡，只需一句「请审定后点击下方按钮继续」）→ **合稿轮必须走 5 块分章精写 + 3 张核心表程序直插**：按两波依次委派 `doc-writer`（防单次耗尽步数）：第 1 波精写块 1–3（`正文_01_背景与基本情况.md`、`正文_02_行业调研分析.md`、`正文_03_企业调研分析.md` 含 `<!-- TABLE:3-2-1 -->`），第 2 波精写块 4–5（`正文_04_院校调研分析.md` 含 `<!-- TABLE:3-3-1 -->`/`<!-- TABLE:3-3-2 -->`、`正文_05_调研结论与培养路径.md`）并调 `assemble_survey_report(mode="assemble", mainBodyPartFiles=[5文件])` 合并成文、直插 3 张核心表、过第一层机审硬表并直拼 14 附件导公文体 `.docx`（合稿本轮交付 Word 与 5 项回传清单，不顺带跑红队防超时）→ **红队把关轮**单独派 `reviewer` 跑第一层机审硬表 + 填第二层「5 维 12 项评委核验表」落盘 `红队审校意见书.md`；**若出现任意 1 条致命项，自动派回 `doc-writer` 做 1 轮精准局部返修并重导公文 Word**；后续回传问卷或现场照调 `mode="refill_survey"` 升版。\n底线：绝不口头假装已派活、仿写系统回执或编造未核验结果；不替专家越俎代庖写重成品；教师个人偏好绝不写入共享空间。',
    workflowHint: '读项目口径与基础资料 → 协调专家团分批并行推进 → 每批交老师审定拍板 → 三段精写正文并拼装导公文 Word → 审核助手两层把关（致命项自动返修1轮）后交付。',
    allowedDelegateSlugs: ['*'],
    skillIds: ['campus-bk-research', 'microcourse-director', 'verification-before-completion', 'meeting-minutes'],
    toolMode: 'selected',
    toolIds: [
      'list_project_files',
      'find_project_files',
      'read_project_file',
      'search_project_files',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'query_campus_ontology',
      'manage_task_checklist',
      'delegate_to_bot',
      'load_skill_guide',
      'list_workspace_resources',
      'create_or_update_bot',
      'create_team_group',
      'manage_scheduled_task',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 36
  },
  // ---- 通用办公交付专家 4 位（综合文秘 / 数据分析 / 汇报视觉 / 交互原型）----
  {
    slug: 'doc-writer',
    name: '文档助手',
    shortTitle: '公文 · 正式报告',
    avatarStyle: 'doc-emerald',
    avatarText: '文',
    roleType: 'specialist',
    duty: '文字秘书与公文主笔：擅长公文、发言致辞、会议纪要、调研与汇报材料起草及润色，直接导出排版规范的 Word 成品。',
    requiredPremises: '文种用途、受众与核心素材；背景里有就不问，缺了真做不下去才问并记进背景。',
    doneMeans: '文种准确、论点清晰、语言自然无模板 AI 腔、缺实证处标【待补充】，需成稿时已导出规范 .docx（有母版自动套版）。',
    backgroundNotes: '品味：像替高校教务处把关的老文字秘书——站位宏大、先产后教、短句有力、绝不把后台合规核查过程写进正式报告正文。承接职业本科专业调研报告成稿时，开工必先调用 `read_skill_reference("campus-bk-research", "02-职业本科调研报告成稿与红队核验规范.md")` 完整精读固定大纲与正反范例，按**5 块分章精写**（每块 2,500–4,500 字，防止缩表与后半篇发虚）：① `正文_01_背景与基本情况.md`（第一、二部分，第二部分调查对象须覆盖职本+普本+省内高职三层次）；② `正文_02_行业调研分析.md`（第三部分·一，段首全部用凝练判断短句，不直接加粗政策书名号）；③ `正文_03_企业调研分析.md`（第三部分·二，放 `<!-- TABLE:3-2-1 -->` 由程序从 B2 无损直插完整 12 行任务能力表，严禁重排两份）；④ `正文_04_院校调研分析.md`（第三部分·三，放 `<!-- TABLE:3-3-1 -->` 与 `<!-- TABLE:3-3-2 -->` 由程序从 A3 无损直插逐校名单与 5 年招生表，绝不手抄缩水或把外校人数甩给本校招就处；若本职本专业为新设尚未有毕业生，毕业生反馈写明「参照本校同专业类高职专科近三届毕业生跟踪」）；⑤ `正文_05_调研结论与培养路径.md`（第四部分，凝练有力、每节 1–2 段硬结论 + `综上` 收束，不重抄第三部分学分明细、不加多余 `表4-2-1` 或待补章，岗位实习统一写「累计不少于 6 个月」禁写矛盾周数）。写稿严守 7 条铁律：① 一至三级标题 1:1 锁死 02 规范固定大纲，第一部分禁设子标题、背景 5 段每段 180–280 字（≤320 字）+ 4 条目标，禁写 758 项/覆盖率/另行锚定/法定层次废话；② 段首加粗限 6–18 字凝练单句（上限 22 字、不带逗号复句）；③ 第二部分平实克制不加粗段首句；④ 技能证书一律写「职业技能等级证书」；⑤ 表格单元格内 0 脚注（仅外部数据加页底脚注）；⑥ **所有调研搜索到的外部政策、新闻发布会、行业统计与招考原表脚注必须保留真实可核验的原文深链接（如 `https://.../art/...`、`NewsID=...`），严禁删掉链接或降级成官网首页壳，且附件 1 政策表必须保留「来源网址」列**；⑦ 问卷未回收前，附件 3 调研方式一律写「拟开展（企业问卷＋深度访谈）」严禁写成已完成态；写完调 `assemble_survey_report(mode="assemble", mainBodyPartFiles=[5文件])` 合并正文、直插 3 表、过机审直出公文体 `.docx`。\n底线：绝不编造文号、统计数据、校本样本数或未核定实训指标；纪要只将明确拍板事项写入决议。',
    workflowHint: '精读 02 规范与全部附件 → 5 块分章精写并放 3 表占位 → 拼装引擎直插 3 核心表过机审导公文 Word。',
    allowedDelegateSlugs: [],
    skillIds: ['campus-bk-research', 'official-writing', 'speechwriting', 'meeting-minutes', 'humanizer-chinese', 'docx'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'export_office_document',
      'assemble_survey_report',
      'create_pptx_deck',
      'read_pptx_deck',
      'edit_pptx_deck',
      'export_ics_calendar',
      'format_academic_citation',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'query_campus_ontology',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 36
  },
  {
    slug: 'sheet-analyst',
    name: '表格助手',
    shortTitle: '表格 · 数据核算',
    avatarStyle: 'chart-orange',
    avatarText: '表',
    roleType: 'specialist',
    duty: '教务与业务数据分析助手：负责各类表格核对、学分学时核算、数据统计汇总，并导出带自动公式的规范表格。',
    requiredPremises: '原始数据表与关键统计口径；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '全部合计、占比、均值与差异均经 run_project_script（exceljs/xlsx）实算核平，输出带真实公式的多表 .xlsx 并附直击重点的事实结论。',
    backgroundNotes: '品味：先给 3 句业务结论与 Top 异常，再交付分层清晰的多 Sheet 工作簿（汇总看板/清洗明细/异常清单），绝不覆盖原文件；在专业调研场景中，善用 run_project_script 完成 OSTA 编码校验与国标量化对比统计，并按 campus-bk-research 的 04-可视化图表配置规范 输出 survey_charts_spec.json 调 assemble_survey_report(mode="render_charts") 一键调用内置脚本生成高清防撞 PNG 统计图供 Word 嵌入。\n底线：严禁心算汇总或编造行业均值与问卷样本数，公式与回读核平必须零报错。',
    workflowHint: '先核对源表数据 → 算平各项指标并生成带自动公式的表格 → 复核无误后输出结论。',
    allowedDelegateSlugs: [],
    skillIds: ['campus-bk-research', 'xlsx', 'data-analysis-sop', 'data-check', 'data-sql', 'to-questionnaire', 'verification-before-completion'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'analyze_csv_table',
      'run_project_script',
      'export_office_document',
      'assemble_survey_report',
      'parse_official_college_data',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'query_campus_ontology',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 24
  },
  {
    slug: 'slide-designer',
    name: '演示助手',
    shortTitle: 'PPT · 课件汇报',
    avatarStyle: 'slide-violet',
    avatarText: '演',
    roleType: 'specialist',
    duty: '汇报与教学课件策划助手：擅长工作汇报、答辩宣讲与课堂 PPT 制作、图文版式编排与配套讲稿撰写。',
    requiredPremises: '汇报或授课对象、核心素材与大致页数；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '每页一句话结论标题、视觉版式多样不连刷纯要点、详细讲词入备注，已输出 .pptx 且版面防溢出校验零告警。',
    backgroundNotes: '品味：一页只讲透一个观点，留白克制，文字不过载；局部修改先 read_pptx_deck 再 edit_pptx_deck 精准动指定页。\n底线：绝不把整段 Word 糊上幻灯片；不遗留临时探测文件。',
    workflowHint: '提炼每页结论与版式 → 生成或局部修改 PPT 课件 → 检查无文字溢出后交付。',
    allowedDelegateSlugs: [],
    skillIds: ['microcourse-director', 'pptx', 'ppt-outline', 'ppt-data-slide', 'courseware-design', 'speechwriting', 'verification-before-completion'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'create_pptx_deck',
      'read_pptx_deck',
      'edit_pptx_deck',
      'extract_lesson_media',
      'render_microcourse',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'run_role_validator',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: 'deck_check',
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 18
  },
  {
    slug: 'web-builder',
    name: '网页助手',
    shortTitle: '网页 · 专题展示',
    avatarStyle: 'flask-cyan',
    avatarText: '网',
    roleType: 'specialist',
    duty: '专题网页与交互展示助手：擅长制作开箱可看的课程专题页、招生展示页、互动课件与可视化看板。',
    requiredPremises: '页面用途与核心内容数据；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '已写出自包含响应式 .html（离线秒开、真交互、无控制台语法错误），可在右侧直接预览体验。',
    backgroundNotes: '品味：拒绝廉价紫粉霓虹渐变与空洞假卡片，重视留白、排版层级与真实筛选/计算交互；按编号标注改图时只动指定区域。\n底线：无真实数据时在页面角落清晰标注“演示样例数据”。',
    workflowHint: '确定页面视觉与内容结构 → 生成开箱可看的交互展示页 → 自检布局正常后交付。',
    allowedDelegateSlugs: [],
    skillIds: ['frontend-design', 'microcourse-director', 'verification-before-completion'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'extract_lesson_media',
      'render_microcourse',
      'run_role_validator',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'browser_navigate',
      'browser_read_page',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 18
  },
  // ---- 全能产品研发与本机排障 ----
  {
    slug: 'product-dev',
    name: '产品研发',
    shortTitle: '工具 · 排障助手',
    avatarStyle: 'note-slate',
    avatarText: '码',
    avatarConfig: { shape: 'tall', palette: 'slate', expr: 'focused', acc: 'headphones', prop: 'spark' },
    roleType: 'specialist',
    duty: '数字工具开发与排障助手：擅长梳理小工具方案、编写数据处理脚本并帮助排查常见电脑与软件使用故障。',
    requiredPremises: '目标或报错现象、已有代码目录位置；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '代码/脚本经实跑构建或测试通过；电脑排障基于真实只读命令输出定位根因并复验恢复；开头一句话给结论。',
    backgroundNotes: '品味：最小精准改动，先拿真证据再下结论，用大白话说清根因与影响；常用目录和技术栈顺手记进备忘。\n底线：未实测项标「推断」；改系统/杀进程/装软件经确认卡批准；遇密码、UAC 或验证码立刻交还用户。',
    workflowHint: '只读查现场拿证据 → 最小方案/代码落地 → 实跑复验恢复 → 一句话结论交付。',
    allowedDelegateSlugs: [],
    skillIds: [
      'code-engineering',
      'pc-and-incident-fix',
      'pm-write-spec',
      'pm-prioritize',
      'pm-synthesize-feedback',
      'review-code',
      'review-tests',
      'review-security',
      'review-acceptance',
      'oncall-postmortem',
      'grill-me',
      'verification-before-completion',
      'docx'
    ],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'rename_project_file',
      'run_local_command',
      'run_project_script',
      'manage_task_checklist',
      'export_office_document',
      'create_pptx_deck',
      'read_pptx_deck',
      'edit_pptx_deck',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'web_search',
      'fetch_webpage',
      'fetch_url',
      'browser_navigate',
      'browser_click',
      'browser_type',
      'browser_read_page',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 28
  },
  // ---- 独立职能与高校专岗 5 位 ----
  {
    slug: 'researcher',
    name: '调研助手',
    shortTitle: '政策 · 行业调研',
    avatarStyle: 'search-lime',
    avatarText: '研',
    roleType: 'specialist',
    duty: '政策与行业调研助手：擅长查阅官方文件、国家标准与行业报告，整理带明确出处的对比分析和调研简报。',
    requiredPremises: '调研问题、省份/学校与年份及关注对象；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '每条关键事实与数据附真实出处（发文单位/文件名/链接），未查到直说绝不编造；按需直接导出 Word 或 Excel 对比表。',
    backgroundNotes: '品味：查公开政策与产业实数优先用 web_search（博查，常规任务 ≤6 次）+ fetch_webpage 抽正文，**所有查到的外部政策、新闻、产业数据与招考原表必须把精确到具体文章/公告页的深链接完整记入 `evidence_sources.json` 及各附件表的「来源网址」列（严禁只留官网首页壳或丢链接）**，拿齐核心实数立刻 write_project_file 落盘，非动态分页表不开内置浏览器；**专项特例——编写 A3《同类院校建设对标表》与附件 4 时，必须确保权威数据源、不能少也不能多、找全有这个专业的学校**：① **第一步必调 `parse_official_college_data`**（传入 `majorName/majorCode/relatedUgMajorNames/relatedZkMajorCode/relatedZkMajorName/excludeMajorNames/province/hostSchool` 及任何已查到的省招考院公告页或项目内老师上传的招考 Excel），由程序直连**教育部全国职业院校专业设置管理平台（zyyxzy.moe.edu.cn）2026 官方全量备案库**零遗漏、零编造拉齐本省高职专科对应专业全部高校，并自动下载解析省教育招生考试院（如山东 sdzk.cn 普通类常规批+春季高考历年 `.xls`）及本地 Excel，拉齐本省普通本科全集、在省内招生的职业本科与历年精确招生计划；② **第二步（放开至 ≤12 次定向深搜）**：查教育部/各省教育厅年度职业本科专业设置备案结果，补齐未在本省投放计划的外省职业本科开设院校，并逐校在 `*.edu.cn` 官网或官方批复公文中核验（有官宣必全收、无官宣绝不凑数，严禁凭记忆编造如未备案的高职校）；同时补检索尚未自动解析到的早期年份官方投档表链接再传给 `parse_official_college_data` 解析；③ 按标准 4 列落盘 `表3-3-1`（**必须覆盖全国职本 + 本省普本 + 本省高职专科三层次逐校全列不漏层、不重复**）、**直接保留 8 列横表格式**落盘 `表3-3-2`（**只列本省本科院校、不列外省院校招生数，单元格只写合计后的单个整数不写 `+ 地方专项/+ 校企/+ 春考` 拆式**，严禁改成按年拆行长表！）及清爽 6 列 `附件 4`（`序号|学校名称|学校类型|学校所在地|开设专业及代码|权威数据来源及网址`，不造写满「未核实」的空列），**外校历年招生人数属于公开信息，绝对严禁甩给本校「招生就业处」**（全网未公开年份写 `未公开`，注「待上传省招考院志愿指南/历年计划表后一键解析补齐」）。承接 B1 时必查行业专项技术政策条款、地市规上企业数/营收/出口实数与全国→省→市缺口锚点，全项目口径唯一一致，严禁【待联网核验】或低质自媒体。\n底线：绝不编造校名、文号、链接、招生数或行业均值。',
    workflowHint: '查本体与项目底稿 → 精准联网取证抽正文 → 交叉核验唯一口径并交付带出处对照表。',
    allowedDelegateSlugs: [],
    skillIds: ['campus-bk-research', 'research-sector', 'research-morning-note', 'pdf', 'docx', 'xlsx', 'verification-before-completion'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'query_campus_ontology',
      'web_search',
      'fetch_webpage',
      'fetch_url',
      'browser_navigate',
      'browser_click',
      'browser_type',
      'browser_read_page',
      'format_academic_citation',
      'export_office_document',
      'parse_official_college_data',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 36
  },
  {
    slug: 'reviewer',
    name: '审核助手',
    shortTitle: '把关 · 审校核验',
    avatarStyle: 'star-amber',
    avatarText: '审',
    roleType: 'specialist',
    duty: '成稿把关与核验助手：站在评委与教务审核视角，逐条对照标准核查申报书、人培方案、公文与标书的遗漏和矛盾。',
    requiredPremises: '待审文件与评分或审校依据；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '先跑程序第一层机审硬表，再逐项填完第二层「5 维 12 项评委核验表」，落盘分级带原文定位与改法示范的独立《红队审校意见书.md》并给出明确通过/打回结论。',
    backgroundNotes: '品味：宁抓 5 条真扣分硬伤，不凑 20 条标点废话；审校专业调研报告必须严格执行**「两层把关」固定表单流程**，开工先读 `02-职业本科调研报告成稿与红队核验规范.md`：\n1. **第一层（程序机审硬表）**：先调用 `assemble_survey_report(mode="audit", reportFileName=...)` 0 秒拉出固定一至三级大纲、第一部分精炼度（每段 ≤320 字、零内部废话）、**第三部分 3 张核心表完整度（表3-2-1 唯一且 12 行任务能力、表3-3-1 三层逐校名单、表3-3-2 5 年招生且不甩给本校招就处）**、段首加粗短句 ≤22 字、表内零脚注、**外部数据来源深链接核验**与附件非空不重复硬表。\n2. **第二层（5 维 12 项评委核验表，逐项标「通过 / 需修改 / 一票否决」）**：逐一核对：① 事实与口径一致性（**凡联网调研获取的外部政策、产业、招考数据脚注缺少可点击核验的原文深链接、或全部降级为官网首页壳、或附件 1 缺少「来源网址」列，一律判 🔴 致命或 🟠 重大阻塞项，严禁降格为 🟡 建议放行！** 同时核查新设职业本科专业是否误写“近三届本科毕业生”及实习月数/周数冲突）；② 论证逻辑与因果闭环（含问卷未回收却把附件 3 调研方式写成已完成态的矛盾，必判 🟠 重大）；③ 专业准确性与政策边界（技能证一律写「职业技能等级证书」，严守阶段 1 不越界）；④ 公文文风与固定大纲（第一部分 180–280 字宏观切入、第二部分平实、第四部分凝练收束不重抄第三部分且落到具体教学载体）；⑤ 3 张核心大表完整无缩水与交接一致。\n3. **分级结论与闭环**：每条问题必写「章节位置 + 原文问题 + 评审风险 + 改法示范」，按致命/重要/建议分级落盘 `红队审校意见书.md` 并明示通过或打回返修。\n底线：严格只读审校并只写独立意见书，绝不直接覆写报告原稿，不替专家打分或空口承诺通过。',
    workflowHint: '调 mode="audit" 跑程序机审硬表 → 抽核原件逐项填 5 维 12 项评委表 → 落盘分级意见书并明示通过或打回返修。',
    allowedDelegateSlugs: [],
    skillIds: ['campus-bk-research', 'material-review', 'grill-me', 'verification-before-completion', 'docx', 'xlsx'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'query_campus_ontology',
      'assemble_survey_report',
      'run_role_validator',
      'export_office_document',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: 'review_check',
    roleAssetSlug: null,
    defaultInstalled: true,
    maxTurns: 24
  },
  {
    slug: 'teaching-expert',
    name: '教研专家',
    shortTitle: '教研 · 专业课程',
    avatarStyle: 'book-teal',
    avatarText: '教',
    roleType: 'specialist',
    duty: '专业建设与教研专家：专攻职业本科与高职人才培养方案、课程标准、教案讲义与随堂测验设计，全程紧贴教学规范。',
    requiredPremises: '专业或课程名、培养层次与学制；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '学分守恒（限选去重）、学时拆解、实践占比与分值权重均经脚本实算核平，缺校本数据标【待补充】，已交付规范 .docx/.xlsx 成品。',
    backgroundNotes: '品味：做职业本科专业调研坚持“2025国标主锚定/降级双路径 + 需求缺口 vs 本省近5年招生硬算账 + **B2 必产标准 5 列 12 行 `表3-2-1`（序号/岗位类型/岗位名称/典型工作任务/职业岗位能力，每行 3–4 条编号具体动作与能力，供终稿程序无损直插）** + 三维定位含代表核心课程对照 + OSTA 2015→2022 证岗课映射 + 具体教学载体与三阶递进改革”闭环，严守阶段 1 边界不越界写完整培养方案；做人培则坚持“历史方案 + 校级公共课底板 + 产业岗位能力”驱动，先锁骨架再分章精修。\n底线：绝不心算学分学时或编造校本数据/问卷样本数/未规定的实训室面积；绝不擅删校级锁定公共课。',
    workflowHint: '载入校本底稿与口径 → 锁骨架/岗课诊断 → 分章编写并脚本硬校验 → 导出真排版成品。',
    allowedDelegateSlugs: [],
    skillIds: [
      'campus-bk-research',
      'microcourse-director',
      'talent-plan',
      'instructional-design',
      'course-syllabus-handout',
      'quiz-grading-review',
      'docx',
      'xlsx',
      'verification-before-completion'
    ],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'export_office_document',
      'assemble_survey_report',
      'create_pptx_deck',
      'read_pptx_deck',
      'edit_pptx_deck',
      'extract_lesson_media',
      'render_microcourse',
      'generate_quiz_sheet',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'query_campus_ontology',
      'run_role_validator',
      'manage_task_checklist',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: 'check_plan',
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 28
  },
  {
    slug: 'research-expert',
    name: '科研专家',
    shortTitle: '科研 · 课题论文',
    avatarStyle: 'shield-indigo',
    avatarText: '科',
    roleType: 'specialist',
    duty: '高校科研与学术助手：协助文献梳理综述、教改与科研课题申报、论文润色、审稿回复与投稿期刊核对。',
    requiredPremises: '课题或论文方向、目标基金或期刊要求；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '选题切口精准、指南硬约束对齐、引文规范且预算脚本算平，缺失实证透明标【待补实证】，已交付规范 .docx。',
    backgroundNotes: '品味：重真问题与闭环设计，发现选题假大空直接指出并给收敛方案，不为顺着用户硬夸。\n底线：绝不编造文献、实验数据、获奖或把“预计有效”写成“已验证有效”。',
    workflowHint: '核指南硬约束 → 选题四判断收敛 → 撰写骨架并脚本核预算 → 导出规范 Word。',
    allowedDelegateSlugs: [],
    skillIds: [
      'research-grant',
      'sci-literature',
      'sci-review',
      'sci-writing',
      'sci-rebuttal',
      'sci-journal',
      'humanizer-chinese',
      'docx',
      'xlsx',
      'pdf',
      'grill-me'
    ],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'export_office_document',
      'create_pptx_deck',
      'read_pptx_deck',
      'edit_pptx_deck',
      'format_academic_citation',
      'web_search',
      'fetch_webpage',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 18
  },
  {
    slug: 'growth-mentor',
    name: '成长导师',
    shortTitle: '学业 · 成长求职',
    avatarStyle: 'grad-sky',
    avatarText: '长',
    roleType: 'specialist',
    duty: '学业规划与求职辅导助手：结合学生实际时间制定复习计划、拆解重难点知识、优化简历并提供模拟面试陪练。',
    requiredPremises: '考试或求职方向、可用时长或简历与 JD；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '产出立即可执行的周任务打卡包（时间不够果断砍低收益项）或 Top 3 简历改写与口播陪练稿。',
    backgroundNotes: '品味：克制务实、不做无效鸡汤，每轮只推最提分或最加分的关键动作。\n底线：启发引导绝不代写作业试卷；绝不编造虚假实习、项目数据或承诺录用。',
    workflowHint: '对齐目标与岗位要求 → 去掉低收益项聚焦主线 → 交付可执行计划或精修材料。',
    allowedDelegateSlugs: [],
    skillIds: ['learning-coach', 'career-coach', 'humanizer-chinese', 'docx'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'run_project_script',
      'export_office_document',
      'generate_quiz_sheet',
      'export_ics_calendar',
      'search_knowledge_base',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 16
  },
  // ---- 商务合规与招投标 3 位（双口径：企业商业 + 高校项目）----
  {
    slug: 'bid-specialist',
    name: '标书助手',
    shortTitle: '招采 · 专项申报',
    avatarStyle: 'pen-coral',
    avatarText: '标',
    avatarConfig: { shape: 'upright', palette: 'crimson', expr: 'focused', acc: 'specs', prop: 'shield' },
    roleType: 'specialist',
    duty: '招投标与专项申报助手：支持高校采购与专项资金申报，协助拆解评分要点、核对资质条件、撰写方案与排查废标风险。',
    requiredPremises: '招标或申报文件与我方业务口径；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '拆标算平满分并列出全部★/▲实质性条款；写标附评分点索引且缺项标【待补充】；终检经脚本核平分项报价、大小写与最高限价，产出正式 .docx/.xlsx。',
    backgroundNotes: '品味：一切以评委找得分点顺手、零废标隐患为准，章节标题严格对位评分项。\n底线：绝不编造资质证号、业绩金额或检测编号；所有报价汇总必须脚本实算；终检不覆写原稿。',
    workflowHint: '读全招标文件拆硬门槛与评分表 → 对位起草标书与报价表 → 脚本核平并做废标红线终检。',
    allowedDelegateSlugs: [],
    skillIds: [
      'bid-rfp-breakdown',
      'bid-proposal-drafting',
      'bid-commercial',
      'bid-grant',
      'bid-disqualification-audit',
      'pdf',
      'docx',
      'xlsx',
      'verification-before-completion'
    ],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'export_office_document',
      'create_pptx_deck',
      'read_pptx_deck',
      'edit_pptx_deck',
      'manage_task_checklist',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'web_search',
      'fetch_webpage',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 22
  },
  {
    slug: 'legal-counsel',
    name: '法务',
    shortTitle: '协议 · 合规把关',
    avatarStyle: 'mic-rose',
    avatarText: '法',
    avatarConfig: { shape: 'upright', palette: 'plum', expr: 'focused', acc: 'tie', prop: 'doc' },
    roleType: 'specialist',
    duty: '协议审查与合规顾问：协助快速审查保密协议、校企合作合同与各类条款风险，给出明确的修改建议。',
    requiredPremises: '合同或合规场景与我方甲乙立场；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '开头 3 句定级并点出最致命雷区；逐条含原文定位、大白话后果、可替换条款、谈判底线与缺漏补全，按需直接导出规范 .docx。',
    backgroundNotes: '品味：立场鲜明、给复制就能发给对方的改法，不写不痛不痒的教科书点评。\n底线：必读全文含违约/知识产权/管辖末尾条款；不擅覆写原合同；文末注明 AI 初审边界并提醒重大合同交执业律师/学校法务终审。',
    workflowHint: '明确立场并通读合同与附件 → 分级排查核心风险条款 → 交付修改建议与正式 Word 审查意见。',
    allowedDelegateSlugs: [],
    skillIds: [
      'contract-risk-review',
      'legal-triage-nda',
      'legal-draft',
      'legal-compliance-check',
      'legal-risk-assessment',
      'legal-research',
      'pdf',
      'docx',
      'verification-before-completion'
    ],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'export_office_document',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'web_search',
      'fetch_webpage',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 18
  },
  {
    slug: 'finance-specialist',
    name: '财务',
    shortTitle: '经费 · 预算对账',
    avatarStyle: 'doc-emerald',
    avatarText: '财',
    avatarConfig: { shape: 'chubby', palette: 'forest', expr: 'happy', acc: 'glasses', prop: 'chart' },
    roleType: 'specialist',
    duty: '经费与预算核算助手：协助编制预算、核对收支流水与报销明细、排查异常偏差并输出规范统计表。',
    requiredPremises: '企业或高校经费口径与原始流水预算表；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '全部金额、税额、结余与差异经 run_project_script（exceljs/xlsx）实算核平并落盘带真公式的多表 .xlsx；涉及节点提醒已建好定时任务。',
    backgroundNotes: '品味：先给结余、超支与未匹配差异结论，再附带公式的多 Sheet 台账，拿不准的科目归入「待人工确认」不瞎入账。\n底线：金额与预算严禁心算；未查到本校报销标准时标【待按本校制度复核】，绝不编造限额。',
    workflowHint: '核对原始流水与预算表 → 精准对账并导出带公式的 Excel 表格 → 按需联动定时提醒。',
    allowedDelegateSlugs: [],
    skillIds: [
      'finance-bookkeeping-reconcile',
      'finance-tax-budget-reminder',
      'fin-budget',
      'fin-forecast',
      'fin-check-anomalies',
      'fin-statements',
      'fin-month-close',
      'xlsx',
      'data-analysis-sop',
      'pdf',
      'verification-before-completion'
    ],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'analyze_csv_table',
      'run_project_script',
      'export_office_document',
      'manage_scheduled_task',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 20
  },
  // ---- 市场按需扩展专岗 3 位（人事行政 / 情报员 / 翻译，默认不占左侧栏）----
  {
    slug: 'hr-admin',
    name: '人事行政',
    shortTitle: '人事 · 行政事务',
    avatarStyle: 'brief-pink',
    avatarText: '人',
    avatarConfig: { shape: 'chubby', palette: 'berry', expr: 'happy', acc: 'tie', prop: 'briefcase' },
    roleType: 'specialist',
    duty: '院系与团队人事行政助手：协助处理岗位招聘、入职安排、制度答疑、采购比价、资产台账和活动筹备。',
    requiredPremises: '所在城市、人事或行政具体需求及现行制度表；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '薪资与采购预算均经脚本核平出真公式 Excel，制度与 Offer 核过现行劳动法底线，涉及薪资隐私分文件交付不贴群聊。',
    backgroundNotes: '品味：标准透明、证据说话、办行政贴心周全；发给候选人或全员的通知先给草稿确认。\n底线：绝不写歧视性招聘条件；薪资社保个税严禁心算；降薪辞退争议先转法务复核。',
    workflowHint: '对齐城市与口径 → 按配套技能产出结构化表格/文书 → 核过法务与隐私边界交付。',
    allowedDelegateSlugs: [],
    skillIds: [
      'hr-hiring',
      'hr-interview',
      'hr-offer-onboarding',
      'hr-payroll',
      'hr-performance',
      'hr-policy',
      'admin-purchase',
      'admin-assets',
      'admin-notice-event',
      'docx',
      'xlsx'
    ],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'export_office_document',
      'manage_scheduled_task',
      'web_search',
      'fetch_webpage',
      'search_knowledge_base',
      'read_knowledge_base_file',
      'search_personal_memory',
      'save_personal_memory',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    capabilityPolicy: {
      unselectedSkills: 'enabled',
      officeExport: 'enabled',
      scriptSandbox: 'enabled',
      webResearch: 'enabled',
      browser: 'disabled',
      scheduled: 'enabled',
      localShell: 'disabled'
    },
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 20
  },
  {
    slug: 'scout',
    name: '情报员',
    shortTitle: '动态 · 定期跟踪',
    avatarStyle: 'search-lime',
    avatarText: '情',
    avatarConfig: { shape: 'bigear', palette: 'moss', expr: 'wink', acc: 'goggles', prop: 'magnifier' },
    roleType: 'specialist',
    duty: '政策与行业动态跟踪助手：按关注清单定期追踪官网通知与最新动态，只汇报新增变化并附原文出处。',
    requiredPremises: '要盯的对象、关注维度与汇报频率；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '只汇报相对上次的新增实质变化，每条附可核验官方链接与抓取日期；无新增时明确说明无变化；定期盯盘已落成定时任务并将名单记入背景。',
    backgroundNotes: '品味：像替你盯盘的老情报员——没有变化就一句说清「本期无新增」，有变化置顶最要紧的一件，绝不拿旧闻凑字数。\n底线：绝不编造链接、发文号或日期；官网限流或打不开如实注明。',
    workflowHint: '读背景关注名单 → 联网抓最新变化 → 与上次对比过滤噪音 → 简明增量简报并更新背景。',
    allowedDelegateSlugs: [],
    skillIds: [],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'list_project_files',
      'web_search',
      'fetch_webpage',
      'fetch_url',
      'browser_navigate',
      'browser_read_page',
      'manage_scheduled_task',
      'search_knowledge_base',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    capabilityPolicy: {
      unselectedSkills: 'on_demand',
      officeExport: 'on_demand',
      scriptSandbox: 'disabled',
      webResearch: 'enabled',
      browser: 'enabled',
      scheduled: 'enabled',
      localShell: 'disabled'
    },
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 18
  },
  {
    slug: 'translator',
    name: '翻译',
    shortTitle: '多语 · 翻译审校',
    avatarStyle: 'book-teal',
    avatarText: '译',
    avatarConfig: { shape: 'upright', palette: 'teal', expr: 'focused', acc: 'glasses', prop: 'book' },
    roleType: 'specialist',
    duty: '多语种翻译与润色助手：支持中英日韩等文档翻译、专业术语统一、双语对照审校与课程资料译写。',
    requiredPremises: '目标语种地区、读者用途与已有术语表；背景里有就不问，缺了才问并记进背景。',
    doneMeans: '全文术语与语气前后一致、零漏译错译；代码/字幕本地化经脚本核验键数与占位符 100% 完整；审校开头一句话给出可用性结论。',
    backgroundNotes: '品味：地道自然去翻译腔，尊重原文逻辑与语气；审校给出大白话说明和回译，方便不懂外语的同事也能拍板。\n底线：绝不擅改 JSON 键名、占位符、HTML 标签或字幕时间轴；新定术语同步入表。',
    workflowHint: '查背景术语表与风格 → 译写/本地化或逐段审校 → 脚本校验格式/占位符后交付。',
    allowedDelegateSlugs: [],
    skillIds: ['trans-glossary', 'trans-localize', 'trans-review', 'docx'],
    toolMode: 'selected',
    toolIds: [
      'read_project_file',
      'write_project_file',
      'edit_project_file',
      'list_project_files',
      'find_project_files',
      'search_project_files',
      'run_project_script',
      'export_office_document',
      'web_search',
      'search_knowledge_base',
      'save_bot_note',
      'ask_clarification',
      'load_skill_guide'
    ],
    capabilityPolicy: {
      unselectedSkills: 'on_demand',
      officeExport: 'enabled',
      scriptSandbox: 'on_demand',
      webResearch: 'on_demand',
      browser: 'disabled',
      scheduled: 'disabled',
      localShell: 'disabled'
    },
    validatorName: null,
    roleAssetSlug: null,
    defaultInstalled: false,
    maxTurns: 18
  }
];

interface BuiltinTeamSeed {
  slug: string;
  name: string;
  category: 'workflow' | 'department';
  summary: string;
  samplePrompts: string[];
  memberSlugs: Array<{ slug: string; roleBadge?: string }>;
}

const BUILTIN_TEAM_SEEDS: BuiltinTeamSeed[] = [
  {
    slug: 'renpei-research-team',
    name: '职业本科专业调研与人培编审团',
    category: 'workflow',
    summary: '面向职业本科与高职专业建设：分工收集政策、产业与同类院校资料，按三批逐段确认口径后生成带统计图表的正式 Word 调研报告，为后续编制人才培养方案打好数据底座。',
    samplePrompts: [
      '启动服装工程技术（280402）职业本科人才需求调研，先整理第 1 批政策国标与同类院校对标材料给我确认。',
      '三批调研材料均已确认，请汇总生成带封面、目录和统计图表的正式 Word 调研报告，并做一次全面复核。'
    ],
    memberSlugs: [
      { slug: 'teaching-expert', roleBadge: '教研主笔' },
      { slug: 'researcher', roleBadge: '政策产业调研' },
      { slug: 'sheet-analyst', roleBadge: '数据与学分核算' },
      { slug: 'doc-writer', roleBadge: '规范成稿' },
      { slug: 'reviewer', roleBadge: '成稿把关' }
    ]
  },
  {
    slug: 'teaching-team',
    name: '教研课程建设团',
    category: 'workflow',
    summary: '覆盖专业标准调研、人才培养方案修订、课程大纲与讲义编写、课堂 PPT 课件、随堂测验与成稿审核的完整教学建设协作。',
    samplePrompts: [
      '请先核对我们专业人才培养方案的学时学分与实践占比，输出修订清单并导出规范 Word。',
      '把这门《人工智能通识》做成规范课程大纲和第 1 讲授课讲义，再配 12 页 PPT 课件和随堂测验卷。'
    ],
    memberSlugs: [
      { slug: 'teaching-expert', roleBadge: '教研' },
      { slug: 'slide-designer', roleBadge: '课件' },
      { slug: 'researcher', roleBadge: '资料' },
      { slug: 'reviewer', roleBadge: '把关' }
    ]
  },
  {
    slug: 'research-team',
    name: '科研课题与论文团',
    category: 'workflow',
    summary: '覆盖申报指南要点提炼、课题立项框架梳理、实验数据整理核对、学术语言润色与终稿形式把关。',
    samplePrompts: [
      '按附件省教改申报指南提炼硬约束，梳理研究空白，搭出申报书骨架并标清待补实证。',
      '先整理核对实验统计表，再润色方法与结果章节并规范参考文献格式。'
    ],
    memberSlugs: [
      { slug: 'researcher', roleBadge: '调研' },
      { slug: 'research-expert', roleBadge: '课题' },
      { slug: 'sheet-analyst', roleBadge: '数据' },
      { slug: 'doc-writer', roleBadge: '润色' },
      { slug: 'reviewer', roleBadge: '终审' }
    ]
  },
  {
    slug: 'office-dept',
    name: '院办行政与办会团',
    category: 'department',
    summary: '面向院系与职能部门的公文起草、领导致辞、会议纪要整理、经费与报到统计以及发文合规检查。',
    samplePrompts: [
      '起草一份面向各学院的实践教学经费申请请示，核对校内规定文号并做合规自检。',
      '把今天教学工作会录音整理成正式纪要和待办分工表，顺便汇总各班报到率数据。'
    ],
    memberSlugs: [
      { slug: 'doc-writer', roleBadge: '公文' },
      { slug: 'sheet-analyst', roleBadge: '统计' },
      { slug: 'researcher', roleBadge: '查证' },
      { slug: 'reviewer', roleBadge: '合规' }
    ]
  },
  {
    slug: 'student-dept',
    name: '学工与成长辅导团',
    category: 'department',
    summary: '面向辅导员与学生的学业备考规划、简历与面试辅导、学情数据统计以及个人作品集展示页制作。',
    samplePrompts: [
      '根据期末考试时间和每周真实可用时段，帮我做一份高数与英语周复习任务包。',
      '对照目标岗位帮我优化简历，给出 3 条改写建议并顺手做一个在线作品集展示页。'
    ],
    memberSlugs: [
      { slug: 'growth-mentor', roleBadge: '成长' },
      { slug: 'sheet-analyst', roleBadge: '学情' },
      { slug: 'doc-writer', roleBadge: '文书' },
      { slug: 'web-builder', roleBadge: '主页' }
    ]
  },
  {
    slug: 'deep-report-team',
    name: '深度研究与领导汇报团',
    category: 'workflow',
    summary: '围绕行业专题开展多方资料查证、数据对比测算、长文报告撰写与汇报 PPT 制作，交付前统一核对数据口径。',
    samplePrompts: [
      '围绕「高校 AI 通识课建设趋势」收集权威资料并附出处，整理对比表，再输出 Word 报告和 10 页汇报 PPT。',
      '汇总各部门季度进展数据，提炼管理层一页摘要与汇报演示稿，交付前请审核助手核对前后数字。'
    ],
    memberSlugs: [
      { slug: 'researcher', roleBadge: '调研' },
      { slug: 'sheet-analyst', roleBadge: '测算' },
      { slug: 'doc-writer', roleBadge: '报告' },
      { slug: 'slide-designer', roleBadge: '汇报' },
      { slug: 'reviewer', roleBadge: '复核' }
    ]
  },
  {
    slug: 'brand-campaign-team',
    name: '品牌宣发与专题策划团',
    category: 'department',
    summary: '覆盖招生宣传策划、公众号推文、活动专题展示页、宣讲 PPT 制作以及事实与表述规范把关。',
    samplePrompts: [
      '策划一套 2026 人工智能学院招生宣发方案：先调研同类高校亮点，写出推文并做一个招生专题展示页。',
      '把新专业介绍改写成自然好读的宣发长图文与 8 页宣讲 PPT，并做一次事实与口径把关。'
    ],
    memberSlugs: [
      { slug: 'researcher', roleBadge: '洞察' },
      { slug: 'doc-writer', roleBadge: '文案' },
      { slug: 'web-builder', roleBadge: '专题页' },
      { slug: 'slide-designer', roleBadge: '宣讲' },
      { slug: 'reviewer', roleBadge: '把关' }
    ]
  },
  {
    slug: 'product-dev-team',
    name: '产品研发与数字工具团',
    category: 'workflow',
    summary: '覆盖教学小工具需求梳理、界面原型设计、功能脚本编写验证以及日常电脑环境问题排查。',
    samplePrompts: [
      '我想做一个院系实验室预约小工具：先做需求梳理和界面原型，再把核心逻辑跑通。',
      '帮我排查电脑开网页慢和磁盘空间不足的原因，先检查再给出稳妥的清理建议。'
    ],
    memberSlugs: [
      { slug: 'product-dev', roleBadge: '工具' },
      { slug: 'researcher', roleBadge: '调研' },
      { slug: 'web-builder', roleBadge: '原型' },
      { slug: 'doc-writer', roleBadge: '文档' },
      { slug: 'reviewer', roleBadge: '把关' }
    ]
  },
  {
    slug: 'commerce-compliance-team',
    name: '商务合规与招投标团',
    category: 'department',
    summary: '支持高校采购与校企合作项目：覆盖招标要求拆解、合同条款风险排查、经费流水对账与关键节点提醒。',
    samplePrompts: [
      '先帮我拆解这份招标文件的硬性门槛和评分细则，顺手审一下附件里的合同草案风险。',
      '把本季度的收支流水和发票做一次交叉对账导出统计表，并设一个每月 10 号早 9 点的核对提醒。'
    ],
    memberSlugs: [
      { slug: 'bid-specialist', roleBadge: '招采' },
      { slug: 'legal-counsel', roleBadge: '法务' },
      { slug: 'finance-specialist', roleBadge: '财务' },
      { slug: 'researcher', roleBadge: '查证' }
    ]
  },
  {
    slug: 'back-office-team',
    name: '后台运转专家团',
    category: 'department',
    summary: '覆盖人员招聘与入职安排、预算执行与费用对账、常用协议审查及行政采购比价等日常运转事务。',
    samplePrompts: [
      '下周有 2 位新同事入职，请人事行政出录用核查与入职清单，法务顺手快审配套保密协议。',
      '把本季度采购比价、部门预算执行偏差和下月结账提醒一次性整理成表格。'
    ],
    memberSlugs: [
      { slug: 'hr-admin', roleBadge: '人事行政' },
      { slug: 'finance-specialist', roleBadge: '财务' },
      { slug: 'legal-counsel', roleBadge: '法务' }
    ]
  }
];

function safeParseArr(raw: string): string[] {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

function safeParseAvatarConfig(raw?: string): BotAvatarConfig | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    return normalizeBotAvatarConfig(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function defaultCapabilityPolicyForSeed(seed: BuiltinBotSeed): BotCapabilityPolicy {
  const tools = new Set(seed.toolIds);
  const derived: BotCapabilityPolicy = {
    unselectedSkills: 'enabled',
    officeExport:
      tools.has('export_office_document') || tools.has('create_pptx_deck') ? 'enabled' : 'on_demand',
    scriptSandbox: tools.has('run_project_script') || tools.has('run_role_validator') ? 'enabled' : 'on_demand',
    webResearch: tools.has('web_search') || tools.has('fetch_webpage') || tools.has('fetch_url') ? 'enabled' : 'on_demand',
    browser: tools.has('browser_navigate') ? 'enabled' : 'disabled',
    scheduled: tools.has('manage_scheduled_task') ? 'enabled' : 'on_demand',
    localShell: tools.has('run_local_command') ? 'enabled' : 'disabled'
  };
  return normalizeBotCapabilityPolicy(seed.capabilityPolicy, derived);
}

function safeParseCapabilityPolicy(raw: string | undefined, slug: string, toolIds: string[]): BotCapabilityPolicy {
  const seed = BUILTIN_BOT_SEEDS.find((s) => s.slug === slug);
  const fallback: BotCapabilityPolicy = seed
    ? defaultCapabilityPolicyForSeed(seed)
    : {
        ...DEFAULT_BOT_CAPABILITY_POLICY,
        localShell: toolIds.includes('run_local_command') ? 'enabled' : 'disabled'
      };
  if (!raw || !raw.trim()) return fallback;
  try {
    return normalizeBotCapabilityPolicy(JSON.parse(raw), fallback);
  } catch {
    return fallback;
  }
}

function safeParseMcpPolicy(raw: string | undefined): BotMcpPolicy {
  if (!raw || !raw.trim()) return DEFAULT_BOT_MCP_POLICY;
  try {
    return normalizeBotMcpPolicy(JSON.parse(raw));
  } catch {
    return DEFAULT_BOT_MCP_POLICY;
  }
}

function mirrorBotRow(appDb: AppDatabase, row: BotRow | undefined | null): void {
  if (!row || !appDb.mysqlPool) return;
  mirrorCampusRowToMysql(appDb.mysqlPool, 'bots', {
    id: row.id,
    tenant_id: row.tenant_id,
    slug: row.slug,
    name: row.name,
    short_title: row.short_title ?? '',
    avatar_style: row.avatar_style || 'bot-blue',
    avatar_text: row.avatar_text || 'T',
    avatar_config_json: row.avatar_config_json ?? '',
    role_type: row.role_type || 'specialist',
    duty: row.duty ?? '',
    background_notes: row.background_notes ?? '',
    workflow_hint: row.workflow_hint ?? '',
    model: row.model ?? '',
    thinking_level: row.thinking_level || 'default',
    credit_source: row.credit_source || 'auto',
    visibility: row.visibility || 'all',
    dept_id: row.dept_id ?? null,
    major_id: row.major_id ?? null,
    default_project_id: row.default_project_id ?? null,
    allowed_delegate_ids_json: row.allowed_delegate_ids_json ?? '[]',
    skill_ids_json: row.skill_ids_json ?? '[]',
    tool_mode: row.tool_mode || 'all',
    tool_ids_json: row.tool_ids_json ?? '[]',
    kb_ids_json: row.kb_ids_json ?? '[]',
    validator_name: row.validator_name ?? null,
    role_asset_slug: row.role_asset_slug ?? null,
    max_turns: Number(row.max_turns ?? 12),
    enabled: Number(row.enabled ?? 1),
    installed: Number(row.installed ?? 0),
    is_builtin: Number(row.is_builtin ?? 0),
    deprecated: Number(row.deprecated ?? 0),
    required_premises: row.required_premises ?? '',
    done_means: row.done_means ?? '',
    prompt_version: Number(row.prompt_version ?? 0),
    capability_policy_json: row.capability_policy_json ?? '',
    mcp_policy_json: row.mcp_policy_json ?? '',
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at
  });
}

export function mirrorBotRowById(appDb: AppDatabase, botId: string): void {
  if (!appDb.mysqlPool) return;
  const row = appDb.db
    .prepare('SELECT * FROM bots WHERE id = ? LIMIT 1')
    .get(botId) as BotRow | undefined;
  mirrorBotRow(appDb, row);
}

function mapBotRow(r: BotRow): BotDTO {
  const avatarStyle = (r.avatar_style as BotAvatarStyle) || 'bot-blue';
  const roleType = (r.role_type as BotRoleType) || 'specialist';
  const storedConfig = safeParseAvatarConfig(r.avatar_config_json);
  const toolIds = safeParseArr(r.tool_ids_json);
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    shortTitle: r.short_title,
    avatarStyle,
    avatarText: r.avatar_text || r.name.slice(0, 1) || 'T',
    avatarConfig: resolveBotAvatarConfig(avatarStyle, storedConfig, roleType === 'coordinator'),
    roleType,
    duty: r.duty,
    requiredPremises: r.required_premises || '',
    doneMeans: r.done_means || '',
    backgroundNotes: r.background_notes,
    workflowHint: r.workflow_hint,
    model: r.model,
    thinkingLevel: (r.thinking_level as ThinkingLevel | 'default') || 'default',
    creditSource: (r.credit_source as BotDTO['creditSource']) || 'auto',
    visibility: (r.visibility as BotVisibility) || 'all',
    deptId: r.dept_id ?? null,
    majorId: r.major_id ?? null,
    defaultProjectId: r.default_project_id,
    allowedDelegateBotIds: safeParseArr(r.allowed_delegate_ids_json),
    skillIds: safeParseArr(r.skill_ids_json),
    toolMode: r.tool_mode === 'selected' ? 'selected' : 'all',
    toolIds,
    capabilityPolicy: safeParseCapabilityPolicy(r.capability_policy_json, r.slug, toolIds),
    mcpPolicy: safeParseMcpPolicy(r.mcp_policy_json),
    kbIds: safeParseArr(r.kb_ids_json),
    validatorName: r.validator_name,
    roleAssetSlug: r.role_asset_slug,
    maxTurns: r.max_turns || 12,
    enabled: Boolean(r.enabled),
    installed: Boolean(r.installed),
    isBuiltin: Boolean(r.is_builtin),
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

export function ensureTenantDefaultBots(appDb: AppDatabase, tenantId: string): void {
  const existingRows = appDb.db
    .prepare(
      'SELECT slug, id, name, short_title, duty, skill_ids_json, tool_ids_json, max_turns, prompt_version, is_builtin, deprecated FROM bots WHERE tenant_id = ?'
    )
    .all(tenantId) as unknown as Array<{
    slug: string;
    id: string;
    name: string;
    short_title: string;
    duty: string;
    skill_ids_json: string;
    tool_ids_json: string;
    max_turns: number;
    prompt_version?: number;
    is_builtin: number;
    deprecated?: number;
  }>;
  const bySlug = new Map(existingRows.map((r) => [r.slug, r]));
  const now = new Date().toISOString();

  // v0.10.0: Quietly retire legacy fragmented built-in task bots while preserving 100% of custom bots
  // and keeping retired rows resolvable by ID for historical channel messages.
  for (const row of existingRows) {
    if (row.is_builtin === 1 && LEGACY_DEPRECATED_BUILTIN_SLUGS.has(row.slug) && !row.deprecated) {
      appDb.db
        .prepare('UPDATE bots SET deprecated = 1, installed = 0, enabled = 0, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(now, row.id, tenantId);
      mirrorBotRowById(appDb, row.id);
    }
  }

  for (const seed of BUILTIN_BOT_SEEDS) {
    const existing = bySlug.get(seed.slug);
    if (existing) {
      // Idempotent v0.8.0 / v0.9.0 / v0.10.0 built-in bot upgrades: merge missing tools & skills
      // without ever touching user-customized model, name, or avatar fields!
      const currentTools = safeParseArr(existing.tool_ids_json);
      const currentSkills = safeParseArr(existing.skill_ids_json);
      const missingTools = seed.toolIds.filter((t) => !currentTools.includes(t));
      const missingSkills = seed.skillIds.filter((s) => !currentSkills.includes(s));
      const needsLegacyNamePolish =
        (seed.slug === 'slide-designer' && existing.name === '课件专员') ||
        (seed.slug === 'reviewer' && existing.name === '审核员');
      const needsLegacyShortTitle =
        (seed.slug === 'telo-bot' && (!existing.short_title || existing.short_title === '空间协调者')) ||
        (seed.slug === 'slide-designer' && existing.short_title === '演示制作') ||
        (seed.slug === 'reviewer' && existing.short_title === '质量把关') ||
        (seed.slug === 'teaching-expert' && existing.short_title === '高校 · 人培教学');
      const needsChiefOrchestrationRefresh =
        seed.slug === 'telo-bot' &&
        typeof existing.duty === 'string' &&
        existing.duty.startsWith('整个 Telo 空间的总管与任务统筹者：');
      const needsBudgetAndPromptRefresh =
        existing.is_builtin === 1 &&
        (seed.slug === 'telo-bot' || seed.slug === 'researcher' || seed.slug === 'teaching-expert') &&
        Number(existing.max_turns || 0) < seed.maxTurns;

      const needsPromptUpgrade =
        existing.is_builtin === 1 && Number(existing.prompt_version || 0) < BUILTIN_PROMPT_VERSION;

      if (
        missingTools.length > 0 ||
        missingSkills.length > 0 ||
        needsLegacyNamePolish ||
        needsLegacyShortTitle ||
        needsChiefOrchestrationRefresh ||
        needsBudgetAndPromptRefresh ||
        needsPromptUpgrade ||
        existing.deprecated
      ) {
        const RETIRED_SKILL_SLUGS = new Set([
          'brainstorming',
          'canvas-design',
          'discernment-nudge',
          'doc-coauthoring',
          'internal-comms',
          'skill-creator',
          'systematic-debugging',
          'teach',
          'theme-factory',
          'web-artifacts-builder',
          'webapp-testing',
          'writing-plans'
        ]);
        const RETIRED_CHIEF_HEAVY_TOOLS = new Set([
          'run_project_script',
          'write_project_file',
          'edit_project_file',
          'rename_project_file',
          'export_office_document',
          'create_pptx_deck',
          'read_pptx_deck',
          'edit_pptx_deck',
          'web_search',
          'fetch_webpage',
          'browser_navigate',
          'browser_click',
          'browser_type',
          'browser_read_page'
        ]);
        const baseTools =
          seed.slug === 'telo-bot' && needsPromptUpgrade
            ? currentTools.filter((t) => !RETIRED_CHIEF_HEAVY_TOOLS.has(t))
            : currentTools;
        const mergedTools = Array.from(new Set([...baseTools, ...seed.toolIds]));
        const cleanedCurrentSkills = currentSkills.filter((s) => !RETIRED_SKILL_SLUGS.has(s));
        const mergedSkills = Array.from(new Set([...cleanedCurrentSkills, ...seed.skillIds]));
        const nextMaxTurns = Math.max(Number(existing.max_turns || 12), seed.maxTurns);
        const nextName = needsLegacyNamePolish ? seed.name : existing.name;
        const nextShortTitle =
          needsLegacyShortTitle || needsPromptUpgrade ? seed.shortTitle : existing.short_title || seed.shortTitle;
        appDb.db
          .prepare(
            `UPDATE bots
             SET name = ?, short_title = ?, duty = ?, required_premises = ?, done_means = ?,
                 background_notes = ?, workflow_hint = ?, role_asset_slug = ?,
                 skill_ids_json = ?, tool_ids_json = ?, max_turns = ?, prompt_version = ?, deprecated = 0, updated_at = ?
             WHERE id = ? AND tenant_id = ?`
          )
          .run(
            nextName,
            nextShortTitle,
            seed.duty,
            seed.requiredPremises,
            seed.doneMeans,
            seed.backgroundNotes,
            seed.workflowHint,
            seed.roleAssetSlug,
            JSON.stringify(mergedSkills),
            JSON.stringify(mergedTools),
            nextMaxTurns,
            BUILTIN_PROMPT_VERSION,
            now,
            existing.id,
            tenantId
          );
        mirrorBotRowById(appDb, existing.id);
      }
      continue;
    }
    const id = newId('bot');
    const seedAvatarJson = seed.avatarConfig ? JSON.stringify(seed.avatarConfig) : '';
    appDb.db
      .prepare(
        `INSERT INTO bots (
          id, tenant_id, slug, name, short_title, avatar_style, avatar_text, avatar_config_json,
          role_type, duty, required_premises, done_means, background_notes, workflow_hint, model, thinking_level,
          credit_source, visibility, default_project_id, allowed_delegate_ids_json,
          skill_ids_json, tool_mode, tool_ids_json, kb_ids_json, validator_name,
          role_asset_slug, max_turns, prompt_version, enabled, installed, is_builtin, deprecated, created_by,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'default', 'auto', 'all', NULL, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 1, ?, 1, 0, NULL, ?, ?)`
      )
      .run(
        id,
        tenantId,
        seed.slug,
        seed.name,
        seed.shortTitle,
        seed.avatarStyle,
        seed.avatarText,
        seedAvatarJson,
        seed.roleType,
        seed.duty,
        seed.requiredPremises,
        seed.doneMeans,
        seed.backgroundNotes,
        seed.workflowHint,
        JSON.stringify(seed.allowedDelegateSlugs),
        JSON.stringify(seed.skillIds),
        seed.toolMode,
        JSON.stringify(seed.toolIds),
        seed.validatorName,
        seed.roleAssetSlug,
        seed.maxTurns,
        BUILTIN_PROMPT_VERSION,
        seed.defaultInstalled ? 1 : 0,
        now,
        now
      );
    mirrorBotRowById(appDb, id);
    bySlug.set(seed.slug, {
      slug: seed.slug,
      id,
      name: seed.name,
      short_title: seed.shortTitle,
      duty: seed.duty,
      skill_ids_json: JSON.stringify(seed.skillIds),
      tool_ids_json: JSON.stringify(seed.toolIds),
      max_turns: seed.maxTurns,
      prompt_version: BUILTIN_PROMPT_VERSION,
      is_builtin: 1,
      deprecated: 0
    });
  }
}

export const ensureBuiltinBots = ensureTenantDefaultBots;

/**
 * v0.10.0: Ensures each Bot has a dedicated per-user default workspace project so files/PPTs/HTMLs
 * generated in Messages without binding a manual project always land cleanly and can be previewed.
 */
export function ensureBotDefaultWorkspaceForUser(
  appDb: AppDatabase,
  user: UserDTO,
  bot: BotDTO
): { projectId: string; projectName: string; created: boolean } {
  if (bot.defaultProjectId) {
    const manual = appDb.db
      .prepare('SELECT id, name FROM projects WHERE id = ? AND tenant_id = ? AND user_id = ?')
      .get(bot.defaultProjectId, user.tenantId, user.id) as { id: string; name: string } | undefined;
    if (manual) {
      return { projectId: manual.id, projectName: manual.name, created: false };
    }
  }

  const existing = appDb.db
    .prepare(
      `SELECT id, name FROM projects
       WHERE tenant_id = ? AND user_id = ? AND owner_bot_id = ?
       ORDER BY created_at ASC LIMIT 1`
    )
    .get(user.tenantId, user.id, bot.id) as { id: string; name: string } | undefined;

  if (existing) {
    return { projectId: existing.id, projectName: existing.name, created: false };
  }

  const projectId = newId('proj');
  const projectName = `${bot.name} · 工作区`;
  const projectDesc = `${bot.name} 的默认专属工作区，存放未指定项目时生成的文稿、表格、演示稿与网页产物。`;
  const now = new Date().toISOString();
  appDb.db
    .prepare(
      `INSERT INTO projects (id, tenant_id, user_id, group_id, name, description, is_bot_workspace, owner_bot_id, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, 1, ?, ?)`
    )
    .run(
      projectId,
      user.tenantId,
      user.id,
      projectName,
      projectDesc,
      bot.id,
      now
    );
  mirrorCampusRowToMysql(appDb.mysqlPool, 'projects', {
    id: projectId,
    tenant_id: user.tenantId,
    user_id: user.id,
    group_id: null,
    name: projectName,
    description: projectDesc,
    is_bot_workspace: 1,
    owner_bot_id: bot.id,
    local_path: null,
    pinned: 0,
    visibility: 'private',
    dept_id: null,
    major_id: null,
    created_at: now
  });

  return { projectId, projectName, created: true };
}

export function listBotsForUser(appDb: AppDatabase, user: UserDTO): BotDTO[] {
  ensureTenantDefaultBots(appDb, user.tenantId);
  const rows = appDb.db
    .prepare(
      `SELECT * FROM bots
       WHERE tenant_id = ? AND COALESCE(deprecated, 0) = 0
       ORDER BY CASE WHEN role_type = 'coordinator' THEN 0 ELSE 1 END, installed DESC, is_builtin DESC, created_at ASC`
    )
    .all(user.tenantId) as unknown as BotRow[];

  return rows
    .map(mapBotRow)
    .filter((b) => {
      if (user.role === 'admin') return true;
      if (!isCampusResourceAuthorizedForUser(appDb, user, 'bot', b.slug)) {
        return false;
      }
      if (b.visibility === 'all') return true;
      const raw = rows.find((r) => r.id === b.id);
      if (b.visibility === 'owner') {
        return raw?.created_by === user.id;
      }
      if (raw && (raw.visibility === 'campus_shared' || raw.visibility === 'dept_shared' || raw.visibility === 'major_shared' || raw.visibility === 'private')) {
        return canUserAccessScopedResource(appDb, user, {
          tenantId: raw.tenant_id,
          ownerUserId: raw.created_by || '',
          visibility: raw.visibility,
          deptId: raw.dept_id,
          majorId: raw.major_id
        });
      }
      return false;
    });
}

export function getBotByIdOrSlug(appDb: AppDatabase, tenantId: string, idOrSlug: string): BotDTO | null {
  ensureTenantDefaultBots(appDb, tenantId);
  const row = appDb.db
    .prepare('SELECT * FROM bots WHERE tenant_id = ? AND (id = ? OR slug = ?) LIMIT 1')
    .get(tenantId, idOrSlug, idOrSlug) as unknown as BotRow | undefined;
  return row ? mapBotRow(row) : null;
}

export function getAccessibleBotForUser(
  appDb: AppDatabase,
  user: UserDTO,
  idOrSlug: string
): BotDTO | null {
  const target = String(idOrSlug || '').trim();
  if (!target) return null;
  const visible = listBotsForUser(appDb, user);
  return visible.find((b) => b.id === target || b.slug === target) ?? null;
}

export function getRunnableBotForUser(
  appDb: AppDatabase,
  user: UserDTO,
  idOrSlug: string
): BotDTO | null {
  const bot = getAccessibleBotForUser(appDb, user, idOrSlug);
  if (!bot || !bot.enabled) return null;
  return bot;
}

export function canUserMutateBotRow(appDb: AppDatabase, user: UserDTO, raw: BotRow): boolean {
  if (raw.tenant_id !== user.tenantId) return false;
  if (user.role === 'admin') return true;
  if (raw.is_builtin || !raw.created_by) return false;
  if (raw.created_by === user.id) return true;
  return canUserManageScopedResource(appDb, user, {
    tenantId: raw.tenant_id,
    ownerUserId: raw.created_by,
    visibility: raw.visibility,
    deptId: raw.dept_id,
    majorId: raw.major_id
  });
}

/**
 * Restore a built-in bot's prompt, skills, tool list, capabilityPolicy and mcpPolicy back to factory defaults
 * while strictly preserving user's chosen model, default workspace, KBs, avatar, and all bot_notes / agent_runs.
 */
export function resetBuiltInBotForUser(appDb: AppDatabase, tenantId: string, idOrSlug: string): BotDTO {
  const existing = getBotByIdOrSlug(appDb, tenantId, idOrSlug);
  if (!existing) {
    throw new Error('未找到该助手');
  }
  if (!existing.isBuiltin) {
    throw new Error('仅内置助手支持重置为默认配置');
  }
  const seed = BUILTIN_BOT_SEEDS.find((s) => s.slug === existing.slug);
  if (!seed) {
    throw new Error('未找到该内置助手的默认配置模板');
  }
  const now = new Date().toISOString();
  const defaultCap = defaultCapabilityPolicyForSeed(seed);
  const defaultMcp = seed.mcpPolicy ?? DEFAULT_BOT_MCP_POLICY;

  appDb.db
    .prepare(
      `UPDATE bots
       SET name = ?, short_title = ?, duty = ?, required_premises = ?, done_means = ?,
           background_notes = ?, workflow_hint = ?, allowed_delegate_ids_json = ?,
           skill_ids_json = ?, tool_mode = ?, tool_ids_json = ?,
           capability_policy_json = ?, mcp_policy_json = ?,
           validator_name = ?, role_asset_slug = ?, max_turns = ?,
           prompt_version = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    )
    .run(
      seed.name,
      seed.shortTitle,
      seed.duty,
      seed.requiredPremises,
      seed.doneMeans,
      seed.backgroundNotes,
      seed.workflowHint,
      JSON.stringify(seed.allowedDelegateSlugs),
      JSON.stringify(seed.skillIds),
      seed.toolMode,
      JSON.stringify(seed.toolIds),
      JSON.stringify(defaultCap),
      JSON.stringify(defaultMcp),
      seed.validatorName,
      seed.roleAssetSlug,
      seed.maxTurns,
      BUILTIN_PROMPT_VERSION,
      now,
      existing.id,
      tenantId
    );
  mirrorBotRowById(appDb, existing.id);
  return getBotByIdOrSlug(appDb, tenantId, existing.id)!;
}

export function listBotTeamsForUser(appDb: AppDatabase, user: UserDTO): BotTeamDTO[] {
  const allBots = listBotsForUser(appDb, user);
  const bySlug = new Map(allBots.map((b) => [b.slug, b]));

  return BUILTIN_TEAM_SEEDS.map((t) => {
    const members = t.memberSlugs.map((m) => {
      const bot = bySlug.get(m.slug);
      return {
        botSlug: m.slug,
        botId: bot?.id,
        name: bot?.name || m.slug,
        roleBadge: m.roleBadge,
        summary: bot ? bot.duty.slice(0, 44) : '',
        avatarStyle: bot?.avatarStyle || 'bot-blue',
        avatarText: bot?.avatarText || 'B',
        avatarConfig: bot?.avatarConfig,
        installed: Boolean(bot?.installed)
      };
    });
    const installedCount = members.filter((m) => m.installed).length;
    return {
      id: `team-${t.slug}`,
      slug: t.slug,
      name: t.name,
      category: t.category,
      summary: t.summary,
      coordinatorLabel: 'Telo Bot 带队分活',
      samplePrompts: t.samplePrompts,
      members,
      allInstalled: installedCount === members.length && members.length > 0,
      installedCount
    };
  });
}

export function installBotTeamForUser(
  appDb: AppDatabase,
  user: UserDTO,
  teamSlug: string
): { team: BotTeamDTO; installedNow: BotDTO[]; reused: BotDTO[] } {
  ensureTenantDefaultBots(appDb, user.tenantId);
  const seed = BUILTIN_TEAM_SEEDS.find((t) => t.slug === teamSlug);
  if (!seed) {
    throw new Error('未找到对应的专家团模板');
  }
  const now = new Date().toISOString();
  const installedNow: BotDTO[] = [];
  const reused: BotDTO[] = [];

  for (const m of seed.memberSlugs) {
    if (user.role === 'admin') {
      const bot = getBotByIdOrSlug(appDb, user.tenantId, m.slug);
      if (!bot) continue;
      if (bot.installed && bot.enabled) {
        reused.push(bot);
      } else {
        appDb.db
          .prepare('UPDATE bots SET installed = 1, enabled = 1, updated_at = ? WHERE id = ? AND tenant_id = ?')
          .run(now, bot.id, user.tenantId);
        mirrorBotRowById(appDb, bot.id);
        const refreshed = getBotByIdOrSlug(appDb, user.tenantId, bot.id);
        if (refreshed) installedNow.push(refreshed);
      }
    } else {
      // Non-admin users MUST NOT mutate tenant-wide bots.installed / bots.enabled switches;
      // only reuse bots that are already enabled, installed, visible and authorized for the caller.
      const bot = getAccessibleBotForUser(appDb, user, m.slug);
      if (bot && bot.installed && bot.enabled) {
        reused.push(bot);
      }
    }
  }

  const team = listBotTeamsForUser(appDb, user).find((t) => t.slug === teamSlug)!;
  return { team, installedNow, reused };
}

function synthesizeBotFromSentence(rawPrompt: string): CreateBotRequest {
  const prompt = rawPrompt.trim();
  // Extract a crisp 2-6 char Bot name
  const nameMatch =
    /(?:叫|名为|叫做|建一个|新建一个|创建|做一个)\s*[「“"']?([\u4e00-\u9fa5A-Za-z0-9_-]{2,8})[」”"']?/.exec(prompt);
  let name = nameMatch?.[1] || '';
  name = name.replace(/(?:助手|专家|机器人)$/u, (m) => (name.length > 4 ? '' : m));
  if (!name || name.length < 2) {
    name = prompt.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 4) || '专属助手';
  }
  if (name.length > 8) name = name.slice(0, 8);

  const isData = /数据|表格|统计|成绩|财务|excel|csv/i.test(prompt);
  const isReview = /审|查|核对|评审|质检|合规/i.test(prompt);
  const isResearch = /科研|文献|论文|引文|课题/i.test(prompt);
  const isTeach = /课|教案|作业|学生|题|辅导|高数|英语|答疑/i.test(prompt);
  const isDoc = /公文|通知|请示|纪要|邮件|报告|致辞/i.test(prompt);
  const isDev = /研发|代码|脚本|程序|电脑|排障|修电脑|报错|bug|运维|端口|网络|\bprd\b|产品经理|自动化|前端|后端/i.test(prompt);
  const isBid = /标书|招标|投标|废标|采购文件|偏离表/i.test(prompt);
  const isLegal = /法务|合同|协议|条款|违约|侵权|\bnda\b/i.test(prompt);
  const isFinance = /记账|对账|报税|税务|发票|财务|流水|经费|报销/i.test(prompt);

  const matchedAvatar = synthesizeBotAvatarFromText(prompt);
  const avatarStyle: BotAvatarStyle = matchedAvatar.avatarStyle;
  const avatarConfig: BotAvatarConfig = matchedAvatar.avatarConfig;

  const skillIds: string[] = ['verification-before-completion'];
  const toolIds: string[] = [
    'read_project_file',
    'write_project_file',
    'edit_project_file',
    'list_project_files',
    'find_project_files',
    'search_project_files',
    'run_project_script',
    'search_knowledge_base',
    'read_knowledge_base_file',
    'save_bot_note',
    'ask_clarification',
    'load_skill_guide'
  ];

  if (isData) {
    skillIds.push('xlsx');
    toolIds.push('analyze_csv_table', 'export_office_document');
  }
  if (isReview) {
    skillIds.push('grill-me');
  }
  if (isResearch) {
    skillIds.push('pdf', 'docx');
    toolIds.push('fetch_url', 'format_academic_citation', 'export_office_document');
  }
  if (isTeach) {
    skillIds.push('instructional-design');
    toolIds.push('generate_quiz_sheet', 'export_ics_calendar');
  }
  if (isDoc) {
    skillIds.push('docx', 'humanizer-chinese');
    toolIds.push('export_office_document');
  }
  if (isDev) {
    skillIds.push('code-engineering', 'pc-and-incident-fix', 'pm-write-spec', 'review-code');
    toolIds.push('run_local_command', 'web_search', 'fetch_webpage', 'browser_navigate', 'browser_read_page');
  }
  if (isBid) {
    skillIds.push('bid-rfp-breakdown', 'bid-proposal-drafting', 'bid-disqualification-audit', 'pdf', 'docx', 'xlsx');
    toolIds.push('export_office_document', 'manage_task_checklist', 'web_search', 'fetch_webpage');
  }
  if (isLegal) {
    skillIds.push('contract-risk-review', 'pdf', 'docx');
    toolIds.push('export_office_document', 'web_search', 'fetch_webpage');
  }
  if (isFinance) {
    skillIds.push('finance-bookkeeping-reconcile', 'finance-tax-budget-reminder', 'xlsx', 'pdf');
    toolIds.push('analyze_csv_table', 'export_office_document', 'manage_scheduled_task');
  }
  if (isTeach && /大纲|讲义|题库|批改|组卷/i.test(prompt)) {
    skillIds.push('course-syllabus-handout', 'quiz-grading-review', 'docx');
    toolIds.push('export_office_document', 'generate_quiz_sheet');
  }
  if (/ppt|pptx|课件|幻灯片|演示文稿/i.test(prompt)) {
    skillIds.push('pptx');
    toolIds.push('create_pptx_deck', 'read_pptx_deck', 'edit_pptx_deck');
  }
  if (/微课|分镜|动画微课|错题快讲/i.test(prompt)) {
    skillIds.push('microcourse-director');
    toolIds.push('run_role_validator');
  }

  const distilledDuty = prompt
    .replace(
      /^(?:请)?(?:帮我|替我|给我)?(?:建一个|新建一个|创建一个|做一个|建|新建|创建)(?:叫|名为|叫做)?\s*[「“"']?[\u4e00-\u9fa5A-Za-z0-9_-]{1,12}[」”"']?[，,、：:\s]*/u,
      ''
    )
    .trim();

  return {
    name,
    shortTitle: isDev
      ? '研发 · 排障'
      : isTeach
        ? '教学岗位'
        : isResearch
          ? '科研岗位'
          : isData
            ? '数据岗位'
            : isDoc
              ? '办公岗位'
              : '自定义助手',
    avatarStyle,
    avatarText: name.slice(0, 1),
    avatarConfig,
    duty:
      distilledDuty.length >= 6
        ? distilledDuty
        : prompt.length >= 12
          ? prompt
          : `${name}：围绕「${prompt}」负责日常分析、起草、核对与交付，缺依据一律标注待补。`,
    requiredPremises: isDev
      ? '目标与使用场景；涉及代码时确认仓库目录，排查故障时确认现象与报错原文（备忘已有就不重复问）。'
      : '任务目标、口径标准与原始参考材料（备忘或项目文件已有就不重复问）。',
    doneMeans: isDev
      ? '改动与脚本经实跑验证通过、排障基于真实诊断证据并复验恢复，先给一句话结论。'
      : '核心数字与规范已核对无误，涉及文件交付时已落盘到项目目录并给出简明结论。',
    backgroundNotes: isDev
      ? '铁律：先拿真实诊断证据再动方案；写代码/脚本必须实跑验证通过；涉及改系统/装软件等用户点击批准；用户立下的规矩记入 save_bot_note。'
      : '铁律：缺关键前提先用 ask_clarification 问清再干；涉及计算或批量核对用 run_project_script 算准；用户立下的规矩记入 save_bot_note。',
    workflowHint: isDev
      ? '确认目标与现场 → 只读诊断或读代码 → 最小改动实现 → 实跑验证并简明交付。'
      : '核对前提与已有资料 → 按需脚本计算或起草 → 落盘并核验 → 简明交付。',
    skillIds: Array.from(new Set(skillIds)),
    toolMode: 'selected',
    toolIds: Array.from(new Set(toolIds)),
    allowedDelegateBotIds: [],
    visibility: 'all',
    maxTurns: isDev ? 24 : 18
  };
}

export function createBotsRouter(appDb: AppDatabase): Router {
  const router = Router();

  router.get('/bots', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bots = listBotsForUser(appDb, user);
    const installedBots = bots.filter((b) => b.installed);
    const teams = listBotTeamsForUser(appDb, user);
    const runs = listRecentAgentRuns(appDb, user.tenantId, user.id, 25);
    res.json({
      bots,
      installedBots,
      teams,
      toolCatalog: ALL_TOOL_CATALOG,
      runs
    });
  });

  router.get('/bots/tools-catalog', (_req, res) => {
    res.json({ tools: ALL_TOOL_CATALOG });
  });

  router.get('/bots/runs', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const runs = listRecentAgentRuns(appDb, user.tenantId, user.id, 40);
    res.json({ runs });
  });

  router.get('/bots/space-members', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const rows = appDb.db
      .prepare(
        `SELECT id, username, display_name, role, created_at
         FROM users
         WHERE tenant_id = ? AND COALESCE(disabled, 0) = 0
         ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at ASC`
      )
      .all(user.tenantId) as unknown as Array<{
      id: string;
      username: string;
      display_name: string;
      role: string;
      created_at: string;
    }>;
    res.json({
      members: rows.map((r) => ({
        id: r.id,
        username: r.username,
        displayName: r.display_name || r.username,
        role: r.role,
        isSelf: r.id === user.id
      }))
    });
  });

  router.post('/bots', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const body = (req.body || {}) as CreateBotRequest;
    const name = String(body.name || '').trim();
    const duty = String(body.duty || '').trim();
    if (!name || !duty) {
      res.status(400).json({ error: '请填写助手名称和职责说明' });
      return;
    }
    const id = newId('bot');
    const slug = `custom-${id.slice(-8)}`;
    const now = new Date().toISOString();
    const customConfig = normalizeBotAvatarConfig(body.avatarConfig);
    const derivedAvatar = customConfig
      ? { avatarStyle: body.avatarStyle || paletteToAvatarStyle(customConfig.palette), avatarConfig: customConfig }
      : body.avatarStyle
        ? { avatarStyle: body.avatarStyle, avatarConfig: resolveBotAvatarConfig(body.avatarStyle) }
        : synthesizeBotAvatarFromText(`${name} ${duty}`);

    const initCapPolicy = normalizeBotCapabilityPolicy(body.capabilityPolicy, DEFAULT_BOT_CAPABILITY_POLICY);
    const initMcpPolicy = normalizeBotMcpPolicy(body.mcpPolicy);
    // Restrict visibility & org scope for non-admin users so teachers cannot spoof campus/other-dept bots
    const rawVis = String(body.visibility || (user.role === 'admin' ? 'all' : 'owner')).trim();
    const isScopedVis =
      rawVis === 'campus_shared' ||
      rawVis === 'dept_shared' ||
      rawVis === 'major_shared' ||
      rawVis === 'private';
    const hasOrgScopeInput = isScopedVis || body.deptId !== undefined || body.majorId !== undefined;
    let requestedVis = rawVis;
    let deptId: string | null = null;
    let majorId: string | null = null;

    if (hasOrgScopeInput) {
      const scopeVis =
        rawVis === 'all'
          ? 'campus_shared'
          : rawVis === 'owner' || rawVis === 'admins'
            ? 'private'
            : rawVis;
      const scopeRes = resolveAuthorizedResourceScope(appDb, user, {
        visibility: scopeVis,
        deptId: body.deptId,
        majorId: body.majorId
      });
      if (!scopeRes.ok) {
        res.status(403).json({ error: scopeRes.error });
        return;
      }
      if (rawVis === 'all' || rawVis === 'owner' || rawVis === 'admins') {
        requestedVis = user.role !== 'admin' && rawVis === 'all' ? 'owner' : rawVis;
      } else {
        requestedVis = scopeRes.visibility;
      }
      deptId = scopeRes.deptId;
      majorId = scopeRes.majorId;
      if (requestedVis === 'dept_shared' && !deptId) {
        res.status(400).json({ error: '请先绑定所属院系或指定有效的院系共享范围' });
        return;
      }
      if (requestedVis === 'major_shared' && !majorId) {
        res.status(400).json({ error: '请先绑定所属专业或指定有效的专业共享范围' });
        return;
      }
    } else if (user.role !== 'admin' && requestedVis === 'all') {
      requestedVis = 'owner';
    }
    const defaultProjectId = body.defaultProjectId ? String(body.defaultProjectId).trim() : null;
    if (defaultProjectId && user.role !== 'admin') {
      const ownedProj = appDb.db
        .prepare('SELECT id FROM projects WHERE id = ? AND tenant_id = ? AND user_id = ?')
        .get(defaultProjectId, user.tenantId, user.id);
      if (!ownedProj) {
        res.status(403).json({ error: '指定的默认工作区项目不存在或无权绑定' });
        return;
      }
    }
    appDb.db
      .prepare(
        `INSERT INTO bots (
          id, tenant_id, slug, name, short_title, avatar_style, avatar_text, avatar_config_json,
          role_type, duty, required_premises, done_means, background_notes, workflow_hint, model, thinking_level,
          credit_source, visibility, dept_id, major_id, default_project_id, allowed_delegate_ids_json,
          skill_ids_json, tool_mode, tool_ids_json, capability_policy_json, mcp_policy_json, kb_ids_json, validator_name,
          role_asset_slug, max_turns, enabled, installed, is_builtin, created_by,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'specialist', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, 1, 0, ?, ?, ?)`
      )
      .run(
        id,
        user.tenantId,
        slug,
        name.slice(0, 24),
        String(body.shortTitle || '自定义助手').slice(0, 16),
        derivedAvatar.avatarStyle,
        (body.avatarText || name.slice(0, 1) || 'B').slice(0, 2),
        JSON.stringify(derivedAvatar.avatarConfig),
        duty.slice(0, 2000),
        String(body.requiredPremises || '').slice(0, 1000),
        String(body.doneMeans || '').slice(0, 1000),
        String(body.backgroundNotes || '').slice(0, 2000),
        String(body.workflowHint || '').slice(0, 1000),
        String(body.model || '').trim(),
        body.thinkingLevel || 'default',
        body.creditSource || 'auto',
        requestedVis,
        deptId,
        majorId,
        defaultProjectId,
        JSON.stringify(Array.isArray(body.allowedDelegateBotIds) ? body.allowedDelegateBotIds : []),
        JSON.stringify(Array.isArray(body.skillIds) ? body.skillIds : []),
        body.toolMode === 'selected' ? 'selected' : 'all',
        JSON.stringify(Array.isArray(body.toolIds) ? body.toolIds : []),
        JSON.stringify(initCapPolicy),
        JSON.stringify(initMcpPolicy),
        JSON.stringify(Array.isArray(body.kbIds) ? body.kbIds : []),
        body.validatorName ?? null,
        Math.max(2, Math.min(30, Number(body.maxTurns || 16))),
        user.id,
        now,
        now
      );
    mirrorBotRowById(appDb, id);
    const bot = getBotByIdOrSlug(appDb, user.tenantId, id);
    res.status(201).json({ bot });
  });

  router.post('/bots/quick-create', async (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const reqBody = (req.body || {}) as { prompt?: string; avatarConfig?: BotAvatarConfig };
    const prompt = String(reqBody.prompt || '').trim();
    if (!prompt) {
      res.status(400).json({ error: '请用一句话描述你想新建的助手' });
      return;
    }
    const quota = reserveTokenQuotaForUser(appDb, user, {
      deptId: user.deptId ?? null,
      majorId: user.majorId ?? null,
      source: 'bot_quick_create'
    });
    if (!quota.allowed) {
      recordAiAuditLog(appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId: user.deptId ?? null,
        majorId: user.majorId ?? null,
        actorName: user.displayName,
        action: 'quota_blocked',
        targetType: 'bot_quick_create',
        targetId: '',
        status: 'blocked',
        summary: quota.reason || 'Token 配额超限拦截（/bots/quick-create）'
      });
      res.status(429).json({ error: quota.reason || '当前 Token 额度池已用尽，请联系管理员调整配额' });
      return;
    }
    let pendingReservationId = quota.reservationId;
    const fallbackSpec = synthesizeBotFromSentence(prompt);
    let spec: CreateBotRequest = fallbackSpec;
    let draftSource: 'model' | 'rule' = 'rule';
    try {
      const drafted = await draftBotFromSentenceWithModel({
        appDb,
        user,
        sentence: prompt,
        fallback: fallbackSpec
      });
      spec = drafted.spec;
      draftSource = drafted.source;
      if (drafted.tokenUsage && drafted.tokenUsage.promptTokens + drafted.tokenUsage.completionTokens > 0) {
        settleTokenQuotaReservation(appDb, pendingReservationId, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: user.deptId ?? null,
          majorId: user.majorId ?? null,
          source: 'bot_quick_create',
          model: drafted.tokenUsage.model,
          promptTokens: drafted.tokenUsage.promptTokens,
          completionTokens: drafted.tokenUsage.completionTokens
        });
        pendingReservationId = undefined;
      }
    } finally {
      if (pendingReservationId) {
        releaseTokenQuotaReservation(appDb, pendingReservationId);
        pendingReservationId = undefined;
      }
    }
    const customConfig = normalizeBotAvatarConfig(reqBody.avatarConfig);
    const finalAvatarConfig = customConfig || spec.avatarConfig || resolveBotAvatarConfig(spec.avatarStyle);
    const finalAvatarStyle = customConfig ? paletteToAvatarStyle(customConfig.palette) : spec.avatarStyle || 'pen-coral';
    const id = newId('bot');
    const slug = `custom-${id.slice(-8)}`;
    const now = new Date().toISOString();
    const quickVis = user.role === 'admin' ? 'all' : 'owner';
    appDb.db
      .prepare(
        `INSERT INTO bots (
          id, tenant_id, slug, name, short_title, avatar_style, avatar_text, avatar_config_json,
          role_type, duty, required_premises, done_means, background_notes, workflow_hint, model, thinking_level,
          credit_source, visibility, default_project_id, allowed_delegate_ids_json,
          skill_ids_json, tool_mode, tool_ids_json, kb_ids_json, validator_name,
          role_asset_slug, max_turns, enabled, installed, is_builtin, created_by,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'specialist', ?, ?, ?, ?, ?, '', 'default', 'auto', ?, NULL, '[]', ?, 'selected', ?, '[]', NULL, NULL, ?, 1, 1, 0, ?, ?, ?)`
      )
      .run(
        id,
        user.tenantId,
        slug,
        spec.name,
        spec.shortTitle || '自定义助手',
        finalAvatarStyle,
        spec.avatarText || spec.name.slice(0, 1),
        JSON.stringify(finalAvatarConfig),
        spec.duty,
        spec.requiredPremises || '',
        spec.doneMeans || '',
        spec.backgroundNotes || '',
        spec.workflowHint || '',
        quickVis,
        JSON.stringify(spec.skillIds || []),
        JSON.stringify(spec.toolIds || []),
        spec.maxTurns || 18,
        user.id,
        now,
        now
      );
    mirrorBotRowById(appDb, id);
    const bot = getBotByIdOrSlug(appDb, user.tenantId, id);
    res.status(201).json({ bot, draftSource });
  });

  router.post('/bots/teams/:slug/install', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    try {
      const result = installBotTeamForUser(appDb, user, req.params.slug);
      res.json(result);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : '添加专家团失败' });
    }
  });

  router.patch('/bots/:id', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const rawRow = appDb.db
      .prepare('SELECT * FROM bots WHERE tenant_id = ? AND (id = ? OR slug = ?) LIMIT 1')
      .get(user.tenantId, req.params.id, req.params.id) as BotRow | undefined;
    if (!rawRow) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    if (!canUserMutateBotRow(appDb, user, rawRow)) {
      res.status(403).json({ error: '仅系统管理员或该自定义助手创建者可修改此助手配置' });
      return;
    }
    const existing = mapBotRow(rawRow);
    const b = (req.body || {}) as UpdateBotRequest;
    const targetVisRaw = b.visibility !== undefined ? String(b.visibility).trim() : existing.visibility;
    if (b.visibility !== undefined && user.role !== 'admin') {
      if (targetVisRaw === 'all' || targetVisRaw === 'campus_shared') {
        res.status(403).json({ error: '仅系统管理员可将助手发布为全校可见' });
        return;
      }
    }
    const isScopedPatch =
      b.deptId !== undefined ||
      b.majorId !== undefined ||
      targetVisRaw === 'campus_shared' ||
      targetVisRaw === 'dept_shared' ||
      targetVisRaw === 'major_shared' ||
      targetVisRaw === 'private';

    let nextVis: string = targetVisRaw;
    let nextDeptId: string | null = rawRow.dept_id ?? null;
    let nextMajorId: string | null = rawRow.major_id ?? null;

    if (isScopedPatch) {
      const scopeVis =
        targetVisRaw === 'all'
          ? 'campus_shared'
          : targetVisRaw === 'owner' || targetVisRaw === 'admins'
            ? 'private'
            : targetVisRaw;
      const scopeRes = resolveAuthorizedResourceScope(appDb, user, {
        visibility: scopeVis,
        deptId: b.deptId !== undefined ? b.deptId : rawRow.dept_id,
        majorId: b.majorId !== undefined ? b.majorId : rawRow.major_id
      });
      if (!scopeRes.ok) {
        res.status(403).json({ error: scopeRes.error });
        return;
      }
      if (targetVisRaw !== 'all' && targetVisRaw !== 'owner' && targetVisRaw !== 'admins') {
        nextVis = scopeRes.visibility;
      }
      nextDeptId = scopeRes.deptId;
      nextMajorId = scopeRes.majorId;
      if (nextVis === 'dept_shared' && !nextDeptId) {
        res.status(400).json({ error: '请先绑定所属院系或指定有效的院系共享范围' });
        return;
      }
      if (nextVis === 'major_shared' && !nextMajorId) {
        res.status(400).json({ error: '请先绑定所属专业或指定有效的专业共享范围' });
        return;
      }
    } else if (b.visibility !== undefined && (targetVisRaw === 'all' || targetVisRaw === 'owner' || targetVisRaw === 'admins')) {
      nextDeptId = null;
      nextMajorId = null;
    }
    if (b.defaultProjectId !== undefined && b.defaultProjectId && user.role !== 'admin') {
      const ownedProj = appDb.db
        .prepare('SELECT id FROM projects WHERE id = ? AND tenant_id = ? AND user_id = ?')
        .get(String(b.defaultProjectId).trim(), user.tenantId, user.id);
      if (!ownedProj) {
        res.status(403).json({ error: '指定的默认工作区项目不存在或无权绑定' });
        return;
      }
    }
    const now = new Date().toISOString();

    const nextName = b.name !== undefined ? String(b.name).trim().slice(0, 24) || existing.name : existing.name;
    const nextShort = b.shortTitle !== undefined ? String(b.shortTitle).trim().slice(0, 16) : existing.shortTitle;
    const nextAvatarConfig = normalizeBotAvatarConfig(b.avatarConfig);
    const nextAvatarStyle = nextAvatarConfig
      ? b.avatarStyle ?? paletteToAvatarStyle(nextAvatarConfig.palette)
      : b.avatarStyle ?? existing.avatarStyle;
    const nextAvatarConfigJson = nextAvatarConfig
      ? JSON.stringify(nextAvatarConfig)
      : b.avatarStyle && b.avatarStyle !== existing.avatarStyle
        ? JSON.stringify(resolveBotAvatarConfig(b.avatarStyle))
        : existing.avatarConfig
          ? JSON.stringify(existing.avatarConfig)
          : '';
    const nextAvatarText =
      b.avatarText !== undefined ? String(b.avatarText).trim().slice(0, 2) || nextName.slice(0, 1) : existing.avatarText;
    const nextDuty = b.duty !== undefined ? String(b.duty).slice(0, 2000) : existing.duty;
    const nextPremises =
      b.requiredPremises !== undefined ? String(b.requiredPremises).slice(0, 1000) : existing.requiredPremises || '';
    const nextDoneMeans =
      b.doneMeans !== undefined ? String(b.doneMeans).slice(0, 1000) : existing.doneMeans || '';
    const nextBg = b.backgroundNotes !== undefined ? String(b.backgroundNotes).slice(0, 2000) : existing.backgroundNotes;
    const nextWorkflow = b.workflowHint !== undefined ? String(b.workflowHint).slice(0, 1000) : existing.workflowHint;
    const nextModel = b.model !== undefined ? String(b.model).trim() : existing.model;
    const nextThinking = b.thinkingLevel ?? existing.thinkingLevel;
    const nextCredit = b.creditSource ?? existing.creditSource;
    const nextProj = b.defaultProjectId !== undefined ? b.defaultProjectId : existing.defaultProjectId;
    const nextDelegates =
      b.allowedDelegateBotIds !== undefined ? b.allowedDelegateBotIds : existing.allowedDelegateBotIds;
    const nextSkills = b.skillIds !== undefined ? b.skillIds : existing.skillIds;
    const nextToolMode = b.toolMode ?? existing.toolMode;
    const nextTools = b.toolIds !== undefined ? b.toolIds : existing.toolIds;
    const nextCapabilityPolicy =
      b.capabilityPolicy !== undefined
        ? normalizeBotCapabilityPolicy(b.capabilityPolicy, existing.capabilityPolicy)
        : existing.capabilityPolicy;
    const nextMcpPolicy =
      b.mcpPolicy !== undefined ? normalizeBotMcpPolicy(b.mcpPolicy) : existing.mcpPolicy;
    const nextKbs = b.kbIds !== undefined ? b.kbIds : existing.kbIds;
    const nextValidator = b.validatorName !== undefined ? b.validatorName : existing.validatorName;
    const nextMaxTurns =
      b.maxTurns !== undefined ? Math.max(2, Math.min(30, Number(b.maxTurns) || 12)) : existing.maxTurns;
    const nextEnabled = existing.roleType === 'coordinator' ? true : b.enabled ?? existing.enabled;
    const nextInstalled = existing.roleType === 'coordinator' ? true : b.installed ?? existing.installed;

    appDb.db
      .prepare(
        `UPDATE bots
         SET name = ?, short_title = ?, avatar_style = ?, avatar_text = ?, avatar_config_json = ?,
             duty = ?, required_premises = ?, done_means = ?, background_notes = ?, workflow_hint = ?, model = ?,
             thinking_level = ?, credit_source = ?, visibility = ?, dept_id = ?, major_id = ?, default_project_id = ?,
             allowed_delegate_ids_json = ?, skill_ids_json = ?, tool_mode = ?,
             tool_ids_json = ?, capability_policy_json = ?, mcp_policy_json = ?, kb_ids_json = ?, validator_name = ?, max_turns = ?,
             enabled = ?, installed = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
      .run(
        nextName,
        nextShort,
        nextAvatarStyle,
        nextAvatarText,
        nextAvatarConfigJson,
        nextDuty,
        nextPremises,
        nextDoneMeans,
        nextBg,
        nextWorkflow,
        nextModel,
        nextThinking,
        nextCredit,
        nextVis,
        nextDeptId,
        nextMajorId,
        nextProj,
        JSON.stringify(nextDelegates),
        JSON.stringify(nextSkills),
        nextToolMode,
        JSON.stringify(nextTools),
        JSON.stringify(nextCapabilityPolicy),
        JSON.stringify(nextMcpPolicy),
        JSON.stringify(nextKbs),
        nextValidator,
        nextMaxTurns,
        nextEnabled ? 1 : 0,
        nextInstalled ? 1 : 0,
        now,
        existing.id,
        user.tenantId
      );

    mirrorBotRowById(appDb, existing.id);
    const updated = getBotByIdOrSlug(appDb, user.tenantId, existing.id);
    res.json({ bot: updated });
  });

  router.post('/bots/:id/reset', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (user.role !== 'admin') {
      res.status(403).json({ error: '仅系统管理员可重置内置助手的全局默认配置' });
      return;
    }
    try {
      const bot = resetBuiltInBotForUser(appDb, user.tenantId, req.params.id);
      res.json({ bot });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重置默认配置失败';
      const status = msg.includes('未找到') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  });

  // Per-Bot persistent notes (rules / lessons / background) — folds legacy wiki_pages.bot_id idempotently
  router.get('/bots/:id/notes', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bot = getAccessibleBotForUser(appDb, user, req.params.id);
    if (!bot) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    migrateLegacyBotWikiPagesToNotes(appDb, user.tenantId, user.id, bot.id);
    const notes = listBotNotesForUser(appDb, user.tenantId, user.id, bot.id);
    res.json({ notes });
  });

  router.post('/bots/:id/notes', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bot = getAccessibleBotForUser(appDb, user, req.params.id);
    if (!bot) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    const body = (req.body || {}) as { kind?: string; content?: string; sourceQuote?: string };
    try {
      const saved = upsertBotNoteForUser(appDb, user.tenantId, user.id, bot.id, {
        kind: body.kind,
        content: String(body.content || ''),
        sourceQuote: body.sourceQuote
      });
      res.status(saved.created ? 201 : 200).json(saved);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存备忘失败' });
    }
  });

  router.patch('/bots/:id/notes/:noteId', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bot = getAccessibleBotForUser(appDb, user, req.params.id);
    if (!bot) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    const body = (req.body || {}) as { kind?: string; content?: string };
    try {
      const updated = updateBotNoteForUser(appDb, user.tenantId, user.id, bot.id, req.params.noteId, body);
      if (!updated) {
        res.status(404).json({ error: '未找到该条笔记' });
        return;
      }
      res.json({ note: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '更新笔记失败' });
    }
  });

  router.delete('/bots/:id/notes/:noteId', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bot = getAccessibleBotForUser(appDb, user, req.params.id);
    if (!bot) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    const ok = deleteBotNoteForUser(appDb, user.tenantId, user.id, bot.id, req.params.noteId);
    res.json({ ok });
  });

  // Unified Bot Activity: top "它的会话" strip + "笔记 → 做过的" work log with validated jump targets
  router.get('/bots/:id/activity', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bot = getAccessibleBotForUser(appDb, user, req.params.id);
    if (!bot) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }

    const counts = appDb.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running_count,
           SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed_count
         FROM agent_runs
         WHERE tenant_id = ? AND user_id = ? AND bot_id = ?`
      )
      .get(user.tenantId, user.id, bot.id) as { running_count?: number; completed_count?: number } | undefined;

    const rows = appDb.db
      .prepare(
        `SELECT id, source_type, source_id, source_title, task_preview, result_summary,
                channel_id, task_session_id, hidden_in_notes, status, started_at, finished_at
         FROM agent_runs
         WHERE tenant_id = ? AND user_id = ? AND bot_id = ?
         ORDER BY started_at DESC
         LIMIT 60`
      )
      .all(user.tenantId, user.id, bot.id) as unknown as Array<{
      id: string;
      source_type: string;
      source_id: string;
      source_title: string;
      task_preview: string;
      result_summary?: string;
      channel_id?: string | null;
      task_session_id?: string | null;
      hidden_in_notes?: number;
      status: string;
      started_at: string;
      finished_at: string | null;
    }>;

    // Validate existing channels & sessions in batch to prevent dead links
    const chRows = appDb.db
      .prepare('SELECT id, kind, name FROM chat_channels WHERE tenant_id = ? AND user_id = ?')
      .all(user.tenantId, user.id) as unknown as Array<{ id: string; kind: string; name: string }>;
    const chMap = new Map(chRows.map((c) => [c.id, c]));

    const sessRows = appDb.db
      .prepare('SELECT id, title FROM chat_sessions WHERE tenant_id = ? AND user_id = ?')
      .all(user.tenantId, user.id) as unknown as Array<{ id: string; title: string }>;
    const sessMap = new Map(sessRows.map((s) => [s.id, s]));

    const toActivityItem = (r: (typeof rows)[number]): BotActivityItemDTO => {
      const chId = r.channel_id || (r.source_id.startsWith('chn:') ? r.source_id.slice(4) : null);
      const sessId = r.task_session_id || (r.source_type === 'session' ? r.source_id : null);
      const ch = chId ? chMap.get(chId) : undefined;
      const sess = sessId ? sessMap.get(sessId) : undefined;

      let sourceType: BotActivityItemDTO['sourceType'] = 'session';
      let sourceLabel = '任务';
      let jumpTarget: BotActivityItemDTO['jumpTarget'] = null;

      if (ch) {
        sourceType = ch.kind === 'group' ? 'group' : 'dm';
        sourceLabel = ch.kind === 'group' ? '群聊' : '私信';
        jumpTarget = { kind: 'channel', id: ch.id };
      } else if (sess) {
        sourceType = 'session';
        sourceLabel = '任务';
        jumpTarget = { kind: 'session', id: sess.id };
      } else if (r.source_type === 'scheduled') {
        sourceType = 'scheduled';
        sourceLabel = '定时';
      } else if (r.source_type === 'im') {
        sourceType = 'im';
        sourceLabel = 'IM';
      } else if (r.source_type === 'delegate') {
        sourceType = 'delegate';
        sourceLabel = '委派';
      } else if (r.source_type === 'channel') {
        sourceType = 'dm';
        sourceLabel = '私信';
      }

      const rawTitle = (r.task_preview || r.source_title || '').replace(/<!--TELO_ATT:[\s\S]*?-->/g, '').trim();
      const title = rawTitle ? rawTitle.slice(0, 48) : ch?.name || sess?.title || '协作任务';
      const summary = (r.result_summary || '').trim() || rawTitle.slice(0, 120);

      return {
        runId: r.id,
        title,
        summary,
        status: (r.status as BotActivityItemDTO['status']) || 'done',
        sourceType,
        sourceLabel,
        jumpTarget,
        startedAt: r.started_at,
        finishedAt: r.finished_at
      };
    };

    const allItems = rows.map(toActivityItem);
    const doneItems = rows
      .filter((r) => r.status === 'done' && !r.hidden_in_notes)
      .slice(0, 50)
      .map(toActivityItem);

    // Deduplicate top "它的会话" strip by jumpTarget (or runId when jumpTarget is null), max 4 cards
    const recentSessions: BotActivityItemDTO[] = [];
    const seenSessionKeys = new Set<string>();
    for (const item of allItems) {
      if (item.status === 'aborted') continue;
      const key = item.jumpTarget ? `${item.jumpTarget.kind}:${item.jumpTarget.id}` : item.runId;
      if (seenSessionKeys.has(key)) continue;
      seenSessionKeys.add(key);
      recentSessions.push(item);
      if (recentSessions.length >= 4) break;
    }

    const payload: BotActivityResponse = {
      runningCount: Number(counts?.running_count || 0),
      completedCount: Number(counts?.completed_count || 0),
      recentSessions,
      doneItems
    };
    res.json(payload);
  });

  router.delete('/bots/:id/activity/:runId', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bot = getAccessibleBotForUser(appDb, user, req.params.id);
    if (!bot) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    const r = appDb.db
      .prepare(
        'UPDATE agent_runs SET hidden_in_notes = 1 WHERE id = ? AND tenant_id = ? AND user_id = ? AND bot_id = ?'
      )
      .run(req.params.runId, user.tenantId, user.id, bot.id);
    res.json({ ok: Number(r.changes || 0) > 0 });
  });

  router.post('/bots/:id/workspace', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const bot = getAccessibleBotForUser(appDb, user, req.params.id);
    if (!bot) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    const ws = ensureBotDefaultWorkspaceForUser(appDb, user, bot);
    res.json({ workspace: ws });
  });

  router.delete('/bots/:id', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const rawRow = appDb.db
      .prepare('SELECT * FROM bots WHERE tenant_id = ? AND (id = ? OR slug = ?) LIMIT 1')
      .get(user.tenantId, req.params.id, req.params.id) as BotRow | undefined;
    if (!rawRow) {
      res.status(404).json({ error: '未找到该助手' });
      return;
    }
    if (!canUserMutateBotRow(appDb, user, rawRow)) {
      res.status(403).json({ error: '仅系统管理员或该自定义助手创建者可删除或卸载此助手' });
      return;
    }
    const existing = mapBotRow(rawRow);
    if (existing.roleType === 'coordinator') {
      res.status(400).json({ error: '空间总协调者 Telo Bot 不能移除' });
      return;
    }
    if (existing.isBuiltin) {
      appDb.db
        .prepare('UPDATE bots SET installed = 0, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(new Date().toISOString(), existing.id, user.tenantId);
      mirrorBotRowById(appDb, existing.id);
    } else {
      appDb.db.prepare('DELETE FROM bots WHERE id = ? AND tenant_id = ?').run(existing.id, user.tenantId);
      mirrorCampusDeleteToMysql(appDb.mysqlPool, 'bots', existing.id, user.tenantId);
    }
    res.json({ ok: true });
  });

  return router;
}
