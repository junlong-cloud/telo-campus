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
  applyHarnessContextTransform,
  buildStructuredSystemPrompt,
  createAgentRun,
  findBalancedCompactionSplit,
  finishAgentRun,
  getHarnessObservabilitySummary,
  getTenantHarnessPolicy,
  HarnessGuard,
  HarnessHookRegistry,
  normalizeRequestForPrefixCache,
  PREFIX_CACHE_BOUNDARY_MARKER,
  pruneVerboseToolResults,
  saveTenantHarnessPolicy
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

  assert.equal(resolveBuiltinSkillTier('campus-bk-research'), 'campus-core');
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
  } finally {
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
