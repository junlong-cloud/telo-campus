import React, { useState } from 'react';
import {
  ArrowUpRight,
  BarChart3,
  Clapperboard,
  Code2,
  Eye,
  FileText,
  Layers,
  Presentation,
  Sparkles,
  X
} from 'lucide-react';
import { TeloLogo } from './BotAvatar';

export type TaskCategoryId = 'doc' | 'data' | 'code' | 'microcourse' | 'courseware' | 'ppt';

export interface MountedSkillSelection {
  slug: string;
  label: string;
}

export interface OfficeExampleItem {
  id: string;
  label: string;
  skillSlug: string;
  skillLabel: string;
  templatePrompt: string;
}

export interface CreationTemplateCard {
  id: string;
  badge: string;
  title: string;
  subtitle: string;
  tone: 'amber' | 'sky' | 'emerald' | 'violet';
  previewKind: 'microcourse' | 'courseware' | 'ppt';
  skillSlug: string;
  skillLabel: string;
  previewHighlights: string[];
  deliverables: string[];
  templatePrompt: string;
}

export interface TaskCategorySpec {
  id: TaskCategoryId;
  label: string;
  group: 'office' | 'creation';
  defaultSkillSlug: string;
  defaultSkillLabel: string;
  placeholder: string;
  blankTemplate: string;
  officeExamples?: OfficeExampleItem[];
  creationTemplates?: CreationTemplateCard[];
}

export const TASK_CATEGORIES: TaskCategorySpec[] = [
  {
    id: 'doc',
    label: '创作文档',
    group: 'office',
    defaultSkillSlug: 'docx',
    defaultSkillLabel: 'Word 规范文档',
    placeholder: '描述要撰写的文档主题、受众与格式要求，或点下方示例填入结构化模板…',
    blankTemplate: [
      '文档标题：[请填写文档主题]',
      '文档类型：[教学大纲 / 实训指导书 / 工作简报 / 会议纪要]',
      '面向读者：[如：职业本科专业师生 / 二级学院]',
      '核心要点与素材：[请填写关键内容，或点左下角回形针上传参考资料]',
      '交付要求：先出结构化 Markdown 审阅，确认后导出规范 Word(.docx)'
    ].join('\n'),
    officeExamples: [
      {
        id: 'doc-weekly',
        label: '草拟一份教研室周工作简报',
        skillSlug: 'official-writing',
        skillLabel: '高校公文与简报',
        templatePrompt: [
          '文种与标题：教研室本周工作简报',
          '报送对象：[如：二级学院领导 / 教务处]',
          '本周核心进展：[请填写教学运行、实训建设、教研/科研推进事实与数据]',
          '存在问题与需协调事项：[请填写待解决堵点]',
          '下周重点计划：[请填写 2-3 项具体任务与节点]'
        ].join('\n')
      },
      {
        id: 'doc-syllabus',
        label: '设计一门职业本科课程教学大纲',
        skillSlug: 'course-syllabus-handout',
        skillLabel: '课程大纲与讲义',
        templatePrompt: [
          '课程名称：[请填写课程名，如《智能服装工艺设计》]',
          '所属专业与学情：[如：服装工程技术（职业本科）二年级]',
          '总学时与周次：[如：64 学时 / 16 周，实践学时占比 >60%]',
          '教学目标与核心模块：[请填写 3-5 个核心项目/章节方向]',
          '考核方式与权重：[如：过程实训 60% + 期末综合项目 40%]'
        ].join('\n')
      },
      {
        id: 'doc-minutes',
        label: '整理校企/教研会议纪要与待办清单',
        skillSlug: 'meeting-minutes',
        skillLabel: '会议纪要整理',
        templatePrompt: [
          '会议主题与时间：[请填写会议名称与日期]',
          '参会部门/对接人：[请填写主要参会人]',
          '会议原始记录或录音转写：[请粘贴要点，或直接上传录音转写/笔记文件]',
          '整理要求：按「达成结论 / 待拍板事项 / 行动清单（负责人+截止时间）」结构输出'
        ].join('\n')
      },
      {
        id: 'doc-lab-guide',
        label: '撰写实训指导书并导出规范 Word',
        skillSlug: 'docx',
        skillLabel: 'Word 规范文档',
        templatePrompt: [
          '课程名称：[请填写课程名]',
          '实训项目名称：[如：项目三 RFID 智能仓储与 MES 追溯实训]',
          '面向学情与课时：[如：职业本科二年级 · 4 学时]',
          '实训设备/软件环境：[请填写实训室器材或软件]',
          '输出结构：含学习目标、安全操作规程、分步任务单、常见问题排查与评分量表，确认后导出 .docx'
        ].join('\n')
      }
    ]
  },
  {
    id: 'data',
    label: '分析数据',
    group: 'office',
    defaultSkillSlug: 'data-analysis-sop',
    defaultSkillLabel: '数据分析与核算',
    placeholder: '上传表格或描述要统计核对的数据口径，支持自动跑脚本实算与出表…',
    blankTemplate: [
      '数据源说明：[请点回形针上传 .xlsx/.csv 表格，或直接粘贴关键数据]',
      '核心分析目标：[如：核对学时学分红线 / 分析成绩分布 / 问卷交叉统计]',
      '关键统计口径或红线：[如：实践学时 >60%、选修 >10%、公基 >25%]',
      '预期交付物：[汇总表 .xlsx + 异常项清单 + 分析结论摘要]'
    ].join('\n'),
    officeExamples: [
      {
        id: 'data-credit-check',
        label: '核对人培学时学分红线并生成汇总表',
        skillSlug: 'xlsx',
        skillLabel: 'Excel 公式工作簿',
        templatePrompt: [
          '专业与层次：[如：服装工程技术 · 职业本科（四年制）]',
          '待核对课程表：[请上传课程安排表 .xlsx/.csv 或粘贴清单]',
          '核对红线：总学时/总学分平衡、实践学时 >60%、选修 >10%、公共基础 >25%、专业拓展含必修与选修',
          '输出要求：使用脚本实算，列出全部偏差行，并导出带动态公式的汇总工作簿 .xlsx'
        ].join('\n')
      },
      {
        id: 'data-score-diag',
        label: '分析课程期末成绩分布与学情诊断',
        skillSlug: 'data-analysis-sop',
        skillLabel: '数据分析与核算',
        templatePrompt: [
          '课程名称与班级：[请填写课程名与班级/人数]',
          '成绩数据附件：[请上传成绩表 .xlsx/.csv]',
          '分析维度：分数段分布、及格率/优良率、薄弱题型或知识点定位、教学改进建议',
          '交付要求：输出实算统计表、异常样本预警与简明学情诊断报告'
        ].join('\n')
      },
      {
        id: 'data-survey-clean',
        label: '清洗调研问卷原始表并做交叉统计',
        skillSlug: 'data-check',
        skillLabel: '数据清洗与质检',
        templatePrompt: [
          '调研主题：[如：2027 级企业岗位能力与人才需求问卷]',
          '原始问卷表：[请上传回收数据 .xlsx/.csv]',
          '清洗规则：剔除空白/明显乱填样本，计算有效回收率，按企业规模/岗位类别做交叉统计',
          '交付要求：输出干净数据表 + 可直接放进调研报告的量化结论段'
        ].join('\n')
      },
      {
        id: 'data-enroll-trend',
        label: '对比近三年招生、实训与就业变化趋势',
        skillSlug: 'data-analysis-sop',
        skillLabel: '数据分析与核算',
        templatePrompt: [
          '对比专业/院系：[请填写专业名或院系]',
          '数据年份范围：[如：2024–2026 近三年]',
          '原始统计数据：[请上传统计表或粘贴分年数据]',
          '输出要求：计算同比增幅与结构占比，提炼 3 条面向校领导汇报的核心洞察'
        ].join('\n')
      }
    ]
  },
  {
    id: 'code',
    label: '代码开发',
    group: 'office',
    defaultSkillSlug: 'code-engineering',
    defaultSkillLabel: '代码开发与排障',
    placeholder: '描述要编写的脚本、工具网页或需排查的代码问题…',
    blankTemplate: [
      '开发目标：[请简述要实现的功能或要排查的问题]',
      '运行环境与语言：[如：Python 3 / Node.js / 单文件 HTML]',
      '输入与预期输出：[如：输入多个 Excel 表格 → 输出合并校验结果]',
      '验证要求：[请说明验收边界与测试样本]'
    ].join('\n'),
    officeExamples: [
      {
        id: 'code-batch-script',
        label: '编写表格批量清洗与汇总核对脚本',
        skillSlug: 'code-engineering',
        skillLabel: '代码开发与排障',
        templatePrompt: [
          '脚本用途：[如：批量合并各教研室上报的课程表并检查重复课程代码]',
          '输入文件格式：[如：多个 .xlsx / .csv 文件]',
          '处理规则与校验逻辑：[请写出字段名与异常判定规则]',
          '输出要求：提供完整可运行脚本、运行步骤及样例验证结果'
        ].join('\n')
      },
      {
        id: 'code-dashboard',
        label: '制作单页实训看板或课程展示网页',
        skillSlug: 'frontend-design',
        skillLabel: '交互网页设计',
        templatePrompt: [
          '页面主题：[如：专业建设成果展示页 / 实训室数据看板]',
          '核心板块与数据：[请填写 3-4 个核心展示模块]',
          '风格与终端：[清晰大屏与桌面端适配，离线单文件 HTML 可直接打开]',
          '交付要求：生成完整单文件 .html 并保证零外部依赖、零报错'
        ].join('\n')
      },
      {
        id: 'code-review-test',
        label: '排查代码 Bug 并补充自动化单元测试',
        skillSlug: 'review-tests',
        skillLabel: '代码复核与单测',
        templatePrompt: [
          '代码文件或片段：[请上传文件或粘贴待排查代码]',
          '报错现象或异常输入：[请描述复现步骤与错误信息]',
          '期望修复效果：[请说明正确行为与边界条件]',
          '交付要求：定位根因、给出最小补丁并附带可执行的回归测试'
        ].join('\n')
      },
      {
        id: 'code-api-doc',
        label: '梳理校内系统接口联调方案与调用代码',
        skillSlug: 'code-engineering',
        skillLabel: '代码开发与排障',
        templatePrompt: [
          '对接系统：[如：教务系统 / 若依平台 / OA 审批接口]',
          '接口说明或抓包样本：[请粘贴字段说明或上传接口文档]',
          '实现语言：[如：Java 11 / TypeScript / Python]',
          '输出要求：给出带鉴权签名、超时重试与异常兜底的完整调用示例'
        ].join('\n')
      }
    ]
  },
  {
    id: 'microcourse',
    label: '动画微课',
    group: 'creation',
    defaultSkillSlug: 'courseware-design',
    defaultSkillLabel: '课件与微课设计',
    placeholder: '描述微课课程名、核心知识点与时长，或从下方选一个模板开始…',
    blankTemplate: [
      '课程名称：[请填写课程名]',
      '核心知识点：[请填写本节微课聚焦的 1-2 个核心知识点]',
      '面向学情：[如：职业本科二年级学生]',
      '微课类型与时长：[5-8 分钟完整微课（导入→讲解→实操→总结） / 1-5 分钟知识点快讲]',
      '案例与交付要求：[结合企业真实场景，先输出分镜脚本与口播词，再生成可播放 HTML 动画演示页]'
    ].join('\n'),
    creationTemplates: [
      {
        id: 'mc-troubleshoot',
        badge: '实操微课 · 6分钟',
        title: '典型设备/产线故障排查四步法',
        subtitle: '情景故障导入 → 测量排查演示 → 根因动画拆解 → 随堂反思',
        tone: 'amber',
        previewKind: 'microcourse',
        skillSlug: 'courseware-design',
        skillLabel: '课件与微课设计',
        previewHighlights: [
          '00:00–00:50 真实车间/产线故障现象导入与任务目标',
          '00:50–02:40 关键信号/检测点定位与安全规范提醒',
          '02:40–04:50 四步排除法动态分步演示与读数对比',
          '04:50–06:00 常见误区复盘 + 1 道课后思考题'
        ],
        deliverables: ['微课分镜脚本 (.md)', '教师口播稿', '可播放 HTML 动画演示页'],
        templatePrompt: [
          '课程名称：[请填写课程名，如《智能产线运维与检测》]',
          '核心知识点：[如：典型故障四步排查法与关键参数判断]',
          '面向学情：[如：职业本科二年级学生]',
          '微课类型与时长：5-8 分钟实操微课（故障导入 → 原理剖析 → 四步排查 → 易错总结）',
          '案例与交付要求：结合真实工位案例，输出完整分镜脚本、口播词与可离线播放的 HTML 动画演示页'
        ].join('\n')
      },
      {
        id: 'mc-safety',
        badge: '安全规程 · 5分钟',
        title: '实训车间安全操作与应急处置微课',
        subtitle: '风险场景警示 → 三步标准验电/防护 → 错误操作对比动画',
        tone: 'sky',
        previewKind: 'microcourse',
        skillSlug: 'instructional-design',
        skillLabel: '教学与微课设计',
        previewHighlights: [
          '强视觉警示开场：3 个高频违规动作与后果对比',
          '标准化操作口诀：防护穿戴 → 状态确认 → 规范断停',
          '互动自查节点：暂停 5 秒让学生找出画面隐患',
          '配套课堂安全准入 3 题速测'
        ],
        deliverables: ['安全规程分镜脚本 (.md)', '隐患对比动效 HTML', '安全准入速测题'],
        templatePrompt: [
          '课程名称：[请填写课程名，如《工业机电实训安全》]',
          '核心知识点：[如：上机前安全检查与突发停机应急处置]',
          '面向学情：[如：职业本科实训入室前全员必修]',
          '微课类型与时长：5 分钟标准安全微课（警示案例 → 标准三步法 → 隐患找茬 → 总结）',
          '交付要求：突出红线规范与口诀记忆，输出分镜脚本、口播词及可交互 HTML 演示页'
        ].join('\n')
      },
      {
        id: 'mc-principle',
        badge: '工艺原理 · 7分钟',
        title: '核心工艺与数字孪生原理解析动画',
        subtitle: '传统工艺痛点 → 核心机制动画拆解 → 工业级应用效果对比',
        tone: 'emerald',
        previewKind: 'microcourse',
        skillSlug: 'courseware-design',
        skillLabel: '课件与微课设计',
        previewHighlights: [
          '抽象原理具象化：把内部工作流拆成 4 个可视步骤',
          '前后对比视图：传统人工方式 vs 数智化工艺效率',
          '融入课程思政：精益工匠精神与产业升级脉络',
          '支持课堂暂停逐帧讲解'
        ],
        deliverables: ['原理拆解分镜稿 (.md)', '可逐帧控制 HTML 原理动画', 'PPT 讲解要点'],
        templatePrompt: [
          '课程名称：[请填写课程名，如《智能服装工艺设计》]',
          '核心知识点：[如：3D 虚拟试衣与工业版型自动修正原理]',
          '面向学情：[如：职业本科专业核心课二年级]',
          '微课类型与时长：6-8 分钟原理解析微课（痛点对比 → 核心机制拆解 → 产线案例 → 思政升华）',
          '交付要求：输出分镜脚本、口播词，并制作支持点击分步播放的 HTML 原理动画页'
        ].join('\n')
      },
      {
        id: 'mc-quick-clip',
        badge: '高频错题 · 3分钟',
        title: '单一知识点 / 错题快讲短视频',
        subtitle: '1–5 分钟直击痛点：典型错因还原 → 一句话破题 → 变式巩固',
        tone: 'violet',
        previewKind: 'microcourse',
        skillSlug: 'courseware-design',
        skillLabel: '课件与微课设计',
        previewHighlights: [
          '不做冗长开场，前 15 秒直接抛出高频易错点',
          '动态高亮拆解关键公式/步骤差异',
          '1 道同源变式题即时检验是否真懂',
          '适合嵌入学习通章节做碎片化复习'
        ],
        deliverables: ['3 分钟短视频分镜脚本 (.md)', '竖屏/横屏双适配 HTML 动效页'],
        templatePrompt: [
          '课程名称：[请填写课程名]',
          '核心错题/单点知识：[请粘贴典型错题或单个易混概念]',
          '面向学情：[如：课后复习 / 考前冲刺学生]',
          '微课类型与时长：1-5 分钟单点快讲短视频（直接抛错因 → 破题演示 → 1 题巩固）',
          '交付要求：节奏紧凑干脆，输出精简分镜口播稿与可播放 HTML 快讲动画页'
        ].join('\n')
      }
    ]
  },
  {
    id: 'courseware',
    label: '动态课件',
    group: 'creation',
    defaultSkillSlug: 'frontend-design',
    defaultSkillLabel: '动态交互课件',
    placeholder: '描述要做的交互原理演示、可调参数或随堂互动要求，或从下方选模板…',
    blankTemplate: [
      '课程名称：[请填写课程名]',
      '交互演示主题：[请填写要可视化/可动手调节的核心原理]',
      '可调节参数与实时反馈：[请列 2-3 个滑块/开关参数及联动变化结果]',
      '随堂检测要求：[如：附带 3 道情景选择题并即时给解析]',
      '运行要求：输出单文件离线可运行 HTML 课件，支持课堂大屏投影演示'
    ].join('\n'),
    creationTemplates: [
      {
        id: 'cw-slider-sim',
        badge: '参数联动 · HTML',
        title: '参数滑块联动原理可视化课件',
        subtitle: '课堂拖动参数实时驱动曲线、结构状态与计算数值联动变化',
        tone: 'sky',
        previewKind: 'courseware',
        skillSlug: 'frontend-design',
        skillLabel: '动态交互课件',
        previewHighlights: [
          '左侧 2–3 个核心工况参数滑块 + 一键恢复默认/极限工况',
          '右侧实时 SVG/Canvas 曲线或结构联动图，中文标注清晰',
          '自动同步展示公式推导数值与安全阈值预警状态',
          '纯单文件 HTML，教室无外网也能直接打开演示'
        ],
        deliverables: ['单文件交互 HTML 课件', '课堂演示使用说明'],
        templatePrompt: [
          '课程名称：[请填写课程名]',
          '交互演示主题：[如：核心工艺/电路/力学参数变化对输出结果的影响]',
          '可调节参数（2-3个）：[请写出参数名、范围与联动规律]',
          '大屏视觉要求：清晰中文图注、实时状态仪表盘与极限工况一键对比',
          '交付要求：生成零外网依赖的单文件 HTML 交互课件，含 2 道随堂检测题'
        ].join('\n')
      },
      {
        id: 'cw-line-balance',
        badge: '产线推演 · HTML',
        title: '工艺流程与产线节拍均衡交互页',
        subtitle: '逐步高亮工序流转、实时识别瓶颈工位并模拟调整负载',
        tone: 'amber',
        previewKind: 'courseware',
        skillSlug: 'frontend-design',
        skillLabel: '动态交互课件',
        previewHighlights: [
          '完整工序流程图支持「自动播放 / 单步推演 / 暂停讲解」',
          '调节各工位人数或作业时间，自动重算产线平衡率与瓶颈高亮',
          '适合缝制产线、智能制造、物流调度等专业课堂实操',
          '一键导出当前优化方案对比表'
        ],
        deliverables: ['产线节拍交互 HTML 课件', '工位配置示例数据'],
        templatePrompt: [
          '课程名称：[请填写课程名，如《服装智能制造与产线管理》]',
          '交互演示主题：[如：缝制吊挂产线节拍平衡与瓶颈优化推演]',
          '工序清单与默认工时：[请列 5-8 个主要工序，或由助手按专业生成典型样本]',
          '交互功能：支持调整工位人数/工时、自动标红瓶颈工位并实时计算产线平衡率',
          '交付要求：生成单文件可离线运行的交互式 HTML 课件'
        ].join('\n')
      },
      {
        id: 'cw-hotspot',
        badge: '结构拆解 · HTML',
        title: '核心设备/总成结构热点标注图谱',
        subtitle: '点击零部件热点展开内部原理、常见故障与维保要点卡片',
        tone: 'emerald',
        previewKind: 'courseware',
        skillSlug: 'frontend-design',
        skillLabel: '动态交互课件',
        previewHighlights: [
          '高清矢量结构示意 + 6–8 个可点击编号热点',
          '支持「学习模式（点看原理）」与「自测模式（盲点识别部件）」一键切换',
          '右侧同步联动显示结构功能、参数规格与典型故障现象',
          '适合机械、汽车、纺织装备、电子硬件类教学'
        ],
        deliverables: ['热点拆解交互 HTML 课件', '学习/自测双模式'],
        templatePrompt: [
          '课程名称：[请填写课程名]',
          '结构拆解对象：[如：核心设备/总成/智能终端结构图]',
          '核心部件清单（6-8项）：[请列出重点部件，或由助手按国标补齐]',
          '交互模式：支持「点击看原理与故障」与「课堂盲测辨识」双模式切换',
          '交付要求：生成高对比度课堂投屏友好的单文件 HTML 交互课件'
        ].join('\n')
      },
      {
        id: 'cw-quiz',
        badge: '随堂测验 · HTML',
        title: '情景闯关式随堂测验与即时解析',
        subtitle: '嵌入课堂大屏抢答、即时错因剖析与知识点掌握度雷达图',
        tone: 'violet',
        previewKind: 'courseware',
        skillSlug: 'quiz-grading-review',
        skillLabel: '测验设计与讲评',
        previewHighlights: [
          '5 道贴近企业真实工单的情景单选/多选/判断题',
          '作答后立即高亮正误、展示逐项错因剖析与对应知识点回顾',
          '结束页自动生成本次测验薄弱知识点统计',
          '支持教师课堂大屏投屏领做或发给学生自测'
        ],
        deliverables: ['互动测验 HTML 课件', '配套题库与评分解析 (.md)'],
        templatePrompt: [
          '课程名称：[请填写课程名]',
          '考查知识点范围：[请填写本节课 2-3 个重点内容]',
          '题量与难度：[如：5 道情景应用题，中等偏实操难度]',
          '交互要求：作答即时判分、展示详细错因解析与最终知识掌握度汇总',
          '交付要求：输出可直接浏览器打开的单文件 HTML 随堂测验课件'
        ].join('\n')
      }
    ]
  },
  {
    id: 'ppt',
    label: '制作PPT',
    group: 'creation',
    defaultSkillSlug: 'pptx',
    defaultSkillLabel: 'PPT 演示文稿',
    placeholder: '描述汇报或授课主题、受众与建议页数，或从下方选一套 PPT 版式模板…',
    blankTemplate: [
      'PPT 主题：[请填写汇报或课程名称]',
      '使用场合与受众：[如：校领导专题汇报 / 专业教学公开课 / 实训答辩]',
      '建议页数与风格：[如：12-15 页，高校严谨商务/教学清爽风格]',
      '核心章节与关键数据：[请列出要点或点回形针上传底稿文件]',
      '交付要求：先确认逐页大纲，确认后直接导出可编辑 .pptx 文件'
    ].join('\n'),
    creationTemplates: [
      {
        id: 'ppt-project-report',
        badge: '项目汇报 · 12页',
        title: '专业建设与阶段成果汇报 PPT',
        subtitle: '建设背景 → 核心指标 KPI → 四大举措 → 实证案例 → 下阶段路线图',
        tone: 'amber',
        previewKind: 'ppt',
        skillSlug: 'pptx',
        skillLabel: 'PPT 演示文稿',
        previewHighlights: [
          '结构紧扣高校评审视角：痛点—目标—路径—成效—计划闭环',
          '内置大字 KPI 总览页、对比矩阵页与时间轴路线图版式',
          '每页严控 3–4 条核心结论，拒绝大段文字堆砌',
          '确认逐页大纲后一键生成可编辑原生 .pptx'
        ],
        deliverables: ['逐页结构大纲 (.md)', '可编辑原生演示稿 (.pptx)'],
        templatePrompt: [
          '汇报主题：[如：职业本科专业建设与资源孪生平台阶段汇报]',
          '汇报对象与场合：[如：校领导 / 教务处专题汇报会]',
          '建议页数：12-14 页（封面 + 背景痛点 + 核心KPI + 建设路径 + 实证成果 + 下一步计划）',
          '核心数据与素材：[请填写关键成效数字，或上传已有方案文档]',
          '交付要求：先输出逐页大纲与版式规划，我确认后再生成规范可编辑 .pptx'
        ].join('\n')
      },
      {
        id: 'ppt-class-deck',
        badge: '课堂授课 · 15页',
        title: '理实一体化课程授课课件 PPT',
        subtitle: '学习目标 → 情景任务导入 → 知识精讲 → 实操步骤 → 随堂巩固',
        tone: 'sky',
        previewKind: 'ppt',
        skillSlug: 'ppt-outline',
        skillLabel: 'PPT 教学大纲与成稿',
        previewHighlights: [
          '贴合 2 课时理实一体教学节奏，含任务书与分组实操指引页',
          '每页附带简明教师讲稿备注（Speaker Notes）',
          '重点公式/操作步骤视觉分区清晰，后排学生也能看清',
          '支持先审大纲再自动导出原生 .pptx'
        ],
        deliverables: ['教学课件逐页大纲', '带演讲者备注的可编辑 .pptx'],
        templatePrompt: [
          '课程名称与章节：[请填写课程名与本节课题]',
          '面向学情与课时：[如：职业本科二年级 · 2 课时（90分钟）]',
          '核心重难点：[请列 2-3 个必须讲透的知识点与实操技能]',
          '教学活动设计：[含导入案例、分步示范、随堂互动与课后任务]',
          '交付要求：先确认逐页大纲，再导出带教师备注的可编辑 .pptx 课件'
        ].join('\n')
      },
      {
        id: 'ppt-data-insight',
        badge: '数据洞察 · 10页',
        title: '调研数据与量化对比分析 PPT',
        subtitle: '核心结论先行 → 行业/供给对比图表页 → 缺口诊断 → 决策建议',
        tone: 'emerald',
        previewKind: 'ppt',
        skillSlug: 'ppt-data-slide',
        skillLabel: '数据可视化 PPT',
        previewHighlights: [
          '遵循咨询级「结论做标题 + 图表做论据」表达法',
          '自动搭配 KPI 卡片、柱状/趋势图与红线达标对比页',
          '每条数据标明来源口径，方便直接用于专业申报答辩',
          '原生图表与表格在 PowerPoint/WPS 中可二次微调'
        ],
        deliverables: ['数据故事线大纲', '含原生图表页的 .pptx'],
        templatePrompt: [
          '分析汇报主题：[如：服装工程技术专业人才供需与调研数据汇报]',
          '数据源文件：[请上传统计表/调研报告，或直接粘贴核心数据]',
          '核心受众与关注点：[如：专业申报评审专家 / 学院领导]',
          '建议页数：10-12 页（结论先行 + 分维度数据图页 + 建议落脚点）',
          '交付要求：先确认逐页图表与结论大纲，再生成可编辑 .pptx'
        ].join('\n')
      },
      {
        id: 'ppt-defense',
        badge: '答辩评审 · 10页',
        title: '教改课题 / 教学能力大赛答辩 PPT',
        subtitle: '问题聚焦 → 创新点提炼 → 实施实证 → 推广价值（评委友好结构）',
        tone: 'violet',
        previewKind: 'ppt',
        skillSlug: 'pptx',
        skillLabel: 'PPT 演示文稿',
        previewHighlights: [
          '严格围绕 8 分钟答辩节奏控制页数与信息密度',
          '专设「创新亮点对比表」与「真实教学实证证据页」',
          '帮你在有限时间里把评委最关心的评分点讲透',
          '附每页建议讲述时长分配'
        ],
        deliverables: ['8 分钟答辩结构稿', '可编辑高颜值答辩 .pptx'],
        templatePrompt: [
          '答辩项目/课题名称：[请填写课题或参赛作品名称]',
          '评审类别与限时：[如：省级教改课题结题 / 教学能力大赛 · 限 8 分钟]',
          '核心创新点（2-3条）：[请简述最大亮点与实证成效]',
          '已有佐证材料：[请补充数据、获奖或学生成果]',
          '交付要求：先出含时长分配的逐页大纲，确认后导出可编辑 .pptx'
        ].join('\n')
      }
    ]
  }
];

interface TaskLauncherHomeProps {
  greetingTitle: string;
  greetingSubtitle: string;
  selectedCategoryId: TaskCategoryId;
  onSelectCategory: (cat: TaskCategorySpec) => void;
  onPickOfficeExample: (cat: TaskCategorySpec, item: OfficeExampleItem) => void;
  onUseCreationTemplate: (cat: TaskCategorySpec, tpl: CreationTemplateCard) => void;
  composerSlot: React.ReactNode;
}

const CategoryIcon: React.FC<{ id: TaskCategoryId }> = ({ id }) => {
  switch (id) {
    case 'doc':
      return <FileText size={14} />;
    case 'data':
      return <BarChart3 size={14} />;
    case 'code':
      return <Code2 size={14} />;
    case 'microcourse':
      return <Clapperboard size={14} />;
    case 'courseware':
      return <Layers size={14} />;
    case 'ppt':
      return <Presentation size={14} />;
  }
};

const TemplateCoverArt: React.FC<{ tpl: CreationTemplateCard }> = ({ tpl }) => {
  if (tpl.previewKind === 'microcourse') {
    return (
      <div className={`task-tpl-cover tone-${tpl.tone}`} aria-hidden="true">
        <span className="task-tpl-badge">{tpl.badge}</span>
        <div className="task-tpl-art-stage">
          <div className="task-tpl-art-play">▶</div>
          <div className="task-tpl-art-timeline">
            <span style={{ width: '36%' }} />
            <span style={{ width: '28%' }} />
            <span style={{ width: '24%' }} />
          </div>
        </div>
      </div>
    );
  }
  if (tpl.previewKind === 'courseware') {
    return (
      <div className={`task-tpl-cover tone-${tpl.tone}`} aria-hidden="true">
        <span className="task-tpl-badge">{tpl.badge}</span>
        <div className="task-tpl-art-interactive">
          <div className="task-tpl-art-sliders">
            <div className="task-tpl-slider-bar"><i style={{ left: '64%' }} /></div>
            <div className="task-tpl-slider-bar"><i style={{ left: '38%' }} /></div>
          </div>
          <div className="task-tpl-art-wave">
            <span style={{ height: '38%' }} />
            <span style={{ height: '68%' }} />
            <span style={{ height: '52%' }} />
            <span style={{ height: '86%' }} />
            <span style={{ height: '60%' }} />
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={`task-tpl-cover tone-${tpl.tone}`} aria-hidden="true">
      <span className="task-tpl-badge">{tpl.badge}</span>
      <div className="task-tpl-art-slide">
        <div className="task-tpl-art-slide-head" />
        <div className="task-tpl-art-slide-cols">
          <div className="task-tpl-art-kpi" />
          <div className="task-tpl-art-kpi" />
          <div className="task-tpl-art-kpi" />
        </div>
      </div>
    </div>
  );
};

export const TaskLauncherHome: React.FC<TaskLauncherHomeProps> = ({
  greetingTitle,
  greetingSubtitle,
  selectedCategoryId,
  onSelectCategory,
  onPickOfficeExample,
  onUseCreationTemplate,
  composerSlot
}) => {
  const [previewTpl, setPreviewTpl] = useState<CreationTemplateCard | null>(null);

  const activeCategory =
    TASK_CATEGORIES.find((c) => c.id === selectedCategoryId) || TASK_CATEGORIES[0];
  const officeCategories = TASK_CATEGORIES.filter((c) => c.group === 'office');
  const creationCategories = TASK_CATEGORIES.filter((c) => c.group === 'creation');

  return (
    <div className="task-launcher-home" data-testid="task-launcher-home">
      <div className="task-launcher-inner">
        <div className="task-launcher-hero">
          <TeloLogo size={42} motion="interactive" follow="page" seed="chat-home" />
          <div className="task-launcher-hero-text">
            <h2>{greetingTitle}</h2>
            <p>{greetingSubtitle}</p>
          </div>
        </div>

        {/* WorkBuddy-style category pills right above the centered composer */}
        <div className="task-cat-bar" role="tablist" aria-label="任务类型">
          {officeCategories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={cat.id === activeCategory.id}
              className={`task-cat-pill ${cat.id === activeCategory.id ? 'active' : ''}`}
              onClick={() => onSelectCategory(cat)}
            >
              <CategoryIcon id={cat.id} />
              <span>{cat.label}</span>
            </button>
          ))}
          <span className="task-cat-divider" aria-hidden="true" />
          {creationCategories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={cat.id === activeCategory.id}
              className={`task-cat-pill is-creation ${cat.id === activeCategory.id ? 'active' : ''}`}
              onClick={() => onSelectCategory(cat)}
            >
              <CategoryIcon id={cat.id} />
              <span>{cat.label}</span>
            </button>
          ))}
        </div>

        {/* Centered real Composer */}
        <div className="task-launcher-composer-slot">{composerSlot}</div>

        {/* Below Composer: Office -> 4 starter prompt pills; Creation -> 4 visual template cards */}
        {activeCategory.group === 'office' && activeCategory.officeExamples ? (
          <div className="task-example-list" data-testid="task-office-examples">
            {activeCategory.officeExamples.map((item) => (
              <button
                key={item.id}
                type="button"
                className="task-example-pill"
                onClick={() => onPickOfficeExample(activeCategory, item)}
              >
                <span>{item.label}</span>
                <ArrowUpRight size={14} className="task-example-arrow" />
              </button>
            ))}
          </div>
        ) : null}

        {activeCategory.group === 'creation' && activeCategory.creationTemplates ? (
          <div className="task-tpl-grid" data-testid="task-creation-templates">
            {activeCategory.creationTemplates.map((tpl) => (
              <article key={tpl.id} className="task-tpl-card">
                <TemplateCoverArt tpl={tpl} />
                <div className="task-tpl-body">
                  <div className="task-tpl-title">{tpl.title}</div>
                  <p className="task-tpl-sub">{tpl.subtitle}</p>
                  <div className="task-tpl-actions">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => setPreviewTpl(tpl)}
                    >
                      <Eye size={13} />
                      <span>预览</span>
                    </button>
                    <button
                      type="button"
                      className="btn primary sm"
                      onClick={() => onUseCreationTemplate(activeCategory, tpl)}
                    >
                      <span>使用</span>
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : null}
      </div>

      {/* Template Preview Modal */}
      {previewTpl && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`预览模板：${previewTpl.title}`}
          onClick={() => setPreviewTpl(null)}
        >
          <div
            className="task-tpl-modal"
            data-testid="task-template-preview-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="task-tpl-modal-head">
              <div>
                <span className="task-tpl-modal-skill">
                  <Sparkles size={12} />
                  <span>关联技能：{previewTpl.skillLabel}</span>
                </span>
                <h3>{previewTpl.title}</h3>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭模板预览"
                onClick={() => setPreviewTpl(null)}
              >
                <X size={16} />
              </button>
            </div>

            <TemplateCoverArt tpl={previewTpl} />

            <div className="task-tpl-modal-sec">
              <div className="task-tpl-modal-label">模板结构与演示看点</div>
              <ul className="task-tpl-modal-list">
                {previewTpl.previewHighlights.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
            </div>

            <div className="task-tpl-modal-sec">
              <div className="task-tpl-modal-label">预期交付产物</div>
              <div className="task-tpl-modal-chips">
                {previewTpl.deliverables.map((d) => (
                  <span key={d} className="task-tpl-deliver-chip">
                    {d}
                  </span>
                ))}
              </div>
            </div>

            <div className="task-tpl-modal-sec">
              <div className="task-tpl-modal-label">点击「使用此模板」后将自动填入的结构化提示词</div>
              <pre className="task-tpl-modal-pre">{previewTpl.templatePrompt}</pre>
            </div>

            <div className="task-tpl-modal-foot">
              <button type="button" className="btn ghost sm" onClick={() => setPreviewTpl(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn primary sm"
                onClick={() => {
                  const chosen = previewTpl;
                  setPreviewTpl(null);
                  onUseCreationTemplate(activeCategory, chosen);
                }}
              >
                使用此模板
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
