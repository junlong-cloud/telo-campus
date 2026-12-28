import React, { useState } from 'react';
import {
  ArrowUpRight,
  Eye,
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
    defaultSkillLabel: 'Word 文档',
    placeholder: '今天帮你写点什么？输入 @ 召唤助手，/ 调用技能与指令',
    blankTemplate: '文档主题：\n主要内容或要点：',
    officeExamples: [
      {
        id: 'doc-weekly',
        label: '帮我写一份不流水账的教研室周报',
        skillSlug: 'official-writing',
        skillLabel: '高校公文与简报',
        templatePrompt: '汇报对象：\n本周主要工作：\n下周重点计划：'
      },
      {
        id: 'doc-syllabus',
        label: '设计一门本科/职本课程教学大纲',
        skillSlug: 'course-syllabus-handout',
        skillLabel: '课程大纲与讲义',
        templatePrompt: '课程名：\n专业与总学时：'
      },
      {
        id: 'doc-minutes',
        label: '整理一个会议纪要与待办清单',
        skillSlug: 'meeting-minutes',
        skillLabel: '会议纪要整理',
        templatePrompt: '会议主题：\n原始要点或记录：（可直接粘贴或点左下角传文件）'
      },
      {
        id: 'doc-lab-guide',
        label: '撰写实训指导书并导出 Word',
        skillSlug: 'docx',
        skillLabel: 'Word 文档',
        templatePrompt: '课程名：\n实训项目名称：'
      }
    ]
  },
  {
    id: 'data',
    label: '分析数据',
    group: 'office',
    defaultSkillSlug: 'data-analysis-sop',
    defaultSkillLabel: '数据分析',
    placeholder: '上传表格或说出要统计核对的内容，自动脚本实算并出表…',
    blankTemplate: '数据文件：（点左下角上传表格）\n想统计或核对什么：',
    officeExamples: [
      {
        id: 'data-credit-check',
        label: '核对人培学时学分红线并出汇总表',
        skillSlug: 'xlsx',
        skillLabel: 'Excel 表格核算',
        templatePrompt: '专业名称：\n课程表文件：（点左下角上传）'
      },
      {
        id: 'data-score-diag',
        label: '分析课程期末成绩分布与薄弱知识点',
        skillSlug: 'data-analysis-sop',
        skillLabel: '数据分析',
        templatePrompt: '课程名与班级：\n成绩表文件：（点左下角上传）'
      },
      {
        id: 'data-survey-clean',
        label: '清洗调研问卷并自动做汇总统计',
        skillSlug: 'data-check',
        skillLabel: '数据清洗质检',
        templatePrompt: '调研主题：\n问卷数据文件：（点左下角上传）'
      },
      {
        id: 'data-enroll-trend',
        label: '对比近三年招生与就业变化趋势',
        skillSlug: 'data-analysis-sop',
        skillLabel: '数据分析',
        templatePrompt: '专业或院系：\n统计表文件：（点左下角上传）'
      }
    ]
  },
  {
    id: 'code',
    label: '代码开发',
    group: 'office',
    defaultSkillSlug: 'code-engineering',
    defaultSkillLabel: '代码开发',
    placeholder: '描述要写的小工具、网页或遇到的代码报错…',
    blankTemplate: '想实现什么功能：\n补充说明或报错：',
    officeExamples: [
      {
        id: 'code-batch-script',
        label: '写一个表格批量汇总与查重脚本',
        skillSlug: 'code-engineering',
        skillLabel: '代码开发',
        templatePrompt: '要处理哪些表格：\n汇总或检查规则：'
      },
      {
        id: 'code-dashboard',
        label: '做一个课程或专业成果展示网页',
        skillSlug: 'frontend-design',
        skillLabel: '网页设计',
        templatePrompt: '页面主题：\n想展示哪几个板块：'
      },
      {
        id: 'code-review-test',
        label: '帮我排查代码报错并给出修复方案',
        skillSlug: 'review-tests',
        skillLabel: '代码排错',
        templatePrompt: '报错现象：\n相关代码或文件：'
      },
      {
        id: 'code-api-doc',
        label: '生成校内系统接口对接示例代码',
        skillSlug: 'code-engineering',
        skillLabel: '代码开发',
        templatePrompt: '对接的系统：\n接口说明或文档：'
      }
    ]
  },
  {
    id: 'microcourse',
    label: '动画微课',
    group: 'creation',
    defaultSkillSlug: 'courseware-design',
    defaultSkillLabel: '动画微课',
    placeholder: '告诉我要做什么课程的微课、讲哪个知识点，或点下方模板直接开始…',
    blankTemplate: '课程名：\n知识点：\n时长：（如 5 分钟）',
    creationTemplates: [
      {
        id: 'mc-troubleshoot',
        badge: '实操微课 · 6分钟',
        title: '设备/产线故障排查四步法',
        subtitle: '情景导入 → 排查演示 → 根因动画 → 易错总结',
        tone: 'amber',
        previewKind: 'microcourse',
        skillSlug: 'courseware-design',
        skillLabel: '动画微课',
        previewHighlights: [
          '00:00–00:50 真实工位故障现象导入',
          '00:50–02:40 关键检测点与安全操作提醒',
          '02:40–04:50 四步排除法分步动画演示',
          '04:50–06:00 常见误区复盘 + 思考题'
        ],
        deliverables: ['微课分镜脚本', '教师口播稿', '动画演示页'],
        templatePrompt: '课程名：\n要讲的故障或知识点：\n时长：约 6 分钟'
      },
      {
        id: 'mc-safety',
        badge: '安全规程 · 5分钟',
        title: '实训车间安全操作与应急微课',
        subtitle: '风险警示 → 三步标准操作 → 隐患找茬对比',
        tone: 'sky',
        previewKind: 'microcourse',
        skillSlug: 'instructional-design',
        skillLabel: '动画微课',
        previewHighlights: [
          '3 个高频违规动作与后果对比开场',
          '防护穿戴 → 状态确认 → 规范断停口诀',
          '内置画面隐患自查互动节点',
          '附课堂安全准入 3 题速测'
        ],
        deliverables: ['安全微课分镜稿', '对比演示动画', '安全准入速测题'],
        templatePrompt: '课程名：\n安全操作主题：\n时长：约 5 分钟'
      },
      {
        id: 'mc-principle',
        badge: '工艺原理 · 7分钟',
        title: '核心工艺与原理解析动画微课',
        subtitle: '痛点对比 → 原理分步拆解 → 产业应用案例',
        tone: 'emerald',
        previewKind: 'microcourse',
        skillSlug: 'courseware-design',
        skillLabel: '动画微课',
        previewHighlights: [
          '把抽象原理拆成 4 个可视步骤逐帧演示',
          '传统做法 vs 数智化工艺直观对比',
          '自然融入产业升级与工匠精神案例',
          '课堂可随时暂停讲解细节'
        ],
        deliverables: ['原理分镜脚本', '逐帧演示动画页', '讲解要点'],
        templatePrompt: '课程名：\n要拆解的原理或工艺：\n时长：约 7 分钟'
      },
      {
        id: 'mc-quick-clip',
        badge: '高频错题 · 3分钟',
        title: '单一知识点 / 错题快讲短视频',
        subtitle: '1–5 分钟直击易错点：错因还原 → 一句话破题',
        tone: 'violet',
        previewKind: 'microcourse',
        skillSlug: 'courseware-design',
        skillLabel: '动画微课',
        previewHighlights: [
          '前 15 秒直接抛出高频错题，不兜圈子',
          '动态高亮对比正确与错误思路差异',
          '结尾附 1 道变式题巩固检验',
          '适合挂在学习通章节给学生课后复习'
        ],
        deliverables: ['3 分钟快讲分镜稿', '动画演示页'],
        templatePrompt: '课程名：\n易错题或知识点：\n时长：约 3 分钟'
      }
    ]
  },
  {
    id: 'courseware',
    label: '动态课件',
    group: 'creation',
    defaultSkillSlug: 'frontend-design',
    defaultSkillLabel: '动态课件',
    placeholder: '说出要动态演示的课程和主题，AI 自动设计交互效果与随堂互动…',
    blankTemplate: '课程名：\n演示主题：',
    creationTemplates: [
      {
        id: 'cw-slider-sim',
        badge: '原理互动',
        title: '课堂参数联动原理动态课件',
        subtitle: '拖动数值实时看曲线、状态与结果变化',
        tone: 'sky',
        previewKind: 'courseware',
        skillSlug: 'frontend-design',
        skillLabel: '动态课件',
        previewHighlights: [
          'AI 自动匹配 2–3 个典型教学参数滑块',
          '右侧实时联动曲线或结构示意，中文标注清晰',
          '一键切换正常工况与极限工况对比',
          '离线可打开，适合教室大屏投屏演示'
        ],
        deliverables: ['交互式动态课件', '课堂演示说明'],
        templatePrompt: '课程名：\n想动态演示的原理：'
      },
      {
        id: 'cw-line-balance',
        badge: '流程推演',
        title: '工艺流程与产线节拍动态课件',
        subtitle: '单步高亮工序流转，自动标出瓶颈环节',
        tone: 'amber',
        previewKind: 'courseware',
        skillSlug: 'frontend-design',
        skillLabel: '动态课件',
        previewHighlights: [
          '支持自动播放、单步推进与暂停讲解',
          '调整工位安排可实时看产线平衡率变化',
          '适合服装缝制、智能制造、物流调度类课程',
          '可直观演示优化前后效率对比'
        ],
        deliverables: ['流程推演动态课件', '典型工位示例'],
        templatePrompt: '课程名：\n工艺或流程名称：'
      },
      {
        id: 'cw-hotspot',
        badge: '结构拆解',
        title: '核心设备/部件热点拆解图谱',
        subtitle: '点击部位看内部原理、规格与常见故障',
        tone: 'emerald',
        previewKind: 'courseware',
        skillSlug: 'frontend-design',
        skillLabel: '动态课件',
        previewHighlights: [
          '清晰矢量结构图 + 可点击部位热点卡片',
          '支持「课堂讲解模式」与「随堂盲测模式」切换',
          '右侧同步展示部件作用与常见故障排查',
          '适合机械、汽车、纺织装备、硬件类教学'
        ],
        deliverables: ['热点拆解交互课件', '讲解/盲测双模式'],
        templatePrompt: '课程名：\n要拆解的设备或部件：'
      },
      {
        id: 'cw-quiz',
        badge: '随堂测验',
        title: '情景闯关式随堂测验与解析',
        subtitle: '课堂大屏互动答题、即时判分与错因解析',
        tone: 'violet',
        previewKind: 'courseware',
        skillSlug: 'quiz-grading-review',
        skillLabel: '随堂测验课件',
        previewHighlights: [
          '贴近真实工作场景的情景选择与判断题',
          '点选答案立刻出正误与对应知识点解析',
          '测完自动统计本班薄弱知识点',
          '支持教师大屏领做或学生课后自测'
        ],
        deliverables: ['互动测验课件', '配套题库与解析'],
        templatePrompt: '课程名：\n考查知识点：\n题量：5 题'
      }
    ]
  },
  {
    id: 'ppt',
    label: '制作PPT',
    group: 'creation',
    defaultSkillSlug: 'pptx',
    defaultSkillLabel: '制作 PPT',
    placeholder: '说出汇报或授课主题，先确认逐页大纲，再导出可编辑 PPT…',
    blankTemplate: '主题：\n汇报/授课对象：\n大概页数：（如 12 页）',
    creationTemplates: [
      {
        id: 'ppt-project-report',
        badge: '项目汇报 · 12页',
        title: '专业建设与阶段成果汇报 PPT',
        subtitle: '背景痛点 → 核心指标 → 建设举措 → 实证成效',
        tone: 'amber',
        previewKind: 'ppt',
        skillSlug: 'pptx',
        skillLabel: '制作 PPT',
        previewHighlights: [
          '高校评审视角闭环：背景—目标—举措—成效—计划',
          '内置 KPI 总览页、对比矩阵与推进路线图',
          '每页提炼 3–4 条要点，告别密密麻麻文字',
          '先审大纲，确认后一键导可编辑 .pptx'
        ],
        deliverables: ['逐页结构大纲', '可编辑 .pptx 文件'],
        templatePrompt: '汇报主题：\n汇报对象：\n大概页数：12 页'
      },
      {
        id: 'ppt-class-deck',
        badge: '课堂授课 · 15页',
        title: '理实一体化课程授课课件 PPT',
        subtitle: '学习目标 → 任务导入 → 知识精讲 → 实操步骤',
        tone: 'sky',
        previewKind: 'ppt',
        skillSlug: 'ppt-outline',
        skillLabel: '制作教学 PPT',
        previewHighlights: [
          '贴合 2 课时理实一体课堂节奏，含任务单与分组实操页',
          '每页附带简明教师讲稿备注',
          '重点公式与操作步骤放大加粗，后排也能看清',
          '确认大纲后直接导出可编辑 .pptx'
        ],
        deliverables: ['逐页教学大纲', '带备注的可编辑 .pptx'],
        templatePrompt: '课程名与章节：\n授课课时：2 课时\n大概页数：15 页'
      },
      {
        id: 'ppt-data-insight',
        badge: '数据汇报 · 10页',
        title: '调研数据与量化对比分析 PPT',
        subtitle: '结论先行 → 图表佐证 → 缺口诊断 → 对策建议',
        tone: 'emerald',
        previewKind: 'ppt',
        skillSlug: 'ppt-data-slide',
        skillLabel: '数据可视化 PPT',
        previewHighlights: [
          '采用「结论做标题 + 图表做论据」清晰版式',
          '自动搭配 KPI 卡片与柱状/趋势对比页',
          '数据标注来源口径，方便直接用于答辩汇报',
          '导出后可在 PowerPoint / WPS 里二次微调'
        ],
        deliverables: ['数据汇报大纲', '含图表页的可编辑 .pptx'],
        templatePrompt: '汇报主题：\n数据材料：（可点左下角上传）\n大概页数：10 页'
      },
      {
        id: 'ppt-defense',
        badge: '答辩评审 · 10页',
        title: '教改课题 / 教学大赛答辩 PPT',
        subtitle: '问题聚焦 → 创新亮点 → 教学实证 → 推广价值',
        tone: 'violet',
        previewKind: 'ppt',
        skillSlug: 'pptx',
        skillLabel: '制作 PPT',
        previewHighlights: [
          '贴合 8 分钟限时答辩节奏控制信息密度',
          '专设创新亮点对比页与真实教学实证页',
          '帮你把评委最关心的打分点讲清楚',
          '附每页建议讲述时长分配'
        ],
        deliverables: ['8 分钟答辩大纲', '可编辑答辩 .pptx'],
        templatePrompt: '答辩项目名称：\n答辩时长：8 分钟\n大概页数：10 页'
      }
    ]
  }
];

interface TaskLauncherHomeProps {
  greetingTitle: string;
  selectedCategoryId: TaskCategoryId;
  onSelectCategory: (cat: TaskCategorySpec) => void;
  onPickOfficeExample: (cat: TaskCategorySpec, item: OfficeExampleItem) => void;
  onUseCreationTemplate: (cat: TaskCategorySpec, tpl: CreationTemplateCard) => void;
  composerSlot: React.ReactNode;
}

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
      <div className="task-launcher-stage">
        <div className="task-launcher-inner">
          <h1 className="task-launcher-title">{greetingTitle}</h1>

          {/* WorkBuddy top row: category pills left-aligned + Telo mascot peeking on top-right of composer */}
          <div className="task-cat-row">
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
                  <span>{cat.label}</span>
                </button>
              ))}
            </div>

            <div className="task-launcher-mascot" aria-hidden="true">
              <TeloLogo size={48} motion="interactive" follow="page" seed="chat-home" />
            </div>
          </div>

          {/* Centered WorkBuddy two-tier Composer */}
          <div className="task-launcher-composer-slot">{composerSlot}</div>

          {/* Below Composer: Office -> clean left-aligned pills; Creation -> 4 visual template cards */}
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
      </div>

      <footer className="task-launcher-disclaimer">内容由 AI 生成，请核实重要信息</footer>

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
              <div className="task-tpl-modal-label">模板看点</div>
              <ul className="task-tpl-modal-list">
                {previewTpl.previewHighlights.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
            </div>

            <div className="task-tpl-modal-sec">
              <div className="task-tpl-modal-label">预期产出</div>
              <div className="task-tpl-modal-chips">
                {previewTpl.deliverables.map((d) => (
                  <span key={d} className="task-tpl-deliver-chip">
                    {d}
                  </span>
                ))}
              </div>
            </div>

            <div className="task-tpl-modal-sec">
              <div className="task-tpl-modal-label">点「使用此模板」后只需填写</div>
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
