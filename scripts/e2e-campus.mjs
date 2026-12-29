/**
 * Telo-Campus Higher-Ed End-to-End Browser & API Verification Gate (`npm run test:e2e:campus`)
 *
 * Boots an isolated temporary Telo-Campus server (with RuoYi service-key & SSO secrets)
 * plus a deterministic local OpenAI-compatible mock LLM server, and verifies:
 *   1. `scripts/smoke-campus-api.mjs` full HTTP API smoke flow (incl. teacher 403 & admin 200 on /db-health, SSO replay 401)
 *   2. Direct RBAC & snapshot check on GET /api/admin/campus/db-health (?reconcile=1)
 *   3. RuoYi iframe chromeless embed mode (`/?embed=campus-admin&campusToken=...`)
 *      - Auto SSO exchange logs in without login form & strips `campusToken` immediately
 *      - Replaying the consumed `campusToken` is rejected (HTTP 401 & fresh browser context stays logged out)
 *      - Walks ALL 5 CampusAdminConsole sub-tabs (Overview+Audit / Org / Distribute / Quotas+Ledger / Tasks)
 *        AND ALL 6 top-level AdminPage tabs with zero crash, zero horizontal overflow, working CRUD & error fallbacks
 *   4. Standalone Admin <-> Teacher Workbench:
 *      - 4-tier Shared Project Visibility picker (`campus_shared`)
 *      - Track A Workbench Collab UX: FileManagerPanel deliverable vs draft tiering, PhasedReviewCard ("我要微调本批"),
 *        PreferenceLearningBar ("记住" persistence)
 *      - C1 Security Hardening without breaking UX:
 *        - Project `.html` live preview inside `sandbox="allow-scripts"` iframe renders DOM cleanly, blocks parent DOM, zero console errors
 *        - Markdown preview & live chat RichMarkdown render GFM cleanly while stripping `<script>`, `<img onerror>`, `javascript:`, `<noscript>`
 *      - Skills Center (`campus-bk-research`) & Connectors Panel (`campus-ontology-graph` + visibility picker)
 *   5. Global strict monitors across ALL browser pages: zero `pageerror`, zero unexpected `console.error`,
 *      zero unexpected HTTP >= 400 responses.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [
    'playwright',
    path.join(REPO_ROOT, 'node_modules', 'playwright'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'playwright') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'npm', 'node_modules', 'playwright') : ''
  ].filter(Boolean);

  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error('Playwright is not installed locally or globally.');
}

function findFreePort(startPort = 3520) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(findFreePort(startPort + 1)));
    srv.listen(startPort, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : startPort;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Telo-Campus server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function signCampusToken(payload, secret) {
  const encoded = Buffer.from(
    JSON.stringify({
      ...payload,
      jti: payload.jti || crypto.randomUUID(),
      exp: Math.floor(Date.now() / 1000) + 3600
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `campus.${encoded}.${sig}`;
}

function startMockLlmServer() {
  const replyMarkdown = [
    '已完成第 1 批（政策与国标底稿）调研附件，附表已按省厅 7 张表顺序整理并落盘至项目目录，请先审定确认后再继续下一批：',
    '',
    '### 关键核实发现',
    '- 专业代码 **280402**，修业年限 4 年，授予工学学士学位（来源：2022 专业简介）。',
    '- 2025 国家教学标准要求实践学时占比不低于 50%，毕业总学分下限为 150 学分。',
    '- 已对照 4 所职业本科同类院校，强化数字化打版与智能制造实训模块。',
    '',
    '| 核验维度 | 国标要求 | 当前核对结论 |',
    '| --- | --- | --- |',
    '| 实践教学占比 | ≥ 50% | 已满足 |',
    '| 毕业最低学分 | ≥ 150 学分 | 已满足 |',
    '',
    '<script>window.__teloChatXss = 1;</script>',
    '<img src="x" onerror="window.__teloChatXss = 2" alt="bad-img" />',
    '<a href="javascript:window.__teloChatXss=3">恶意脚本链接</a>',
    '<noscript><img src=x onerror="window.__teloChatXss=4"></noscript>',
    '',
    '确认无误后我将启动第 2 批（产业、岗位与职业标准）附件撰写；如需微调本批口径请直接告知。'
  ].join('\n');

  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        if (req.url?.includes('/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'campus-mock-qa', object: 'model' }] }));
          return;
        }
        if (req.url?.includes('/chat/completions')) {
          let isStream = true;
          try {
            const parsed = JSON.parse(body || '{}');
            if (parsed.stream === false) isStream = false;
          } catch {
            // default streaming
          }
          if (!isStream) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'chatcmpl-campus-e2e',
                object: 'chat.completion',
                created: 1700000000,
                model: 'campus-mock-qa',
                choices: [{ index: 0, message: { role: 'assistant', content: replyMarkdown }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 120, completion_tokens: 180, total_tokens: 300 }
              })
            );
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache'
          });
          const chunk1 = {
            id: 'chatcmpl-campus-e2e',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'campus-mock-qa',
            choices: [{ index: 0, delta: { role: 'assistant', content: replyMarkdown }, finish_reason: null }]
          };
          const chunk2 = {
            id: 'chatcmpl-campus-e2e',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'campus-mock-qa',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 180, total_tokens: 300 }
          };
          res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
          res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404).end();
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => srv.close(() => r()))
      });
    });
  });
}

function attachStrictMonitors(page, options = {}) {
  const allowHttp = options.allowHttp || (() => false);
  const allowConsole = options.allowConsole || (() => false);
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];

  page.on('console', (m) => {
    if (m.type() === 'error') {
      const text = m.text();
      if (!allowConsole(text)) {
        consoleErrors.push(text);
      }
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('response', (res) => {
    const status = res.status();
    if (status >= 400 && !allowHttp(status, res.url())) {
      httpErrors.push(`${status} ${res.url()}`);
    }
  });

  return {
    assertClean(label) {
      assert.deepEqual(consoleErrors, [], `[${label}] Console errors: ${consoleErrors.join(' | ')}`);
      assert.deepEqual(pageErrors, [], `[${label}] Page errors: ${pageErrors.join(' | ')}`);
      assert.deepEqual(httpErrors, [], `[${label}] Unexpected HTTP >= 400: ${httpErrors.join(' | ')}`);
    }
  };
}

async function assertNoHorizontalOverflow(page, label) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  assert.ok(
    overflow.scrollWidth <= overflow.innerWidth + 2,
    `[${label}] Horizontal overflow detected: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
  );
}

async function main() {
  const { chromium } = loadPlaywright();
  const serverEntry = path.join(REPO_ROOT, 'apps', 'server', 'dist', 'index.js');
  const webDist = path.join(REPO_ROOT, 'apps', 'web', 'dist', 'index.html');
  if (!fs.existsSync(serverEntry) || !fs.existsSync(webDist)) {
    throw new Error('Build artifacts missing. Run `npm run build` first.');
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-campus-e2e-'));
  const port = await findFreePort(3520);
  const baseUrl = `http://127.0.0.1:${port}`;
  const serviceKey = 'e2e_campus_service_key_32chars_01';
  const ssoSecret = 'e2e_campus_sso_secret_32chars_02';
  const serverErrors = [];
  const mockLlm = await startMockLlmServer();

  const serverProc = spawn(process.execPath, [serverEntry], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      TELO_DB_DRIVER: 'sqlite',
      TEACHCUB_DATA_DIR: dataDir,
      TEACHCUB_REPO_ROOT: REPO_ROOT,
      TELO_CAMPUS_SERVICE_KEY: serviceKey,
      TELO_CAMPUS_SSO_SECRET: ssoSecret
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProc.stderr?.on('data', (d) => serverErrors.push(String(d).trim()));

  let browser = null;
  const results = [];
  const pass = (name, detail = '') => {
    results.push({ name, ok: true, detail });
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  try {
    const health = await waitForHealth(baseUrl);
    assert.equal(health.ok, true);
    assert.equal(health.edition, 'campus');
    pass('Campus server boot & health', `v${health.version} (${health.dbDriver}) @ ${baseUrl}`);

    // 1. Live smoke:campus script execution (includes /api/admin/campus/db-health RBAC & SSO replay assertions)
    const smokeOut = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'smoke-campus-api.mjs')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TELO_BASE_URL: baseUrl,
        TELO_CAMPUS_SERVICE_KEY: serviceKey,
        TELO_CAMPUS_SSO_SECRET: ssoSecret
      },
      encoding: 'utf8',
      timeout: 30000
    });
    assert.ok(smokeOut.includes('[SMOKE PASS]'), 'smoke-campus-api must print [SMOKE PASS]');
    pass('Live smoke:campus API chain', 'RuoYi headers + major_shared + /v1/tasks + db-health RBAC + SSO replay guard');

    // 2. Direct verification of GET /api/admin/campus/db-health (?reconcile=1): teacher 403 vs admin 200
    const teacherHeaders = {
      'X-Campus-Service-Key': serviceKey,
      'X-Campus-User-Id': 'e2e_teacher_dbhealth',
      'X-Campus-Username': 'e2e_teacher_dbhealth',
      'X-Campus-Display-Name': encodeURIComponent('普通测试教师'),
      'X-Campus-Role': 'teacher'
    };
    const teacherDbHealthRes = await fetch(`${baseUrl}/api/admin/campus/db-health?reconcile=1`, {
      headers: teacherHeaders
    });
    assert.equal(teacherDbHealthRes.status, 403, 'Regular teacher must get 403 on /api/admin/campus/db-health');

    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123' })
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = (adminLoginRes.headers.get('set-cookie') || '').split(';')[0];
    const adminDbHealthRes = await fetch(`${baseUrl}/api/admin/campus/db-health?reconcile=1`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(adminDbHealthRes.status, 200, 'Admin must get 200 on /api/admin/campus/db-health?reconcile=1');
    const adminDbHealth = await adminDbHealthRes.json();
    assert.equal(adminDbHealth.dbDriver, 'sqlite');
    assert.ok('mysql' in adminDbHealth && 'reconciliation' in adminDbHealth);
    pass('C2 /api/admin/campus/db-health(?reconcile=1) RBAC & snapshot', 'teacher=403, admin=200');

    browser = await chromium.launch({ headless: true });

    // 3. RuoYi iframe embed mode (`/?embed=campus-admin&campusToken=...`) + single-use replay protection
    const embedCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const embedPage = await embedCtx.newPage();
    const embedMonitor = attachStrictMonitors(embedPage);

    const adminToken = signCampusToken(
      { sub: 'admin', username: 'admin', displayName: '教务处管理员', role: 'admin', deptCode: 'D00', deptName: '教务处' },
      ssoSecret
    );
    await embedPage.goto(`${baseUrl}/?embed=campus-admin&campusToken=${encodeURIComponent(adminToken)}`, {
      waitUntil: 'networkidle'
    });
    await embedPage.waitForSelector('[data-testid="admin-4group-shell"]', { timeout: 15000 });

    // Verify campusToken was stripped from address bar immediately
    const strippedUrl = embedPage.url();
    assert.ok(!strippedUrl.includes('campusToken='), `campusToken must be stripped from URL, got ${strippedUrl}`);
    assert.ok(strippedUrl.includes('embed=campus-admin'), 'embed=campus-admin query should remain');

    // Verify replaying the consumed campusToken is rejected at API (401) AND in a fresh browser context
    const replayApiRes = await fetch(`${baseUrl}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: adminToken })
    });
    assert.equal(replayApiRes.status, 401, 'Replaying consumed campusToken via API must return 401');

    const replayCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const replayPage = await replayCtx.newPage();
    const replayMonitor = attachStrictMonitors(replayPage, {
      allowHttp: (status, url) => status === 401 && url.includes('/api/auth/campus-sso/exchange'),
      allowConsole: (txt) => txt.includes('status of 401')
    });
    await replayPage.goto(`${baseUrl}/?embed=campus-admin&campusToken=${encodeURIComponent(adminToken)}`, {
      waitUntil: 'networkidle'
    });
    await replayPage.waitForSelector('input[type="password"]', { timeout: 10000 });
    assert.ok(!replayPage.url().includes('campusToken='), 'Even on rejected replay, campusToken must be stripped');
    assert.equal(await replayPage.locator('[data-testid="admin-4group-shell"]').count(), 0, 'Replay must NOT grant admin console access');
    replayMonitor.assertClean('SSO replay rejection browser check');
    await replayCtx.close();

    // Verify chromeless iframe UI (no left NavRail, no "返回工作台", no "展开侧边栏") AND ZERO Harness UI
    assert.equal(await embedPage.locator('nav[aria-label="主功能导航栏"]').count(), 0, 'NavRail must be hidden in embed mode');
    assert.equal(await embedPage.locator('button:has-text("返回工作台")').count(), 0, 'Back button must be hidden in embed mode');
    assert.equal(await embedPage.locator('button[title*="展开侧边栏"]').count(), 0, 'Expand sidebar button must be hidden in embed mode');
    assert.equal(await embedPage.locator('button:has-text("Harness")').count(), 0, 'Harness tab MUST NOT appear in Campus Admin UI');
    const embedTitle = await embedPage.locator('.crumb-title').first().innerText();
    assert.ok(embedTitle.includes('治理台'), `Unexpected embed title: ${embedTitle}`);
    await assertNoHorizontalOverflow(embedPage, 'Embed 4-Group Analytics');
    pass('C1 RuoYi iframe embed SSO strip & single-use replay rejection + Zero Harness UI', 'token stripped, 2nd replay=401 & blocked');

    // 4. Walk ALL 4 Monkey AI Commercial Admin Groups (数据分析 / 使用记录 / 资源管理 / 系统设置)
    // 4a. 数据分析 -> 数据总览
    await embedPage.waitForSelector('[data-testid="admin-analytics-panel"]', { timeout: 10000 });
    await embedPage.waitForSelector('text=Token 消耗量', { timeout: 10000 });
    await assertNoHorizontalOverflow(embedPage, 'Admin Group 1: 数据分析');

    // 4b. 使用记录 -> 任务与会话记录 (+ 实时任务台监控) / Token 消费明细 / 操作审计日志
    await embedPage.click('[data-testid="admin-nav-usage-runs"]');
    await embedPage.waitForSelector('[data-testid="admin-usage-runs"]', { timeout: 10000 });
    await embedPage.click('button:has-text("实时任务台监控")');
    await embedPage.waitForSelector('td:has-text("联调测试任务")', { timeout: 10000 });
    await embedPage.locator('tr', { hasText: '联调测试任务' }).locator('[data-testid="campus-task-detail-btn"]').click();
    await embedPage.waitForSelector('[data-testid="campus-task-detail-drawer"]', { timeout: 10000 });
    await embedPage.waitForSelector('[data-testid="campus-task-logs"] .campus-log-item', { timeout: 10000 });
    await embedPage.click('[data-testid="campus-task-detail-close"]');
    await embedPage.waitForSelector('[data-testid="campus-task-detail-drawer"]', { state: 'detached', timeout: 5000 });

    await embedPage.click('[data-testid="admin-nav-usage-ledger"]');
    await embedPage.waitForSelector('[data-testid="admin-usage-ledger"]', { timeout: 10000 });
    await embedPage.click('[data-testid="admin-nav-usage-audits"]');
    await embedPage.waitForSelector('[data-testid="admin-usage-audits"]', { timeout: 10000 });
    await assertNoHorizontalOverflow(embedPage, 'Admin Group 2: 使用记录');
    pass('Admin Group 2 -> Usage Records, Open Tasks Drawer, Ledger & Audits');

    // 4c. 系统设置 -> 组织与权限: create Dept D02 + Major 460301 + bind member
    await embedPage.click('[data-testid="admin-nav-sys-org"]');
    await embedPage.waitForSelector('input[placeholder*="院系代码"]', { timeout: 10000 });
    await embedPage.fill('input[placeholder*="院系代码"]', 'D02');
    await embedPage.fill('input[placeholder*="院系名称"]', '智能制造学院');
    await embedPage.click('button:has-text("保存院系")');
    await embedPage.waitForSelector('td:has-text("智能制造学院")', { timeout: 10000 });

    let overviewFetchesOnSelect = 0;
    const countOverviewReq = (req) => {
      if (req.url().includes('/api/admin/campus/overview')) overviewFetchesOnSelect += 1;
    };
    embedPage.on('request', countOverviewReq);
    await embedPage.locator('form:has(button:has-text("保存专业")) select').first().selectOption({ label: '智能制造学院' });
    await embedPage.waitForTimeout(250);
    embedPage.off('request', countOverviewReq);
    assert.equal(overviewFetchesOnSelect, 0, 'Changing majorDeptId dropdown must not re-fetch all campus admin APIs');

    await embedPage.fill('input[placeholder*="专业代码"]', '460301');
    await embedPage.fill('input[placeholder*="专业名称"]', '智能制造工程技术');
    await embedPage.click('button:has-text("保存专业")');
    await embedPage.waitForSelector('td:has-text("智能制造工程技术")', { timeout: 10000 });

    const bindForm = embedPage.locator('form:has(button:has-text("绑定归属"))');
    await bindForm.locator('select').nth(1).selectOption({ label: '智能制造学院' });
    await bindForm.locator('button:has-text("绑定归属")').click();
    await embedPage.waitForTimeout(400);
    await assertNoHorizontalOverflow(embedPage, 'Admin Group 4: Org Hierarchy');
    pass('Admin Group 4 -> Org Hierarchy CRUD & Users Table', 'D02 + 460301 + member bound, 0 redundant fetches');

    // 4d. 资源管理 -> 数字员工 (资产统一分发 Major Scope) / 大模型 (配额池) / 知识库 (本体配置) / 技能 / 连接器 / 规则
    await embedPage.click('[data-testid="admin-nav-res-bots"]');
    await embedPage.waitForSelector('button:has-text("下发授权")', { timeout: 10000 });
    const distForm = embedPage.locator('form:has(button:has-text("下发授权"))');
    await distForm.locator('select').nth(1).selectOption('major');
    const selectedMajorId = await distForm.locator('select').nth(2).inputValue();
    assert.ok(selectedMajorId && selectedMajorId.startsWith('maj_'), `Major scope must select a maj_* ID, got ${selectedMajorId}`);
    await distForm.locator('button:has-text("下发授权")').click();
    await embedPage.waitForSelector('td:has-text("campus-bk-research")', { timeout: 10000 });
    await distForm.locator('input[placeholder*="资源标识"]').fill('e2e-temp-skill');
    await distForm.locator('input[placeholder*="显示名称"]').fill('E2E 临时测试技能');
    await distForm.locator('button:has-text("下发授权")').click();
    await embedPage.waitForSelector('td:has-text("e2e-temp-skill")', { timeout: 10000 });
    embedPage.once('dialog', (d) => void d.accept());
    await embedPage.locator('tr', { hasText: 'e2e-temp-skill' }).locator('button[title="撤销分发"]').click();
    await embedPage.waitForFunction(
      () => !Array.from(document.querySelectorAll('td')).some((td) => td.textContent?.includes('e2e-temp-skill')),
      { timeout: 10000 }
    );

    await embedPage.click('[data-testid="admin-nav-res-models"]');
    await embedPage.waitForSelector('button:has-text("保存策略")', { timeout: 10000 });
    await embedPage.click('button:has-text("保存策略")');
    await embedPage.waitForSelector('td:has-text("全校")', { timeout: 10000 });

    await embedPage.click('[data-testid="admin-nav-res-kb"]');
    await embedPage.waitForSelector('[data-testid="admin-res-kb"]', { timeout: 10000 });
    await embedPage.waitForSelector('[data-testid="admin-res-kb"] td:has-text("山科职本专业本体知识库")', { timeout: 10000 });

    for (const navId of ['res-skills', 'res-connectors', 'res-rules', 'sys-sso', 'sys-reviews', 'sys-security', 'sys-notices', 'sys-feedback']) {
      await embedPage.click(`[data-testid="admin-nav-${navId}"]`);
      await embedPage.waitForTimeout(200);
      await assertNoHorizontalOverflow(embedPage, `Admin Nav: ${navId}`);
    }

    // Verify Review Center lists seeded ontology proposal & can view cleanly
    await embedPage.click('[data-testid="admin-nav-sys-reviews"]');
    await embedPage.waitForSelector('[data-testid="admin-reviews-panel"]', { timeout: 10000 });

    // Also verify common 1280x800 laptop viewport has zero horizontal overflow
    await embedPage.setViewportSize({ width: 1280, height: 800 });
    await embedPage.click('[data-testid="admin-nav-analytics"]');
    await embedPage.waitForTimeout(200);
    await assertNoHorizontalOverflow(embedPage, 'Admin 4-Group Console @ 1280x800');
    pass('Admin 4-Group Commercial Console (All 16 nav items)', '0 Harness UI, 0 crash, 0 layout overflow (1440/1280), 0 errors');

    embedMonitor.assertClean('RuoYi embed & Governance Console');
    await embedCtx.close();

    // 5. Standalone Workbench: Shared Spaces + Track A Collab UX + C1 HTML Sandbox + C1 Markdown XSS Filtering
    const wbCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await wbCtx.newPage();
    const wbMonitor = attachStrictMonitors(page);

    let capturedRawPreviewCsp = '';
    page.on('response', (res) => {
      if (res.url().includes('/raw-preview') && res.status() === 200) {
        capturedRawPreviewCsp = res.headers()['content-security-policy'] || '';
      }
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.fill('input[placeholder*="用户名"], input[autocomplete="username"]', 'admin');
    await page.fill('input[type="password"]', process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123');
    await page.click('button[type="submit"]');
    await page.waitForSelector('nav[aria-label="主功能导航栏"]', { timeout: 15000 });

    // 5a. Standalone Admin <-> Workbench navigation
    await page.click('button[aria-label="管理后台"], button[title*="管理后台"], button[title*="校级管理"]');
    await page.waitForSelector('[data-testid="admin-4group-shell"]', { timeout: 10000 });
    assert.equal(await page.locator('button:has-text("返回工作台")').isVisible(), true, 'Standalone admin must show 返回工作台');
    await page.click('button:has-text("返回工作台")');
    await page.waitForSelector('nav[aria-label="主功能导航栏"]', { timeout: 10000 });
    pass('Standalone Admin <-> Workbench navigation');

    // 5a-ter. v0.21 Unified Built-in Ontology KB (3 Clean Tabs: 文档/Wiki/本体图谱 + Permission-Gated Semantic Config) + Feedback Modal
    await page.click('button[aria-label="知识库"]');
    await page.waitForSelector('text=山科职本专业本体知识库', { timeout: 10000 });
    await page.getByText('山科职本专业本体知识库').first().click();
    await page.waitForSelector('[data-testid="kb-detail-tabs"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="kb-major-scope-select"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="kb-folder-rail"]', { timeout: 10000 });
    assert.equal(await page.locator('[data-testid="kb-detail-tabs"] .kb-detail-tab').count(), 3, 'Built-in ontology KB must expose 3 clean view tabs (文档/Wiki/本体图谱)');
    assert.equal(await page.locator('[data-testid="kb-major-scope-select"] option').count(), 5, 'Admin must see all 5 first-batch majors');
    await page.locator('[data-testid="kb-detail-tabs"] .kb-detail-tab', { hasText: 'Wiki' }).click();
    await page.waitForSelector('.kb-wiki-layout', { timeout: 10000 });
    await page.locator('[data-testid="kb-detail-tabs"] .kb-detail-tab', { hasText: '本体图谱' }).click();
    await page.waitForSelector('[data-testid="kb-ontology-graph"]', { timeout: 10000 });
    // Verify demo clutter is completely removed (no 三域脑图, no 挂载行动)
    assert.equal(await page.locator('[data-testid="kb-ontology-graph"] button:has-text("领域架构")').count(), 0, '3-domain mindmap button must be removed');
    assert.equal(await page.locator('[data-testid="kb-graph-node-drawer"]:has-text("挂载行动")').count(), 0, 'Demo actions drawer block must be removed');
    const triNodes = await page.locator('[data-testid="kb-ontology-graph"] .kb-graph-node-hit').count();
    assert.ok(triNodes >= 25, `Expected >=25 tri-color ontology nodes, got ${triNodes}`);
    await page.waitForSelector('[data-testid="kb-graph-node-drawer"]', { timeout: 10000 });
    // Admin sees permission-gated Semantic Rule Config table inside 本体图谱
    await page.click('[data-testid="kb-ontology-semantics-tab"]');
    await page.waitForSelector('[data-testid="kb-semantic-config"]', { timeout: 10000 });
    await page.locator('[data-testid="kb-ontology-perm-bar"] button', { hasText: '本体图谱' }).click();
    await assertNoHorizontalOverflow(page, 'v0.21 Unified Ontology KB 3-Tab Workspace');
    pass('v0.21 Unified 5-Major Ontology KB (3 Clean Tabs + Permission-Gated Semantic Config)', `triNodes=${triNodes}, 5 majors, 0 demo clutter, 0 overflow`);

    // Submit Feedback via subtle NavRail button -> verify persisted
    await page.click('button[aria-label="问题反馈"]');
    await page.waitForSelector('[data-testid="feedback-modal"]', { timeout: 10000 });
    await page.fill('[data-testid="feedback-modal"] input', 'E2E 师生反馈验收测试');
    await page.fill('[data-testid="feedback-modal"] textarea', '本体图谱节点抽屉交互顺畅。');
    await page.click('[data-testid="feedback-modal"] button[type="submit"]');
    await page.waitForSelector('[data-testid="feedback-modal"]', { state: 'detached', timeout: 10000 });
    pass('v0.21 NavRail Feedback Modal -> Backend Submission');

    // 5a-bis. v0.20.2 Unified WorkBuddy-style Task Launcher inside Chat ("会话 / 新建任务")
    await page.click('button[aria-label="对话"], button[aria-label="会话"]');
    await page.waitForSelector('[data-testid="task-launcher-home"]', { timeout: 10000 });
    await assertNoHorizontalOverflow(page, 'Unified Task Launcher (Office)');
    // Verify 3D模型 & 虚拟仿真 are intentionally hidden while the 6 core pills are present
    assert.equal(await page.locator('.task-cat-pill', { hasText: '3D模型' }).count(), 0, '3D模型 should be hidden');
    assert.equal(await page.locator('.task-cat-pill', { hasText: '虚拟仿真' }).count(), 0, '虚拟仿真 should be hidden');
    assert.equal(await page.locator('.task-cat-pill').count(), 6, 'Expected 6 active task category pills');
    // Verify WorkBuddy-style attached group picker tray is visible
    await page.waitForSelector('[data-testid="composer-group-picker"]', { timeout: 5000 });
    // Click an office example -> mounts Skill chip + fills concise structured template into composer
    await page.locator('[data-testid="task-office-examples"] .task-example-pill').first().click();
    await page.waitForSelector('[data-testid="composer-mounted-skill"]', { timeout: 5000 });
    // Switch to 动画微课 -> 4 visual template cards -> Preview modal -> Use template
    await page.locator('.task-cat-pill', { hasText: '动画微课' }).click();
    await page.waitForSelector('[data-testid="task-creation-templates"] .task-tpl-card', { timeout: 5000 });
    await assertNoHorizontalOverflow(page, 'Unified Task Launcher (Creation Templates)');
    await page.locator('[data-testid="task-creation-templates"] .task-tpl-card').first().locator('button', { hasText: '预览' }).click();
    await page.waitForSelector('[data-testid="task-template-preview-modal"]', { timeout: 5000 });
    await page.locator('[data-testid="task-template-preview-modal"] button', { hasText: '使用此模板' }).click();
    await page.waitForSelector('[data-testid="task-template-preview-modal"]', { state: 'detached', timeout: 5000 });
    const filledTemplate = await page.locator('.composer-textarea').inputValue();
    assert.ok(filledTemplate.includes('课程名：') && filledTemplate.split('\n').length <= 3, 'Structured skill template must stay concise (<=3 lines)');
    pass('v0.20.2 Unified Task Launcher (WorkBuddy centered + Group picker + Concise templates)', 'Office examples, group tray & creation cards verified with 0 errors');

    // 5b. Create Project modal has 4-tier Campus visibility selector
    await page.click('button[aria-label="对话"], button[aria-label="会话"]');
    await page.waitForTimeout(300);
    const newProjBtn = page.locator('button[title="新建项目"], button:has-text("新建项目")').first();
    await newProjBtn.waitFor({ state: 'visible', timeout: 10000 });
    await newProjBtn.click();
    await page.waitForSelector('#new-proj-visibility', { timeout: 10000 });
    const projVisOptions = await page.locator('#new-proj-visibility option').allTextContents();
    assert.ok(projVisOptions.some((t) => t.includes('本专业教研室共享')), 'Project modal must include major_shared');
    assert.ok(projVisOptions.some((t) => t.includes('全校共享')), 'Project modal must include campus_shared');
    await page.fill('#new-proj-name, input[placeholder*="项目名称"]', 'E2E 共享测试空间');
    await page.selectOption('#new-proj-visibility', 'campus_shared');
    await page.click('button[type="submit"]:has-text("创建"), button[type="submit"]:has-text("新建")');
    await page.waitForTimeout(500);
    pass('Shared Project Visibility Picker (4-tier)', 'Created campus_shared project via UI');

    // 5c. Seed project files (Deliverable + Draft + HTML Sandbox Demo + Markdown XSS Demo) & mock LLM provider
    const seeded = await page.evaluate(
      async ({ llmUrl }) => {
        const provRes = await fetch('/api/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Campus E2E Mock LLM',
            baseUrl: llmUrl,
            apiKey: 'sk-e2e-mock-key',
            models: ['campus-mock-qa'],
            isDefault: true
          })
        });
        if (!provRes.ok) throw new Error(`Create provider failed: ${provRes.status} ${await provRes.text()}`);

        const setRes = await fetch('/api/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ defaultModel: 'campus-mock-qa', memoryEnabled: true })
        });
        if (!setRes.ok) throw new Error(`Patch settings failed: ${setRes.status}`);

        const projList = await fetch('/api/projects').then((r) => r.json());
        const targetProj = (projList.projects || []).find((p) => p.name === 'E2E 共享测试空间');
        if (!targetProj) throw new Error('Created project E2E 共享测试空间 not found');

        const uploadFile = async (name, content) => {
          const r = await fetch(`/api/projects/${encodeURIComponent(targetProj.id)}/files`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, content })
          });
          if (!r.ok) throw new Error(`Upload ${name} failed: ${r.status} ${await r.text()}`);
          return r.json();
        };

        await uploadFile(
          'attachments/A1-国家标准对照.md',
          '# 280402 国家教学标准对照\n\n- 实践学时占比 ≥ 50%\n- 毕业最低学分 ≥ 150 学分\n'
        );
        await uploadFile('helper_build.py', '# 过程脚本草稿\nprint("draft helper")\n');
        await uploadFile(
          'xss-markdown-qa.md',
          [
            '## 安全渲染与 Markdown 验收',
            '',
            '正常 **加粗** 与 `内联代码` 应正常渲染。',
            '',
            '| 检查项 | 预期结果 |',
            '| --- | --- |',
            '| Markdown 表格 | 正常渲染 |',
            '| 脚本过滤 | 零执行 |',
            '',
            '<script>window.__teloMdXss = 1;</script>',
            '<img src="x" onerror="window.__teloMdXss = 2" />',
            '<a href="javascript:window.__teloMdXss=3">恶意链接</a>',
            '<noscript><img src=x onerror="window.__teloMdXss=4"></noscript>'
          ].join('\n')
        );
        await uploadFile(
          'campus-report-preview.html',
          `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>校级HTML沙箱预览验收</title>
<style>body{font-family:sans-serif;padding:16px;color:#1f2937}h1{font-size:18px;margin:0 0 8px}</style>
</head>
<body>
  <h1>专业调研可视化看板预览</h1>
  <p id="live-status">INIT</p>
  <p id="iso-check">CHECKING</p>
  <script>
    document.getElementById('live-status').textContent = 'SANDBOX_HTML_RENDERED';
    try {
      void window.parent.document.title;
      document.getElementById('iso-check').textContent = 'UNSAFE_SAME_ORIGIN';
    } catch (err) {
      document.getElementById('iso-check').textContent = 'ISOLATED_OK';
    }
  </script>
</body>
</html>`
        );

        const sessRes = await fetch('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: targetProj.id,
            title: 'E2E 协作与安全巡检会话',
            mode: 'agent',
            permission: 'accept-edits',
            model: 'campus-mock-qa'
          })
        }).then((r) => r.json());

        // Trigger a live chat turn so RichMarkdown, PhasedReviewCard & PreferenceLearningBar render
        const msgRes = await fetch(`/api/sessions/${encodeURIComponent(sessRes.session.id)}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: '请生成职业本科专业调研第 1 批附件，以后附表优先按省厅 7 张表顺序排列'
          })
        });
        if (!msgRes.ok) throw new Error(`Send chat message failed: ${msgRes.status} ${await msgRes.text()}`);
        await msgRes.text();

        return { projectId: targetProj.id, sessionId: sessRes.session.id };
      },
      { llmUrl: mockLlm.url }
    );
    assert.ok(seeded.projectId && seeded.sessionId);

    // Reload workbench and open the seeded project session
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('button[aria-label="对话"], button[aria-label="会话"]');
    await page.waitForSelector('text=E2E 协作与安全巡检会话', { timeout: 10000 });
    await page.getByText('E2E 协作与安全巡检会话').first().click();

    // 5d. Verify Track A PhasedReviewCard + PreferenceLearningBar + C1 RichMarkdown XSS Filtering in live chat
    await page.waitForSelector('[data-testid="phased-review-card"]', { timeout: 10000 });
    const chatXssCheck = await page.evaluate(() => {
      const mdBodies = Array.from(document.querySelectorAll('.telo-rich-md'));
      const scripts = mdBodies.reduce((n, el) => n + el.querySelectorAll('script').length, 0);
      const onerrorNodes = mdBodies.reduce((n, el) => n + el.querySelectorAll('[onerror]').length, 0);
      const jsLinks = mdBodies.reduce(
        (n, el) =>
          n +
          Array.from(el.querySelectorAll('a[href]')).filter((a) =>
            (a.getAttribute('href') || '').trim().toLowerCase().startsWith('javascript:')
          ).length,
        0
      );
      const tables = mdBodies.reduce((n, el) => n + el.querySelectorAll('table').length, 0);
      return {
        scripts,
        onerrorNodes,
        jsLinks,
        tables,
        xssFired: window.__teloChatXss ?? null
      };
    });
    assert.ok(chatXssCheck.tables >= 1, 'Normal GFM Markdown table must render in RichMarkdown');
    assert.equal(chatXssCheck.scripts, 0, 'RichMarkdown must strip <script> tags');
    assert.equal(chatXssCheck.onerrorNodes, 0, 'RichMarkdown must strip onerror attributes');
    assert.equal(chatXssCheck.jsLinks, 0, 'RichMarkdown must strip javascript: hrefs');
    assert.equal(chatXssCheck.xssFired, null, 'Chat XSS payload must never execute');
    pass('C1 RichMarkdown GFM rendering & XSS sanitization', 'table rendered, 0 <script>/onerror/javascript:');

    // Verify PhasedReviewCard A/B buttons appear and clicking B ("B. 反馈...") prefills composer
    await page.waitForSelector('[data-testid="phased-review-card"] button:has-text("A. 确认")', { timeout: 10000 });
    await page.locator('[data-testid="phased-review-card"] button:has-text("B. 反馈")').click();
    const prefilledVal = await page.locator('textarea').first().inputValue();
    assert.ok(prefilledVal.includes('微调'), `Clicking B. 反馈 must prefill composer, got: ${prefilledVal}`);

    // Verify PreferenceLearningBar appears and "记住" persists cleanly
    await page.waitForSelector('[data-testid="preference-learning-bar"]', { timeout: 10000 });
    await page.locator('[data-testid="preference-learning-bar"] button:has-text("记住")').click();
    await page.waitForSelector('[data-testid="preference-learning-bar"]:has-text("已记住")', { timeout: 10000 });
    pass('Track A Workbench Collab UX (PhasedReviewCard & PreferenceLearningBar)', 'prefill + remember persisted');

    // 5e. Open right FileManagerPanel -> verify Track A file tiering + Markdown preview XSS + HTML sandbox iframe
    const rightPanelToggle = page
      .locator('button[title*="项目文件"], button[aria-label*="项目文件"], button[title*="工作区文件"], button:has-text("文件")')
      .first();
    if ((await page.locator('aside.work-panel').count()) === 0) {
      await rightPanelToggle.click();
    }
    await page.waitForSelector('aside.work-panel', { timeout: 10000 });
    await page.waitForSelector('[data-testid="fm-deliverables-group"]', { timeout: 10000 });
    const delivGroupText = await page.locator('[data-testid="fm-deliverables-group"]').innerText();
    assert.ok(delivGroupText.includes('A1-国家标准对照.md'), 'Deliverables group must show A1-国家标准对照.md');
    assert.ok(delivGroupText.includes('campus-report-preview.html'), 'Deliverables group must show campus-report-preview.html');

    await page.waitForSelector('[data-testid="fm-drafts-toggle"]', { timeout: 10000 });
    assert.equal(
      await page.locator('[data-testid="fm-drafts-group"]:has-text("helper_build.py")').count(),
      0,
      'Process draft helper_build.py should be collapsed by default'
    );
    await page.click('[data-testid="fm-drafts-toggle"]');
    await page.waitForSelector('[data-testid="fm-drafts-group"]:has-text("helper_build.py")', { timeout: 10000 });
    pass('Track A FileManagerPanel deliverable vs draft tiering', 'deliverables shown, helper_build.py collapsed/expanded');

    // Click xss-markdown-qa.md -> verify FileManagerPanel Markdown preview renders GFM & blocks XSS
    await page.locator('[data-testid="fm-deliverables-group"] .fm-file-item', { hasText: 'xss-markdown-qa.md' }).click();
    await page.waitForSelector('.fm-preview-paper h2:has-text("安全渲染与 Markdown 验收")', { timeout: 10000 });
    const mdPreviewCheck = await page.evaluate(() => {
      const paper = document.querySelector('.fm-preview-paper');
      if (!paper) return null;
      return {
        tables: paper.querySelectorAll('table').length,
        scripts: paper.querySelectorAll('script').length,
        onerrorNodes: paper.querySelectorAll('[onerror]').length,
        jsLinks: Array.from(paper.querySelectorAll('a[href]')).filter((a) =>
          (a.getAttribute('href') || '').trim().toLowerCase().startsWith('javascript:')
        ).length,
        xssFired: window.__teloMdXss ?? null
      };
    });
    assert.ok(mdPreviewCheck && mdPreviewCheck.tables >= 1, 'Markdown file preview must render GFM table');
    assert.equal(mdPreviewCheck.scripts, 0, 'Markdown file preview must strip <script>');
    assert.equal(mdPreviewCheck.onerrorNodes, 0, 'Markdown file preview must strip onerror');
    assert.equal(mdPreviewCheck.jsLinks, 0, 'Markdown file preview must strip javascript: href');
    assert.equal(mdPreviewCheck.xssFired, null, 'Markdown file XSS payload must not execute');
    pass('C1 Project Markdown preview sanitization', 'GFM table rendered, 0 <script>/onerror/javascript:');

    // Switch back to Files tab & open campus-report-preview.html -> verify sandbox="allow-scripts" iframe renders cleanly
    await page.locator('aside.work-panel .work-tab-btn', { hasText: '文件' }).first().click();
    await page.waitForSelector('[data-testid="fm-deliverables-group"]', { timeout: 10000 });
    await page
      .locator('[data-testid="fm-deliverables-group"] .fm-file-item', { hasText: 'campus-report-preview.html' })
      .click();
    await page.waitForSelector('iframe.sb-html-iframe', { timeout: 10000 });
    const sandboxAttr = await page.locator('iframe.sb-html-iframe').getAttribute('sandbox');
    assert.equal(sandboxAttr, 'allow-scripts', `HTML preview iframe must have sandbox="allow-scripts", got: ${sandboxAttr}`);
    const htmlFrame = page.frameLocator('iframe.sb-html-iframe');
    await htmlFrame.locator('#live-status:has-text("SANDBOX_HTML_RENDERED")').waitFor({ timeout: 10000 });
    await htmlFrame.locator('#iso-check:has-text("ISOLATED_OK")').waitFor({ timeout: 10000 });
    assert.ok(
      capturedRawPreviewCsp.includes('sandbox allow-scripts') && capturedRawPreviewCsp.includes("connect-src 'none'"),
      `/raw-preview must send strict sandbox CSP, got: ${capturedRawPreviewCsp}`
    );
    await assertNoHorizontalOverflow(page, 'Workbench + Sandboxed HTML Preview');
    pass('C1 Project .html sandbox iframe live preview', 'sandbox="allow-scripts", rendered OK, parent DOM isolated, 0 errors');

    // 5e-2. Verify Bot Collaboration Channels workspace (`消息` / MessagesView) renders cleanly with zero overflow & errors
    await page.click('button[aria-label="消息"]');
    await page.waitForTimeout(400);
    await assertNoHorizontalOverflow(page, 'Bot Collab MessagesView');
    pass('Track A Bot Collab MessagesView workspace', '0 crash, 0 layout overflow, 0 console/HTTP errors');

    // 5f. Settings -> Skills (`campus-bk-research`) & Connectors (`campus-ontology-graph` + visibility picker)
    await page.click('button[aria-label="设置"]');
    await page.waitForSelector('.settings-dialog', { timeout: 10000 });
    await page.click('.settings-nav-item:has-text("技能")');
    await page.waitForSelector('.wb-skills-panel', { timeout: 10000 });
    await page.waitForSelector('text=职业本科分步调研与附件生成', { timeout: 10000 });
    pass('Skills Center displays built-in campus-bk-research skill');

    await page.click('.settings-nav-item:has-text("连接器")');
    await page.waitForSelector('.telo-conn-section', { timeout: 10000 });
    const ontologyBtn = page.locator('.telo-conn-preset-card', { hasText: '高校产教本体' }).locator('button:has-text("连接")');
    await ontologyBtn.waitFor({ state: 'visible', timeout: 10000 });
    await ontologyBtn.click();
    await page.waitForSelector('#conn-visibility', { timeout: 10000 });
    const connVisOptions = await page.locator('#conn-visibility option').allTextContents();
    assert.ok(connVisOptions.some((t) => t.includes('全校共享')), 'Connector modal must include campus_shared');
    pass('Connectors Panel -> campus-ontology-graph preset & visibility picker');

    wbMonitor.assertClean('Standalone Workbench + Collab + Security E2E');
    await wbCtx.close();

    console.log(`\n[CAMPUS E2E GATE PASS] ${results.length}/${results.length} checks passed.`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await mockLlm.close().catch(() => {});
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup on Windows file lock
    }
    if (serverErrors.length > 0) {
      const realErrors = serverErrors.filter(
        (line) => !line.includes('ExperimentalWarning') && !line.includes('EnvHttpProxyAgent') && !line.includes('trace-warnings')
      );
      if (realErrors.length > 0) {
        console.warn('[Server stderr]', realErrors.slice(0, 5).join('\n'));
      }
    }
  }
}

main().catch((err) => {
  console.error('\n[CAMPUS E2E GATE FAIL]', err);
  process.exit(1);
});
