import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { DEFAULT_TENANT_ID, initDatabase } from './db.js';
import { listExperts, listSkillsForUser, resolveBuiltinSkillTier, runRoleValidatorScript } from './catalog.js';
import {
  listRegisteredWorkspaceToolModules,
  registerWorkspaceToolModule
} from './tools/index.js';
import { getEditionPolicy } from './edition-policy.js';
import {
  analyzePromptBudget,
  applyHarnessContextTransform,
  auditPrefixCacheStability,
  buildStructuredSystemPrompt,
  checkToolExecutionPolicy,
  createAgentRun,
  detectPhantomDeliveryClaim,
  EPHEMERAL_TURN_CONTEXT_MARKER,
  findBalancedCompactionSplit,
  finishAgentRun,
  getHarnessObservabilitySummary,
  getTenantHarnessPolicy,
  guardBinaryValidatorInput,
  HarnessGuard,
  HarnessHookRegistry,
  injectEphemeralTurnContext,
  normalizeRequestForPrefixCache,
  PREFIX_CACHE_BOUNDARY_MARKER,
  pruneVerboseToolResults,
  saveTenantHarnessPolicy,
  SessionToolSpillStore,
  shouldSpillToolOutput
} from './harness/index.js';

test('Pillar 1 — DSH Prefix-Cache Stability: static system prefix stays byte-identical across turns when dynamic memory/KB/context mutate', () => {
  const turn1 = buildStructuredSystemPrompt({
    globalInstructions: '严格使用中文简体，输出结构化结论。',
    mode: 'agent',
    projectId: 'proj-1',
    hasKnowledgeBase: true,
    hasBrowserEngine: true,
    hasProjectScript: true,
    currentDateOverride: '2026-12-28（周一）',
    skillsSummary: '- campus-bk-research: 职业本科分步调研\n- talent-plan: 人才培养方案',
    projectContextSection: '项目口径卡 V1：服装工程技术 280402',
    memorySection: '用户偏好：喜欢先给结论再展开细节。',
    kbContextBlock: '知识库命中片段 #1：2025 职业本科实践学时 >=60%'
  });

  const turn2 = buildStructuredSystemPrompt({
    globalInstructions: '严格使用中文简体，输出结构化结论。',
    mode: 'agent',
    projectId: 'proj-1',
    hasKnowledgeBase: true,
    hasBrowserEngine: true,
    hasProjectScript: true,
    currentDateOverride: '2026-12-28（周一）',
    skillsSummary: '- campus-bk-research: 职业本科分步调研\n- talent-plan: 人才培养方案',
    projectContextSection: '项目口径卡 V2：新增潍坊 547 家规上企业实数',
    memorySection: '用户偏好：第二部分调研基本情况必须平实去 AI 味。',
    kbContextBlock: '知识库命中片段 #2：OSTA 服装制版师 6-05-01-01 四级直报'
  });

  assert.equal(turn1.staticPrefixHash, turn2.staticPrefixHash, 'static prefix hash must remain identical across turns');
  assert.equal(turn1.staticPrefix, turn2.staticPrefix, 'static prefix must be byte-identical for DeepSeek-flash KV prefix cache');
  assert.notEqual(turn1.dynamicSuffix, turn2.dynamicSuffix, 'dynamic suffix should reflect updated per-turn context');
  assert.ok(turn1.fullPrompt.includes(PREFIX_CACHE_BOUNDARY_MARKER));
  assert.ok(
    turn1.fullPrompt.indexOf(turn1.staticPrefix) < turn1.fullPrompt.indexOf(PREFIX_CACHE_BOUNDARY_MARKER),
    'static prefix must precede dynamic boundary'
  );
  assert.ok(
    turn1.fullPrompt.indexOf(PREFIX_CACHE_BOUNDARY_MARKER) < turn1.fullPrompt.indexOf('知识库命中片段 #1'),
    'dynamic KB context must follow cache boundary'
  );

  // Request envelope stabilizer sorts tools deterministically & applies DeepSeek thinking-off cleanly
  const payloadA = normalizeRequestForPrefixCache(
    {
      model: 'deepseek-flash',
      tools: [
        { type: 'function', function: { name: 'write_project_file' } },
        { type: 'function', function: { name: 'assemble_survey_report' } },
        { type: 'function', function: { name: 'read_project_file' } }
      ],
      reasoning_effort: 'medium'
    },
    { format: 'deepseek', isAnthropic: false, thinkingOff: true, stableToolOrder: true }
  ) as any;

  assert.deepEqual(
    payloadA.tools.map((t: any) => t.function.name),
    ['assemble_survey_report', 'read_project_file', 'write_project_file'],
    'tools array must be sorted canonically to avoid busting prefix cache'
  );
  assert.deepEqual(payloadA.thinking, { type: 'disabled' });
  assert.equal(payloadA.reasoning_effort, undefined);
});

test('Pillar 1 — DSH Tool-Result Pruning & Strict Tool-Call/Result Pairing on Multi-Tool Compaction', async () => {
  const verboseWeb = '国家统计局2026年规上服装运行公报详文。'.repeat(260); // ~4940 chars
  const msgs: AgentMessage[] = [
    { role: 'user', content: '启动 280402 服装工程技术调研', timestamp: 1 },
    // Parallel multi-tool turn 1 (old, should be pruned AND never split mid-pair!)
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc_1', name: 'fetch_webpage', arguments: { url: 'https://www.stats.gov.cn/' } },
        { type: 'toolCall', id: 'tc_2', name: 'fetch_webpage', arguments: { url: 'https://www.osta.org.cn/' } }
      ],
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-flash',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 2
    } as any,
    { role: 'toolResult', toolCallId: 'tc_1', toolName: 'fetch_webpage', content: [{ type: 'text', text: verboseWeb }], isError: false, timestamp: 3 } as any,
    { role: 'toolResult', toolCallId: 'tc_2', toolName: 'fetch_webpage', content: [{ type: 'text', text: verboseWeb }], isError: false, timestamp: 4 } as any,
    // Recent 3 tool turns (must remain verbatim!)
    ...Array.from({ length: 3 }, (_, i) => [
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: `tc_recent_${i}`, name: 'read_project_file', arguments: { name: `A${i + 1}.md` } }],
        api: 'openai-completions',
        provider: 'deepseek',
        model: 'deepseek-flash',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: 10 + i * 2
      } as any,
      {
        role: 'toolResult',
        toolCallId: `tc_recent_${i}`,
        toolName: 'read_project_file',
        content: [{ type: 'text', text: `近期附件原文 A${i + 1}: ` + '最新内容。'.repeat(250) }],
        isError: false,
        timestamp: 11 + i * 2
      } as any
    ]).flat()
  ];

  // 1. Pruner folds tc_1 & tc_2 (>1600 chars) while preserving the 3 recent toolResults verbatim
  const pruned = pruneVerboseToolResults(msgs, { keepRecentToolResults: 3, maxChars: 1600 });
  assert.equal(pruned.prunedCount, 2, 'must prune exactly the 2 old verbose tool outputs');
  assert.ok(pruned.savedChars > 8000, `expected >8000 chars saved by pruning, got ${pruned.savedChars}`);
  const recentLast = ((pruned.messages[pruned.messages.length - 1] as any).content[0].text as string);
  assert.ok(recentLast.startsWith('近期附件原文 A3:'), 'recent tool outputs must stay verbatim');

  // 2. Balanced split NEVER cuts inside a parallel multi-tool call turn
  const splitInsidePair = findBalancedCompactionSplit(msgs, 7); // lands right on tc_2 toolResult!
  assert.equal(splitInsidePair, 1, 'split must walk back to include assistant(tc_1,tc_2) together with its results');

  // 3. Full applyHarnessContextTransform runs pruning first and records guard stats
  const guard = new HarnessGuard({ contextCompactTriggerChars: 40_000 });
  const transformed = await applyHarnessContextTransform(msgs, guard, 128_000, {
    toolPruneEnabled: true,
    toolPruneKeepRecent: 3,
    toolPruneMaxChars: 1600
  });
  assert.equal(guard.toolPrunedCount, 2);
  assert.ok(guard.harnessEvents.includes('tool_results_pruned'));
  assert.equal(transformed.length, msgs.length, 'pruning reduced size below compact trigger so full compaction was avoided');
});

test('Pillar 1 — Extensible Hook Registry, Tenant Policy Persistence & Harness Observability Rollup', async () => {
  const hooks = new HarnessHookRegistry();
  const seenAfter: string[] = [];
  const unregister = hooks.register({
    name: 'test-policy-guard',
    beforeToolCall: ({ toolName }) => {
      if (toolName === 'forbidden_tool') return { block: true, reason: '被安全钩子拦截' };
    },
    afterToolCall: ({ toolName }) => {
      seenAfter.push(toolName);
    }
  });
  assert.deepEqual(hooks.listNames(), ['test-policy-guard']);
  const blocked = await hooks.runBeforeToolCall({ toolName: 'forbidden_tool', args: {}, sessionId: 's1' });
  assert.equal(blocked?.block, true);
  await hooks.runAfterToolCall({ toolName: 'read_project_file', args: {}, isError: false, sessionId: 's1' });
  assert.deepEqual(seenAfter, ['read_project_file']);
  unregister();
  assert.deepEqual(hooks.listNames(), []);

  // DB Policy & Observability Rollup (including DeepSeek-flash cache hit % calculation)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-harness-v020-'));
  const appDb = initDatabase({ dataDir: tmpDir });
  try {
    const savedPolicy = saveTenantHarnessPolicy(appDb, DEFAULT_TENANT_ID, {
      prefixCacheOptimization: true,
      toolPruneEnabled: true,
      toolPruneKeepRecent: 4,
      toolPruneMaxChars: 2000
    });
    assert.equal(savedPolicy.toolPruneKeepRecent, 4);
    assert.equal(getTenantHarnessPolicy(appDb, DEFAULT_TENANT_ID).toolPruneMaxChars, 2000);

    const run1 = createAgentRun(appDb, {
      tenantId: DEFAULT_TENANT_ID,
      userId: 'u1',
      botName: '教研专家',
      sourceType: 'channel',
      sourceId: 'chn:1',
      sourceTitle: '调研测试',
      taskPreview: '生成 A1 国标对照',
      model: 'deepseek-flash'
    });
    finishAgentRun(appDb, run1, {
      status: 'done',
      stepsCount: 4,
      promptTokens: 2000,
      completionTokens: 800,
      cacheReadTokens: 8000,
      cacheWriteTokens: 1000,
      durationMs: 3200,
      harnessEvents: ['tool_results_pruned', 'context_phase_compacted']
    });

    const summary = getHarnessObservabilitySummary(appDb, DEFAULT_TENANT_ID, 30);
    assert.equal(summary.totalRuns, 1);
    assert.equal(summary.successRatePct, 100);
    assert.equal(summary.cacheReadTokens, 8000);
    assert.equal(summary.prefixCacheHitPct, 80, '8000 / (2000 + 8000) = 80.0% prefix cache hit');
    assert.equal(summary.toolPruningEvents, 1);
    assert.equal(summary.compactionEvents, 1);
    assert.equal(summary.byModel[0]?.model, 'deepseek-flash');
    assert.equal(summary.policy.toolPruneKeepRecent, 4);
  } finally {
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pillar 2 — Pluggable Tool Registry & Campus Web Edition Policy Isolation', () => {
  const builtin = listRegisteredWorkspaceToolModules();
  assert.deepEqual(builtin, [
    'knowledge-tools',
    'interaction-tools',
    'file-tools',
    'office-tools',
    'microcourse-tools',
    'web-tools'
  ]);
  const unregister = registerWorkspaceToolModule({
    name: 'campus-academic-affairs-ext',
    build: () => []
  });
  assert.ok(listRegisteredWorkspaceToolModules().includes('campus-academic-affairs-ext'));
  unregister();
  assert.ok(!listRegisteredWorkspaceToolModules().includes('campus-academic-affairs-ext'));

  const policy = getEditionPolicy();
  assert.equal(policy.edition, 'campus-web');
  assert.equal(typeof policy.localShellEnabled, 'boolean');
  assert.equal(typeof policy.personalWechatEnabled, 'boolean');
});

test('Pillar 3 — Single-Track Skills (assets/roles retired), Skill Tiering & Migrated Validators', async () => {
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  assert.equal(fs.existsSync(path.join(repoRoot, 'assets', 'roles')), false, 'legacy assets/roles directory must be retired');
  assert.ok(fs.existsSync(path.join(repoRoot, 'assets', 'skills', 'talent-plan', 'scripts', 'check_plan.py')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'assets', 'skills', 'talent-plan', 'scripts', 'check_provincial_7tables.py')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'assets', 'skills', 'courseware-design', 'scripts', 'deck_check.py')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'assets', 'skills', 'instructional-design', 'scripts', 'lesson_check.py')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'assets', 'skills', 'material-review', 'scripts', 'review_check.py')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'assets', 'skills', 'microcourse-director', 'scripts', 'validate_storyboard.py')));

  assert.equal(resolveBuiltinSkillTier('campus-bk-research'), 'campus-core');
  assert.equal(resolveBuiltinSkillTier('microcourse-director'), 'campus-core');
  assert.equal(resolveBuiltinSkillTier('talent-plan'), 'campus-core');
  assert.equal(resolveBuiltinSkillTier('docx'), 'office-general');
  assert.equal(resolveBuiltinSkillTier('bid-rfp-breakdown'), 'extended');

  const experts = listExperts(repoRoot);
  assert.ok(experts.some((e) => e.validatorName === 'check_plan' && e.hasValidatorScript));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-p3-skills-'));
  const appDb = initDatabase({ dataDir: tmpDir, repoRoot });
  try {
    const admin = appDb.db.prepare('SELECT id, tenant_id FROM users LIMIT 1').get() as { id: string; tenant_id: string };
    const skills = listSkillsForUser(appDb, admin.tenant_id, admin.id);
    assert.ok(skills.length >= 70, `expected >=70 unified skills, got ${skills.length}`);
    assert.equal(skills[0]?.tier, 'campus-core', 'campus-core skills must sort ahead of office/extended skills');
    const badRes = await runRoleValidatorScript(repoRoot, 'check_plan', path.join(tmpDir, 'nonexistent.csv'), []);
    assert.ok(badRes.exitCode !== 0 && !badRes.output.includes('未找到离线校验脚本'), 'validator script must resolve from assets/skills');

    // Verify microcourse-director storyboard_check validator blocks lazy JSON and rejects non-JSON inputs
    const lazyPath = path.join(tmpDir, 'lazy_storyboard.json');
    fs.writeFileSync(
      lazyPath,
      JSON.stringify({
        courseMeta: { courseName: '测试课', topic: '测试', mode: 'quick_explainer' },
        shots: [
          {
            shotId: 'S01',
            stage: '抛题抓错因',
            durationSec: 20,
            visualParadigm: 'V1',
            narration: '今天我们来学习第一章。',
            screenText: '自由发挥加点动效',
            motionRecipe: { component: 'Card', enter: 'opacity_fade_basic', transitionOut: 'hard_cut_on_beat' },
            visualBeats: [],
            audio: { bgmMood: 'calm_analytical_low', sfx: [] },
            avatarMode: 'hidden'
          }
        ]
      }),
      'utf8'
    );
    const lazyRes = await runRoleValidatorScript(repoRoot, 'storyboard_check', lazyPath, ['--json']);
    assert.equal(lazyRes.exitCode, 1, 'storyboard_check must fail on lazy storyboard');
    assert.ok(lazyRes.output.includes('"passed": false'), 'storyboard_check JSON report must flag passed=false');
    const mp4Guard = guardBinaryValidatorInput('storyboard_check', path.join(tmpDir, 'demo.mp4'));
    assert.equal(mp4Guard.ok, false, 'storyboard_check must reject binary mp4 input');
    const jsonGuard = guardBinaryValidatorInput('storyboard_check', lazyPath);
    assert.equal(jsonGuard.ok, true, 'storyboard_check must accept json input');
  } finally {
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.20.1 — Instant Tool-Output Spill Store, Ephemeral Turn Context, Append-Only Cache Stability & Unified Execution Guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v0201-harness-'));
  try {
    // 1. Oversized tool output spill + lossless keyword/range lookup + session rehydration
    const store1 = new SessionToolSpillStore(tmpDir, 'sess_v0201');
    const hugeBody = Array.from({ length: 160 }, (_, i) =>
      i === 80
        ? '重点条目 81：服装工程技术（280402）2025 山东省公办本科招生计划 196 人'
        : `明细行 ${i + 1}：${'调研原始记录文本'.repeat(8)}`
    ).join('\n');
    assert.equal(shouldSpillToolOutput('search_knowledge_base', hugeBody), true);
    assert.equal(shouldSpillToolOutput('read_tool_spill', hugeBody), false);

    const spilled = store1.spill('search_knowledge_base', hugeBody);
    assert.equal(spilled.spillId, 'spill_01');
    assert.ok(spilled.stubText.includes('spill_01') && spilled.stubText.length < 900);

    // Reopen store across turn boundary — previous spill IDs remain readable!
    const store2 = new SessionToolSpillStore(tmpDir, 'sess_v0201');
    const kwHit = store2.read('spill_01', { keyword: '196 人' });
    assert.equal(kwHit.ok, true);
    assert.equal(kwHit.matchedLines, 1);
    assert.ok(kwHit.text.includes('81: 重点条目 81'));

    const invalid = store2.read('../etc/passwd');
    assert.equal(invalid.ok, false, 'path traversal spill IDs must be rejected');

    // 2. Ephemeral dynamic context injection attaches cleanly onto latest user message & never duplicates
    const baseMsgs: AgentMessage[] = [
      { role: 'user', content: '第一轮问题', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }], timestamp: 2 } as unknown as AgentMessage,
      { role: 'user', content: '第二轮问题', timestamp: 3 }
    ];
    const injected = injectEphemeralTurnContext(baseMsgs, '[出处：教职成1号文]\n动态检索内容');
    assert.equal(injected.length, 3, 'strict alternating user/assistant roles preserved');
    assert.equal((injected[0] as { content: string }).content, '第一轮问题');
    const latestUserContent = String((injected[2] as { content: string }).content);
    assert.ok(latestUserContent.includes(EPHEMERAL_TURN_CONTEXT_MARKER));
    assert.ok(latestUserContent.includes('第二轮问题'));
    // Idempotency
    assert.equal(injectEphemeralTurnContext(injected, '重复注入').length, 3);

    // 3. Append-only cache stability when spillStore + prefixCacheOptimization are active below compaction threshold
    const guard = new HarnessGuard();
    const multiStepMsgs: AgentMessage[] = [
      { role: 'user', content: '任务开始', timestamp: 1 },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'web_search', content: [{ type: 'text', text: 'A'.repeat(1200) }], isError: false, timestamp: 2 } as unknown as AgentMessage,
      { role: 'toolResult', toolCallId: 'c2', toolName: 'web_search', content: [{ type: 'text', text: 'B'.repeat(600) }], isError: false, timestamp: 3 } as unknown as AgentMessage,
      { role: 'toolResult', toolCallId: 'c3', toolName: 'web_search', content: [{ type: 'text', text: 'C'.repeat(600) }], isError: false, timestamp: 4 } as unknown as AgentMessage,
      { role: 'toolResult', toolCallId: 'c4', toolName: 'web_search', content: [{ type: 'text', text: 'D'.repeat(600) }], isError: false, timestamp: 5 } as unknown as AgentMessage,
      { role: 'toolResult', toolCallId: 'c5', toolName: 'web_search', content: [{ type: 'text', text: 'E'.repeat(600) }], isError: false, timestamp: 6 } as unknown as AgentMessage
    ];
    const transformed = await applyHarnessContextTransform(
      multiStepMsgs,
      guard,
      128_000,
      { prefixCacheOptimization: true, toolPruneEnabled: true, toolPruneKeepRecent: 4, toolPruneMaxChars: 420 },
      { spillStore: store2, dynamicTurnContext: '当轮动态上下文' }
    );
    // c1 is NOT retroactively rewritten below compaction pressure -> append-only KV cache stays intact!
    assert.equal(guard.toolPrunedCount, 0);
    const budget = analyzePromptBudget({
      staticSystemPrompt: '静态系统提示词',
      dynamicTurnContext: '当轮动态上下文',
      tools: [{ name: 'read_tool_spill' }],
      messages: transformed
    });
    assert.equal(budget.warnings.length, 0);

    // 4. Cache drift audit detects both clean stability and unexpected mid-history mutations
    const cleanAudit = auditPrefixCacheStability(
      { tools: [{ name: 'a' }], systemPrompt: 'STATIC', messages: baseMsgs.slice(0, 2) },
      { tools: [{ name: 'a' }], systemPrompt: 'STATIC', messages: injected }
    );
    assert.equal(cleanAudit.stable, true);
    assert.equal(cleanAudit.sharedHistoryMessagesChecked, 2);

    const mutated = [...injected];
    mutated[0] = { role: 'user', content: '被篡改的第一轮问题', timestamp: 1 };
    const driftAudit = auditPrefixCacheStability(
      { tools: [{ name: 'a' }], systemPrompt: 'STATIC', messages: baseMsgs.slice(0, 2) },
      { tools: [{ name: 'a' }], systemPrompt: 'STATIC', messages: mutated }
    );
    assert.equal(driftAudit.stable, false);
    assert.ok(driftAudit.firstDivergence?.includes('messages[0]'));

    // 5. Unified execution policy guard
    const exposed = new Set(['read_project_file', 'write_project_file']);
    const writes = new Set(['write_project_file']);
    assert.ok(checkToolExecutionPolicy({ toolName: 'delete_all', exposedToolNames: exposed, mode: 'agent', writeTools: writes })?.block);
    assert.ok(checkToolExecutionPolicy({ toolName: 'write_project_file', exposedToolNames: exposed, mode: 'plan', writeTools: writes })?.block);
    assert.equal(checkToolExecutionPolicy({ toolName: 'write_project_file', exposedToolNames: exposed, mode: 'agent', writeTools: writes }), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.21.2 Harness live-run fixes: spill deduplication, hardened phantom-delivery guard, delivery-write grace & rework turns', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v0212-harness-'));
  try {
    // 1. Spill deduplication prevents O(N^2) duplicate spill files & keeps spillId byte-identical
    const store = new SessionToolSpillStore(tmpDir, 'sess_dedup');
    const huge = '政策依据条目正文\n'.repeat(600);
    const first = store.spill('read_project_file', huge, undefined, 'tc_same_01');
    const second = store.spill('read_project_file', huge, undefined, 'tc_same_01');
    const thirdByContent = store.spill('read_project_file', huge);
    assert.equal(first.spillId, 'spill_01');
    assert.equal(second.spillId, 'spill_01', 'same toolCallId must reuse exact spill_01');
    assert.equal(second.stubText, first.stubText, 'stubText must stay byte-identical for KV prefix cache');
    assert.equal(thirdByContent.spillId, 'spill_01', 'identical content must also deduplicate');
    assert.equal(store.list().length, 1, 'must write exactly 1 spill file to disk, never duplicates');

    // 2. Hardened phantom-delivery guard catches forged system receipt, fake .md/.json saves, and coordinator roleplay
    const forgedReceipt = detectPhantomDeliveryClaim({
      bot: { roleType: 'coordinator' } as any,
      replyContent: '第 3 批（C1–C2）两份附件已全部保存到项目目录。\n[系统回执·本轮实际已调用工具：delegate_to_bot(已完成)]',
      toolEvents: [],
      attachments: []
    });
    assert.ok(forgedReceipt?.includes('系统回执'), 'must block model-forged system tool receipts');

    const fakeMdSave = detectPhantomDeliveryClaim({
      bot: { roleType: 'specialist' } as any,
      replyContent: '| C1-实训条件对标与完整问卷底稿.md | 23,925 B | ✅ 已保存（7 节）|',
      toolEvents: [],
      attachments: []
    });
    assert.ok(fakeMdSave?.includes('.md'), 'must block fake .md/.json save claims with 0 write tool calls');

    const fakeCoordRoleplay = detectPhantomDeliveryClaim({
      bot: { roleType: 'coordinator' } as any,
      replyContent: '现在并行派发 C1 和 C2，两位助手都报告已写入文件，全部保存到项目目录。',
      toolEvents: [],
      attachments: []
    });
    assert.ok(fakeCoordRoleplay?.includes('delegate_to_bot'), 'must block coordinator delegation roleplay');

    // 3. Delivery-write grace + remaining-turns warning + rework bonus turns
    const guard = new HarnessGuard({ maxTurns: 12 });
    guard.turnsUsed = 10;
    const warn = guard.getRemainingTurnsWarning('read_project_file');
    assert.ok(warn && warn.includes('仅剩 2 步'), 'must warn when <=3 turns remain on non-write tools');
    assert.equal(guard.getRemainingTurnsWarning('write_project_file'), null, 'no redundant warning on write tools');

    guard.turnsUsed = 12;
    assert.ok(guard.checkBeforeTool('read_project_file')?.block, 'read tools must still be blocked at maxTurns');
    assert.equal(guard.checkBeforeTool('write_project_file'), null, 'write_project_file gets delivery grace #1');
    assert.equal(guard.checkBeforeTool('assemble_survey_report'), null, 'assemble_survey_report gets delivery grace #2');
    assert.equal(guard.checkBeforeTool('export_office_document'), null, 'export_office_document gets delivery grace #3');
    assert.ok(guard.checkBeforeTool('write_project_file')?.block, 'delivery grace is strictly capped at 3 calls');

    guard.grantReworkGraceTurns(6);
    assert.ok(guard.config.maxTurns >= 18, 'rework grace must expand maxTurns past turnsUsed');
    assert.equal(guard.checkBeforeTool('read_project_file'), null, 'rework run is unblocked after grantReworkGraceTurns');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
