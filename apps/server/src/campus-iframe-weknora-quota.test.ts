import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Request } from 'express';
import { createServer } from './app.js';
import {
  MANUAL_LOGOUT_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  resolveClearSessionCookieOptions,
  resolveSessionCookieOptions
} from './auth.js';
import { signCampusSsoToken } from './campus-sso.js';
import {
  upsertDepartment,
  upsertMajor,
  upsertOrgMember,
  upsertTokenQuotaPolicy
} from './campus-org.js';
import { newId } from './crypto.js';
import { DEFAULT_TENANT_ID } from './db.js';
import { resetWeKnoraCircuitBreakerForTest, searchKnowledgeBasesForUser } from './kb.js';
import { executeScheduledTask } from './scheduled.js';
import { WeChatILinkManager } from './wechat-ilink.js';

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
// 1. Cross-site HTTPS iframe SameSite Cookie helper & Login/SSO/Logout headers
// ============================================================================

test('T15-1: TELO_COOKIE_SAMESITE default lax vs none (SameSite=None; Secure) across login, SSO exchange, and logout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t15-cookie-'));
  const prevSameSite = process.env.TELO_COOKIE_SAMESITE;
  const prevSecure = process.env.TELO_COOKIE_SECURE;
  const prevSsoSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  const ssoSecret = 'telo_t15_test_sso_secret_32chars_01';

  delete process.env.TELO_COOKIE_SAMESITE;
  delete process.env.TELO_COOKIE_SECURE;
  process.env.TELO_CAMPUS_SSO_SECRET = ssoSecret;

  const srv = await startTestServer(tmpDir);
  try {
    // Unit verification of exported cookie option resolvers
    const plainReq = { secure: false, headers: {} } as unknown as Request;
    const defaultOpts = resolveSessionCookieOptions(plainReq, 60_000);
    assert.equal(defaultOpts.sameSite, 'lax');
    assert.equal(defaultOpts.secure, false);
    assert.equal(defaultOpts.httpOnly, true);
    assert.equal(defaultOpts.path, '/');
    assert.equal(defaultOpts.maxAge, 60_000);

    process.env.TELO_COOKIE_SAMESITE = 'STRICT';
    const strictClear = resolveClearSessionCookieOptions(plainReq);
    assert.equal(strictClear.sameSite, 'strict');
    assert.equal(strictClear.secure, false);
    assert.equal(strictClear.httpOnly, true);
    assert.equal(strictClear.path, '/');

    process.env.TELO_COOKIE_SAMESITE = 'invalid-value';
    assert.equal(resolveClearSessionCookieOptions(plainReq).sameSite, 'lax');

    // A) Default `lax` mode across Login, SSO Exchange, and Logout
    delete process.env.TELO_COOKIE_SAMESITE;

    const loginLaxRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(loginLaxRes.status, 200);
    const loginLaxCookies = getSetCookies(loginLaxRes);
    const loginLaxSessionHdr = loginLaxCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) || '';
    assert.match(loginLaxSessionHdr, /SameSite=Lax/i);
    assert.match(loginLaxSessionHdr, /HttpOnly/i);
    assert.match(loginLaxSessionHdr, /Path=\//i);
    assert.doesNotMatch(loginLaxSessionHdr, /;\s*Secure\b/i);

    const ssoTokenLax = signCampusSsoToken(
      {
        sub: 't15_lax_admin',
        username: 't15_lax_admin',
        displayName: 'Lax管理员',
        role: 'admin',
        jti: newId('jti')
      },
      ssoSecret,
      300
    );
    const ssoLaxRes = await fetch(`${srv.baseUrl}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ssoTokenLax })
    });
    assert.equal(ssoLaxRes.status, 200);
    const ssoLaxCookies = getSetCookies(ssoLaxRes);
    const ssoLaxSessionHdr = ssoLaxCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) || '';
    assert.match(ssoLaxSessionHdr, /SameSite=Lax/i);
    assert.match(ssoLaxSessionHdr, /HttpOnly/i);
    assert.match(ssoLaxSessionHdr, /Path=\//i);
    assert.doesNotMatch(ssoLaxSessionHdr, /;\s*Secure\b/i);

    const logoutLaxRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: extractCookiePair(ssoLaxCookies, SESSION_COOKIE_NAME) }
    });
    assert.equal(logoutLaxRes.status, 200);
    const logoutLaxCookies = getSetCookies(logoutLaxRes);
    const logoutLaxClearHdr = logoutLaxCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) || '';
    const logoutLaxManualHdr = logoutLaxCookies.find((c) => c.startsWith(`${MANUAL_LOGOUT_COOKIE_NAME}=`)) || '';
    assert.match(logoutLaxClearHdr, /SameSite=Lax/i);
    assert.match(logoutLaxClearHdr, /HttpOnly/i);
    assert.match(logoutLaxClearHdr, /Path=\//i);
    assert.doesNotMatch(logoutLaxClearHdr, /;\s*Secure\b/i);
    assert.match(logoutLaxManualHdr, /SameSite=Lax/i);

    // B) Cross-site iframe `TELO_COOKIE_SAMESITE=NONE` forces `SameSite=None; Secure` across all 3 routes
    process.env.TELO_COOKIE_SAMESITE = 'NONE';

    const loginNoneRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(loginNoneRes.status, 200);
    const loginNoneCookies = getSetCookies(loginNoneRes);
    const loginNoneSessionHdr = loginNoneCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) || '';
    assert.match(loginNoneSessionHdr, /SameSite=None/i);
    assert.match(loginNoneSessionHdr, /;\s*Secure\b/i);
    assert.match(loginNoneSessionHdr, /HttpOnly/i);
    assert.match(loginNoneSessionHdr, /Path=\//i);

    const ssoTokenNone = signCampusSsoToken(
      {
        sub: 't15_none_admin',
        username: 't15_none_admin',
        displayName: 'Iframe管理员',
        role: 'admin',
        jti: newId('jti')
      },
      ssoSecret,
      300
    );
    const ssoNoneRes = await fetch(`${srv.baseUrl}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ssoTokenNone })
    });
    assert.equal(ssoNoneRes.status, 200);
    const ssoNoneCookies = getSetCookies(ssoNoneRes);
    const ssoNoneSessionHdr = ssoNoneCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) || '';
    assert.match(ssoNoneSessionHdr, /SameSite=None/i);
    assert.match(ssoNoneSessionHdr, /;\s*Secure\b/i);
    assert.match(ssoNoneSessionHdr, /HttpOnly/i);
    assert.match(ssoNoneSessionHdr, /Path=\//i);

    const logoutNoneRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: extractCookiePair(ssoNoneCookies, SESSION_COOKIE_NAME) }
    });
    assert.equal(logoutNoneRes.status, 200);
    const logoutNoneCookies = getSetCookies(logoutNoneRes);
    const logoutNoneClearHdr = logoutNoneCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) || '';
    const logoutNoneManualHdr = logoutNoneCookies.find((c) => c.startsWith(`${MANUAL_LOGOUT_COOKIE_NAME}=`)) || '';
    assert.match(logoutNoneClearHdr, /SameSite=None/i);
    assert.match(logoutNoneClearHdr, /;\s*Secure\b/i);
    assert.match(logoutNoneClearHdr, /HttpOnly/i);
    assert.match(logoutNoneClearHdr, /Path=\//i);
    assert.match(logoutNoneManualHdr, /SameSite=None/i);
    assert.match(logoutNoneManualHdr, /;\s*Secure\b/i);
  } finally {
    await srv.close();
    if (prevSameSite === undefined) delete process.env.TELO_COOKIE_SAMESITE;
    else process.env.TELO_COOKIE_SAMESITE = prevSameSite;
    if (prevSecure === undefined) delete process.env.TELO_COOKIE_SECURE;
    else process.env.TELO_COOKIE_SECURE = prevSecure;
    if (prevSsoSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSsoSecret;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. WeKnora concurrent search + 30s circuit breaker + admin reset + [Telo] naming
// ============================================================================

test('T15-2: WeKnora controlled concurrency, 30s circuit breaker (<100ms local fallback), admin reset & [Telo] naming', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t15-weknora-'));
  const prevBreakerMs = process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS;
  const prevTimeoutMs = process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS;
  process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS = '30000';
  process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS = '250';
  resetWeKnoraCircuitBreakerForTest();

  let searchMode: 'timeout' | '500' | 'ok' = 'timeout';
  let searchCallCount = 0;
  let inFlightSearch = 0;
  let maxInFlightSearch = 0;
  const createdKbPayloads: Array<{ name?: string; description?: string }> = [];
  const pendingTimers = new Set<NodeJS.Timeout>();

  const mockWeKnora = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += String(c);
    });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/knowledge-bases') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/knowledge-bases') {
        const parsed = JSON.parse(body || '{}') as { name?: string; description?: string };
        createdKbPayloads.push(parsed);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: `ext_kb_${createdKbPayloads.length}` } }));
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/hybrid-search')) {
        searchCallCount += 1;
        inFlightSearch += 1;
        if (inFlightSearch > maxInFlightSearch) maxInFlightSearch = inFlightSearch;
        const done = () => {
          inFlightSearch = Math.max(0, inFlightSearch - 1);
        };
        if (searchMode === 'timeout') {
          const t = setTimeout(() => {
            pendingTimers.delete(t);
            done();
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ data: [] }));
            }
          }, 1500);
          pendingTimers.add(t);
          res.on('close', () => {
            if (pendingTimers.has(t)) {
              clearTimeout(t);
              pendingTimers.delete(t);
              done();
            }
          });
          return;
        }
        if (searchMode === '500') {
          done();
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'service unavailable' }));
          return;
        }
        done();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                knowledge_id: 'ext_doc_1',
                knowledge_title: '外部产教融合规范.pdf',
                chunk_index: 1,
                content: '外部 WeKnora 检索命中的产教融合评价核心指标正文',
                score: 0.96
              }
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
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = extractCookiePair(getSetCookies(loginRes), SESSION_COOKIE_NAME);
    const adminUser = ((await loginRes.json()) as { user: { id: string; tenantId: string } }).user;

    // Configure mock WeKnora endpoint via admin API
    const cfgRes = await fetch(`${srv.baseUrl}/api/knowledge-bases/engine`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ baseUrl: weknoraUrl, apiKey: 'wk-test-key-001' })
    });
    assert.equal(cfgRes.status, 200);

    // Create 6 KBs (so batch size 4 -> batch 1 has 4 KBs, batch 2 has 2 KBs) and verify [Telo] naming
    const kbIds: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const createRes = await fetch(`${srv.baseUrl}/api/knowledge-bases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: `专业资料库${i}`, description: '' })
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { knowledgeBase: { id: string; externalKbId?: string } };
      kbIds.push(created.knowledgeBase.id);

      // Seed local chunk in SQLite so local fallback returns real matches
      const now = new Date().toISOString();
      const fileId = newId('kbf');
      const fileName = `本地规范${i}.txt`;
      srv.bundle.appDb.db
        .prepare(
          `INSERT INTO kb_files (id, tenant_id, user_id, kb_id, name, file_type, ext, size_bytes, uploader_name, storage_rel_path, chunk_count, status, updated_at)
           VALUES (?, ?, ?, ?, ?, 'txt', '.txt', 120, 'admin', ?, 1, 'ready', ?)`
        )
        .run(fileId, adminUser.tenantId, adminUser.id, created.knowledgeBase.id, fileName, `kb/${fileId}.txt`, now);
      srv.bundle.appDb.db
        .prepare(
          `INSERT INTO kb_chunks (id, tenant_id, kb_id, file_id, file_name, chunk_index, content)
           VALUES (?, ?, ?, ?, ?, 1, ?)`
        )
        .run(
          newId('kbc'),
          adminUser.tenantId,
          created.knowledgeBase.id,
          fileId,
          fileName,
          `本地兜底索引内容：职业本科专业建设与产教融合核心指标第${i}条`
        );
    }

    assert.equal(createdKbPayloads.length, 6);
    for (let i = 0; i < createdKbPayloads.length; i += 1) {
      assert.equal(createdKbPayloads[i]?.name, `[Telo] 专业资料库${i + 1}`);
      assert.equal(createdKbPayloads[i]?.description, '由 Telo 工作台创建并严格隔离管理的知识库');
      assert.doesNotMatch(String(createdKbPayloads[i]?.name || ''), /TeachCub/i);
      assert.doesNotMatch(String(createdKbPayloads[i]?.description || ''), /TeachCub/i);
    }

    // 1st search under timeout: 4 concurrent requests in batch 1 time out (~250ms), trip breaker, skip batch 2, fallback locally
    searchMode = 'timeout';
    searchCallCount = 0;
    maxInFlightSearch = 0;
    const t1 = Date.now();
    const hits1 = await searchKnowledgeBasesForUser(
      srv.bundle.appDb,
      adminUser.tenantId,
      adminUser.id,
      kbIds,
      '产教融合核心指标',
      4
    );
    const elapsed1 = Date.now() - t1;
    assert.ok(maxInFlightSearch >= 2 && maxInFlightSearch <= 4, `Expected controlled concurrency 2..4, got ${maxInFlightSearch}`);
    assert.equal(searchCallCount, 4, 'Batch 2 (KBs 5-6) should be short-circuited after batch 1 trips circuit breaker');
    assert.ok(elapsed1 < 1100, `Concurrent timeout should complete in ~1x timeout (<1100ms), got ${elapsed1}ms`);
    assert.ok(hits1.length > 0 && hits1.every((h) => h.retrievalMode !== 'external'), 'Should seamlessly fall back to local SQLite index');

    // 2nd search within 30s circuit breaker window: <100ms, 0 external calls, immediate local fallback
    const callsBefore2 = searchCallCount;
    const t2 = Date.now();
    const hits2 = await searchKnowledgeBasesForUser(
      srv.bundle.appDb,
      adminUser.tenantId,
      adminUser.id,
      kbIds,
      '产教融合核心指标',
      4
    );
    const elapsed2 = Date.now() - t2;
    assert.equal(searchCallCount, callsBefore2, 'Circuit breaker must skip external WeKnora requests during cooldown');
    assert.ok(elapsed2 < 100, `Circuit-open fallback must finish in <100ms, got ${elapsed2}ms`);
    assert.ok(hits2.length > 0 && hits2.every((h) => h.retrievalMode !== 'external'));

    // Admin connection test resets circuit breaker -> next search reaches recovered WeKnora
    searchMode = 'ok';
    const testConnRes = await fetch(`${srv.baseUrl}/api/knowledge-bases/engine/test`, {
      method: 'POST',
      headers: { Cookie: adminCookie }
    });
    assert.equal(testConnRes.status, 200);
    const hits3 = await searchKnowledgeBasesForUser(
      srv.bundle.appDb,
      adminUser.tenantId,
      adminUser.id,
      kbIds.slice(0, 2),
      '产教融合核心指标',
      4
    );
    assert.ok(searchCallCount > callsBefore2, 'After /engine/test reset, search must query WeKnora again');
    assert.ok(hits3.some((h) => h.retrievalMode === 'external'));

    // 5xx response also trips circuit breaker, and PATCH /knowledge-bases/engine resets it
    searchMode = '500';
    const callsBefore500 = searchCallCount;
    await searchKnowledgeBasesForUser(
      srv.bundle.appDb,
      adminUser.tenantId,
      adminUser.id,
      kbIds.slice(0, 2),
      '产教融合核心指标',
      4
    );
    const callsAfter500 = searchCallCount;
    assert.ok(callsAfter500 > callsBefore500);

    const tSkip = Date.now();
    await searchKnowledgeBasesForUser(
      srv.bundle.appDb,
      adminUser.tenantId,
      adminUser.id,
      kbIds.slice(0, 2),
      '产教融合核心指标',
      4
    );
    assert.equal(searchCallCount, callsAfter500, '5xx must open circuit breaker');
    assert.ok(Date.now() - tSkip < 100);

    // PATCH /knowledge-bases/engine clears circuit breaker
    searchMode = 'ok';
    const patchRes = await fetch(`${srv.baseUrl}/api/knowledge-bases/engine`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ baseUrl: weknoraUrl, apiKey: 'wk-test-key-002' })
    });
    assert.equal(patchRes.status, 200);
    const hitsAfterPatch = await searchKnowledgeBasesForUser(
      srv.bundle.appDb,
      adminUser.tenantId,
      adminUser.id,
      kbIds.slice(0, 1),
      '产教融合核心指标',
      2
    );
    assert.ok(hitsAfterPatch.some((h) => h.retrievalMode === 'external'), 'PATCH /engine must clear circuit breaker');
  } finally {
    for (const t of pendingTimers) clearTimeout(t);
    pendingTimers.clear();
    resetWeKnoraCircuitBreakerForTest();
    await srv.close();
    await new Promise<void>((resolve) => mockWeKnora.close(() => resolve()));
    if (prevBreakerMs === undefined) delete process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS;
    else process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS = prevBreakerMs;
    if (prevTimeoutMs === undefined) delete process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS;
    else process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS = prevTimeoutMs;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. /btw, /prompt/enhance, /prompt/predict-next quota reservation & settlement
// ============================================================================

test('T15-3: /prompt/enhance, /prompt/predict-next, and /btw enforce quota reservation, atomic ledger settlement & 429 blocking', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t15-mini-quota-'));
  let omitOpenAiUsage = false;

  const mockLlm = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += String(c);
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { messages?: Array<{ content?: string }>; system?: string };
      if (req.url === '/v1/chat/completions') {
        const serialized = JSON.stringify(parsed.messages || []);
        const content = serialized.includes('提示词优化助手')
          ? '请整理职业本科课程建设大纲，缺项标注【待补充】并给出结构化清单。'
          : serialized.includes('预测用户下一句')
            ? '帮我导出成正式教案表格'
            : '学分按每学分 16 至 18 学时折算。';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-mini-1',
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            ...(omitOpenAiUsage ? {} : { usage: { prompt_tokens: 110, completion_tokens: 40, total_tokens: 150 } })
          })
        );
        return;
      }
      if (req.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg-anth-1',
            content: [{ type: 'text', text: '过程性考核与期末考核建议按四六比例分配。' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 95, output_tokens: 25 }
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockLlm.address() as AddressInfo).port;
  const openAiBase = `http://127.0.0.1:${mockPort}/v1`;
  const anthropicBase = `http://127.0.0.1:${mockPort}/anthropic`;

  const srv = await startTestServer(tmpDir);
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookiePair(getSetCookies(loginRes), SESSION_COOKIE_NAME);
    const adminUser = ((await loginRes.json()) as { user: { id: string; tenantId: string } }).user;

    // Bind admin user to a real department & major and set a user + dept quota policy
    const dept = upsertDepartment(srv.bundle.appDb, DEFAULT_TENANT_ID, { code: 'D_T15', name: '数字工程学院' });
    const major = upsertMajor(srv.bundle.appDb, DEFAULT_TENANT_ID, {
      deptId: dept.id,
      code: 'M_T15',
      name: '人工智能工程技术'
    });
    upsertOrgMember(srv.bundle.appDb, DEFAULT_TENANT_ID, {
      userId: adminUser.id,
      deptId: dept.id,
      majorId: major.id,
      orgRole: 'teacher'
    });
    srv.bundle.appDb.db
      .prepare('UPDATE users SET dept_id = ?, major_id = ? WHERE id = ?')
      .run(dept.id, major.id, adminUser.id);

    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: adminUser.id,
      period: 'daily',
      tokenLimit: 5000,
      enabled: true
    });

    // Register OpenAI-compatible & Anthropic-compatible providers
    const pOpenAi = await fetch(`${srv.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Mock Mini OpenAI',
        presetId: 'custom',
        baseUrl: openAiBase,
        apiKey: 'sk-mini-openai',
        models: ['mini-openai-flash']
      })
    });
    assert.equal(pOpenAi.status, 201);

    const pAnth = await fetch(`${srv.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Mock Mini Anthropic',
        presetId: 'anthropic',
        baseUrl: anthropicBase,
        apiKey: 'sk-mini-anth',
        models: ['mini-claude-haiku']
      })
    });
    assert.equal(pAnth.status, 201);

    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        defaultModel: 'mini-openai-flash',
        enhancePromptModel: 'mini-openai-flash',
        autoTitleModel: 'mini-openai-flash',
        predictNextInput: true
      })
    });

    // 1. POST /api/prompt/enhance (OpenAI explicit usage)
    const enhRes = await fetch(`${srv.baseUrl}/api/prompt/enhance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ text: '帮我写一份职业本科课程建设大纲' })
    });
    assert.equal(enhRes.status, 200);
    const enhJson = (await enhRes.json()) as Record<string, unknown>;
    assert.equal(enhJson.usedModel, 'mini-openai-flash');
    assert.ok(typeof enhJson.enhanced === 'string' && enhJson.enhanced.length > 0);
    assert.equal('tokenUsage' in enhJson, false, 'External JSON response must remain strictly backward compatible');

    // 2. POST /api/prompt/predict-next (OpenAI omitted usage -> conservative char estimation fallback)
    omitOpenAiUsage = true;
    const predRes = await fetch(`${srv.baseUrl}/api/prompt/predict-next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        userText: '帮我整理人工智能专业实践课考核细则',
        assistantText: '已完成人工智能专业实践课考核细则初稿，涵盖平时成绩40%、实验项目30%与期末答辩30%。'
      })
    });
    assert.equal(predRes.status, 200);
    const predJson = (await predRes.json()) as Record<string, unknown>;
    assert.equal(predJson.prediction, '帮我导出成正式教案表格');
    assert.equal('tokenUsage' in predJson, false);
    omitOpenAiUsage = false;

    // 3. POST /api/btw (Anthropic input_tokens/output_tokens usage)
    const btwRes = await fetch(`${srv.baseUrl}/api/btw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ question: '平时与期末占比一般怎么分？', model: 'mini-claude-haiku' })
    });
    assert.equal(btwRes.status, 200);
    const btwJson = (await btwRes.json()) as Record<string, unknown>;
    assert.equal(btwJson.usedModel, 'mini-claude-haiku');
    assert.ok(typeof btwJson.answer === 'string' && btwJson.answer.includes('四六'));
    assert.equal('tokenUsage' in btwJson, false);

    // Verify ALL 3 reservations settled cleanly and booked exact ledger rows with dept_id & major_id
    const resvRows = srv.bundle.appDb.db
      .prepare('SELECT source, status, dept_id, major_id FROM token_quota_reservations ORDER BY created_at ASC')
      .all() as Array<{ source: string; status: string; dept_id: string | null; major_id: string | null }>;
    assert.equal(resvRows.length, 3);
    assert.deepEqual(
      resvRows.map((r) => [r.source, r.status, r.dept_id, r.major_id]),
      [
        ['prompt_enhance', 'settled', dept.id, major.id],
        ['prompt_predict', 'settled', dept.id, major.id],
        ['btw', 'settled', dept.id, major.id]
      ]
    );

    const ledgerRows = srv.bundle.appDb.db
      .prepare(
        'SELECT source, model, prompt_tokens, completion_tokens, total_tokens, dept_id, major_id FROM token_usage_ledger ORDER BY created_at ASC'
      )
      .all() as Array<{
      source: string;
      model: string;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      dept_id: string | null;
      major_id: string | null;
    }>;
    assert.equal(ledgerRows.length, 3);
    assert.equal(ledgerRows[0]?.source, 'prompt_enhance');
    assert.equal(ledgerRows[0]?.prompt_tokens, 110);
    assert.equal(ledgerRows[0]?.completion_tokens, 40);
    assert.equal(ledgerRows[0]?.total_tokens, 150);
    assert.equal(ledgerRows[0]?.dept_id, dept.id);
    assert.equal(ledgerRows[0]?.major_id, major.id);

    assert.equal(ledgerRows[1]?.source, 'prompt_predict');
    assert.ok((ledgerRows[1]?.prompt_tokens ?? 0) > 0 && (ledgerRows[1]?.completion_tokens ?? 0) > 0);
    assert.equal(ledgerRows[1]?.dept_id, dept.id);
    assert.equal(ledgerRows[1]?.major_id, major.id);

    assert.equal(ledgerRows[2]?.source, 'btw');
    assert.equal(ledgerRows[2]?.model, 'mini-claude-haiku');
    assert.equal(ledgerRows[2]?.prompt_tokens, 95);
    assert.equal(ledgerRows[2]?.completion_tokens, 25);
    assert.equal(ledgerRows[2]?.total_tokens, 120);
    assert.equal(ledgerRows[2]?.dept_id, dept.id);
    assert.equal(ledgerRows[2]?.major_id, major.id);

    // 4. Lower quota below used tokens -> all 3 routes return 429 and leak 0 active reservations
    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: adminUser.id,
      period: 'daily',
      tokenLimit: 100,
      enabled: true
    });

    const blockedEnh = await fetch(`${srv.baseUrl}/api/prompt/enhance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ text: '超额测试' })
    });
    assert.equal(blockedEnh.status, 429);

    const blockedPred = await fetch(`${srv.baseUrl}/api/prompt/predict-next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ userText: '测试', assistantText: '测试回复内容超过二十四个中文字符长度以触发预测接口。' })
    });
    assert.equal(blockedPred.status, 429);

    const blockedBtw = await fetch(`${srv.baseUrl}/api/btw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ question: '超额插问测试' })
    });
    assert.equal(blockedBtw.status, 429);

    const activeLeft = srv.bundle.appDb.db
      .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE status = 'active'")
      .get() as { cnt: number };
    assert.equal(Number(activeLeft.cnt), 0);
  } finally {
    await srv.close();
    await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. im (webhook & test-push), scheduled, and wechat_ilink atomic settlement
// ============================================================================

test('T15-4: im_webhook, im_test_push, scheduled_task, and wechat_ilink settle reservations (status=settled) with dept/major attribution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t15-channels-quota-'));
  const sentWeChatTexts: string[] = [];

  // Mock OpenAI SSE server for PiRuntimeManager.runSessionTurn + mock WeChat iLink sendmessage endpoint
  const mockRemote = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += String(c);
    });
    req.on('end', () => {
      if (req.url?.includes('/chat/completions')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache'
        });
        const chunk1 = {
          id: 'chatcmpl-t15-stream',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 't15-stream-mock',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '已收到请求并完成本轮校内智能体执行。' },
              finish_reason: null
            }
          ]
        };
        const chunk2 = {
          id: 'chatcmpl-t15-stream',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 't15-stream-mock',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 130, completion_tokens: 50, total_tokens: 180 }
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (req.url === '/ilink/bot/sendmessage') {
        const parsed = JSON.parse(body || '{}') as {
          msg?: { item_list?: Array<{ text_item?: { text?: string } }> };
        };
        const text = parsed.msg?.item_list?.[0]?.text_item?.text || '';
        sentWeChatTexts.push(text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, errcode: 0 }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockRemote.listen(0, '127.0.0.1', () => resolve()));
  const remoteBase = `http://127.0.0.1:${(mockRemote.address() as AddressInfo).port}`;

  const srv = await startTestServer(tmpDir);
  const wechatMgr = new WeChatILinkManager(srv.bundle.appDb, srv.bundle.runtime);
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookiePair(getSetCookies(loginRes), SESSION_COOKIE_NAME);
    const adminUser = ((await loginRes.json()) as { user: { id: string; tenantId: string } }).user;

    // Org binding + dept/major quota policies
    const dept = upsertDepartment(srv.bundle.appDb, DEFAULT_TENANT_ID, { code: 'D_T15_CH', name: '智能制造学院' });
    const major = upsertMajor(srv.bundle.appDb, DEFAULT_TENANT_ID, {
      deptId: dept.id,
      code: 'M_T15_CH',
      name: '智能制造工程技术'
    });
    upsertOrgMember(srv.bundle.appDb, DEFAULT_TENANT_ID, {
      userId: adminUser.id,
      deptId: dept.id,
      majorId: major.id,
      orgRole: 'teacher'
    });
    srv.bundle.appDb.db
      .prepare('UPDATE users SET dept_id = ?, major_id = ? WHERE id = ?')
      .run(dept.id, major.id, adminUser.id);

    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'dept',
      scopeId: dept.id,
      period: 'daily',
      tokenLimit: 50_000,
      enabled: true
    });
    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'major',
      scopeId: major.id,
      period: 'daily',
      tokenLimit: 50_000,
      enabled: true
    });

    // Register mock streaming provider
    const pRes = await fetch(`${srv.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'T15 Mock Stream Provider',
        presetId: 'custom',
        baseUrl: `${remoteBase}/v1`,
        apiKey: 'sk-t15-stream',
        models: ['t15-stream-mock']
      })
    });
    assert.equal(pRes.status, 201);

    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ defaultModel: 't15-stream-mock' })
    });

    // 1. Create an IM bot and trigger BOTH im_webhook and im_test_push
    const botCreateRes = await fetch(`${srv.baseUrl}/api/im/bots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        platform: 'wechat',
        name: 'T15 测试助手',
        accessMode: 'open',
        model: 't15-stream-mock',
        enableChat: true
      })
    });
    assert.equal(botCreateRes.status, 201);
    const botCreated = (await botCreateRes.json()) as { bot: { id: string; inboundWebhookPath: string } };

    // 1a. im_webhook
    const whRes = await fetch(`${srv.baseUrl}${botCreated.bot.inboundWebhookPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: 'teacher_zhao', text: '请汇报本周实训室排课进度' })
    });
    assert.equal(whRes.status, 200);

    // 1b. im_test_push (local simulation path)
    const testPushRes = await fetch(`${srv.baseUrl}/api/im/bots/${encodeURIComponent(botCreated.bot.id)}/test-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '请确认 IM 模拟通道连通性' })
    });
    assert.equal(testPushRes.status, 200);

    // 2. scheduled_task
    const schedCreateRes = await fetch(`${srv.baseUrl}/api/scheduled-tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'T15 每日教务简报',
        cronExpr: '0 9 * * *',
        prompt: '请生成今日教务巡检要点',
        model: 't15-stream-mock'
      })
    });
    assert.equal(schedCreateRes.status, 201);
    const schedTask = ((await schedCreateRes.json()) as { task: { id: string } }).task;
    const schedResult = await executeScheduledTask(srv.bundle.appDb, srv.bundle.runtime, schedTask.id, 'manual');
    assert.ok(schedResult && schedResult.run.status === 'success');

    // 3. wechat_ilink inbound handler
    const botRow = srv.bundle.appDb.db
      .prepare('SELECT * FROM im_bots WHERE id = ?')
      .get(botCreated.bot.id) as Record<string, unknown>;
    await (
      wechatMgr as unknown as {
        handleInboundWeChatMessage: (
          botRow: Record<string, unknown>,
          creds: Record<string, unknown>,
          apiBase: string,
          fromUserId: string,
          text: string,
          contextToken: string
        ) => Promise<void>;
      }
    ).handleInboundWeChatMessage(
      botRow,
      { botToken: 'mock-ilink-token', ilinkUserId: 'wx_user_1', ilinkBaseUrl: remoteBase },
      remoteBase,
      'wx_user_1',
      '帮我总结一下智能制造专业实践课要点',
      'ctx_tok_1'
    );
    assert.equal(sentWeChatTexts.length, 1);

    // Verify EVERY single one of the 4 entrypoints settled its reservation (status === 'settled', NEVER 'released')
    const reservations = srv.bundle.appDb.db
      .prepare('SELECT source, status, dept_id, major_id FROM token_quota_reservations ORDER BY created_at ASC')
      .all() as Array<{ source: string; status: string; dept_id: string | null; major_id: string | null }>;
    assert.equal(reservations.length, 4);
    assert.deepEqual(
      reservations.map((r) => [r.source, r.status, r.dept_id, r.major_id]),
      [
        ['im_webhook', 'settled', dept.id, major.id],
        ['im_test_push', 'settled', dept.id, major.id],
        ['scheduled_task', 'settled', dept.id, major.id],
        ['wechat_ilink', 'settled', dept.id, major.id]
      ]
    );

    // Verify exact 4 ledger rows with deterministic idempotency and dept_id/major_id attribution
    const ledgers = srv.bundle.appDb.db
      .prepare(
        'SELECT id, source, prompt_tokens, completion_tokens, total_tokens, dept_id, major_id FROM token_usage_ledger ORDER BY created_at ASC'
      )
      .all() as Array<{
      id: string;
      source: string;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      dept_id: string | null;
      major_id: string | null;
    }>;
    assert.equal(ledgers.length, 4);
    for (let i = 0; i < ledgers.length; i += 1) {
      const row = ledgers[i]!;
      assert.ok(row.id.startsWith('led_qres_'), `Expected settled deterministic ledger id, got ${row.id}`);
      assert.equal(row.prompt_tokens, 130);
      assert.equal(row.completion_tokens, 50);
      assert.equal(row.total_tokens, 180);
      assert.equal(row.dept_id, dept.id);
      assert.equal(row.major_id, major.id);
    }
    assert.deepEqual(
      ledgers.map((l) => l.source),
      ['im_webhook', 'im_test_push', 'scheduled_task', 'wechat_ilink']
    );
  } finally {
    wechatMgr.stopAll();
    await srv.close();
    await new Promise<void>((resolve) => mockRemote.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
