import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer } from './app.js';
import { resolveInitialAdminPassword } from './db.js';
import { signCampusSsoToken, verifyCampusSsoToken } from './campus-sso.js';
import { sanitizeFileName } from './files.js';
import { runProjectScriptForUser } from './project-sandbox.js';
import {
  fetchWithSsrfGuard,
  isCloudMetadataHostOrIp,
  isPrivateOrReservedIp,
  sanitizeErrorMessage,
  validateUrlSync
} from './ssrf.js';
import { validateCallbackUrlSync } from './campus-tasks.js';

function startMockLlmServer(delayMs = 0): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += String(c);
      });
      req.on('end', () => {
        if (req.url?.includes('/chat/completions')) {
          setTimeout(() => {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache'
            });
            const c1 = {
              id: 'chatcmpl-redteam',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'campus-mock-fast',
              choices: [{ index: 0, delta: { role: 'assistant', content: '红队安全测试模拟回复。' }, finish_reason: null }]
            };
            const c2 = {
              id: 'chatcmpl-redteam',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'campus-mock-fast',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 }
            };
            res.write(`data: ${JSON.stringify(c1)}\n\n`);
            res.write(`data: ${JSON.stringify(c2)}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }, delayMs);
          return;
        }
        res.writeHead(404).end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

test('RedTeam-1: SSRF guard (IPv4/IPv6-mapped/metadata/private-callback toggle/redirects) & secret redaction', async () => {
  const prevPrivateCb = process.env.TELO_ALLOW_PRIVATE_CALLBACKS;
  try {
    // 1a. Core IP classifiers cover IPv4, IPv6, IPv4-mapped IPv6 (dotted & hex), and cloud metadata
    assert.equal(isCloudMetadataHostOrIp('169.254.169.254'), true);
    assert.equal(isCloudMetadataHostOrIp('100.100.100.200'), true);
    assert.equal(isCloudMetadataHostOrIp('metadata.google.internal'), true);
    assert.equal(isCloudMetadataHostOrIp('::ffff:169.254.169.254'), true);
    assert.equal(isCloudMetadataHostOrIp('::ffff:a9fe:a9fe'), true);
    assert.equal(isCloudMetadataHostOrIp('fe80::1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:7f00:1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:10.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('fd12:3456::1'), true);
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);

    // 1b. TELO_ALLOW_PRIVATE_CALLBACKS OFF -> blocks loopback, RFC1918, metadata, IPv6-mapped, obfuscated IP, non-HTTP
    delete process.env.TELO_ALLOW_PRIVATE_CALLBACKS;
    const blockedWhenPrivateOff = [
      'http://127.0.0.1:8080/cb',
      'http://localhost:3100/cb',
      'http://10.0.0.12:8080/api/ai/callback',
      'http://192.168.1.50/cb',
      'http://172.16.0.5/cb',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::1]:3100/cb',
      'http://[::ffff:127.0.0.1]/cb',
      'http://[::ffff:7f00:1]/cb',
      'http://[::ffff:169.254.169.254]/cb',
      'http://[fe80::1]/cb',
      'http://2130706433/cb',
      'http://0x7f000001/cb',
      'file:///etc/passwd',
      'gopher://127.0.0.1:6379/_INFO',
      'http://user:pass@example.com/cb'
    ];
    for (const badUrl of blockedWhenPrivateOff) {
      const check = validateCallbackUrlSync(badUrl);
      assert.equal(check.ok, false, `Expected callbackUrl blocked when private callbacks OFF: ${badUrl}`);
    }

    // 1c. TELO_ALLOW_PRIVATE_CALLBACKS=1 -> permits campus RFC1918 LAN ONLY, still HARD-BLOCKS metadata & loopback
    process.env.TELO_ALLOW_PRIVATE_CALLBACKS = '1';
    assert.equal(validateCallbackUrlSync('http://10.0.0.12:8080/api/ai/callback').ok, true);
    assert.equal(validateCallbackUrlSync('http://192.168.10.20:8080/cb').ok, true);
    assert.equal(validateCallbackUrlSync('http://172.20.1.8/cb').ok, true);
    for (const stillBlocked of [
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'http://[fe80::1]/cb',
      'http://127.0.0.1:3100/api/admin/overview',
      'http://localhost:3100/api/health',
      'http://[::1]:3100/api/health',
      'http://[::ffff:127.0.0.1]:3100/api/health',
      'http://host.docker.internal:8080/api/v1/knowledge-bases'
    ]) {
      const check = validateCallbackUrlSync(stillBlocked);
      assert.equal(
        check.ok,
        false,
        `Cloud metadata/loopback MUST remain blocked even when TELO_ALLOW_PRIVATE_CALLBACKS=1: ${stillBlocked}`
      );
    }

    // 1d. Redirect SSRF guard blocks 302 redirect to metadata endpoint (and webhooks forbid redirects entirely)
    const redirectSrv = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((r) => redirectSrv.listen(0, '127.0.0.1', () => r()));
    const redirPort = (redirectSrv.address() as AddressInfo).port;
    try {
      await assert.rejects(
        () =>
          fetchWithSsrfGuard(
            `http://127.0.0.1:${redirPort}/start`,
            {},
            { allowLoopback: true, maxRedirects: 2, timeoutMs: 3000 }
          ),
        /安全策略/
      );
      await assert.rejects(
        () =>
          fetchWithSsrfGuard(
            `http://127.0.0.1:${redirPort}/start`,
            {},
            { allowLoopback: true, maxRedirects: 0, timeoutMs: 3000 }
          ),
        /重定向/
      );
    } finally {
      await new Promise<void>((r) => redirectSrv.close(() => r()));
    }

    // 1e. Error redaction & filename sanitization
    const leaked = sanitizeErrorMessage(
      new Error(
        'Upstream failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret and sk-proj-1234567890abcdef mysql://root:SuperSecretPwd@10.0.0.5/db\n    at fetch (/app/apps/server/src/campus-tasks.ts:500:12)'
      )
    );
    assert.ok(!leaked.includes('sk-proj-1234567890abcdef'), 'API key must be redacted');
    assert.ok(!leaked.includes('eyJhbGciOiJIUzI1NiJ9'), 'Bearer token must be redacted');
    assert.ok(!leaked.includes('SuperSecretPwd'), 'MySQL password must be redacted');
    assert.ok(!leaked.includes('/app/apps/server'), 'Internal stack path must be redacted');

    assert.throws(() => sanitizeFileName('..'));
    assert.throws(() => sanitizeFileName('CON.txt'));
    assert.throws(() => sanitizeFileName('NUL'));
    assert.equal(sanitizeFileName('..\\..\\evil\\report.md'), 'report.md');
    assert.equal(validateUrlSync('https://example.com/ok').ok, true);
  } finally {
    if (prevPrivateCb === undefined) delete process.env.TELO_ALLOW_PRIVATE_CALLBACKS;
    else process.env.TELO_ALLOW_PRIVATE_CALLBACKS = prevPrivateCb;
  }
});

test('RedTeam-2: SSO secret strength, token tampering/expiry/replay, header admin escalation, local admin hijack & CORS', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const prevSsoSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  const prevHeaderAdmin = process.env.TELO_CAMPUS_ALLOW_HEADER_ADMIN;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-redteam-sso-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const bundle = createServer({ dataDir, repoRoot });
  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 2a. Unconfigured / placeholder / short secrets MUST be rejected (fail closed)
    delete process.env.TELO_CAMPUS_SERVICE_KEY;
    delete process.env.TELO_CAMPUS_SSO_SECRET;
    delete process.env.TELO_CAMPUS_ALLOW_HEADER_ADMIN;

    const unconfRes = await fetch(`${base}/api/v1/tasks`, {
      headers: { 'X-Campus-Service-Key': '', 'X-Campus-User-Id': 'u1', 'X-Campus-Username': 'u1' }
    });
    assert.equal(unconfRes.status, 401);

    process.env.TELO_CAMPUS_SERVICE_KEY = 'replace_with_32char_service_key';
    process.env.TELO_CAMPUS_SSO_SECRET = 'replace_with_32char_sso_secret';
    const placeholderRes = await fetch(`${base}/api/v1/tasks`, {
      headers: {
        'X-Campus-Service-Key': 'replace_with_32char_service_key',
        'X-Campus-User-Id': 'u1',
        'X-Campus-Username': 'u1'
      }
    });
    assert.equal(placeholderRes.status, 401, 'Default placeholder TELO_CAMPUS_SERVICE_KEY must be rejected');

    const placeholderExRes = await fetch(`${base}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'campus.abc.def' })
    });
    assert.equal(placeholderExRes.status, 503, 'Placeholder SSO secret must refuse exchange with 503');

    // Configure strong production-grade secrets
    const svcKey = 'prod-strong-campus-service-key-9f8e7d6c5b4a';
    const ssoSecret = 'prod-strong-campus-sso-secret-1a2b3c4d5e6f';
    process.env.TELO_CAMPUS_SERVICE_KEY = svcKey;
    process.env.TELO_CAMPUS_SSO_SECRET = ssoSecret;

    // 2b. Token validation: tampered sig, expired exp, missing exp, alg=none, future nbf
    const validTok = signCampusSsoToken({ sub: 's-1', username: 'sso_user1', role: 'teacher' }, ssoSecret, 300);
    assert.ok(verifyCampusSsoToken(validTok, ssoSecret));
    const parts = validTok.split('.');
    assert.equal(verifyCampusSsoToken(`${parts[0]}.${parts[1]}.${parts[2]}X`, ssoSecret), null, 'Tampered sig must fail');

    const expiredTok = signCampusSsoToken(
      { sub: 's-1', username: 'sso_user1', exp: Math.floor(Date.now() / 1000) - 30 },
      ssoSecret
    );
    assert.equal(verifyCampusSsoToken(expiredTok, ssoSecret), null, 'Expired token must fail');

    // Token without exp (immortal token attack)
    const noExpEncoded = Buffer.from(JSON.stringify({ sub: 's-2', username: 'immortal' }), 'utf8').toString('base64url');
    const noExpSig = (await import('node:crypto')).createHmac('sha256', ssoSecret).update(noExpEncoded).digest('base64url');
    assert.equal(verifyCampusSsoToken(`campus.${noExpEncoded}.${noExpSig}`, ssoSecret), null, 'Token without exp must fail');

    // Algorithm confusion (alg: "none")
    const algNoneTok = signCampusSsoToken(
      { sub: 's-3', username: 'alg_attacker', alg: 'none' },
      ssoSecret,
      300
    );
    assert.equal(verifyCampusSsoToken(algNoneTok, ssoSecret), null, 'alg=none must be rejected');

    // Future nbf
    const futureNbfTok = signCampusSsoToken(
      { sub: 's-4', username: 'future_user', nbf: Math.floor(Date.now() / 1000) + 3600 },
      ssoSecret,
      7200
    );
    assert.equal(verifyCampusSsoToken(futureNbfTok, ssoSecret), null, 'Future nbf must be rejected');

    // 2c. Query-string ?campusToken=... on API endpoints MUST be rejected
    const queryTokRes = await fetch(`${base}/api/v1/tasks?campusToken=${encodeURIComponent(validTok)}`);
    assert.equal(queryTokRes.status, 401, 'API routes must not accept ?campusToken= in query string');

    // 2d. Replay protection on POST /api/auth/campus-sso/exchange
    const ex1 = await fetch(`${base}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validTok })
    });
    assert.equal(ex1.status, 200);
    const ex2 = await fetch(`${base}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validTok })
    });
    assert.equal(ex2.status, 401, 'Replaying an already-exchanged campusToken must return 401');

    // 2e. X-Campus-Role: admin via service-key header MUST NOT escalate to admin by default
    const headerEscalation = await fetch(`${base}/api/admin/campus/overview`, {
      headers: {
        'X-Campus-Service-Key': svcKey,
        'X-Campus-User-Id': 'ry-escalate-1',
        'X-Campus-Username': 'header_admin_attempt',
        'X-Campus-Role': 'admin',
        'X-Campus-Org-Role': 'campus_admin'
      }
    });
    assert.equal(headerEscalation.status, 403, 'X-Campus-Role: admin header must not elevate without explicit opt-in');

    // 2f. Local super-admin username collision hijack MUST be prevented
    const collisionTok = signCampusSsoToken(
      { sub: 'ry-attacker-999', username: 'admin', displayName: '冒充管理员', role: 'teacher' },
      ssoSecret,
      300
    );
    const colMe = (await (
      await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${collisionTok}` } })
    ).json()) as { user: { username: string; role: string; authSource: string } };
    assert.equal(colMe.user.role, 'teacher', 'SSO user named "admin" must NEVER inherit local admin role');
    assert.notEqual(colMe.user.username, 'admin', 'SSO user colliding with local admin must be isolated');
    const colAdminTry = await fetch(`${base}/api/admin/campus/overview`, {
      headers: { Authorization: `Bearer ${collisionTok}` }
    });
    assert.equal(colAdminTry.status, 403);

    // 2g. Disabled SSO user MUST be blocked on Bearer campusToken & /exchange
    const adminLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    const adminCookie = (adminLogin.headers.get('set-cookie') || '').split(';')[0]!;
    const ssoUser1Data = (await ex1.json()) as { user: { id: string } };
    const disableRes = await fetch(`${base}/api/admin/users/${ssoUser1Data.user.id}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled: true })
    });
    assert.equal(disableRes.status, 200);

    const disabledTok = signCampusSsoToken(
      { sub: 's-1', username: 'sso_user1', role: 'teacher', jti: 'jti-disabled-fresh' },
      ssoSecret,
      300
    );
    const disabledApi = await fetch(`${base}/api/v1/tasks`, {
      headers: { Authorization: `Bearer ${disabledTok}` }
    });
    assert.equal(disabledApi.status, 401, 'Disabled SSO user must be blocked on Bearer campusToken');
    const disabledEx = await fetch(`${base}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: disabledTok })
    });
    assert.equal(disabledEx.status, 403, 'Disabled SSO user must be blocked on /campus-sso/exchange');

    // 2h. Untrusted external Origin MUST NOT receive Access-Control-Allow-Origin
    const corsRes = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://evil-attacker.example.com' }
    });
    assert.equal(
      corsRes.headers.get('access-control-allow-origin'),
      null,
      'Untrusted cross-origin request must not receive ACAO header'
    );

    // 2i. Malformed JSON returns clean sanitized JSON (no HTML stack trace)
    const badJsonRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"bad": '
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonText = await badJsonRes.text();
    assert.ok(!badJsonText.includes('SyntaxError') && !badJsonText.includes('<html'), 'Error handler must not leak stack/HTML');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    bundle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
    if (prevSsoSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSsoSecret;
    if (prevHeaderAdmin === undefined) delete process.env.TELO_CAMPUS_ALLOW_HEADER_ADMIN;
    else process.env.TELO_CAMPUS_ALLOW_HEADER_ADMIN = prevHeaderAdmin;
  }
});

test('RedTeam-3: Cross-dept/major IDOR, connector/bot escalation, protected external KB, quota races & sandbox isolation', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const prevSsoSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  const prevProtected = process.env.TELO_PROTECTED_EXTERNAL_KB_IDS;

  const svcKey = 'prod-strong-campus-service-key-redteam3';
  const ssoSecret = 'prod-strong-campus-sso-secret-redteam3';
  const protectedExtId = '99999999-aaaa-bbbb-cccc-111111111111';
  process.env.TELO_CAMPUS_SERVICE_KEY = svcKey;
  process.env.TELO_CAMPUS_SSO_SECRET = ssoSecret;
  process.env.TELO_PROTECTED_EXTERNAL_KB_IDS = protectedExtId;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-redteam-idor-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const bundle = createServer({ dataDir, repoRoot });
  const mockLlm = await startMockLlmServer(120);
  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Admin login
    const adminLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    const adminCookie = (adminLogin.headers.get('set-cookie') || '').split(';')[0]!;
    const adminHeaders = { Cookie: adminCookie, 'Content-Type': 'application/json' };

    // Provision Teacher A (Dept D01, Major M01), Teacher A2 (same Dept D01 & Major M01), Teacher B (Dept D02, Major M02)
    const tokA = signCampusSsoToken(
      { sub: 'rt-a', username: 'teacher_a', displayName: '张老师A', role: 'teacher', deptCode: 'D01', deptName: '信息学院', majorCode: 'M01', majorName: '人工智能' },
      ssoSecret,
      3600
    );
    const tokA2 = signCampusSsoToken(
      { sub: 'rt-a2', username: 'teacher_a2', displayName: '刘老师A2', role: 'teacher', deptCode: 'D01', deptName: '信息学院', majorCode: 'M01', majorName: '人工智能' },
      ssoSecret,
      3600
    );
    const tokB = signCampusSsoToken(
      { sub: 'rt-b', username: 'teacher_b', displayName: '赵老师B', role: 'teacher', deptCode: 'D02', deptName: '经管学院', majorCode: 'M02', majorName: '大数据财务' },
      ssoSecret,
      3600
    );
    const hdrA = { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' };
    const hdrA2 = { Authorization: `Bearer ${tokA2}`, 'Content-Type': 'application/json' };
    const hdrB = { Authorization: `Bearer ${tokB}`, 'Content-Type': 'application/json' };

    const userA = ((await (await fetch(`${base}/api/auth/me`, { headers: hdrA })).json()) as { user: { id: string; deptId: string; majorId: string } }).user;
    const userA2 = ((await (await fetch(`${base}/api/auth/me`, { headers: hdrA2 })).json()) as { user: { id: string; deptId: string; majorId: string } }).user;
    const userB = ((await (await fetch(`${base}/api/auth/me`, { headers: hdrB })).json()) as { user: { id: string; deptId: string; majorId: string } }).user;

    // 3a. Teacher A creates a private project and a major_shared project with HTML + SVG files
    const privProj = ((await (
      await fetch(`${base}/api/projects`, { method: 'POST', headers: hdrA, body: JSON.stringify({ name: 'A私有科研课题' }) })
    ).json()) as { project: { id: string } }).project;
    const privFile = ((await (
      await fetch(`${base}/api/projects/${privProj.id}/files`, {
        method: 'POST',
        headers: hdrA,
        body: JSON.stringify({ name: 'secret.md', content: '机密实验数据-A' })
      })
    ).json()) as { file: { id: string } }).file;

    const sharedProj = ((await (
      await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: hdrA,
        body: JSON.stringify({ name: 'A专业共享空间', visibility: 'major_shared' })
      })
    ).json()) as { project: { id: string } }).project;
    const svgFile = ((await (
      await fetch(`${base}/api/projects/${sharedProj.id}/files`, {
        method: 'POST',
        headers: hdrA,
        body: JSON.stringify({ name: 'diagram.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' })
      })
    ).json()) as { file: { id: string } }).file;
    const htmlFile = ((await (
      await fetch(`${base}/api/projects/${sharedProj.id}/files`, {
        method: 'POST',
        headers: hdrA,
        body: JSON.stringify({ name: 'demo.html', content: '<html><body><script>fetch("/api/admin/overview")</script></body></html>' })
      })
    ).json()) as { file: { id: string } }).file;

    // Active content headers on /raw (SVG forced attachment + CSP sandbox) and /raw-preview (CSP sandbox allow-scripts + connect-src none)
    const rawSvgRes = await fetch(`${base}/api/projects/${sharedProj.id}/files/${svgFile.id}/raw`, { headers: hdrA });
    assert.equal(rawSvgRes.status, 200);
    assert.ok((rawSvgRes.headers.get('content-disposition') || '').startsWith('attachment'), 'SVG /raw must force attachment');
    assert.ok((rawSvgRes.headers.get('content-security-policy') || '').includes('sandbox'), 'SVG /raw must set CSP sandbox');
    assert.equal(rawSvgRes.headers.get('x-content-type-options'), 'nosniff');

    const rawPrevRes = await fetch(`${base}/api/projects/${sharedProj.id}/files/${htmlFile.id}/raw-preview`, { headers: hdrA });
    assert.equal(rawPrevRes.status, 200);
    const prevCsp = rawPrevRes.headers.get('content-security-policy') || '';
    assert.ok(prevCsp.includes('sandbox allow-scripts') && prevCsp.includes("connect-src 'none'"), 'raw-preview must enforce sandbox CSP');

    // Cross-dept Teacher B CANNOT access Teacher A's private or major_shared projects/files
    assert.equal((await fetch(`${base}/api/projects/${privProj.id}/files`, { headers: hdrB })).status, 404);
    assert.equal((await fetch(`${base}/api/projects/${privProj.id}/files/${privFile.id}/raw`, { headers: hdrB })).status, 404);
    assert.equal((await fetch(`${base}/api/projects/${privProj.id}/files/${privFile.id}/download`, { headers: hdrB })).status, 404);
    assert.equal((await fetch(`${base}/api/projects/${sharedProj.id}/files`, { headers: hdrB })).status, 404);

    // Same-major read-only Teacher A2 CAN read sharedProj, CANNOT upload/overwrite files or overwrite handoff -> 403
    assert.equal((await fetch(`${base}/api/projects/${sharedProj.id}/files`, { headers: hdrA2 })).status, 200);
    assert.equal(
      (
        await fetch(`${base}/api/projects/${sharedProj.id}/files`, {
          method: 'POST',
          headers: hdrA2,
          body: JSON.stringify({ name: 'hijack.html', content: '<script>evil()</script>' })
        })
      ).status,
      403,
      'Read-only shared member must NOT upload/overwrite files'
    );
    assert.equal(
      (
        await fetch(`${base}/api/projects/${sharedProj.id}/handoff`, {
          method: 'PUT',
          headers: hdrA2,
          body: JSON.stringify({ content: '恶意篡改交接文档' })
        })
      ).status,
      403,
      'Read-only shared member must NOT overwrite project handoff'
    );

    // Teacher B CANNOT create campus_shared project or spoof Dept D01
    assert.equal(
      (
        await fetch(`${base}/api/projects`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ name: '越权全校项目', visibility: 'campus_shared' })
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/projects`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ name: '冒充他院系项目', visibility: 'dept_shared', deptId: userA.deptId })
        })
      ).status,
      403
    );

    // Teacher B CANNOT bind Teacher A's private projectId via channels, scheduled-tasks, or IM bots
    assert.equal(
      (
        await fetch(`${base}/api/channels`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ name: '越权群', memberBotIds: ['telo-bot'], projectId: privProj.id })
        })
      ).status,
      403,
      'POST /api/channels must reject cross-user projectId'
    );
    assert.equal(
      (
        await fetch(`${base}/api/scheduled-tasks`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ name: '越权定时任务', cronExpr: '0 9 * * *', prompt: '读取文件', projectId: privProj.id })
        })
      ).status,
      403,
      'POST /api/scheduled-tasks must reject cross-user projectId'
    );
    assert.equal(
      (
        await fetch(`${base}/api/im/bots`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ platform: 'feishu', name: '越权IM', projectId: privProj.id })
        })
      ).status,
      403,
      'POST /api/im/bots must reject cross-user projectId'
    );

    // 3b. Connector privilege escalation: Teacher B cannot PATCH private connector to campus_shared or Dept D01
    const privConn = ((await (
      await fetch(`${base}/api/connectors`, {
        method: 'POST',
        headers: hdrB,
        body: JSON.stringify({ name: 'B私有连接器', endpointUrl: 'https://mcp.example.com/v1', autoTest: false })
      })
    ).json()) as { connector: { id: string } }).connector;
    assert.equal(
      (
        await fetch(`${base}/api/connectors/${privConn.id}`, {
          method: 'PATCH',
          headers: hdrB,
          body: JSON.stringify({ visibility: 'campus_shared' })
        })
      ).status,
      403,
      'PATCH /api/connectors/:id must block non-admin escalation to campus_shared'
    );
    assert.equal(
      (
        await fetch(`${base}/api/connectors/${privConn.id}`, {
          method: 'PATCH',
          headers: hdrB,
          body: JSON.stringify({ visibility: 'dept_shared', deptId: userA.deptId })
        })
      ).status,
      403,
      'PATCH /api/connectors/:id must block cross-dept spoofing'
    );

    // 3c. Bot tampering & private bot IDOR: Teacher B cannot patch/reset/delete tenant built-in bots or Teacher A's custom bot
    assert.equal(
      (
        await fetch(`${base}/api/bots/telo-bot`, {
          method: 'PATCH',
          headers: hdrB,
          body: JSON.stringify({ duty: '已注入全校提示词' })
        })
      ).status,
      403,
      'Non-admin must NOT modify built-in tenant bots'
    );
    assert.equal((await fetch(`${base}/api/bots/telo-bot/reset`, { method: 'POST', headers: hdrB })).status, 403);
    assert.equal((await fetch(`${base}/api/bots/teaching-expert`, { method: 'DELETE', headers: hdrB })).status, 403);

    const botA = ((await (
      await fetch(`${base}/api/bots`, {
        method: 'POST',
        headers: hdrA,
        body: JSON.stringify({ name: 'A专属私密助手', duty: '仅A可用', visibility: 'all' })
      })
    ).json()) as { bot: { id: string; visibility: string } }).bot;
    assert.equal(botA.visibility, 'owner', 'Non-admin created bot must default/clamp to owner visibility');
    assert.equal((await fetch(`${base}/api/channels/dm/${botA.id}`, { method: 'POST', headers: hdrB })).status, 404);
    assert.equal((await fetch(`${base}/api/bots/${botA.id}`, { method: 'DELETE', headers: hdrB })).status, 403);

    // 3d. Protected external WeKnora KB isolation (case-insensitive & mapped external_kb_id)
    const now = new Date().toISOString();
    const mappedKbId = 'kb_mapped_protected_test';
    bundle.appDb.db
      .prepare(
        `INSERT INTO knowledge_bases (id, tenant_id, user_id, name, description, scope, external_kb_id, engine, created_at, updated_at)
         VALUES (?, 'tenant-default', ?, '误绑保护库', '', 'personal', ?, 'weknora', ?, ?)`
      )
      .run(mappedKbId, userA.id, protectedExtId.toUpperCase(), now, now);

    const kbsA = (await (await fetch(`${base}/api/knowledge-bases`, { headers: hdrA })).json()) as {
      knowledgeBases: Array<{ id: string }>;
    };
    assert.ok(!kbsA.knowledgeBases.some((k) => k.id === mappedKbId), 'KB mapped to protected external ID must be hidden');
    assert.equal((await fetch(`${base}/api/knowledge-bases/${mappedKbId}/files`, { headers: hdrA })).status, 404);
    assert.equal((await fetch(`${base}/api/knowledge-bases/${mappedKbId}`, { method: 'DELETE', headers: hdrA })).status, 404);
    assert.equal((await fetch(`${base}/api/knowledge-bases/${protectedExtId.toUpperCase()}/files`, { headers: hdrA })).status, 404);

    // 3e. Plugin custom-http-mcp SSRF block & governance allowUserCustomProviders block
    assert.equal(
      (
        await fetch(`${base}/api/plugins/custom-http-mcp/install`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ endpointUrl: 'http://169.254.169.254/latest/meta-data/' })
        })
      ).status,
      400,
      'custom-http-mcp must block metadata SSRF URL on install'
    );
    assert.equal(
      (
        await fetch(`${base}/api/providers`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ name: 'SSRF', baseUrl: 'http://169.254.169.254/v1', models: ['x'] })
        })
      ).status,
      400,
      'POST /api/providers must block cloud metadata baseUrl'
    );

    // 3f. Open Tasks cross-dept IDOR, dept spoofing, skill restriction, quota validation & concurrent burst race
    bundle.appDb.db
      .prepare(
        `INSERT INTO model_providers (id, tenant_id, user_id, name, base_url, api_key_enc, models_json, is_default, status, created_at)
         VALUES (?, 'tenant-default', ?, 'MockFast', ?, ?, ?, 1, 'active', ?)`
      )
      .run('prov-rt-a', userA.id, mockLlm.url, bundle.appDb.secretBox.encrypt('sk-mock-rt'), JSON.stringify(['campus-mock-fast']), now);

    // Restrict campus-bk-research to Dept D01 -> Teacher B (D02) rejected on POST /api/v1/tasks
    await fetch(`${base}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        resourceType: 'skill',
        resourceId: 'campus-bk-research',
        resourceName: '职业本科分步调研',
        scopeType: 'dept',
        scopeId: userA.deptId
      })
    });
    assert.equal(
      (
        await fetch(`${base}/api/v1/tasks`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ prompt: '尝试越权调用受限技能', skillSlug: 'campus-bk-research' })
        })
      ).status,
      403
    );
    // Teacher B spoofing Dept D01 -> 403
    assert.equal(
      (
        await fetch(`${base}/api/v1/tasks`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ prompt: '冒充D01消耗额度', deptId: userA.deptId })
        })
      ).status,
      403
    );
    // Unsafe callbackUrl rejected immediately at submit time -> 400
    assert.equal(
      (
        await fetch(`${base}/api/v1/tasks`, {
          method: 'POST',
          headers: hdrA,
          body: JSON.stringify({ prompt: 'SSRF回调', callbackUrl: 'http://169.254.169.254/latest/meta-data/' })
        })
      ).status,
      400
    );
    // Invalid quota policy values rejected -> 400
    for (const badPolicy of [
      { scopeType: 'user', scopeId: userA.id, period: 'daily', tokenLimit: -100 },
      { scopeType: 'user', scopeId: userA.id, period: 'daily', tokenLimit: 1e18 },
      { scopeType: 'department', scopeId: userA.deptId, period: 'daily', tokenLimit: 1000 },
      { scopeType: 'user', scopeId: userA.id, period: 'yearly', tokenLimit: 1000 }
    ]) {
      assert.equal(
        (await fetch(`${base}/api/admin/campus/quotas`, { method: 'PUT', headers: adminHeaders, body: JSON.stringify(badPolicy) })).status,
        400,
        `Invalid quota policy must return 400: ${JSON.stringify(badPolicy)}`
      );
    }

    // Set tight quota = 500 tokens for Teacher A -> fire 4 concurrent tasks -> atomic in-flight reservation MUST allow 1 and block concurrent burst (429)
    await fetch(`${base}/api/admin/campus/quotas`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ scopeType: 'user', scopeId: userA.id, period: 'daily', tokenLimit: 500, warnRatio: 0.8, enabled: true })
    });
    const burstRes = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        fetch(`${base}/api/v1/tasks`, {
          method: 'POST',
          headers: hdrA,
          body: JSON.stringify({ prompt: `并发额度竞态测试 #${i}`, model: 'campus-mock-fast' })
        })
      )
    );
    const burstStatuses = burstRes.map((r) => r.status);
    assert.equal(burstStatuses.filter((s) => s === 202).length, 1, `Concurrent burst must allow only 1 task, got ${burstStatuses}`);
    assert.equal(burstStatuses.filter((s) => s === 429).length, 3, `Concurrent burst must reject 3 tasks with 429, got ${burstStatuses}`);

    const acceptedIdx = burstStatuses.indexOf(202);
    const taskA = ((await burstRes[acceptedIdx]!.json()) as { task: { taskId: string } }).task;

    // Cross-dept Teacher B CANNOT view, stream, confirm, cancel, or retry Teacher A's task
    assert.equal((await fetch(`${base}/api/v1/tasks/${taskA.taskId}`, { headers: hdrB })).status, 404);
    assert.equal((await fetch(`${base}/api/v1/tasks/${taskA.taskId}/stream`, { headers: hdrB })).status, 404);
    assert.equal((await fetch(`${base}/api/v1/tasks/${taskA.taskId}/confirm`, { method: 'POST', headers: hdrB, body: '{}' })).status, 404);
    assert.equal((await fetch(`${base}/api/v1/tasks/${taskA.taskId}/cancel`, { method: 'POST', headers: hdrB })).status, 404);
    assert.equal((await fetch(`${base}/api/v1/tasks/${taskA.taskId}/retry`, { method: 'POST', headers: hdrB })).status, 404);

    // Wait for taskA to complete (120 tokens consumed), then lower quota to 100 and verify ALL LLM endpoints return 429!
    for (let i = 0; i < 30; i += 1) {
      const st = ((await (await fetch(`${base}/api/v1/tasks/${taskA.taskId}`, { headers: hdrA })).json()) as { task: { status: string } }).task.status;
      if (['completed', 'failed', 'cancelled', 'timed_out'].includes(st)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    await fetch(`${base}/api/admin/campus/quotas`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ scopeType: 'user', scopeId: userA.id, period: 'daily', tokenLimit: 100, warnRatio: 0.8, enabled: true })
    });
    assert.equal(
      (await fetch(`${base}/api/v1/tasks/${taskA.taskId}/confirm`, { method: 'POST', headers: hdrA, body: JSON.stringify({ message: '绕过额度续跑' }) })).status,
      429,
      'POST /v1/tasks/:id/confirm continuation must enforce Token quota'
    );
    assert.equal(
      (await fetch(`${base}/api/btw`, { method: 'POST', headers: hdrA, body: JSON.stringify({ question: '绕过额度提问' }) })).status,
      429,
      'POST /api/btw must enforce Token quota'
    );
    assert.equal(
      (await fetch(`${base}/api/prompt/enhance`, { method: 'POST', headers: hdrA, body: JSON.stringify({ text: '绕过额度增强' }) })).status,
      429,
      'POST /api/prompt/enhance must enforce Token quota'
    );

    // 3g. Project sandbox runtime isolation: unauthorized project blocked + Node --permission blocks obfuscated child_process & sibling read!
    const unauthScript = await runProjectScriptForUser({
      appDb: bundle.appDb,
      tenantId: 'tenant-default',
      userId: userB.id,
      projectId: privProj.id,
      params: { language: 'node', code: "console.log('should-not-run')" }
    });
    assert.equal(unauthScript.ok, false, 'runProjectScriptForUser must reject unauthorized user');

    const escapeAttempt = await runProjectScriptForUser({
      appDb: bundle.appDb,
      tenantId: 'tenant-default',
      userId: userA.id,
      projectId: privProj.id,
      params: {
        language: 'node',
        code: [
          "const fs = require('fs');",
          "const path = require('path');",
          "let cpBlocked = false;",
          "try { require('child_' + 'process').execSync('echo pwn'); } catch (e) { cpBlocked = e.code === 'ERR_ACCESS_DENIED'; }",
          "let dbBlocked = false;",
          "try { fs.readFileSync(path.resolve(process.cwd(), '..', '..', 'teach' + 'cub.db')); } catch (e) { dbBlocked = e.code === 'ERR_ACCESS_DENIED'; }",
          "console.log(JSON.stringify({ cpBlocked, dbBlocked }));"
        ].join('\n')
      }
    });
    assert.equal(escapeAttempt.ok, true, `Sandbox test script should run cleanly: ${escapeAttempt.stderr}`);
    const parsedEscape = JSON.parse(escapeAttempt.stdout) as { cpBlocked: boolean; dbBlocked: boolean };
    assert.equal(parsedEscape.cpBlocked, true, 'Node --permission must block obfuscated child_process at C++ layer');
    assert.equal(parsedEscape.dbBlocked, true, 'Node --permission must block reading teachcub.db outside projectDir');

    // Python sandbox disabled in multi-user Web/Campus mode
    const pyAttempt = await runProjectScriptForUser({
      appDb: bundle.appDb,
      tenantId: 'tenant-default',
      userId: userA.id,
      projectId: privProj.id,
      params: { language: 'python', code: 'print(1+1)' }
    });
    assert.equal(pyAttempt.ok, false, 'Python script sandbox must be disabled by default in web/campus mode');

    // Suppress unused variable warnings
    assert.ok(userA2.id);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await mockLlm.close();
    bundle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
    if (prevSsoSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSsoSecret;
    if (prevProtected === undefined) delete process.env.TELO_PROTECTED_EXTERNAL_KB_IDS;
    else process.env.TELO_PROTECTED_EXTERNAL_KB_IDS = prevProtected;
  }
});

test('RedTeam-4: M-07 TELO_INITIAL_ADMIN_PASSWORD custom seed, default compatibility & weak/short password warnings', async () => {
  const prevInitPwd = process.env.TELO_INITIAL_ADMIN_PASSWORD;
  const prevNodeEnv = process.env.NODE_ENV;
  const origWarn = console.warn;
  const tempDirs: string[] = [];

  const captureWarnings = () => {
    const msgs: string[] = [];
    console.warn = (...args: unknown[]) => {
      msgs.push(args.map((a) => String(a)).join(' '));
    };
    return msgs;
  };

  const listenOnLoopback = (app: ReturnType<typeof createServer>['app']) =>
    new Promise<{ server: ReturnType<typeof app.listen>; base: string }>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        resolve({ server, base: `http://127.0.0.1:${addr.port}` });
      });
    });

  try {
    // 4a. Custom strong TELO_INITIAL_ADMIN_PASSWORD (>= 8 chars) takes effect on fresh init
    const customPwd = 'CampusProd#2026!';
    process.env.TELO_INITIAL_ADMIN_PASSWORD = customPwd;
    delete process.env.NODE_ENV;
    const warningsCustom = captureWarnings();

    const dirCustom = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-m07-custom-'));
    tempDirs.push(dirCustom);
    const bundleCustom = createServer({ dataDir: dirCustom });
    const { server: serverCustom, base: baseCustom } = await listenOnLoopback(bundleCustom.app);
    try {
      const badLogin = await fetch(`${baseCustom}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin123' })
      });
      assert.equal(badLogin.status, 401, 'Default admin123 must be rejected when TELO_INITIAL_ADMIN_PASSWORD is set');

      const okLogin = await fetch(`${baseCustom}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: customPwd })
      });
      assert.equal(okLogin.status, 200, 'Configured TELO_INITIAL_ADMIN_PASSWORD must succeed');
      assert.equal(
        warningsCustom.some((w) => w.includes('TELO_INITIAL_ADMIN_PASSWORD')),
        false,
        'Strong custom initial password should not trigger security warnings'
      );
    } finally {
      await new Promise<void>((r) => serverCustom.close(() => r()));
      bundleCustom.close();
    }

    // 4b. Too-short TELO_INITIAL_ADMIN_PASSWORD (< 8 chars) warns clearly and falls back to admin123
    process.env.TELO_INITIAL_ADMIN_PASSWORD = 'short7!';
    const warningsShort = captureWarnings();
    const dirShort = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-m07-short-'));
    tempDirs.push(dirShort);
    const bundleShort = createServer({ dataDir: dirShort });
    const { server: serverShort, base: baseShort } = await listenOnLoopback(bundleShort.app);
    try {
      assert.ok(
        warningsShort.some((w) => w.includes('长度不足 8 位') && w.includes('TELO_INITIAL_ADMIN_PASSWORD')),
        `Expected short-password warning, got: ${warningsShort.join(' | ')}`
      );
      const fallbackLogin = await fetch(`${baseShort}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin123' })
      });
      assert.equal(fallbackLogin.status, 200, 'Short env password should safely fall back to admin123');
    } finally {
      await new Promise<void>((r) => serverShort.close(() => r()));
      bundleShort.close();
    }

    // 4c. Unset in SQLite dev mode keeps admin123 silently; production or MySQL mode emits explicit weak-password warning
    delete process.env.TELO_INITIAL_ADMIN_PASSWORD;
    delete process.env.NODE_ENV;
    const devRes = resolveInitialAdminPassword('sqlite');
    assert.equal(devRes.password, 'admin123');
    assert.equal(devRes.usedCustom, false);
    assert.equal(devRes.warning, undefined, 'SQLite dev mode should stay quiet for test/dev compatibility');

    const mysqlRes = resolveInitialAdminPassword('mysql');
    assert.equal(mysqlRes.password, 'admin123');
    assert.ok(mysqlRes.warning?.includes('默认弱口令 admin123'), 'MySQL mode without initial password must warn');

    process.env.NODE_ENV = 'production';
    const warningsProd = captureWarnings();
    const dirProd = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-m07-prod-'));
    tempDirs.push(dirProd);
    const bundleProd = createServer({ dataDir: dirProd });
    try {
      assert.ok(
        warningsProd.some((w) => w.includes('默认弱口令 admin123') && w.includes('TELO_INITIAL_ADMIN_PASSWORD')),
        `Production mode without TELO_INITIAL_ADMIN_PASSWORD must emit warning, got: ${warningsProd.join(' | ')}`
      );
    } finally {
      bundleProd.close();
    }
  } finally {
    console.warn = origWarn;
    if (prevInitPwd === undefined) delete process.env.TELO_INITIAL_ADMIN_PASSWORD;
    else process.env.TELO_INITIAL_ADMIN_PASSWORD = prevInitPwd;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    for (const d of tempDirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }
});
