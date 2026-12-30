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
import { auditSurveyDocxBuffer } from './survey-bot-eval.js';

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

    // Verify microcourse-director skill compliance, 7 references, and shadowing over courseware-design
    const mcSkill = skills.find((s) => s.slug === 'microcourse-director');
    assert.ok(mcSkill, 'microcourse-director built-in skill must be discovered');
    const mcDetail = getSkillDetailForUser(appDb, user.tenantId, user.id, mcSkill.id);
    assert.ok(mcDetail && mcDetail.skillMd.length <= 1850, `microcourse-director SKILL.md must be <=1850 chars, got ${mcDetail?.skillMd.length}`);
    assert.ok(
      (mcDetail.references || []).includes('07-百张职教镜头配方卡两级索引.md'),
      'microcourse-director must expose 108-card two-level index reference'
    );
    const mcInjected = selectAutoInjectedSkills({
      appDb,
      tenantId: user.tenantId,
      userId: user.id,
      allEnabledSkills: skills,
      userContent: '帮我把这门服装人体工效学做成一节动画微课，顺便出一个 3 分钟高频错题快讲分镜'
    });
    const mcSlugs = mcInjected.skills.map((s) => s.slug);
    assert.ok(mcSlugs.includes('microcourse-director'), `expected microcourse-director in ${mcSlugs.join(',')}`);
    assert.ok(!mcSlugs.includes('courseware-design'), 'generic PPT courseware-design must be shadowed for microcourse tasks');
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

test('survey-bot V4 cross-major polish: multi-star preservation, <br> cell breaks, no double 图: prefix, S-code digest & PNG gate', async () => {
  const { dir, appDb, user } = createTempDb();
  const imgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v4-img-'));
  try {
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64'
    );
    fs.writeFileSync(path.join(imgDir, 'chart_demo.png'), tinyPng);

    const docxBuf = await buildProDocxBuffer({
      title: '职业本科专业人才需求调研报告',
      includeCover: true,
      includeToc: true,
      projectDir: imgDir,
      markdownBody: [
        '# 第一部分 调研分析',
        '数据缺口：**【待学校补充：系部实训设备台账】**。',
        '',
        '![图3-1-1 260102总学时结构图](chart_demo.png)',
        '',
        '表3-2-1 五大岗位群三级梯队表',
        '',
        '| 岗位群 | 高职专科对应岗位 | 职业本科核心对应岗位（*） | 应用型本科岗位 |',
        '| :--- | :--- | :--- | :--- |',
        '| 产线集成 | 机器人操作员 | 智能制造系统集成工程师*、工业机器人应用编程工程师* | 控制系统总工 |',
        '',
        '表3-2-2 OSTA 跨代编码表',
        '',
        '| 序号 | 2022大典编码<br>（旧码） | 职业名称 | 等级 |',
        '| :-: | :--- | :--- | :--- |',
        '| 1 | 6-31-07-03<br>（旧6-30-99-00） | 工业机器人系统操作员S | 四级–一级 |'
      ].join('\n')
    });

    const xml = readZipArchive(docxBuf).get('word/document.xml')?.toString('utf8') || '';
    const fullText = Array.from(xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g))
      .map((m) => m[1] || '')
      .join('');

    assert.ok(!fullText.includes('图：图3-1-1'), 'numbered figure alt must not get duplicate 图： prefix');
    assert.ok(fullText.includes('图3-1-1 260102总学时结构图'), 'figure caption text must be preserved');
    assert.ok(!/&lt;br|<br/i.test(fullText), 'cell <br> must convert to native Word break without leaking raw tag');
    assert.ok(
      fullText.includes('智能制造系统集成工程师*、工业机器人应用编程工程师*'),
      'multi-starred vocational bachelor roles must not be swallowed by italic regex'
    );
    assert.ok(xml.includes('w:fill="EFF6FF"'), 'horizontal 职业本科 comparison column must highlight in soft blue');
    assert.ok(xml.includes('B45309') && fullText.includes('【待学校补充：系部实训设备台账】'), 'bold-wrapped gap tag must still render in amber');
    const drawingPara = (xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || []).find((p) => p.includes('<w:drawing>')) || '';
    assert.ok(drawingPara.includes('<w:keepNext/>'), 'image paragraph with caption must bind via keepNext');

    // Digital occupation S-code & 待联网核验 preservation + non-stop on PNG intermediate
    const digest = buildCompactDelegationDigest({
      botName: '表格助手',
      content:
        '本批核验完成。' +
        '详细过程文字描述。'.repeat(65) +
        '\n- 数字职业：2-02-38-05S、6-31-07-03S。\n- 待联网核验：官网最新文件。',
      attachments: [{ fileId: 'p1', projectId: 'proj1', name: 'chart_demo.png', ext: 'PNG', sizeBytes: 1024 }],
      durationMs: 800,
      modelTier: 'fast',
      compact: true
    });
    assert.ok(digest.text.includes('6-31-07-03S'), 'digest must preserve OSTA digital S-suffix occupation codes');
    assert.ok(digest.text.includes('待联网核验'), 'digest must preserve 待联网核验 lines');
    assert.ok(!digest.text.includes('无需再转交其他助手'), 'PNG chart deliverable must not trigger premature stop hint');

    // PNG deliverable quality gate
    const sheetBot = getBotByIdOrSlug(appDb, user.tenantId, 'sheet-analyst')!;
    const pngGate = assessDelegationQuality({
      targetBot: sheetBot,
      taskText: '请生成 chart_demo.png 并落盘',
      doneMeans: '必须落盘 chart_demo.png',
      replyContent: '已完成分析。',
      attachments: [],
      validatorReport: '',
      toolErrorCount: 0,
      toolEvents: []
    });
    assert.equal(pngGate.passed, false, 'assessDelegationQuality must catch missing requested .png charts');
  } finally {
    appDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(imgDir, { recursive: true, force: true });
  }
});

test('survey-bot V5 upgrades: clickable Word ExternalHyperlink, 14-appendix pagination, and pendingNet/hyperlink/appendix audit', async () => {
  const md = [
    '# 第一部分 调研背景',
    '依据[教育部关键要素改革意见](http://www.moe.gov.cn/srcsite/A07/zcs_zhgg/202602/t20260212_1428773.html)及官网 https://www.osta.org.cn/ 核验。',
    '# 第二部分 调研基本情况',
    '校内私有数据留白：【待学校补充：系部实训台账】。',
    '# 第三部分 调研分析',
    '职业本科与高职专科三维定位区分及职业分类大典 6-05-01-01。',
    '# 第四部分 调研结论与人才培养转化路径',
    '总结与转化建议。',
    '# 附件 支撑材料',
    '## 附件 1：相关政策文件',
    '表A1-1 政策表',
    '| 序号 | 政策 | 网址 |',
    '| :-: | :--- | :--- |',
    '| 1 | 纺织数字化转型方案 | https://app.www.gov.cn/govdata/gov/202506/19/531246/article.html |',
    '## 附件 2：调研行业组织明细表',
    '中国服装协会 http://www.cnga.org.cn/'
  ].join('\n');

  const buf = await buildProDocxBuffer({
    title: '职业本科专业人才需求调研报告',
    includeCover: true,
    includeToc: true,
    markdownBody: md
  });
  const audit = auditSurveyDocxBuffer(buf, md);
  assert.equal(audit.pendingNetCount, 0, 'V5 live-web report must have zero 【待联网】 markers');
  assert.ok(
    audit.clickableHyperlinkCount >= 4,
    `Expected >=4 clickable Word ExternalHyperlinks in document.xml.rels, got ${audit.clickableHyperlinkCount}`
  );
  assert.equal(audit.appendixCount, 2, 'audit must accurately count numbered appendices');
  assert.equal(audit.rawMarkdownLeakCount, 0);
});

test('survey-bot V6 upgrades: native Word page-bottom footnotes, figure caption footnotes, zero prose raw URLs & anti-AI-jargon audit', async () => {
  const imgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v6-fn-img-'));
  try {
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    fs.writeFileSync(path.join(imgDir, 'chart_fn.png'), tinyPng);
    const md = [
      '# 第一部分 调研背景及目标',
      '',
      '2026 年 1–10 月，规模以上企业服装产量同比增长 2.54%[^1][^2]，山东拥有世界级纺织服装产业集群 2 个[^3]。',
      '',
      '**面向 `280402` 职业本科核心对应岗位（* 标出）与 `____` 人才需求**',
      '',
      '![图 3-1-1 2026年服装产量增速情况[^1]](chart_fn.png)',
      '',
      '# 第二部分 调研基本情况',
      '',
      '本次调研围绕行业发展、企业用人需求和同类院校专业建设开展，通过文献查阅、企业访谈和问卷调查收集依据【待学校补充：系部实地调研家数】。',
      '',
      '# 第三部分 调研分析',
      '',
      '职业本科与高职专科三维定位区分，对应职业分类大典 6-05-01-01。',
      '',
      '# 第四部分 调研结论与人才培养转化路径',
      '',
      '论证开设本专业及核心课程模块的合理性。',
      '',
      '# 附件 支撑材料',
      '',
      '## 附件 1：相关政策文件明细表',
      '',
      '表A1-1 政策与标准明细表',
      '',
      '| 序号 | 文件名称 | 来源网址 |',
      '| :-: | :--- | :--- |',
      '| 1 | 纺织工业数字化转型实施方案 | https://app.www.gov.cn/govdata/gov/202506/19/531246/article.html |',
      '',
      '[^1]: 数据来源：[国家统计局](https://www.stats.gov.cn/)（2026年1–10月规模以上工业运行数据）',
      '[^2]: 数据来源：[中国纺织工业联合会](http://www.cntac.org.cn/)（行业年度发展报告）',
      '[^3]: 数据来源：[山东省人民政府](http://www.shandong.gov.cn/)（全省现代轻工纺织产业集群布局文件）'
    ].join('\n');

    const buf = await buildProDocxBuffer({
      title: '职业本科专业人才需求调研报告',
      includeCover: true,
      includeToc: true,
      projectDir: imgDir,
      markdownBody: md
    });
    const audit = auditSurveyDocxBuffer(buf, md);
    assert.equal(audit.embeddedMediaCount, 1, 'image with [^1] footnote inside alt caption must still embed cleanly');
    assert.equal(audit.footnoteRefCount, 4, 'all 4 footnote references (including reused [^1] on image caption) must emit sequential native Word footnotes');
    assert.equal(audit.footnoteDefCount, 4, 'word/footnotes.xml must contain 4 matching footnote definitions');
    assert.equal(audit.rawFootnoteLeakCount, 0, 'zero raw [^n] markers may leak into Word body text');
    assert.equal(audit.rawMarkdownLeakCount, 0, 'nested bold + backticks + single star must never leak raw markdown or backticks');
    assert.equal(audit.inlineBareUrlInProseCount, 0, 'narrative prose must have zero exposed raw URLs');
    assert.equal(audit.aiMetaJargonCount, 0, 'formal report must have zero AI meta-jargon');
    assert.ok(audit.clickableHyperlinkCount >= 4, `expected >=4 clickable links across footnotes & appendix tables, got ${audit.clickableHyperlinkCount}`);
    const zCheck = readZipArchive(buf);
    const docXmlCheck = zCheck.get('word/document.xml')?.toString('utf8') || '';
    assert.ok(docXmlCheck.includes('<w:titlePg/>'), 'cover document must enable titlePage to hide header/footer on cover');
    assert.ok(docXmlCheck.includes('PAGEREF toc_sec_1'), 'TOC must include dynamic PAGEREF fields for real page numbers');
    assert.ok(docXmlCheck.includes('<w:vertAlign w:val="superscript"/>') && docXmlCheck.includes(',\u2060</w:t>'), 'adjacent footnotes must be separated by non-breaking superscript comma');
    const firstTblHeaderRow = docXmlCheck.match(/<w:tr\b[\s\S]*?<w:tblHeader\/>[\s\S]*?<\/w:tr>/)?.[0] || '';
    assert.ok(firstTblHeaderRow.includes('<w:keepNext/>'), 'table header row cells must set keepNext to prevent orphan headers and PDF row-drop bugs');
  } finally {
    fs.rmSync(imgDir, { recursive: true, force: true });
  }
});
