import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initDatabase } from './db.js';
import {
  buildSafeUpsertSql,
  createMysqlAdapter,
  mirrorCampusRowToMysql,
  parseMysqlSchemaTableNames,
  parseMysqlSslMode,
  readMysqlConfigFromEnv,
  resolveMysqlSchemaPath,
  splitMysqlStatements
} from './db/mysql-adapter.js';
import { createCampusMysqlRepository } from './db/campus-mysql-repo.js';
import {
  checkTokenQuotaForUser,
  getPeriodUsedTokens,
  recordTokenUsageLedger,
  releaseTokenQuotaReservation,
  reserveTokenQuotaForUser,
  settleTokenQuotaReservation,
  upsertDepartment,
  upsertMajor,
  upsertTokenQuotaPolicy
} from './campus-org.js';
import { buildProDocxBuffer, buildProDocxWithQa } from './office-engine.js';
import { buildPptxBuffer, buildPptxWithQa, buildZipArchive, readZipArchive } from './pptx-studio.js';
import {
  autoRepairPptxBuffer,
  formatDeliverableQaNotice,
  inspectAndAutoRepairDeliverable,
  inspectDeliverableBuffer
} from './deliverable-visual-qa.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

// ============================================================================
// 1. MySQL 8.0 / Dameng DDL Hygiene, Statement Splitter & Adapter Unit Tests
// ============================================================================

test('schema.mysql.sql is MySQL 8.0 / Dameng clean with zero deprecated integer display widths', () => {
  const schemaPath = resolveMysqlSchemaPath(REPO_ROOT);
  const sql = fs.readFileSync(schemaPath, 'utf8');

  assert.match(sql, /SET\s+NAMES\s+utf8mb4/i, 'Schema should explicitly set utf8mb4 connection charset');
  assert.ok(!/\bTINYINT\s*\(\s*1\s*\)/i.test(sql), 'Must not use deprecated TINYINT(1) display width (MySQL 8.0 warning 1681)');
  assert.ok(!/\bINT\s*\(\s*\d+\s*\)/i.test(sql), 'Must not use deprecated INT(n) display width');
  assert.ok(!/\bAUTOINCREMENT\b|USING\s+fts5|\bPRAGMA\b/i.test(sql), 'Must not contain SQLite-only syntax');

  const tables = parseMysqlSchemaTableNames(sql);
  for (const required of [
    'tenants',
    'users',
    'projects',
    'project_handoffs',
    'chat_sessions',
    'chat_messages',
    'org_departments',
    'org_majors',
    'org_group_members',
    'campus_tasks',
    'campus_task_logs',
    'token_quota_policies',
    'token_usage_ledger',
    'token_quota_reservations',
    'campus_resource_grants',
    'ai_audit_logs',
    'delegation_steps',
    'sso_consumed_tokens'
  ]) {
    assert.ok(tables.includes(required), `Missing required table: ${required}`);
  }
  assert.ok(tables.length >= 39, `Expected >= 39 production tables, got ${tables.length}`);
  assert.match(sql, /UNIQUE\s+KEY\s+uq_campus_task_logs_seq\s*\(\s*task_id\s*,\s*seq\s*\)/i);
  assert.match(sql, /KEY\s+idx_token_ledger_major_time/i);
  assert.match(sql, /KEY\s+idx_token_ledger_task/i);
});

test('splitMysqlStatements handles comments and quoted semicolons safely; buildSafeUpsertSql avoids deprecated VALUES()', () => {
  const sampleSql = `
    -- Header comment with ; semicolon
    SET NAMES utf8mb4;
    /* Block comment;
       spanning lines */
    CREATE TABLE IF NOT EXISTS demo_t (
      id VARCHAR(64) PRIMARY KEY,
      note VARCHAR(128) NOT NULL DEFAULT 'a;b--c'
    );
  `;
  const stmts = splitMysqlStatements(sampleSql);
  assert.equal(stmts.length, 2);
  assert.equal(stmts[0], 'SET NAMES utf8mb4');
  assert.ok(stmts[1]!.includes("DEFAULT 'a;b--c'"), 'Quoted semicolon inside string literal must be preserved');

  const built = buildSafeUpsertSql('org_departments', {
    id: 'dept-1',
    tenant_id: 'tenant-default',
    code: 'D01',
    name: '智能制造学院',
    sort_order: 1,
    created_at: '2026-12-24T00:00:00.000Z'
  });
  assert.ok(built);
  assert.ok(!/\bVALUES\s*\(/i.test(built.sql.split('ON DUPLICATE KEY UPDATE')[1] || ''), 'Must not use deprecated VALUES(col)');
  assert.match(built.sql, /ON DUPLICATE KEY UPDATE\s+`tenant_id`\s*=\s*\?/);
  assert.equal(built.params.length, 6 + 5);

  assert.throws(() => buildSafeUpsertSql('evil_table', { id: '1' }), /Unsupported MySQL mirror table/);
});

test('readMysqlConfigFromEnv handles caching_sha2_password allowPublicKeyRetrieval & MYSQL_SSL defaults cleanly', () => {
  const keys = ['MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_SSL', 'MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL', 'MYSQL_POOL_LIMIT'];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];

  try {
    process.env.MYSQL_HOST = '127.0.0.1';
    process.env.MYSQL_PORT = '33079';
    delete process.env.MYSQL_SSL;
    delete process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL;
    const cfgDefault = readMysqlConfigFromEnv();
    assert.ok(cfgDefault);
    assert.equal(cfgDefault.sslMode, 'disabled');
    assert.equal(cfgDefault.allowPublicKeyRetrieval, true, 'Non-TLS MySQL 8.0 should default allowPublicKeyRetrieval=true');

    process.env.MYSQL_SSL = 'required';
    const cfgSsl = readMysqlConfigFromEnv();
    assert.ok(cfgSsl);
    assert.equal(cfgSsl.sslMode, 'required');
    assert.equal(cfgSsl.allowPublicKeyRetrieval, false, 'TLS mode should default allowPublicKeyRetrieval=false');

    process.env.MYSQL_SSL = 'skip-verify';
    process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL = 'true';
    const cfgSkip = readMysqlConfigFromEnv();
    assert.equal(cfgSkip?.sslMode, 'skip-verify');
    assert.equal(cfgSkip?.allowPublicKeyRetrieval, true);
    assert.equal(parseMysqlSslMode('false'), 'disabled');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ============================================================================
// 2. SQLite Atomic Quota Reservation, Idempotent Settlement & Zero-Config Compat
// ============================================================================

test('SQLite zero-config mode enforces atomic quota reservation without race leaks and settles idempotently', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-quota-tx-'));
  const appDb = initDatabase({ dataDir, repoRoot: REPO_ROOT });
  try {
    assert.equal(appDb.dbDriver, 'sqlite');
    assert.equal(appDb.mysqlPool, null);
    assert.equal(appDb.mysqlRepo, null);

    const admin = appDb.db
      .prepare("SELECT id, tenant_id, role FROM users WHERE username = 'admin' LIMIT 1")
      .get() as { id: string; tenant_id: string; role: 'admin' | 'teacher' | 'student' };
    const userRef = { id: admin.id, tenantId: admin.tenant_id, role: admin.role };

    upsertTokenQuotaPolicy(appDb, admin.tenant_id, '系统管理员', {
      scopeType: 'user',
      scopeId: admin.id,
      period: 'daily',
      tokenLimit: 1000,
      warnRatio: 0.8,
      enabled: true
    });

    // Reserve 400 + 400 = 800 <= 1000 (allowed); 3rd 400 -> 1200 > 1000 (blocked!)
    const r1 = reserveTokenQuotaForUser(appDb, userRef, { estimatedTokens: 400, source: 'api_task' });
    const r2 = reserveTokenQuotaForUser(appDb, userRef, { estimatedTokens: 400, source: 'api_task' });
    const r3 = reserveTokenQuotaForUser(appDb, userRef, { estimatedTokens: 400, source: 'api_task' });
    assert.equal(r1.allowed, true);
    assert.ok(r1.reservationId);
    assert.equal(r2.allowed, true);
    assert.ok(r2.reservationId);
    assert.equal(r3.allowed, false, '3rd concurrent reservation must be blocked before any request completes');
    assert.equal(r3.usedTokens, 800);

    // Release r2 -> frees 400 tokens immediately
    assert.equal(releaseTokenQuotaReservation(appDb, r2.reservationId), true);
    const r4 = reserveTokenQuotaForUser(appDb, userRef, { estimatedTokens: 400, source: 'api_task' });
    assert.equal(r4.allowed, true);

    // Settle r1 TWICE -> must be idempotent (no double ledger charge)
    const led1 = settleTokenQuotaReservation(appDb, r1.reservationId, {
      tenantId: admin.tenant_id,
      userId: admin.id,
      source: 'api_task',
      model: 'deepseek-flash',
      promptTokens: 300,
      completionTokens: 200
    });
    const led1Dup = settleTokenQuotaReservation(appDb, r1.reservationId, {
      tenantId: admin.tenant_id,
      userId: admin.id,
      source: 'api_task',
      model: 'deepseek-flash',
      promptTokens: 300,
      completionTokens: 200
    });
    assert.equal(led1.id, led1Dup.id);
    assert.equal(getPeriodUsedTokens(appDb, admin.tenant_id, 'user', admin.id, 'daily'), 500);

    // Settle r4 with 500 tokens -> total = 1000 -> checkTokenQuotaForUser now blocks
    settleTokenQuotaReservation(appDb, r4.reservationId, {
      tenantId: admin.tenant_id,
      userId: admin.id,
      source: 'api_task',
      model: 'deepseek-flash',
      promptTokens: 250,
      completionTokens: 250
    });
    const checkAfter = checkTokenQuotaForUser(appDb, userRef);
    assert.equal(checkAfter.allowed, false);
    assert.equal(checkAfter.usedTokens, 1000);
  } finally {
    appDb.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Office Pre-Delivery Visual & Structural QA + Auto-Repair Tests
// ============================================================================

test('Word (.docx) QA passes clean deliverables, catches all structural/layout defects, and auto-repairs safely', async () => {
  // 3.1 Clean DOCX via buildProDocxWithQa (including H5 heading & cover with empty body guard)
  const cleanResult = await buildProDocxWithQa({
    title: '2026年职业本科人才培养方案调研报告',
    subtitle: '服装工程技术专业（280402）',
    organization: '山东科技职业学院教研室',
    includeCover: true,
    fileName: '调研报告.docx',
    markdownBody: [
      '# 一、行业调研背景',
      '本报告围绕智能制造与服装数字化转型开展系统调研，覆盖 18 家标杆企业。',
      '##### 细项核对说明',
      '| 指标项 | 基准值 | 目标值 |',
      '| --- | ---: | ---: |',
      '| 实践教学占比 | 50% | 55% |',
      '| 双师型教师比例 | 62% | 75% |',
      '',
      '调研数据来源均经过教研室二次交叉核验，结论可靠。'
    ].join('\n')
  });
  assert.equal(cleanResult.qaReport.passed, true, cleanResult.qaReport.summary);
  assert.equal(cleanResult.qaReport.errorCount, 0);
  assert.equal(cleanResult.qaReport.stats.hasHeader, true);
  assert.equal(cleanResult.qaReport.stats.hasFooter, true);
  assert.equal(cleanResult.qaReport.stats.markdownResidueCount, 0, 'H5 heading and markdown must be cleanly rendered');

  // 3.2 Cover with empty body should NOT produce a trailing blank page after our fix
  const coverOnlyBuf = await buildProDocxBuffer({
    title: '仅封面校验文档',
    includeCover: true,
    markdownBody: ''
  });
  const coverReport = await inspectDeliverableBuffer(coverOnlyBuf, { format: 'docx', enableVisualRender: false });
  assert.ok(
    !coverReport.issues.some((i) => i.code === 'DOCX_TRAILING_BLANK_PAGE'),
    'Cover-only doc should not emit trailing blank page break'
  );

  // 3.3 Inject real defects into a valid .docx ZIP and verify Layer A detects ALL of them
  const baseBuf = await buildProDocxBuffer({
    title: '缺陷注入测试文档',
    markdownBody: '# 第一章\n正常正文段落内容用于基线构建。\n\n| 列A | 列B |\n| --- | --- |\n| 数值1 | 数值2 |'
  });
  const entries = readZipArchive(baseBuf);
  let docXml = entries.get('word/document.xml')!.toString('utf8');
  let relsXml = entries.get('word/_rels/document.xml.rels')!.toString('utf8');

  // Inject: (a) overflowing table width (14000 > 9026), (b) CJK run without eastAsia font,
  // (c) raw Markdown residue **粗体** & `code`, (d) {{PLACEHOLDER}}, (e) dangling blip rId999,
  // (f) 0-byte image media/zero.png, (g) unclosed bracket truncation + trailing blank page break
  docXml = docXml
    .replace(/<w:tblW\b[^>]*\/>/i, '<w:tblW w:w="14000" w:type="dxa"/>')
    .replace(/<w:gridCol\b[^>]*w:w="\d+"[^>]*\/>/gi, '<w:gridCol w:w="7000"/>')
    .replace(
      '</w:body>',
      [
        '<w:p><w:r><w:t>这段中文缺少东亚字体且残留 **未渲染粗体** 和 `inline_code` 以及 {{SCHOOL_NAME}}</w:t></w:r></w:p>',
        '<w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdMissingImg"/></w:drawing></w:r></w:p>',
        '<w:p><w:r><w:t>结尾出现异常截断（未闭合括号</w:t></w:r></w:p>',
        '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
        '</w:body>'
      ].join('')
    );
  relsXml = relsXml.replace(
    '</Relationships>',
    '<Relationship Id="rIdZeroImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/zero.png"/></Relationships>'
  );
  entries.set('word/document.xml', Buffer.from(docXml, 'utf8'));
  entries.set('word/_rels/document.xml.rels', Buffer.from(relsXml, 'utf8'));
  entries.set('word/media/zero.png', Buffer.alloc(0));
  // Strip CJK font from styles.xml too so missing eastAsia is deterministically detected
  if (entries.has('word/styles.xml')) {
    entries.set(
      'word/styles.xml',
      Buffer.from(entries.get('word/styles.xml')!.toString('utf8').replace(/Microsoft YaHei/g, 'Calibri'), 'utf8')
    );
  }

  const badDocxBuf = buildZipArchive(Array.from(entries.entries()).map(([name, content]) => ({ name, content })));
  const badReport = await inspectDeliverableBuffer(badDocxBuf, {
    format: 'docx',
    fileName: 'defective.docx',
    enableVisualRender: true // Also verifies Layer B degrades gracefully when LibreOffice is absent
  });

  const codes = new Set(badReport.issues.map((i) => i.code));
  assert.equal(badReport.passed, false);
  assert.ok(codes.has('DOCX_TABLE_WIDTH_OVERFLOW'), 'Should detect overflowing table width');
  assert.ok(codes.has('DOCX_TRAILING_BLANK_PAGE'), 'Should detect trailing blank page break');
  assert.ok(codes.has('DOCX_BROKEN_IMAGE_REL'), 'Should detect dangling r:embed image ref');
  assert.ok(codes.has('DOCX_ZERO_BYTE_IMAGE'), 'Should detect 0-byte media image');
  assert.ok(codes.has('DOCX_MARKDOWN_RESIDUE'), 'Should detect raw Markdown residue');
  assert.ok(codes.has('DOCX_MISSING_CJK_FONT'), 'Should detect missing CJK font');
  assert.ok(codes.has('DOCX_UNRESOLVED_PLACEHOLDER'), 'Should detect {{SCHOOL_NAME}} placeholder');
  assert.ok(codes.has('DOCX_ABNORMAL_TRUNCATION'), 'Should detect unclosed bracket truncation');
  assert.ok(badReport.suggestions.length >= 3);
  assert.equal(typeof badReport.visualRender.available, 'boolean');

  // 3.4 Auto-repair fixes table overflow, trailing blank page, Markdown residue, and missing CJK font
  const repaired = await inspectAndAutoRepairDeliverable(badDocxBuf, {
    format: 'docx',
    autoRepair: true,
    enableVisualRender: false
  });
  assert.equal(repaired.report.autoRepair?.applied, true);
  const postCodes = new Set(repaired.report.issues.map((i) => i.code));
  assert.ok(!postCodes.has('DOCX_TABLE_WIDTH_OVERFLOW'), 'Auto-repair must fix table width overflow');
  assert.ok(!postCodes.has('DOCX_TRAILING_BLANK_PAGE'), 'Auto-repair must remove trailing blank page');
  assert.ok(!postCodes.has('DOCX_MARKDOWN_RESIDUE'), 'Auto-repair must clean Markdown residue');
  assert.ok(!postCodes.has('DOCX_MISSING_CJK_FONT'), 'Auto-repair must inject CJK eastAsia font');
  // Unfixable broken/0-byte images remain reported so user is warned honestly
  assert.ok(postCodes.has('DOCX_ZERO_BYTE_IMAGE'));
  assert.match(formatDeliverableQaNotice(repaired.report), /交付前自动修复/);
});

test('PowerPoint (.pptx) QA passes clean decks, detects slide/shape/table/image/markdown defects, and auto-repairs', async () => {
  // 4.1 Clean PPTX via buildPptxWithQa
  const cleanDeck = await buildPptxWithQa(
    {
      title: '产教融合年度建设成果汇报',
      theme: 'academic-navy',
      slides: [
        { layout: 'title', title: '产教融合年度建设成果汇报', subtitle: '2026 学年总结' },
        {
          layout: 'kpi',
          title: '核心办学指标总览',
          kpis: [
            { label: '合作企业数', value: '42家', note: '同比增长 18%' },
            { label: '实训基地', value: '12个', note: '覆盖 6 大专业群' },
            { label: '就业对口率', value: '94.6%', note: '高于省均值 6.2%' }
          ]
        },
        {
          layout: 'table',
          title: '重点专业群任务进度',
          table: {
            headers: ['专业群', '负责人', '完成度'],
            rows: [
              ['服装工程技术', '张老师', '100%'],
              ['智能制造技术', '李老师', '92%']
            ]
          }
        }
      ]
    },
    { fileName: '汇报.pptx' }
  );
  assert.equal(cleanDeck.qaReport.passed, true, cleanDeck.qaReport.summary);
  assert.equal(cleanDeck.qaReport.errorCount, 0);
  assert.equal(cleanDeck.qaReport.stats.pageOrSlideCount, 3);
  assert.equal(cleanDeck.qaReport.stats.hasFooter, true);

  // 4.2 Defective PPTX: markdown residue, out-of-bounds shape, overflowing table, 0-byte image, blank slide
  const rawPptx = buildPptxBuffer({
    title: '缺陷测试演示文稿',
    theme: 'banana-paper',
    slides: [
      { layout: 'title', title: '缺陷测试演示文稿', subtitle: '自动化质检验证' },
      {
        layout: 'bullets',
        title: '### 第二页残留标题',
        bullets: [
          '**核心重点**：残留星号粗体与 `raw_code`',
          '常规要点2',
          '常规要点3',
          '常规要点4',
          '常规要点5',
          '常规要点6',
          '超出推荐上限的第 7 条要点'
        ]
      },
      {
        layout: 'table',
        title: '超宽表格页',
        table: {
          headers: ['列1', '列2', '列3'],
          rows: [['甲', '乙', '丙']]
        }
      }
    ]
  });

  const entries = readZipArchive(rawPptx);
  // Corrupt slide 2: push a <p:sp> shape out of 16:9 canvas bounds (x > slideCx) & remove <a:ea> font
  let slide2 = entries.get('ppt/slides/slide2.xml')!.toString('utf8');
  slide2 = slide2
    .replace(
      /(<p:sp\b[\s\S]*?<a:xfrm>)<a:off x="\d+" y="\d+"\/>/,
      '$1<a:off x="12600000" y="7100000"/>'
    )
    .replace(/<a:ea typeface="[^"]+"\/>/g, '');
  entries.set('ppt/slides/slide2.xml', Buffer.from(slide2, 'utf8'));

  // Remove theme CJK font so missing CJK font is caught
  if (entries.has('ppt/theme/theme1.xml')) {
    entries.set(
      'ppt/theme/theme1.xml',
      Buffer.from(entries.get('ppt/theme/theme1.xml')!.toString('utf8').replace(/Microsoft YaHei/g, 'Arial'), 'utf8')
    );
  }

  // Corrupt slide 3: make table gridCol overflow canvas width & add a 0-byte image rel
  let slide3 = entries.get('ppt/slides/slide3.xml')!.toString('utf8');
  slide3 = slide3.replace(/<a:gridCol w="\d+"\/>/g, '<a:gridCol w="6000000"/>');
  entries.set('ppt/slides/slide3.xml', Buffer.from(slide3, 'utf8'));
  const s3RelsPath = 'ppt/slides/_rels/slide3.xml.rels';
  const s3Rels = (entries.get(s3RelsPath)?.toString('utf8') || '').replace(
    '</Relationships>',
    '<Relationship Id="rIdBadImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/empty.png"/></Relationships>'
  );
  entries.set(s3RelsPath, Buffer.from(s3Rels, 'utf8'));
  entries.set('ppt/media/empty.png', Buffer.alloc(0));

  const badPptx = buildZipArchive(Array.from(entries.entries()).map(([name, content]) => ({ name, content })));
  const badReport = await inspectDeliverableBuffer(badPptx, {
    format: 'pptx',
    fileName: 'bad.pptx',
    enableVisualRender: false
  });
  const codes = new Set(badReport.issues.map((i) => i.code));
  assert.equal(badReport.passed, false);
  assert.ok(codes.has('PPTX_MARKDOWN_RESIDUE'), 'Should detect Markdown residue in PPTX');
  assert.ok(codes.has('PPTX_SHAPE_OUT_OF_BOUNDS'), 'Should detect out-of-bounds shape in PPTX');
  assert.ok(codes.has('PPTX_TABLE_WIDTH_OVERFLOW'), 'Should detect table width overflow in PPTX');
  assert.ok(codes.has('PPTX_ZERO_BYTE_IMAGE'), 'Should detect 0-byte image in PPTX');
  assert.ok(codes.has('PPTX_MISSING_CJK_FONT'), 'Should detect missing CJK font in PPTX');
  assert.ok(codes.has('PPTX_LAYOUT_DENSITY'), 'Should detect >6 bullets layout density issue');

  // Auto-repair PPTX
  const repaired = await inspectAndAutoRepairDeliverable(badPptx, {
    format: 'pptx',
    autoRepair: true,
    enableVisualRender: false
  });
  assert.equal(repaired.report.autoRepair?.applied, true);
  const postCodes = new Set(repaired.report.issues.map((i) => i.code));
  assert.ok(!postCodes.has('PPTX_MARKDOWN_RESIDUE'), 'Auto-repair must strip Markdown tokens in PPTX');
  assert.ok(!postCodes.has('PPTX_SHAPE_OUT_OF_BOUNDS'), 'Auto-repair must clamp out-of-bounds shapes');
  assert.ok(!postCodes.has('PPTX_TABLE_WIDTH_OVERFLOW'), 'Auto-repair must scale overflowing table columns');
  assert.ok(!postCodes.has('PPTX_MISSING_CJK_FONT'), 'Auto-repair must restore CJK <a:ea> font');

  // Corrupt non-ZIP payload returns clean OFFICE_CORRUPT_ZIP error
  const corruptReport = await inspectDeliverableBuffer(Buffer.from('plain text masquerading as docx'), {
    format: 'docx',
    enableVisualRender: false
  });
  assert.equal(corruptReport.passed, false);
  assert.equal(corruptReport.issues[0]?.code, 'OFFICE_CORRUPT_ZIP');
});

test('autoRepairPptxBuffer preserves full-bleed background shapes within 30000 EMU tolerance while clamping out-of-bounds shapes', async () => {
  const basePptx = buildPptxBuffer({
    title: '全幅背景保护回归测试',
    theme: 'academic-navy',
    slides: [
      { layout: 'title', title: '封面页', subtitle: '全幅背景坐标校验' },
      { layout: 'bullets', title: '正文页', bullets: ['条目一', '条目二'] }
    ]
  });

  // 1. Slide with only legitimate full-bleed background (0,0,12192000,6858000) & slight bleed within 30000 EMU -> no clamping
  const fullBleedEntries = readZipArchive(basePptx);
  const fullBleedBg =
    '<p:sp><p:nvSpPr><p:cNvPr id="901" name="FullBleedBg"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>';
  const slightBleedBanner =
    '<p:sp><p:nvSpPr><p:cNvPr id="902" name="SlightBleedBanner"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="-15000" y="-10000"/><a:ext cx="12207000" cy="600000"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>';
  const s1Clean = fullBleedEntries
    .get('ppt/slides/slide1.xml')!
    .toString('utf8')
    .replace('</p:spTree>', `${fullBleedBg}${slightBleedBanner}</p:spTree>`);
  fullBleedEntries.set('ppt/slides/slide1.xml', Buffer.from(s1Clean, 'utf8'));
  const cleanFullBleedPptx = buildZipArchive(
    Array.from(fullBleedEntries.entries()).map(([name, content]) => ({ name, content }))
  );

  const noOpRepair = autoRepairPptxBuffer(cleanFullBleedPptx);
  assert.equal(noOpRepair.repaired, false, 'Valid full-bleed shapes within 30000 EMU must not trigger auto-repair');
  assert.ok(!noOpRepair.fixedIssueCodes.includes('PPTX_SHAPE_OUT_OF_BOUNDS'));

  // 2. Slide combining full-bleed background + slight bleed + genuinely out-of-bounds shape -> preserve valid shapes, clamp only out-of-bounds shape
  const mixedEntries = readZipArchive(cleanFullBleedPptx);
  const outOfBoundsShape =
    '<p:sp><p:nvSpPr><p:cNvPr id="903" name="OverflowShape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="12500000" y="7000000"/><a:ext cx="1800000" cy="600000"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>';
  const s1Mixed = mixedEntries
    .get('ppt/slides/slide1.xml')!
    .toString('utf8')
    .replace('</p:spTree>', `${outOfBoundsShape}</p:spTree>`);
  mixedEntries.set('ppt/slides/slide1.xml', Buffer.from(s1Mixed, 'utf8'));
  const mixedPptx = buildZipArchive(
    Array.from(mixedEntries.entries()).map(([name, content]) => ({ name, content }))
  );

  const repaired = await inspectAndAutoRepairDeliverable(mixedPptx, {
    format: 'pptx',
    autoRepair: true,
    enableVisualRender: false
  });
  assert.equal(repaired.report.autoRepair?.applied, true);
  assert.ok(repaired.report.autoRepair?.fixedIssueCodes.includes('PPTX_SHAPE_OUT_OF_BOUNDS'));
  assert.ok(!repaired.report.issues.some((i) => i.code === 'PPTX_SHAPE_OUT_OF_BOUNDS'));

  const repairedSlide1 = readZipArchive(repaired.buffer).get('ppt/slides/slide1.xml')!.toString('utf8');
  const fullBleedSp = /<p:sp\b[\s\S]*?name="FullBleedBg"[\s\S]*?<\/p:sp>/.exec(repairedSlide1)?.[0] || '';
  assert.ok(
    fullBleedSp.includes('<a:off x="0" y="0"/>') && fullBleedSp.includes('<a:ext cx="12192000" cy="6858000"/>'),
    `Full-bleed background shape must remain untouched, got: ${fullBleedSp}`
  );
  const bannerSp = /<p:sp\b[\s\S]*?name="SlightBleedBanner"[\s\S]*?<\/p:sp>/.exec(repairedSlide1)?.[0] || '';
  assert.ok(
    bannerSp.includes('<a:off x="-15000" y="-10000"/>') && bannerSp.includes('<a:ext cx="12207000" cy="600000"/>'),
    `Slight-bleed banner within 30000 EMU tolerance must remain untouched, got: ${bannerSp}`
  );
  const overflowSp = /<p:sp\b[\s\S]*?name="OverflowShape"[\s\S]*?<\/p:sp>/.exec(repairedSlide1)?.[0] || '';
  const ovOff = /<a:off\b[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"/i.exec(overflowSp);
  const ovExt = /<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(overflowSp);
  assert.ok(ovOff && ovExt, 'Clamped overflow shape must still exist with valid xfrm');
  assert.ok(Number(ovOff[1]) >= 0 && Number(ovOff[1]) + Number(ovExt[1]) <= 12192000, 'Overflow shape x+cx must be clamped inside slide width');
  assert.ok(Number(ovOff[2]) >= 0 && Number(ovOff[2]) + Number(ovExt[2]) <= 6858000, 'Overflow shape y+cy must be clamped inside slide height');
});

// ============================================================================
// 4. Live MySQL 8.0 Concurrent Integration Test (opt-in via TELO_TEST_MYSQL_HOST)
// ============================================================================

const LIVE_MYSQL_HOST = process.env.TELO_TEST_MYSQL_HOST || '';

test(
  'Live MySQL 8.0 concurrent quota locking, async repository CRUD, mirror queue & SQLite reconciliation',
  { skip: !LIVE_MYSQL_HOST },
  async () => {
    const port = Number(process.env.TELO_TEST_MYSQL_PORT || '33079');
    const user = process.env.TELO_TEST_MYSQL_USER || 'root';
    const password = process.env.TELO_TEST_MYSQL_PASSWORD || '';
    const database = process.env.TELO_TEST_MYSQL_DATABASE || 'telo_campus_it';

    // Ensure test database exists cleanly before creating pool
    const mysql = await import('mysql2/promise');
    const adminConn = await mysql.createConnection({
      host: LIVE_MYSQL_HOST,
      port,
      user,
      password,
      charset: 'utf8mb4',
      allowPublicKeyRetrieval: true
    });
    await adminConn.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await adminConn.query(
      `CREATE DATABASE \`${database}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await adminConn.end();

    const pool = createMysqlAdapter(REPO_ROOT, {
      host: LIVE_MYSQL_HOST,
      port,
      user,
      password,
      database,
      charset: 'utf8mb4',
      connectionLimit: 12,
      sslMode: 'disabled',
      allowPublicKeyRetrieval: true
    });
    assert.ok(pool);
    const repo = createCampusMysqlRepository(pool);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mysql-reconcile-'));
    const sqliteAppDb = initDatabase({ dataDir, repoRoot: REPO_ROOT });

    try {
      // 1. Idempotent ensureSchema twice with zero non-1050 warnings
      const pass1 = await pool.ensureSchema();
      const pass2 = await pool.ensureSchema();
      assert.ok(pass1.tableCount >= 37);
      assert.equal(pass1.tableCount, pass2.tableCount);
      assert.equal(pass1.warnings.length, 0, `Unexpected MySQL warnings pass1: ${JSON.stringify(pass1.warnings)}`);
      assert.equal(pass2.warnings.length, 0, `Unexpected MySQL warnings pass2: ${JSON.stringify(pass2.warnings)}`);
      assert.equal(await pool.ping(), true);

      // 2. Async repository CRUD: org, projects, handoffs, sessions, messages, tasks
      const tenantId = 'tenant-default';
      const userId = 'usr-mysql-concur-1';
      await pool.upsertRow('users', {
        id: userId,
        tenant_id: tenantId,
        username: 'mysql_teacher',
        display_name: '并发测试教师',
        password_hash: 'hash',
        role: 'teacher',
        auth_source: 'local',
        disabled: 0,
        dept_id: null,
        major_id: null,
        created_at: new Date().toISOString()
      });

      const dept = await repo.upsertDepartment(tenantId, { code: 'D99', name: '数字媒体学院', sortOrder: 1 });
      const major = await repo.upsertMajor(tenantId, {
        deptId: dept.id,
        code: '510201',
        name: '人工智能技术应用',
        degreeLevel: '职业本科'
      });
      await repo.upsertOrgMember(tenantId, { userId, deptId: dept.id, majorId: major.id, orgRole: 'teacher' });
      const orgCtx = await repo.getUserOrgContext(tenantId, userId);
      assert.ok(orgCtx.deptIds.has(dept.id));
      assert.ok(orgCtx.majorIds.has(major.id));

      // 3. Concurrency stress test: 12 simultaneous quota reservations against limit=1000 (each 300 tokens)
      // Must allow EXACTLY 3 (900 <= 1000) and reject EXACTLY 9 (zero race overshoot!)
      await repo.upsertQuotaPolicy(tenantId, '系统管理员', {
        scopeType: 'dept',
        scopeId: dept.id,
        period: 'daily',
        tokenLimit: 1000,
        warnRatio: 0.8,
        enabled: true
      });

      const burstResults = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          repo.checkAndReserveTokenQuota({
            tenantId,
            userId,
            deptId: dept.id,
            majorId: major.id,
            estimatedTokens: 300,
            source: `burst-${idx}`
          })
        )
      );
      const allowed = burstResults.filter((r) => r.allowed);
      const blocked = burstResults.filter((r) => !r.allowed);
      assert.equal(allowed.length, 3, `Expected exactly 3 concurrent reservations allowed, got ${allowed.length}`);
      assert.equal(blocked.length, 9, `Expected exactly 9 concurrent reservations blocked, got ${blocked.length}`);

      // Settle all 3 (plus a duplicate concurrent settlement for #0) -> idempotent exact booking
      const settlePromises = [
        repo.settleTokenQuotaReservation(allowed[0]!.reservationId!, {
          tenantId,
          userId,
          deptId: dept.id,
          majorId: major.id,
          source: 'api_task',
          model: 'deepseek-flash',
          promptTokens: 200,
          completionTokens: 100
        }),
        repo.settleTokenQuotaReservation(allowed[0]!.reservationId!, {
          tenantId,
          userId,
          deptId: dept.id,
          majorId: major.id,
          source: 'api_task',
          model: 'deepseek-flash',
          promptTokens: 200,
          completionTokens: 100
        }),
        repo.settleTokenQuotaReservation(allowed[1]!.reservationId!, {
          tenantId,
          userId,
          deptId: dept.id,
          majorId: major.id,
          source: 'api_task',
          model: 'deepseek-flash',
          promptTokens: 250,
          completionTokens: 100
        }),
        repo.settleTokenQuotaReservation(allowed[2]!.reservationId!, {
          tenantId,
          userId,
          deptId: dept.id,
          majorId: major.id,
          source: 'api_task',
          model: 'deepseek-flash',
          promptTokens: 250,
          completionTokens: 100
        })
      ];
      const settled = await Promise.all(settlePromises);
      assert.ok(settled.some((s) => s.alreadySettled), 'Duplicate settlement must be idempotent');
      const totalUsed = await repo.getPeriodUsedTokens(tenantId, 'dept', dept.id, 'daily');
      assert.equal(totalUsed, 300 + 350 + 350, 'Ledger total must equal exact settled usage without double charge');

      // Next request must be blocked now that 1000/1000 is used
      const postQuota = await repo.checkAndReserveTokenQuota({
        tenantId,
        userId,
        deptId: dept.id,
        estimatedTokens: 10
      });
      assert.equal(postQuota.allowed, false);

      // 4. Concurrent task log sequence allocation: 15 parallel appends -> seq 1..15 contiguous
      const task = await repo.createTask({
        tenantId,
        userId,
        deptId: dept.id,
        majorId: major.id,
        title: '并发日志序列验证任务',
        prompt: '验证多并发写入 campus_task_logs 无主键/序列号冲突'
      });
      await Promise.all(
        Array.from({ length: 15 }, (_, idx) =>
          repo.appendTaskLog(task.taskId, 'step', `并发日志条目 #${idx + 1}`, { idx })
        )
      );
      const logs = await repo.getTaskLogs(task.taskId, 50);
      assert.equal(logs.length, 15);
      assert.deepEqual(
        logs.map((l) => l.seq),
        Array.from({ length: 15 }, (_, i) => i + 1)
      );

      // 5. Projects, Handoffs & Chat Sessions / Messages async CRUD
      const now = new Date().toISOString();
      await repo.upsertProject({
        id: 'proj-mysql-1',
        tenant_id: tenantId,
        user_id: userId,
        name: 'MySQL 异步仓储验证项目',
        description: '验证项目与交接读写',
        visibility: 'dept_shared',
        dept_id: dept.id,
        major_id: major.id,
        created_at: now
      });
      await repo.upsertProjectHandoff({
        project_id: 'proj-mysql-1',
        tenant_id: tenantId,
        user_id: userId,
        visibility: 'dept_shared',
        dept_id: dept.id,
        major_id: major.id,
        content: '# 阶段交接\n已完成异步 MySQL 验收。',
        updated_at: now
      });
      await repo.upsertChatSession({
        id: 'sess-mysql-1',
        tenant_id: tenantId,
        user_id: userId,
        project_id: 'proj-mysql-1',
        title: 'MySQL 会话验收',
        created_at: now,
        updated_at: now
      });
      await repo.appendChatMessage({
        id: 'msg-mysql-1',
        tenant_id: tenantId,
        user_id: userId,
        session_id: 'sess-mysql-1',
        role: 'user',
        content: '检查连接池健康与数据对账',
        created_at: now
      });
      assert.equal((await repo.getProject(tenantId, 'proj-mysql-1'))?.name, 'MySQL 异步仓储验证项目');
      assert.ok((await repo.getProjectHandoff(tenantId, 'proj-mysql-1'))?.content.includes('异步 MySQL 验收'));
      assert.equal((await repo.listChatMessages(tenantId, 'sess-mysql-1')).length, 1);

      // 6. Write-through mirror queue + flush + SQLite <-> MySQL reconciliation & backfill
      const sqDept = upsertDepartment(sqliteAppDb, tenantId, { code: 'SQ01', name: 'SQLite 待对账院系' });
      upsertMajor(sqliteAppDb, tenantId, { deptId: sqDept.id, code: '990101', name: '测试对账专业' });
      recordTokenUsageLedger(sqliteAppDb, {
        tenantId,
        userId,
        deptId: sqDept.id,
        source: 'reconcile_test',
        model: 'deepseek-flash',
        promptTokens: 80,
        completionTokens: 40
      });

      // Mirror one record via queue, leave another un-mirrored so reconcile detects & repairs it
      mirrorCampusRowToMysql(pool, 'org_departments', {
        id: sqDept.id,
        tenant_id: tenantId,
        code: sqDept.code,
        name: sqDept.name,
        sort_order: sqDept.sortOrder,
        created_at: sqDept.createdAt
      });
      const flushRes = await pool.flushMirrorQueue(5_000);
      assert.equal(flushRes.remaining, 0);
      const snap = pool.getHealthSnapshot();
      assert.equal(snap.ready, true);
      assert.ok(snap.mirror.succeeded >= 1);

      const diffBefore = await repo.reconcileWithSqlite(sqliteAppDb.db, {
        tables: ['org_departments', 'org_majors', 'token_usage_ledger']
      });
      const majorsDiff = diffBefore.tables.find((t) => t.table === 'org_majors');
      assert.ok(majorsDiff && majorsDiff.missingInMysqlIds.length === 1, 'Should detect un-mirrored major in SQLite');

      const diffRepaired = await repo.reconcileWithSqlite(sqliteAppDb.db, {
        tables: ['org_departments', 'org_majors', 'token_usage_ledger'],
        repairMissingInMysql: true
      });
      const repairedMajorDiff = diffRepaired.tables.find((t) => t.table === 'org_majors');
      assert.equal(repairedMajorDiff?.repairedInMysql, 1);
      assert.equal(repairedMajorDiff?.missingInMysqlIds.length, 0);
    } finally {
      await pool.close();
      sqliteAppDb.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
);
