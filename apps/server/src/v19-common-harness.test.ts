import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initDatabase } from './db.js';
import { buildCompactDelegationDigest, HarnessGuard } from './harness.js';
import { compactSkillGuideForPrompt, selectAutoInjectedSkills } from './bot-intelligence.js';
import { getSkillDetailForUser, listSkillsForUser } from './catalog.js';
import { resolveDelegationModelId } from './pi-runtime.js';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v19-common-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const appDb = initDatabase({ repoRoot, dataDir: dir });
  const user = appDb.db
    .prepare('SELECT id, tenant_id as tenantId FROM users LIMIT 1')
    .get() as { id: string; tenantId: string };
  return { dir, appDb, user };
}

test('HarnessGuard supports maxTurns up to 48 and resets phase budget cleanly on checkpoint', () => {
  const guard = new HarnessGuard({ maxTurns: 60, timeoutMs: 60_000 });
  assert.equal(guard.config.maxTurns, 48, 'maxTurns ceiling should clamp to 48');

  const stagedGuard = new HarnessGuard({ maxTurns: 24, timeoutMs: 60_000 });
  stagedGuard.turnsUsed = 22;
  stagedGuard.highWatermarkNotified = true;
  stagedGuard.phaseBoundaryPending = true;

  stagedGuard.resetPhaseBudget('batch_1_confirmed', 10);
  assert.equal(stagedGuard.phaseResets, 1);
  assert.equal(stagedGuard.highWatermarkNotified, false);
  assert.equal(stagedGuard.phaseBoundaryPending, false);
  assert.equal(stagedGuard.config.maxTurns, 32, 'should extend turn headroom after checkpoint');
  assert.ok(stagedGuard.harnessEvents.includes('phase_reset:batch_1_confirmed'));
  assert.ok(stagedGuard.getElapsedActiveMs() < 5_000);
});

test('buildCompactDelegationDigest compacts verbose outputs while preserving pending items and deliverables', () => {
  const verbose = [
    '这里是第一批专业调研的详细分析正文。'.repeat(60),
    '待补充：学校近三年毕业生就业对口率数据尚未提供。',
    '请确认：专业方向优先聚焦数字服装制造还是智能打版。'
  ].join('\n');

  const compactRes = buildCompactDelegationDigest({
    botName: '教研专家',
    content: verbose,
    attachments: [{ fileId: 'f1', projectId: 'p1', name: 'A1-国家标准对照.md', ext: 'MD', sizeBytes: 2048 }],
    channelId: 'chn-1',
    channelName: '教研专家',
    channelKind: 'dm',
    durationMs: 3200,
    modelUsed: 'deepseek-flash',
    modelTier: 'fast'
  });

  assert.equal(compactRes.compacted, true);
  assert.ok(compactRes.text.length < verbose.length);
  assert.ok(compactRes.text.includes('核心结论摘要'));
  assert.ok(compactRes.text.includes('待补充：学校近三年毕业生就业对口率数据尚未提供'));
  assert.ok(compactRes.text.includes('A1-国家标准对照.md'));
  assert.ok(compactRes.text.includes('轻量快速档'));

  const verbatimRes = buildCompactDelegationDigest({
    botName: '教研专家',
    content: verbose,
    attachments: [],
    durationMs: 1200,
    compact: false
  });
  assert.equal(verbatimRes.compacted, false);
  assert.ok(verbatimRes.text.includes(verbose));
});

test('resolveDelegationModelId routes fast tier to configured auxiliary model with valid provider', () => {
  const { dir, appDb, user } = createTempDb();
  try {
    const now = new Date().toISOString();
    appDb.db
      .prepare(
        `INSERT INTO model_providers (id, tenant_id, user_id, name, base_url, api_key_enc, models_json, is_default, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?)`
      )
      .run(
        'mp-test-tier',
        user.tenantId,
        user.id,
        'TestProvider',
        'https://example.com/v1',
        appDb.secretBox.encrypt('sk-test'),
        JSON.stringify(['main-strong-model', 'fast-draft-model']),
        now
      );

    appDb.db
      .prepare(
        `INSERT INTO user_settings (user_id, tenant_id, settings_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`
      )
      .run(user.id, user.tenantId, JSON.stringify({ enhancePromptModel: 'fast-draft-model' }), now);

    assert.equal(
      resolveDelegationModelId(appDb, user, 'bot-custom-model', 'main-strong-model', 'fast'),
      'fast-draft-model'
    );
    assert.equal(
      resolveDelegationModelId(appDb, user, 'bot-custom-model', 'main-strong-model', 'strong'),
      'main-strong-model'
    );
    assert.equal(
      resolveDelegationModelId(appDb, user, 'bot-custom-model', 'main-strong-model', 'default'),
      'bot-custom-model'
    );
  } finally {
    appDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('campus-bk-research skill passes strict length check, auto-triggers cleanly, and shadows generic talent-plan', () => {
  const { dir, appDb, user } = createTempDb();
  try {
    const skills = listSkillsForUser(appDb, user.tenantId, user.id);
    const campusSkill = skills.find((s) => s.slug === 'campus-bk-research');
    assert.ok(campusSkill, 'campus-bk-research built-in skill must be discovered');

    const detail = getSkillDetailForUser(appDb, user.tenantId, user.id, campusSkill.id);
    assert.ok(detail, 'campus-bk-research detail must load');
    assert.ok(
      detail.skillMd.length <= 1850,
      `campus-bk-research SKILL.md must be <= 1850 chars, got ${detail.skillMd.length}`
    );
    assert.ok(
      (detail.references || []).includes('01-三批附件分步调研规程.md'),
      'campus-bk-research reference must be exposed'
    );

    const longGuide = '# 自定义规范\n' + '规则说明条目。'.repeat(450);
    assert.ok(
      compactSkillGuideForPrompt(longGuide).length >= 3000,
      'compactSkillGuideForPrompt default cap should allow >=3000 chars without premature clipping'
    );

    const injected = selectAutoInjectedSkills({
      appDb,
      tenantId: user.tenantId,
      userId: user.id,
      allEnabledSkills: skills,
      userContent: '帮我做职业本科服装工程技术专业调研报告，按分批出调研附件的方式推进，后续衔接人培方案'
    });
    const slugs = injected.skills.map((s) => s.slug);
    assert.ok(slugs.includes('campus-bk-research'), `expected campus-bk-research in ${slugs.join(',')}`);
    assert.ok(!slugs.includes('talent-plan'), 'generic talent-plan should be shadowed by campus-bk-research');
  } finally {
    appDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
