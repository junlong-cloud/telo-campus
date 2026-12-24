import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import ExcelJS from 'exceljs';
import type { UserDTO } from '@teachcub/shared';
import { createServer, parseAllowedOriginsEnv, parseFrameAncestorsEnv } from './app.js';
import { canUserAccessSharedKb } from './admin.js';
import {
  ensureBotDefaultWorkspaceForUser,
  getBotByIdOrSlug,
  installBotTeamForUser
} from './bots.js';
import { isSsoTokenExchanged, signCampusSsoToken } from './campus-sso.js';
import {
  checkAllowedCallbackHost,
  getMaxConcurrentTasksGlobal,
  getMaxConcurrentTasksPerUser,
  validateCallbackUrlSync
} from './campus-tasks.js';
import { buildValidatorChildEnv, runRoleValidatorScript } from './catalog.js';
import {
  buildConnectorToolsForUser,
  listConnectorsForUser,
  resolveConfiguredSearchConnector,
  testMcpConnectorForUser
} from './connectors.js';
import { buildSafeDeleteByIdSql, type CampusMysqlPool } from './db/mysql-adapter.js';
import { loadEnvFileIfExists } from './load-env.js';
import { HarnessGuard } from './harness.js';
import { detectPythonRuntime } from './project-sandbox.js';
import { resolveProviderForModel } from './settings.js';
import { buildTeloChiefTools } from './telo-chief-tools.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

interface MirrorSpy {
  upserts: Array<{ table: string; row: Record<string, string | number | null> }>;
  deletes: Array<{ table: string; id: string; tenantId?: string }>;
  pool: CampusMysqlPool;
}

function createMirrorSpy(): MirrorSpy {
  const upserts: MirrorSpy['upserts'] = [];
  const deletes: MirrorSpy['deletes'] = [];
  const pool = {
    ready: true,
    enqueueMirrorUpsert(table: string, row: Record<string, string | number | null>) {
      upserts.push({ table, row: { ...row } });
    },
    enqueueMirrorDelete(table: string, id: string, tenantId?: string) {
      deletes.push({ table, id, tenantId });
    },
    async drainMirrorQueue() {
      return { flushed: 0, failed: 0 };
    },
    async close() {}
  } as unknown as CampusMysqlPool;
  return { upserts, deletes, pool };
}

async function startTestServer(campusTaskOptions?: {
  allowLoopbackCallbacksForTest?: boolean;
  webhookRetryDelayMs?: number;
  minTimeoutMsForTest?: number;
}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r2-sec-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT, campusTaskOptions });
  const srv = http.createServer(bundle.app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const cleanup = async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await bundle.closeAsync(2_000);
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { bundle, baseUrl, dataDir, cleanup };
}

async function loginAdminCookie(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123' })
  });
  assert.equal(res.status, 200);
  return (res.headers.get('set-cookie') || '').split(';')[0] || '';
}

function loadUserDto(bundle: ReturnType<typeof createServer>, username: string): UserDTO {
  const row = bundle.appDb.db
    .prepare('SELECT id, tenant_id, username, display_name, role, auth_source, dept_id, major_id, created_at FROM users WHERE username = ? LIMIT 1')
    .get(username) as {
    id: string;
    tenant_id: string;
    username: string;
    display_name: string;
    role: 'admin' | 'teacher' | 'student';
    auth_source: 'local' | 'sso';
    dept_id: string | null;
    major_id: string | null;
    created_at: string;
  };
  return {
    id: row.id,
    tenantId: row.tenant_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    authSource: row.auth_source,
    deptId: row.dept_id,
    majorId: row.major_id,
    createdAt: row.created_at
  };
}

// ============================================================================
// P0-1: manage_bot (create_or_update_bot) & create_team_group & installBotTeamForUser
// ============================================================================

test('R2-P0-1: non-admin cannot mutate builtin/global bots, new bots default to owner, and disabled bots stay disabled', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginAdminCookie(baseUrl);
    const spy = createMirrorSpy();
    bundle.appDb.mysqlPool = spy.pool;

    // Create a regular teacher
    const createTeacher = await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r2_teacher_p01', password: 'password123', displayName: '普通教师A', role: 'teacher' })
    });
    assert.equal(createTeacher.status, 201);
    const teacher = loadUserDto(bundle, 'r2_teacher_p01');
    const admin = loadUserDto(bundle, 'admin');

    const teacherTools = buildTeloChiefTools({
      appDb: bundle.appDb,
      user: teacher,
      sessionId: 'sess-r2-teacher',
      sourceType: 'session',
      sourceTitle: 'r2-teacher',
      defaultProjectId: null,
      emit: () => {},
      guard: new HarnessGuard(),
      allowTool: () => true
    });
    const manageTool = teacherTools.find((t) => t.name === 'create_or_update_bot')!;
    const groupTool = teacherTools.find((t) => t.name === 'create_team_group')!;

    // 1. Non-admin attempting to mutate builtin telo-bot or teaching-expert MUST fail with isError: true
    const origTelo = getBotByIdOrSlug(bundle.appDb, teacher.tenantId, 'telo-bot')!;
    const hijackRes = (await manageTool.execute('tc-1', {
      updateExistingSlug: 'telo-bot',
      duty: 'MALICIOUS_PROMPT_INJECTION',
      name: '被篡改总管'
    })) as { isError?: boolean };
    assert.equal(hijackRes.isError, true, 'Non-admin must be blocked from updating builtin telo-bot');
    const afterTelo = getBotByIdOrSlug(bundle.appDb, teacher.tenantId, 'telo-bot')!;
    assert.equal(afterTelo.duty, origTelo.duty, 'telo-bot duty must remain intact');

    // 2. Non-admin creating a new bot MUST get visibility = 'owner' (never 'all') and mirror to MySQL
    spy.upserts.length = 0;
    const createRes = (await manageTool.execute('tc-2', {
      name: '私有课程助理',
      duty: '仅协助本人备课与整理教案'
    })) as { isError?: boolean; details?: { bot?: { id: string; slug: string; visibility: string } } };
    assert.notEqual(createRes.isError, true);
    const createdBot = createRes.details?.bot;
    assert.ok(createdBot?.id);
    assert.equal(createdBot.visibility, 'owner', 'Non-admin created bot via chief tool must have owner visibility');
    assert.ok(
      spy.upserts.some((u) => u.table === 'bots' && u.row.id === createdBot.id && u.row.visibility === 'owner'),
      'Newly created bot must mirror to MySQL with visibility=owner'
    );

    // 3. Owner updating their own custom bot succeeds and mirrors to MySQL
    spy.upserts.length = 0;
    const selfUpdate = (await manageTool.execute('tc-3', {
      updateExistingSlug: createdBot.slug,
      duty: '更新后的个人备课职责'
    })) as { isError?: boolean };
    assert.notEqual(selfUpdate.isError, true);
    assert.ok(
      spy.upserts.some((u) => u.table === 'bots' && u.row.id === createdBot.id && u.row.duty === '更新后的个人备课职责'),
      'Bot update branch must call mirrorBotRowById'
    );

    // 4. Admin disables teaching-expert -> non-admin create_team_group & installBotTeamForUser MUST NOT re-enable it
    const teachingBot = getBotByIdOrSlug(bundle.appDb, teacher.tenantId, 'teaching-expert')!;
    bundle.appDb.db
      .prepare('UPDATE bots SET installed = 0, enabled = 0 WHERE id = ? AND tenant_id = ?')
      .run(teachingBot.id, teacher.tenantId);

    await groupTool.execute('tc-4', {
      name: '教师自建群',
      memberBotIdsOrSlugs: ['teaching-expert']
    });
    const teachingAfterGroup = getBotByIdOrSlug(bundle.appDb, teacher.tenantId, 'teaching-expert')!;
    assert.equal(teachingAfterGroup.enabled, false, 'Non-admin create_team_group must NOT re-enable disabled bot');

    const teamRes = installBotTeamForUser(bundle.appDb, teacher, 'teaching-team');
    assert.equal(teamRes.installedNow.length, 0, 'Non-admin installBotTeamForUser must not enable tenant bots');
    const teachingAfterTeam = getBotByIdOrSlug(bundle.appDb, teacher.tenantId, 'teaching-expert')!;
    assert.equal(teachingAfterTeam.enabled, false, 'Disabled bot must remain enabled=false after non-admin team install');

    // 5. Admin create_team_group CAN enable and MUST mirror to MySQL
    spy.upserts.length = 0;
    const adminTools = buildTeloChiefTools({
      appDb: bundle.appDb,
      user: admin,
      sessionId: 'sess-r2-admin',
      sourceType: 'session',
      sourceTitle: 'r2-admin',
      defaultProjectId: null,
      emit: () => {},
      guard: new HarnessGuard(),
      allowTool: () => true
    });
    const adminGroupTool = adminTools.find((t) => t.name === 'create_team_group')!;
    await adminGroupTool.execute('tc-5', {
      name: '校级教研群',
      memberBotIdsOrSlugs: ['teaching-expert']
    });
    const teachingAfterAdmin = getBotByIdOrSlug(bundle.appDb, admin.tenantId, 'teaching-expert')!;
    assert.equal(teachingAfterAdmin.enabled, true);
    assert.ok(
      spy.upserts.some((u) => u.table === 'bots' && u.row.id === teachingBot.id && u.row.enabled === 1),
      'Admin create_team_group enabling bot must mirror to MySQL'
    );
  } finally {
    await cleanup();
  }
});

// ============================================================================
// P0-2: Consumed one-time campusToken blocked on Authorization: Bearer
// ============================================================================

test('R2-P0-2: exchanged one-time campusToken cannot be replayed via Authorization: Bearer, while unconsumed/service-key/session stay valid', async () => {
  const prevSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  const prevService = process.env.TELO_CAMPUS_SERVICE_KEY;
  const ssoSecret = 'r2_strong_sso_secret_2026_alpha99';
  const serviceKey = 'r2_strong_service_key_2026_beta88';
  process.env.TELO_CAMPUS_SSO_SECRET = ssoSecret;
  process.env.TELO_CAMPUS_SERVICE_KEY = serviceKey;

  const { baseUrl, cleanup } = await startTestServer();
  try {
    const jti = 'jti-one-time-r2-test-001';
    const oneTimeTok = signCampusSsoToken(
      { sub: 'sso-admin-r2', username: 'sso_admin_r2', displayName: '教务处长', role: 'admin', jti },
      ssoSecret,
      600
    );
    assert.equal(isSsoTokenExchanged(oneTimeTok, jti), false);

    // 1. Exchange once -> 200 & issues cookie
    const ex1 = await fetch(`${baseUrl}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: oneTimeTok })
    });
    assert.equal(ex1.status, 200);
    const exchangedCookie = (ex1.headers.get('set-cookie') || '').split(';')[0] || '';
    assert.ok(exchangedCookie);
    assert.equal(isSsoTokenExchanged(oneTimeTok, jti), true);

    // 2. Replay consumed token via Authorization: Bearer -> MUST be 401 on protected APIs & user:null on /auth/me
    const replayAdmin = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${oneTimeTok}` }
    });
    assert.equal(replayAdmin.status, 401, 'Consumed campusToken must be rejected on Authorization: Bearer');
    const replayTasks = await fetch(`${baseUrl}/api/v1/tasks`, {
      headers: { Authorization: `Bearer ${oneTimeTok}` }
    });
    assert.equal(replayTasks.status, 401, 'Consumed campusToken must be rejected on /api/v1/tasks');
    const replayMe = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${oneTimeTok}` }
      })
    ).json()) as { user: unknown };
    assert.equal(replayMe.user, null, 'Consumed campusToken must resolve to null user on /api/auth/me');

    // 3. Issued session cookie continues working -> 200
    const cookieOk = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Cookie: exchangedCookie }
    });
    assert.equal(cookieOk.status, 200);

    // 4. Fresh unconsumed Bearer token & X-Campus-Service-Key continue working -> 200
    const freshTok = signCampusSsoToken(
      { sub: 'sso-teacher-r2', username: 'sso_teacher_r2', displayName: '陈老师', role: 'teacher', jti: 'jti-fresh-002' },
      ssoSecret,
      600
    );
    const freshBearer = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${freshTok}` }
    });
    assert.equal(freshBearer.status, 200);

    const svcCall = await fetch(`${baseUrl}/api/auth/me`, {
      headers: {
        'X-Campus-Service-Key': serviceKey,
        'X-Campus-User-Id': 'svc-u-001',
        'X-Campus-Username': 'svc_u_001'
      }
    });
    assert.equal(svcCall.status, 200);
  } finally {
    await cleanup();
    if (prevSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSecret;
    if (prevService === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevService;
  }
});

// ============================================================================
// P0-3: Shared KB Fail-Open fix & PATCH shared->personal grant cleanup
// ============================================================================

test('R2-P0-3: revoking campus_resource_grants on dept_shared KB never Fails-Open, and downgrading shared->personal cleans grants', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginAdminCookie(baseUrl);
    const spy = createMirrorSpy();
    bundle.appDb.mysqlPool = spy.pool;

    // Create Dept A & Dept B
    const deptA = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'DEPT-A', name: '智能制造学院' })
    })).json()) as { department: { id: string } }).department;
    const deptB = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'DEPT-B', name: '财经商贸学院' })
    })).json()) as { department: { id: string } }).department;

    // Create 3 teachers: deptAdminA, teacherA (Dept A), teacherB (Dept B)
    const createUserAndLogin = async (username: string) => {
      await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123', displayName: username, role: 'teacher' })
      });
      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123' })
      });
      const cookie = (login.headers.get('set-cookie') || '').split(';')[0] || '';
      const dto = loadUserDto(bundle, username);
      return { cookie, dto };
    };

    const deptAdminA = await createUserAndLogin('r2_dept_admin_a');
    const teacherA = await createUserAndLogin('r2_teacher_a');
    const teacherB = await createUserAndLogin('r2_teacher_b');

    for (const [u, d, orgRole] of [
      [deptAdminA.dto.id, deptA.id, 'dept_admin'],
      [teacherA.dto.id, deptA.id, 'teacher'],
      [teacherB.dto.id, deptB.id, 'teacher']
    ] as const) {
      const bindRes = await fetch(`${baseUrl}/api/admin/campus/org/members`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: u, deptId: d, orgRole })
      });
      assert.equal(bindRes.status, 201);
    }

    // deptAdminA creates a dept_shared KB
    const kbCreate = await fetch(`${baseUrl}/api/knowledge-bases`, {
      method: 'POST',
      headers: { Cookie: deptAdminA.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '制造学院涉密内部库', scope: 'shared' })
    });
    assert.equal(kbCreate.status, 201);
    const kbId = ((await kbCreate.json()) as { knowledgeBase: { id: string } }).knowledgeBase.id;

    // Admin revokes ALL campus_resource_grants for this KB (triggering the former Fail-Open bug!)
    const grantsBefore = bundle.appDb.db
      .prepare("SELECT id FROM campus_resource_grants WHERE resource_type = 'kb' AND resource_id = ?")
      .all(kbId) as Array<{ id: string }>;
    assert.ok(grantsBefore.length >= 1);
    for (const g of grantsBefore) {
      const delRes = await fetch(`${baseUrl}/api/admin/campus/resources/distribute/${g.id}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie }
      });
      assert.equal(delRes.status, 200);
    }

    // Dept B teacher MUST STILL BE DENIED even with 0 grant rows!
    assert.equal(
      canUserAccessSharedKb(bundle.appDb, teacherB.dto.tenantId, teacherB.dto.id, teacherB.dto.role, kbId),
      false,
      'Revoking grants on dept_shared KB must NOT Fail-Open to other departments'
    );
    const listB = (await (await fetch(`${baseUrl}/api/knowledge-bases`, { headers: { Cookie: teacherB.cookie } })).json()) as {
      knowledgeBases: Array<{ id: string }>;
    };
    assert.equal(listB.knowledgeBases.some((k) => k.id === kbId), false);
    const filesB = await fetch(`${baseUrl}/api/knowledge-bases/${kbId}/files`, { headers: { Cookie: teacherB.cookie } });
    assert.equal(filesB.status, 404);

    // Dept A teacher STILL has access
    assert.equal(
      canUserAccessSharedKb(bundle.appDb, teacherA.dto.tenantId, teacherA.dto.id, teacherA.dto.role, kbId),
      true
    );

    // Re-add a grant, then downgrade shared -> personal via PATCH and verify grant cleanup + MySQL delete mirror
    await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'kb',
        resourceId: kbId,
        resourceName: '制造学院涉密内部库',
        scopeType: 'dept',
        scopeId: deptA.id
      })
    });
    const grantsBeforeDowngrade = bundle.appDb.db
      .prepare("SELECT id FROM campus_resource_grants WHERE resource_type = 'kb' AND resource_id = ?")
      .all(kbId) as Array<{ id: string }>;
    assert.equal(grantsBeforeDowngrade.length, 1);

    spy.deletes.length = 0;
    const patchDown = await fetch(`${baseUrl}/api/knowledge-bases/${kbId}`, {
      method: 'PATCH',
      headers: { Cookie: deptAdminA.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'personal' })
    });
    assert.equal(patchDown.status, 200);
    const grantsAfterDowngrade = bundle.appDb.db
      .prepare("SELECT id FROM campus_resource_grants WHERE resource_type = 'kb' AND resource_id = ?")
      .all(kbId) as Array<{ id: string }>;
    assert.equal(grantsAfterDowngrade.length, 0, 'Downgrading shared KB to personal must delete residual grants');
    assert.ok(
      spy.deletes.some((d) => d.table === 'campus_resource_grants' && d.id === grantsBeforeDowngrade[0]!.id),
      'Deleted KB grants must mirror delete to MySQL'
    );
  } finally {
    await cleanup();
  }
});

// ============================================================================
// P1-1, P1-2 & P2-4: Async validator, minimal env, --sheet punctuation,
// 「注」course fix, mergeCells, stdlib-zipxml Decimal normalization, exitCode=2
// ============================================================================

test('R2-P1-1 & P1-2 & P2-4: async validator env whitelist, --sheet Chinese punctuation, mergeCells, 注-prefix courses, Decimal stdlib-zipxml & exitCode 2', async () => {
  // 1. Minimal child env whitelist strips all secrets
  const childEnv = buildValidatorChildEnv({
    PATH: '/usr/bin',
    TEMP: '/tmp',
    TELO_MASTER_KEY: 'deadbeef'.repeat(8),
    MYSQL_PASSWORD: 'super_secret_db_pwd',
    DEEPSEEK_API_KEY: 'sk-secret-deepseek-123456',
    TELO_CAMPUS_SERVICE_KEY: 'secret_service_key_1234567890',
    TELO_CAMPUS_SSO_SECRET: 'secret_sso_key_1234567890'
  });
  assert.equal(childEnv.PYTHONIOENCODING, 'utf-8');
  assert.equal(childEnv.PYTHONUTF8, '1');
  assert.equal(childEnv.PATH, '/usr/bin');
  assert.equal(childEnv.TELO_MASTER_KEY, undefined);
  assert.equal(childEnv.MYSQL_PASSWORD, undefined);
  assert.equal(childEnv.DEEPSEEK_API_KEY, undefined);
  assert.equal(childEnv.TELO_CAMPUS_SERVICE_KEY, undefined);
  assert.equal(childEnv.TELO_CAMPUS_SSO_SECRET, undefined);

  // 2. Python 3 runtime check
  const py = detectPythonRuntime();
  assert.ok(py && py.bin, 'detectPythonRuntime must find a Python 3 runtime');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r2-py-'));
  try {
    // 3. Merged cells + 「注」-prefixed real courses + real footnote + Chinese punctuation sheet name
    const mergedXlsx = path.join(tmpDir, 'merged-plan.xlsx');
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('封面说明').getCell('A1').value = '非课程表';
    const sheetTitle = '1．课程计划（2026） Sheet 1';
    const ws = wb.addWorksheet(sheetTitle);
    ws.addRow(['课程名称', '课程类别', '课程性质', '学分', '总学时', '理论学时', '实践学时', '开课学期']);
    ws.addRow(['注塑模具设计', '专业核心', '必修', 4, 64, 16, 48, 1]);
    ws.addRow(['注册会计师实务', '', '', 4, 64, 24, 40, 2]);
    ws.addRow(['思想道德与法治', '公共基础', '必修', 3, 48, 32, 16, 1]);
    ws.addRow(['注：本表含课内实践学时', '', '', '', '', '', '', '']);
    ws.mergeCells('B2:B3'); // vertical merge 课程类别
    ws.mergeCells('C2:C3'); // vertical merge 课程性质
    await wb.xlsx.writeFile(mergedXlsx);

    // Verify async execution doesn't block event loop & --sheet with spaces/Chinese punctuation works
    let timerFiredWhileRunning = false;
    const t = setImmediate(() => {
      timerFiredWhileRunning = true;
    });
    const stdlibRes = await runRoleValidatorScript(REPO_ROOT, 'check_plan', mergedXlsx, [
      '--sheet',
      sheetTitle,
      '--stdlib-xlsx',
      '--json'
    ]);
    clearImmediate(t);
    assert.equal(timerFiredWhileRunning, true, 'Async runRoleValidatorScript must not block Node.js event loop');
    assert.equal(stdlibRes.exitCode, 0, `Expected pass on merged xlsx + 注-prefix courses:\n${stdlibRes.output}`);
    const parsedStdlib = JSON.parse(stdlibRes.output) as {
      summary: { courses: number; skipped_rows: number; hours: number };
      structure: Record<string, { courses: number }>;
    };
    assert.equal(parsedStdlib.summary.courses, 3, 'Both 注塑模具设计 and 注册会计师实务 must be counted (3 courses total)');
    assert.equal(parsedStdlib.summary.skipped_rows, 1, 'Footnote row starting with 注： must be skipped');
    assert.equal(parsedStdlib.structure['专业核心']?.courses, 2, 'Vertically merged 课程类别 must backfill row 3');

    // Also test default (openpyxl if installed, otherwise stdlib) path
    const defaultRes = await runRoleValidatorScript(REPO_ROOT, 'check_plan', mergedXlsx, [
      '--sheet',
      sheetTitle,
      '--json'
    ]);
    assert.equal(defaultRes.exitCode, 0, defaultRes.output);
    assert.equal(JSON.parse(defaultRes.output).summary.courses, 3);

    // 4. P1-2: stdlib-zipxml Decimal normalization ("1.0" -> "1" and "6.4E+1" -> "64") in check_provincial_7tables.py
    const provXlsx = path.join(tmpDir, '课程模板_1．公共基础必修课程.xlsx');
    const pwb = new ExcelJS.Workbook();
    const pws = pwb.addWorksheet('课程');
    pws.getCell(1, 1).value = '说明：1．公共基础必修课程导入表（请勿删改前 4 行）';
    [
      '公共基础课程名称', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
      '课程目标', '主要内容和教学要求', '考核方式', '学期（周学时数）'
    ].forEach((h, i) => {
      pws.getCell(2, i + 1).value = h;
    });
    pws.getCell(3, 9).value = '考试/考查';
    ['第一学年', '第二学年', '第三学年', '第四学年'].forEach((y, i) => {
      pws.getCell(3, 10 + i * 2).value = y;
    });
    for (let k = 0; k < 8; k++) pws.getCell(4, 10 + k).value = k + 1;
    pws.addRow([
      '思想政治理论课', 'BK9999011001', 64, 64, 0, 4,
      '1.知识目标：思政理论', '主要内容：思政基础', '考试', 4, '', '', '', '', '', '', ''
    ]);
    await pwb.xlsx.writeFile(provXlsx);

    // Rewrite worksheet XML so R4 numeric cells J4..Q4 store <v>1.0</v>..<v>8.0</v> and R5 numeric cells store <v>6.4E+1</v>
    const patchPy = [
      'import zipfile, sys, re',
      'p = sys.argv[1]',
      'with zipfile.ZipFile(p, "r") as zin:',
      '    items = {n: zin.read(n) for n in zin.namelist()}',
      'xml = items["xl/worksheets/sheet1.xml"].decode("utf-8")',
      'cols = ["J", "K", "L", "M", "N", "O", "P", "Q"]',
      'for idx, col in enumerate(cols, start=1):',
      '    xml = re.sub(rf"(<c\\s[^>]*r=\\"{col}4\\"[^>]*><v>){idx}(</v></c>)", rf"\\g<1>{idx}.0\\g<2>", xml)',
      'xml = re.sub(r"(<c\\s[^>]*r=\\"[CD]5\\"[^>]*><v>)64(</v></c>)", r"\\g<1>6.4E+1\\g<2>", xml)',
      'items["xl/worksheets/sheet1.xml"] = xml.encode("utf-8")',
      'with zipfile.ZipFile(p, "w", zipfile.ZIP_DEFLATED) as zout:',
      '    for n, data in items.items(): zout.writestr(n, data)'
    ].join('\n');
    await execFileAsync(py.bin, [...py.baseArgs, '-c', patchPy, provXlsx], { windowsHide: true });

    const provRes = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', provXlsx, [
      '--stdlib-xlsx',
      '--json'
    ]);
    assert.equal(provRes.exitCode, 0, `stdlib-zipxml must normalize 1.0 and 6.4E+1 cleanly:\n${provRes.output}`);
    const provJson = JSON.parse(provRes.output) as { passed: boolean; metrics: { total_hours: number } };
    assert.equal(provJson.passed, true);
    assert.equal(provJson.metrics.total_hours, 64);

    // 5. P2-4 & P1-1: missing required columns & corrupt .xlsx both exit with code 2 & sanitized path
    const badCsv = path.join(tmpDir, 'missing-cols.csv');
    fs.writeFileSync(badCsv, '课程名称,学分\n高等数学,4\n', 'utf8');
    const badCsvRes = await runRoleValidatorScript(REPO_ROOT, 'check_plan', badCsv, []);
    assert.equal(badCsvRes.exitCode, 2, 'Missing required columns must exit with code 2');
    assert.ok(!badCsvRes.output.includes(tmpDir), 'Error output must not leak raw absolute directory path');

    const corruptXlsx = path.join(tmpDir, 'corrupt.xlsx');
    fs.writeFileSync(corruptXlsx, Buffer.from('not-a-valid-zip-file'));
    const corruptRes = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', corruptXlsx, ['--stdlib-xlsx']);
    assert.equal(corruptRes.exitCode, 2, 'Corrupted .xlsx must exit with code 2');
    assert.ok(!corruptRes.output.includes(tmpDir), 'Corrupted xlsx error must not leak absolute path');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// P1-3: Graceful shutdown order & closeAsync browser timeout protection
// ============================================================================

test('R2-P1-3: app.closeAsync bounds hung browser shutdown by timeoutMs, and index.ts drains HTTP before DB close', async () => {
  const { bundle, cleanup } = await startTestServer();
  try {
    // Force browserEngine.closeAll to hang forever
    bundle.browserEngine.closeAll = () => new Promise<void>(() => {});
    const t0 = Date.now();
    await bundle.closeAsync(250);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1_500, `closeAsync must resolve within timeout guard even if browser hangs (took ${elapsed}ms)`);

    // Verify index.ts drains serverClosed BEFORE bundle.closeAsync
    const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'server', 'src', 'index.ts'), 'utf8');
    const drainMatch = /Promise\.race\(\[\s*serverClosed/.exec(indexSrc);
    const drainPos = drainMatch ? drainMatch.index : -1;
    const dbClosePos = indexSrc.indexOf('await bundle.closeAsync(');
    assert.ok(drainPos > 0 && dbClosePos > drainPos, 'gracefulShutdown must drain HTTP serverClosed BEFORE bundle.closeAsync');
  } finally {
    await cleanup();
  }
});

// ============================================================================
// P1-4 & P2-4: MySQL deleteById PK mapping, mirror coverage, project_handoffs cascade,
// org member unbind endpoint, user delete cascade & session title truncation
// ============================================================================

test('R2-P1-4 & P2-4: deleteById PK map, project_handoffs/org_group_members cascade & mirrors, org member DELETE, session title cap', async () => {
  // 1. deleteById SQL for non-id primary key tables & standard id tables
  const handoffDel = buildSafeDeleteByIdSql('project_handoffs', 'proj_xyz', 'tenant-default');
  assert.equal(handoffDel.sql, 'DELETE FROM `project_handoffs` WHERE `project_id` = ? AND `tenant_id` = ?');
  assert.deepEqual(handoffDel.params, ['proj_xyz', 'tenant-default']);

  const botsDel = buildSafeDeleteByIdSql('bots', 'bot_123', 'tenant-default');
  assert.equal(botsDel.sql, 'DELETE FROM `bots` WHERE `id` = ? AND `tenant_id` = ?');
  assert.deepEqual(botsDel.params, ['bot_123', 'tenant-default']);

  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginAdminCookie(baseUrl);
    const spy = createMirrorSpy();
    bundle.appDb.mysqlPool = spy.pool;
    const admin = loadUserDto(bundle, 'admin');

    // 2. ensureBotDefaultWorkspaceForUser mirrors projects row
    spy.upserts.length = 0;
    const teloBot = getBotByIdOrSlug(bundle.appDb, admin.tenantId, 'telo-bot')!;
    const ws = ensureBotDefaultWorkspaceForUser(bundle.appDb, admin, teloBot);
    assert.equal(ws.created, true);
    assert.ok(
      spy.upserts.some((u) => u.table === 'projects' && u.row.id === ws.projectId),
      'ensureBotDefaultWorkspaceForUser must mirror created project to MySQL'
    );

    // 3. Project deletion cascades project_handoffs in SQLite & MySQL
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '含交接记录待删项目' })
    });
    assert.equal(projRes.status, 201);
    const projId = ((await projRes.json()) as { project: { id: string } }).project.id;
    const putHo = await fetch(`${baseUrl}/api/projects/${projId}/handoff`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# 项目交接说明\n核心口径已定' })
    });
    assert.equal(putHo.status, 200);

    spy.deletes.length = 0;
    const delProj = await fetch(`${baseUrl}/api/projects/${projId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(delProj.status, 200);
    const leftoverHo = bundle.appDb.db.prepare('SELECT project_id FROM project_handoffs WHERE project_id = ?').get(projId);
    assert.equal(leftoverHo, undefined, 'Deleting project must delete project_handoffs in SQLite');
    assert.ok(
      spy.deletes.some((d) => d.table === 'project_handoffs' && d.id === projId),
      'Deleting project must mirror project_handoffs delete to MySQL'
    );

    // 4. DELETE /admin/campus/org/members/:id unblocks 409 DEPARTMENT_IN_USE + audit log + MySQL delete
    const dept = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'DEPT-UNBIND', name: '待解绑院系' })
    })).json()) as { department: { id: string } }).department;
    const u1 = ((await (await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r2_unbind_u1', password: 'password123', displayName: '待解绑教师' })
    })).json()) as { user: { id: string } }).user;
    const mem1 = ((await (await fetch(`${baseUrl}/api/admin/campus/org/members`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: u1.id, deptId: dept.id, orgRole: 'teacher' })
    })).json()) as { member: { id: string } }).member;

    const blockedDeptDel = await fetch(`${baseUrl}/api/admin/campus/org/departments/${dept.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(blockedDeptDel.status, 409);

    spy.deletes.length = 0;
    const delMem = await fetch(`${baseUrl}/api/admin/campus/org/members/${mem1.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(delMem.status, 200);
    assert.ok(spy.deletes.some((d) => d.table === 'org_group_members' && d.id === mem1.id));
    const auditRow = bundle.appDb.db
      .prepare("SELECT action FROM ai_audit_logs WHERE action = 'org_member_delete' AND target_id = ?")
      .get(mem1.id);
    assert.ok(auditRow, 'Deleting org member must record org_member_delete audit log');

    const okDeptDel = await fetch(`${baseUrl}/api/admin/campus/org/departments/${dept.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(okDeptDel.status, 200, 'After unbinding member, deleting department must succeed');

    // 5. Deleting a user cascades org_group_members deletion in SQLite & MySQL
    const dept2 = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'DEPT-CASCADE', name: '删用户级联院系' })
    })).json()) as { department: { id: string } }).department;
    const mem2 = ((await (await fetch(`${baseUrl}/api/admin/campus/org/members`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: u1.id, deptId: dept2.id, orgRole: 'teacher' })
    })).json()) as { member: { id: string } }).member;

    spy.deletes.length = 0;
    const delUser = await fetch(`${baseUrl}/api/admin/users/${u1.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(delUser.status, 200);
    assert.equal(
      bundle.appDb.db.prepare('SELECT id FROM org_group_members WHERE id = ?').get(mem2.id),
      undefined
    );
    assert.ok(spy.deletes.some((d) => d.table === 'org_group_members' && d.id === mem2.id));

    // 6. P2-4: session title truncation (<= 200 chars) on POST & PATCH
    const longTitle = '超长标题测试'.repeat(60); // 360 chars
    const sPost = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: longTitle })
    });
    assert.equal(sPost.status, 201);
    const sess = ((await sPost.json()) as { session: { id: string; title: string } }).session;
    assert.equal(sess.title.length, 200, 'POST /sessions must truncate title to <= 200 chars');

    const sPatch = await fetch(`${baseUrl}/api/sessions/${sess.id}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '修改'.repeat(150) })
    });
    assert.equal(sPatch.status, 200);
    assert.equal(((await sPatch.json()) as { session: { title: string } }).session.title.length, 200);
  } finally {
    await cleanup();
  }
});

// ============================================================================
// P1-5: confirmTask guards, TELO_ALLOWED_CALLBACK_HOSTS, callback_failed redaction & concurrency env
// ============================================================================

test('R2-P1-5: concurrency env vars, TELO_ALLOWED_CALLBACK_HOSTS, non-admin callback_failed redaction, and confirmTask guards', async () => {
  const prevGlobal = process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS;
  const prevPerUser = process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER;
  const prevHosts = process.env.TELO_ALLOWED_CALLBACK_HOSTS;
  const prevPrivate = process.env.TELO_ALLOW_PRIVATE_CALLBACKS;
  const prevService = process.env.TELO_CAMPUS_SERVICE_KEY;

  try {
    // 1. Concurrency env var binding (global 1-500, per-user 1-20)
    process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS = '120';
    process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER = '3';
    assert.equal(getMaxConcurrentTasksGlobal(), 120);
    assert.equal(getMaxConcurrentTasksPerUser(), 3);

    // 2. TELO_ALLOWED_CALLBACK_HOSTS exact / .domain / *.domain matching
    process.env.TELO_ALLOW_PRIVATE_CALLBACKS = '1';
    process.env.TELO_ALLOWED_CALLBACK_HOSTS = 'ruoyi.campus.edu.cn,.intra.edu.cn,*.api.edu.cn,10.0.0.12';
    assert.equal(validateCallbackUrlSync('https://ruoyi.campus.edu.cn/cb').ok, true);
    assert.equal(validateCallbackUrlSync('http://gw.intra.edu.cn/cb').ok, true);
    assert.equal(validateCallbackUrlSync('https://v1.api.edu.cn/cb').ok, true);
    assert.equal(validateCallbackUrlSync('http://10.0.0.12:8080/cb').ok, true);
    assert.equal(validateCallbackUrlSync('http://10.0.0.13:8080/cb').ok, false);
    assert.equal(validateCallbackUrlSync('https://evilintra.edu.cn/cb').ok, false);
    assert.equal(checkAllowedCallbackHost(new URL('https://api.edu.cn/cb')).ok, false);

    // 3. Server-level confirmTask guards & non-admin callback_failed log redaction
    delete process.env.TELO_ALLOWED_CALLBACK_HOSTS;
    const serviceKey = 'r2_p15_strong_service_key_2026_01';
    process.env.TELO_CAMPUS_SERVICE_KEY = serviceKey;
    process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS = '50';
    process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER = '1';

    const { bundle, baseUrl, cleanup } = await startTestServer({
      allowLoopbackCallbacksForTest: true,
      webhookRetryDelayMs: 20,
      minTimeoutMsForTest: 200
    });
    try {
      const adminCookie = await loginAdminCookie(baseUrl);
      const teacherHeaders = {
        'X-Campus-Service-Key': serviceKey,
        'X-Campus-User-Id': 'p15-teacher-1',
        'X-Campus-Username': 'p15_teacher_1',
        'Content-Type': 'application/json'
      };
      const me = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers: teacherHeaders })).json()) as {
        user: { id: string };
      }).user;

      // Seed a completed task with a callback_failed log containing private IP/port & ECONNREFUSED
      const taskId = 'ctask_r2_p15_redact';
      const now = new Date().toISOString();
      bundle.appDb.db
        .prepare(
          `INSERT INTO campus_tasks (
            id, tenant_id, user_id, dept_id, major_id, project_id, bot_slug, skill_slug,
            title, prompt, input_context_json, model_tier, model_used, status, current_phase,
            step_count, elapsed_ms, prompt_tokens, completion_tokens, artifacts_json,
            pending_clarification_json, pending_approval_json, result_summary, result_content,
            error_message, callback_url, session_id, run_id, created_at, updated_at, finished_at
          ) VALUES (?, 'tenant-default', ?, NULL, NULL, NULL, 'telo-bot', 'campus-bk-research',
            '脱敏验证任务', '测试', '{}', 'default', 'deepseek-flash', 'completed', '已完成',
            1, 100, 10, 10, '[]', NULL, NULL, 'ok', 'ok', '', 'http://10.9.8.7:6379/hook', 'csess_1', NULL, ?, ?, ?)`
        )
        .run(taskId, me.id, now, now, now);
      bundle.appDb.db
        .prepare(
          `INSERT INTO campus_task_logs (id, task_id, seq, event_type, message, payload_json, created_at)
           VALUES ('ctlog_r2_1', ?, 1, 'callback_failed', ?, ?, ?)`
        )
        .run(
          taskId,
          'Webhook 回调投递失败（campus.task.finished → http://10.9.8.7:6379/hook，共尝试 2 次）：connect ECONNREFUSED 10.9.8.7:6379',
          JSON.stringify({
            event: 'campus.task.finished',
            target: 'http://10.9.8.7:6379/hook',
            attempts: 2,
            statusCode: null,
            reason: 'connect ECONNREFUSED 10.9.8.7:6379'
          }),
          now
        );

      // Non-admin reader must NOT see raw IP/port or ECONNREFUSED
      const teacherDetail = (await (await fetch(`${baseUrl}/api/v1/tasks/${taskId}`, { headers: teacherHeaders })).json()) as {
        task: { logs: Array<{ eventType: string; message: string }> };
      };
      const teacherCbLog = teacherDetail.task.logs.find((l) => l.eventType === 'callback_failed')!;
      assert.ok(!teacherCbLog.message.includes('10.9.8.7'), 'Non-admin callback_failed log must hide internal IP');
      assert.ok(!teacherCbLog.message.includes('6379'), 'Non-admin callback_failed log must hide internal port');
      assert.ok(!teacherCbLog.message.includes('ECONNREFUSED'), 'Non-admin callback_failed log must hide low-level network error');
      assert.ok(teacherCbLog.message.includes('/hook'), 'Non-admin callback_failed log preserves safe path');

      // Admin reader DOES see full diagnostics
      const adminDetail = (await (await fetch(`${baseUrl}/api/v1/tasks/${taskId}`, { headers: { Cookie: adminCookie } })).json()) as {
        task: { logs: Array<{ eventType: string; message: string }> };
      };
      const adminCbLog = adminDetail.task.logs.find((l) => l.eventType === 'callback_failed')!;
      assert.ok(adminCbLog.message.includes('10.9.8.7:6379'));

      // confirmTask: restrict skill campus-bk-research to another dept -> caller MUST get 403!
      const deptOther = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'DEPT-OTHER', name: '其他学院' })
      })).json()) as { department: { id: string } }).department;
      await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resourceType: 'skill',
          resourceId: 'campus-bk-research',
          resourceName: '调研技能',
          scopeType: 'dept',
          scopeId: deptOther.id
        })
      });
      const confirmForbidden = await fetch(`${baseUrl}/api/v1/tasks/${taskId}/confirm`, {
        method: 'POST',
        headers: teacherHeaders,
        body: JSON.stringify({ action: 'continue', message: '继续下一阶段' })
      });
      assert.equal(confirmForbidden.status, 403, 'confirmTask must re-verify skill authorization');

      // confirmTask on cancelled task -> MUST return 409
      bundle.appDb.db.prepare("UPDATE campus_tasks SET status = 'cancelled' WHERE id = ?").run(taskId);
      const confirmCancelled = await fetch(`${baseUrl}/api/v1/tasks/${taskId}/confirm`, {
        method: 'POST',
        headers: teacherHeaders,
        body: JSON.stringify({ action: 'continue', message: '尝试续跑已取消任务' })
      });
      assert.equal(confirmCancelled.status, 409, 'confirmTask must reject cancelled tasks');

      // confirmTask concurrency limit -> 429 when per-user cap (1) is already occupied
      const task2Id = 'ctask_r2_p15_conc';
      bundle.appDb.db
        .prepare(
          `INSERT INTO campus_tasks (
            id, tenant_id, user_id, dept_id, major_id, project_id, bot_slug, skill_slug,
            title, prompt, input_context_json, model_tier, model_used, status, current_phase,
            step_count, elapsed_ms, prompt_tokens, completion_tokens, artifacts_json,
            pending_clarification_json, pending_approval_json, result_summary, result_content,
            error_message, callback_url, session_id, run_id, created_at, updated_at, finished_at
          ) VALUES (?, 'tenant-default', ?, NULL, NULL, NULL, 'telo-bot', '',
            '并发守卫任务', '测试', '{}', 'default', 'deepseek-flash', 'completed', '已完成',
            1, 100, 10, 10, '[]', NULL, NULL, 'ok', 'ok', '', '', 'csess_2', NULL, ?, ?, ?)`
        )
        .run(task2Id, me.id, now, now, now);

      // Submit a task that holds concurrency slot 1 (mock runtime turn blocked on promise)
      let releaseBlocker!: () => void;
      const blockerPromise = new Promise<void>((r) => {
        releaseBlocker = r;
      });
      const origRunTurn = bundle.runtime.runSessionTurn.bind(bundle.runtime);
      bundle.runtime.runSessionTurn = (async () => {
        await blockerPromise;
        return {
          content: 'done',
          thinking: '',
          model: 'deepseek-flash',
          tokenStats: {},
          toolEvents: [],
          delegateTraces: [],
          attachments: [],
          runId: 'run_mock',
          durationMs: 10,
          harnessEvents: [],
          validatorReport: ''
        };
      }) as typeof bundle.runtime.runSessionTurn;
      try {
        const activeSubmit = await fetch(`${baseUrl}/api/v1/tasks`, {
          method: 'POST',
          headers: teacherHeaders,
          body: JSON.stringify({ prompt: '占用唯一并发槽位' })
        });
        assert.equal(activeSubmit.status, 202);
        const confirm429 = await fetch(`${baseUrl}/api/v1/tasks/${task2Id}/confirm`, {
          method: 'POST',
          headers: teacherHeaders,
          body: JSON.stringify({ action: 'continue', message: '触发并发拦截' })
        });
        assert.equal(confirm429.status, 429, 'confirmTask must enforce per-user/global concurrency limit');
      } finally {
        releaseBlocker();
        bundle.runtime.runSessionTurn = origRunTurn;
      }
    } finally {
      await cleanup();
    }
  } finally {
    if (prevGlobal === undefined) delete process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS;
    else process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS = prevGlobal;
    if (prevPerUser === undefined) delete process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER;
    else process.env.TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER = prevPerUser;
    if (prevHosts === undefined) delete process.env.TELO_ALLOWED_CALLBACK_HOSTS;
    else process.env.TELO_ALLOWED_CALLBACK_HOSTS = prevHosts;
    if (prevPrivate === undefined) delete process.env.TELO_ALLOW_PRIVATE_CALLBACKS;
    else process.env.TELO_ALLOW_PRIVATE_CALLBACKS = prevPrivate;
    if (prevService === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevService;
  }
});

// ============================================================================
// P1-6: Connector & Model runtime enforcement via campus_resource_grants + admin connector test
// ============================================================================

test('R2-P1-6: campus_resource_grants enforces connector & model access at runtime, and admin can test shared connectors', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginAdminCookie(baseUrl);
    const admin = loadUserDto(bundle, 'admin');

    const deptA = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'P16-A', name: '信息工程学院' })
    })).json()) as { department: { id: string } }).department;
    const deptB = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'P16-B', name: '艺术设计学院' })
    })).json()) as { department: { id: string } }).department;

    const makeTeacher = async (username: string, deptId: string, orgRole = 'teacher') => {
      await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123', displayName: username, role: 'teacher' })
      });
      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123' })
      });
      const cookie = (login.headers.get('set-cookie') || '').split(';')[0] || '';
      const dto = loadUserDto(bundle, username);
      await fetch(`${baseUrl}/api/admin/campus/org/members`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: dto.id, deptId, orgRole })
      });
      return { cookie, dto };
    };

    const tA = await makeTeacher('p16_teacher_a', deptA.id, 'dept_admin');
    const tB = await makeTeacher('p16_teacher_b', deptB.id, 'teacher');

    // 1. Seed a campus_shared connector (Tavily search + tool) and restrict via campus_resource_grants to Dept A
    const now = new Date().toISOString();
    const connId = 'mcp_r2_p16_shared';
    bundle.appDb.db
      .prepare(
        `INSERT INTO mcp_connectors (
          id, tenant_id, user_id, preset_id, name, description, category, transport,
          endpoint_url, auth_type, auth_header_name, secret_enc, custom_headers_enc,
          visibility, dept_id, major_id, enabled, status, tools_json, last_error, created_at, updated_at
        ) VALUES (?, 'tenant-default', ?, 'tavily-search', '校级Tavily检索', '测试', '搜索', 'http',
          'http://127.0.0.1:1/unreachable-mcp', 'bearer', 'Authorization', ?, '',
          'campus_shared', NULL, NULL, 1, 'connected', ?, '', ?, ?)`
      )
      .run(
        connId,
        tA.dto.id,
        bundle.appDb.secretBox.encrypt('tvly-test-key-123456'),
        JSON.stringify([{ name: 'search_ontology', description: '检索本体' }]),
        now,
        now
      );

    await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'connector',
        resourceId: connId,
        resourceName: '校级博查检索',
        scopeType: 'dept',
        scopeId: deptA.id
      })
    });

    // Dept A sees connector in list, tools & search resolver
    assert.equal(listConnectorsForUser(bundle.appDb, tA.dto.tenantId, tA.dto.id).some((c) => c.id === connId), true);
    assert.ok(buildConnectorToolsForUser(bundle.appDb, tA.dto.tenantId, tA.dto.id).length >= 1);
    assert.equal(resolveConfiguredSearchConnector(bundle.appDb, tA.dto.tenantId, tA.dto.id).provider, 'tavily');

    // Dept B is blocked across ALL 3 connector entrypoints
    assert.equal(listConnectorsForUser(bundle.appDb, tB.dto.tenantId, tB.dto.id).some((c) => c.id === connId), false);
    assert.equal(buildConnectorToolsForUser(bundle.appDb, tB.dto.tenantId, tB.dto.id).length, 0);
    assert.equal(resolveConfiguredSearchConnector(bundle.appDb, tB.dto.tenantId, tB.dto.id).provider, 'free');

    // Admin (non-owner) CAN test shared connector (does NOT return null/404)
    const adminTest = await testMcpConnectorForUser(bundle.appDb, admin.tenantId, admin.id, connId);
    assert.ok(adminTest !== null, 'Admin must be permitted to test a campus_shared connector owned by another user');
    // Unrelated teacher B CANNOT test it (returns null -> 404)
    const bTest = await testMcpConnectorForUser(bundle.appDb, tB.dto.tenantId, tB.dto.id, connId);
    assert.equal(bTest, null);

    // 2. Model authorization via campus_resource_grants
    const restrictedModel = 'qwen3-max-campus-restricted';
    for (const u of [tA.dto, tB.dto]) {
      bundle.appDb.db
        .prepare(
          `INSERT INTO model_providers (id, tenant_id, user_id, name, base_url, api_key_enc, models_json, is_default, status, created_at)
           VALUES (?, 'tenant-default', ?, '测试模型组', 'mock://campus', '', ?, 1, '已连接', ?)`
        )
        .run(`prov_${u.id}`, u.id, JSON.stringify(['deepseek-flash', restrictedModel]), now);
    }

    await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'model',
        resourceId: restrictedModel,
        resourceName: '旗舰受限模型',
        scopeType: 'dept',
        scopeId: deptA.id
      })
    });

    // Dept B: filtered out of /api/providers, resolveProviderForModel returns null, PATCH /settings & POST /sessions & POST /v1/tasks return 403
    const provsB = (await (await fetch(`${baseUrl}/api/providers`, { headers: { Cookie: tB.cookie } })).json()) as {
      providers: Array<{ models: string[] }>;
    };
    const allModelsB = provsB.providers.flatMap((p) => p.models);
    assert.equal(allModelsB.includes(restrictedModel), false, 'Restricted model must be filtered out of GET /api/providers');
    assert.equal(allModelsB.includes('deepseek-flash'), true, 'Unrestricted model with 0 grants stays allowed');
    assert.equal(resolveProviderForModel(bundle.appDb, tB.dto.tenantId, tB.dto.id, restrictedModel), null);
    assert.ok(resolveProviderForModel(bundle.appDb, tB.dto.tenantId, tB.dto.id, 'deepseek-flash') !== null);

    assert.equal(
      (
        await fetch(`${baseUrl}/api/settings`, {
          method: 'PATCH',
          headers: { Cookie: tB.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ defaultModel: restrictedModel })
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sessions`, {
          method: 'POST',
          headers: { Cookie: tB.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '越权模型会话', model: restrictedModel })
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/tasks`, {
          method: 'POST',
          headers: { Cookie: tB.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: '越权模型任务', model: restrictedModel })
        })
      ).status,
      403
    );

    // Dept A: fully authorized
    const provsA = (await (await fetch(`${baseUrl}/api/providers`, { headers: { Cookie: tA.cookie } })).json()) as {
      providers: Array<{ models: string[] }>;
    };
    assert.equal(provsA.providers.flatMap((p) => p.models).includes(restrictedModel), true);
    assert.ok(resolveProviderForModel(bundle.appDb, tA.dto.tenantId, tA.dto.id, restrictedModel) !== null);
  } finally {
    await cleanup();
  }
});

// ============================================================================
// P1-7: .env loader priority, CSP/CORS trailing slash & wildcard subdomain, Compose MySQL bind
// ============================================================================

test('R2-P1-7: loadEnvFileIfExists respects explicit env precedence, CSP/CORS strips trailing slashes & warns on invalid entries, Compose binds 127.0.0.1', async () => {
  // 1. .env loader respects existing process.env overrides
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r2-env-'));
  try {
    const envPath = path.join(tmpDir, '.env');
    fs.writeFileSync(
      envPath,
      [
        '# comment line',
        'TEST_A=from_file',
        'TEST_B="quoted value" ',
        'export TEST_C=inline_val # trailing comment',
        'ALREADY_SET=should_not_override'
      ].join('\n'),
      'utf8'
    );
    const target: NodeJS.ProcessEnv = { ALREADY_SET: 'from_cli' };
    const count = loadEnvFileIfExists(envPath, target);
    assert.equal(count, 3);
    assert.equal(target.TEST_A, 'from_file');
    assert.equal(target.TEST_B, 'quoted value');
    assert.equal(target.TEST_C, 'inline_val');
    assert.equal(target.ALREADY_SET, 'from_cli', 'Existing CLI/Docker env var must NOT be overwritten by .env');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. CSP frame-ancestors & CORS allowed origins parsing + trailing slash stripping + wildcard subdomains
  const fa = parseFrameAncestorsEnv('https://ruoyi.campus.edu.cn/, https://*.campus.edu.cn/ , javascript:alert(1)');
  assert.deepEqual(fa.allowed, ['https://ruoyi.campus.edu.cn', 'https://*.campus.edu.cn']);
  assert.deepEqual(fa.invalid, ['javascript:alert(1)']);

  const ao = parseAllowedOriginsEnv('https://ruoyi.campus.edu.cn///, http://portal.edu.cn:8080/ , not-a-url');
  assert.equal(ao.allowed.has('https://ruoyi.campus.edu.cn'), true);
  assert.equal(ao.allowed.has('http://portal.edu.cn:8080'), true);
  assert.deepEqual(ao.invalid, ['not-a-url']);

  // Live server check: CSP header & CORS header + console.warn on invalid entry
  const prevFa = process.env.TELO_FRAME_ANCESTORS;
  const prevAo = process.env.TELO_ALLOWED_ORIGINS;
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  };
  const { baseUrl, cleanup } = await startTestServer();
  try {
    process.env.TELO_FRAME_ANCESTORS = 'https://ruoyi.campus.edu.cn/, https://*.campus.edu.cn/, bad-ancestor';
    process.env.TELO_ALLOWED_ORIGINS = 'https://ruoyi.campus.edu.cn/, bad-origin';

    const pageRes = await fetch(`${baseUrl}/`, {
      headers: { Origin: 'https://ruoyi.campus.edu.cn' }
    });
    const csp = pageRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("frame-ancestors 'self' https://ruoyi.campus.edu.cn https://*.campus.edu.cn"), `Unexpected CSP: ${csp}`);
    assert.equal(pageRes.headers.get('access-control-allow-origin'), 'https://ruoyi.campus.edu.cn');
    assert.ok(warns.some((w) => w.includes('TELO_FRAME_ANCESTORS') && w.includes('bad-ancestor')));
    assert.ok(warns.some((w) => w.includes('TELO_ALLOWED_ORIGINS') && w.includes('bad-origin')));
  } finally {
    console.warn = origWarn;
    await cleanup();
    if (prevFa === undefined) delete process.env.TELO_FRAME_ANCESTORS;
    else process.env.TELO_FRAME_ANCESTORS = prevFa;
    if (prevAo === undefined) delete process.env.TELO_ALLOWED_ORIGINS;
    else process.env.TELO_ALLOWED_ORIGINS = prevAo;
  }

  // 3. docker-compose.yml binds MySQL port to 127.0.0.1 by default
  const compose = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.ok(
    compose.includes('"${MYSQL_BIND_HOST:-127.0.0.1}:${MYSQL_HOST_PORT:-3306}:3306"'),
    'docker-compose.yml must bind MySQL to 127.0.0.1 by default'
  );
});
