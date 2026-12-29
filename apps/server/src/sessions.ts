import { Router } from 'express';
import type {
  ChannelAttachmentDTO,
  CreateSessionRequest,
  DelegateTraceItemDTO,
  EnhancePromptRequest,
  MessageDTO,
  PermissionPolicy,
  ResolveClarityRequest,
  RunMode,
  SessionDetailResponse,
  SessionDTO,
  ThinkingLevel,
  TokenStatsDTO,
  ToolApprovalDTO,
  ToolEventDTO,
  UpdateSessionRequest,
  WikiNoticeDTO
} from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import type { AuthedRequest } from './auth.js';
import { newId } from './crypto.js';
import { getUserSettings } from './settings.js';
import { syncMessageAttachmentsToProject } from './files.js';
import { getPartialTokenStatsFromError, type PiRuntimeManager } from './pi-runtime.js';
import { sanitizeErrorMessage } from './ssrf.js';
import { BackgroundRunManager } from './run-manager.js';
import { getTenantGovernance, getUserPolicyRow, getUserTodayMessageCount } from './admin.js';
import {
  isCampusResourceAuthorizedForUser,
  recordAiAuditLog,
  releaseTokenQuotaReservation,
  reserveTokenQuotaForUser,
  settleTokenQuotaReservation
} from './campus-org.js';
import { mirrorCampusDeleteToMysql, mirrorCampusRowToMysql } from './db/mysql-adapter.js';
import { getBotByIdOrSlug, getRunnableBotForUser, listBotsForUser } from './bots.js';
import { autoExtractWikiAfterTurn, resolveMentionedWikiPages } from './library.js';
import {
  attachMessageIdToDelegationSteps,
  executeRetryDelegationStep,
  listDelegationStepsForScope
} from './telo-chief-tools.js';

interface SessionRow {
  id: string;
  tenant_id: string;
  user_id: string;
  project_id: string | null;
  project_name?: string | null;
  title: string;
  mode: string;
  permission: string;
  model: string;
  thinking_level: string;
  selected_kb_ids_json: string;
  selected_expert_id: string | null;
  pinned?: number;
  archived?: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  thinking: string;
  model: string;
  token_stats_json: string;
  tool_events_json: string;
  delegate_traces_json?: string;
  wiki_notices_json?: string;
  attachments_json?: string;
  created_at: string;
}

interface ApprovalRow {
  id: string;
  session_id: string;
  tool_name: string;
  summary: string;
  args_preview: string;
  status: string;
  created_at: string;
}

function mapSession(row: SessionRow): SessionDTO {
  let kbIds: string[] = [];
  try {
    kbIds = JSON.parse(row.selected_kb_ids_json) as string[];
  } catch {
    kbIds = [];
  }
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name ?? null,
    title: row.title,
    mode: row.mode as RunMode,
    permission: row.permission as PermissionPolicy,
    model: row.model,
    thinkingLevel: row.thinking_level as ThinkingLevel,
    selectedKbIds: kbIds,
    selectedExpertId: row.selected_expert_id,
    pinned: Boolean(row.pinned),
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMessage(row: MessageRow): MessageDTO {
  let tokenStats: TokenStatsDTO | undefined;
  let toolEvents: ToolEventDTO[] | undefined;
  try {
    const parsed = JSON.parse(row.token_stats_json) as TokenStatsDTO;
    if (parsed && Object.keys(parsed).length > 0) tokenStats = parsed;
  } catch {
    // ignore
  }
  try {
    const parsed = JSON.parse(row.tool_events_json) as ToolEventDTO[];
    if (Array.isArray(parsed) && parsed.length > 0) toolEvents = parsed;
  } catch {
    // ignore
  }
  let wikiNotices: WikiNoticeDTO[] | undefined;
  try {
    const parsed = JSON.parse(row.wiki_notices_json || '[]') as WikiNoticeDTO[];
    if (Array.isArray(parsed) && parsed.length > 0) wikiNotices = parsed;
  } catch {
    // ignore
  }
  let delegateTraces: DelegateTraceItemDTO[] | undefined;
  try {
    const parsed = JSON.parse(row.delegate_traces_json || '[]') as DelegateTraceItemDTO[];
    if (Array.isArray(parsed) && parsed.length > 0) delegateTraces = parsed;
  } catch {
    // ignore
  }
  let attachments: ChannelAttachmentDTO[] | undefined;
  try {
    const parsed = JSON.parse(row.attachments_json || '[]') as ChannelAttachmentDTO[];
    if (Array.isArray(parsed) && parsed.length > 0) attachments = parsed;
  } catch {
    // ignore
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as MessageDTO['role'],
    content: row.content,
    thinking: row.thinking || undefined,
    model: row.model || undefined,
    tokenStats,
    toolEvents,
    delegateTraces,
    wikiNotices,
    attachments,
    createdAt: row.created_at
  };
}

function extractSessionPreviewText(rawContent: string): string {
  const match = /^<!--TELO_ATT:([\s\S]*?)-->\r?\n?/.exec(rawContent || '');
  if (!match) return (rawContent || '').trim();
  const rest = rawContent.slice(match[0].length).trim();
  if (rest) return rest;
  try {
    const items = JSON.parse(match[1] || '[]') as Array<{ name?: string }>;
    if (Array.isArray(items)) {
      const names = items
        .map((it) => (typeof it?.name === 'string' ? it.name.trim() : ''))
        .filter(Boolean);
      if (names.length > 0) return `[附件] ${names.join('、')}`;
    }
  } catch {
    // ignore malformed marker
  }
  return '';
}

function isDefaultSessionTitleForAutoName(
  row: Pick<SessionRow, 'title' | 'project_id' | 'project_name'>,
  rawContent: string,
  isFirstMessage: boolean
): boolean {
  const title = (row.title || '').trim();
  if (!title || title === '新建任务' || title === '新对话' || title === '未命名会话') {
    return true;
  }
  const projectName = (row.project_name || '').trim();
  if (projectName && (title === `${projectName} 对话` || title === `${projectName} 新对话`)) {
    return true;
  }
  if (!isFirstMessage) return false;
  const previewText = extractSessionPreviewText(rawContent);
  const optimisticFromPreview =
    previewText.length > 26 ? `${previewText.slice(0, 26)}…` : previewText;
  const optimisticFromRaw =
    rawContent.length > 26 ? `${rawContent.slice(0, 26)}…` : rawContent;
  return Boolean(
    (optimisticFromPreview && title === optimisticFromPreview) ||
      (optimisticFromRaw && title === optimisticFromRaw)
  );
}

function mapApproval(row: ApprovalRow): ToolApprovalDTO {
  return {
    id: row.id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    summary: row.summary,
    argsPreview: row.args_preview,
    status: row.status as ToolApprovalDTO['status'],
    createdAt: row.created_at
  };
}

export function createSessionsRouter(
  appDb: AppDatabase,
  runtime: PiRuntimeManager,
  providedRunManager?: BackgroundRunManager
): Router {
  const router = Router();
  const runManager = providedRunManager ?? new BackgroundRunManager();

  function loadSessionRow(tenantId: string, userId: string, sessionId: string): SessionRow | undefined {
    return appDb.db
      .prepare(
        `SELECT s.*, p.name AS project_name
         FROM chat_sessions s
         LEFT JOIN projects p ON p.id = s.project_id
         WHERE s.id = ? AND s.tenant_id = ? AND s.user_id = ?`
      )
      .get(sessionId, tenantId, userId) as SessionRow | undefined;
  }

  function mirrorSessionRow(row: SessionRow): void {
    mirrorCampusRowToMysql(appDb.mysqlPool, 'chat_sessions', {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      project_id: row.project_id ?? null,
      title: row.title,
      mode: row.mode,
      permission: row.permission,
      model: row.model,
      thinking_level: row.thinking_level,
      selected_kb_ids_json: row.selected_kb_ids_json || '[]',
      selected_expert_id: row.selected_expert_id ?? null,
      pinned: row.pinned ? 1 : 0,
      archived: row.archived ? 1 : 0,
      created_at: row.created_at,
      updated_at: row.updated_at
    });
  }

  router.get('/sessions/active-runs', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    res.json({ runs: runManager.listActiveRunsForUser(user.tenantId, user.id, 'session') });
  });

  router.get('/sessions/:id/stream', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const headerSeq = Number(req.headers['last-event-id'] || 0);
    const querySeq = Number(req.query.afterSeq || 0);
    const afterSeq = Number.isFinite(querySeq) && querySeq > 0 ? querySeq : Number.isFinite(headerSeq) ? headerSeq : 0;
    runManager.attachToScopeStream(user.tenantId, user.id, 'session', row.id, res, afterSeq);
  });

  router.get('/sessions', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const includeChannelTraces = String(req.query.includeChannelTraces || '') === '1';
    const rows = includeChannelTraces
      ? (appDb.db
          .prepare(
            `SELECT s.*, p.name AS project_name
             FROM chat_sessions s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.tenant_id = ? AND s.user_id = ?
             ORDER BY COALESCE(s.pinned, 0) DESC, s.updated_at DESC`
          )
          .all(user.tenantId, user.id) as unknown as SessionRow[])
      : (appDb.db
          .prepare(
            `SELECT s.*, p.name AS project_name
             FROM chat_sessions s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.tenant_id = ? AND s.user_id = ?
               AND s.title NOT LIKE '[任务 · %'
               AND NOT (
                 s.project_id IS NOT NULL
                 AND s.project_id IN (
                   SELECT c.project_id FROM chat_channels c
                   WHERE c.tenant_id = ? AND c.user_id = ? AND c.project_id IS NOT NULL
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM chat_messages m WHERE m.session_id = s.id
                 )
               )
             ORDER BY COALESCE(s.pinned, 0) DESC, s.updated_at DESC`
          )
          .all(user.tenantId, user.id, user.tenantId, user.id) as unknown as SessionRow[]);
    res.json({ sessions: rows.map(mapSession) });
  });

  router.post('/sessions', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const body = (req.body || {}) as CreateSessionRequest;
    const settings = getUserSettings(appDb, user.id);

    const projectId = body.projectId ? String(body.projectId).trim() : null;
    if (projectId) {
      const owned = appDb.db
        .prepare('SELECT id FROM projects WHERE id = ? AND tenant_id = ? AND user_id = ?')
        .get(projectId, user.tenantId, user.id);
      if (!owned) {
        res.status(400).json({ error: '指定的项目不存在或无权访问' });
        return;
      }
    }

    const id = newId('sess');
    const now = new Date().toISOString();
    const title = ((body.title || '').trim() || '新建任务').slice(0, 200);
    const mode = body.mode || settings.defaultMode;
    const permission = body.permission || settings.defaultPermission;
    const model = body.model || settings.defaultModel;
    if (body.model && !isCampusResourceAuthorizedForUser(appDb, user, 'model', body.model)) {
      res.status(403).json({ error: '所选模型未向您所在院系或专业分发授权' });
      return;
    }
    const thinkingLevel = body.thinkingLevel || settings.thinkingLevel;

    appDb.db
      .prepare(
        `INSERT INTO chat_sessions
         (id, tenant_id, user_id, project_id, title, mode, permission, model, thinking_level, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, user.tenantId, user.id, projectId, title, mode, permission, model, thinkingLevel, now, now);

    const created = loadSessionRow(user.tenantId, user.id, id)!;
    mirrorSessionRow(created);
    res.status(201).json({ session: mapSession(created) });
  });

  router.get('/sessions/:id', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const msgRows = appDb.db
      .prepare('SELECT * FROM chat_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC')
      .all(row.id, user.id) as unknown as MessageRow[];
    const apprRows = appDb.db
      .prepare("SELECT * FROM tool_approvals WHERE session_id = ? AND user_id = ? AND status = 'pending' ORDER BY created_at ASC")
      .all(row.id, user.id) as unknown as ApprovalRow[];

    const payload: SessionDetailResponse = {
      session: mapSession(row),
      messages: msgRows.map(mapMessage),
      pendingApprovals: apprRows.map(mapApproval)
    };
    res.json(payload);
  });

  router.patch('/sessions/:id', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }

    const body = (req.body || {}) as UpdateSessionRequest;
    const title = (body.title !== undefined ? body.title.trim() || row.title : row.title).slice(0, 200);
    const projectId = body.projectId !== undefined ? body.projectId : row.project_id;
    if (projectId) {
      const owned = appDb.db
        .prepare('SELECT id FROM projects WHERE id = ? AND tenant_id = ? AND user_id = ?')
        .get(projectId, user.tenantId, user.id);
      if (!owned) {
        res.status(400).json({ error: '指定的项目不存在或无权访问' });
        return;
      }
    }
    const mode = body.mode ?? row.mode;
    const permission = body.permission ?? row.permission;
    if (body.model !== undefined && body.model && !isCampusResourceAuthorizedForUser(appDb, user, 'model', body.model)) {
      res.status(403).json({ error: '所选模型未向您所在院系或专业分发授权' });
      return;
    }
    const model = body.model ?? row.model;
    const thinkingLevel = body.thinkingLevel ?? row.thinking_level;
    const kbJson = body.selectedKbIds !== undefined ? JSON.stringify(body.selectedKbIds) : row.selected_kb_ids_json;
    const expertId = body.selectedExpertId !== undefined ? body.selectedExpertId : row.selected_expert_id;
    if (expertId && user.role !== 'admin') {
      const gov = getTenantGovernance(appDb, user.tenantId);
      const userPolicy = getUserPolicyRow(appDb, user.id);
      if (
        gov.disabledExpertIds.includes(expertId) ||
        (userPolicy.allowedExpertIds && !userPolicy.allowedExpertIds.includes(expertId))
      ) {
        res.status(403).json({ error: '指定的专家或助手已被管理员禁用或未授权访问' });
        return;
      }
      if (
        (expertId.startsWith('bot_') || getBotByIdOrSlug(appDb, user.tenantId, expertId)) &&
        !getRunnableBotForUser(appDb, user, expertId)
      ) {
        res.status(403).json({ error: '指定的数字助手不存在、已停用或无权访问' });
        return;
      }
    }
    const pinned = body.pinned !== undefined ? (body.pinned ? 1 : 0) : Number(row.pinned ?? 0);
    const archived = body.archived !== undefined ? (body.archived ? 1 : 0) : Number(row.archived ?? 0);
    const metaOnlyToggle =
      body.title === undefined &&
      body.projectId === undefined &&
      body.mode === undefined &&
      body.permission === undefined &&
      body.model === undefined &&
      body.thinkingLevel === undefined &&
      body.selectedKbIds === undefined &&
      body.selectedExpertId === undefined &&
      (body.pinned !== undefined || body.archived !== undefined);
    const updatedAt = metaOnlyToggle ? row.updated_at : new Date().toISOString();

    appDb.db
      .prepare(
        `UPDATE chat_sessions
         SET title = ?, project_id = ?, mode = ?, permission = ?, model = ?, thinking_level = ?,
             selected_kb_ids_json = ?, selected_expert_id = ?, pinned = ?, archived = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        title,
        projectId,
        mode,
        permission,
        model,
        thinkingLevel,
        kbJson,
        expertId,
        pinned,
        archived,
        updatedAt,
        row.id
      );

    const updated = loadSessionRow(user.tenantId, user.id, row.id)!;
    mirrorSessionRow(updated);
    res.json({ session: mapSession(updated) });
  });

  router.delete('/sessions/:id', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    runtime.abortSession(row.id);
    appDb.db.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(row.id);
    appDb.db.prepare('DELETE FROM tool_approvals WHERE session_id = ?').run(row.id);
    appDb.db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(row.id);
    mirrorCampusDeleteToMysql(appDb.mysqlPool, 'chat_sessions', row.id, row.tenant_id);
    res.json({ ok: true });
  });

  router.post('/sessions/:id/abort', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    runManager.abortScope(user.tenantId, user.id, 'session', row.id);
    runtime.abortSession(row.id);
    res.json({ ok: true });
  });

  router.post('/sessions/:id/steer', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const content = String((req.body as { content?: string })?.content || '').trim();
    if (!content) {
      res.status(400).json({ error: '补充内容不能为空' });
      return;
    }
    const steered = runtime.steerSession(row.id, content);
    res.json({
      ok: true,
      queued: steered,
      mode: steered ? 'steered' : 'idle',
      message: steered ? '已并入当前执行轮次，助手将按你的补充继续推进' : '当前没有运行中的轮次，可直接发送消息'
    });
  });

  router.get('/sessions/:id/steps', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const steps = listDelegationStepsForScope(appDb, user.tenantId, user.id, 'session', row.id);
    res.json({ steps });
  });

  router.post('/sessions/:id/retry-step', async (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const body = (req.body || {}) as { stepId?: string; extraHint?: string };
    const stepId = String(body.stepId || '').trim();
    if (!stepId) {
      res.status(400).json({ error: '请提供需要重试的步骤 ID（stepId）' });
      return;
    }
    let selectedKbIds: string[] = [];
    try {
      selectedKbIds = JSON.parse(row.selected_kb_ids_json) as string[];
    } catch {
      selectedKbIds = [];
    }
    const result = await executeRetryDelegationStep({
      appDb,
      runtime,
      user,
      scopeType: 'session',
      scopeId: row.id,
      stepId,
      extraHint: body.extraHint,
      fallbackProjectId: row.project_id,
      selectedKbIds,
      defaultModel: row.model,
      thinkingLevel: (row.thinking_level as ThinkingLevel) || 'default'
    });
    res.status(result.httpStatus).json(result.body);
  });

  router.post('/sessions/:id/compact', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const allMsgs = appDb.db
      .prepare('SELECT * FROM chat_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC')
      .all(row.id, user.id) as unknown as MessageRow[];

    if (allMsgs.length <= 4) {
      res.json({
        ok: true,
        compactedCount: 0,
        remainingCount: allMsgs.length,
        summaryPreview: '当前会话轮次较短，暂无需压缩上下文。'
      });
      return;
    }

    const toCompact = allMsgs.slice(0, allMsgs.length - 2);
    const keepRecent = allMsgs.slice(-2);
    const bullets = toCompact.map(m => {
      const prefix = m.role === 'user' ? '用户' : 'Telo';
      const line = m.content.replace(/\s+/g, ' ').trim().slice(0, 120);
      return `- ${prefix}：${line}${m.content.length > 120 ? '…' : ''}`;
    });
    const digest = `【上下文已压缩 · 合并前 ${toCompact.length} 条历史消息】\n\n${bullets.join('\n')}`;
    const digestId = newId('msg');
    const digestTs = toCompact[0]?.created_at || new Date().toISOString();

    for (const old of toCompact) {
      appDb.db.prepare('DELETE FROM chat_messages WHERE id = ?').run(old.id);
    }
    appDb.db
      .prepare(
        `INSERT INTO chat_messages (id, tenant_id, user_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, ?, 'assistant', ?, ?)`
      )
      .run(digestId, user.tenantId, user.id, row.id, digest, digestTs);

    appDb.db
      .prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), row.id);
    const compactedRow = loadSessionRow(user.tenantId, user.id, row.id);
    if (compactedRow) mirrorSessionRow(compactedRow);

    res.json({
      ok: true,
      compactedCount: toCompact.length,
      remainingCount: keepRecent.length + 1,
      summaryPreview: digest.slice(0, 220)
    });
  });

  router.get('/sessions/:id/export', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const msgs = appDb.db
      .prepare('SELECT * FROM chat_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC')
      .all(row.id, user.id) as unknown as MessageRow[];
    const lines = [
      `# ${row.title || 'Telo 对话记录'}`,
      '',
      `- 导出时间：${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
      `- 模型：${row.model}`,
      `- 消息条数：${msgs.length}`,
      '',
      '---',
      ''
    ];
    for (const m of msgs) {
      lines.push(`## ${m.role === 'user' ? '用户' : 'Telo'}（${m.created_at.replace('T', ' ').slice(0, 19)}）`);
      lines.push('');
      lines.push(m.content);
      lines.push('');
    }
    const safeFileName = (row.title || 'telo-chat').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 48);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeFileName)}.md`);
    res.send(lines.join('\n'));
  });

  router.post('/sessions/:id/messages', async (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = loadSessionRow(user.tenantId, user.id, req.params.id);
    if (!row) {
      res.status(404).json({ error: '未找到该会话' });
      return;
    }
    const reqBody = (req.body || {}) as { content?: string; regenerate?: boolean };
    const isRegenerate = Boolean(reqBody.regenerate);
    let content = String(reqBody.content || '').trim();
    if (!isRegenerate && !content) {
      res.status(400).json({ error: '消息内容不能为空' });
      return;
    }

    // Enforce tenant daily message quota for non-admin users when configured (> 0)
    if (user.role !== 'admin') {
      const gov = getTenantGovernance(appDb, user.tenantId);
      if (gov.dailyMessageQuota > 0) {
        const usedToday = getUserTodayMessageCount(appDb, user.tenantId, user.id);
        if (usedToday >= gov.dailyMessageQuota) {
          res.status(429).json({ error: `今日对话次数已达管理员设置的上限（${gov.dailyMessageQuota} 条），请明日再试或联系管理员调整配额` });
          return;
        }
      }
    }

    // Enforce Campus shared Token quota pool across direct Web sessions (atomic DB reservation)
    const tokenQuota = reserveTokenQuotaForUser(appDb, user, {
      deptId: user.deptId ?? null,
      majorId: user.majorId ?? null,
      source: 'web_session'
    });
    if (!tokenQuota.allowed) {
      recordAiAuditLog(appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId: user.deptId ?? null,
        majorId: user.majorId ?? null,
        actorName: user.displayName,
        action: 'quota_blocked',
        targetType: 'web_session',
        targetId: row.id,
        status: 'blocked',
        summary: tokenQuota.reason || 'Token 配额超限拦截'
      });
      res.status(429).json({ error: tokenQuota.reason || '当前 Token 额度池已用尽，请联系管理员调整配额' });
      return;
    }
    let pendingReservationId = tokenQuota.reservationId;
    const releasePendingReservation = () => {
      if (!pendingReservationId) return;
      const id = pendingReservationId;
      pendingReservationId = undefined;
      try {
        releaseTokenQuotaReservation(appDb, id);
      } catch {
        // Ignore if DB already closed during shutdown
      }
    };

    try {
      // Load previous history BEFORE appending new user message (or strip trailing assistant reply on in-place regenerate)
      const prevRows = appDb.db
        .prepare('SELECT * FROM chat_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC')
        .all(row.id, user.id) as unknown as MessageRow[];

      let history: MessageDTO[];
      let userMsg: MessageDTO;
      let nextTitle = row.title;
      let shouldAutoName = false;
      const removedIds: string[] = [];
      const now = new Date().toISOString();

      if (isRegenerate) {
        let lastUserIdx = -1;
        for (let i = prevRows.length - 1; i >= 0; i -= 1) {
          if (prevRows[i]?.role === 'user') {
            lastUserIdx = i;
            break;
          }
        }
        if (lastUserIdx === -1) {
          releasePendingReservation();
          res.status(400).json({ error: '暂无可重新生成的上一条提问' });
          return;
        }
        const trailing = prevRows.slice(lastUserIdx + 1);
        for (const old of trailing) {
          appDb.db.prepare('DELETE FROM chat_messages WHERE id = ? AND session_id = ?').run(old.id, row.id);
          removedIds.push(old.id);
        }
        const targetUserRow = prevRows[lastUserIdx]!;
        content = targetUserRow.content;
        history = prevRows.slice(0, lastUserIdx).map(mapMessage);
        userMsg = mapMessage(targetUserRow);
      } else {
        history = prevRows.map(mapMessage);
        const isFirstMessage = history.length === 0;

        // Save user message
        const userMsgId = newId('msg');
        appDb.db
          .prepare(
            `INSERT INTO chat_messages (id, tenant_id, user_id, session_id, role, content, created_at)
             VALUES (?, ?, ?, ?, 'user', ?, ?)`
          )
          .run(userMsgId, user.tenantId, user.id, row.id, content, now);

        // Auto-name session if still default (uses Settings -> autoTitleModel; never overrides user-renamed titles)
        shouldAutoName = isDefaultSessionTitleForAutoName(row, content, isFirstMessage);
        appDb.db
          .prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?')
          .run(now, row.id);
        const touchedRow = loadSessionRow(user.tenantId, user.id, row.id);
        if (touchedRow) mirrorSessionRow(touchedRow);

        userMsg = {
          id: userMsgId,
          sessionId: row.id,
          role: 'user',
          content,
          createdAt: now
        };
      }

      runManager.startRun({
        tenantId: user.tenantId,
        userId: user.id,
        scopeType: 'session',
        scopeId: row.id,
        initialResponse: res,
        onBeforeQueue: (emit) => {
          if (isRegenerate) {
            emit('messages_replaced', { removedIds });
          } else {
            emit('user_message', userMsg);
          }
        },
        onAbort: () => {
          runtime.abortSession(row.id);
        },
        onCleanup: releasePendingReservation,
        execute: async ({ emit }) => {
        const originalTitle = row.title;
        let runEnded = false;
        const titleTask = shouldAutoName
          ? runtime
              .generateShortTitle(user, content)
              .then((smartTitle) => {
                const fallbackTitle =
                  originalTitle === '新建任务'
                    ? extractSessionPreviewText(content).slice(0, 18) || originalTitle
                    : originalTitle;
                const resolvedTitle = (smartTitle || fallbackTitle || '').trim().slice(0, 200);
                if (!resolvedTitle || resolvedTitle === originalTitle) return;
                const latest = loadSessionRow(user.tenantId, user.id, row.id);
                if (!latest || latest.title !== originalTitle) return;
                const titledAt = new Date().toISOString();
                appDb.db
                  .prepare('UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?')
                  .run(resolvedTitle, titledAt, row.id);
                const refreshed = loadSessionRow(user.tenantId, user.id, row.id);
                if (refreshed) mirrorSessionRow(refreshed);
                nextTitle = resolvedTitle;
                if (!runEnded && refreshed) {
                  emit('session_updated', { session: mapSession(refreshed) });
                }
              })
              .catch(() => {
                // Non-fatal: keep existing title when auto-naming fails
              })
          : Promise.resolve();

        try {

        let selectedKbIds: string[] = [];
        try {
          selectedKbIds = JSON.parse(row.selected_kb_ids_json) as string[];
        } catch {
          selectedKbIds = [];
        }

        // Support @Bot mention inside classic project Sessions!
        const installedBots = listBotsForUser(appDb, user).filter((b) => b.installed && b.enabled);
        const mentionedBot =
          installedBots
            .sort((a, b) => b.name.length - a.name.length)
            .find((b) => content.includes(`@${b.name}`) || content.toLowerCase().includes(`@${b.slug.toLowerCase()}`)) ||
          (row.selected_expert_id ? getRunnableBotForUser(appDb, user, row.selected_expert_id) : null);

        const mentionedWikis = resolveMentionedWikiPages(appDb, user, content);
        const wikiContextBlock =
          mentionedWikis.length > 0
            ? '## 用户本次 @ 引用的个人 Wiki 页面（已确认口径，请优先遵循）\n' +
              mentionedWikis.map((w) => `### Wiki：${w.title}\n${w.content.slice(0, 2200)}`).join('\n\n')
            : '';

        if (row.project_id) {
          const syncedSessionAtts = syncMessageAttachmentsToProject(appDb, user, content, row.project_id, {
            sourceTitle: `会话 · ${nextTitle}`
          });
          if (syncedSessionAtts.some((s) => s.changed)) {
            emit('project_files_changed', { projectId: row.project_id });
          }
        }

        const outcome = await runtime.runSessionTurn({
          user,
          sessionId: row.id,
          projectId: row.project_id,
          selectedExpertId: row.selected_expert_id,
          selectedKbIds,
          mode: row.mode as RunMode,
          permission: row.permission as PermissionPolicy,
          modelId: row.model,
          thinkingLevel: row.thinking_level as ThinkingLevel,
          history,
          userContent: content,
          emit,
          bot: mentionedBot,
          sourceType: 'session',
          sourceTitle: `会话 · ${nextTitle}`,
          extraContextBlock: wikiContextBlock
        });

        if (outcome.errorCode === 'missing_api_key') {
          return;
        }

        if ((outcome.tokenStats?.promptTokens || 0) + (outcome.tokenStats?.completionTokens || 0) > 0) {
          settleTokenQuotaReservation(appDb, pendingReservationId, {
            tenantId: user.tenantId,
            userId: user.id,
            deptId: user.deptId ?? null,
            majorId: user.majorId ?? null,
            runId: outcome.runId || null,
            source: 'web_session',
            model: outcome.model || row.model,
            promptTokens: Number(outcome.tokenStats?.promptTokens ?? 0),
            completionTokens: Number(outcome.tokenStats?.completionTokens ?? 0)
          });
          pendingReservationId = undefined;
        }

        let wikiNotices: WikiNoticeDTO[] = [];
        const savedMemoryByTool = outcome.toolEvents.some(
          (t) => t.toolName === 'save_personal_memory' && t.status === 'done'
        );
        const runWikiSync = runtime.isMockModelForUser(user, row.model);
        const wikiParams = {
          appDb,
          user,
          sourceType: 'chat' as const,
          sourceId: row.id,
          sourceTitle: `会话 · ${nextTitle}`,
          userText: content,
          assistantReply: outcome.content,
          runtime
        };
        if (!savedMemoryByTool && runWikiSync) {
          try {
            const notice = await autoExtractWikiAfterTurn(wikiParams);
            if (notice) {
              wikiNotices = [notice];
              emit('wiki_notice', { notices: wikiNotices });
            }
          } catch {
            // non-fatal
          }
        }

        const asstId = newId('msg');
        const doneAt = new Date().toISOString();
        appDb.db
          .prepare(
            `INSERT INTO chat_messages
             (id, tenant_id, user_id, session_id, role, content, thinking, model, token_stats_json, tool_events_json, delegate_traces_json, wiki_notices_json, attachments_json, created_at)
             VALUES (?, ?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            asstId,
            user.tenantId,
            user.id,
            row.id,
            outcome.content,
            outcome.thinking,
            outcome.model,
            JSON.stringify(outcome.tokenStats),
            JSON.stringify(outcome.toolEvents),
            JSON.stringify(outcome.delegateTraces || []),
            JSON.stringify(wikiNotices),
            JSON.stringify(outcome.attachments || []),
            doneAt
          );
        attachMessageIdToDelegationSteps(appDb, outcome.runId, asstId);
        appDb.db.prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run(doneAt, row.id);
        const doneRow = loadSessionRow(user.tenantId, user.id, row.id);
        if (doneRow) mirrorSessionRow(doneRow);

        const asstMsg: MessageDTO = {
          id: asstId,
          sessionId: row.id,
          role: 'assistant',
          content: outcome.content,
          thinking: outcome.thinking || undefined,
          model: outcome.model,
          tokenStats: Object.keys(outcome.tokenStats).length ? outcome.tokenStats : undefined,
          toolEvents: outcome.toolEvents.length ? outcome.toolEvents : undefined,
          delegateTraces: outcome.delegateTraces.length ? outcome.delegateTraces : undefined,
          wikiNotices: wikiNotices.length ? wikiNotices : undefined,
          attachments: outcome.attachments.length ? outcome.attachments : undefined,
          createdAt: doneAt
        };
        await titleTask;
        const updatedSession = mapSession(loadSessionRow(user.tenantId, user.id, row.id)!);
        emit('done', { message: asstMsg, session: updatedSession });

        if (!savedMemoryByTool && !runWikiSync) {
          void autoExtractWikiAfterTurn(wikiParams)
            .then((notice) => {
              if (!notice) return;
              try {
                appDb.db
                  .prepare('UPDATE chat_messages SET wiki_notices_json = ? WHERE id = ?')
                  .run(JSON.stringify([notice]), asstId);
              } catch {
                // DB may be closed during shutdown
              }
            })
            .catch(() => {
              // non-fatal
            });
        }
        } catch (err) {
          const partial = getPartialTokenStatsFromError(err);
          if (partial && partial.promptTokens + partial.completionTokens > 0) {
            settleTokenQuotaReservation(appDb, pendingReservationId, {
              tenantId: user.tenantId,
              userId: user.id,
              deptId: user.deptId ?? null,
              majorId: user.majorId ?? null,
              runId: partial.runId || null,
              source: 'web_session',
              model: partial.model || row.model,
              promptTokens: partial.promptTokens,
              completionTokens: partial.completionTokens
            });
            pendingReservationId = undefined;
          }
          throw err;
        } finally {
          runEnded = true;
          releasePendingReservation();
        }
      }
      });
    } catch (err) {
      releasePendingReservation();
      if (!res.headersSent) {
        res.status(500).json({ error: sanitizeErrorMessage(err, 220) });
      }
    }
  });

  router.post('/approvals/:approvalId/resolve', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const body = (req.body || {}) as { decision?: string; rememberForSession?: boolean };
    const decision = body.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      res.status(400).json({ error: 'decision 必须为 approved 或 rejected' });
      return;
    }
    const approval = runtime.resolveApproval(user.tenantId, user.id, req.params.approvalId, decision, {
      rememberForSession: Boolean(body.rememberForSession)
    });
    if (!approval) {
      res.status(404).json({ error: '未找到该待确认请求' });
      return;
    }
    res.json({ approval });
  });

  router.post('/clarity/:clarityId/resolve', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const body = (req.body || {}) as ResolveClarityRequest;
    const clarity = runtime.resolveClarity(user.tenantId, user.id, req.params.clarityId, body);
    if (!clarity) {
      res.status(404).json({ error: '未找到该澄清卡片或已过期' });
      return;
    }
    res.json({ clarity });
  });

  router.post('/prompt/enhance', async (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const quota = reserveTokenQuotaForUser(appDb, user, {
      deptId: user.deptId ?? null,
      majorId: user.majorId ?? null,
      source: 'prompt_enhance'
    });
    if (!quota.allowed) {
      recordAiAuditLog(appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId: user.deptId ?? null,
        majorId: user.majorId ?? null,
        actorName: user.displayName,
        action: 'quota_blocked',
        targetType: 'prompt_enhance',
        targetId: '',
        status: 'blocked',
        summary: quota.reason || 'Token 配额超限拦截（/prompt/enhance）'
      });
      res.status(429).json({ error: quota.reason || '当前 Token 额度池已用尽' });
      return;
    }
    let pendingReservationId = quota.reservationId;
    try {
      const body = (req.body || {}) as Partial<EnhancePromptRequest>;
      const text = (body.text || '').trim();
      if (!text) {
        res.status(400).json({ error: '请输入需要增强的提示词' });
        return;
      }
      const { tokenUsage, ...publicResult } = await runtime.enhancePrompt(
        user,
        text,
        body.selectedKbNames || []
      );
      if (tokenUsage && tokenUsage.promptTokens + tokenUsage.completionTokens > 0) {
        settleTokenQuotaReservation(appDb, pendingReservationId, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: user.deptId ?? null,
          majorId: user.majorId ?? null,
          source: 'prompt_enhance',
          model: tokenUsage.model || publicResult.usedModel,
          promptTokens: tokenUsage.promptTokens,
          completionTokens: tokenUsage.completionTokens
        });
        pendingReservationId = undefined;
      }
      res.json(publicResult);
    } finally {
      if (pendingReservationId) {
        releaseTokenQuotaReservation(appDb, pendingReservationId);
        pendingReservationId = undefined;
      }
    }
  });

  // v0.7.0: Predict Next User Input (Tab ghost completion after assistant reply)
  router.post('/prompt/predict-next', async (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const quota = reserveTokenQuotaForUser(appDb, user, {
      deptId: user.deptId ?? null,
      majorId: user.majorId ?? null,
      source: 'prompt_predict'
    });
    if (!quota.allowed) {
      recordAiAuditLog(appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId: user.deptId ?? null,
        majorId: user.majorId ?? null,
        actorName: user.displayName,
        action: 'quota_blocked',
        targetType: 'prompt_predict',
        targetId: '',
        status: 'blocked',
        summary: quota.reason || 'Token 配额超限拦截（/prompt/predict-next）'
      });
      res.status(429).json({ error: quota.reason || '当前 Token 额度池已用尽' });
      return;
    }
    let pendingReservationId = quota.reservationId;
    try {
      const body = (req.body || {}) as { userText?: string; assistantText?: string };
      const { tokenUsage, ...publicResult } = await runtime.predictNextUserInput(
        user,
        String(body.userText || ''),
        String(body.assistantText || '')
      );
      if (tokenUsage && tokenUsage.promptTokens + tokenUsage.completionTokens > 0) {
        settleTokenQuotaReservation(appDb, pendingReservationId, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: user.deptId ?? null,
          majorId: user.majorId ?? null,
          source: 'prompt_predict',
          model: tokenUsage.model || publicResult.usedModel,
          promptTokens: tokenUsage.promptTokens,
          completionTokens: tokenUsage.completionTokens
        });
        pendingReservationId = undefined;
      }
      res.json(publicResult);
    } finally {
      if (pendingReservationId) {
        releaseTokenQuotaReservation(appDb, pendingReservationId);
        pendingReservationId = undefined;
      }
    }
  });

  // v0.7.1: Stateless `/btw` side-question (borrows context, never pollutes conversation history)
  router.post('/btw', async (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const quota = reserveTokenQuotaForUser(appDb, user, {
      deptId: user.deptId ?? null,
      majorId: user.majorId ?? null,
      source: 'btw'
    });
    if (!quota.allowed) {
      recordAiAuditLog(appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId: user.deptId ?? null,
        majorId: user.majorId ?? null,
        actorName: user.displayName,
        action: 'quota_blocked',
        targetType: 'btw',
        targetId: '',
        status: 'blocked',
        summary: quota.reason || 'Token 配额超限拦截（/btw）'
      });
      res.status(429).json({ error: quota.reason || '当前 Token 额度池已用尽' });
      return;
    }
    let pendingReservationId = quota.reservationId;
    try {
      const body = (req.body || {}) as {
        question?: string;
        channelId?: string;
        sessionId?: string;
        model?: string;
      };
      const question = String(body.question || '').trim();
      if (!question) {
        res.status(400).json({ error: '请在 /btw 后输入你想顺便问的问题' });
        return;
      }

      const contextMessages: Array<{ sender: string; content: string }> = [];
      if (body.channelId) {
        const ch = appDb.db
          .prepare('SELECT id FROM chat_channels WHERE id = ? AND tenant_id = ? AND user_id = ?')
          .get(body.channelId, user.tenantId, user.id) as { id: string } | undefined;
        if (ch) {
          const rows = appDb.db
            .prepare(
              `SELECT sender_name, content FROM channel_messages
               WHERE channel_id = ? AND tenant_id = ? AND user_id = ? AND parent_message_id IS NULL
               ORDER BY created_at DESC LIMIT 6`
            )
            .all(ch.id, user.tenantId, user.id) as Array<{ sender_name: string; content: string }>;
          rows.reverse();
          for (const r of rows) {
            contextMessages.push({ sender: r.sender_name || '成员', content: r.content });
          }
        }
      } else if (body.sessionId) {
        const sess = loadSessionRow(user.tenantId, user.id, body.sessionId);
        if (sess) {
          const rows = appDb.db
            .prepare(
              `SELECT role, content FROM chat_messages
               WHERE session_id = ? AND tenant_id = ? AND user_id = ?
               ORDER BY created_at DESC LIMIT 6`
            )
            .all(sess.id, user.tenantId, user.id) as Array<{ role: string; content: string }>;
          rows.reverse();
          for (const r of rows) {
            contextMessages.push({ sender: r.role === 'user' ? '用户' : 'Telo', content: r.content });
          }
        }
      }

      const { tokenUsage, ...publicResult } = await runtime.answerBtwQuestion(user, {
        question,
        contextMessages,
        model: body.model
      });
      if (tokenUsage && tokenUsage.promptTokens + tokenUsage.completionTokens > 0) {
        settleTokenQuotaReservation(appDb, pendingReservationId, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: user.deptId ?? null,
          majorId: user.majorId ?? null,
          source: 'btw',
          model: tokenUsage.model || publicResult.usedModel,
          promptTokens: tokenUsage.promptTokens,
          completionTokens: tokenUsage.completionTokens
        });
        pendingReservationId = undefined;
      }
      res.json(publicResult);
    } finally {
      if (pendingReservationId) {
        releaseTokenQuotaReservation(appDb, pendingReservationId);
        pendingReservationId = undefined;
      }
    }
  });

  return router;
}
