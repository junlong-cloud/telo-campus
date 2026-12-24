import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer, type CreateServerOptions } from './app.js';
import { computeWebhookSignature } from './campus-tasks.js';
import { upsertOrgMember } from './campus-org.js';

interface RecordedWebhook {
  path: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: {
    event: string;
    deliveryId?: string;
    timestamp?: number;
    task: {
      taskId: string;
      status: string;
      currentPhase: string;
      errorMessage?: string;
      selectedKbIds?: string[];
      pendingClarification?: { id: string; title: string } | null;
      pendingApproval?: { id: string } | null;
    };
  };
}

interface MockWebhookServer {
  baseUrl: string;
  received: RecordedWebhook[];
  reset(): void;
  close(): Promise<void>;
}

function startMockWebhookServer(): Promise<MockWebhookServer> {
  return new Promise((resolve) => {
    const received: RecordedWebhook[] = [];
    const flakyCounts = new Map<string, number>();

    const server = http.createServer((req, res) => {
      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += String(chunk);
      });
      req.on('end', () => {
        const reqUrl = req.url || '/';
        const pathname = reqUrl.split('?')[0] || '/';
        let parsed: RecordedWebhook['body'];
        try {
          parsed = JSON.parse(rawBody) as RecordedWebhook['body'];
        } catch {
          parsed = { event: '', task: { taskId: '', status: '', currentPhase: '' } };
        }
        received.push({
          path: reqUrl,
          headers: req.headers,
          rawBody,
          body: parsed
        });

        if (pathname === '/ok') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (pathname === '/flaky-503') {
          const deliveryId = String(req.headers['x-telo-delivery-id'] || 'default');
          const count = (flakyCounts.get(deliveryId) || 0) + 1;
          flakyCounts.set(deliveryId, count);
          if (count === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'transient outage' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, attempt: count }));
          return;
        }
        if (pathname === '/always-502') {
          res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'bad gateway' }));
          return;
        }
        if (pathname === '/redirect-302') {
          res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }).end();
          return;
        }
        if (pathname === '/redirect-local') {
          res.writeHead(302, { Location: '/redirect-target' }).end();
          return;
        }
        if (pathname === '/redirect-target') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ reached: true }));
          return;
        }
        res.writeHead(200).end('ok');
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        received,
        reset() {
          received.length = 0;
          flakyCounts.clear();
        },
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

interface ControllableLlmServer {
  url: string;
  releaseAllHeld(): void;
  close(): Promise<void>;
}

function startControllableLlmServer(): Promise<ControllableLlmServer> {
  return new Promise((resolve) => {
    const heldResponses: Array<() => void> = [];
    const activeTimers = new Set<NodeJS.Timeout>();
    let holdActive = true;

    const writeSseText = (res: http.ServerResponse, text: string, promptTokens = 60, completionTokens = 30) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      const c1 = {
        id: 'chatcmpl-lifecycle',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: 'campus-mock-fast',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
      };
      const c2 = {
        id: 'chatcmpl-lifecycle',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: 'campus-mock-fast',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens
        }
      };
      res.write(`data: ${JSON.stringify(c1)}\n\n`);
      res.write(`data: ${JSON.stringify(c2)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += String(c);
      });
      req.on('end', () => {
        if (!req.url?.includes('/chat/completions')) {
          res.writeHead(404).end();
          return;
        }
        let parsed: { messages?: Array<{ role?: string; content?: unknown }> } = {};
        try {
          parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> };
        } catch {
          // ignore
        }
        const messages = parsed.messages || [];
        const hasToolResult = messages.some((m) => m.role === 'tool');
        const allUserText = messages
          .filter((m) => m.role === 'user')
          .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')))
          .join('\n');

        // 1. Trigger upstream 500 failure
        if (allUserText.includes('TRIGGER_FAIL_500')) {
          res.writeHead(500, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ error: { message: 'Mock upstream model gateway error 500' } })
          );
          return;
        }

        // 2. Trigger slow stall for timeout / cancel / concurrency test
        if (allUserText.includes('TRIGGER_HOLD')) {
          if (!holdActive) {
            writeSseText(res, '已解除等待并完成模拟任务。', 40, 20);
            return;
          }
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(fallbackTimer);
            activeTimers.delete(fallbackTimer);
            writeSseText(res, '已解除等待并完成模拟任务。', 40, 20);
          };
          const fallbackTimer = setTimeout(finish, 8_000);
          fallbackTimer.unref?.();
          activeTimers.add(fallbackTimer);
          res.on('close', () => {
            if (!res.writableEnded) {
              finished = true;
              clearTimeout(fallbackTimer);
              activeTimers.delete(fallbackTimer);
            }
          });
          heldResponses.push(finish);
          return;
        }

        // 3. Trigger ask_clarification tool call on first round, then complete after tool result
        if (allUserText.includes('TRIGGER_CLARITY') && !hasToolResult) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache'
          });
          const tcArgs = JSON.stringify({
            title: '请确认专业培养目标口径',
            subtitle: '确认后继续产出方案',
            questions: [
              {
                id: 'q_direction',
                question: '本次优先聚焦哪个专业方向？',
                options: [
                  { value: 'smart_mfg', label: '智能服装制造', recommended: true },
                  { value: 'digital_design', label: '数字化服装设计' }
                ]
              }
            ]
          });
          const c1 = {
            id: 'chatcmpl-clarity',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'campus-mock-fast',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_clarity_001',
                      type: 'function',
                      function: { name: 'ask_clarification', arguments: tcArgs }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          };
          const c2 = {
            id: 'chatcmpl-clarity',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'campus-mock-fast',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 70, completion_tokens: 25, total_tokens: 95 }
          };
          res.write(`data: ${JSON.stringify(c1)}\n\n`);
          res.write(`data: ${JSON.stringify(c2)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Default successful response
        writeSseText(res, `模拟执行成功：${allUserText.slice(-60)}`);
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        releaseAllHeld() {
          holdActive = false;
          while (heldResponses.length > 0) {
            heldResponses.shift()?.();
          }
        },
        close() {
          for (const t of activeTimers) clearTimeout(t);
          activeTimers.clear();
          while (heldResponses.length > 0) {
            heldResponses.shift()?.();
          }
          return new Promise<void>((r) => server.close(() => r()));
        }
      });
    });
  });
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 8_000,
  intervalMs = 50,
  label = 'condition'
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
}

function verifyWebhookSignatureHeader(
  serviceKey: string,
  wh: RecordedWebhook,
  expectedEvent: string
): void {
  assert.equal(wh.headers['x-telo-event'], expectedEvent, `X-Telo-Event mismatch`);
  assert.equal(wh.body.event, expectedEvent, `JSON body event mismatch`);
  const deliveryId = String(wh.headers['x-telo-delivery-id'] || '');
  assert.ok(deliveryId.startsWith('whd_'), `Expected X-Telo-Delivery-Id with whd_ prefix, got: ${deliveryId}`);
  const ts = String(wh.headers['x-telo-timestamp'] || '');
  assert.match(ts, /^\d{10,}$/, `Expected Unix epoch seconds X-Telo-Timestamp, got: ${ts}`);
  const sig = String(wh.headers['x-telo-signature'] || '');
  const expectedDigest = crypto
    .createHmac('sha256', serviceKey)
    .update(`${ts}.${wh.rawBody}`, 'utf8')
    .digest('hex');
  assert.equal(sig, `sha256=${expectedDigest}`, 'X-Telo-Signature HMAC-SHA256 verification failed');
  assert.equal(sig, computeWebhookSignature(serviceKey, ts, wh.rawBody));
}

function parseSseText(raw: string): Array<{ id: number; event: string; data: unknown }> {
  const events: Array<{ id: number; event: string; data: unknown }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let id = 0;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('id:')) id = Number(line.slice(3).trim()) || 0;
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      try {
        events.push({ id, event, data: JSON.parse(dataLines.join('\n')) });
      } catch {
        events.push({ id, event, data: dataLines.join('\n') });
      }
    }
  }
  return events;
}

async function createTestHarness(serverOptions?: Partial<CreateServerOptions>) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-campus-lifecycle-'));
  const llm = await startControllableLlmServer();
  const webhook = await startMockWebhookServer();
  const bundle = createServer({
    dataDir: tmpDir,
    ...serverOptions
  });
  const httpServer = bundle.app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => httpServer.once('listening', () => r()));
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  const bindMockProviderForUser = (userId: string) => {
    const now = new Date().toISOString();
    bundle.appDb.db
      .prepare(
        `INSERT OR REPLACE INTO model_providers (
          id, tenant_id, user_id, name, base_url, api_key_enc, models_json, is_default, status, created_at
        ) VALUES (?, 'tenant-default', ?, 'LifecycleMockLLM', ?, ?, ?, 1, 'active', ?)`
      )
      .run(
        `prov-${userId}`,
        userId,
        llm.url,
        bundle.appDb.secretBox.encrypt('sk-lifecycle-mock'),
        JSON.stringify(['campus-mock-fast']),
        now
      );
  };

  const cleanup = async () => {
    bundle.close();
    await new Promise<void>((r) => httpServer.close(() => r()));
    await llm.close();
    await webhook.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { baseUrl, bundle, llm, webhook, bindMockProviderForUser, cleanup };
}

test('Lifecycle-1: POST /v1/tasks -> SSE resume (afterSeq & Last-Event-ID) -> waiting_clarification webhook -> /confirm preserving & overriding selectedKbIds -> signed completed webhook', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const serviceKey = 'lifecycle_strong_service_key_2026_alpha';
  process.env.TELO_CAMPUS_SERVICE_KEY = serviceKey;

  const harness = await createTestHarness({
    campusTaskOptions: {
      allowLoopbackCallbacksForTest: true,
      webhookRetryDelayMs: 30,
      minTimeoutMsForTest: 120
    }
  });

  try {
    const { baseUrl, bundle, webhook, bindMockProviderForUser } = harness;
    const teacherHeaders: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'ruoyi-lc-teacher-1',
      'X-Campus-Username': 'lc_teacher_1',
      'X-Campus-Display-Name': encodeURIComponent('李老师'),
      'X-Campus-Dept-Code': 'D10',
      'X-Campus-Dept-Name': encodeURIComponent('信息工程学院'),
      'X-Campus-Major-Code': '310201',
      'X-Campus-Major-Name': encodeURIComponent('软件工程技术')
    };

    const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: teacherHeaders });
    assert.equal(meRes.status, 200);
    const { user: teacher } = (await meRes.json()) as { user: { id: string } };
    bindMockProviderForUser(teacher.id);

    // Create two personal KBs for Teacher 1
    const createKb = async (name: string) => {
      const r = await fetch(`${baseUrl}/api/knowledge-bases`, {
        method: 'POST',
        headers: { ...teacherHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description: 'lifecycle test kb', scope: 'personal' })
      });
      assert.equal(r.status, 201);
      return ((await r.json()) as { knowledgeBase: { id: string } }).knowledgeBase.id;
    };
    const kb1 = await createKb('国家教学标准库');
    const kb2 = await createKb('行业企业岗位库');

    // Spy on runtime.runSessionTurn to capture selectedKbIds passed on each stage
    const capturedTurnKbIds: string[][] = [];
    const origRunTurn = bundle.runtime.runSessionTurn.bind(bundle.runtime);
    bundle.runtime.runSessionTurn = (async (params) => {
      capturedTurnKbIds.push([...(params.selectedKbIds || [])]);
      return origRunTurn(params);
    }) as typeof bundle.runtime.runSessionTurn;

    // Submit task with TRIGGER_CLARITY + kb1 + callbackUrl
    const submitRes = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...teacherHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '全生命周期澄清与续跑联调',
        prompt: 'TRIGGER_CLARITY 请先确认培养方向口径再输出第一批成果',
        model: 'campus-mock-fast',
        selectedKbIds: [kb1],
        inputContext: { majorCode: '310201', batch: 1 },
        callbackUrl: `${webhook.baseUrl}/ok`
      })
    });
    assert.equal(submitRes.status, 202);
    const { task: queuedTask } = (await submitRes.json()) as {
      task: { taskId: string; selectedKbIds?: string[] };
    };
    assert.deepEqual(queuedTask.selectedKbIds, [kb1]);

    // Wait for waiting_clarification webhook & verify HMAC signature
    const clarityWh = await waitFor(
      () => webhook.received.find((w) => w.body.event === 'campus.task.waiting_clarification'),
      8_000,
      40,
      'waiting_clarification webhook'
    );
    verifyWebhookSignatureHeader(serviceKey, clarityWh, 'campus.task.waiting_clarification');
    assert.equal(clarityWh.body.task.taskId, queuedTask.taskId);
    assert.equal(clarityWh.body.task.status, 'waiting_clarification');
    assert.ok(clarityWh.body.task.pendingClarification?.id, 'waiting_clarification webhook must include pendingClarification');

    // Verify SSE /stream live subscription & afterSeq / Last-Event-ID resume while task is paused
    const readSseUntil = async (url: string, headers: Record<string, string>, stopAfterMs = 250) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), stopAfterMs);
      let raw = '';
      try {
        const res = await fetch(url, { headers, signal: ac.signal });
        assert.equal(res.status, 200);
        assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          raw += dec.decode(value, { stream: true });
        }
      } catch (err) {
        if ((err as { name?: string })?.name !== 'AbortError') throw err;
      } finally {
        clearTimeout(timer);
      }
      return parseSseText(raw);
    };

    const fullSse = await readSseUntil(`${baseUrl}/api/v1/tasks/${queuedTask.taskId}/stream`, teacherHeaders);
    assert.ok(fullSse.length >= 3, `Expected >= 3 SSE events up to clarity_required, got ${fullSse.length}`);
    assert.equal(fullSse[0]?.id, 1);
    assert.ok(fullSse.some((e) => e.event === 'clarity_required'));

    const afterSeqSse = await readSseUntil(
      `${baseUrl}/api/v1/tasks/${queuedTask.taskId}/stream?afterSeq=1`,
      teacherHeaders
    );
    assert.ok(afterSeqSse.length >= 2, 'afterSeq=1 must replay remaining events');
    assert.ok(afterSeqSse.every((e) => e.id > 1), 'afterSeq=1 must not replay seq <= 1');

    const lastEventIdSse = await readSseUntil(
      `${baseUrl}/api/v1/tasks/${queuedTask.taskId}/stream`,
      { ...teacherHeaders, 'Last-Event-ID': '2' }
    );
    assert.ok(lastEventIdSse.length >= 1, 'Last-Event-ID=2 must replay events with seq > 2');
    assert.ok(lastEventIdSse.every((e) => e.id > 2), 'Last-Event-ID=2 must not replay seq <= 2');

    // Resolve clarification via POST /confirm
    const clarityId = clarityWh.body.task.pendingClarification!.id;
    const resolveRes = await fetch(`${baseUrl}/api/v1/tasks/${queuedTask.taskId}/confirm`, {
      method: 'POST',
      headers: { ...teacherHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'resolve_clarity',
        clarityId,
        answers: { q_direction: ['智能服装制造'] }
      })
    });
    assert.equal(resolveRes.status, 200);

    // Wait for completed webhook (`campus.task.finished`, backward compatible)
    const finishedWh1 = await waitFor(
      () => webhook.received.find((w) => w.body.event === 'campus.task.finished'),
      8_000,
      40,
      'first completed webhook'
    );
    verifyWebhookSignatureHeader(serviceKey, finishedWh1, 'campus.task.finished');
    assert.equal(finishedWh1.body.task.status, 'completed');
    assert.deepEqual(capturedTurnKbIds[0], [kb1], 'Initial turn must receive sanitized selectedKbIds');

    // Stage 2: POST /confirm continuation WITHOUT selectedKbIds -> must PRESERVE [kb1]
    webhook.reset();
    const continueRes = await fetch(`${baseUrl}/api/v1/tasks/${queuedTask.taskId}/confirm`, {
      method: 'POST',
      headers: { ...teacherHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'continue',
        message: '第1批已人工审定通过，请继续推进第2批内容'
      })
    });
    assert.equal(continueRes.status, 200);

    const finishedWh2 = await waitFor(
      () => webhook.received.find((w) => w.body.event === 'campus.task.finished'),
      8_000,
      40,
      'stage-2 completed webhook'
    );
    verifyWebhookSignatureHeader(serviceKey, finishedWh2, 'campus.task.finished');
    assert.deepEqual(
      capturedTurnKbIds[1],
      [kb1],
      'Staged POST /confirm without selectedKbIds must preserve original selectedKbIds instead of losing KB context'
    );

    // Stage 3: POST /confirm continuation WITH explicit selectedKbIds override [kb2]
    webhook.reset();
    const overrideRes = await fetch(`${baseUrl}/api/v1/tasks/${queuedTask.taskId}/confirm`, {
      method: 'POST',
      headers: { ...teacherHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'continue',
        message: '切换至企业岗位知识库继续第3批',
        selectedKbIds: [kb2]
      })
    });
    assert.equal(overrideRes.status, 200);

    await waitFor(
      () => webhook.received.find((w) => w.body.event === 'campus.task.finished'),
      8_000,
      40,
      'stage-3 completed webhook'
    );
    assert.deepEqual(capturedTurnKbIds[2], [kb2], 'Staged POST /confirm must apply re-authorized selectedKbIds override');

    const finalDetail = (await (
      await fetch(`${baseUrl}/api/v1/tasks/${queuedTask.taskId}`, { headers: teacherHeaders })
    ).json()) as { task: { selectedKbIds?: string[] } };
    assert.deepEqual(finalDetail.task.selectedKbIds, [kb2], 'Updated selectedKbIds must be persisted on task');
  } finally {
    await harness.cleanup();
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
  }
});

test('Lifecycle-2: failed / timed_out / cancelled webhooks, 5xx 1x retry, persistent callback_failed log & redacted audit, SSRF & 302 redirect blocking', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const serviceKey = 'lifecycle_strong_service_key_2026_beta';
  process.env.TELO_CAMPUS_SERVICE_KEY = serviceKey;

  // 2a. Production default server (no test loopback flag) blocks loopback & cloud metadata callbackUrl at submit time
  const prodHarness = await createTestHarness();
  try {
    const prodHeaders: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'ruoyi-ssrf-check',
      'X-Campus-Username': 'ssrf_check'
    };
    const rLoop = await fetch(`${prodHarness.baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...prodHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'ssrf loopback', callbackUrl: 'http://127.0.0.1:9999/cb' })
    });
    assert.equal(rLoop.status, 400, 'Default server must reject loopback callbackUrl');

    const rMeta = await fetch(`${prodHarness.baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...prodHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'ssrf meta', callbackUrl: 'http://169.254.169.254/latest/meta-data/' })
    });
    assert.equal(rMeta.status, 400, 'Default server must reject cloud metadata callbackUrl');
  } finally {
    await prodHarness.cleanup();
  }

  // 2b-2g. Full webhook lifecycle & failure observability against local mock webhook server
  const harness = await createTestHarness({
    campusTaskOptions: {
      allowLoopbackCallbacksForTest: true,
      webhookRetryDelayMs: 30,
      minTimeoutMsForTest: 120
    }
  });
  try {
    const { baseUrl, bundle, webhook, bindMockProviderForUser } = harness;
    const hdrs: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'ruoyi-lc-wh-1',
      'X-Campus-Username': 'lc_wh_1',
      'X-Campus-Display-Name': encodeURIComponent('王老师'),
      'X-Campus-Dept-Code': 'D11',
      'X-Campus-Dept-Name': encodeURIComponent('机电工程学院')
    };
    const { user } = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: hdrs })).json()) as {
      user: { id: string };
    };
    bindMockProviderForUser(user.id);

    // 2b. Transient 503 -> retries 1x with identical X-Telo-Delivery-Id -> succeeds with 0 callback_failed logs
    webhook.reset();
    const flakySubmit = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '5xx重试恢复验证',
        prompt: '普通完成任务用于验证503重试恢复',
        model: 'campus-mock-fast',
        callbackUrl: `${webhook.baseUrl}/flaky-503`
      })
    });
    assert.equal(flakySubmit.status, 202);
    const { task: flakyTask } = (await flakySubmit.json()) as { task: { taskId: string } };

    await waitFor(() => webhook.received.filter((w) => w.path === '/flaky-503').length >= 2, 8_000, 40, 'flaky 2 attempts');
    const flakyHits = webhook.received.filter((w) => w.path === '/flaky-503');
    assert.equal(flakyHits.length, 2);
    assert.equal(
      flakyHits[0]!.headers['x-telo-delivery-id'],
      flakyHits[1]!.headers['x-telo-delivery-id'],
      'Retry must preserve X-Telo-Delivery-Id for idempotency'
    );
    verifyWebhookSignatureHeader(serviceKey, flakyHits[1]!, 'campus.task.finished');
    await new Promise((r) => setTimeout(r, 120));
    const flakyDetail = (await (await fetch(`${baseUrl}/api/v1/tasks/${flakyTask.taskId}`, { headers: hdrs })).json()) as {
      task: { logs: Array<{ eventType: string }> };
    };
    assert.equal(
      flakyDetail.task.logs.some((l) => l.eventType === 'callback_failed'),
      false,
      'Recovered 5xx retry must NOT emit callback_failed log'
    );

    // 2c. Persistent 502 -> retries once then logs callback_failed & writes redacted ai_audit_logs
    webhook.reset();
    const secretToken = 'super_secret_cb_query_token_999';
    const badSubmit = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '持续502失败可观测验证',
        prompt: '普通完成任务用于验证持续502落盘日志',
        model: 'campus-mock-fast',
        callbackUrl: `${webhook.baseUrl}/always-502?token=${secretToken}`
      })
    });
    assert.equal(badSubmit.status, 202);
    const { task: badTask } = (await badSubmit.json()) as { task: { taskId: string } };

    const badDetail = await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${badTask.taskId}`, { headers: hdrs })).json()) as {
        task: { logs: Array<{ eventType: string; message: string }> };
      };
      return r.task.logs.some((l) => l.eventType === 'callback_failed') ? r.task : null;
    }, 8_000, 40, 'callback_failed log on persistent 502');

    const failHits = webhook.received.filter((w) => w.path.startsWith('/always-502'));
    assert.equal(failHits.length, 2, 'Persistent 502 must attempt initial + 1 retry = 2 total');
    const cbFailLog = badDetail.logs.find((l) => l.eventType === 'callback_failed')!;
    assert.ok(cbFailLog.message.includes('/always-502'), 'callback_failed log should show sanitized target path');
    assert.ok(cbFailLog.message.includes('502'), 'callback_failed log should include HTTP 502');
    assert.ok(!cbFailLog.message.includes(secretToken), 'callback_failed log must redact query credentials');

    const auditRow = bundle.appDb.db
      .prepare("SELECT action, status, summary FROM ai_audit_logs WHERE target_id = ? AND action = 'task_callback_failed'")
      .get(badTask.taskId) as { action: string; status: string; summary: string } | undefined;
    assert.ok(auditRow, 'Persistent callback failure must write task_callback_failed to ai_audit_logs');
    assert.equal(auditRow.status, 'failed');
    assert.ok(!auditRow.summary.includes(secretToken), 'ai_audit_logs summary must redact query credentials');

    // 2d. 302 redirect callback blocked by fetchWithSsrfGuard(maxRedirects: 0), no redirect followed, no wasteful retry
    webhook.reset();
    const redirSubmit = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '302重定向拦截验证',
        prompt: '验证Webhook重定向拦截',
        model: 'campus-mock-fast',
        callbackUrl: `${webhook.baseUrl}/redirect-local`
      })
    });
    assert.equal(redirSubmit.status, 202);
    const { task: redirTask } = (await redirSubmit.json()) as { task: { taskId: string } };

    const redirDetail = await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${redirTask.taskId}`, { headers: hdrs })).json()) as {
        task: { logs: Array<{ eventType: string; message: string }> };
      };
      return r.task.logs.some((l) => l.eventType === 'callback_failed') ? r.task : null;
    }, 8_000, 40, 'callback_failed on 302 redirect');

    assert.equal(
      webhook.received.filter((w) => w.path === '/redirect-local').length,
      1,
      '302 security rejection must NOT retry'
    );
    assert.equal(
      webhook.received.filter((w) => w.path === '/redirect-target').length,
      0,
      '302 redirect target must NEVER be followed'
    );
    assert.ok(
      redirDetail.logs.find((l) => l.eventType === 'callback_failed')!.message.includes('重定向'),
      'callback_failed reason should explain redirect block'
    );

    // 2e. Failed task triggers campus.task.failed webhook
    webhook.reset();
    const failSubmit = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '模型500失败回调验证',
        prompt: 'TRIGGER_FAIL_500 测试模型异常失败终态回调',
        model: 'campus-mock-fast',
        callbackUrl: `${webhook.baseUrl}/ok`
      })
    });
    assert.equal(failSubmit.status, 202);
    const { task: failTask } = (await failSubmit.json()) as { task: { taskId: string } };

    const failedWh = await waitFor(
      () => webhook.received.find((w) => w.body.task.taskId === failTask.taskId && w.body.event === 'campus.task.failed'),
      8_000,
      40,
      'campus.task.failed webhook'
    );
    verifyWebhookSignatureHeader(serviceKey, failedWh, 'campus.task.failed');
    assert.equal(failedWh.body.task.status, 'failed');
    assert.ok(failedWh.body.task.errorMessage && failedWh.body.task.errorMessage.length > 0);

    // 2f. Timed out task triggers campus.task.timed_out webhook
    webhook.reset();
    const timeoutSubmit = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '超时终态回调验证',
        prompt: 'TRIGGER_HOLD 测试超时回调',
        model: 'campus-mock-fast',
        timeoutMs: 180,
        callbackUrl: `${webhook.baseUrl}/ok`
      })
    });
    assert.equal(timeoutSubmit.status, 202);
    const { task: timeoutTask } = (await timeoutSubmit.json()) as { task: { taskId: string } };

    const timeoutWh = await waitFor(
      () =>
        webhook.received.find(
          (w) => w.body.task.taskId === timeoutTask.taskId && w.body.event === 'campus.task.timed_out'
        ),
      8_000,
      40,
      'campus.task.timed_out webhook'
    );
    verifyWebhookSignatureHeader(serviceKey, timeoutWh, 'campus.task.timed_out');
    assert.equal(timeoutWh.body.task.status, 'timed_out');

    // 2g. Cancelled task triggers campus.task.cancelled webhook
    webhook.reset();
    const cancelSubmit = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '取消终态回调验证',
        prompt: 'TRIGGER_HOLD 测试取消回调',
        model: 'campus-mock-fast',
        timeoutMs: 10_000,
        callbackUrl: `${webhook.baseUrl}/ok`
      })
    });
    assert.equal(cancelSubmit.status, 202);
    const { task: cancelTask } = (await cancelSubmit.json()) as { task: { taskId: string } };

    await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${cancelTask.taskId}`, { headers: hdrs })).json()) as {
        task: { status: string };
      };
      return r.task.status === 'thinking' || r.task.status === 'queued';
    }, 3_000, 30, 'cancel task active');

    const cancelRes = await fetch(`${baseUrl}/api/v1/tasks/${cancelTask.taskId}/cancel`, {
      method: 'POST',
      headers: hdrs
    });
    assert.equal(cancelRes.status, 200);

    const cancelWh = await waitFor(
      () =>
        webhook.received.find(
          (w) => w.body.task.taskId === cancelTask.taskId && w.body.event === 'campus.task.cancelled'
        ),
      8_000,
      40,
      'campus.task.cancelled webhook'
    );
    verifyWebhookSignatureHeader(serviceKey, cancelWh, 'campus.task.cancelled');
    assert.equal(cancelWh.body.task.status, 'cancelled');
  } finally {
    await harness.cleanup();
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
  }
});

test('Lifecycle-3: dept_admin GET /api/v1/tasks?scope=dept strict department isolation', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const serviceKey = 'lifecycle_strong_service_key_2026_gamma';
  process.env.TELO_CAMPUS_SERVICE_KEY = serviceKey;

  const harness = await createTestHarness();
  try {
    const { baseUrl, bundle, bindMockProviderForUser } = harness;

    const teacherD1Headers: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'dept-t1',
      'X-Campus-Username': 'dept_t1',
      'X-Campus-Display-Name': encodeURIComponent('服装学院教师甲'),
      'X-Campus-Dept-Code': 'D_TEXTILE',
      'X-Campus-Dept-Name': encodeURIComponent('服装与纺织学院')
    };
    const teacherD2Headers: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'dept-t2',
      'X-Campus-Username': 'dept_t2',
      'X-Campus-Display-Name': encodeURIComponent('机械学院教师乙'),
      'X-Campus-Dept-Code': 'D_MECH',
      'X-Campus-Dept-Name': encodeURIComponent('智能制造学院')
    };
    const deptAdminHeaders: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'dept-admin-1',
      'X-Campus-Username': 'dept_admin_1',
      'X-Campus-Display-Name': encodeURIComponent('服装学院副院长'),
      'X-Campus-Dept-Code': 'D_TEXTILE',
      'X-Campus-Dept-Name': encodeURIComponent('服装与纺织学院'),
      'X-Campus-Org-Role': 'dept_admin'
    };

    const u1 = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: teacherD1Headers })).json()) as {
      user: { id: string; deptId: string };
    }).user;
    const u2 = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: teacherD2Headers })).json()) as {
      user: { id: string; deptId: string };
    }).user;
    const uDeptAdmin = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: deptAdminHeaders })).json()) as {
      user: { id: string; deptId: string };
    }).user;

    // Also add dept_admin as a plain teacher in D_MECH to verify strict adminDeptIds scoping
    upsertOrgMember(bundle.appDb, 'tenant-default', {
      userId: uDeptAdmin.id,
      deptId: u2.deptId,
      majorId: null,
      orgRole: 'teacher'
    });

    bindMockProviderForUser(u1.id);
    bindMockProviderForUser(u2.id);

    const t1Res = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...teacherD1Headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '服装学院任务T1', prompt: '执行服装学院调研', model: 'campus-mock-fast' })
    });
    assert.equal(t1Res.status, 202);
    const task1Id = ((await t1Res.json()) as { task: { taskId: string } }).task.taskId;

    const t2Res = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...teacherD2Headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '机械学院任务T2', prompt: '执行机械学院调研', model: 'campus-mock-fast' })
    });
    assert.equal(t2Res.status, 202);
    const task2Id = ((await t2Res.json()) as { task: { taskId: string } }).task.taskId;

    // Wait for both tasks to reach terminal status
    for (const [tid, hdr] of [
      [task1Id, teacherD1Headers],
      [task2Id, teacherD2Headers]
    ] as const) {
      await waitFor(async () => {
        const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${tid}`, { headers: hdr })).json()) as {
          task: { status: string };
        };
        return r.task.status === 'completed';
      }, 8_000, 40, `task ${tid} completed`);
    }

    // 1. dept_admin sees ONLY D_TEXTILE tasks (even though also a plain teacher in D_MECH)
    const deptListRes = await fetch(`${baseUrl}/api/v1/tasks?scope=dept`, { headers: deptAdminHeaders });
    assert.equal(deptListRes.status, 200);
    const { tasks: deptTasks } = (await deptListRes.json()) as { tasks: Array<{ taskId: string }> };
    assert.ok(deptTasks.some((t) => t.taskId === task1Id), 'dept_admin must see own department tasks');
    assert.equal(
      deptTasks.some((t) => t.taskId === task2Id),
      false,
      'dept_admin must NEVER see tasks from non-administered departments'
    );

    // 2. dept_admin explicitly passing administered deptId -> 200; other deptId -> 403
    const ownDeptRes = await fetch(`${baseUrl}/api/v1/tasks?scope=dept&deptId=${encodeURIComponent(u1.deptId)}`, {
      headers: deptAdminHeaders
    });
    assert.equal(ownDeptRes.status, 200);
    const otherDeptRes = await fetch(`${baseUrl}/api/v1/tasks?scope=dept&deptId=${encodeURIComponent(u2.deptId)}`, {
      headers: deptAdminHeaders
    });
    assert.equal(otherDeptRes.status, 403, 'dept_admin querying non-administered deptId must receive 403');

    // 3. Regular teacher requesting scope=dept or scope=campus -> 403
    const teacherDeptRes = await fetch(`${baseUrl}/api/v1/tasks?scope=dept`, { headers: teacherD1Headers });
    assert.equal(teacherDeptRes.status, 403, 'Regular teacher requesting scope=dept must receive 403');
    const teacherCampusRes = await fetch(`${baseUrl}/api/v1/tasks?scope=campus`, { headers: teacherD1Headers });
    assert.equal(teacherCampusRes.status, 403, 'Regular teacher requesting scope=campus must receive 403');

    // 4. Campus admin requesting scope=dept -> 200 & can filter by deptId
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = (adminLogin.headers.get('set-cookie') || '').split(';')[0] || '';
    const adminScopeDeptRes = await fetch(
      `${baseUrl}/api/v1/tasks?scope=dept&deptId=${encodeURIComponent(u2.deptId)}`,
      { headers: { Cookie: adminCookie } }
    );
    assert.equal(adminScopeDeptRes.status, 200);
    const { tasks: adminFiltered } = (await adminScopeDeptRes.json()) as { tasks: Array<{ taskId: string }> };
    assert.ok(adminFiltered.some((t) => t.taskId === task2Id));
    assert.equal(adminFiltered.some((t) => t.taskId === task1Id), false);
  } finally {
    await harness.cleanup();
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
  }
});

test('Lifecycle-4: Unauthorized & protected selectedKbIds silently stripped on submit, confirm, and retry', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const prevProtected = process.env.TELO_PROTECTED_EXTERNAL_KB_IDS;
  const serviceKey = 'lifecycle_strong_service_key_2026_delta';
  const protectedExtId = 'kb-protected-external-history-001';
  process.env.TELO_CAMPUS_SERVICE_KEY = serviceKey;
  process.env.TELO_PROTECTED_EXTERNAL_KB_IDS = protectedExtId;

  const harness = await createTestHarness();
  try {
    const { baseUrl, bundle, bindMockProviderForUser } = harness;
    const hdrA: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'kb-auth-a',
      'X-Campus-Username': 'kb_auth_a'
    };
    const hdrB: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'kb-auth-b',
      'X-Campus-Username': 'kb_auth_b'
    };

    const userA = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: hdrA })).json()) as {
      user: { id: string };
    }).user;
    const userB = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: hdrB })).json()) as {
      user: { id: string };
    }).user;
    bindMockProviderForUser(userA.id);

    const kbA = (
      (await (
        await fetch(`${baseUrl}/api/knowledge-bases`, {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '教师A私有库', scope: 'personal' })
        })
      ).json()) as { knowledgeBase: { id: string } }
    ).knowledgeBase.id;

    const kbB = (
      (await (
        await fetch(`${baseUrl}/api/knowledge-bases`, {
          method: 'POST',
          headers: { ...hdrB, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '教师B机密私有库', scope: 'personal' })
        })
      ).json()) as { knowledgeBase: { id: string } }
    ).knowledgeBase.id;

    // Seed a local KB row linked to a protected external WeKnora ID
    const now = new Date().toISOString();
    const kbProtLocalId = 'kb_linked_protected_001';
    bundle.appDb.db
      .prepare(
        `INSERT INTO knowledge_bases (id, tenant_id, user_id, name, description, scope, external_kb_id, engine, created_at, updated_at)
         VALUES (?, 'tenant-default', ?, '受保护历史库', '', 'shared', ?, 'local', ?, ?)`
      )
      .run(kbProtLocalId, userA.id, protectedExtId, now, now);

    // Spy on runtime.runSessionTurn
    const seenKbIds: string[][] = [];
    const seenContexts: string[] = [];
    const origRunTurn = bundle.runtime.runSessionTurn.bind(bundle.runtime);
    bundle.runtime.runSessionTurn = (async (params) => {
      seenKbIds.push([...(params.selectedKbIds || [])]);
      seenContexts.push(params.extraContextBlock || '');
      return origRunTurn(params);
    }) as typeof bundle.runtime.runSessionTurn;

    // Teacher A submits with mix of own KB, Teacher B private KB, protected KB, nonexistent KB + forged __teloTaskMeta
    const submitRes = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '知识库越权剥离测试',
        prompt: '测试知识库越权静默剥离',
        model: 'campus-mock-fast',
        selectedKbIds: [kbA, kbB, kbProtLocalId, protectedExtId, 'kb_nonexistent_999'],
        inputContext: {
          majorCode: '280402',
          __teloTaskMeta: { selectedKbIds: [kbB, protectedExtId] }
        }
      })
    });
    assert.equal(submitRes.status, 202, 'Unauthorized KB IDs must be silently stripped without leaking existence');
    const { task: created } = (await submitRes.json()) as { task: { taskId: string; selectedKbIds?: string[] } };
    assert.deepEqual(created.selectedKbIds, [kbA], 'Only authorized kbA may remain in selectedKbIds');

    await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${created.taskId}`, { headers: hdrA })).json()) as {
        task: { status: string };
      };
      return r.task.status === 'completed';
    }, 8_000, 40, 'kb auth task completed');

    assert.deepEqual(seenKbIds[0], [kbA], 'runSessionTurn must only receive authorized kbA');
    assert.ok(
      !seenContexts[0]!.includes('__teloTaskMeta') && !seenContexts[0]!.includes(kbB),
      'Forged __teloTaskMeta must be stripped from prompt inputContext'
    );

    // Confirm with unauthorized override -> stripped to []
    const badConfirmRes = await fetch(`${baseUrl}/api/v1/tasks/${created.taskId}/confirm`, {
      method: 'POST',
      headers: { ...hdrA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'continue',
        message: '尝试在confirm覆盖他人私库',
        selectedKbIds: [kbB, kbProtLocalId, protectedExtId]
      })
    });
    assert.equal(badConfirmRes.status, 200);
    await waitFor(() => seenKbIds.length >= 2, 8_000, 40, 'confirm turn dispatched');
    assert.deepEqual(seenKbIds[1], [], 'Unauthorized selectedKbIds in /confirm must be stripped');

    // Verify retry preserves persisted authorized selectedKbIds on a fresh task
    const submit2Res = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '重试保留知识库验证',
        prompt: '验证retry保留selectedKbIds',
        model: 'campus-mock-fast',
        selectedKbIds: [kbA, kbB]
      })
    });
    assert.equal(submit2Res.status, 202);
    const task2Id = ((await submit2Res.json()) as { task: { taskId: string } }).task.taskId;
    await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${task2Id}`, { headers: hdrA })).json()) as {
        task: { status: string };
      };
      return r.task.status === 'completed';
    }, 8_000, 40, 'task2 completed');

    const retryRes = await fetch(`${baseUrl}/api/v1/tasks/${task2Id}/retry`, {
      method: 'POST',
      headers: hdrA
    });
    assert.equal(retryRes.status, 202);
    const { task: retried } = (await retryRes.json()) as { task: { taskId: string; selectedKbIds?: string[] } };
    assert.deepEqual(retried.selectedKbIds, [kbA], 'POST /retry must preserve authorized selectedKbIds');
    await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${retried.taskId}`, { headers: hdrA })).json()) as {
        task: { status: string };
      };
      return r.task.status === 'completed';
    }, 8_000, 40, 'retried task completed');
    assert.deepEqual(seenKbIds[seenKbIds.length - 1], [kbA]);
  } finally {
    await harness.cleanup();
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
    if (prevProtected === undefined) delete process.env.TELO_PROTECTED_EXTERNAL_KB_IDS;
    else process.env.TELO_PROTECTED_EXTERNAL_KB_IDS = prevProtected;
  }
});

test('Lifecycle-5: Per-user concurrency cap (TELO_MAX_CONCURRENT_CAMPUS_TASKS) & quota reservation release on failure/cancel', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const prevMaxConc = process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS;
  const prevReserve = process.env.TELO_QUOTA_RESERVE_TOKENS;
  const serviceKey = 'lifecycle_strong_service_key_2026_eps';
  process.env.TELO_CAMPUS_SERVICE_KEY = serviceKey;
  process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS = '2';
  process.env.TELO_QUOTA_RESERVE_TOKENS = '2000';

  const harness = await createTestHarness();
  try {
    const { baseUrl, bundle, llm, bindMockProviderForUser } = harness;
    const hdrA: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'conc-teacher-a',
      'X-Campus-Username': 'conc_teacher_a'
    };
    const hdrB: Record<string, string> = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'conc-teacher-b',
      'X-Campus-Username': 'conc_teacher_b'
    };

    const userA = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: hdrA })).json()) as {
      user: { id: string };
    }).user;
    const userB = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: hdrB })).json()) as {
      user: { id: string };
    }).user;
    bindMockProviderForUser(userA.id);
    bindMockProviderForUser(userB.id);

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = (adminLogin.headers.get('set-cookie') || '').split(';')[0] || '';

    // Configure quota policy for Teacher A so in-flight reservations are tracked & released on cancel
    const quotaPutA = await fetch(`${baseUrl}/api/admin/campus/quotas`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeType: 'user',
        scopeId: userA.id,
        period: 'daily',
        tokenLimit: 10000,
        warnRatio: 0.8,
        enabled: true
      })
    });
    assert.equal(quotaPutA.status, 200);

    // 5a. Concurrency cap = 2 for Teacher A
    const r1 = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '并发任务1', prompt: 'TRIGGER_HOLD 并发占位1', model: 'campus-mock-fast' })
    });
    assert.equal(r1.status, 202);
    const task1Id = ((await r1.json()) as { task: { taskId: string } }).task.taskId;

    const r2 = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '并发任务2', prompt: 'TRIGGER_HOLD 并发占位2', model: 'campus-mock-fast' })
    });
    assert.equal(r2.status, 202);
    const task2Id = ((await r2.json()) as { task: { taskId: string } }).task.taskId;

    const r3 = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '并发任务3超限', prompt: '应当返回429', model: 'campus-mock-fast' })
    });
    assert.equal(r3.status, 429, '3rd concurrent task for same user must return 429 when cap=2');

    // Cancel task 1 -> frees concurrency slot & releases quota reservation
    const cancel1 = await fetch(`${baseUrl}/api/v1/tasks/${task1Id}/cancel`, {
      method: 'POST',
      headers: hdrA
    });
    assert.equal(cancel1.status, 200);

    await waitFor(() => {
      const row = bundle.appDb.db
        .prepare('SELECT status FROM token_quota_reservations WHERE task_id = ?')
        .get(task1Id) as { status: string } | undefined;
      return row?.status === 'released';
    }, 5_000, 40, 'cancelled task quota reservation released');

    const r4 = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '取消释放后新任务', prompt: '释放并发槽位后的正常任务', model: 'campus-mock-fast' })
    });
    assert.equal(r4.status, 202, 'Cancelling an active task must free the per-user concurrency slot');

    // Cleanly release remaining held task2
    llm.releaseAllHeld();
    await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${task2Id}`, { headers: hdrA })).json()) as {
        task: { status: string };
      };
      return r.task.status === 'completed';
    }, 8_000, 40, 'held task2 completed after release');

    // 5b. Tight quota pool (limit=3000, reserve=2000): failed task releases reservation so next task succeeds
    const quotaPut = await fetch(`${baseUrl}/api/admin/campus/quotas`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeType: 'user',
        scopeId: userB.id,
        period: 'daily',
        tokenLimit: 3000,
        warnRatio: 0.8,
        enabled: true
      })
    });
    assert.equal(quotaPut.status, 200);

    // Submit failing task -> reserves 2000 -> fails on 500 -> releases 2000
    const bFailRes = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrB, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '配额预占失败释放验证',
        prompt: 'TRIGGER_FAIL_500 配额失败释放测试',
        model: 'campus-mock-fast'
      })
    });
    assert.equal(bFailRes.status, 202);
    const bFailId = ((await bFailRes.json()) as { task: { taskId: string } }).task.taskId;

    await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${bFailId}`, { headers: hdrB })).json()) as {
        task: { status: string };
      };
      return r.task.status === 'failed';
    }, 8_000, 40, 'Teacher B failing task reached failed');

    const failResvRow = bundle.appDb.db
      .prepare('SELECT status FROM token_quota_reservations WHERE task_id = ?')
      .get(bFailId) as { status: string } | undefined;
    assert.equal(failResvRow?.status, 'released', 'Failed task must release its quota reservation');

    // Next task for Teacher B (needs 2000 reserve out of 3000 limit) must succeed immediately!
    const bOkRes = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...hdrB, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '配额释放后正常执行',
        prompt: '验证释放预占后正常完成',
        model: 'campus-mock-fast'
      })
    });
    assert.equal(bOkRes.status, 202, 'After failed reservation release, Teacher B must be able to submit next task');
    const bOkId = ((await bOkRes.json()) as { task: { taskId: string } }).task.taskId;

    await waitFor(async () => {
      const r = (await (await fetch(`${baseUrl}/api/v1/tasks/${bOkId}`, { headers: hdrB })).json()) as {
        task: { status: string };
      };
      return r.task.status === 'completed';
    }, 8_000, 40, 'Teacher B follow-up task completed');

    const settledRow = bundle.appDb.db
      .prepare('SELECT status FROM token_quota_reservations WHERE task_id = ?')
      .get(bOkId) as { status: string } | undefined;
    assert.equal(settledRow?.status, 'settled', 'Completed task reservation must be marked settled');
  } finally {
    await harness.cleanup();
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
    if (prevMaxConc === undefined) delete process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS;
    else process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS = prevMaxConc;
    if (prevReserve === undefined) delete process.env.TELO_QUOTA_RESERVE_TOKENS;
    else process.env.TELO_QUOTA_RESERVE_TOKENS = prevReserve;
  }
});
