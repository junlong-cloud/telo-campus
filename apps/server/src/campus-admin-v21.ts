import { Router } from 'express';
import type {
  AdminAnalyticsResponse,
  AdminUsageRecordDTO,
  CampusFeedbackDTO,
  CampusGovernanceSettingsDTO,
  CampusReviewItemDTO
} from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import type { AuthedRequest } from './auth.js';
import { requireAdmin } from './admin.js';
import { newId } from './crypto.js';
import { getUserOrgContext, recordAiAuditLog } from './campus-org.js';
import { resetWeKnoraCircuitBreakerForTest } from './kb.js';
import {
  decideOntologyProposal,
  ensureBuiltinOntologyKbs,
  listOntologyProposals
} from './ontology/index.js';

// ============================================================================
// Monkey AI-Aligned 4-Group Commercial Campus Admin Backend APIs (v0.21)
// 1) 数据分析 (Analytics)  2) 使用记录 (Usage Records + CSV Export)
// 3) 资源管理 (Bots/Connectors/Rules)  4) 系统设置 (Reviews/Security/Notices/Feedback)
// ============================================================================

const DEFAULT_GOVERNANCE_V21 = {
  rules: {
    defaultGlobalInstructions:
      '使用准确、简洁、规范的中文回答教学与教研问题；引用校级政策、课程标准或调研数据时必须标明出处，缺真实数据如实标注【待补充】。',
    complianceNotice: '本平台为校内教学与教研专用 AI 工作空间，请勿上传涉密或个人隐私敏感信息。',
    callbackAllowlist: ''
  },
  security: {
    sensitiveWords: ['涉密文件', '考试原题泄露'],
    allowAdminTranscriptInspection: false,
    frameAncestors: '',
    enforceMajorOntologyIsolation: true
  },
  notices: {
    bannerEnabled: false,
    bannerText: '',
    bannerTone: 'info' as 'info' | 'warn',
    quotaAlertEnabled: true,
    quotaAlertThresholdPct: 80
  }
};

function readGovernanceConfigJson(appDb: AppDatabase, tenantId: string): Record<string, unknown> {
  const row = appDb.db
    .prepare('SELECT config_json FROM tenant_governance WHERE tenant_id = ? LIMIT 1')
    .get(tenantId) as { config_json?: string } | undefined;
  if (!row?.config_json) return {};
  try {
    const parsed = JSON.parse(row.config_json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function getCampusGovernanceSettings(
  appDb: AppDatabase,
  tenantId: string
): CampusGovernanceSettingsDTO {
  const cfg = readGovernanceConfigJson(appDb, tenantId);
  const raw = (cfg.campusV21 && typeof cfg.campusV21 === 'object'
    ? cfg.campusV21
    : {}) as Record<string, Record<string, unknown>>;

  const rulesRaw = raw.rules || {};
  const secRaw = raw.security || {};
  const noticeRaw = raw.notices || {};

  const kbEngineRow = appDb.db
    .prepare('SELECT base_url FROM kb_engine_configs WHERE tenant_id = ? LIMIT 1')
    .get(tenantId) as { base_url?: string } | undefined;
  const extOntConnector = appDb.db
    .prepare(
      `SELECT endpoint_url FROM mcp_connectors
       WHERE tenant_id = ? AND (preset_id = 'campus-ontology-graph' OR endpoint_url LIKE '%ontology%') AND enabled = 1
       LIMIT 1`
    )
    .get(tenantId) as { endpoint_url?: string } | undefined;

  return {
    rules: {
      defaultGlobalInstructions:
        typeof rulesRaw.defaultGlobalInstructions === 'string'
          ? rulesRaw.defaultGlobalInstructions
          : DEFAULT_GOVERNANCE_V21.rules.defaultGlobalInstructions,
      complianceNotice:
        typeof rulesRaw.complianceNotice === 'string'
          ? rulesRaw.complianceNotice
          : DEFAULT_GOVERNANCE_V21.rules.complianceNotice,
      callbackAllowlist:
        typeof rulesRaw.callbackAllowlist === 'string'
          ? rulesRaw.callbackAllowlist
          : String(process.env.TELO_ALLOWED_CALLBACK_HOSTS || '')
    },
    security: {
      sensitiveWords: Array.isArray(secRaw.sensitiveWords)
        ? secRaw.sensitiveWords.map((w) => String(w).trim()).filter(Boolean).slice(0, 100)
        : DEFAULT_GOVERNANCE_V21.security.sensitiveWords,
      allowAdminTranscriptInspection: Boolean(secRaw.allowAdminTranscriptInspection),
      frameAncestors:
        typeof secRaw.frameAncestors === 'string'
          ? secRaw.frameAncestors
          : String(process.env.TELO_FRAME_ANCESTORS || ''),
      enforceMajorOntologyIsolation: secRaw.enforceMajorOntologyIsolation !== false
    },
    notices: {
      bannerEnabled: Boolean(noticeRaw.bannerEnabled),
      bannerText: typeof noticeRaw.bannerText === 'string' ? noticeRaw.bannerText : '',
      bannerTone: noticeRaw.bannerTone === 'warn' ? 'warn' : 'info',
      quotaAlertEnabled: noticeRaw.quotaAlertEnabled !== false,
      quotaAlertThresholdPct: Math.max(
        50,
        Math.min(100, Number(noticeRaw.quotaAlertThresholdPct) || 80)
      )
    },
    serviceStatus: {
      dbDriver: appDb.dbDriver,
      dbMode: appDb.dbMode,
      dbHealthy: appDb.dbDriver === 'mysql' ? Boolean(appDb.mysqlPool?.ready) : true,
      weknoraMode: kbEngineRow?.base_url ? 'weknora' : 'local-fallback',
      weknoraHealthy: true,
      ontologyEngineReady: true,
      externalOntologyUrl:
        String(process.env.TELO_ONTOLOGY_SERVICE_URL || '').trim() ||
        extOntConnector?.endpoint_url ||
        ''
    }
  };
}

function saveCampusGovernanceSettings(
  appDb: AppDatabase,
  tenantId: string,
  patch: Partial<Pick<CampusGovernanceSettingsDTO, 'rules' | 'security' | 'notices'>>
): CampusGovernanceSettingsDTO {
  const current = getCampusGovernanceSettings(appDb, tenantId);
  const fullCfg = readGovernanceConfigJson(appDb, tenantId);
  const nextV21 = {
    rules: { ...current.rules, ...(patch.rules || {}) },
    security: {
      ...current.security,
      ...(patch.security || {}),
      sensitiveWords: Array.isArray(patch.security?.sensitiveWords)
        ? patch.security.sensitiveWords.map((w) => String(w).trim()).filter(Boolean).slice(0, 100)
        : current.security.sensitiveWords
    },
    notices: { ...current.notices, ...(patch.notices || {}) }
  };
  fullCfg.campusV21 = nextV21;
  const now = new Date().toISOString();
  const exists = appDb.db
    .prepare('SELECT tenant_id FROM tenant_governance WHERE tenant_id = ? LIMIT 1')
    .get(tenantId);
  if (exists) {
    appDb.db
      .prepare('UPDATE tenant_governance SET config_json = ?, updated_at = ? WHERE tenant_id = ?')
      .run(JSON.stringify(fullCfg), now, tenantId);
  } else {
    appDb.db
      .prepare(
        `INSERT INTO tenant_governance (tenant_id, config_json, sso_secret_enc, updated_at)
         VALUES (?, ?, '', ?)`
      )
      .run(tenantId, JSON.stringify(fullCfg), now);
  }
  return getCampusGovernanceSettings(appDb, tenantId);
}

const SOURCE_LABELS: Record<string, string> = {
  chat: '工作台对话',
  channel: '数字员工工作群',
  api_task: '开放任务接口',
  scheduled: '定时任务',
  im: 'IM 渠道',
  wechat: '微信接入'
};

function csvEscape(v: unknown): string {
  const s = String(v ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function createCampusAdminV21Router(appDb: AppDatabase): Router {
  const router = Router();

  // ---- Public Authenticated User Endpoints (Banner Notice + Feedback Submit) ----
  router.get('/campus/notice-banner', (req: AuthedRequest, res) => {
    const settings = getCampusGovernanceSettings(appDb, req.authUser!.tenantId);
    res.json({
      enabled: settings.notices.bannerEnabled && Boolean(settings.notices.bannerText.trim()),
      text: settings.notices.bannerText,
      tone: settings.notices.bannerTone,
      complianceNotice: settings.rules.complianceNotice
    });
  });

  router.post('/feedback', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const body = (req.body || {}) as {
      category?: string;
      title?: string;
      content?: string;
      pageContext?: string;
    };
    const title = String(body.title || '').trim().slice(0, 180);
    const content = String(body.content || '').trim().slice(0, 3000);
    if (!title || !content) {
      res.status(400).json({ error: '请填写反馈标题与详细描述' });
      return;
    }
    const category =
      body.category === 'bug' || body.category === 'content' || body.category === 'permission'
        ? body.category
        : 'suggestion';
    const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
    const id = newId('fb');
    const now = new Date().toISOString();
    appDb.db
      .prepare(
        `INSERT INTO campus_feedback (
          id, tenant_id, user_id, user_name, dept_id, category, title, content,
          page_context, status, admin_reply, replied_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', '', NULL, ?, ?)`
      )
      .run(
        id,
        user.tenantId,
        user.id,
        user.displayName || user.username,
        org.primaryDeptId,
        category,
        title,
        content,
        String(body.pageContext || '').slice(0, 180),
        now,
        now
      );
    res.status(201).json({
      feedback: {
        id,
        userId: user.id,
        userName: user.displayName || user.username,
        deptName: '',
        category,
        title,
        content,
        pageContext: String(body.pageContext || '').slice(0, 180),
        status: 'open',
        adminReply: '',
        repliedBy: null,
        createdAt: now,
        updatedAt: now
      } satisfies CampusFeedbackDTO
    });
  });

  // ---- Admin-Only Routes (Monkey AI 4-Group Console) ----
  router.get('/admin/campus/analytics', requireAdmin, (req: AuthedRequest, res) => {
    const tenantId = req.authUser!.tenantId;
    ensureBuiltinOntologyKbs(appDb, tenantId, req.authUser!.id);
    const windowDays = Number(req.query.days) === 30 ? 30 : 7;
    const now = new Date();
    const sinceIso = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const todayStartIso = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
    const activeCutoffIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const totalTokens = Number(
      (
        appDb.db
          .prepare('SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND created_at >= ?')
          .get(tenantId, sinceIso) as { total?: number } | undefined
      )?.total ?? 0
    );

    const totalSessions =
      Number(
        (
          appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM chat_sessions WHERE tenant_id = ?')
            .get(tenantId) as { cnt?: number } | undefined
        )?.cnt ?? 0
      ) +
      Number(
        (
          appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM chat_channels WHERE tenant_id = ?')
            .get(tenantId) as { cnt?: number } | undefined
        )?.cnt ?? 0
      );

    const todayNewSessions =
      Number(
        (
          appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM chat_sessions WHERE tenant_id = ? AND created_at >= ?')
            .get(tenantId, todayStartIso) as { cnt?: number } | undefined
        )?.cnt ?? 0
      ) +
      Number(
        (
          appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM chat_channels WHERE tenant_id = ? AND created_at >= ?')
            .get(tenantId, todayStartIso) as { cnt?: number } | undefined
        )?.cnt ?? 0
      );

    const activeSessions =
      Number(
        (
          appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM chat_sessions WHERE tenant_id = ? AND updated_at >= ?')
            .get(tenantId, activeCutoffIso) as { cnt?: number } | undefined
        )?.cnt ?? 0
      ) +
      Number(
        (
          appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM chat_channels WHERE tenant_id = ? AND updated_at >= ?')
            .get(tenantId, activeCutoffIso) as { cnt?: number } | undefined
        )?.cnt ?? 0
      );

    const taskStats = appDb.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
         FROM campus_tasks WHERE tenant_id = ?`
      )
      .get(tenantId) as { total?: number; completed?: number } | undefined;
    const totalTasks = Number(taskStats?.total ?? 0);
    const taskSuccessRate =
      totalTasks > 0 ? Math.round((Number(taskStats?.completed ?? 0) / totalTasks) * 1000) / 10 : 100;

    const activeTeachers = Number(
      (
        appDb.db
          .prepare('SELECT COUNT(*) AS cnt FROM users WHERE tenant_id = ? AND disabled = 0')
          .get(tenantId) as { cnt?: number } | undefined
      )?.cnt ?? 0
    );

    const liveRuns = appDb.db
      .prepare(
        `SELECT r.id, r.source_title, r.model, r.started_at, COALESCE(u.display_name, u.username, r.user_id) AS actor_name
         FROM agent_runs r
         LEFT JOIN users u ON u.id = r.user_id
         WHERE r.tenant_id = ? AND r.status = 'running'
         ORDER BY r.started_at DESC LIMIT 12`
      )
      .all(tenantId) as Array<{ id: string; source_title: string; model: string; started_at: string; actor_name: string }>;

    const liveTasks = appDb.db
      .prepare(
        `SELECT t.id, t.title, t.model_used, t.created_at, COALESCE(u.display_name, u.username, t.user_id) AS actor_name
         FROM campus_tasks t
         LEFT JOIN users u ON u.id = t.user_id
         WHERE t.tenant_id = ? AND t.status IN ('queued', 'thinking', 'tool_running')
         ORDER BY t.created_at DESC LIMIT 12`
      )
      .all(tenantId) as Array<{ id: string; title: string; model_used: string; created_at: string; actor_name: string }>;

    const liveRunning: AdminAnalyticsResponse['liveRunning'] = [
      ...liveRuns.map((r) => ({
        id: r.id,
        kind: 'agent_run' as const,
        title: r.source_title || '工作台运行中对话',
        actorName: r.actor_name,
        model: r.model || '',
        startedAt: r.started_at
      })),
      ...liveTasks.map((t) => ({
        id: t.id,
        kind: 'campus_task' as const,
        title: t.title || '开放任务',
        actorName: t.actor_name,
        model: t.model_used || '',
        startedAt: t.created_at
      }))
    ];

    // Daily trend
    const dailyTrend: AdminAnalyticsResponse['dailyTrend'] = [];
    for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
      const day = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
      const dayStr = day.toISOString().slice(0, 10);
      const dayStart = `${dayStr}T00:00:00.000Z`;
      const dayEnd = `${dayStr}T23:59:59.999Z`;
      const tokens = Number(
        (
          appDb.db
            .prepare(
              'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?'
            )
            .get(tenantId, dayStart, dayEnd) as { total?: number } | undefined
        )?.total ?? 0
      );
      const sessions = Number(
        (
          appDb.db
            .prepare(
              'SELECT COUNT(*) AS cnt FROM chat_sessions WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?'
            )
            .get(tenantId, dayStart, dayEnd) as { cnt?: number } | undefined
        )?.cnt ?? 0
      );
      const tasks = Number(
        (
          appDb.db
            .prepare(
              'SELECT COUNT(*) AS cnt FROM campus_tasks WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?'
            )
            .get(tenantId, dayStart, dayEnd) as { cnt?: number } | undefined
        )?.cnt ?? 0
      );
      dailyTrend.push({ date: dayStr.slice(5), tokens, sessions, tasks });
    }

    // Department ranking
    const deptRows = appDb.db
      .prepare(
        `SELECT d.id AS dept_id, d.name AS dept_name,
                (SELECT COUNT(*) FROM campus_tasks t WHERE t.tenant_id = d.tenant_id AND t.dept_id = d.id AND t.created_at >= ?) AS tasks,
                (SELECT COALESCE(SUM(l.total_tokens), 0) FROM token_usage_ledger l WHERE l.tenant_id = d.tenant_id AND l.dept_id = d.id AND l.created_at >= ?) AS total_tokens,
                (SELECT COUNT(DISTINCT u.id) FROM users u WHERE u.tenant_id = d.tenant_id AND u.dept_id = d.id) AS active_users,
                (SELECT COUNT(*) FROM chat_sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.tenant_id = d.tenant_id AND u.dept_id = d.id AND s.created_at >= ?) AS sessions
         FROM org_departments d
         WHERE d.tenant_id = ?
         ORDER BY total_tokens DESC, sessions DESC
         LIMIT 12`
      )
      .all(sinceIso, sinceIso, sinceIso, tenantId) as Array<{
      dept_id: string;
      dept_name: string;
      tasks: number;
      total_tokens: number;
      active_users: number;
      sessions: number;
    }>;

    // Member ranking
    const memberRows = appDb.db
      .prepare(
        `SELECT u.id AS user_id, u.display_name, u.username, COALESCE(d.name, '未分配院系') AS dept_name,
                (SELECT COUNT(*) FROM chat_sessions s WHERE s.tenant_id = u.tenant_id AND s.user_id = u.id) AS sessions,
                (SELECT COUNT(*) FROM agent_runs r WHERE r.tenant_id = u.tenant_id AND r.user_id = u.id AND r.started_at >= ?) AS runs,
                (SELECT COALESCE(SUM(l.total_tokens), 0) FROM token_usage_ledger l WHERE l.tenant_id = u.tenant_id AND l.user_id = u.id AND l.created_at >= ?) AS total_tokens
         FROM users u
         LEFT JOIN org_departments d ON d.id = u.dept_id
         WHERE u.tenant_id = ? AND u.disabled = 0
         ORDER BY total_tokens DESC, runs DESC, sessions DESC
         LIMIT 15`
      )
      .all(sinceIso, sinceIso, tenantId) as Array<{
      user_id: string;
      display_name: string;
      username: string;
      dept_name: string;
      sessions: number;
      runs: number;
      total_tokens: number;
    }>;

    // Resource distributions
    const byModel = (
      appDb.db
        .prepare(
          `SELECT COALESCE(NULLIF(model, ''), '默认模型') AS model,
                  COUNT(*) AS run_count,
                  COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens,
                  SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS ok_count
           FROM agent_runs
           WHERE tenant_id = ? AND started_at >= ?
           GROUP BY model
           ORDER BY total_tokens DESC, run_count DESC
           LIMIT 10`
        )
        .all(tenantId, sinceIso) as Array<{
        model: string;
        run_count: number;
        total_tokens: number;
        ok_count: number;
      }>
    ).map((m) => ({
      model: m.model,
      runCount: Number(m.run_count ?? 0),
      totalTokens: Number(m.total_tokens ?? 0),
      successRate:
        Number(m.run_count ?? 0) > 0
          ? Math.round((Number(m.ok_count ?? 0) / Number(m.run_count)) * 1000) / 10
          : 100
    }));

    const bySource = (
      appDb.db
        .prepare(
          `SELECT source, COUNT(*) AS cnt, COALESCE(SUM(total_tokens), 0) AS total_tokens
           FROM token_usage_ledger
           WHERE tenant_id = ? AND created_at >= ?
           GROUP BY source
           ORDER BY total_tokens DESC, cnt DESC`
        )
        .all(tenantId, sinceIso) as Array<{ source: string; cnt: number; total_tokens: number }>
    ).map((s) => ({
      source: s.source,
      label: SOURCE_LABELS[s.source] || s.source,
      count: Number(s.cnt ?? 0),
      totalTokens: Number(s.total_tokens ?? 0)
    }));

    let topSkills: Array<{ skillSlug: string; runs: number; successRate: number }> = [];
    try {
      topSkills = (
        appDb.db
          .prepare(
            `SELECT skill_slug, COUNT(*) AS runs,
                    SUM(CASE WHEN outcome = 'done' THEN 1 ELSE 0 END) AS ok_cnt
             FROM skill_run_telemetry
             WHERE tenant_id = ? AND created_at >= ?
             GROUP BY skill_slug
             ORDER BY runs DESC
             LIMIT 10`
          )
          .all(tenantId, sinceIso) as Array<{ skill_slug: string; runs: number; ok_cnt: number }>
      ).map((s) => ({
        skillSlug: s.skill_slug,
        runs: Number(s.runs ?? 0),
        successRate:
          Number(s.runs ?? 0) > 0 ? Math.round((Number(s.ok_cnt ?? 0) / Number(s.runs)) * 1000) / 10 : 100
      }));
    } catch {
      topSkills = [];
    }

    const topBots = (
      appDb.db
        .prepare(
          `SELECT COALESCE(NULLIF(bot_name, ''), '默认助手') AS bot_name,
                  COUNT(*) AS runs,
                  SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS ok_cnt
           FROM agent_runs
           WHERE tenant_id = ? AND started_at >= ?
           GROUP BY bot_name
           ORDER BY runs DESC
           LIMIT 10`
        )
        .all(tenantId, sinceIso) as Array<{ bot_name: string; runs: number; ok_cnt: number }>
    ).map((b) => ({
      botName: b.bot_name,
      runs: Number(b.runs ?? 0),
      successRate:
        Number(b.runs ?? 0) > 0 ? Math.round((Number(b.ok_cnt ?? 0) / Number(b.runs)) * 1000) / 10 : 100
    }));

    const kbCountRow = appDb.db
      .prepare(
        `SELECT
           SUM(CASE WHEN has_ontology = 1 THEN 1 ELSE 0 END) AS ont_cnt,
           SUM(CASE WHEN scope = 'shared' AND has_ontology = 0 THEN 1 ELSE 0 END) AS shared_cnt,
           SUM(CASE WHEN scope = 'personal' THEN 1 ELSE 0 END) AS personal_cnt
         FROM knowledge_bases WHERE tenant_id = ?`
      )
      .get(tenantId) as { ont_cnt?: number; shared_cnt?: number; personal_cnt?: number } | undefined;

    const payload: AdminAnalyticsResponse = {
      windowDays,
      kpis: {
        totalTokens,
        totalSessions,
        todayNewSessions,
        activeSessions,
        totalTasks,
        taskSuccessRate,
        activeTeachers,
        runningNowCount: liveRunning.length
      },
      dailyTrend,
      deptRanking: deptRows.map((r) => ({
        deptId: r.dept_id,
        deptName: r.dept_name,
        sessions: Number(r.sessions ?? 0),
        tasks: Number(r.tasks ?? 0),
        totalTokens: Number(r.total_tokens ?? 0),
        activeUsers: Number(r.active_users ?? 0)
      })),
      memberRanking: memberRows.map((m) => ({
        userId: m.user_id,
        displayName: m.display_name || m.username,
        username: m.username,
        deptName: m.dept_name,
        sessions: Number(m.sessions ?? 0),
        runs: Number(m.runs ?? 0),
        totalTokens: Number(m.total_tokens ?? 0)
      })),
      resourceDistribution: {
        byModel,
        bySource,
        topSkills,
        topBots,
        kbCount: {
          officialOntology: Number(kbCountRow?.ont_cnt ?? 0),
          shared: Number(kbCountRow?.shared_cnt ?? 0),
          personal: Number(kbCountRow?.personal_cnt ?? 0)
        }
      },
      liveRunning
    };

    res.json(payload);
  });

  // ---- Usage Records (Privacy-Aware Unified Run & Task History) ----
  router.get('/admin/campus/usage-records', requireAdmin, (req: AuthedRequest, res) => {
    const tenantId = req.authUser!.tenantId;
    const gov = getCampusGovernanceSettings(appDb, tenantId);
    const allowTranscript = gov.security.allowAdminTranscriptInspection;
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const deptFilter = typeof req.query.deptId === 'string' ? req.query.deptId.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const limit = Math.max(10, Math.min(200, Number(req.query.limit) || 60));

    const runRows = appDb.db
      .prepare(
        `SELECT r.id, r.source_type, r.source_id, r.source_title, r.user_id, r.bot_name, r.model, r.status,
                r.prompt_tokens, r.completion_tokens, r.duration_ms, r.task_preview, r.steps_count, r.started_at,
                COALESCE(u.display_name, u.username, r.user_id) AS actor_name,
                u.dept_id, COALESCE(d.name, '未分配院系') AS dept_name
         FROM agent_runs r
         LEFT JOIN users u ON u.id = r.user_id
         LEFT JOIN org_departments d ON d.id = u.dept_id
         WHERE r.tenant_id = ?
         ORDER BY r.started_at DESC
         LIMIT ?`
      )
      .all(tenantId, limit) as Array<{
      id: string;
      source_type: string;
      source_id: string;
      source_title: string;
      user_id: string;
      bot_name: string;
      model: string;
      status: string;
      prompt_tokens: number;
      completion_tokens: number;
      duration_ms: number;
      task_preview: string;
      steps_count: number;
      started_at: string;
      actor_name: string;
      dept_id: string | null;
      dept_name: string;
    }>;

    const sessionRows = appDb.db
      .prepare(
        `SELECT s.id, s.title, s.user_id, s.model, s.mode, s.created_at, s.updated_at,
                COALESCE(u.display_name, u.username, s.user_id) AS actor_name,
                u.dept_id, COALESCE(d.name, '未分配院系') AS dept_name,
                (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS msg_count
         FROM chat_sessions s
         LEFT JOIN users u ON u.id = s.user_id
         LEFT JOIN org_departments d ON d.id = u.dept_id
         WHERE s.tenant_id = ?
         ORDER BY s.updated_at DESC
         LIMIT ?`
      )
      .all(tenantId, limit) as Array<{
      id: string;
      title: string;
      user_id: string;
      model: string;
      mode: string;
      created_at: string;
      updated_at: string;
      actor_name: string;
      dept_id: string | null;
      dept_name: string;
      msg_count: number;
    }>;

    const runSessionIds = new Set(runRows.map((r) => r.source_id).filter(Boolean));

    const taskRows = appDb.db
      .prepare(
        `SELECT t.id, t.title, t.prompt, t.user_id, t.bot_slug, t.model_used, t.status,
                t.prompt_tokens, t.completion_tokens, t.elapsed_ms, t.step_count, t.created_at,
                COALESCE(u.display_name, u.username, t.user_id) AS actor_name,
                t.dept_id, COALESCE(d.name, '未分配院系') AS dept_name
         FROM campus_tasks t
         LEFT JOIN users u ON u.id = t.user_id
         LEFT JOIN org_departments d ON d.id = t.dept_id
         WHERE t.tenant_id = ?
         ORDER BY t.created_at DESC
         LIMIT ?`
      )
      .all(tenantId, limit) as Array<{
      id: string;
      title: string;
      prompt: string;
      user_id: string;
      bot_slug: string;
      model_used: string;
      status: string;
      prompt_tokens: number;
      completion_tokens: number;
      elapsed_ms: number;
      step_count: number;
      created_at: string;
      actor_name: string;
      dept_id: string | null;
      dept_name: string;
    }>;

    const combined: Array<AdminUsageRecordDTO & { _deptId: string | null }> = [
      ...runRows.map((r) => ({
        id: r.id,
        kind: 'agent_run' as const,
        sourceType: SOURCE_LABELS[r.source_type] || r.source_type || '工作台对话',
        title: r.source_title || '未命名会话',
        userId: r.user_id,
        actorName: r.actor_name,
        deptName: r.dept_name,
        botName: r.bot_name || '默认助手',
        model: r.model || '',
        status: r.status,
        totalTokens: Number(r.prompt_tokens ?? 0) + Number(r.completion_tokens ?? 0),
        durationMs: Number(r.duration_ms ?? 0),
        toolSummary: r.steps_count > 0 ? `执行 ${r.steps_count} 步` : '纯对话推理',
        transcriptPreview: allowTranscript ? String(r.task_preview || '').slice(0, 260) : null,
        createdAt: r.started_at,
        _deptId: r.dept_id
      })),
      ...sessionRows
        .filter((s) => !runSessionIds.has(s.id))
        .map((s) => ({
          id: s.id,
          kind: 'agent_run' as const,
          sourceType: '工作台对话',
          title: s.title || '未命名会话',
          userId: s.user_id,
          actorName: s.actor_name,
          deptName: s.dept_name,
          botName: '默认助手',
          model: s.model || '',
          status: 'done',
          totalTokens: 0,
          durationMs: 0,
          toolSummary: `${Number(s.msg_count ?? 0)} 条消息`,
          transcriptPreview: allowTranscript ? `会话「${s.title || '未命名会话'}」` : null,
          createdAt: s.updated_at || s.created_at,
          _deptId: s.dept_id
        })),
      ...taskRows.map((t) => ({
        id: t.id,
        kind: 'campus_task' as const,
        sourceType: '开放任务接口',
        title: t.title || '开放接口任务',
        userId: t.user_id,
        actorName: t.actor_name,
        deptName: t.dept_name,
        botName: t.bot_slug || 'telo-bot',
        model: t.model_used || '',
        status: t.status,
        totalTokens: Number(t.prompt_tokens ?? 0) + Number(t.completion_tokens ?? 0),
        durationMs: Number(t.elapsed_ms ?? 0),
        toolSummary: `执行 ${Number(t.step_count ?? 0)} 步`,
        transcriptPreview: allowTranscript ? String(t.prompt || '').slice(0, 260) : null,
        createdAt: t.created_at,
        _deptId: t.dept_id
      }))
    ];

    const filtered = combined
      .filter((item) => {
        if (statusFilter && item.status !== statusFilter) return false;
        if (deptFilter && item._deptId !== deptFilter) return false;
        if (q) {
          const hay = `${item.title} ${item.actorName} ${item.deptName} ${item.model} ${item.botName}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(({ _deptId: _ignored, ...dto }) => dto);

    res.json({
      allowAdminTranscriptInspection: allowTranscript,
      records: filtered
    });
  });

  // ---- Export Ledger CSV for Reconciliation ----
  router.get('/admin/campus/ledger/export.csv', requireAdmin, (req: AuthedRequest, res) => {
    const tenantId = req.authUser!.tenantId;
    const deptId = typeof req.query.deptId === 'string' && req.query.deptId.trim() ? req.query.deptId.trim() : null;
    const rows = (
      deptId
        ? appDb.db
            .prepare(
              `SELECT l.created_at, COALESCE(u.display_name, u.username, l.user_id) AS actor_name,
                      COALESCE(d.name, '未分配院系') AS dept_name, l.source, l.model,
                      l.prompt_tokens, l.completion_tokens, l.total_tokens
               FROM token_usage_ledger l
               LEFT JOIN users u ON u.id = l.user_id
               LEFT JOIN org_departments d ON d.id = l.dept_id
               WHERE l.tenant_id = ? AND l.dept_id = ?
               ORDER BY l.created_at DESC LIMIT 2000`
            )
            .all(tenantId, deptId)
        : appDb.db
            .prepare(
              `SELECT l.created_at, COALESCE(u.display_name, u.username, l.user_id) AS actor_name,
                      COALESCE(d.name, '未分配院系') AS dept_name, l.source, l.model,
                      l.prompt_tokens, l.completion_tokens, l.total_tokens
               FROM token_usage_ledger l
               LEFT JOIN users u ON u.id = l.user_id
               LEFT JOIN org_departments d ON d.id = l.dept_id
               WHERE l.tenant_id = ?
               ORDER BY l.created_at DESC LIMIT 2000`
            )
            .all(tenantId)
    ) as Array<Record<string, unknown>>;

    const header = ['时间', '成员', '院系', '来源入口', '模型', '输入Tokens', '输出Tokens', '总Tokens'];
    const lines = [
      header.join(','),
      ...rows.map((r) =>
        [
          String(r.created_at || '').replace('T', ' ').slice(0, 19),
          r.actor_name,
          r.dept_name,
          SOURCE_LABELS[String(r.source || '')] || r.source,
          r.model,
          r.prompt_tokens,
          r.completion_tokens,
          r.total_tokens
        ]
          .map(csvEscape)
          .join(',')
      )
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="telo-campus-token-ledger.csv"');
    res.send(`\uFEFF${lines.join('\r\n')}`);
  });

  // ---- Governance Settings (Rules + Security + Notices + Service Status Lights) ----
  router.get('/admin/campus/governance-settings', requireAdmin, (req: AuthedRequest, res) => {
    res.json({ settings: getCampusGovernanceSettings(appDb, req.authUser!.tenantId) });
  });

  router.put('/admin/campus/governance-settings', requireAdmin, (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const body = (req.body || {}) as Partial<Pick<CampusGovernanceSettingsDTO, 'rules' | 'security' | 'notices'>>;
    const updated = saveCampusGovernanceSettings(appDb, admin.tenantId, body);
    recordAiAuditLog(appDb, {
      tenantId: admin.tenantId,
      userId: admin.id,
      actorName: admin.displayName,
      action: 'governance_settings_update',
      targetType: 'tenant_governance',
      targetId: admin.tenantId,
      summary: `更新校级治理配置（对话正文审计=${updated.security.allowAdminTranscriptInspection ? '开' : '关'}，公告横幅=${updated.notices.bannerEnabled ? '开' : '关'}）`
    });
    res.json({ settings: updated });
  });

  router.post('/admin/campus/weknora/reset-circuit', requireAdmin, (req: AuthedRequest, res) => {
    resetWeKnoraCircuitBreakerForTest(undefined, req.authUser!.tenantId);
    recordAiAuditLog(appDb, {
      tenantId: req.authUser!.tenantId,
      userId: req.authUser!.id,
      actorName: req.authUser!.displayName,
      action: 'weknora_circuit_reset',
      targetType: 'kb_engine',
      targetId: req.authUser!.tenantId,
      summary: '管理员手动复位 WeKnora 检索熔断器'
    });
    res.json({ ok: true });
  });

  // ---- Unified Review Center (Ontology Proposals + Shared Resource Requests) ----
  router.get('/admin/campus/reviews', requireAdmin, (req: AuthedRequest, res) => {
    const tenantId = req.authUser!.tenantId;
    ensureBuiltinOntologyKbs(appDb, tenantId, req.authUser!.id);
    const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
    const proposals = listOntologyProposals(appDb, tenantId, { status });

    const reqClauses = ['tenant_id = ?'];
    const reqParams: Array<string> = [tenantId];
    if (status) {
      reqClauses.push('status = ?');
      reqParams.push(status);
    }
    const resourceReqs = appDb.db
      .prepare(
        `SELECT * FROM campus_review_requests WHERE ${reqClauses.join(' AND ')} ORDER BY created_at DESC LIMIT 80`
      )
      .all(...reqParams) as Array<Record<string, unknown>>;

    const items: CampusReviewItemDTO[] = [
      ...proposals.map((p) => ({
        id: p.id,
        kind: 'ontology_proposal' as const,
        kbId: p.kbId,
        kbName: p.kbName,
        targetName: p.targetName,
        summary: p.diffSummary,
        reason: p.reason,
        status: p.status,
        submittedBy: p.submittedBy,
        reviewedBy: p.reviewedBy,
        reviewNote: p.reviewNote,
        beforeData: p.beforeData,
        afterData: p.afterData,
        createdAt: p.createdAt,
        reviewedAt: p.reviewedAt
      })),
      ...resourceReqs.map((r) => ({
        id: String(r.id),
        kind: 'shared_resource' as const,
        targetName: String(r.target_name || ''),
        summary: String(r.summary || ''),
        reason: String(r.summary || ''),
        status: (r.status || 'pending') as CampusReviewItemDTO['status'],
        submittedBy: String(r.submitted_by || ''),
        reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
        reviewNote: String(r.review_note || ''),
        createdAt: String(r.created_at || ''),
        reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null
      }))
    ].sort((a, b) => {
      if (a.status === 'pending' && b.status !== 'pending') return -1;
      if (a.status !== 'pending' && b.status === 'pending') return 1;
      return b.createdAt.localeCompare(a.createdAt);
    });

    res.json({
      pendingCount: items.filter((i) => i.status === 'pending').length,
      items
    });
  });

  router.post('/admin/campus/reviews/:id/decide', requireAdmin, (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const id = req.params.id;
    const body = (req.body || {}) as { kind?: string; decision?: string; reviewNote?: string };
    const decision = body.decision;
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'rollback') {
      res.status(400).json({ error: '无效的审核操作' });
      return;
    }
    const isOntology =
      body.kind === 'ontology_proposal' ||
      Boolean(
        appDb.db
          .prepare('SELECT id FROM ontology_proposals WHERE id = ? AND tenant_id = ? LIMIT 1')
          .get(id, admin.tenantId)
      );

    if (isOntology) {
      try {
        const proposal = decideOntologyProposal(appDb, admin, id, decision, String(body.reviewNote || ''));
        res.json({ ok: true, kind: 'ontology_proposal', proposal });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : '审核本体变更失败' });
      }
      return;
    }

    const row = appDb.db
      .prepare('SELECT * FROM campus_review_requests WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(id, admin.tenantId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: '未找到待审事项' });
      return;
    }
    const nextStatus = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'rolled_back';
    const now = new Date().toISOString();
    appDb.db
      .prepare(
        `UPDATE campus_review_requests SET status = ?, reviewed_by = ?, review_note = ?, reviewed_at = ? WHERE id = ?`
      )
      .run(nextStatus, admin.displayName, String(body.reviewNote || ''), now, id);
    recordAiAuditLog(appDb, {
      tenantId: admin.tenantId,
      userId: admin.id,
      actorName: admin.displayName,
      action: `campus_review_${decision}`,
      targetType: 'shared_resource',
      targetId: String(row.target_id || id),
      summary: `审核共享资源「${row.target_name}」：${nextStatus}`
    });
    res.json({ ok: true, kind: 'shared_resource', status: nextStatus });
  });

  // ---- Admin Feedback Management ----
  router.get('/admin/campus/feedback', requireAdmin, (req: AuthedRequest, res) => {
    const tenantId = req.authUser!.tenantId;
    const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : null;
    const rows = (
      status
        ? appDb.db
            .prepare(
              `SELECT f.*, COALESCE(d.name, '未分配院系') AS dept_name
               FROM campus_feedback f
               LEFT JOIN org_departments d ON d.id = f.dept_id
               WHERE f.tenant_id = ? AND f.status = ?
               ORDER BY f.created_at DESC LIMIT 100`
            )
            .all(tenantId, status)
        : appDb.db
            .prepare(
              `SELECT f.*, COALESCE(d.name, '未分配院系') AS dept_name
               FROM campus_feedback f
               LEFT JOIN org_departments d ON d.id = f.dept_id
               WHERE f.tenant_id = ?
               ORDER BY CASE WHEN f.status = 'open' THEN 0 WHEN f.status = 'in_progress' THEN 1 ELSE 2 END, f.created_at DESC
               LIMIT 100`
            )
            .all(tenantId)
    ) as Array<Record<string, unknown>>;

    const items: CampusFeedbackDTO[] = rows.map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      userName: String(r.user_name || ''),
      deptName: String(r.dept_name || ''),
      category: (r.category || 'suggestion') as CampusFeedbackDTO['category'],
      title: String(r.title || ''),
      content: String(r.content || ''),
      pageContext: String(r.page_context || ''),
      status: (r.status || 'open') as CampusFeedbackDTO['status'],
      adminReply: String(r.admin_reply || ''),
      repliedBy: r.replied_by ? String(r.replied_by) : null,
      createdAt: String(r.created_at || ''),
      updatedAt: String(r.updated_at || '')
    }));
    res.json({ items });
  });

  router.patch('/admin/campus/feedback/:id', requireAdmin, (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const body = (req.body || {}) as { status?: string; adminReply?: string };
    const row = appDb.db
      .prepare('SELECT id, title, status, admin_reply FROM campus_feedback WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(req.params.id, admin.tenantId) as
      | { id: string; title: string; status: string; admin_reply: string }
      | undefined;
    if (!row) {
      res.status(404).json({ error: '未找到该条用户反馈' });
      return;
    }
    const nextStatus =
      body.status && ['open', 'in_progress', 'resolved', 'closed'].includes(body.status)
        ? body.status
        : row.status;
    const nextReply = typeof body.adminReply === 'string' ? body.adminReply.trim().slice(0, 2000) : row.admin_reply;
    const now = new Date().toISOString();
    appDb.db
      .prepare(
        `UPDATE campus_feedback SET status = ?, admin_reply = ?, replied_by = ?, updated_at = ? WHERE id = ?`
      )
      .run(nextStatus, nextReply, admin.displayName, now, row.id);
    recordAiAuditLog(appDb, {
      tenantId: admin.tenantId,
      userId: admin.id,
      actorName: admin.displayName,
      action: 'feedback_update',
      targetType: 'campus_feedback',
      targetId: row.id,
      summary: `处理师生反馈「${row.title}」→ ${nextStatus}`
    });
    res.json({ ok: true, status: nextStatus, adminReply: nextReply });
  });

  // ---- Admin Bot & Connector Governance Shortcuts ----
  router.get('/admin/campus/bots', requireAdmin, (req: AuthedRequest, res) => {
    const rows = appDb.db
      .prepare(
        `SELECT id, slug, name, short_title, role_type, visibility, dept_id, major_id, enabled, installed, is_builtin
         FROM bots WHERE tenant_id = ? AND deprecated = 0
         ORDER BY is_builtin DESC, name ASC`
      )
      .all(req.authUser!.tenantId);
    res.json({ bots: rows });
  });

  router.patch('/admin/campus/bots/:id', requireAdmin, (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const body = (req.body || {}) as { enabled?: boolean; installed?: boolean };
    const existing = appDb.db
      .prepare('SELECT id, name, enabled, installed FROM bots WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(req.params.id, admin.tenantId) as
      | { id: string; name: string; enabled: number; installed: number }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: '未找到目标数字员工' });
      return;
    }
    const nextEnabled = typeof body.enabled === 'boolean' ? (body.enabled ? 1 : 0) : existing.enabled;
    const nextInstalled = typeof body.installed === 'boolean' ? (body.installed ? 1 : 0) : existing.installed;
    appDb.db
      .prepare('UPDATE bots SET enabled = ?, installed = ?, updated_at = ? WHERE id = ?')
      .run(nextEnabled, nextInstalled, new Date().toISOString(), existing.id);
    recordAiAuditLog(appDb, {
      tenantId: admin.tenantId,
      userId: admin.id,
      actorName: admin.displayName,
      action: 'admin_bot_toggle',
      targetType: 'bot',
      targetId: existing.id,
      summary: `更新数字员工「${existing.name}」状态（启用=${nextEnabled ? '是' : '否'}）`
    });
    res.json({ ok: true, enabled: Boolean(nextEnabled), installed: Boolean(nextInstalled) });
  });

  router.get('/admin/campus/connectors', requireAdmin, (req: AuthedRequest, res) => {
    const rows = appDb.db
      .prepare(
        `SELECT id, name, preset_id, endpoint_url, auth_type, visibility, dept_id, major_id, enabled, status AS last_status, updated_at
         FROM mcp_connectors WHERE tenant_id = ?
         ORDER BY updated_at DESC`
      )
      .all(req.authUser!.tenantId);
    res.json({ connectors: rows });
  });

  return router;
}
