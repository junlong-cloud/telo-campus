import React, { useMemo, useState } from 'react';
import type { BotDTO, BotTeamDTO, ProjectDTO } from '@teachcub/shared';
import {
  ArrowRight,
  BookOpenText,
  Clapperboard,
  Layers,
  Sparkles,
  Users,
  Zap
} from 'lucide-react';

export type StudioTaskKind = 'microcourse' | 'courseware' | 'knowledge-doc';

interface StudioTemplate {
  id: StudioTaskKind;
  title: string;
  subtitle: string;
  preferredBotSlugs: string[];
  fallbackBotLabel: string;
  outputs: string[];
  topicPlaceholder: string;
  defaultStyle: string;
  buildPrompt: (args: {
    courseName: string;
    topic: string;
    audience: string;
    style: string;
    extraNotes: string;
  }) => string;
}

const STUDIO_TEMPLATES: StudioTemplate[] = [
  {
    id: 'microcourse',
    title: '微课脚本与动画演示',
    subtitle: '直连课件视觉设计助手，快速生成 5–8 分钟微课分镜脚本、口播词与可播放演示稿，跳过总管派活更省额度。',
    preferredBotSlugs: ['slide-designer', 'teaching-expert'],
    fallbackBotLabel: '课件设计助手',
    outputs: ['分镜脚本 MD', 'PPTX 演示稿', 'HTML 动效页'],
    topicPlaceholder: '例：智能服装3D虚拟仿真试衣原理与工业版型修正实训',
    defaultStyle: '教学严谨 + 产业案例驱动，每页控制核心要点不超 3 条',
    buildPrompt: ({ courseName, topic, audience, style, extraNotes }) =>
      [
        `【AI 创作任务 · 微课脚本与动画演示】`,
        `- 所属课程/专业：${courseName || '职业本科专业核心课'}`,
        `- 微课主题与知识点：${topic}`,
        `- 面向学情：${audience || '职业本科二年级学生'}`,
        `- 风格与节奏要求：${style}`,
        extraNotes ? `- 补充约束：${extraNotes}` : '',
        '',
        '请直接输出：① 5–8 分钟微课分镜脚本（含时长分配、画面动作提示、教师口播词、互动提问点）；② 确认结构后可进一步生成配套 HTML 动画演示页或可导出 PPTX。'
      ]
        .filter(Boolean)
        .join('\n')
  },
  {
    id: 'courseware',
    title: '动态交互课件与实训仿真',
    subtitle: '直连网页与交互课件助手，生成单文件可离线运行的动态原理图、参数调节器与随堂测验交互课件。',
    preferredBotSlugs: ['web-builder', 'slide-designer'],
    fallbackBotLabel: '交互课件助手',
    outputs: ['单文件 HTML 课件', '参数联动演示', '课堂随测组件'],
    topicPlaceholder: '例：缝制产线节拍平衡与吊挂系统负载均衡交互演示',
    defaultStyle: '清晰课堂投屏排版，支持参数滑块实时反馈与中文标注',
    buildPrompt: ({ courseName, topic, audience, style, extraNotes }) =>
      [
        `【AI 创作任务 · 动态交互课件】`,
        `- 所属课程/专业：${courseName || '职业本科实践课程'}`,
        `- 交互演示主题：${topic}`,
        `- 面向学情：${audience || '职业本科学生课堂演示与课后实操'}`,
        `- 视觉与交互要求：${style}`,
        extraNotes ? `- 补充约束：${extraNotes}` : '',
        '',
        '请直接设计并生成一个自包含的交互式 HTML 课件文件（无需外网依赖，支持课堂大屏演示），包含：① 核心知识点图解；② 2–3 个可调节参数的动态交互区；③ 3 道即时反馈随堂检测题。'
      ]
        .filter(Boolean)
        .join('\n')
  },
  {
    id: 'knowledge-doc',
    title: '专业知识讲义与实训指导书',
    subtitle: '直连公文与教研写作助手，按职业本科教学规范输出结构化知识文档、实训任务单与可导出 Word 成品。',
    preferredBotSlugs: ['doc-writer', 'teaching-expert'],
    fallbackBotLabel: '文档写作助手',
    outputs: ['结构化讲义 MD', '实训任务单', 'Word 规范成品'],
    topicPlaceholder: '例：《服装智能制造工艺》项目三：RFID 智能仓储与 MES 追溯实训指导书',
    defaultStyle: '产教融合导向，含学习目标、安全操作规程、评分量表与思政融入点',
    buildPrompt: ({ courseName, topic, audience, style, extraNotes }) =>
      [
        `【AI 创作任务 · 专业知识文档与实训指导书】`,
        `- 所属课程/专业：${courseName || '职业本科专业课'}`,
        `- 文档主题：${topic}`,
        `- 适用对象：${audience || '职业本科师生'}`,
        `- 规范与风格要求：${style}`,
        extraNotes ? `- 补充约束：${extraNotes}` : '',
        '',
        '请按高校教学规范直接撰写完整 Markdown 文稿（含知识点拆解、操作步骤、常见问题排查及量化考核标准），并支持一键导出规范 Word 文档。'
      ]
        .filter(Boolean)
        .join('\n')
  }
];

interface StudioWorkbenchProps {
  bots: BotDTO[];
  botTeams: BotTeamDTO[];
  projects: ProjectDTO[];
  onLaunchStudioBot: (bot: BotDTO, prompt: string, projectId?: string | null) => Promise<void>;
  onOpenRenpeiTeam: () => void;
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

export const StudioWorkbench: React.FC<StudioWorkbenchProps> = ({
  bots,
  botTeams,
  projects,
  onLaunchStudioBot,
  onOpenRenpeiTeam,
  onNotify
}) => {
  const [selectedKind, setSelectedKind] = useState<StudioTaskKind>('microcourse');
  const [courseName, setCourseName] = useState('');
  const [topic, setTopic] = useState('');
  const [audience, setAudience] = useState('职业本科专业学生');
  const [style, setStyle] = useState(STUDIO_TEMPLATES[0].defaultStyle);
  const [extraNotes, setExtraNotes] = useState('');
  const [projectId, setProjectId] = useState('');
  const [launching, setLaunching] = useState(false);

  const activeTemplate = useMemo(
    () => STUDIO_TEMPLATES.find((t) => t.id === selectedKind) || STUDIO_TEMPLATES[0],
    [selectedKind]
  );

  const resolveTargetBot = (tpl: StudioTemplate): BotDTO | null => {
    for (const slug of tpl.preferredBotSlugs) {
      const hit = bots.find((b) => b.slug === slug);
      if (hit) return hit;
    }
    return bots.find((b) => b.slug !== 'telo-bot') || bots[0] || null;
  };

  const targetBot = useMemo(() => resolveTargetBot(activeTemplate), [activeTemplate, bots]);
  const renpeiTeam = useMemo(
    () => botTeams.find((t) => t.slug === 'renpei-research-team') || botTeams[0] || null,
    [botTeams]
  );

  const handleSelectTemplate = (tpl: StudioTemplate) => {
    setSelectedKind(tpl.id);
    setStyle(tpl.defaultStyle);
  };

  const handleLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!topic.trim()) {
      onNotify('请先填写本次创作主题或知识点', 'error');
      return;
    }
    if (!targetBot) {
      onNotify('当前未找到可用的专职数字助手，请检查助手目录配置', 'error');
      return;
    }
    setLaunching(true);
    try {
      const prompt = activeTemplate.buildPrompt({
        courseName: courseName.trim(),
        topic: topic.trim(),
        audience: audience.trim(),
        style: style.trim(),
        extraNotes: extraNotes.trim()
      });
      await onLaunchStudioBot(targetBot, prompt, projectId || null);
    } finally {
      setLaunching(false);
    }
  };

  const renderIcon = (id: StudioTaskKind) => {
    if (id === 'microcourse') return <Clapperboard size={18} />;
    if (id === 'courseware') return <Layers size={18} />;
    return <BookOpenText size={18} />;
  };

  return (
    <main className="studio-shell" data-testid="studio-workbench">
      <div className="studio-container">
        <header className="studio-hero">
          <div>
            <h1 className="studio-hero-title">
              <Sparkles size={21} color="var(--brand)" />
              <span>AI 创作任务工作台</span>
            </h1>
            <p className="studio-hero-sub">
              单点教学资源创作采用「前台任务模式 + 后台直连专职助手」：自动跳过总管协调轮次，节省约 20–30%
              Token，同时完整复用您的个人记忆、项目文件与校级额度。
            </p>
          </div>
          <button type="button" className="btn ghost sm" onClick={onOpenRenpeiTeam}>
            <Users size={14} />
            <span>切换数字员工协作空间</span>
          </button>
        </header>

        <section className="studio-mode-grid" aria-label="选择 AI 创作任务类型">
          {STUDIO_TEMPLATES.map((tpl) => {
            const matchedBot = resolveTargetBot(tpl);
            const isActive = tpl.id === selectedKind;
            return (
              <button
                key={tpl.id}
                type="button"
                className={`studio-mode-card ${isActive ? 'active' : ''}`}
                onClick={() => handleSelectTemplate(tpl)}
              >
                <div className="studio-mode-head">
                  <span className="studio-mode-icon">{renderIcon(tpl.id)}</span>
                  <span className="studio-mode-bot-tag">
                    直连：{matchedBot?.name || tpl.fallbackBotLabel}
                  </span>
                </div>
                <div className="studio-mode-name">{tpl.title}</div>
                <p className="studio-mode-desc">{tpl.subtitle}</p>
                <div className="studio-mode-outputs">
                  {tpl.outputs.map((out) => (
                    <span key={out} className="studio-output-chip">
                      {out}
                    </span>
                  ))}
                </div>
              </button>
            );
          })}
        </section>

        <form className="studio-form-card" onSubmit={handleLaunch}>
          <div className="studio-form-grid">
            <div className="studio-field">
              <label htmlFor="studio-course">所属课程 / 专业名称</label>
              <input
                id="studio-course"
                className="text-input"
                placeholder="例：服装工程技术 · 智能服装工艺设计"
                value={courseName}
                onChange={(e) => setCourseName(e.target.value)}
              />
            </div>

            <div className="studio-field">
              <label htmlFor="studio-audience">面向学情与使用场景</label>
              <input
                id="studio-audience"
                className="text-input"
                placeholder="例：职业本科二年级课堂演示与课后实训"
                value={audience}
                onChange={(e) => setAudience(e.target.value)}
              />
            </div>

            <div className="studio-field full">
              <label htmlFor="studio-topic">创作主题与核心知识点 *</label>
              <textarea
                id="studio-topic"
                className="text-input"
                placeholder={activeTemplate.topicPlaceholder}
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                required
              />
            </div>

            <div className="studio-field">
              <label htmlFor="studio-style">风格与教学规范要求</label>
              <input
                id="studio-style"
                className="text-input"
                value={style}
                onChange={(e) => setStyle(e.target.value)}
              />
            </div>

            <div className="studio-field">
              <label htmlFor="studio-project">关联项目空间（可选）</label>
              <select
                id="studio-project"
                className="select-input"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
              >
                <option value="">不限定（写入当前专职助手个人空间）</option>
                {projects
                  .filter((p) => !p.isBotWorkspace)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </div>

            <div className="studio-field full">
              <label htmlFor="studio-notes">补充素材、思政融入或字数/时长约束（可选）</label>
              <input
                id="studio-notes"
                className="text-input"
                placeholder="例：结合本地龙头企业真实产线案例，包含 2 道互动思考题"
                value={extraNotes}
                onChange={(e) => setExtraNotes(e.target.value)}
              />
            </div>
          </div>

          <div className="studio-form-footer">
            <span className="studio-route-hint">
              <Zap size={14} color="var(--brand)" />
              <span>
                直连路由：<strong>{targetBot?.name || activeTemplate.fallbackBotLabel}</strong>
                （跳过总管派活 · 共享个人记忆与校级配额）
              </span>
            </span>
            <button type="submit" className="btn primary" disabled={launching}>
              <span>{launching ? '正在打开直连创作会话...' : '直连专职助手开始创作'}</span>
              <ArrowRight size={14} />
            </button>
          </div>
        </form>

        <section className="studio-bridge-banner">
          <div className="studio-bridge-text">
            <h4>需要跨环节多专家协同（行业调研 → 人才培养方案 → 能力图谱 → 课程标准）？</h4>
            <p>
              长链条教研工程建议进入数字员工协作空间，由「{renpeiTeam?.name || '专业调研与人培编制专家团'}」分步审核把关。
            </p>
          </div>
          <button type="button" className="btn ghost sm" onClick={onOpenRenpeiTeam}>
            <span>前往人才培养协作空间</span>
            <ArrowRight size={13} />
          </button>
        </section>
      </div>
    </main>
  );
};
