import type {
  AdminSkillHealthResponse,
  AgentRunDTO,
  BotAvatarStyle,
  HarnessModelObservabilityItemDTO,
  HarnessObservabilityResponse,
  SkillHealthItemDTO,
  SkillTelemetryTriggerMode
} from '@teachcub/shared';
import { newId } from '../crypto.js';
import type { AppDatabase } from '../db.js';
import { getTenantHarnessPolicy } from './policy.js';

// ============================================================================
// Agent Run Ledger, Skill Health Telemetry & Harness Observability Rollups
// ============================================================================

interface RunRow {
  id: string;
  tenant_id: string;
  user_id: string;
  bot_id: string | null;
  bot_name: string;
  avatar_style: string;
  source_type: string;
  source_id: string;
  source_title: string;
  task_preview: string;
  status: string;
  model: string;
  steps_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  duration_ms: number;
  validator_report: string;
  harness_events_json: string;
  error_message: string;
  started_at: string;
  finished_at: string | null;
}

function mapRunRow(r: RunRow): AgentRunDTO {
  let events: string[] = [];
  try {
    events = JSON.parse(r.harness_events_json || '[]');
  } catch {
    events = [];
  }
  return {
    id: r.id,
    botId: r.bot_id,
    botName: r.bot_name,
    avatarStyle: (r.avatar_style as BotAvatarStyle) || 'bot-blue',
    sourceType: (r.source_type as AgentRunDTO['sourceType']) || 'session',
    sourceId: r.source_id,
    sourceTitle: r.source_title,
    taskPreview: r.task_preview,
    status: (r.status as AgentRunDTO['status']) || 'done',
    model: r.model,
    stepsCount: r.steps_count,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    durationMs: r.duration_ms,
    validatorReport: r.validator_report,
    harnessEvents: events,
    errorMessage: r.error_message,
    startedAt: r.started_at,
    finishedAt: r.finished_at
  };
}

export function createAgentRun(
  appDb: AppDatabase,
  opts: {
    tenantId: string;
    userId: string;
    botId?: string | null;
    botName: string;
    avatarStyle?: BotAvatarStyle;
    sourceType: AgentRunDTO['sourceType'];
    sourceId: string;
    sourceTitle: string;
    taskPreview: string;
    model: string;
    channelId?: string | null;
    taskSessionId?: string | null;
  }
): string {
  const id = newId('run');
  const now = new Date().toISOString();
  const derivedChannelId =
    opts.channelId !== undefined
      ? opts.channelId
      : opts.sourceId.startsWith('chn:')
        ? opts.sourceId.slice(4)
        : null;
  const derivedSessionId =
    opts.taskSessionId !== undefined
      ? opts.taskSessionId
      : opts.sourceType === 'session'
        ? opts.sourceId
        : null;
  appDb.db
    .prepare(
      `INSERT INTO agent_runs (
        id, tenant_id, user_id, bot_id, bot_name, avatar_style,
        source_type, source_id, source_title, task_preview, result_summary,
        channel_id, task_session_id, hidden_in_notes,
        status, model, steps_count, prompt_tokens, completion_tokens,
        duration_ms, validator_report, harness_events_json, error_message, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 0, 'running', ?, 0, 0, 0, 0, '', '[]', '', ?)`
    )
    .run(
      id,
      opts.tenantId,
      opts.userId,
      opts.botId ?? null,
      opts.botName,
      opts.avatarStyle || 'bot-blue',
      opts.sourceType,
      opts.sourceId,
      opts.sourceTitle.slice(0, 120),
      opts.taskPreview.replace(/\s+/g, ' ').trim().slice(0, 180),
      derivedChannelId,
      derivedSessionId,
      opts.model,
      now
    );
  return id;
}

export function finishAgentRun(
  appDb: AppDatabase,
  runId: string,
  update: {
    status: 'done' | 'error' | 'aborted';
    stepsCount: number;
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    durationMs: number;
    validatorReport?: string;
    harnessEvents?: string[];
    errorMessage?: string;
    resultSummary?: string;
  }
): void {
  const now = new Date().toISOString();
  const cacheRead = Math.max(0, Math.floor(Number(update.cacheReadTokens || 0)));
  const cacheWrite = Math.max(0, Math.floor(Number(update.cacheWriteTokens || 0)));
  try {
    appDb.db
      .prepare(
        `UPDATE agent_runs
         SET status = ?, steps_count = ?, prompt_tokens = ?, completion_tokens = ?,
             cache_read_tokens = ?, cache_write_tokens = ?,
             duration_ms = ?, validator_report = ?, harness_events_json = ?,
             error_message = ?, result_summary = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(
        update.status,
        update.stepsCount,
        update.promptTokens,
        update.completionTokens,
        cacheRead,
        cacheWrite,
        update.durationMs,
        (update.validatorReport || '').slice(0, 600),
        JSON.stringify(update.harnessEvents || []),
        (update.errorMessage || '').slice(0, 400),
        (update.resultSummary || '').slice(0, 200),
        now,
        runId
      );
  } catch {
    appDb.db
      .prepare(
        `UPDATE agent_runs
         SET status = ?, steps_count = ?, prompt_tokens = ?, completion_tokens = ?,
             duration_ms = ?, validator_report = ?, harness_events_json = ?,
             error_message = ?, result_summary = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(
        update.status,
        update.stepsCount,
        update.promptTokens,
        update.completionTokens,
        update.durationMs,
        (update.validatorReport || '').slice(0, 600),
        JSON.stringify(update.harnessEvents || []),
        (update.errorMessage || '').slice(0, 400),
        (update.resultSummary || '').slice(0, 200),
        now,
        runId
      );
  }
}

export function cleanupInterruptedRuns(
  appDb: AppDatabase
): { abortedRuns: number; skippedClarities: number; rejectedApprovals: number } {
  const now = new Date().toISOString();
  const r1 = appDb.db
    .prepare(
      `UPDATE agent_runs
       SET status = 'aborted',
           error_message = CASE WHEN COALESCE(error_message, '') = '' THEN '服务重启中断' ELSE error_message END,
           finished_at = ?
       WHERE status = 'running'`
    )
    .run(now);
  const r2 = appDb.db
    .prepare(
      `UPDATE clarity_requests
       SET status = 'skipped', resolved_at = ?
       WHERE status = 'pending'`
    )
    .run(now);
  const r3 = appDb.db
    .prepare(
      `UPDATE tool_approvals
       SET status = 'rejected', resolved_at = ?
       WHERE status = 'pending'`
    )
    .run(now);
  return {
    abortedRuns: Number(r1.changes || 0),
    skippedClarities: Number(r2.changes || 0),
    rejectedApprovals: Number(r3.changes || 0)
  };
}

export function listRecentAgentRuns(
  appDb: AppDatabase,
  tenantId: string,
  userId: string,
  limit = 30
): AgentRunDTO[] {
  const rows = appDb.db
    .prepare(
      `SELECT * FROM agent_runs
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY started_at DESC
       LIMIT ?`
    )
    .all(tenantId, userId, limit) as unknown as RunRow[];
  return rows.map(mapRunRow);
}

/**
 * Aggregated Harness Observability for Campus Admin Console & DeepSeek-flash Benchmarking:
 * Tracks success rate, avg steps, latency, KV prefix-cache hit %, tool-pruning & compaction counts per model.
 */
export function getHarnessObservabilitySummary(
  appDb: AppDatabase,
  tenantId: string,
  windowDays = 30
): HarnessObservabilityResponse {
  const safeDays = Math.max(1, Math.min(365, Math.round(windowDays || 30)));
  const cutoffIso = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString();
  const rows = appDb.db
    .prepare(
      `SELECT status, model, steps_count, prompt_tokens, completion_tokens,
              COALESCE(cache_read_tokens, 0) AS cache_read_tokens,
              COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
              duration_ms, harness_events_json
       FROM agent_runs
       WHERE tenant_id = ? AND started_at >= ?
       ORDER BY started_at DESC`
    )
    .all(tenantId, cutoffIso) as Array<{
    status: string;
    model: string;
    steps_count: number;
    prompt_tokens: number;
    completion_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    duration_ms: number;
    harness_events_json: string;
  }>;

  let totalRuns = 0;
  let successRuns = 0;
  let totalSteps = 0;
  let totalDurationMs = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let toolPruningEvents = 0;
  let compactionEvents = 0;
  let loopBreakerEvents = 0;

  const modelMap = new Map<
    string,
    {
      runs: number;
      ok: number;
      steps: number;
      durationMs: number;
      promptTokens: number;
      completionTokens: number;
      cacheReadTokens: number;
    }
  >();

  for (const r of rows) {
    totalRuns += 1;
    const isOk = r.status === 'done';
    if (isOk) successRuns += 1;
    const steps = Math.max(0, Number(r.steps_count) || 0);
    const dur = Math.max(0, Number(r.duration_ms) || 0);
    const pTok = Math.max(0, Number(r.prompt_tokens) || 0);
    const cTok = Math.max(0, Number(r.completion_tokens) || 0);
    const crTok = Math.max(0, Number(r.cache_read_tokens) || 0);
    const cwTok = Math.max(0, Number(r.cache_write_tokens) || 0);

    totalSteps += steps;
    totalDurationMs += dur;
    promptTokens += pTok;
    completionTokens += cTok;
    cacheReadTokens += crTok;
    cacheWriteTokens += cwTok;

    let events: string[] = [];
    try {
      events = JSON.parse(r.harness_events_json || '[]');
    } catch {
      events = [];
    }
    for (const ev of events) {
      if (ev === 'tool_results_pruned') toolPruningEvents += 1;
      else if (ev === 'context_auto_compacted' || ev === 'context_phase_compacted') compactionEvents += 1;
      else if (ev.startsWith('loop_breaker:')) loopBreakerEvents += 1;
    }

    const mKey = (r.model || 'default').trim() || 'default';
    let acc = modelMap.get(mKey);
    if (!acc) {
      acc = { runs: 0, ok: 0, steps: 0, durationMs: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0 };
      modelMap.set(mKey, acc);
    }
    acc.runs += 1;
    if (isOk) acc.ok += 1;
    acc.steps += steps;
    acc.durationMs += dur;
    acc.promptTokens += pTok;
    acc.completionTokens += cTok;
    acc.cacheReadTokens += crTok;
  }

  const cacheDenom = promptTokens + cacheReadTokens;
  const prefixCacheHitPct = cacheDenom > 0 ? Math.round((cacheReadTokens / cacheDenom) * 1000) / 10 : 0;

  const byModel: HarnessModelObservabilityItemDTO[] = Array.from(modelMap.entries())
    .map(([model, a]) => {
      const mDenom = a.promptTokens + a.cacheReadTokens;
      return {
        model,
        runs: a.runs,
        successRatePct: a.runs > 0 ? Math.round((a.ok / a.runs) * 1000) / 10 : 100,
        avgSteps: a.runs > 0 ? Math.round((a.steps / a.runs) * 10) / 10 : 0,
        avgDurationMs: a.runs > 0 ? Math.round(a.durationMs / a.runs) : 0,
        promptTokens: a.promptTokens,
        completionTokens: a.completionTokens,
        cacheReadTokens: a.cacheReadTokens,
        prefixCacheHitPct: mDenom > 0 ? Math.round((a.cacheReadTokens / mDenom) * 1000) / 10 : 0
      };
    })
    .sort((a, b) => b.runs - a.runs)
    .slice(0, 12);

  return {
    windowDays: safeDays,
    totalRuns,
    successRatePct: totalRuns > 0 ? Math.round((successRuns / totalRuns) * 1000) / 10 : 100,
    avgStepsPerRun: totalRuns > 0 ? Math.round((totalSteps / totalRuns) * 10) / 10 : 0,
    avgDurationMs: totalRuns > 0 ? Math.round(totalDurationMs / totalRuns) : 0,
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    prefixCacheHitPct,
    toolPruningEvents,
    compactionEvents,
    loopBreakerEvents,
    byModel,
    policy: getTenantHarnessPolicy(appDb, tenantId)
  };
}

// ============================================================================
// Lightweight Privacy-Safe Skill Health Telemetry (No Prompt Text / Zero PII)
// ============================================================================

const SAFE_TELEMETRY_ID_RE = /^[A-Za-z0-9._:@/-]{1,96}$/;
const VALID_TRIGGER_MODES = new Set<SkillTelemetryTriggerMode>([
  'auto',
  'manual_cmd',
  'tool_load',
  'ref_read'
]);

export function sanitizeTelemetryIdentifier(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.length > 96 || !SAFE_TELEMETRY_ID_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export interface SkillRunTelemetryInput {
  tenantId: string;
  runId: string;
  skillSlug: string;
  botSlug?: string;
  triggerMode: SkillTelemetryTriggerMode;
  outcome: 'done' | 'error' | 'aborted';
  reworkTriggered?: boolean;
  durationMs: number;
}

export function recordSkillRunTelemetry(
  appDb: AppDatabase,
  entries: SkillRunTelemetryInput[]
): number {
  if (!entries || entries.length === 0) return 0;
  let inserted = 0;
  const now = new Date().toISOString();
  try {
    const stmt = appDb.db.prepare(
      `INSERT INTO skill_run_telemetry (
        id, tenant_id, run_id, skill_slug, bot_slug, trigger_mode,
        outcome, rework_triggered, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const item of entries) {
      const safeSlug = sanitizeTelemetryIdentifier(item.skillSlug);
      if (!safeSlug) continue;
      const safeBot = item.botSlug ? sanitizeTelemetryIdentifier(item.botSlug) || '' : '';
      const mode: SkillTelemetryTriggerMode = VALID_TRIGGER_MODES.has(item.triggerMode)
        ? item.triggerMode
        : 'auto';
      const outcome =
        item.outcome === 'error' || item.outcome === 'aborted' ? item.outcome : 'done';
      const dur = Math.max(0, Math.round(Number(item.durationMs) || 0));
      stmt.run(
        newId('skt'),
        item.tenantId,
        item.runId,
        safeSlug,
        safeBot,
        mode,
        outcome,
        item.reworkTriggered ? 1 : 0,
        dur,
        now
      );
      inserted += 1;
    }
  } catch {
    // Best-effort telemetry: never block or fail a real agent run
  }
  return inserted;
}

export function getSkillHealthSummary(
  appDb: AppDatabase,
  tenantId: string,
  opts?: {
    days?: number;
    catalogSkills?: Array<{ slug: string; label: string; domainLabel?: string }>;
  }
): AdminSkillHealthResponse {
  const windowDays = Math.max(1, Math.min(365, Math.round(opts?.days ?? 30)));
  const cutoffIso = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();

  interface TelemetryRow {
    skill_slug: string;
    trigger_mode: string;
    outcome: string;
    rework_triggered: number;
    duration_ms: number;
    created_at: string;
  }

  const rows = appDb.db
    .prepare(
      `SELECT skill_slug, trigger_mode, outcome, rework_triggered, duration_ms, created_at
       FROM skill_run_telemetry
       WHERE tenant_id = ? AND created_at >= ?
       ORDER BY created_at DESC`
    )
    .all(tenantId, cutoffIso) as unknown as TelemetryRow[];

  const catalogMap = new Map<string, { label: string; domainLabel: string }>();
  for (const sk of opts?.catalogSkills || []) {
    catalogMap.set(sk.slug, { label: sk.label, domainLabel: sk.domainLabel || '' });
  }

  const aggMap = new Map<
    string,
    {
      totalRuns: number;
      successRuns: number;
      errorRuns: number;
      abortedRuns: number;
      reworkRuns: number;
      totalDurationMs: number;
      triggerBreakdown: Record<SkillTelemetryTriggerMode, number>;
      lastUsedAt: string | null;
    }
  >();

  for (const r of rows) {
    let acc = aggMap.get(r.skill_slug);
    if (!acc) {
      acc = {
        totalRuns: 0,
        successRuns: 0,
        errorRuns: 0,
        abortedRuns: 0,
        reworkRuns: 0,
        totalDurationMs: 0,
        triggerBreakdown: { auto: 0, manual_cmd: 0, tool_load: 0, ref_read: 0 },
        lastUsedAt: null
      };
      aggMap.set(r.skill_slug, acc);
    }
    acc.totalRuns += 1;
    if (r.outcome === 'done') acc.successRuns += 1;
    else if (r.outcome === 'error') acc.errorRuns += 1;
    else acc.abortedRuns += 1;
    if (r.rework_triggered) acc.reworkRuns += 1;
    acc.totalDurationMs += Math.max(0, Number(r.duration_ms) || 0);
    const mode: SkillTelemetryTriggerMode = VALID_TRIGGER_MODES.has(r.trigger_mode as SkillTelemetryTriggerMode)
      ? (r.trigger_mode as SkillTelemetryTriggerMode)
      : 'auto';
    acc.triggerBreakdown[mode] += 1;
    if (!acc.lastUsedAt || r.created_at > acc.lastUsedAt) {
      acc.lastUsedAt = r.created_at;
    }
  }

  const allSlugs = new Set<string>([...catalogMap.keys(), ...aggMap.keys()]);
  const items: SkillHealthItemDTO[] = [];
  let activeSkillCount = 0;
  let unusedSkillCount = 0;
  let watchSkillCount = 0;

  for (const slug of allSlugs) {
    const meta = catalogMap.get(slug);
    const acc = aggMap.get(slug);
    if (!acc || acc.totalRuns === 0) {
      unusedSkillCount += 1;
      items.push({
        skillSlug: slug,
        label: meta?.label || slug,
        domainLabel: meta?.domainLabel || '',
        totalRuns: 0,
        successRuns: 0,
        errorRuns: 0,
        abortedRuns: 0,
        reworkRuns: 0,
        successRate: 0,
        reworkRate: 0,
        avgDurationMs: 0,
        triggerBreakdown: { auto: 0, manual_cmd: 0, tool_load: 0, ref_read: 0 },
        lastUsedAt: null,
        status: 'unused'
      });
      continue;
    }

    activeSkillCount += 1;
    const successRate = Number((acc.successRuns / acc.totalRuns).toFixed(4));
    const reworkRate = Number((acc.reworkRuns / acc.totalRuns).toFixed(4));
    const status: SkillHealthItemDTO['status'] =
      acc.totalRuns >= 2 && (successRate < 0.75 || reworkRate >= 0.4) ? 'watch' : 'healthy';
    if (status === 'watch') watchSkillCount += 1;

    items.push({
      skillSlug: slug,
      label: meta?.label || slug,
      domainLabel: meta?.domainLabel || '',
      totalRuns: acc.totalRuns,
      successRuns: acc.successRuns,
      errorRuns: acc.errorRuns,
      abortedRuns: acc.abortedRuns,
      reworkRuns: acc.reworkRuns,
      successRate,
      reworkRate,
      avgDurationMs: Math.round(acc.totalDurationMs / acc.totalRuns),
      triggerBreakdown: acc.triggerBreakdown,
      lastUsedAt: acc.lastUsedAt,
      status
    });
  }

  items.sort((a, b) => {
    if (b.totalRuns !== a.totalRuns) return b.totalRuns - a.totalRuns;
    return a.skillSlug.localeCompare(b.skillSlug);
  });

  return {
    windowDays,
    totalCatalogSkills: catalogMap.size || allSlugs.size,
    activeSkillCount,
    unusedSkillCount,
    watchSkillCount,
    totalSkillRuns: rows.length,
    skills: items
  };
}
