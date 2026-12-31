import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import {
  classifyDeliverableFile,
  detectPhasedReview,
  extractPreferenceSuggestion,
  partitionDeliverableFiles
} from '@teachcub/shared';
import { createServer } from './app.js';

function parseSse(raw: string): Array<{ event: string; data: any }> {
  const out: Array<{ event: string; data: any }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let ev = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    const joined = dataLines.join('\n');
    try {
      out.push({ event: ev, data: JSON.parse(joined) });
    } catch {
      out.push({ event: ev, data: joined });
    }
  }
  return out;
}

test('v19 Bot Collab UX #1: Deliverable vs. Process Draft/Script automatic tiering rules', () => {
  // Final deliverables
  assert.equal(classifyDeliverableFile('2026级职业本科专业调研报告.docx'), 'deliverable');
  assert.equal(classifyDeliverableFile('省厅七张表汇总导出.xlsx'), 'deliverable');
  assert.equal(classifyDeliverableFile('专业建设汇报课件.pptx'), 'deliverable');
  assert.equal(classifyDeliverableFile('人才培养方案终稿.pdf'), 'deliverable');
  assert.equal(classifyDeliverableFile('attachments/A1-国家标准与专业简介对照.md'), 'deliverable');
  assert.equal(classifyDeliverableFile('handoff/stage1_summary.json'), 'deliverable');
  assert.equal(classifyDeliverableFile('stage2_summary.json'), 'deliverable');
  assert.equal(classifyDeliverableFile('岗位需求趋势图.png'), 'deliverable');
  assert.equal(classifyDeliverableFile('课程学分明细.csv'), 'deliverable');
  assert.equal(classifyDeliverableFile('draft_调研报告终稿.docx'), 'deliverable');

  // Process drafts, scripts, temp files, logs & internal metadata
  assert.equal(classifyDeliverableFile('parse_survey.py'), 'draft');
  assert.equal(classifyDeliverableFile('build_docx.mjs'), 'draft');
  assert.equal(classifyDeliverableFile('scripts/verify_credits.js'), 'draft');
  assert.equal(classifyDeliverableFile('run_output.log'), 'draft');
  assert.equal(classifyDeliverableFile('cache_result.tmp'), 'draft');
  assert.equal(classifyDeliverableFile('~$2026调研报告.docx'), 'draft');
  assert.equal(classifyDeliverableFile('_scratch_notes.md'), 'draft');
  assert.equal(classifyDeliverableFile('调研中间草稿.md'), 'draft');
  assert.equal(classifyDeliverableFile('raw_api_dump.json'), 'draft');
  assert.equal(classifyDeliverableFile('project-context.md'), 'draft');

  const mixed = [
    { name: '专业调研报告.docx', ext: 'DOCX' },
    { name: 'handoff/stage1_summary.json', ext: 'JSON' },
    { name: 'attachments/A1-国家标准对照.md', ext: 'MD' },
    { name: 'convert_tables.py', ext: 'PY' },
    { name: 'build_report.mjs', ext: 'MJS' },
    { name: '过程草稿.md', ext: 'MD' },
    { name: 'validator.log', ext: 'LOG' }
  ];
  const { deliverables, drafts } = partitionDeliverableFiles(mixed);
  assert.deepEqual(
    deliverables.map((f) => f.name),
    ['专业调研报告.docx', 'handoff/stage1_summary.json', 'attachments/A1-国家标准对照.md']
  );
  assert.deepEqual(
    drafts.map((f) => f.name),
    ['convert_tables.py', 'build_report.mjs', '过程草稿.md', 'validator.log']
  );
});

test('v19 Bot Collab UX #2: Phased Review Card detection and verification points extraction', () => {
  const batch1Reply = [
    '已完成第 1 批（政策与国标底稿）调研附件，已落盘至项目目录，请先审定确认后再继续下一批：',
    '',
    '### 关键核实发现',
    '- 专业代码 280102，修业年限 4 年，授予工学学士学位（来源：2022 专业简介）。',
    '- 2025 国家教学标准要求实践学时占比不低于 50%，毕业总学分下限为 150 学分。',
    '- 已对照 4 所职业本科同类院校，普遍强化数字化打版与智能制造实训模块。',
    '- 【待补充】本校近三年毕业生对口就业率与企业合作清单尚未上传。',
    '',
    '确认无误后我将启动第 2 批（产业、岗位与职业标准）附件撰写；如需微调本批口径请直接告知。'
  ].join('\n');

  const review1 = detectPhasedReview({
    content: batch1Reply,
    attachments: [
      { fileId: 'f1', projectId: 'p1', name: 'attachments/A1-国家标准与专业简介对照.md', ext: 'MD' },
      { fileId: 'f2', projectId: 'p1', name: 'attachments/A2-国家与区域产教政策清单.md', ext: 'MD' },
      { fileId: 'f3', projectId: 'p1', name: 'helper_fetch.py', ext: 'PY' }
    ]
  });

  assert.ok(review1, 'Should detect phased review card on batch 1 checkpoint');
  assert.equal(review1.batchNumber, 1);
  assert.ok(review1.stageTitle.includes('第 1 批附件待审定'));
  assert.equal(review1.files.length, 2, 'Should include only deliverable files, excluding helper_fetch.py');
  assert.ok(review1.keyPoints.length >= 3 && review1.keyPoints.length <= 5);
  assert.equal(review1.confirmLabel, '确认并继续下一批');
  assert.ok(review1.confirmPrompt.includes('第 2 批'));
  assert.ok(review1.revisePrefill.includes('微调'));

  // Batch 3 before final Word report
  const batch3Reply = [
    '第 3 批附件已完成并落盘，请老师审定以下核实要点，确认后我将综合导出正式 Word 调研报告与交接表：',
    '- 已整理校本实训条件与师资短板诊断，标明【待学校补充】的问卷样本数。',
    '- 提炼 6 大核心岗位能力项，可直接衔接阶段 2 培养目标与课程体系。',
    '- 建议在终稿中附带省厅标准统计表。'
  ].join('\n');
  const review3 = detectPhasedReview({
    content: batch3Reply,
    attachments: [{ fileId: 'f4', projectId: 'p1', name: 'attachments/C1-校本条件与问卷调研诊断.md', ext: 'MD' }]
  });
  assert.ok(review3);
  assert.equal(review3.batchNumber, 3);
  assert.equal(review3.confirmLabel, '确认并生成正式终稿');

  // Casual Q&A should NOT falsely trigger a phased review card
  const casual = detectPhasedReview({
    content: '职业本科教育强调高层次技术技能人才培养，实践教学学时一般占总学时 50% 以上。',
    attachments: []
  });
  assert.equal(casual, null);

  // v0.21.2: "请你审定 / 请你拍板" AND concise batch-file deliveries must trigger the A/B card reliably
  const reviewNi = detectPhasedReview({
    content: '第 2 批（B1–B3）附件已落盘，请你审定：\n- 产业基数 2,909 家规上企业。\n- 岗位群 3 类 9 岗。',
    attachments: [{ fileId: 'f5', projectId: 'p1', name: 'B1-区域产业发展与技术升级分析.md', ext: 'MD' }]
  });
  assert.ok(reviewNi, 'Should detect phased review card on 请你审定');
  assert.equal(reviewNi.batchNumber, 2);

  const reviewConciseFilesOnly = detectPhasedReview({
    content: '第 1 批核心要点如下，所有细节已保存在下方附件中：\n- 280402 走降级路径。\n- 本校实践占比 62.6%。',
    attachments: [{ fileId: 'f6', projectId: 'p1', name: 'A1-国家标准与专业简介对照.md', ext: 'MD' }]
  });
  assert.ok(reviewConciseFilesOnly, 'Should auto-trigger phased review card when A1-A3 batch files land cleanly');
  assert.equal(reviewConciseFilesOnly.batchNumber, 1);

  // Regression: recap mentioning earlier batch ("第 1 批已确认，第 2 批已补齐") and previewing next batch ("之后我推进第 3 批（实训条件对标与课程映射）")
  // must classify by highest deliverable batch (B=2) AND must NOT steal Batch 3's subtitle!
  const reviewBatch2WithRecap = detectPhasedReview({
    content: '第 1 批的 A1/A3 已由您确认；本轮补齐 A2 和 B1，第 2 批基础材料已全部补齐，请您审定：\n- 产业规模与岗位缺口已核实。\n请审定后点击下方按钮继续。之后我推进第 3 批（实训条件对标与课程映射）。',
    attachments: [
      { fileId: 'f7', projectId: 'p1', name: 'A2-国家与省市政策依据清单.md', ext: 'MD' },
      { fileId: 'f8', projectId: 'p1', name: 'B1-纺织服装产业与人才需求调研.md', ext: 'MD' }
    ]
  });
  assert.ok(reviewBatch2WithRecap);
  assert.equal(reviewBatch2WithRecap.batchNumber, 2, 'Batch 2 recap mentioning 第 1 批 must still advance to Batch 3');
  assert.ok(!reviewBatch2WithRecap.stageTitle.includes('实训条件对标'), `Batch 2 card must NOT steal Batch 3 subtitle, got: ${reviewBatch2WithRecap.stageTitle}`);
  assert.ok(reviewBatch2WithRecap.confirmPrompt.includes('第 3 批'));

  const reviewBatch3WithRecap = detectPhasedReview({
    content: '第 2 批已确认通过，目前缺少的第 3 批现已补齐并保存，请审定：\n- 校本条件与五件套调研工具已就绪。',
    attachments: [
      { fileId: 'f9', projectId: 'p1', name: 'C1-校本条件与问卷调研诊断.md', ext: 'MD' },
      { fileId: 'f10', projectId: 'p1', name: 'C2-下游人培能力项与课程建议清单.md', ext: 'MD' }
    ]
  });
  assert.ok(reviewBatch3WithRecap);
  assert.equal(reviewBatch3WithRecap.batchNumber, 3, 'Batch 3 recap mentioning 第 2 批 must advance to final Word report');
  assert.equal(reviewBatch3WithRecap.confirmLabel, '确认并生成正式终稿');
});

test('v19 Bot Collab UX #3 & #4: Structured delegation steps, single-step retry (channel & session), and preference learning loop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v19-bot-ux-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const bundle = createServer({ dataDir: tmpDir, repoRoot });
  const { app, appDb } = bundle;
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  const port = (srv.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Login as default admin
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;

    // 2. Register deterministic mock provider
    const provRes = await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Mock UX Provider',
        baseUrl: 'mock://teachcub-local',
        apiKey: 'mock-key',
        models: ['mock-teachcub'],
        isDefault: true
      })
    });
    assert.equal(provRes.status, 201);

    await fetch(`${baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ defaultModel: 'mock-teachcub', memoryEnabled: true })
    });

    // 3. Create project & bind to Telo Bot DM channel
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'v19协作体验测试项目', description: '验证断点续跑与偏好闭环' })
    });
    assert.equal(projRes.status, 201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    const chanListRes = await fetch(`${baseUrl}/api/channels`, { headers: { Cookie: cookie } });
    assert.equal(chanListRes.status, 200);
    const { channels } = (await chanListRes.json()) as { channels: Array<{ id: string; name: string }> };
    const teloChannel = channels.find((c) => c.name === 'Telo Bot') || channels[0]!;
    assert.ok(teloChannel);

    await fetch(`${baseUrl}/api/channels/${teloChannel.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ projectId: project.id })
    });

    // 4. Trigger a multi-bot delegation whose specialist step fails on first try
    const sendRes = await fetch(`${baseUrl}/api/channels/${teloChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '请安排专家推进 __DELEGATE_STEP_FAIL__' })
    });
    assert.equal(sendRes.status, 200);
    const sse = parseSse(await sendRes.text());
    const delEndEv = sse.find((e) => e.event === 'delegate_end');
    assert.ok(delEndEv, 'SSE should emit delegate_end on failure');
    assert.equal(delEndEv.data.status, 'error');
    assert.equal(delEndEv.data.retryable, true);
    assert.ok(delEndEv.data.stepId, 'delegate_end should carry structured stepId');

    // 5. Inspect structured steps via GET /api/channels/:id/steps
    const stepsRes = await fetch(`${baseUrl}/api/channels/${teloChannel.id}/steps`, {
      headers: { Cookie: cookie }
    });
    assert.equal(stepsRes.status, 200);
    const { steps } = (await stepsRes.json()) as {
      steps: Array<{
        stepId: string;
        targetBot: string;
        taskTitle: string;
        status: string;
        error?: string;
        retryable: boolean;
        retryCount: number;
      }>;
    };
    const failedStep = steps.find((s) => s.stepId === delEndEv.data.stepId);
    assert.ok(failedStep, 'Delegation step must be persisted in delegation_steps');
    assert.equal(failedStep.targetBot, 'teaching-expert');
    assert.equal(failedStep.status, 'failed');
    assert.equal(failedStep.retryable, true);
    assert.ok((failedStep.error || '').includes('临时超时'));
    assert.ok(failedStep.taskTitle.length > 0);

    // 6. Retry ONLY that failed specialist step via POST /api/channels/:id/retry-step
    const retryRes = await fetch(`${baseUrl}/api/channels/${teloChannel.id}/retry-step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ stepId: failedStep.stepId })
    });
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as {
      ok: boolean;
      step: { stepId: string; status: string; retryable: boolean; retryCount: number; compactSummary?: string };
      message?: { id: string; content: string; attachments?: Array<{ name: string }> };
      attachments?: Array<{ name: string }>;
    };
    assert.equal(retryBody.ok, true);
    assert.equal(retryBody.step.status, 'completed');
    assert.equal(retryBody.step.retryable, false);
    assert.equal(retryBody.step.retryCount, 1);
    assert.ok((retryBody.step.compactSummary || '').length > 0);
    assert.ok(retryBody.message?.content.includes('已完成单步重试'));
    assert.ok(
      (retryBody.attachments || []).some((a) => a.name.includes('A1-国标对照重试件.md')),
      'Retried specialist step should write and return its deliverable attachment'
    );

    // Original channel message's delegateTraces must be patched in place to done
    const msgsAfterRes = await fetch(`${baseUrl}/api/channels/${teloChannel.id}/messages`, {
      headers: { Cookie: cookie }
    });
    const { messages: chanMsgs } = (await msgsAfterRes.json()) as {
      messages: Array<{ id: string; delegateTraces?: Array<{ stepId?: string; status: string; retryable?: boolean }> }>;
    };
    const patchedTraces = chanMsgs
      .flatMap((m) => m.delegateTraces || [])
      .filter((t) => t.stepId === failedStep.stepId);
    assert.ok(patchedTraces.length >= 1);
    assert.ok(patchedTraces.every((t) => t.status === 'done' && t.retryable === false));

    // Retrying an already completed step returns 400; unknown step returns 404
    const repeatRetryRes = await fetch(`${baseUrl}/api/channels/${teloChannel.id}/retry-step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ stepId: failedStep.stepId })
    });
    assert.equal(repeatRetryRes.status, 400);

    const missingRetryRes = await fetch(`${baseUrl}/api/channels/${teloChannel.id}/retry-step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ stepId: 'dstep_not_found' })
    });
    assert.equal(missingRetryRes.status, 404);

    // 7. Verify Session single-step retry endpoint (POST /api/sessions/:id/retry-step)
    const sessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: '会话单步重试回归',
        mode: 'agent',
        permission: 'accept-edits',
        model: 'mock-teachcub'
      })
    });
    assert.equal(sessRes.status, 201);
    const { session } = (await sessRes.json()) as { session: { id: string } };

    const sessMsgRes = await fetch(`${baseUrl}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '@Telo Bot 请委派处理 __DELEGATE_STEP_FAIL__' })
    });
    assert.equal(sessMsgRes.status, 200);
    await sessMsgRes.text();

    const sessStepsRes = await fetch(`${baseUrl}/api/sessions/${session.id}/steps`, {
      headers: { Cookie: cookie }
    });
    assert.equal(sessStepsRes.status, 200);
    const { steps: sessSteps } = (await sessStepsRes.json()) as {
      steps: Array<{ stepId: string; status: string; retryable: boolean }>;
    };
    const sessFailedStep = sessSteps.find((s) => s.status === 'failed' && s.retryable);
    assert.ok(sessFailedStep, 'Session should also persist failed delegation step');

    const sessRetryRes = await fetch(`${baseUrl}/api/sessions/${session.id}/retry-step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ stepId: sessFailedStep.stepId })
    });
    assert.equal(sessRetryRes.status, 200);
    const sessRetryBody = (await sessRetryRes.json()) as {
      ok: boolean;
      step: { status: string; retryable: boolean; retryCount: number };
    };
    assert.equal(sessRetryBody.ok, true);
    assert.equal(sessRetryBody.step.status, 'completed');
    assert.equal(sessRetryBody.step.retryable, false);
    assert.equal(sessRetryBody.step.retryCount, 1);

    // 8. Post-delivery preference learning suggestion -> save -> dedup -> memoryEnabled guard
    const botsRes = await fetch(`${baseUrl}/api/bots`, { headers: { Cookie: cookie } });
    const { bots } = (await botsRes.json()) as { bots: Array<{ id: string; slug: string; name: string }> };
    const teachingBot = bots.find((b) => b.slug === 'teaching-expert');

    const suggestRes = await fetch(`${baseUrl}/api/memories/suggest-preference`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        userText: '请生成职业本科专业调研报告，附表优先按省厅 7 张表顺序排列',
        assistantText: '已完成调研报告终稿，附表已按省厅 7 张表顺序整理落盘，可直接导出审阅。',
        attachmentNames: ['职业本科专业调研报告.docx'],
        botId: teachingBot?.id ?? null,
        botName: teachingBot?.name ?? null
      })
    });
    assert.equal(suggestRes.status, 200);
    const suggestBody = (await suggestRes.json()) as {
      suggestion: { id: string; content: string; targetBotId?: string | null } | null;
      memoryEnabled: boolean;
    };
    assert.equal(suggestBody.memoryEnabled, true);
    assert.ok(suggestBody.suggestion, 'Should distill a concrete preference suggestion');
    assert.ok(suggestBody.suggestion.content.includes('省厅'));
    assert.ok(suggestBody.suggestion.content.includes('7'));

    // Pure function sanity check for non-deliverable casual prompt
    assert.equal(
      extractPreferenceSuggestion({
        userText: '你好',
        assistantText: '你好，有什么我可以帮你？',
        attachmentNames: []
      }),
      null
    );

    // Teacher clicks "记住" -> saves to user_memories + optional bot_notes (strictly user-isolated)
    const saveMemRes = await fetch(`${baseUrl}/api/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        content: suggestBody.suggestion.content,
        botId: teachingBot?.id ?? null,
        sourceSessionId: teloChannel.id
      })
    });
    assert.equal(saveMemRes.status, 201);
    const saveMemBody = (await saveMemRes.json()) as { memory: { id: string; content: string }; botNoteId?: string };
    assert.equal(saveMemBody.memory.content, suggestBody.suggestion.content);
    if (teachingBot) {
      assert.ok(saveMemBody.botNoteId, 'Saving with botId should mirror rule into private bot_notes');
    }

    // Re-asking suggestion for the same habit must deduplicate and return null
    const suggestAgainRes = await fetch(`${baseUrl}/api/memories/suggest-preference`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        userText: '请生成职业本科专业调研报告，附表优先按省厅 7 张表顺序排列',
        assistantText: '已完成调研报告终稿，附表已按省厅 7 张表顺序整理落盘，可直接导出审阅。',
        attachmentNames: ['职业本科专业调研报告.docx']
      })
    });
    const suggestAgainBody = (await suggestAgainRes.json()) as { suggestion: unknown };
    assert.equal(suggestAgainBody.suggestion, null, 'Already-remembered preference must not be suggested again');

    // When memoryEnabled is off, preference suggestion must be suppressed
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ memoryEnabled: false })
    });
    const disabledSuggestRes = await fetch(`${baseUrl}/api/memories/suggest-preference`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        userText: '请按 BOPPPS 结构写一份理实一体教案并融入课程思政',
        assistantText: '已生成课程教案并融入课程思政要点与考核标准，请审阅。',
        attachmentNames: ['课程教案.docx']
      })
    });
    const disabledSuggestBody = (await disabledSuggestRes.json()) as {
      suggestion: unknown;
      memoryEnabled: boolean;
    };
    assert.equal(disabledSuggestBody.memoryEnabled, false);
    assert.equal(disabledSuggestBody.suggestion, null);

    // v0.21.3: Routine batch confirmation ("确认继续") must NOT spam preference suggestions even with deliverable attachments
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ memoryEnabled: true })
    });
    const routineRes = await fetch(`${baseUrl}/api/memories/suggest-preference`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        userText: '第 1 批附件已审阅确认，请按当前口径继续推进第 2 批。',
        assistantText: '第 2 批 B1–B3 已全部落盘，请审定。',
        attachmentNames: ['B1-产业实数与集群分布.md', '职业本科专业调研报告.docx']
      })
    });
    const routineBody = (await routineRes.json()) as { suggestion: unknown };
    assert.equal(routineBody.suggestion, null, 'Routine confirm turn without explicit preference must not spam PreferenceLearningBar');

    // v0.21.2: Channel-mirror task traces ("[任务 · ...]") must NOT clutter GET /api/sessions sidebar,
    // while explicit user sessions remain visible and direct GET /api/sessions/:id still resolves.
    const nowIso = new Date().toISOString();
    const traceSessId = 'sess_channel_trace_test_01';
    const realSessId = 'sess_real_user_task_01';
    const adminRow = appDb.db.prepare("SELECT id, tenant_id FROM users WHERE username = 'admin' LIMIT 1").get() as {
      id: string;
      tenant_id: string;
    };
    appDb.db
      .prepare(
        `INSERT INTO chat_sessions (id, tenant_id, user_id, title, mode, permission, model, thinking_level, created_at, updated_at)
         VALUES (?, ?, ?, '[任务 · Telo Bot] 选择 A 确认继续', 'agent', 'accept-edits', 'deepseek-flash', 'default', ?, ?)`
      )
      .run(traceSessId, adminRow.tenant_id, adminRow.id, nowIso, nowIso);
    appDb.db
      .prepare(
        `INSERT INTO chat_sessions (id, tenant_id, user_id, title, mode, permission, model, thinking_level, created_at, updated_at)
         VALUES (?, ?, ?, '帮我做一节动画微课', 'agent', 'accept-edits', 'deepseek-flash', 'default', ?, ?)`
      )
      .run(realSessId, adminRow.tenant_id, adminRow.id, nowIso, nowIso);

    const listRes = await fetch(`${baseUrl}/api/sessions`, { headers: { Cookie: cookie } });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { sessions: Array<{ id: string; title: string }> };
    assert.ok(listBody.sessions.some((s) => s.id === realSessId), 'real user session must appear in /api/sessions');
    assert.ok(
      !listBody.sessions.some((s) => s.id === traceSessId),
      'channel trace [任务 · ...] must NOT pollute /api/sessions sidebar'
    );
    const directRes = await fetch(`${baseUrl}/api/sessions/${traceSessId}`, { headers: { Cookie: cookie } });
    assert.equal(directRes.status, 200, 'direct GET /api/sessions/:id must still resolve linked task trace');
  } finally {
    srv.close();
    bundle.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup race
    }
  }
});
