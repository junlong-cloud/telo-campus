import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer } from './app.js';
import { SESSION_COOKIE_NAME } from './auth.js';
import {
  recordTokenUsageLedger,
  reserveTokenQuotaForUser,
  settleTokenQuotaReservation,
  upsertTokenQuotaPolicy
} from './campus-org.js';
import { newId } from './crypto.js';
import { DEFAULT_TENANT_ID } from './db.js';
import { resetWeKnoraCircuitBreakerForTest, searchKnowledgeBasesForUser } from './kb.js';
import { BackgroundRunManager } from './run-manager.js';

interface RunningServer {
  baseUrl: string;
  bundle: ReturnType<typeof createServer>;
  close: () => Promise<void>;
}

async function startTestServer(dataDir: string): Promise<RunningServer> {
  const bundle = createServer({ dataDir });
  const server = http.createServer(bundle.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    bundle,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await bundle.closeAsync(3000);
    }
  };
}

function getSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function extractCookiePair(setCookies: string[], name: string): string {
  const hit = setCookies.find((c) => c.startsWith(`${name}=`));
  assert.ok(hit, `Expected Set-Cookie for ${name}, got: ${JSON.stringify(setCookies)}`);
  return hit.split(';')[0]!;
}

// ============================================================================
// R5 P1-1: delegate_to_bot pre-flight quota reservation, quota_blocked audit,
//          subrun settlement without double-charging, and reservation release
// ============================================================================

test('R5-P1-1: delegate_to_bot enforces pre-flight quota reservation, audits quota_blocked, and settles cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r5-p1-1-'));
  let subrunCalls = 0;
  let parentToolResults: string[] = [];
  let callCounter = 0;

  const mockAiServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += String(c);
    });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body || '{}') as {
          model?: string;
          stream?: boolean;
          messages?: Array<{ role?: string; content?: unknown }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        callCounter += 1;

        if (!parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `mini_${callCounter}`,
              object: 'chat.completion',
              model: parsed.model || 'r5-mock-model',
              choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '测试标题' } }],
              usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
            })
          );
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache'
        });

        const hasDelegateTool = (parsed.tools || []).some((t) => t.function?.name === 'delegate_to_bot');
        const toolMsgs = (parsed.messages || []).filter((m) => m.role === 'tool');

        if (hasDelegateTool && toolMsgs.length === 0) {
          const argsJson = JSON.stringify({
            targetBot: 'doc-writer',
            task: '请起草一段简洁的实训室安全管理要点'
          });
          res.write(
            `data: ${JSON.stringify({
              id: `p_del_${callCounter}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r5-mock-model',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_r5_${callCounter}`,
                        type: 'function',
                        function: { name: 'delegate_to_bot', arguments: argsJson }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: `p_del_${callCounter}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r5-mock-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 }
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (!hasDelegateTool) {
          subrunCalls += 1;
          res.write(
            `data: ${JSON.stringify({
              id: `sub_${callCounter}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r5-mock-model',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    content:
                      '一、准入管理：所有进入实训室的师生须完成安全培训与考核签字；二、设备操作：严格执行断电检修、双人复核与危险源挂牌制度；三、应急演练：每学期开展消防与急救实操演练并形成闭环台账记录。'
                  },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: `sub_${callCounter}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r5-mock-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 }
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        for (const tm of toolMsgs) {
          parentToolResults.push(typeof tm.content === 'string' ? tm.content : JSON.stringify(tm.content));
        }
        res.write(
          `data: ${JSON.stringify({
            id: `p_end_${callCounter}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: parsed.model || 'r5-mock-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: '已收到子委派结果并汇报完成。' }, finish_reason: null }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: `p_end_${callCounter}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: parsed.model || 'r5-mock-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockAiServer.listen(0, '127.0.0.1', () => resolve()));
  const aiBaseUrl = `http://127.0.0.1:${(mockAiServer.address() as AddressInfo).port}/v1`;
  const srv = await startTestServer(tmpDir);

  try {
    const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r5_del_teacher', password: 'Password123', displayName: 'R5委派教师' })
    });
    assert.equal(regRes.status, 201);
    const cookie = extractCookiePair(getSetCookies(regRes), SESSION_COOKIE_NAME);
    const user = ((await regRes.json()) as { user: { id: string; tenantId: string } }).user;

    const provRes = await fetch(`${srv.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'R5 Mock Provider',
        baseUrl: aiBaseUrl,
        apiKey: 'sk-r5-mock',
        models: ['r5-mock-model'],
        isDefault: true
      })
    });
    assert.equal(provRes.status, 201);

    const setRes = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ defaultModel: 'r5-mock-model', autoTitleModel: 'off' })
    });
    assert.equal(setRes.status, 200);

    // Phase 1: Comfortable budget (8,000 tokens) -> parent (reserves 2000) + subrun (reserves 2000) both pass and settle cleanly
    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: user.id,
      period: 'daily',
      tokenLimit: 8000,
      enabled: true
    });

    const s1Res = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '正常委派结算', model: 'r5-mock-model' })
    });
    assert.equal(s1Res.status, 201);
    const s1Id = ((await s1Res.json()) as { session: { id: string } }).session.id;

    const msg1Res = await fetch(`${srv.baseUrl}/api/sessions/${encodeURIComponent(s1Id)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '@Telo Bot 请委派文档助手起草实训室安全要点' })
    });
    assert.equal(msg1Res.status, 200);
    await msg1Res.text();

    assert.equal(subrunCalls, 1, 'Subrun should execute once under sufficient quota');
    const subLedgerRows = srv.bundle.appDb.db
      .prepare("SELECT id, prompt_tokens, completion_tokens, total_tokens FROM token_usage_ledger WHERE user_id = ? AND source = 'delegate_subrun'")
      .all(user.id) as Array<{ id: string; prompt_tokens: number; completion_tokens: number; total_tokens: number }>;
    assert.equal(subLedgerRows.length, 1, 'delegate_subrun must settle into exactly 1 ledger row (no double-charge)');
    assert.ok(subLedgerRows[0]!.id.startsWith('led_qres_'), 'Ledger entry should be deterministically settled from reservation');
    assert.equal(subLedgerRows[0]!.total_tokens, 420);

    const activeResvAfterS1 = (
      srv.bundle.appDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE user_id = ? AND status = 'active'")
        .get(user.id) as { cnt: number }
    ).cnt;
    assert.equal(activeResvAfterS1, 0, 'No active quota reservations may remain after settled delegation');

    // Phase 2: Tight budget — outer session reserves remaining 500 tokens (clamped to remaining), leaving 0 for delegate_to_bot
    const currentSettled = (
      srv.bundle.appDb.db
        .prepare('SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE user_id = ?')
        .get(user.id) as { total: number }
    ).total;
    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: user.id,
      period: 'daily',
      tokenLimit: currentSettled + 500,
      enabled: true
    });

    subrunCalls = 0;
    parentToolResults = [];

    const s2Res = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '紧配额拦截委派', model: 'r5-mock-model' })
    });
    assert.equal(s2Res.status, 201);
    const s2Id = ((await s2Res.json()) as { session: { id: string } }).session.id;

    const msg2Res = await fetch(`${srv.baseUrl}/api/sessions/${encodeURIComponent(s2Id)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '@Telo Bot 再次委派文档助手' })
    });
    assert.equal(msg2Res.status, 200);
    await msg2Res.text();

    assert.equal(subrunCalls, 0, 'delegate_to_bot must NOT launch specialist LLM call when pre-flight quota check fails');
    assert.ok(
      parentToolResults.some((txt) => txt.includes('无法委派给') && txt.includes('额度已用尽')),
      `Expected Chinese quota error tool result, got: ${JSON.stringify(parentToolResults)}`
    );

    const blockedAudits = srv.bundle.appDb.db
      .prepare(
        "SELECT action, target_type, status, summary FROM ai_audit_logs WHERE user_id = ? AND action = 'quota_blocked' AND target_type = 'delegate_subrun'"
      )
      .all(user.id) as Array<{ action: string; target_type: string; status: string; summary: string }>;
    assert.equal(blockedAudits.length, 1, 'Expected exactly 1 quota_blocked audit entry for delegate_subrun');
    assert.equal(blockedAudits[0]!.status, 'blocked');

    const activeResvAfterS2 = (
      srv.bundle.appDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE user_id = ? AND status = 'active'")
        .get(user.id) as { cnt: number }
    ).cnt;
    assert.equal(activeResvAfterS2, 0, 'No active quota reservations may remain after blocked delegation');
  } finally {
    await srv.close();
    await new Promise<void>((resolve) => mockAiServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// R5 P2-1: WeKnora score=0 preserved, empty/null -> 0.5, non-numeric -> 0
// ============================================================================

test('R5-P2-1: WeKnora external search preserves score=0, defaults null/empty to 0.5, clamps invalid scores to 0 and sorts stably', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r5-p2-1-'));
  const prevBreakerMs = process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS;
  const prevTimeoutMs = process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS;
  process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS = '30000';
  process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS = '2000';
  resetWeKnoraCircuitBreakerForTest();

  const mockWeKnora = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/v1/knowledge-bases/ext_score_edge/hybrid-search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { knowledge_id: 'd_zero', knowledge_title: '零分文档', chunk_index: 1, content: '零分命中片段', score: 0 },
              { knowledge_id: 'd_nan', knowledge_title: '非法分文档', chunk_index: 2, content: '非数字分数片段', score: 'N/A' },
              { knowledge_id: 'd_null', knowledge_title: '空分文档', chunk_index: 3, content: 'null 分数片段', score: null },
              { knowledge_id: 'd_empty', knowledge_title: '空串分文档', chunk_index: 4, content: '空串分数片段', score: '' },
              { knowledge_id: 'd_high', knowledge_title: '高分文档', chunk_index: 5, content: '高分命中片段', score: 0.85 }
            ]
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockWeKnora.listen(0, '127.0.0.1', () => resolve()));
  const weknoraUrl = `http://127.0.0.1:${(mockWeKnora.address() as AddressInfo).port}`;
  const srv = await startTestServer(tmpDir);

  try {
    const appDb = srv.bundle.appDb;
    const now = new Date().toISOString();
    const adminRow = appDb.db
      .prepare("SELECT id, tenant_id FROM users WHERE username = 'admin' LIMIT 1")
      .get() as { id: string; tenant_id: string };

    appDb.db
      .prepare(
        `INSERT INTO kb_engine_configs (tenant_id, base_url, api_key_enc, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET base_url = excluded.base_url, api_key_enc = excluded.api_key_enc, updated_at = excluded.updated_at`
      )
      .run(adminRow.tenant_id, weknoraUrl, appDb.secretBox.encrypt('wk-r5-key'), now);

    const kbId = newId('kb');
    appDb.db
      .prepare(
        `INSERT INTO knowledge_bases (id, tenant_id, user_id, name, description, scope, visibility, external_kb_id, created_at, updated_at)
         VALUES (?, ?, ?, 'R5分数边界测试库', '', 'personal', 'private', 'ext_score_edge', ?, ?)`
      )
      .run(kbId, adminRow.tenant_id, adminRow.id, now, now);

    const hits = await searchKnowledgeBasesForUser(appDb, adminRow.tenant_id, adminRow.id, [kbId], '测试查询', 10);
    assert.equal(hits.length, 5);
    assert.ok(hits.every((h) => Number.isFinite(h.score)), 'All parsed scores must be finite numbers');

    assert.equal(hits[0]!.fileId, 'd_high');
    assert.equal(hits[0]!.score, 0.85);

    const midHits = hits.slice(1, 3);
    assert.deepEqual(
      midHits.map((h) => h.fileId).sort(),
      ['d_empty', 'd_null']
    );
    assert.ok(midHits.every((h) => h.score === 0.5), 'null and empty-string scores must default to 0.5');

    const zeroHits = hits.slice(3, 5);
    assert.deepEqual(
      zeroHits.map((h) => h.fileId).sort(),
      ['d_nan', 'd_zero']
    );
    assert.ok(zeroHits.every((h) => h.score === 0), 'score=0 must stay 0 (not elevated to 1) and invalid score must clamp to 0');
  } finally {
    await srv.close();
    await new Promise<void>((resolve) => mockWeKnora.close(() => resolve()));
    if (prevBreakerMs === undefined) delete process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS;
    else process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS = prevBreakerMs;
    if (prevTimeoutMs === undefined) delete process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS;
    else process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS = prevTimeoutMs;
    resetWeKnoraCircuitBreakerForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// R5 P2-2: BackgroundRunManager closeAll() sets terminal status & abortScope
//          deletes empty queuedRunsByUser key
// ============================================================================

test('R5-P2-2: BackgroundRunManager closeAll marks runs aborted without dangling timers and abortScope cleans empty queue keys', async () => {
  const rm = new BackgroundRunManager({ maxConcurrentPerUser: 1 });
  let releaseRun1: (() => void) | null = null;

  const r1 = rm.startRun({
    tenantId: 't_r5',
    userId: 'u_r5',
    scopeType: 'session',
    scopeId: 'sess_1',
    execute: () =>
      new Promise<void>((resolve) => {
        releaseRun1 = resolve;
      })
  });

  rm.startRun({
    tenantId: 't_r5',
    userId: 'u_r5',
    scopeType: 'session',
    scopeId: 'sess_2',
    execute: async () => {}
  });

  const internal = rm as unknown as {
    runsById: Map<string, { status: string; cleanupTimer?: NodeJS.Timeout }>;
    queuedRunsByUser: Map<string, unknown[]>;
  };

  assert.equal(internal.queuedRunsByUser.size, 1);

  const abortedQueued = rm.abortScope('t_r5', 'u_r5', 'session', 'sess_2');
  assert.equal(abortedQueued, true);
  assert.equal(
    internal.queuedRunsByUser.size,
    0,
    'abortScope must delete the userKey entry from queuedRunsByUser when queue becomes empty'
  );

  const run1Record = internal.runsById.get(r1);
  assert.ok(run1Record);
  assert.equal(run1Record.status, 'running');

  rm.closeAll();
  assert.equal(run1Record.status, 'aborted', 'closeAll must transition running runs to terminal aborted status');
  assert.equal(internal.runsById.size, 0);

  // Resolving the aborted run's execute() must hit finalizeRun early-return and NOT spawn a cleanupTimer
  (releaseRun1 as (() => void) | null)?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(run1Record.cleanupTimer, undefined, 'Settling an already closeAll-aborted run must not schedule a cleanup timer');
});

// ============================================================================
// R5 P2-3: settleTokenQuotaReservation finite integer clamping & auxiliary
//          generateShortTitle / extractMemoryInsight skip on quota exceeded
// ============================================================================

test('R5-P2-3: settleTokenQuotaReservation clamps non-finite/overflow counts and auxiliary mini-model tasks skip when over quota', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r5-p2-3-'));
  let miniModelCalls = 0;

  const mockAiServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        miniModelCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `aux_${miniModelCalls}`,
            object: 'chat.completion',
            model: 'r5-aux-model',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '不应调用的模型标题' } }],
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 }
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockAiServer.listen(0, '127.0.0.1', () => resolve()));
  const aiBaseUrl = `http://127.0.0.1:${(mockAiServer.address() as AddressInfo).port}/v1`;
  const srv = await startTestServer(tmpDir);

  try {
    const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r5_aux_teacher', password: 'Password123', displayName: 'R5辅助测试教师' })
    });
    assert.equal(regRes.status, 201);
    const cookie = extractCookiePair(getSetCookies(regRes), SESSION_COOKIE_NAME);
    const user = ((await regRes.json()) as {
      user: {
        id: string;
        tenantId: string;
        role: 'teacher';
        username: string;
        displayName: string;
        authSource: 'local';
        createdAt: string;
      };
    }).user;

    await fetch(`${srv.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'R5 Aux Mock',
        baseUrl: aiBaseUrl,
        apiKey: 'sk-r5-aux',
        models: ['r5-aux-model'],
        isDefault: true
      })
    });
    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ defaultModel: 'r5-aux-model', autoTitleModel: 'r5-aux-model' })
    });

    // Part A: settleTokenQuotaReservation clamping for Infinity / NaN / negative / >1e9
    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: user.id,
      period: 'daily',
      tokenLimit: 500_000,
      enabled: true
    });

    const rInf = reserveTokenQuotaForUser(srv.bundle.appDb, user, { source: 'r5_clamp_test' });
    assert.equal(rInf.allowed, true);
    const ledInf = settleTokenQuotaReservation(srv.bundle.appDb, rInf.reservationId, {
      tenantId: user.tenantId,
      userId: user.id,
      source: 'r5_clamp_test',
      model: 'r5-aux-model',
      promptTokens: Number.POSITIVE_INFINITY,
      completionTokens: 2_500_000_000
    });
    assert.equal(ledInf.promptTokens, 0, 'Infinity promptTokens must clamp to 0');
    assert.equal(ledInf.completionTokens, 1_000_000_000, 'Overflow completionTokens must clamp to 1_000_000_000');
    assert.equal(ledInf.totalTokens, 1_000_000_000);

    // Register a second user for NaN/negative check and clean quota-exhausted check
    const reg2Res = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r5_aux_teacher_2', password: 'Password123', displayName: 'R5超额教师' })
    });
    assert.equal(reg2Res.status, 201);
    const cookie2 = extractCookiePair(getSetCookies(reg2Res), SESSION_COOKIE_NAME);
    const user2 = ((await reg2Res.json()) as {
      user: {
        id: string;
        tenantId: string;
        role: 'teacher';
        username: string;
        displayName: string;
        authSource: 'local';
        createdAt: string;
      };
    }).user;

    await fetch(`${srv.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2 },
      body: JSON.stringify({
        name: 'R5 Aux Mock 2',
        baseUrl: aiBaseUrl,
        apiKey: 'sk-r5-aux-2',
        models: ['r5-aux-model'],
        isDefault: true
      })
    });
    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2 },
      body: JSON.stringify({ defaultModel: 'r5-aux-model', autoTitleModel: 'r5-aux-model' })
    });

    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: user2.id,
      period: 'daily',
      tokenLimit: 1000,
      enabled: true
    });

    const rNan = reserveTokenQuotaForUser(srv.bundle.appDb, user2, { source: 'r5_nan_test' });
    assert.equal(rNan.allowed, true);
    const ledNan = settleTokenQuotaReservation(srv.bundle.appDb, rNan.reservationId, {
      tenantId: user2.tenantId,
      userId: user2.id,
      source: 'r5_nan_test',
      model: 'r5-aux-model',
      promptTokens: Number.NaN,
      completionTokens: -99
    });
    assert.equal(ledNan.promptTokens, 0);
    assert.equal(ledNan.completionTokens, 0);
    assert.equal(ledNan.totalTokens, 0);

    // Exhaust user2's daily quota
    recordTokenUsageLedger(srv.bundle.appDb, {
      tenantId: user2.tenantId,
      userId: user2.id,
      source: 'chat_session',
      model: 'r5-aux-model',
      promptTokens: 800,
      completionTokens: 200
    });

    // Part B: generateShortTitle & extractMemoryInsight must skip mini-model when over quota
    miniModelCalls = 0;
    const fallbackTitle = await srv.bundle.runtime.generateShortTitle(
      user2,
      '请帮我起草职业本科实践教学基地建设标准'
    );
    assert.equal(miniModelCalls, 0, 'generateShortTitle must skip mini-model when user quota is exhausted');
    assert.ok(fallbackTitle && fallbackTitle.length >= 2, 'generateShortTitle must fall back to local rule title');
    assert.notEqual(fallbackTitle, '不应调用的模型标题');

    const skippedMemory = await srv.bundle.runtime.extractMemoryInsight(user2, {
      userText: '记住我负责新能源装备技术专业建设',
      assistantReply: '已记录。',
      existingPages: []
    });
    assert.equal(miniModelCalls, 0, 'extractMemoryInsight must skip mini-model when user quota is exhausted');
    assert.equal(skippedMemory, null, 'extractMemoryInsight must return null when skipped due to quota');
  } finally {
    await srv.close();
    await new Promise<void>((resolve) => mockAiServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
