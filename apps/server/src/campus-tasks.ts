import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import type {
  CampusTaskArtifactDTO,
  CampusTaskConfirmRequest,
  CampusTaskDTO,
  CampusTaskLogDTO,
  CampusTaskStatus,
  CampusTaskSubmitRequest,
  ClarityRequestDTO,
  ToolApprovalDTO,
  UserDTO
} from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import type { AuthedRequest } from './auth.js';
import { newId } from './crypto.js';
import { getRunnableBotForUser, ensureTenantDefaultBots } from './bots.js';
import { isStrongConfiguredSecret } from './campus-sso.js';
import { isProtectedExternalKbId, listAccessibleKbIdsForUser } from './kb.js';
import { getUserSettings } from './settings.js';
import {
  canUserAccessScopedResource,
  getUserOrgContext,
  isCampusResourceAuthorizedForUser,
  recordAiAuditLog,
  releaseTokenQuotaReservation,
  reserveTokenQuotaForUser,
  settleTokenQuotaReservation
} from './campus-org.js';
import { mirrorCampusRowToMysql } from './db/mysql-adapter.js';
import {
  getPartialTokenStatsFromError,
  resolveDelegationModelId,
  type DelegationModelTier,
  type PiRuntimeManager
} from './pi-runtime.js';
import {
  fetchWithSsrfGuard,
  normalizeHost,
  sanitizeErrorMessage,
  validateUrlSync,
  type SsrfFetchOptions
} from './ssrf.js';

export type CampusTaskWebhookEvent =
  | 'campus.task.finished'
  | 'campus.task.failed'
  | 'campus.task.timed_out'
  | 'campus.task.cancelled'
  | 'campus.task.waiting_clarification'
  | 'campus.task.waiting_approval';

export interface CampusTaskServiceOptions {
  /**
   * Test-only hook for exercising local mock webhook receivers through fetchWithSsrfGuard.
   * Cloud metadata & HTTP redirect blocking (maxRedirects: 0) remain strictly enforced.
   * Never exposed via HTTP or environment variables.
   */
  allowLoopbackCallbacksForTest?: boolean;
  /** Optional webhook retry backoff delay in ms (default 350ms). */
  webhookRetryDelayMs?: number;
  /** Test-only hook for lower minimum task timeout (default 15_000ms). */
  minTimeoutMsForTest?: number;
}

interface CampusTaskRow {
  id: string;
  tenant_id: string;
  user_id: string;
  dept_id: string | null;
  major_id: string | null;
  project_id: string | null;
  bot_slug: string;
  skill_slug: string;
  title: string;
  prompt: string;
  input_context_json: string;
  model_tier: string;
  model_used: string;
  status: string;
  current_phase: string;
  step_count: number;
  elapsed_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  artifacts_json: string;
  pending_clarification_json: string | null;
  pending_approval_json: string | null;
  result_summary: string;
  result_content: string;
  error_message: string;
  callback_url: string;
  session_id: string | null;
  run_id: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

interface CampusTaskLogRow {
  id: string;
  task_id: string;
  seq: number;
  event_type: string;
  message: string;
  payload_json: string | null;
  created_at: string;
}

const TERMINAL_STATUSES = new Set<CampusTaskStatus>(['completed', 'failed', 'timed_out', 'cancelled']);
const MAX_PROMPT_CHARS = 50_000;
const MAX_INPUT_CONTEXT_CHARS = 65_536;
const MAX_SELECTED_KB_IDS = 20;
const MAX_SSE_PER_TASK = 10;
const MAX_SSE_GLOBAL = 200;
const INTERNAL_CONTEXT_META_KEY = '__teloTaskMeta';

export function getMaxConcurrentTasksGlobal(): number {
  const n = Number(process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS || '');
  return Number.isFinite(n) && n >= 1 && n <= 500 ? Math.floor(n) : 50;
}

export function getMaxConcurrentTasksPerUser(): number {
  const n = Number(process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER || '');
  return Number.isFinite(n) && n >= 1 && n <= 20 ? Math.floor(n) : 5;
}

export function checkAllowedCallbackHost(url: URL): { ok: true } | { ok: false; error: string } {
  const raw = String(process.env.TELO_ALLOWED_CALLBACK_HOSTS || '').trim();
  if (!raw) return { ok: true };
  const rules = raw
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean);
  if (rules.length === 0) return { ok: true };

  const host = normalizeHost(url.hostname);
  const effectivePort = url.port || (url.protocol === 'https:' ? '443' : '80');
  const hostWithPort = `${host}:${effectivePort}`;

  for (const rule of rules) {
    const cleanRule = rule.replace(/\.$/, '');
    if (!cleanRule) continue;
    if (!cleanRule.startsWith('[') && cleanRule.includes(':') && !cleanRule.includes('::')) {
      if (hostWithPort === cleanRule) return { ok: true };
      continue;
    }
    const normalizedRule = normalizeHost(cleanRule);
    if (normalizedRule.startsWith('*.')) {
      const suffix = normalizedRule.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return { ok: true };
      continue;
    }
    if (normalizedRule.startsWith('.')) {
      if (host.endsWith(normalizedRule) && host.length > normalizedRule.length) return { ok: true };
      continue;
    }
    if (host === normalizedRule) return { ok: true };
  }
  return {
    ok: false,
    error: `安全策略已拦截回调主机（${url.hostname} 不在 TELO_ALLOWED_CALLBACK_HOSTS 白名单内）`
  };
}

function formatCallbackFailedMessageForViewer(
  rawMessage: string,
  payloadJson: string | null | undefined,
  viewer?: Pick<UserDTO, 'role'>
): string {
  if (!viewer || viewer.role === 'admin') {
    return rawMessage;
  }
  const payload = safeParseJson<Record<string, unknown> | null>(payloadJson, null);
  const event = typeof payload?.event === 'string' && payload.event ? payload.event : 'campus.task';
  const attempts =
    typeof payload?.attempts === 'number' && Number.isFinite(payload.attempts) ? payload.attempts : 1;
  let safePath = '';
  if (typeof payload?.target === 'string' && payload.target) {
    try {
      safePath = new URL(payload.target).pathname || '/';
    } catch {
      safePath = '';
    }
  }
  const statusCode = typeof payload?.statusCode === 'number' ? payload.statusCode : null;
  const rawReason = typeof payload?.reason === 'string' ? payload.reason : '';
  let redactedReason: string;
  if (rawReason.includes('重定向')) {
    redactedReason = '安全策略已拦截未经允许的 HTTP 重定向跳转';
  } else if (rawReason.startsWith('安全策略') || rawReason.startsWith('URL ')) {
    redactedReason = '安全策略已拦截回调目标地址';
  } else if (statusCode !== null) {
    redactedReason = `目标接口返回 HTTP ${statusCode}`;
  } else {
    redactedReason = '回调网络连接失败或超时（详细内网信息仅校级管理员可见）';
  }
  return `Webhook 回调投递失败（${event} → [回调主机已脱敏]${safePath}，共尝试 ${attempts} 次）：${redactedReason}`;
}

function getConfiguredWebhookSecret(): string {
  const raw = String(process.env.TELO_CAMPUS_SERVICE_KEY || '').trim();
  return isStrongConfiguredSecret(raw) ? raw : '';
}

export function resolveWebhookEventForStatus(status: CampusTaskStatus): CampusTaskWebhookEvent | null {
  switch (status) {
    case 'completed':
      return 'campus.task.finished';
    case 'failed':
      return 'campus.task.failed';
    case 'timed_out':
      return 'campus.task.timed_out';
    case 'cancelled':
      return 'campus.task.cancelled';
    case 'waiting_clarification':
      return 'campus.task.waiting_clarification';
    case 'waiting_approval':
      return 'campus.task.waiting_approval';
    default:
      return null;
  }
}

export function computeWebhookSignature(serviceKey: string, timestamp: string, rawBody: string): string {
  const digest = crypto
    .createHmac('sha256', serviceKey)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

export function sanitizeCallbackUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return sanitizeErrorMessage(rawUrl, 120);
  }
}

function isSecurityRejectionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.startsWith('安全策略') || msg.startsWith('URL ');
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface PersistedTaskContext {
  userInputContext: Record<string, unknown>;
  selectedKbIds: string[];
}

function cleanUserInputContext(raw: unknown): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k === INTERNAL_CONTEXT_META_KEY) continue;
      clean[k] = v;
    }
  }
  return clean;
}

function serializeTaskInputContext(
  userInputContext: Record<string, unknown>,
  selectedKbIds: string[]
): string {
  if (selectedKbIds.length === 0) {
    return JSON.stringify(userInputContext);
  }
  return JSON.stringify({
    ...userInputContext,
    [INTERNAL_CONTEXT_META_KEY]: { selectedKbIds }
  });
}

function parseTaskInputContext(rawJson: string | null | undefined): PersistedTaskContext {
  const parsed = safeParseJson<Record<string, unknown>>(rawJson, {});
  const userInputContext: Record<string, unknown> = {};
  let selectedKbIds: string[] = [];
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [k, v] of Object.entries(parsed)) {
      if (k === INTERNAL_CONTEXT_META_KEY) {
        const meta = v as { selectedKbIds?: unknown } | null;
        if (meta && Array.isArray(meta.selectedKbIds)) {
          selectedKbIds = meta.selectedKbIds.map((id) => String(id).trim()).filter(Boolean);
        }
        continue;
      }
      userInputContext[k] = v;
    }
  }
  return { userInputContext, selectedKbIds };
}

export function validateCallbackUrlSync(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  const checked = validateUrlSync(rawUrl, {
    allowPrivateCampusLan: process.env.TELO_ALLOW_PRIVATE_CALLBACKS === '1',
    allowLoopback: false
  });
  if (!checked.ok) return checked;
  const hostCheck = checkAllowedCallbackHost(checked.url);
  if (!hostCheck.ok) return hostCheck;
  return checked;
}

function mapTaskRow(row: CampusTaskRow, logs?: CampusTaskLogDTO[]): CampusTaskDTO {
  const promptTokens = Number(row.prompt_tokens ?? 0);
  const completionTokens = Number(row.completion_tokens ?? 0);
  const { selectedKbIds } = parseTaskInputContext(row.input_context_json);
  return {
    taskId: row.id,
    userId: row.user_id,
    deptId: row.dept_id || null,
    majorId: row.major_id || null,
    projectId: row.project_id || null,
    botSlug: row.bot_slug || 'telo-bot',
    skillSlug: row.skill_slug || '',
    title: row.title,
    prompt: row.prompt,
    modelTier: (row.model_tier === 'fast' || row.model_tier === 'strong' ? row.model_tier : 'default') as DelegationModelTier,
    modelUsed: row.model_used || '',
    ...(selectedKbIds.length > 0 ? { selectedKbIds } : {}),
    status: row.status as CampusTaskStatus,
    currentPhase: row.current_phase || '',
    stepCount: Number(row.step_count ?? 0),
    elapsedMs: Number(row.elapsed_ms ?? 0),
    tokenStats: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens
    },
    artifacts: safeParseJson<CampusTaskArtifactDTO[]>(row.artifacts_json, []),
    pendingClarification: safeParseJson<ClarityRequestDTO | null>(row.pending_clarification_json, null),
    pendingApproval: safeParseJson<ToolApprovalDTO | null>(row.pending_approval_json, null),
    resultSummary: row.result_summary || '',
    resultContent: row.result_content || '',
    errorMessage: row.error_message || '',
    sessionId: row.session_id || null,
    runId: row.run_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at || null,
    ...(logs ? { logs } : {})
  };
}

export class CampusTaskService {
  private readonly subscribers = new Map<string, Set<Response>>();
  private readonly subscriberHeartbeats = new Map<Response, NodeJS.Timeout>();
  private readonly subscriberIsAdmin = new WeakMap<Response, boolean>();
  private readonly activeControllers = new Map<
    string,
    { controller: AbortController; sessionId: string; userId: string; quotaReservationId?: string; timer?: NodeJS.Timeout }
  >();
  private readonly activeWebhookControllers = new Set<AbortController>();
  private totalSubscriberCount = 0;
  private closed = false;

  constructor(
    private readonly appDb: AppDatabase,
    private readonly runtime: PiRuntimeManager,
    private readonly options?: CampusTaskServiceOptions
  ) {}

  public close(): void {
    this.closed = true;
    for (const ac of Array.from(this.activeWebhookControllers)) {
      try {
        ac.abort();
      } catch {
        // ignore
      }
      this.activeWebhookControllers.delete(ac);
    }
    for (const [taskId, active] of this.activeControllers.entries()) {
      if (active.timer) clearTimeout(active.timer);
      try {
        active.controller.abort();
        this.runtime.abortSession(active.sessionId);
      } catch {
        // ignore
      }
      this.activeControllers.delete(taskId);
    }
    for (const taskId of Array.from(this.subscribers.keys())) {
      this.closeSubscribers(taskId);
    }
    for (const [res, hb] of this.subscriberHeartbeats.entries()) {
      clearInterval(hb);
      this.subscriberHeartbeats.delete(res);
    }
    this.totalSubscriberCount = 0;
  }

  private getCallbackSsrfOptions(): SsrfFetchOptions {
    return {
      allowPrivateCampusLan: process.env.TELO_ALLOW_PRIVATE_CALLBACKS === '1',
      allowLoopback: Boolean(this.options?.allowLoopbackCallbacksForTest),
      maxRedirects: 0,
      timeoutMs: 8_000
    };
  }

  private sanitizeSelectedKbIds(user: UserDTO, rawIds: unknown): string[] {
    if (!Array.isArray(rawIds) || rawIds.length === 0) return [];
    const accessibleSet = new Set(listAccessibleKbIdsForUser(this.appDb, user.tenantId, user.id));
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of rawIds) {
      const id = String(item ?? '').trim();
      if (!id || seen.has(id)) continue;
      if (isProtectedExternalKbId(id)) continue;
      if (!accessibleSet.has(id)) continue;
      seen.add(id);
      result.push(id);
      if (result.length >= MAX_SELECTED_KB_IDS) break;
    }
    return result;
  }

  private sleepInterruptible(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private writeSse(res: Response, seq: number, event: string, data: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Ignore closed subscriber pipe
    }
  }

  private appendLog(taskId: string, eventType: string, message: string, payload?: unknown): CampusTaskLogDTO {
    const id = newId('tlog');
    const now = new Date().toISOString();
    const trimmedMsg = message.slice(0, 600);
    const payloadJson = payload !== undefined ? JSON.stringify(payload) : null;
    let seq = 1;
    let txStarted = false;
    try {
      this.appDb.db.exec('BEGIN IMMEDIATE');
      txStarted = true;
    } catch {
      // Already in transaction
    }
    try {
      const seqRow = this.appDb.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM campus_task_logs WHERE task_id = ?')
        .get(taskId) as { max_seq?: number } | undefined;
      seq = Number(seqRow?.max_seq ?? 0) + 1;
      this.appDb.db
        .prepare(
          `INSERT INTO campus_task_logs (id, task_id, seq, event_type, message, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, taskId, seq, eventType, trimmedMsg, payloadJson, now);
      if (txStarted) this.appDb.db.exec('COMMIT');
    } catch (err) {
      if (txStarted) {
        try {
          this.appDb.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
      }
      throw err;
    }
    mirrorCampusRowToMysql(this.appDb.mysqlPool, 'campus_task_logs', {
      id,
      task_id: taskId,
      seq,
      event_type: eventType,
      message: trimmedMsg,
      payload_json: payloadJson,
      created_at: now
    });

    const entry: CampusTaskLogDTO = { id, seq, eventType, message: trimmedMsg, createdAt: now };
    const subs = this.subscribers.get(taskId);
    if (subs) {
      for (const res of subs) {
        const isAdmin = this.subscriberIsAdmin.get(res) === true;
        if (eventType === 'callback_failed' && !isAdmin) {
          const redactedMsg = formatCallbackFailedMessageForViewer(trimmedMsg, payloadJson, { role: 'teacher' });
          this.writeSse(res, seq, eventType, {
            taskId,
            ...entry,
            message: redactedMsg
          });
        } else {
          this.writeSse(res, seq, eventType, { taskId, ...entry, payload });
        }
      }
    }
    return entry;
  }

  private detachSubscriber(taskId: string, res: Response): void {
    const hb = this.subscriberHeartbeats.get(res);
    if (hb) {
      clearInterval(hb);
      this.subscriberHeartbeats.delete(res);
    }
    const set = this.subscribers.get(taskId);
    if (set && set.delete(res)) {
      this.totalSubscriberCount = Math.max(0, this.totalSubscriberCount - 1);
      if (set.size === 0) {
        this.subscribers.delete(taskId);
      }
    }
  }

  private closeSubscribers(taskId: string): void {
    const subs = this.subscribers.get(taskId);
    if (!subs) return;
    for (const res of Array.from(subs)) {
      this.detachSubscriber(taskId, res);
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
    this.subscribers.delete(taskId);
  }

  public getTaskLogs(taskId: string, limit = 100, viewer?: Pick<UserDTO, 'role'>): CampusTaskLogDTO[] {
    const rows = this.appDb.db
      .prepare(
        `SELECT id, task_id, seq, event_type, message, payload_json, created_at
         FROM campus_task_logs
         WHERE task_id = ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .all(taskId, limit) as unknown as CampusTaskLogRow[];
    return rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      eventType: r.event_type,
      message:
        r.event_type === 'callback_failed'
          ? formatCallbackFailedMessageForViewer(r.message, r.payload_json, viewer)
          : r.message,
      createdAt: r.created_at
    }));
  }

  public getTask(taskId: string, includeLogs = false, viewer?: Pick<UserDTO, 'role'>): CampusTaskDTO | null {
    const row = this.appDb.db
      .prepare('SELECT * FROM campus_tasks WHERE id = ?')
      .get(taskId) as CampusTaskRow | undefined;
    if (!row) return null;
    return mapTaskRow(row, includeLogs ? this.getTaskLogs(taskId, 100, viewer) : undefined);
  }

  private checkConcurrencyLimit(userId: string): string | null {
    let userActiveCount = 0;
    for (const active of this.activeControllers.values()) {
      if (active.userId === userId) userActiveCount += 1;
    }
    if (userActiveCount >= getMaxConcurrentTasksPerUser() || this.activeControllers.size >= getMaxConcurrentTasksGlobal()) {
      return '当前并发执行任务数已达上限，请等待已有任务完成后再提交';
    }
    return null;
  }

  public canAccessTask(user: UserDTO, taskRow: CampusTaskRow): boolean {
    if (taskRow.tenant_id !== user.tenantId) return false;
    if (user.role === 'admin' || taskRow.user_id === user.id) return true;
    const org = getUserOrgContext(this.appDb, user.tenantId, user.id, user.role);
    if (taskRow.dept_id && org.adminDeptIds.has(taskRow.dept_id)) return true;
    return false;
  }

  public attachSseStream(taskId: string, res: Response, afterSeq = 0, viewer?: Pick<UserDTO, 'role'>): void {
    const existingSet = this.subscribers.get(taskId);
    if ((existingSet?.size ?? 0) >= MAX_SSE_PER_TASK || this.totalSubscriberCount >= MAX_SSE_GLOBAL) {
      res.status(429).json({ error: '当前任务实时流订阅连接数已达上限，请稍后再试' });
      return;
    }
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
    }
    this.subscriberIsAdmin.set(res, !viewer || viewer.role === 'admin');
    const existingLogs = this.getTaskLogs(taskId, 300, viewer);
    for (const log of existingLogs) {
      if (log.seq > afterSeq) {
        this.writeSse(res, log.seq, log.eventType, { taskId, ...log });
      }
    }
    const task = this.getTask(taskId, false, viewer);
    if (!task || TERMINAL_STATUSES.has(task.status)) {
      if (task) {
        this.writeSse(res, (existingLogs[existingLogs.length - 1]?.seq || 0) + 1, 'snapshot', { task });
      }
      if (!res.writableEnded) res.end();
      return;
    }
    let set = this.subscribers.get(taskId);
    if (!set) {
      set = new Set();
      this.subscribers.set(taskId, set);
    }
    set.add(res);
    this.totalSubscriberCount += 1;
    const hb = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.detachSubscriber(taskId, res);
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        this.detachSubscriber(taskId, res);
      }
    }, 30_000);
    hb.unref?.();
    this.subscriberHeartbeats.set(res, hb);
    const cleanup = () => this.detachSubscriber(taskId, res);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  private mirrorTaskRow(taskId: string): void {
    if (!this.appDb.mysqlPool) return;
    const row = this.appDb.db
      .prepare('SELECT * FROM campus_tasks WHERE id = ?')
      .get(taskId) as Record<string, string | number | null> | undefined;
    if (row) mirrorCampusRowToMysql(this.appDb.mysqlPool, 'campus_tasks', row);
  }

  public submitTask(user: UserDTO, reqBody: CampusTaskSubmitRequest): { task?: CampusTaskDTO; error?: string; statusCode?: number } {
    const prompt = String(reqBody.prompt || '').trim();
    if (!prompt) {
      return { error: '请提供任务执行指令 prompt', statusCode: 400 };
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      return { error: `任务指令 prompt 超出长度上限（最多 ${MAX_PROMPT_CHARS} 字符）`, statusCode: 400 };
    }

    const cleanInputContext = cleanUserInputContext(reqBody.inputContext);
    const rawUserContextJson = JSON.stringify(cleanInputContext);
    if (rawUserContextJson.length > MAX_INPUT_CONTEXT_CHARS) {
      return { error: 'inputContext 结构化上下文体积超出 64KB 上限', statusCode: 400 };
    }

    const callbackUrl = String(reqBody.callbackUrl || '').trim().slice(0, 512);
    if (callbackUrl) {
      const cbCheck = this.options?.allowLoopbackCallbacksForTest
        ? (() => {
            const base = validateUrlSync(callbackUrl, {
              allowPrivateCampusLan: process.env.TELO_ALLOW_PRIVATE_CALLBACKS === '1',
              allowLoopback: true
            });
            if (!base.ok) return base;
            const hostCheck = checkAllowedCallbackHost(base.url);
            return hostCheck.ok ? base : hostCheck;
          })()
        : validateCallbackUrlSync(callbackUrl);
      if (!cbCheck.ok) {
        return { error: `回调地址 callbackUrl 不安全：${cbCheck.error}`, statusCode: 400 };
      }
    }

    // Active concurrency cap (per-user & global)
    const concErr = this.checkConcurrencyLimit(user.id);
    if (concErr) {
      return { error: concErr, statusCode: 429 };
    }
    const org = getUserOrgContext(this.appDb, user.tenantId, user.id, user.role);
    const isCampusAdmin = user.role === 'admin' || org.orgRoles.has('campus_admin');
    const deptId = reqBody.deptId ? String(reqBody.deptId).trim() : org.primaryDeptId ?? null;
    const majorId = reqBody.majorId ? String(reqBody.majorId).trim() : org.primaryMajorId ?? null;
    if (!isCampusAdmin) {
      if (reqBody.deptId && deptId && !org.deptIds.has(deptId)) {
        return { error: '无权代表非所属院系提交任务或计入他人额度池', statusCode: 403 };
      }
      if (reqBody.majorId && majorId && !org.majorIds.has(majorId)) {
        return { error: '无权代表非所属专业提交任务', statusCode: 403 };
      }
    }

    const projectId = reqBody.projectId ? String(reqBody.projectId).trim() : null;
    if (projectId) {
      const proj = this.appDb.db
        .prepare('SELECT id, tenant_id, user_id, visibility, dept_id, major_id FROM projects WHERE id = ?')
        .get(projectId) as
        | {
            id: string;
            tenant_id: string;
            user_id: string;
            visibility?: string;
            dept_id?: string | null;
            major_id?: string | null;
          }
        | undefined;
      if (
        !proj ||
        !canUserAccessScopedResource(this.appDb, user, {
          tenantId: proj.tenant_id,
          ownerUserId: proj.user_id,
          visibility: proj.visibility,
          deptId: proj.dept_id,
          majorId: proj.major_id
        })
      ) {
        return { error: '指定的项目空间不存在或无访问权限', statusCode: 403 };
      }
    }

    ensureTenantDefaultBots(this.appDb, user.tenantId);
    const botSlug = String(reqBody.targetBot || 'telo-bot').trim() || 'telo-bot';
    const accessibleBot = getRunnableBotForUser(this.appDb, user, botSlug);
    if (!accessibleBot) {
      return { error: '指定的数字助手不存在、已被停用或未向您所在组织分发授权', statusCode: 403 };
    }
    const skillSlug = String(reqBody.skillSlug || '').trim();
    if (skillSlug && !isCampusResourceAuthorizedForUser(this.appDb, user, 'skill', skillSlug)) {
      return { error: '指定的专业技能未向您所在院系/专业授权分发', statusCode: 403 };
    }
    const requestedModel = String(reqBody.model || '').trim();
    if (requestedModel && !isCampusResourceAuthorizedForUser(this.appDb, user, 'model', requestedModel)) {
      return { error: '指定的模型未向您所在院系/专业授权分发', statusCode: 403 };
    }

    const taskId = newId('ctask');
    const quota = reserveTokenQuotaForUser(this.appDb, user, {
      deptId,
      majorId,
      taskId,
      source: 'api_task'
    });
    if (!quota.allowed) {
      recordAiAuditLog(this.appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId,
        majorId,
        actorName: user.displayName,
        action: 'quota_blocked',
        targetType: 'campus_task',
        targetId: '',
        status: 'blocked',
        summary: quota.reason || 'Token 配额超限拦截'
      });
      return { error: quota.reason || 'Token 配额已达上限', statusCode: 429 };
    }

    const modelTier: DelegationModelTier =
      reqBody.modelTier === 'fast' || reqBody.modelTier === 'strong' ? reqBody.modelTier : 'default';
    const title = String(reqBody.title || prompt.replace(/\s+/g, ' ').slice(0, 60)).trim().slice(0, 200);
    const selectedKbIds = this.sanitizeSelectedKbIds(user, reqBody.selectedKbIds);
    const inputContextJson = serializeTaskInputContext(cleanInputContext, selectedKbIds);
    const sessionId = newId('csess');
    const now = new Date().toISOString();

    try {
      this.appDb.db
        .prepare(
          `INSERT INTO campus_tasks (
            id, tenant_id, user_id, dept_id, major_id, project_id, bot_slug, skill_slug,
            title, prompt, input_context_json, model_tier, model_used, status, current_phase,
            step_count, elapsed_ms, prompt_tokens, completion_tokens, artifacts_json,
            pending_clarification_json, pending_approval_json, result_summary, result_content,
            error_message, callback_url, session_id, run_id, created_at, updated_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'queued', '排队等待执行', 0, 0, 0, 0, '[]', NULL, NULL, '', '', '', ?, ?, NULL, ?, ?, NULL)`
        )
        .run(
          taskId,
          user.tenantId,
          user.id,
          deptId,
          majorId,
          projectId,
          botSlug,
          skillSlug,
          title,
          prompt,
          inputContextJson,
          modelTier,
          callbackUrl,
          sessionId,
          now,
          now
        );

      this.mirrorTaskRow(taskId);
      this.appendLog(taskId, 'task_queued', `已受理开放任务：${title}`, {
        botSlug,
        skillSlug,
        modelTier,
        ...(selectedKbIds.length > 0 ? { selectedKbCount: selectedKbIds.length } : {})
      });
      recordAiAuditLog(this.appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId,
        majorId,
        actorName: user.displayName,
        action: 'task_submit',
        targetType: 'campus_task',
        targetId: taskId,
        summary: `提交校级开放任务「${title}」（助手：${botSlug}${skillSlug ? `，技能：${skillSlug}` : ''}）`
      });
    } catch (err) {
      if (quota.reservationId) {
        releaseTokenQuotaReservation(this.appDb, quota.reservationId);
      }
      throw err;
    }

    this.dispatchExecution(taskId, user, prompt, {
      sessionId,
      projectId,
      botSlug,
      skillSlug,
      explicitModel: reqBody.model,
      modelTier,
      selectedKbIds,
      inputContext: cleanInputContext,
      timeoutMs: reqBody.timeoutMs,
      callbackUrl,
      quotaReservationId: quota.reservationId
    });

    const created = this.getTask(taskId, true, user)!;
    return { task: created };
  }

  private dispatchExecution(
    taskId: string,
    user: UserDTO,
    turnPrompt: string,
    opts: {
      sessionId: string;
      projectId: string | null;
      botSlug: string;
      skillSlug: string;
      explicitModel?: string;
      modelTier: DelegationModelTier;
      selectedKbIds: string[];
      inputContext?: Record<string, unknown>;
      timeoutMs?: number;
      callbackUrl?: string;
      quotaReservationId?: string;
    }
  ): void {
    const controller = new AbortController();
    let pendingReservationId: string | undefined = opts.quotaReservationId;
    const startedAt = Date.now();
    const minTimeoutMs = Math.max(50, Math.min(15_000, this.options?.minTimeoutMsForTest ?? 15_000));
    const rawTimeout = Number(opts.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(minTimeoutMs, Math.min(600_000, Math.floor(rawTimeout)))
      : 180_000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      this.runtime.abortSession(opts.sessionId);
    }, timeoutMs);
    timer.unref?.();
    this.activeControllers.set(taskId, {
      controller,
      sessionId: opts.sessionId,
      userId: user.id,
      quotaReservationId: pendingReservationId,
      timer
    });

    void (async () => {
      try {
        const bot = getRunnableBotForUser(this.appDb, user, opts.botSlug) || undefined;
        const settings = getUserSettings(this.appDb, user.id);
        const fallbackModel = (opts.explicitModel || settings.defaultModel || 'deepseek-flash').trim();
        const resolvedModel = opts.explicitModel
          ? opts.explicitModel.trim()
          : resolveDelegationModelId(this.appDb, user, bot?.model, fallbackModel, opts.modelTier);

        const extraContextParts: string[] = [];
        if (opts.skillSlug) {
          extraContextParts.push(`## 指定优先技能\n请优先遵循技能 \`${opts.skillSlug}\` 的规程执行本任务。`);
        }
        if (opts.inputContext && Object.keys(opts.inputContext).length > 0) {
          extraContextParts.push(
            `## 外部业务系统传入的结构化上下文（JSON）\n\`\`\`json\n${JSON.stringify(opts.inputContext, null, 2).slice(0, 6000)}\n\`\`\``
          );
        }

        const effectivePrompt = opts.skillSlug ? `/skill:${opts.skillSlug} ${turnPrompt}` : turnPrompt;

        this.updateTaskStatus(taskId, 'thinking', '智能体分析任务与上下文中…', { model_used: resolvedModel });
        this.appendLog(taskId, 'thinking', `已分配模型 ${resolvedModel}，开始执行任务`);

        let stepCount = 0;
        const outcome = await this.runtime.runSessionTurn({
          user,
          sessionId: opts.sessionId,
          projectId: opts.projectId,
          selectedExpertId: null,
          selectedKbIds: opts.selectedKbIds,
          mode: 'agent',
          permission: 'accept-edits',
          modelId: resolvedModel,
          thinkingLevel: 'default',
          history: [],
          userContent: effectivePrompt,
          bot,
          sourceType: 'session',
          sourceTitle: `开放任务 ${taskId}`,
          extraContextBlock: extraContextParts.join('\n\n') || undefined,
          parentSignal: controller.signal,
          harnessOverrides: { timeoutMs },
          emit: (evName, evData) => {
            const payload = (evData && typeof evData === 'object' ? evData : {}) as Record<string, unknown>;
            if (evName === 'tool_start') {
              stepCount += 1;
              const summary = String(payload.summary || payload.toolName || '调用工具中…');
              this.updateTaskStatus(taskId, 'tool_running', summary, { step_count: stepCount });
              this.appendLog(taskId, 'tool_start', summary, payload);
            } else if (evName === 'delegate_progress') {
              const step = String(payload.step || '子助手协同中…');
              const botName = String(payload.botName || '');
              const phase = botName ? `${botName}：${step}` : step;
              this.updateTaskStatus(taskId, 'tool_running', phase, { step_count: stepCount });
              this.appendLog(taskId, 'delegate_progress', phase, payload);
            } else if (evName === 'clarity_required') {
              const clarity = (payload.clarity || payload) as ClarityRequestDTO;
              this.updateTaskStatus(taskId, 'waiting_clarification', `等待业务方确认：${clarity?.title || '澄清问题'}`, {
                pending_clarification_json: JSON.stringify(clarity)
              });
              this.appendLog(taskId, 'clarity_required', `等待人工确认：${clarity?.title || '澄清问题'}`, clarity);
              if (opts.callbackUrl) {
                const pausedTask = this.getTask(taskId);
                if (pausedTask) {
                  void this.sendCallback(opts.callbackUrl, pausedTask, 'campus.task.waiting_clarification', user);
                }
              }
            } else if (evName === 'clarity_resolved') {
              this.updateTaskStatus(taskId, 'thinking', '已收到人工确认，继续执行…', {
                pending_clarification_json: null
              });
              this.appendLog(taskId, 'clarity_resolved', '已收到人工确认，继续推进任务');
            } else if (evName === 'approval_required') {
              const approval = (payload.approval || payload) as ToolApprovalDTO;
              this.updateTaskStatus(taskId, 'waiting_approval', `等待审批工具操作：${approval?.summary || ''}`, {
                pending_approval_json: JSON.stringify(approval)
              });
              this.appendLog(taskId, 'approval_required', `等待审批：${approval?.summary || ''}`, approval);
              if (opts.callbackUrl) {
                const pausedTask = this.getTask(taskId);
                if (pausedTask) {
                  void this.sendCallback(opts.callbackUrl, pausedTask, 'campus.task.waiting_approval', user);
                }
              }
            } else if (evName === 'approval_resolved') {
              this.updateTaskStatus(taskId, 'thinking', '已收到工具审批结果，继续执行…', {
                pending_approval_json: null
              });
              this.appendLog(taskId, 'approval_resolved', '已收到工具审批结果');
            }
          }
        });

        const currentRow = this.appDb.db
          .prepare('SELECT status, dept_id, major_id FROM campus_tasks WHERE id = ?')
          .get(taskId) as { status: string; dept_id: string | null; major_id: string | null } | undefined;
        if (currentRow?.status === 'cancelled') {
          return;
        }
        if (timedOut) {
          throw new Error(`任务执行超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`);
        }
        if (outcome.errorCode || outcome.errorMessage) {
          throw new Error(outcome.errorMessage || `智能体执行异常（${outcome.errorCode}）`);
        }

        const elapsedMs = Date.now() - startedAt;
        const promptTokens = Number(outcome.tokenStats?.promptTokens ?? 0);
        const completionTokens = Number(outcome.tokenStats?.completionTokens ?? 0);
        const artifacts: CampusTaskArtifactDTO[] = (outcome.attachments || []).map((a) => ({
          fileId: a.fileId,
          projectId: a.projectId,
          name: a.name,
          ext: a.ext,
          sizeBytes: Number(a.sizeBytes ?? 0),
          downloadUrl:
            a.projectId && a.fileId
              ? `/api/projects/${encodeURIComponent(a.projectId)}/files/${encodeURIComponent(a.fileId)}/raw?download=1`
              : undefined
        }));
        const summary = outcome.content.replace(/\s+/g, ' ').trim().slice(0, 260);
        const now = new Date().toISOString();

        this.appDb.db
          .prepare(
            `UPDATE campus_tasks
             SET status = 'completed', current_phase = '执行完成', model_used = ?,
                 step_count = ?, elapsed_ms = ?, prompt_tokens = prompt_tokens + ?,
                 completion_tokens = completion_tokens + ?, artifacts_json = ?,
                 pending_clarification_json = NULL, pending_approval_json = NULL,
                 result_summary = ?, result_content = ?, run_id = ?,
                 updated_at = ?, finished_at = ?
             WHERE id = ?`
          )
          .run(
            outcome.model || resolvedModel,
            Math.max(stepCount, outcome.toolEvents.length),
            elapsedMs,
            promptTokens,
            completionTokens,
            JSON.stringify(artifacts),
            summary,
            outcome.content || '',
            outcome.runId || null,
            now,
            now,
            taskId
          );
        this.mirrorTaskRow(taskId);

        settleTokenQuotaReservation(this.appDb, pendingReservationId, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: currentRow?.dept_id ?? null,
          majorId: currentRow?.major_id ?? null,
          taskId,
          runId: outcome.runId || null,
          source: 'api_task',
          model: outcome.model || resolvedModel,
          promptTokens,
          completionTokens
        });
        pendingReservationId = undefined;

        recordAiAuditLog(this.appDb, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: currentRow?.dept_id ?? null,
          majorId: currentRow?.major_id ?? null,
          actorName: user.displayName,
          action: 'task_completed',
          targetType: 'campus_task',
          targetId: taskId,
          summary: `开放任务执行完成（耗时 ${Math.round(elapsedMs / 1000)}s，Tokens ${promptTokens + completionTokens}，产出 ${artifacts.length} 份文件）`
        });

        const completedTask = this.getTask(taskId);
        this.appendLog(taskId, 'completed', `任务执行完成，共产出 ${artifacts.length} 份文件`, {
          artifacts,
          tokenStats: completedTask?.tokenStats
        });

        if (opts.callbackUrl && completedTask) {
          void this.sendCallback(opts.callbackUrl, completedTask, 'campus.task.finished', user);
        }
      } catch (err) {
        if (this.closed) return;
        const elapsedMs = Date.now() - startedAt;
        const current = this.appDb.db
          .prepare('SELECT status, dept_id, major_id, model_used FROM campus_tasks WHERE id = ?')
          .get(taskId) as
          | { status: string; dept_id: string | null; major_id: string | null; model_used?: string | null }
          | undefined;
        const partial = getPartialTokenStatsFromError(err);
        if (partial && partial.promptTokens + partial.completionTokens > 0) {
          settleTokenQuotaReservation(this.appDb, pendingReservationId, {
            tenantId: user.tenantId,
            userId: user.id,
            deptId: current?.dept_id ?? user.deptId ?? null,
            majorId: current?.major_id ?? user.majorId ?? null,
            taskId,
            runId: partial.runId || null,
            source: 'api_task',
            model: partial.model || current?.model_used || opts.explicitModel || 'deepseek-flash',
            promptTokens: partial.promptTokens,
            completionTokens: partial.completionTokens
          });
          pendingReservationId = undefined;
        }
        if (current?.status === 'cancelled') {
          return;
        }
        const errMsg = sanitizeErrorMessage(err, 600);
        const nextStatus: CampusTaskStatus = timedOut ? 'timed_out' : 'failed';
        const phase = timedOut ? `任务执行超时（>${Math.max(1, Math.round(timeoutMs / 1000))}s）` : '执行异常失败';
        const now = new Date().toISOString();
        this.appDb.db
          .prepare(
            `UPDATE campus_tasks
             SET status = ?, current_phase = ?, elapsed_ms = ?, error_message = ?,
                 pending_clarification_json = NULL, pending_approval_json = NULL,
                 updated_at = ?, finished_at = ?
             WHERE id = ?`
          )
          .run(nextStatus, phase, elapsedMs, errMsg.slice(0, 600), now, now, taskId);
        this.mirrorTaskRow(taskId);
        this.appendLog(taskId, nextStatus, errMsg.slice(0, 300));
        recordAiAuditLog(this.appDb, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: current?.dept_id ?? null,
          majorId: current?.major_id ?? null,
          actorName: user.displayName,
          action: 'task_failed',
          targetType: 'campus_task',
          targetId: taskId,
          status: nextStatus,
          summary: `${phase}：${errMsg.slice(0, 200)}`
        });
        const terminalEvent = resolveWebhookEventForStatus(nextStatus);
        if (opts.callbackUrl && terminalEvent) {
          const failedTask = this.getTask(taskId);
          if (failedTask) {
            void this.sendCallback(opts.callbackUrl, failedTask, terminalEvent, user);
          }
        }
      } finally {
        clearTimeout(timer);
        if (pendingReservationId) {
          releaseTokenQuotaReservation(this.appDb, pendingReservationId);
          pendingReservationId = undefined;
        }
        this.activeControllers.delete(taskId);
        this.closeSubscribers(taskId);
      }
    })();
  }

  private updateTaskStatus(
    taskId: string,
    status: CampusTaskStatus,
    currentPhase: string,
    extra?: Record<string, string | number | null>
  ): void {
    const now = new Date().toISOString();
    const sets = ['status = ?', 'current_phase = ?', 'updated_at = ?'];
    const vals: Array<string | number | null> = [status, currentPhase.slice(0, 250), now];
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        sets.push(`${k} = ?`);
        vals.push(v);
      }
    }
    vals.push(taskId);
    this.appDb.db.prepare(`UPDATE campus_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    this.mirrorTaskRow(taskId);
  }

  private getTaskTenantId(taskId: string): string | null {
    const row = this.appDb.db
      .prepare('SELECT tenant_id FROM campus_tasks WHERE id = ?')
      .get(taskId) as { tenant_id?: string } | undefined;
    return row?.tenant_id || null;
  }

  private async sendCallback(
    callbackUrl: string,
    task: CampusTaskDTO,
    event: CampusTaskWebhookEvent,
    actor?: Pick<UserDTO, 'tenantId' | 'id' | 'displayName'>
  ): Promise<void> {
    if (this.closed) return;
    const deliveryId = newId('whd');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({ event, deliveryId, timestamp: Number(timestamp), task });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Telo-Event': event,
      'X-Telo-Delivery-Id': deliveryId,
      'X-Telo-Timestamp': timestamp
    };
    const webhookSecret = getConfiguredWebhookSecret();
    if (webhookSecret) {
      headers['X-Telo-Signature'] = computeWebhookSignature(webhookSecret, timestamp, rawBody);
    }

    const ssrfOpts = this.getCallbackSsrfOptions();
    const retryDelayMs = Math.max(0, Math.min(5_000, this.options?.webhookRetryDelayMs ?? 350));
    const maxAttempts = 2;
    let attempts = 0;
    let lastStatusCode: number | null = null;
    let lastReason = '回调目标无响应';

    const webhookController = new AbortController();
    this.activeWebhookControllers.add(webhookController);
    try {
      let hostBlockedReason = '';
      try {
        const parsedCb = new URL(callbackUrl);
        const hostAllowed = checkAllowedCallbackHost(parsedCb);
        if (!hostAllowed.ok) {
          hostBlockedReason = hostAllowed.error;
        }
      } catch {
        hostBlockedReason = 'URL 格式无效';
      }

      if (hostBlockedReason) {
        attempts = 1;
        lastReason = hostBlockedReason;
      } else {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (this.closed) return;
          attempts = attempt;
          let shouldRetry = false;
          try {
            const resp = await fetchWithSsrfGuard(
              callbackUrl,
              {
                method: 'POST',
                headers,
                body: rawBody,
                signal: webhookController.signal
              },
              ssrfOpts
            );
            lastStatusCode = resp.status;
            void resp.body?.cancel?.();
            if (resp.ok) {
              return;
            }
            lastReason = `目标接口返回 HTTP ${resp.status}`;
            shouldRetry = resp.status >= 500 && resp.status < 600;
          } catch (err) {
            if (this.closed) return;
            lastStatusCode = null;
            lastReason = sanitizeErrorMessage(err, 240);
            shouldRetry = !isSecurityRejectionError(err);
          }

          if (attempt < maxAttempts && shouldRetry && !this.closed) {
            await this.sleepInterruptible(retryDelayMs, webhookController.signal);
            continue;
          }
          break;
        }
      }

      if (this.closed) return;
      const safeTarget = sanitizeCallbackUrlForLog(callbackUrl);
      const summary = `Webhook 回调投递失败（${event} → ${safeTarget}，共尝试 ${attempts} 次）：${lastReason}`;
      try {
        this.appendLog(task.taskId, 'callback_failed', summary, {
          event,
          deliveryId,
          target: safeTarget,
          attempts,
          statusCode: lastStatusCode,
          reason: lastReason
        });
      } catch {
        // Ignore if DB closed during shutdown
      }
      try {
        const tenantId = actor?.tenantId || this.getTaskTenantId(task.taskId);
        if (tenantId) {
          recordAiAuditLog(this.appDb, {
            tenantId,
            userId: actor?.id || task.userId,
            deptId: task.deptId,
            majorId: task.majorId,
            actorName: actor?.displayName || 'campus-webhook',
            action: 'task_callback_failed',
            targetType: 'campus_task',
            targetId: task.taskId,
            status: 'failed',
            summary: summary.slice(0, 300)
          });
        }
      } catch {
        // Ignore if DB closed during shutdown
      }
    } finally {
      this.activeWebhookControllers.delete(webhookController);
    }
  }

  public confirmTask(
    user: UserDTO,
    taskId: string,
    body: CampusTaskConfirmRequest
  ): { task?: CampusTaskDTO; error?: string; statusCode?: number } {
    const row = this.appDb.db
      .prepare('SELECT * FROM campus_tasks WHERE id = ?')
      .get(taskId) as CampusTaskRow | undefined;
    if (!row || !this.canAccessTask(user, row)) {
      return { error: '未找到该任务或无权操作', statusCode: 404 };
    }
    if (row.status === 'cancelled') {
      return { error: '该任务已取消，无法继续确认或续跑', statusCode: 409 };
    }
    if (row.status === 'failed' || row.status === 'timed_out') {
      return { error: '该任务已失败或超时，如需重新执行请调用 /retry', statusCode: 409 };
    }

    const pendingApproval = safeParseJson<ToolApprovalDTO | null>(row.pending_approval_json, null);
    if (pendingApproval && (body.action === 'approve' || body.action === 'reject' || body.approvalId)) {
      const approvalId = body.approvalId || pendingApproval.id;
      const decision = body.action === 'reject' ? 'rejected' : 'approved';
      this.runtime.resolveApproval(row.tenant_id, row.user_id, approvalId, decision);
      this.updateTaskStatus(taskId, 'thinking', decision === 'approved' ? '已批准操作，继续执行' : '已拒绝操作，继续处理', {
        pending_approval_json: null
      });
      this.appendLog(taskId, 'approval_confirmed', `业务方${decision === 'approved' ? '批准' : '拒绝'}了工具审批`);
      return { task: this.getTask(taskId, true, user)! };
    }

    const pendingClarity = safeParseJson<ClarityRequestDTO | null>(row.pending_clarification_json, null);
    if (pendingClarity && (body.action === 'resolve_clarity' || body.clarityId || body.answers)) {
      const clarityId = body.clarityId || pendingClarity.id;
      const normalizedAnswers: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(body.answers || {})) {
        normalizedAnswers[k] = Array.isArray(v) ? v.map(String) : [String(v)];
      }
      this.runtime.resolveClarity(row.tenant_id, row.user_id, clarityId, {
        answers: normalizedAnswers,
        customNotes: body.customNotes || {},
        skipped: Boolean(body.skip)
      });
      this.updateTaskStatus(taskId, 'thinking', '已提交确认口径，继续执行', {
        pending_clarification_json: null
      });
      this.appendLog(taskId, 'clarity_confirmed', '业务方已提交澄清确认，恢复执行');
      return { task: this.getTask(taskId, true, user)! };
    }

    // Staged human-in-the-loop continuation (e.g. batch attachments reviewed -> proceed to next stage)
    const followUp = String(body.message || '').trim().slice(0, MAX_PROMPT_CHARS) || '上一批内容已人工审阅确认无误，请继续推进下一阶段。';
    if (
      this.activeControllers.has(taskId) ||
      row.status === 'queued' ||
      row.status === 'thinking' ||
      row.status === 'running' ||
      row.status === 'tool_running'
    ) {
      return { error: '该任务仍在执行中，无需重复触发续跑', statusCode: 409 };
    }
    if (row.status !== 'completed' && row.status !== 'waiting_clarification' && row.status !== 'waiting_approval') {
      return { error: `当前任务状态（${row.status}）不支持阶段续跑`, statusCode: 409 };
    }
    const concErr = this.checkConcurrencyLimit(user.id);
    if (concErr) {
      return { error: concErr, statusCode: 429 };
    }
    ensureTenantDefaultBots(this.appDb, user.tenantId);
    const accessibleBot = getRunnableBotForUser(this.appDb, user, row.bot_slug || 'telo-bot');
    if (!accessibleBot) {
      return { error: '指定的数字助手不存在、已被停用或未向您所在组织分发授权', statusCode: 403 };
    }
    if (row.skill_slug && !isCampusResourceAuthorizedForUser(this.appDb, user, 'skill', row.skill_slug)) {
      return { error: '指定的专业技能未向您所在院系/专业授权分发', statusCode: 403 };
    }
    const quota = reserveTokenQuotaForUser(this.appDb, user, {
      deptId: row.dept_id,
      majorId: row.major_id,
      taskId,
      source: 'api_task'
    });
    if (!quota.allowed) {
      recordAiAuditLog(this.appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId: row.dept_id,
        majorId: row.major_id,
        actorName: user.displayName,
        action: 'quota_blocked',
        targetType: 'campus_task',
        targetId: taskId,
        status: 'blocked',
        summary: quota.reason || 'Token 配额超限拦截（阶段续跑）'
      });
      return { error: quota.reason || 'Token 配额已达上限', statusCode: 429 };
    }
    const { userInputContext, selectedKbIds: persistedKbIds } = parseTaskInputContext(row.input_context_json);
    const hasKbOverride = Array.isArray(body.selectedKbIds);
    const effectiveSelectedKbIds = this.sanitizeSelectedKbIds(
      user,
      hasKbOverride ? body.selectedKbIds : persistedKbIds
    );
    const extraUpdateFields: Record<string, string | number | null> = {
      finished_at: null,
      error_message: ''
    };
    if (hasKbOverride) {
      extraUpdateFields.input_context_json = serializeTaskInputContext(userInputContext, effectiveSelectedKbIds);
    }
    this.updateTaskStatus(taskId, 'queued', '已收到人工审定意见，启动下一阶段执行', extraUpdateFields);
    this.appendLog(taskId, 'stage_confirmed', `人工审定继续：${followUp.slice(0, 120)}`, {
      ...(effectiveSelectedKbIds.length > 0 ? { selectedKbCount: effectiveSelectedKbIds.length } : {})
    });
    recordAiAuditLog(this.appDb, {
      tenantId: user.tenantId,
      userId: user.id,
      deptId: row.dept_id,
      majorId: row.major_id,
      actorName: user.displayName,
      action: 'task_confirm',
      targetType: 'campus_task',
      targetId: taskId,
      summary: `确认阶段成果并续跑：${followUp.slice(0, 120)}`
    });

    this.dispatchExecution(taskId, user, followUp, {
      sessionId: row.session_id || newId('csess'),
      projectId: row.project_id,
      botSlug: row.bot_slug,
      skillSlug: row.skill_slug,
      modelTier: (row.model_tier === 'fast' || row.model_tier === 'strong' ? row.model_tier : 'default') as DelegationModelTier,
      selectedKbIds: effectiveSelectedKbIds,
      inputContext: userInputContext,
      callbackUrl: row.callback_url,
      quotaReservationId: quota.reservationId
    });

    return { task: this.getTask(taskId, true, user)! };
  }

  public cancelTask(user: UserDTO, taskId: string): { task?: CampusTaskDTO; error?: string; statusCode?: number } {
    const row = this.appDb.db
      .prepare('SELECT * FROM campus_tasks WHERE id = ?')
      .get(taskId) as CampusTaskRow | undefined;
    if (!row || !this.canAccessTask(user, row)) {
      return { error: '未找到该任务或无权取消', statusCode: 404 };
    }
    const wasAlreadyCancelled = row.status === 'cancelled';
    const active = this.activeControllers.get(taskId);
    if (active) {
      if (active.timer) clearTimeout(active.timer);
      active.controller.abort();
      this.runtime.abortSession(active.sessionId);
      if (active.quotaReservationId) {
        releaseTokenQuotaReservation(this.appDb, active.quotaReservationId);
      }
      this.activeControllers.delete(taskId);
    }
    const now = new Date().toISOString();
    this.appDb.db
      .prepare(
        `UPDATE campus_tasks
         SET status = 'cancelled', current_phase = '已人工取消',
             pending_clarification_json = NULL, pending_approval_json = NULL,
             updated_at = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(now, now, taskId);
    this.mirrorTaskRow(taskId);
    this.appendLog(taskId, 'cancelled', `任务已被 ${user.displayName} 取消`);
    this.closeSubscribers(taskId);
    recordAiAuditLog(this.appDb, {
      tenantId: user.tenantId,
      userId: user.id,
      deptId: row.dept_id,
      majorId: row.major_id,
      actorName: user.displayName,
      action: 'task_cancel',
      targetType: 'campus_task',
      targetId: taskId,
      summary: `手动取消开放任务「${row.title}」`
    });
    const cancelledTask = this.getTask(taskId);
    if (row.callback_url && cancelledTask && !wasAlreadyCancelled) {
      void this.sendCallback(row.callback_url, cancelledTask, 'campus.task.cancelled', user);
    }
    return { task: this.getTask(taskId, true, user)! };
  }

  public retryTask(user: UserDTO, taskId: string): { task?: CampusTaskDTO; error?: string; statusCode?: number } {
    const row = this.appDb.db
      .prepare('SELECT * FROM campus_tasks WHERE id = ?')
      .get(taskId) as CampusTaskRow | undefined;
    if (!row || !this.canAccessTask(user, row)) {
      return { error: '未找到该任务或无权重试', statusCode: 404 };
    }
    const { userInputContext, selectedKbIds } = parseTaskInputContext(row.input_context_json);
    return this.submitTask(user, {
      title: `${row.title}（重试）`,
      prompt: row.prompt,
      projectId: row.project_id,
      deptId: row.dept_id,
      majorId: row.major_id,
      targetBot: row.bot_slug,
      skillSlug: row.skill_slug,
      modelTier: (row.model_tier === 'fast' || row.model_tier === 'strong' ? row.model_tier : 'default') as DelegationModelTier,
      selectedKbIds,
      inputContext: userInputContext,
      callbackUrl: row.callback_url || undefined
    });
  }

  public listTasks(
    user: UserDTO,
    opts?: { status?: string; deptId?: string; deptIds?: string[]; majorId?: string; limit?: number; allTenant?: boolean }
  ): CampusTaskDTO[] {
    const rawLimit = Number(opts?.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    const clauses = ['tenant_id = ?'];
    const params: Array<string | number> = [user.tenantId];
    if (opts?.deptIds && opts.deptIds.length > 0) {
      const placeholders = opts.deptIds.map(() => '?').join(', ');
      clauses.push(`dept_id IN (${placeholders})`);
      params.push(...opts.deptIds);
    } else if (!(opts?.allTenant && user.role === 'admin')) {
      clauses.push('user_id = ?');
      params.push(user.id);
    }
    if (opts?.status) {
      clauses.push('status = ?');
      params.push(opts.status);
    }
    if (opts?.deptId && !(opts?.deptIds && opts.deptIds.length > 0)) {
      clauses.push('dept_id = ?');
      params.push(opts.deptId);
    }
    if (opts?.majorId) {
      clauses.push('major_id = ?');
      params.push(opts.majorId);
    }
    params.push(limit);

    const rows = this.appDb.db
      .prepare(`SELECT * FROM campus_tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as CampusTaskRow[];
    return rows.map((r) => mapTaskRow(r));
  }

  public listTasksForScope(
    user: UserDTO,
    opts?: { scope?: string; status?: string; deptId?: string; majorId?: string; limit?: number }
  ): { tasks?: CampusTaskDTO[]; error?: string; statusCode?: number } {
    const scope = String(opts?.scope || '').trim().toLowerCase();
    if (scope === 'dept') {
      if (user.role === 'admin') {
        return {
          tasks: this.listTasks(user, {
            status: opts?.status,
            deptId: opts?.deptId,
            majorId: opts?.majorId,
            limit: opts?.limit,
            allTenant: true
          })
        };
      }
      const org = getUserOrgContext(this.appDb, user.tenantId, user.id, user.role);
      if (org.adminDeptIds.size === 0) {
        return { error: '仅校级管理员或院系管理员可查询院系范围任务（scope=dept）', statusCode: 403 };
      }
      if (opts?.deptId && !org.adminDeptIds.has(opts.deptId)) {
        return { error: '无权查询非所辖院系的开放任务', statusCode: 403 };
      }
      const allowedDeptIds = opts?.deptId ? [opts.deptId] : Array.from(org.adminDeptIds);
      return {
        tasks: this.listTasks(user, {
          status: opts?.status,
          deptIds: allowedDeptIds,
          majorId: opts?.majorId,
          limit: opts?.limit
        })
      };
    }

    if (scope === 'campus') {
      if (user.role !== 'admin') {
        return { error: '仅校级管理员可查询全校范围任务（scope=campus）', statusCode: 403 };
      }
      return {
        tasks: this.listTasks(user, {
          status: opts?.status,
          deptId: opts?.deptId,
          majorId: opts?.majorId,
          limit: opts?.limit,
          allTenant: true
        })
      };
    }

    return {
      tasks: this.listTasks(user, {
        status: opts?.status,
        deptId: opts?.deptId,
        majorId: opts?.majorId,
        limit: opts?.limit,
        allTenant: false
      })
    };
  }
}

export function createCampusTasksRouter(
  appDb: AppDatabase,
  runtime: PiRuntimeManager,
  options?: CampusTaskServiceOptions
): {
  router: Router;
  taskService: CampusTaskService;
} {
  const router = Router();
  const taskService = new CampusTaskService(appDb, runtime, options);

  router.post('/v1/tasks', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const result = taskService.submitTask(user, (req.body || {}) as CampusTaskSubmitRequest);
    if (result.error) {
      res.status(result.statusCode || 400).json({ error: result.error });
      return;
    }
    res.status(202).json({ task: result.task });
  });

  router.get('/v1/tasks', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const result = taskService.listTasksForScope(user, {
      scope: typeof req.query.scope === 'string' ? req.query.scope : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      deptId: typeof req.query.deptId === 'string' ? req.query.deptId : undefined,
      majorId: typeof req.query.majorId === 'string' ? req.query.majorId : undefined,
      limit: Number(req.query.limit || 50)
    });
    if (result.error) {
      res.status(result.statusCode || 403).json({ error: result.error });
      return;
    }
    res.json({ tasks: result.tasks || [] });
  });

  router.get('/v1/tasks/:taskId', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = appDb.db
      .prepare('SELECT * FROM campus_tasks WHERE id = ?')
      .get(req.params.taskId) as CampusTaskRow | undefined;
    if (!row || !taskService.canAccessTask(user, row)) {
      res.status(404).json({ error: '未找到该任务或无权查看' });
      return;
    }
    res.json({ task: taskService.getTask(row.id, true, user) });
  });

  router.get('/v1/tasks/:taskId/stream', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const row = appDb.db
      .prepare('SELECT * FROM campus_tasks WHERE id = ?')
      .get(req.params.taskId) as CampusTaskRow | undefined;
    if (!row || !taskService.canAccessTask(user, row)) {
      res.status(404).json({ error: '未找到该任务或无权订阅' });
      return;
    }
    const afterSeq = Math.max(0, Number(req.query.afterSeq || req.headers['last-event-id'] || 0) || 0);
    taskService.attachSseStream(row.id, res, afterSeq, user);
  });

  router.post('/v1/tasks/:taskId/confirm', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const result = taskService.confirmTask(user, req.params.taskId, (req.body || {}) as CampusTaskConfirmRequest);
    if (result.error) {
      res.status(result.statusCode || 400).json({ error: result.error });
      return;
    }
    res.json({ task: result.task });
  });

  router.post('/v1/tasks/:taskId/cancel', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const result = taskService.cancelTask(user, req.params.taskId);
    if (result.error) {
      res.status(result.statusCode || 400).json({ error: result.error });
      return;
    }
    res.json({ task: result.task });
  });

  router.post('/v1/tasks/:taskId/retry', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const result = taskService.retryTask(user, req.params.taskId);
    if (result.error) {
      res.status(result.statusCode || 400).json({ error: result.error });
      return;
    }
    res.status(202).json({ task: result.task });
  });

  return { router, taskService };
}
