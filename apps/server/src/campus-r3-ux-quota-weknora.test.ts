import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer, resolveTrustProxyConfig } from './app.js';
import {
  MANUAL_LOGOUT_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  resetSameSiteWarningsForTest,
  resolveCookieSameSite
} from './auth.js';
import { signCampusSsoToken } from './campus-sso.js';
import {
  recordTokenUsageLedger,
  upsertDepartment,
  upsertOrgMember,
  upsertTokenQuotaPolicy
} from './campus-org.js';
import { newId } from './crypto.js';
import { DEFAULT_TENANT_ID } from './db.js';
import { resetWeKnoraCircuitBreakerForTest, searchKnowledgeBasesForUser } from './kb.js';
import { BackgroundRunManager } from './run-manager.js';
import { executeRetryDelegationStep, recordDelegationStepStart, finishDelegationStep } from './telo-chief-tools.js';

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

// 1x1 valid transparent PNG bytes
const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

// ============================================================================
// R3-1: Full-repo quota ledger closure & 429 enforcement
//   - delegate_to_bot subrun (`source = 'delegate_subrun'`)
//   - auto_title (`source = 'auto_title'`)
//   - memory_extract (`source = 'memory_extract'`)
//   - callMiniTaskModel empty-text + retry failure token retention
//   - POST /api/bots/quick-create (`source = 'bot_quick_create'`) + 429 block
//   - KB VLM OCR (`source = 'kb_vlm_ocr'`) + 429 block
//   - executeRetryDelegationStep atomic reserve/settle + 429 block
//   - runSessionTurn partialTokenStats settlement on mid-turn throw
// ============================================================================

test('R3-1: quota accounting & 429 enforcement across delegate_to_bot, auto_title, memory_extract, quick-create, VLM OCR & single-step retry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r3-quota-'));
  let mockLlmCalls = 0;
  let mockVlmCalls = 0;
  let forceEmptyMiniMode = false;
  let delegateParentCallIdx = 0;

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
        const sysText = String(parsed.messages?.[0]?.content || '');
        const userMsg = parsed.messages?.[parsed.messages.length - 1];
        const isVlmCall =
          Array.isArray(userMsg?.content) &&
          userMsg.content.some((part) => Boolean(part && typeof part === 'object' && (part as { type?: string }).type === 'image_url'));

        if (isVlmCall) {
          mockVlmCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `vlm_${mockVlmCalls}`,
              object: 'chat.completion',
              model: parsed.model || 'vlm-ocr-model',
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: '# 扫描件识别正文\n\n职业本科教学评价指标说明' }
                }
              ],
              usage: { prompt_tokens: 320, completion_tokens: 80, total_tokens: 400 }
            })
          );
          return;
        }

        mockLlmCalls += 1;

        // Streaming agent calls (PiRuntimeManager.runSessionTurn)
        if (parsed.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache'
          });
          const hasDelegateTool = (parsed.tools || []).some(
            (t) => t.function?.name === 'delegate_to_bot'
          );
          const hasToolResult = (parsed.messages || []).some((m) => m.role === 'tool');

          if (hasDelegateTool && !hasToolResult) {
            delegateParentCallIdx += 1;
            const callId = `call_del_${delegateParentCallIdx}`;
            const argsJson = JSON.stringify({
              targetBot: 'doc-writer',
              task: '请起草一段简洁的产教融合制度摘要'
            });
            const chunk1 = {
              id: 'chatcmpl_p1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r3-openai-model',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: callId,
                        type: 'function',
                        function: { name: 'delegate_to_bot', arguments: argsJson }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            };
            const chunk2 = {
              id: 'chatcmpl_p1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r3-openai-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 }
            };
            res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
            res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          // Specialist subrun (supports auto_rework if triggered) OR parent post-tool summary OR single-step retry
          const isSubrun = !hasDelegateTool;
          const isReworkTurn = isSubrun && (parsed.messages || []).filter((m) => m.role === 'user').length >= 2;
          const replyText = isSubrun
            ? isReworkTurn
              ? '【文书专员补修终稿】一、建设目标：面向区域产业升级构建产教深度融合机制；二、实施路径：校企共建课程标准、双师团队与实训基地；三、质量保障：建立年度第三方评价与动态调整闭环，确保各项核心指标可量化核验。'
              : '简短初稿'
            : '已由文档助手完成产教融合制度摘要并同步交付。';
          const usage = isSubrun
            ? { prompt_tokens: 600, completion_tokens: 250, total_tokens: 850 }
            : { prompt_tokens: 220, completion_tokens: 80, total_tokens: 300 };

          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${mockLlmCalls}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r3-openai-model',
              choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${mockLlmCalls}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'r3-openai-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Non-streaming mini-task / quick-create calls
        if (forceEmptyMiniMode && sysText.includes('中文提示词优化助手')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `empty_${mockLlmCalls}`,
              object: 'chat.completion',
              model: parsed.model || 'r3-openai-model',
              choices: [
                {
                  index: 0,
                  finish_reason: 'length',
                  message: { role: 'assistant', content: '', reasoning_content: 'exhausted thinking' }
                }
              ],
              usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 }
            })
          );
          return;
        }

        let content = '简洁中文标题';
        let usage = { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 };

        if (sysText.includes('个人私有记忆提炼器')) {
          content = JSON.stringify({
            shouldSave: true,
            matchPageId: null,
            title: '教师课程方向偏好',
            tags: ['课程', '偏好'],
            facts: ['用户负责智能制造专业群职业本科核心课程建设'],
            note: '记录用户的长期专业群分工',
            conflict: null
          });
          usage = { prompt_tokens: 180, completion_tokens: 65, total_tokens: 245 };
        } else if (sysText.includes('一句话新建助手')) {
          content = JSON.stringify({
            name: '教研督导助手',
            shortTitle: '教研 · 质量督导',
            duty: '负责课程标准核验与教学督导意见整理',
            requiredPremises: '需明确专业层次与年级',
            doneMeans: '输出问题清单与修订建议',
            backgroundNotes: '严禁编造数据',
            workflowHint: '读取资料 → 核对标准 → 输出清单',
            skillSlugs: [],
            needsLocalShell: false,
            needsWeb: false,
            needsOffice: false
          });
          usage = { prompt_tokens: 210, completion_tokens: 95, total_tokens: 305 };
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `mini_${mockLlmCalls}`,
            object: 'chat.completion',
            model: parsed.model || 'r3-openai-model',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
            usage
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
    // Register a teacher user and configure live mock provider + VLM slot
    const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r3_teacher', password: 'Password123', displayName: 'R3测试教师' })
    });
    assert.equal(regRes.status, 201);
    const teacherCookie = extractCookiePair(getSetCookies(regRes), SESSION_COOKIE_NAME);
    const teacherUser = ((await regRes.json()) as { user: { id: string; tenantId: string; role: 'teacher'; username: string; displayName: string; authSource: 'local'; createdAt: string } }).user;

    const addProvRes = await fetch(`${srv.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({
        name: 'R3 Mock OpenAI',
        baseUrl: aiBaseUrl,
        apiKey: 'sk-r3-mock-key',
        models: ['r3-openai-model'],
        isDefault: true
      })
    });
    assert.equal(addProvRes.status, 201);

    const patchSettingsRes = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({
        defaultModel: 'r3-openai-model',
        autoTitleModel: 'r3-openai-model',
        enhancePromptModel: 'r3-openai-model'
      })
    });
    assert.equal(patchSettingsRes.status, 200);

    // Configure VLM slot in kb_model_configs so image uploads trigger requestVlmSinglePage
    srv.bundle.appDb.db
      .prepare(
        `INSERT INTO kb_model_configs (tenant_id, user_id, slot, enabled, provider_name, base_url, model, api_key_enc, updated_at)
         VALUES (?, ?, 'vlm', 1, 'R3 Mock VLM', ?, 'vlm-ocr-model', ?, ?)
         ON CONFLICT(tenant_id, user_id, slot) DO UPDATE SET enabled = 1, base_url = excluded.base_url, model = excluded.model, api_key_enc = excluded.api_key_enc, updated_at = excluded.updated_at`
      )
      .run(
        teacherUser.tenantId,
        teacherUser.id,
        aiBaseUrl,
        srv.bundle.appDb.secretBox.encrypt('sk-r3-vlm-key'),
        new Date().toISOString()
      );

    // Quota policy with comfortable budget first (10,000 tokens)
    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: teacherUser.id,
      period: 'daily',
      tokenLimit: 10_000,
      enabled: true
    });

    const getLedgerBySource = (source: string) =>
      srv.bundle.appDb.db
        .prepare(
          'SELECT source, model, prompt_tokens, completion_tokens, total_tokens FROM token_usage_ledger WHERE user_id = ? AND source = ?'
        )
        .all(teacherUser.id, source) as Array<{
        source: string;
        model: string;
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      }>;

    // 1) auto_title & memory_extract ledger booking
    const title = await srv.bundle.runtime.generateShortTitle(teacherUser, '帮我起草职业本科产教融合制度框架');
    assert.equal(title, '简洁中文标题');
    const titleLedger = getLedgerBySource('auto_title');
    assert.equal(titleLedger.length, 1);
    assert.equal(titleLedger[0]!.total_tokens, 110);

    const memInsight = await srv.bundle.runtime.extractMemoryInsight(teacherUser, {
      userText: '记住我负责智能制造专业群职业本科核心课程建设',
      assistantReply: '已记下您的分工。',
      existingPages: []
    });
    assert.equal(memInsight?.shouldSave, true);
    const memLedger = getLedgerBySource('memory_extract');
    assert.equal(memLedger.length, 1);
    assert.equal(memLedger[0]!.total_tokens, 245);

    // 2) callMiniTaskModel empty-text + retry failure MUST still retain & settle consumed tokens
    forceEmptyMiniMode = true;
    const enhanceRes = await fetch(`${srv.baseUrl}/api/prompt/enhance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({ text: '帮我整理一份课程改革计划' })
    });
    forceEmptyMiniMode = false;
    assert.equal(enhanceRes.status, 200);
    const enhanceLedger = getLedgerBySource('prompt_enhance');
    assert.equal(enhanceLedger.length, 1, 'Empty-text + retry failure must still settle consumed tokens');
    assert.equal(enhanceLedger[0]!.total_tokens, 200, 'Both initial (100) and retry (100) attempts must be summed');

    // 3) POST /api/bots/quick-create books bot_quick_create ledger
    const quickCreateRes = await fetch(`${srv.baseUrl}/api/bots/quick-create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({ prompt: '建一个负责教学督导和课程标准核验的助手' })
    });
    assert.equal(quickCreateRes.status, 201);
    const quickLedger = getLedgerBySource('bot_quick_create');
    assert.equal(quickLedger.length, 1);
    assert.equal(quickLedger[0]!.total_tokens, 305);

    // 4) KB VLM OCR books kb_vlm_ocr ledger
    const kbCreateRes = await fetch(`${srv.baseUrl}/api/knowledge-bases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({ name: 'R3视觉测试库', description: '' })
    });
    assert.equal(kbCreateRes.status, 201);
    const kbId = ((await kbCreateRes.json()) as { knowledgeBase: { id: string } }).knowledgeBase.id;

    const uploadForm1 = new FormData();
    uploadForm1.append('file', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'scan-page.png');
    const vlmUpload1 = await fetch(`${srv.baseUrl}/api/knowledge-bases/${encodeURIComponent(kbId)}/files`, {
      method: 'POST',
      headers: { Cookie: teacherCookie },
      body: uploadForm1
    });
    assert.equal(vlmUpload1.status, 201);
    assert.equal(mockVlmCalls, 1);
    const vlmLedger = getLedgerBySource('kb_vlm_ocr');
    assert.equal(vlmLedger.length, 1);
    assert.equal(vlmLedger[0]!.total_tokens, 400);

    // 5) delegate_to_bot subrun books delegate_subrun without double-counting parent tokens
    const sessRes = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({ title: '委派入账验证', model: 'r3-openai-model' })
    });
    assert.equal(sessRes.status, 201);
    const sessId = ((await sessRes.json()) as { session: { id: string } }).session.id;

    const sendRes = await fetch(`${srv.baseUrl}/api/sessions/${encodeURIComponent(sessId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({ content: '@Telo Bot 请安排公文专家起草产教融合制度摘要' })
    });
    assert.equal(sendRes.status, 200);
    await sendRes.text(); // drain SSE to completion

    const delegateLedger = getLedgerBySource('delegate_subrun');
    assert.equal(delegateLedger.length, 1, 'delegate_to_bot subrun (incl. auto_rework) must be booked in token_usage_ledger');
    assert.equal(delegateLedger[0]!.prompt_tokens, 1200, 'subrun round 1 (600) + auto_rework round (600)');
    assert.equal(delegateLedger[0]!.completion_tokens, 500, 'subrun round 1 (250) + auto_rework round (250)');

    const sessionLedger = getLedgerBySource('web_session');
    assert.equal(sessionLedger.length, 1, 'parent web_session must settle only its own tokens');
    assert.equal(sessionLedger[0]!.total_tokens, 500, 'parent consumed 200 (round 1) + 300 (round 2), zero double-count');

    // 6) executeRetryDelegationStep atomic reserve & settle
    const step = recordDelegationStepStart(srv.bundle.appDb, {
      tenantId: teacherUser.tenantId,
      userId: teacherUser.id,
      scopeType: 'session',
      scopeId: sessId,
      parentRunId: newId('run'),
      targetBotId: 'doc-writer',
      targetBot: 'doc-writer',
      targetBotName: '公文与教案专家',
      taskTitle: '重试摘要任务',
      taskPrompt: '请输出一段 30 字的产教融合摘要'
    });
    finishDelegationStep(srv.bundle.appDb, step.stepId, {
      status: 'failed',
      durationMs: 120,
      error: '模拟中断',
      retryable: true
    });

    const retryOk = await executeRetryDelegationStep({
      appDb: srv.bundle.appDb,
      runtime: srv.bundle.runtime,
      user: teacherUser,
      scopeType: 'session',
      scopeId: sessId,
      stepId: step.stepId,
      defaultModel: 'r3-openai-model'
    });
    assert.equal(retryOk.httpStatus, 200);
    const retryLedger = getLedgerBySource('web_session_retry');
    assert.equal(retryLedger.length, 1);
    assert.equal(retryLedger[0]!.total_tokens, 850);

    // 7) Partial token settlement when runSessionTurn throws after consuming tokens
    const origRunTurn = srv.bundle.runtime.runSessionTurn.bind(srv.bundle.runtime);
    (srv.bundle.runtime as unknown as { runSessionTurn: typeof origRunTurn }).runSessionTurn = async () => {
      const partialErr = new Error('模拟第 2 轮工具循环后上游超时') as Error & {
        partialTokenStats?: { promptTokens: number; completionTokens: number };
        partialModel?: string;
        partialRunId?: string;
      };
      partialErr.partialTokenStats = { promptTokens: 410, completionTokens: 90 };
      partialErr.partialModel = 'r3-openai-model';
      partialErr.partialRunId = newId('run');
      throw partialErr;
    };
    try {
      const errStreamRes = await fetch(`${srv.baseUrl}/api/sessions/${encodeURIComponent(sessId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
        body: JSON.stringify({ content: '触发中途异常结算测试' })
      });
      assert.equal(errStreamRes.status, 200);
      await errStreamRes.text();
    } finally {
      (srv.bundle.runtime as unknown as { runSessionTurn: typeof origRunTurn }).runSessionTurn = origRunTurn;
    }
    const sessionLedgerAfterPartial = getLedgerBySource('web_session');
    assert.equal(sessionLedgerAfterPartial.length, 2, 'Partial tokens before error throw must be settled');
    assert.equal(sessionLedgerAfterPartial[1]!.total_tokens, 500);

    // Ensure ZERO leaked active reservations remain
    const activeResvCount = (
      srv.bundle.appDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE user_id = ? AND status = 'active'")
        .get(teacherUser.id) as { cnt: number }
    ).cnt;
    assert.equal(activeResvCount, 0, 'No active quota reservations should leak after normal/error paths');

    // 8) Exhaust quota -> quick-create, VLM OCR & single-step retry must all block with 429 and 0 upstream calls
    recordTokenUsageLedger(srv.bundle.appDb, {
      tenantId: teacherUser.tenantId,
      userId: teacherUser.id,
      source: 'test_drain',
      model: 'r3-openai-model',
      promptTokens: 20_000,
      completionTokens: 0
    });

    const llmCallsBeforeBlock = mockLlmCalls;
    const vlmCallsBeforeBlock = mockVlmCalls;

    const blockedQuickRes = await fetch(`${srv.baseUrl}/api/bots/quick-create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      body: JSON.stringify({ prompt: '建一个新助手测试配额拦截' })
    });
    assert.equal(blockedQuickRes.status, 429);
    assert.equal(mockLlmCalls, llmCallsBeforeBlock, 'Quota-blocked quick-create must not call model');

    const uploadForm2 = new FormData();
    uploadForm2.append('file', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'blocked-scan.png');
    const blockedVlmRes = await fetch(`${srv.baseUrl}/api/knowledge-bases/${encodeURIComponent(kbId)}/files`, {
      method: 'POST',
      headers: { Cookie: teacherCookie },
      body: uploadForm2
    });
    assert.equal(blockedVlmRes.status, 429);
    assert.equal(mockVlmCalls, vlmCallsBeforeBlock, 'Quota-blocked VLM upload must not call VLM');

    const step2 = recordDelegationStepStart(srv.bundle.appDb, {
      tenantId: teacherUser.tenantId,
      userId: teacherUser.id,
      scopeType: 'session',
      scopeId: sessId,
      parentRunId: newId('run'),
      targetBotId: 'doc-writer',
      targetBot: 'doc-writer',
      targetBotName: '公文与教案专家',
      taskTitle: '配额超限重试测试',
      taskPrompt: '测试 429 拦截'
    });
    finishDelegationStep(srv.bundle.appDb, step2.stepId, {
      status: 'failed',
      durationMs: 50,
      error: '中断',
      retryable: true
    });
    const blockedRetry = await executeRetryDelegationStep({
      appDb: srv.bundle.appDb,
      runtime: srv.bundle.runtime,
      user: teacherUser,
      scopeType: 'session',
      scopeId: sessId,
      stepId: step2.stepId,
      defaultModel: 'r3-openai-model'
    });
    assert.equal(blockedRetry.httpStatus, 429);
    assert.equal(mockLlmCalls, llmCallsBeforeBlock, 'Quota-blocked single-step retry must not call model');
  } finally {
    await srv.close();
    await new Promise<void>((resolve) => mockAiServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// R3-2: BackgroundRunManager queued abort & closeAll -> 0 reservation leaks
// ============================================================================

test('R3-2: BackgroundRunManager onCleanup fires on queued abort & closeAll, releasing token_quota_reservations immediately', async () => {
  // Part A: Pure unit test of BackgroundRunManager lifecycle hook idempotency
  const rm = new BackgroundRunManager({ maxConcurrentPerUser: 1 });
  let releaseRun1: (() => void) | null = null;
  let cleanup1Count = 0;
  let cleanup2Count = 0;

  rm.startRun({
    tenantId: 't1',
    userId: 'u1',
    scopeType: 'session',
    scopeId: 's1',
    onCleanup: () => {
      cleanup1Count += 1;
    },
    execute: () =>
      new Promise<void>((resolve) => {
        releaseRun1 = resolve;
      })
  });

  rm.startRun({
    tenantId: 't1',
    userId: 'u1',
    scopeType: 'session',
    scopeId: 's2',
    onCleanup: () => {
      cleanup2Count += 1;
    },
    execute: async () => {
      // Should never run because aborted while queued
    }
  });

  assert.equal(rm.getActiveRunCountForUser('t1', 'u1').running, 1);
  assert.equal(rm.getActiveRunCountForUser('t1', 'u1').queued, 1);

  const abortedQueued = rm.abortScope('t1', 'u1', 'session', 's2');
  assert.equal(abortedQueued, true);
  assert.equal(cleanup2Count, 1, 'onCleanup must fire immediately when a queued run is aborted');
  assert.equal(rm.getActiveRunCountForUser('t1', 'u1').queued, 0);

  rm.closeAll();
  assert.equal(cleanup1Count, 1, 'closeAll must fire onCleanup for active runs');
  assert.equal(cleanup2Count, 1, 'onCleanup must stay strictly idempotent (never fire twice)');
  (releaseRun1 as (() => void) | null)?.();

  // Part B: End-to-end HTTP test via POST /api/sessions/:id/messages with quota reservations
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r3-queue-abort-'));
  const prevMaxConc = process.env.TELO_MAX_CONCURRENT_RUNS_PER_USER;
  process.env.TELO_MAX_CONCURRENT_RUNS_PER_USER = '1';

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

    upsertTokenQuotaPolicy(srv.bundle.appDb, DEFAULT_TENANT_ID, 'admin', {
      scopeType: 'user',
      scopeId: adminUser.id,
      period: 'daily',
      tokenLimit: 50_000,
      enabled: true
    });

    const createSess = async (title: string) => {
      const r = await fetch(`${srv.baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title })
      });
      assert.equal(r.status, 201);
      return ((await r.json()) as { session: { id: string } }).session.id;
    };
    const s1 = await createSess('并发占位会话1');
    const s2 = await createSess('排队待取消会话2');

    let finishFirstTurn: (() => void) | null = null;
    const origRunTurn = srv.bundle.runtime.runSessionTurn.bind(srv.bundle.runtime);
    (srv.bundle.runtime as unknown as { runSessionTurn: typeof origRunTurn }).runSessionTurn = async (opts) => {
      if (opts.sessionId === s1) {
        await new Promise<void>((resolve) => {
          finishFirstTurn = resolve;
        });
      }
      return {
        content: '已完成',
        thinking: '',
        model: opts.modelId || 'mock',
        tokenStats: { promptTokens: 10, completionTokens: 10 },
        toolEvents: [],
        runId: newId('run'),
        durationMs: 10,
        delegateTraces: [],
        attachments: [],
        harnessEvents: [],
        validatorReport: ''
      };
    };

    try {
      const ac1 = new AbortController();
      const ac2 = new AbortController();

      // Start run 1 (acquires slot 1/1 and holds it open)
      const p1 = fetch(`${srv.baseUrl}/api/sessions/${encodeURIComponent(s1)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ content: '第一个任务占用槽位' }),
        signal: ac1.signal
      }).catch(() => null);

      // Wait until run 1 is running
      for (let i = 0; i < 40 && !finishFirstTurn; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(finishFirstTurn, 'Run 1 should have entered execute');

      // Start run 2 (queued behind run 1 -> creates a 2nd active token_quota_reservation)
      const p2 = fetch(`${srv.baseUrl}/api/sessions/${encodeURIComponent(s2)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ content: '第二个任务进入排队' }),
        signal: ac2.signal
      }).catch(() => null);

      for (let i = 0; i < 40; i += 1) {
        if (srv.bundle.runManager.getActiveRunCountForUser(adminUser.tenantId, adminUser.id).queued === 1) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(srv.bundle.runManager.getActiveRunCountForUser(adminUser.tenantId, adminUser.id).queued, 1);

      const activeBeforeAbort = (
        srv.bundle.appDb.db
          .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE user_id = ? AND status = 'active'")
          .get(adminUser.id) as { cnt: number }
      ).cnt;
      assert.equal(activeBeforeAbort, 2, 'Both running and queued runs hold active reservations');

      // Abort queued run 2 via HTTP endpoint -> reservation 2 must be released immediately
      const abortRes = await fetch(`${srv.baseUrl}/api/sessions/${encodeURIComponent(s2)}/abort`, {
        method: 'POST',
        headers: { Cookie: cookie }
      });
      assert.equal(abortRes.status, 200);

      const activeAfterQueuedAbort = (
        srv.bundle.appDb.db
          .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE user_id = ? AND status = 'active'")
          .get(adminUser.id) as { cnt: number }
      ).cnt;
      assert.equal(activeAfterQueuedAbort, 1, 'Queued run reservation must be released immediately on abortScope');

      // Release run 1 and verify 0 active reservations remain
      (finishFirstTurn as (() => void) | null)?.();
      const res1 = await p1;
      if (res1) await res1.text().catch(() => {});
      const res2 = await p2;
      if (res2) await res2.text().catch(() => {});

      for (let i = 0; i < 30; i += 1) {
        const cnt = (
          srv.bundle.appDb.db
            .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE user_id = ? AND status = 'active'")
            .get(adminUser.id) as { cnt: number }
        ).cnt;
        if (cnt === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const activeAtEnd = (
        srv.bundle.appDb.db
          .prepare("SELECT COUNT(*) AS cnt FROM token_quota_reservations WHERE user_id = ? AND status = 'active'")
          .get(adminUser.id) as { cnt: number }
      ).cnt;
      assert.equal(activeAtEnd, 0, 'Zero active reservations must remain after run 1 settles');
    } finally {
      (srv.bundle.runtime as unknown as { runSessionTurn: typeof origRunTurn }).runSessionTurn = origRunTurn;
    }
  } finally {
    await srv.close();
    if (prevMaxConc === undefined) delete process.env.TELO_MAX_CONCURRENT_RUNS_PER_USER;
    else process.env.TELO_MAX_CONCURRENT_RUNS_PER_USER = prevMaxConc;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// R3-3: WeKnora circuit breaker tenant isolation, single-KB 500 resilience,
//       parse-error safety, deduped warn & multi-KB score descending sort
// ============================================================================

test('R3-3: WeKnora circuit breaker tenant isolation, single-KB 500 non-contagion, invalid-JSON safety & score sort', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r3-weknora-'));
  const prevBreakerMs = process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS;
  const prevTimeoutMs = process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS;
  process.env.TELO_WEKNORA_CIRCUIT_BREAKER_MS = '30000';
  process.env.TELO_WEKNORA_SEARCH_TIMEOUT_MS = '1500';
  resetWeKnoraCircuitBreakerForTest();

  const hitCounters: Record<string, number> = {};
  const mockWeKnora = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const m = /^\/api\/v1\/knowledge-bases\/([^/]+)\/hybrid-search$/.exec(req.url || '');
      if (req.method === 'POST' && m) {
        const extKbId = decodeURIComponent(m[1]!);
        hitCounters[extKbId] = (hitCounters[extKbId] || 0) + 1;

        if (extKbId === 'ext_bad_500' || extKbId === 'ext_fail_a1' || extKbId === 'ext_fail_a2') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal error' }));
          return;
        }
        if (extKbId === 'ext_bad_json') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>proxy html page</html>');
          return;
        }
        if (extKbId === 'ext_low_score') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: [
                { knowledge_id: 'd_low_1', knowledge_title: '低分文档A', chunk_index: 1, content: '低分片段A', score: 0.22 },
                { knowledge_id: 'd_low_2', knowledge_title: '低分文档B', chunk_index: 2, content: '低分片段B', score: 0.18 },
                { knowledge_id: 'd_low_3', knowledge_title: '低分文档C', chunk_index: 3, content: '低分片段C', score: 0.11 }
              ]
            })
          );
          return;
        }
        if (extKbId === 'ext_high_score') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: [
                { knowledge_id: 'd_hi_1', knowledge_title: '高分文档1', chunk_index: 1, content: '精确高分命中1', score: 0.96 },
                { knowledge_id: 'd_hi_2', knowledge_title: '高分文档2', chunk_index: 2, content: '精确高分命中2', score: 0.84 }
              ]
            })
          );
          return;
        }
        if (extKbId === 'ext_tenant_b') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: [
                { knowledge_id: 'd_tb_1', knowledge_title: '租户B健康库', chunk_index: 1, content: '租户B独立检索命中', score: 0.91 }
              ]
            })
          );
          return;
        }
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockWeKnora.listen(0, '127.0.0.1', () => resolve()));
  const weknoraUrl = `http://127.0.0.1:${(mockWeKnora.address() as AddressInfo).port}`;

  const srv = await startTestServer(tmpDir);
  const origWarn = console.warn;
  const capturedWarns: string[] = [];
  console.warn = (...args: unknown[]) => {
    capturedWarns.push(args.map((a) => String(a)).join(' '));
  };

  try {
    const appDb = srv.bundle.appDb;
    const now = new Date().toISOString();

    // Seed Tenant A (default) engine config & KBs
    const adminRow = appDb.db
      .prepare("SELECT id, tenant_id FROM users WHERE username = 'admin' LIMIT 1")
      .get() as { id: string; tenant_id: string };
    const encKeyA = appDb.secretBox.encrypt('wk-key-tenant-a');
    appDb.db
      .prepare(
        `INSERT INTO kb_engine_configs (tenant_id, base_url, api_key_enc, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET base_url = excluded.base_url, api_key_enc = excluded.api_key_enc, updated_at = excluded.updated_at`
      )
      .run(adminRow.tenant_id, weknoraUrl, encKeyA, now);

    const insertMappedKb = (tenantId: string, userId: string, name: string, extKbId: string): string => {
      const kbId = newId('kb');
      appDb.db
        .prepare(
          `INSERT INTO knowledge_bases (id, tenant_id, user_id, name, description, scope, visibility, external_kb_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', 'personal', 'private', ?, ?, ?)`
        )
        .run(kbId, tenantId, userId, name, extKbId, now, now);
      return kbId;
    };

    const kbBad500 = insertMappedKb(adminRow.tenant_id, adminRow.id, '异常单库500', 'ext_bad_500');
    const kbBadJson = insertMappedKb(adminRow.tenant_id, adminRow.id, '非JSON响应库', 'ext_bad_json');
    const kbLow = insertMappedKb(adminRow.tenant_id, adminRow.id, '低分排序测试库', 'ext_low_score');
    const kbHigh = insertMappedKb(adminRow.tenant_id, adminRow.id, '高分排序测试库', 'ext_high_score');
    const kbFailA1 = insertMappedKb(adminRow.tenant_id, adminRow.id, '租户A整机故障库1', 'ext_fail_a1');
    const kbFailA2 = insertMappedKb(adminRow.tenant_id, adminRow.id, '租户A整机故障库2', 'ext_fail_a2');

    // Seed Tenant B on the EXACT SAME WeKnora baseUrl
    const tenantB = 'tenant_b_isolated';
    const userB = newId('usr');
    appDb.db
      .prepare("INSERT INTO tenants (id, name, sso_enabled, created_at) VALUES (?, '租户B高校', 0, ?)")
      .run(tenantB, now);
    appDb.db
      .prepare(
        `INSERT INTO users (id, tenant_id, username, display_name, password_hash, role, auth_source, created_at)
         VALUES (?, ?, 'tb_teacher', '租户B教师', 'x', 'teacher', 'local', ?)`
      )
      .run(userB, tenantB, now);
    appDb.db
      .prepare(
        `INSERT INTO kb_engine_configs (tenant_id, base_url, api_key_enc, updated_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(tenantB, weknoraUrl, appDb.secretBox.encrypt('wk-key-tenant-b'), now);
    const kbTenantB = insertMappedKb(tenantB, userB, '租户B健康知识库', 'ext_tenant_b');

    // A) Mixed batch [low_score, bad_500, high_score]: single 500 must NOT trip host breaker & hits must sort by score desc!
    const hitsA = await searchKnowledgeBasesForUser(
      appDb,
      adminRow.tenant_id,
      adminRow.id,
      [kbLow, kbBad500, kbHigh],
      '核心评价指标',
      3
    );
    assert.equal(hitsA.length, 3);
    assert.deepEqual(
      hitsA.map((h) => h.score),
      [0.96, 0.84, 0.22],
      'External multi-KB hits must be sorted descending by score before topK slice'
    );
    assert.equal(hitCounters.ext_bad_500, 1);
    assert.equal(hitCounters.ext_high_score, 1);

    // Next search on [kbBad500, kbHigh]: kbBad500 is quarantined (skipped), kbHigh STILL hits WeKnora externally!
    const hitsAfterSingle500 = await searchKnowledgeBasesForUser(
      appDb,
      adminRow.tenant_id,
      adminRow.id,
      [kbBad500, kbHigh],
      '核心评价指标',
      2
    );
    assert.equal(hitCounters.ext_bad_500, 1, 'Quarantined single bad KB should be skipped during cooldown');
    assert.equal(hitCounters.ext_high_score, 2, 'Healthy sibling KB must NOT be circuit-broken by single bad KB');
    assert.equal(hitsAfterSingle500[0]!.retrievalMode, 'external');

    // B) Malformed JSON on HTTP 200 must NOT be conflated with network outage / host breaker
    await searchKnowledgeBasesForUser(appDb, adminRow.tenant_id, adminRow.id, [kbBadJson], '核心评价指标', 2);
    const hitsAfterBadJson = await searchKnowledgeBasesForUser(
      appDb,
      adminRow.tenant_id,
      adminRow.id,
      [kbHigh],
      '核心评价指标',
      2
    );
    assert.equal(hitCounters.ext_high_score, 3, 'HTTP 200 invalid JSON must not trip host circuit breaker');
    assert.equal(hitsAfterBadJson[0]!.retrievalMode, 'external');

    // C) Full-batch failure on Tenant A trips Tenant A host breaker + prints 1 deduped warn,
    //    while Tenant B sharing the exact same baseUrl remains completely unaffected!
    await searchKnowledgeBasesForUser(
      appDb,
      adminRow.tenant_id,
      adminRow.id,
      [kbFailA1, kbFailA2],
      '核心评价指标',
      2
    );
    const kbWarns = capturedWarns.filter((w) => w.includes('[telo-kb]'));
    assert.equal(kbWarns.length, 1, 'Opening host circuit breaker must log a single deduped console.warn');

    // Tenant A is now circuit-open (0 external calls on kbHigh)
    const highBeforeSkip = hitCounters.ext_high_score;
    await searchKnowledgeBasesForUser(appDb, adminRow.tenant_id, adminRow.id, [kbHigh], '核心评价指标', 2);
    assert.equal(hitCounters.ext_high_score, highBeforeSkip, 'Tenant A host breaker must skip external calls');

    // Tenant B on the SAME baseUrl still succeeds externally!
    const hitsTenantB = await searchKnowledgeBasesForUser(appDb, tenantB, userB, [kbTenantB], '核心评价指标', 2);
    assert.equal(hitCounters.ext_tenant_b, 1, 'Tenant B must NOT be affected by Tenant A circuit breaker');
    assert.equal(hitsTenantB.length, 1);
    assert.equal(hitsTenantB[0]!.retrievalMode, 'external');
    assert.equal(hitsTenantB[0]!.score, 0.91);
  } finally {
    console.warn = origWarn;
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
// R3-4: Auth /me Cache-Control & frameAncestors, invalid SameSite warn,
//       SSO exchange orgRoles + manual-logout clear, trust proxy, Telo branding,
//       and docker-compose.yml / .env.example alignment
// ============================================================================

test('R3-4: /api/auth/me no-store + frameAncestors, invalid SameSite warn, SSO orgRoles, trust proxy & compose/env parity', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r3-auth-cfg-'));
  const prevSameSite = process.env.TELO_COOKIE_SAMESITE;
  const prevFrameAncestors = process.env.TELO_FRAME_ANCESTORS;
  const prevSsoSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  const prevTrustProxy = process.env.TELO_TRUST_PROXY;

  const origWarn = console.warn;
  const warns: string[] = [];
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((a) => String(a)).join(' '));
  };

  process.env.TELO_FRAME_ANCESTORS = 'https://ruoyi.campus.edu.cn/, https://*.sub.campus.edu.cn/';
  process.env.TELO_CAMPUS_SSO_SECRET = 'r3_test_campus_sso_secret_32chars_ok';
  process.env.TELO_TRUST_PROXY = '1';

  const srv = await startTestServer(tmpDir);
  try {
    // 1) resolveTrustProxyConfig & Express app trust proxy setting
    assert.equal(resolveTrustProxyConfig(undefined), undefined);
    assert.equal(resolveTrustProxyConfig('0'), undefined);
    assert.equal(resolveTrustProxyConfig('false'), undefined);
    assert.equal(resolveTrustProxyConfig('1'), 1);
    assert.equal(resolveTrustProxyConfig('true'), true);
    assert.equal(resolveTrustProxyConfig('loopback'), 'loopback');
    assert.equal(srv.bundle.app.get('trust proxy'), 1);

    // 2) Invalid TELO_COOKIE_SAMESITE warns once and falls back to 'lax'
    resetSameSiteWarningsForTest();
    process.env.TELO_COOKIE_SAMESITE = 'noen';
    assert.equal(resolveCookieSameSite(), 'lax');
    assert.equal(resolveCookieSameSite(), 'lax');
    const sameSiteWarns = warns.filter((w) => w.includes('TELO_COOKIE_SAMESITE') && w.includes('noen'));
    assert.equal(sameSiteWarns.length, 1, 'Invalid TELO_COOKIE_SAMESITE should emit a single console.warn');
    delete process.env.TELO_COOKIE_SAMESITE;

    // 3) GET /api/auth/me returns Cache-Control: no-store and configured frameAncestors
    const meRes = await fetch(`${srv.baseUrl}/api/auth/me`);
    assert.equal(meRes.status, 200);
    assert.match(String(meRes.headers.get('cache-control') || ''), /no-store/i);
    const meBody = (await meRes.json()) as {
      user: unknown;
      frameAncestors?: string[];
    };
    assert.deepEqual(meBody.frameAncestors, [
      'https://ruoyi.campus.edu.cn',
      'https://*.sub.campus.edu.cn'
    ]);

    // 4) Unauthenticated 401 uses Telo brand (no TeachCub residue)
    const unauthRes = await fetch(`${srv.baseUrl}/api/sessions`);
    assert.equal(unauthRes.status, 401);
    const unauthJson = (await unauthRes.json()) as { error?: string };
    assert.equal(unauthJson.error, '请先登录 Telo 账号');

    // 5) POST /api/auth/campus-sso/exchange clears manual logout cookie & returns orgRoles
    const dept = upsertDepartment(srv.bundle.appDb, DEFAULT_TENANT_ID, {
      code: 'DEPT_R3',
      name: '智能制造学院'
    });
    const token = signCampusSsoToken(
      {
        sub: 'r3_sso_dept_admin',
        username: 'r3_sso_dept_admin',
        displayName: '院系管理员R3',
        role: 'teacher',
        deptCode: dept.code,
        deptName: dept.name,
        orgRole: 'dept_admin'
      },
      process.env.TELO_CAMPUS_SSO_SECRET
    );
    const exchRes = await fetch(`${srv.baseUrl}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    assert.equal(exchRes.status, 200);
    const exchCookies = getSetCookies(exchRes);
    assert.ok(
      exchCookies.some((c) => c.startsWith(`${MANUAL_LOGOUT_COOKIE_NAME}=`)),
      'SSO exchange should explicitly clear MANUAL_LOGOUT_COOKIE_NAME'
    );
    const exchJson = (await exchRes.json()) as { user: { id: string; orgRoles?: string[] } };
    assert.ok(
      Array.isArray(exchJson.user.orgRoles) && exchJson.user.orgRoles.includes('dept_admin'),
      `SSO exchange user should include attached orgRoles, got: ${JSON.stringify(exchJson.user)}`
    );

    // Ensure upsertOrgMember also reflected cleanly
    upsertOrgMember(srv.bundle.appDb, DEFAULT_TENANT_ID, {
      userId: exchJson.user.id,
      deptId: dept.id,
      orgRole: 'major_lead'
    });

    // 6) docker-compose.yml & .env.example parity check for all critical P1/P2 env vars
    const repoRoot = path.resolve(srv.bundle.appDb.repoRoot);
    const composeText = fs.readFileSync(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
    const envExampleText = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8');
    const requiredVars = [
      'TELO_COOKIE_SAMESITE',
      'TELO_TRUST_PROXY',
      'TELO_ALLOWED_CALLBACK_HOSTS',
      'TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER',
      'TELO_WEKNORA_CIRCUIT_BREAKER_MS',
      'TELO_WEKNORA_SEARCH_TIMEOUT_MS'
    ];
    for (const varName of requiredVars) {
      assert.match(
        composeText,
        new RegExp(`\\b${varName}\\s*:`),
        `docker-compose.yml must pass through ${varName}`
      );
      assert.match(
        envExampleText,
        new RegExp(`^${varName}=`, 'm'),
        `.env.example must define ${varName}`
      );
    }
  } finally {
    console.warn = origWarn;
    await srv.close();
    if (prevSameSite === undefined) delete process.env.TELO_COOKIE_SAMESITE;
    else process.env.TELO_COOKIE_SAMESITE = prevSameSite;
    if (prevFrameAncestors === undefined) delete process.env.TELO_FRAME_ANCESTORS;
    else process.env.TELO_FRAME_ANCESTORS = prevFrameAncestors;
    if (prevSsoSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSsoSecret;
    if (prevTrustProxy === undefined) delete process.env.TELO_TRUST_PROXY;
    else process.env.TELO_TRUST_PROXY = prevTrustProxy;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
