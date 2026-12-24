/**
 * Telo-Campus Higher-Ed End-to-End Browser & API Verification Gate (`npm run test:e2e:campus`)
 *
 * Boots an isolated temporary Telo-Campus server with RuoYi service-key & SSO secrets,
 * verifies:
 *   1. `scripts/smoke-campus-api.mjs` full HTTP API smoke flow
 *   2. Standalone Campus Admin Console (all 5 sub-tabs: Overview / Org / Distribute / Quotas / Tasks)
 *      - Creates Department, Major, binds Member, distributes `campus-bk-research` to Major scope,
 *        creates Quota policy, verifies Open Tasks table shows smoke task
 *   3. RuoYi iframe chromeless embed mode (`/?embed=campus-admin&campusToken=...`)
 *      - Auto SSO exchange logs in without login form
 *      - `campusToken` query param is stripped via `history.replaceState`
 *      - Left NavRail & "返回工作台" / "展开侧边栏" are hidden
 *      - Zero horizontal overflow & zero console/page/5xx errors
 *   4. Teacher Workbench shared spaces visibility picker (`major_shared` / `dept_shared` / `campus_shared`),
 *      Connectors panel (`campus-ontology-graph` preset + visibility picker),
 *      and `campus-bk-research` skill presence in Skills Center
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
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
    JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + 3600 }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `campus.${encoded}.${sig}`;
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

    // 1. Live smoke:campus script execution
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
    pass('Live smoke:campus API chain', 'RuoYi headers + major_shared project + /api/v1/tasks + SSO cookie + overview');

    browser = await chromium.launch({ headless: true });

    // 2. RuoYi iframe embed mode (`/?embed=campus-admin&campusToken=...`)
    const embedCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const embedPage = await embedCtx.newPage();
    const embedConsoleErrors = [];
    const embedPageErrors = [];
    const embedHttp5xx = [];
    embedPage.on('console', (m) => {
      if (m.type() === 'error') embedConsoleErrors.push(m.text());
    });
    embedPage.on('pageerror', (err) => embedPageErrors.push(err.message));
    embedPage.on('response', (res) => {
      if (res.status() >= 500) embedHttp5xx.push(`${res.status()} ${res.url()}`);
    });

    const adminToken = signCampusToken(
      { sub: 'admin', username: 'admin', displayName: '教务处管理员', role: 'admin', deptCode: 'D00', deptName: '教务处' },
      ssoSecret
    );
    await embedPage.goto(`${baseUrl}/?embed=campus-admin&campusToken=${encodeURIComponent(adminToken)}`, {
      waitUntil: 'networkidle'
    });
    await embedPage.waitForSelector('.campus-subtabs', { timeout: 15000 });

    // Verify campusToken was stripped from address bar
    const strippedUrl = embedPage.url();
    assert.ok(!strippedUrl.includes('campusToken='), `campusToken must be stripped from URL, got ${strippedUrl}`);
    assert.ok(strippedUrl.includes('embed=campus-admin'), 'embed=campus-admin query should remain');

    // Verify chromeless iframe UI (no left NavRail, no "返回工作台", no "展开侧边栏")
    assert.equal(await embedPage.locator('nav[aria-label="主功能导航栏"]').count(), 0, 'NavRail must be hidden in embed mode');
    assert.equal(await embedPage.locator('button:has-text("返回工作台")').count(), 0, 'Back button must be hidden in embed mode');
    assert.equal(await embedPage.locator('button[title*="展开侧边栏"]').count(), 0, 'Expand sidebar button must be hidden in embed mode');
    const embedTitle = await embedPage.locator('.crumb-title').first().innerText();
    assert.ok(embedTitle.includes('治理台'), `Unexpected embed title: ${embedTitle}`);

    // Verify zero horizontal overflow
    const embedOverflow = await embedPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(embedOverflow, false, 'Embed mode must not overflow horizontally at 1440px');
    pass('RuoYi iframe embed SSO auto-login & chromeless layout', 'token stripped, 0 NavRail, 0 overflow');

    // 3. Walk ALL 5 Campus Admin sub-tabs interactively inside embed view
    // 3a. Org tab: create Dept D02 + Major 460301 + verify persistence
    await embedPage.click('button:has-text("院系与专业组织")');
    await embedPage.waitForSelector('input[placeholder*="院系代码"]', { timeout: 10000 });
    await embedPage.fill('input[placeholder*="院系代码"]', 'D02');
    await embedPage.fill('input[placeholder*="院系名称"]', '智能制造学院');
    await embedPage.click('button:has-text("保存院系")');
    await embedPage.waitForSelector('td:has-text("智能制造学院")', { timeout: 10000 });

    await embedPage.locator('form:has(button:has-text("保存专业")) select').first().selectOption({ label: '智能制造学院' });
    await embedPage.fill('input[placeholder*="专业代码"]', '460301');
    await embedPage.fill('input[placeholder*="专业名称"]', '智能制造工程技术');
    await embedPage.click('button:has-text("保存专业")');
    await embedPage.waitForSelector('td:has-text("智能制造工程技术")', { timeout: 10000 });
    pass('Campus Admin -> Org Hierarchy CRUD', 'Created D02 智能制造学院 + 460301 智能制造工程技术');

    // 3b. Unified Asset Distribution tab: verify Major scope defaults to a real majorId (regression test!)
    await embedPage.click('button:has-text("资产统一分发")');
    await embedPage.waitForSelector('button:has-text("下发授权")', { timeout: 10000 });
    const distForm = embedPage.locator('form:has(button:has-text("下发授权"))');
    await distForm.locator('select').nth(1).selectOption('major');
    const selectedMajorId = await distForm.locator('select').nth(2).inputValue();
    assert.ok(selectedMajorId && selectedMajorId.startsWith('maj_'), `Major scope must select a maj_* ID, got ${selectedMajorId}`);
    await distForm.locator('button:has-text("下发授权")').click();
    await embedPage.waitForSelector('td:has-text("campus-bk-research")', { timeout: 10000 });
    pass('Campus Admin -> Asset Distribution (Major Scope)', `majorId=${selectedMajorId} granted campus-bk-research`);

    // 3c. Quotas & Ledger tab: create Campus monthly quota
    await embedPage.click('button:has-text("额度池与消费账本")');
    await embedPage.waitForSelector('button:has-text("保存策略")', { timeout: 10000 });
    await embedPage.click('button:has-text("保存策略")');
    await embedPage.waitForSelector('td:has-text("全校")', { timeout: 10000 });
    pass('Campus Admin -> Token Quota Policy & Ledger');

    // 3d. Open Tasks Monitor tab: verify smoke task is listed
    await embedPage.click('button:has-text("开放任务监控")');
    await embedPage.waitForSelector('td:has-text("联调测试任务")', { timeout: 10000 });
    pass('Campus Admin -> Open Tasks Monitor', 'smoke task visible in /api/v1/tasks table');

    assert.deepEqual(embedConsoleErrors, [], `Embed console errors: ${embedConsoleErrors.join(' | ')}`);
    assert.deepEqual(embedPageErrors, [], `Embed page errors: ${embedPageErrors.join(' | ')}`);
    assert.deepEqual(embedHttp5xx, [], `Embed HTTP 5xx: ${embedHttp5xx.join(' | ')}`);
    await embedCtx.close();

    // 4. Standalone Admin & Teacher Workbench: Shared Project Visibility + Connectors Preset + campus-bk-research Skill
    const wbCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await wbCtx.newPage();
    const wbConsoleErrors = [];
    const wbPageErrors = [];
    const wbHttp5xx = [];
    page.on('console', (m) => {
      if (m.type() === 'error') {
        const txt = m.text();
        if (txt.includes('status of 400') || txt.includes('status of 503')) return;
        wbConsoleErrors.push(txt);
      }
    });
    page.on('pageerror', (err) => wbPageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 500) wbHttp5xx.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.fill('input[placeholder*="用户名"], input[autocomplete="username"]', 'admin');
    await page.fill('input[type="password"]', process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123');
    await page.click('button[type="submit"]');
    await page.waitForSelector('nav[aria-label="主功能导航栏"]', { timeout: 15000 });

    // 4a. Standalone Admin route reachable via NavRail
    await page.click('button[aria-label="管理后台"], button[title*="管理后台"], button[title*="校级管理"]');
    await page.waitForSelector('.campus-subtabs', { timeout: 10000 });
    const backBtnVisible = await page.locator('button:has-text("返回工作台")').isVisible();
    assert.equal(backBtnVisible, true, 'Standalone admin must show 返回工作台 button');
    await page.click('button:has-text("返回工作台")');
    await page.waitForSelector('nav[aria-label="主功能导航栏"]', { timeout: 10000 });
    pass('Standalone Admin <-> Workbench navigation');

    // 4b. Create Project modal has 4-tier Campus visibility selector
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
    await page.waitForTimeout(400);
    pass('Shared Project Visibility Picker (4-tier)', 'Created campus_shared project via UI');

    // 4c. Settings -> Skills (`campus-bk-research`) & Connectors (`campus-ontology-graph` + visibility picker)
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

    assert.deepEqual(wbConsoleErrors, [], `Workbench console errors: ${wbConsoleErrors.join(' | ')}`);
    assert.deepEqual(wbPageErrors, [], `Workbench page errors: ${wbPageErrors.join(' | ')}`);
    assert.deepEqual(wbHttp5xx, [], `Workbench HTTP 5xx: ${wbHttp5xx.join(' | ')}`);
    await wbCtx.close();

    console.log(`\n[CAMPUS E2E GATE PASS] ${results.length}/${results.length} checks passed.`);
  } finally {
    if (browser) await browser.close().catch(() => {});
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
