import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initDatabase } from './db.js';
import { buildCompactDelegationDigest, HarnessGuard } from './harness.js';
import { assessDelegationQuality, compactSkillGuideForPrompt, selectAutoInjectedSkills } from './bot-intelligence.js';
import { getBotByIdOrSlug } from './bots.js';
import { getSkillDetailForUser, listSkillsForUser } from './catalog.js';
import { buildProDocxBuffer } from './office-engine.js';
import { resolveDelegationModelId } from './pi-runtime.js';
import { readZipArchive } from './pptx-studio.js';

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
      'campus-bk-research reference 01 must be exposed'
    );
    assert.ok(
      (detail.references || []).includes('02-职业本科调研报告成稿与红队核验规范.md'),
      'campus-bk-research reference 02 must be exposed'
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

test('survey-bot V3 upgrades: fact-preserving digest, .md/.json quality gate, and GFM :-: Word table & gap styling', async () => {
  const { dir, appDb, user } = createTempDb();
  try {
    // 1. Fact-preserving compactReturn keeps critical docNos, codes, redlines, and pending markers
    const longVerbose = [
      '本批完成职业本科专业标准核查。',
      '背景过程详细记录与多源比对说明。'.repeat(90),
      '- 政策文号：教职成〔2026〕1号、教职成厅〔2021〕1号（双师≥50%、实践≥60%）。',
      '- 职业编码：OSTA 6-05-01-01 服装制版师，专业代码 280402。',
      '- 缺口：【待学校补充：本校近3年毕业生就业率台账】'
    ].join('\n');
    const digest = buildCompactDelegationDigest({
      botName: '教研专家',
      content: longVerbose,
      attachments: [{ fileId: 'f1', projectId: 'p1', name: 'A1-国家标准与专业简介对照.md', ext: 'MD', sizeBytes: 1200 }],
      durationMs: 1500,
      modelTier: 'fast',
      compact: true
    });
    assert.equal(digest.compacted, true);
    assert.ok(digest.text.length < longVerbose.length * 0.65);
    assert.ok(digest.text.includes('教职成〔2026〕1号'));
    assert.ok(digest.text.includes('6-05-01-01'));
    assert.ok(digest.text.includes('60%'));
    assert.ok(digest.text.includes('待学校补充'));

    // 2. .md / .json deliverables enforced by assessDelegationQuality
    const teachingBot = getBotByIdOrSlug(appDb, user.tenantId, 'teaching-expert')!;
    const gate = assessDelegationQuality({
      targetBot: teachingBot,
      taskText: '落盘 A1-国家标准与专业简介对照.md 与 stage1_summary.json',
      doneMeans: '必须落盘 A1-国家标准与专业简介对照.md 和 stage1_summary.json',
      replyContent: '口头整理如下。',
      attachments: [],
      validatorReport: '',
      toolErrorCount: 0,
      toolEvents: []
    });
    assert.equal(gate.passed, false);

    // 3. office-engine parses GFM single-hyphen :-: tables, appendix captions with keepNext, and amber gap tags
    const docxBuf = await buildProDocxBuffer({
      title: '职业本科专业人才需求调研报告',
      includeCover: true,
      includeToc: true,
      markdownBody: [
        '# 第一部分 调研背景',
        '正文包含【待联网核验：教育部官网】与【待学校补充：实训台账】。',
        '',
        '表A1-1 政策与标准台账',
        '',
        '| 序号 | 文件名称 | 文号 |',
        '| :-: | :--- | :-: |',
        '| 1 | 关键要素改革意见 | 教职成〔2026〕1号 |'
      ].join('\n')
    });
    const xml = readZipArchive(docxBuf).get('word/document.xml')?.toString('utf8') || '';
    assert.ok(xml.includes('<w:tbl>'), 'GFM :-: table must render as native Word table');
    assert.ok(xml.includes('<w:tblHeader/>'), 'native Word table must repeat header');
    assert.ok(!xml.includes('| :-: |'), 'raw separator must never leak into Word XML');
    assert.ok(xml.includes('<w:keepNext/>') && xml.includes('表A1-1'), 'appendix table caption must bind with keepNext');
    assert.ok(xml.includes('B45309') && xml.includes('待联网核验'), 'gap tag must be amber-styled');
  } finally {
    appDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
