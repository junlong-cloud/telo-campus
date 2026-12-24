import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer } from './app.js';
import { DEFAULT_TENANT_ID, mirrorInitialTenantsAndUsersToMysql } from './db.js';
import {
  buildSafeUpsertSql,
  type CampusMysqlPool,
  type MysqlHealthSnapshot,
  type MysqlParam
} from './db/mysql-adapter.js';
import { createCampusMysqlRepository, DEFAULT_RECONCILE_TABLES } from './db/campus-mysql-repo.js';
import { provisionOrSyncCampusUser, signCampusSsoToken } from './campus-sso.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

const TABLE_PK: Record<string, string> = {
  project_handoffs: 'project_id',
  user_settings: 'user_id',
  tenant_governance: 'tenant_id',
  kb_access_grants: 'kb_id'
};

interface MockMysqlState {
  tables: Map<string, Map<string, Record<string, string | number | null>>>;
  upserts: Array<{ table: string; row: Record<string, string | number | null> }>;
  deletes: Array<{ table: string; id: string; tenantId?: string }>;
}

function createInMemoryMockMysqlPool(): { pool: CampusMysqlPool; state: MockMysqlState } {
  const state: MockMysqlState = {
    tables: new Map(),
    upserts: [],
    deletes: []
  };

  function getTable(table: string): Map<string, Record<string, string | number | null>> {
    let m = state.tables.get(table);
    if (!m) {
      m = new Map();
      state.tables.set(table, m);
    }
    return m;
  }

  function applyUpsert(table: string, row: Record<string, string | number | null>): void {
    // Validate table allowlist & safe parameterized SQL builder against real adapter rules
    const built = buildSafeUpsertSql(table, row);
    assert.ok(built, `Expected valid upsert SQL for table ${table}`);
    const pkCol = TABLE_PK[table] || 'id';
    const pkVal = String(row[pkCol] ?? '');
    assert.ok(pkVal, `Expected non-empty primary key ${pkCol} for table ${table}`);
    getTable(table).set(pkVal, { ...row });
    state.upserts.push({ table, row: { ...row } });
  }

  function applyDelete(table: string, id: string, tenantId?: string): number {
    const tbl = getTable(table);
    const existing = tbl.get(id);
    state.deletes.push({ table, id, tenantId });
    if (!existing) return 0;
    if (tenantId && existing.tenant_id !== tenantId) return 0;
    tbl.delete(id);
    return 1;
  }

  const metrics = {
    enqueued: 0,
    succeeded: 0,
    failed: 0,
    retried: 0,
    dropped: 0,
    pending: 0,
    consecutiveFailures: 0,
    lastSuccessAt: null as string | null,
    lastFailureAt: null as string | null,
    lastError: null as string | null
  };

  const pool: CampusMysqlPool = {
    config: {
      host: 'mock-mysql',
      port: 3306,
      user: 'telo_campus',
      password: '',
      database: 'telo_campus_mock',
      charset: 'utf8mb4',
      connectionLimit: 4,
      sslMode: 'disabled',
      allowPublicKeyRetrieval: true
    },
    pool: {} as CampusMysqlPool['pool'],
    ready: true,
    lastError: null,
    lastPingAt: new Date().toISOString(),
    async ensureSchema() {
      return { executedStatements: 38, tableCount: 38, warnings: [] };
    },
    async ping() {
      return true;
    },
    async query<T = Record<string, unknown>>(sql: string, _params?: MysqlParam[]): Promise<T[]> {
      const pkSelect = /^SELECT `([a-zA-Z0-9_]+)` AS pk_val FROM `([a-zA-Z0-9_]+)`$/.exec(sql.trim());
      if (pkSelect) {
        const table = pkSelect[2]!;
        const tbl = getTable(table);
        return Array.from(tbl.keys()).map((pk_val) => ({ pk_val }) as unknown as T);
      }
      if (/SUM\(total_tokens\)/i.test(sql) && /FROM token_usage_ledger/i.test(sql)) {
        const tbl = getTable('token_usage_ledger');
        let total = 0;
        for (const row of tbl.values()) {
          total += Number(row.total_tokens ?? 0);
        }
        return [{ total } as unknown as T];
      }
      throw new Error(`Unsupported mock MySQL query: ${sql}`);
    },
    async execute() {
      return { affectedRows: 0, insertId: 0 };
    },
    async withTransaction() {
      throw new Error('withTransaction not mocked');
    },
    async upsertRow(table, row) {
      applyUpsert(table, row);
    },
    async deleteById(table, id, tenantId) {
      return applyDelete(table, id, tenantId);
    },
    enqueueMirrorUpsert(table, row) {
      metrics.enqueued += 1;
      applyUpsert(table, row);
      metrics.succeeded += 1;
      metrics.lastSuccessAt = new Date().toISOString();
    },
    enqueueMirrorDelete(table, id, tenantId) {
      metrics.enqueued += 1;
      applyDelete(table, id, tenantId);
      metrics.succeeded += 1;
      metrics.lastSuccessAt = new Date().toISOString();
    },
    async flushMirrorQueue() {
      return { flushed: 0, remaining: 0, failed: 0 };
    },
    startHealthMonitor() {},
    stopHealthMonitor() {},
    getHealthSnapshot(): MysqlHealthSnapshot {
      return {
        ready: true,
        host: 'mock-mysql',
        port: 3306,
        database: 'telo_campus_mock',
        sslMode: 'disabled',
        allowPublicKeyRetrieval: true,
        tableCount: 38,
        lastPingAt: pool.lastPingAt,
        lastError: null,
        mirror: { ...metrics }
      };
    },
    async close() {}
  };

  return { pool, state };
}

async function fetchJson(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const raw = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    data = { raw };
  }
  return { status: res.status, headers: res.headers, data };
}

test('tenants & users full write-through MySQL mirroring and reconcileWithSqlite zero-drift + self-repair', async () => {
  assert.ok(
    (DEFAULT_RECONCILE_TABLES as readonly string[]).includes('tenants'),
    'DEFAULT_RECONCILE_TABLES must include tenants'
  );
  assert.ok(
    (DEFAULT_RECONCILE_TABLES as readonly string[]).includes('users'),
    'DEFAULT_RECONCILE_TABLES must include users'
  );

  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const prevSsoSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  const prevDbDriver = process.env.TELO_DB_DRIVER;
  const prevMysqlHost = process.env.MYSQL_HOST;
  process.env.TELO_CAMPUS_SERVICE_KEY = 't11-test-campus-service-key-2026';
  process.env.TELO_CAMPUS_SSO_SECRET = 't11-test-campus-sso-secret-2026';
  delete process.env.TELO_DB_DRIVER;
  delete process.env.MYSQL_HOST;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t11-mirror-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT });
  const { pool: mockPool, state } = createInMemoryMockMysqlPool();
  bundle.appDb.mysqlPool = mockPool;
  bundle.appDb.mysqlRepo = createCampusMysqlRepository(mockPool);

  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. Startup initial mirror for seeded tenants & users
    const seeded = mirrorInitialTenantsAndUsersToMysql(bundle.appDb.db, mockPool);
    assert.equal(seeded.tenants, 1);
    assert.equal(seeded.users, 1);
    const mirroredTenant = state.tables.get('tenants')?.get(DEFAULT_TENANT_ID);
    assert.ok(mirroredTenant, 'Initial tenant-default must be mirrored to MySQL');
    assert.equal(mirroredTenant.sso_enabled, 0);

    const adminUsers = Array.from(state.tables.get('users')?.values() ?? []);
    assert.equal(adminUsers.length, 1);
    assert.equal(adminUsers[0]!.username, 'admin');
    assert.notEqual(adminUsers[0]!.password_hash, 'admin123', 'Mirrored password_hash must never be plaintext');

    // 2. Register user -> mirrored to MySQL users without plaintext password
    const regPlainPwd = 'RegSecret#2026';
    const regRes = await fetchJson(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'reg_teacher_01', password: regPlainPwd, displayName: '注册教师甲' })
    });
    assert.equal(regRes.status, 201);
    const regUser = (regRes.data.user as { id: string });
    const mirroredReg = state.tables.get('users')?.get(regUser.id);
    assert.ok(mirroredReg, 'Registered user must be mirrored to MySQL');
    assert.equal(mirroredReg.username, 'reg_teacher_01');
    assert.equal(mirroredReg.display_name, '注册教师甲');
    assert.notEqual(mirroredReg.password_hash, regPlainPwd);

    // 3. Admin login + POST/PATCH/DELETE /api/admin/users + PATCH /api/admin/governance
    const loginRes = await fetchJson(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
    const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie };

    const adminCreatePwd = 'AdminCreated#99';
    const createRes = await fetchJson(`${base}/api/admin/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'adm_teacher_02',
        displayName: '后台建档教师',
        password: adminCreatePwd,
        role: 'teacher'
      })
    });
    assert.equal(createRes.status, 201);
    const createdUserId = (createRes.data.user as { id: string }).id;
    const mirroredCreated = state.tables.get('users')?.get(createdUserId);
    assert.ok(mirroredCreated, 'Admin-created user must be mirrored to MySQL');
    assert.equal(mirroredCreated.display_name, '后台建档教师');
    assert.notEqual(mirroredCreated.password_hash, adminCreatePwd);

    const patchPwd = 'UpdatedSecret#88';
    const patchRes = await fetchJson(`${base}/api/admin/users/${createdUserId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        displayName: '后台改名教师',
        role: 'student',
        disabled: true,
        newPassword: patchPwd
      })
    });
    assert.equal(patchRes.status, 200);
    const mirroredPatched = state.tables.get('users')?.get(createdUserId);
    assert.ok(mirroredPatched);
    assert.equal(mirroredPatched.display_name, '后台改名教师');
    assert.equal(mirroredPatched.role, 'student');
    assert.equal(mirroredPatched.disabled, 1);
    assert.notEqual(mirroredPatched.password_hash, patchPwd);

    // Toggle tenants.sso_enabled via governance API -> mirrored to MySQL tenants
    const govRes = await fetchJson(`${base}/api/admin/governance`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ sso: { enabled: true } })
    });
    assert.equal(govRes.status, 200);
    assert.equal(state.tables.get('tenants')?.get(DEFAULT_TENANT_ID)?.sso_enabled, 1);

    // 4. SSO provision (new user + org sync) & subsequent SSO profile update -> mirrored to MySQL users
    const ssoToken = signCampusSsoToken(
      {
        sub: 'ext_t11_001',
        username: 'sso_teacher_t11',
        displayName: '统一认证教师初版',
        role: 'teacher',
        deptCode: 'D11',
        deptName: '智能纺织学院',
        majorCode: '280402',
        majorName: '服装工程技术'
      },
      process.env.TELO_CAMPUS_SSO_SECRET!
    );
    const ssoRes = await fetchJson(`${base}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ssoToken })
    });
    assert.equal(ssoRes.status, 200);
    const ssoUser = ssoRes.data.user as { id: string; deptId: string; majorId: string };
    const mirroredSso = state.tables.get('users')?.get(ssoUser.id);
    assert.ok(mirroredSso, 'SSO-provisioned user must be mirrored to MySQL');
    assert.equal(mirroredSso.auth_source, 'sso');
    assert.equal(mirroredSso.dept_id, ssoUser.deptId);
    assert.equal(mirroredSso.major_id, ssoUser.majorId);

    // Trigger existing-user SSO update branch
    const resynced = provisionOrSyncCampusUser(bundle.appDb, {
      sub: 'ext_t11_001',
      username: 'sso_teacher_t11',
      displayName: '统一认证教师更新版'
    });
    assert.ok(resynced);
    assert.equal(state.tables.get('users')?.get(ssoUser.id)?.display_name, '统一认证教师更新版');

    // 5. upsertOrgMember updates registered teacher's dept_id & major_id -> mirrored to MySQL users
    const bindRes = await fetchJson(`${base}/api/admin/campus/org/members`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        userId: regUser.id,
        deptId: ssoUser.deptId,
        majorId: ssoUser.majorId,
        orgRole: 'major_lead'
      })
    });
    assert.equal(bindRes.status, 201);
    const mirroredAfterBind = state.tables.get('users')?.get(regUser.id);
    assert.equal(mirroredAfterBind?.dept_id, ssoUser.deptId);
    assert.equal(mirroredAfterBind?.major_id, ssoUser.majorId);

    // 6. Admin delete user -> mirrored delete keeps MySQL zero-drift
    const delUserRes = await fetchJson(`${base}/api/admin/users/${createdUserId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(delUserRes.status, 200);
    assert.equal(state.tables.get('users')?.has(createdUserId), false);

    // 7. db-health?reconcile=1 verifies 100% zero drift across ALL tables including tenants & users
    const healthRes = await fetchJson(`${base}/api/admin/campus/db-health?reconcile=1`, {
      headers: adminHeaders
    });
    assert.equal(healthRes.status, 200);
    const rec = healthRes.data.reconciliation as {
      inSync: boolean;
      tables: Array<{ table: string; sqliteCount: number; mysqlCount: number; inSync: boolean; missingInMysqlIds: string[]; repairedInMysql: number }>;
    };
    assert.equal(rec.inSync, true, `Expected zero drift, got: ${JSON.stringify(rec.tables.filter((t) => !t.inSync))}`);
    const tenantDiff = rec.tables.find((t) => t.table === 'tenants');
    const userDiff = rec.tables.find((t) => t.table === 'users');
    assert.ok(tenantDiff && tenantDiff.sqliteCount === 1 && tenantDiff.mysqlCount === 1 && tenantDiff.inSync);
    assert.ok(userDiff && userDiff.sqliteCount === 3 && userDiff.mysqlCount === 3 && userDiff.inSync);

    // 8. Simulate missing rows in MySQL tenants & users -> reconcile detects drift -> repair=1 self-heals
    state.tables.get('tenants')?.delete(DEFAULT_TENANT_ID);
    state.tables.get('users')?.delete(regUser.id);

    const driftRes = await fetchJson(`${base}/api/admin/campus/db-health?reconcile=1`, {
      headers: adminHeaders
    });
    const driftRec = driftRes.data.reconciliation as typeof rec;
    assert.equal(driftRec.inSync, false);
    assert.deepEqual(driftRec.tables.find((t) => t.table === 'tenants')?.missingInMysqlIds, [DEFAULT_TENANT_ID]);
    assert.deepEqual(driftRec.tables.find((t) => t.table === 'users')?.missingInMysqlIds, [regUser.id]);

    const repairRes = await fetchJson(`${base}/api/admin/campus/db-health?reconcile=1&repair=1`, {
      headers: adminHeaders
    });
    const repairRec = repairRes.data.reconciliation as typeof rec;
    assert.equal(repairRec.inSync, true);
    assert.equal(repairRec.tables.find((t) => t.table === 'tenants')?.repairedInMysql, 1);
    assert.equal(repairRec.tables.find((t) => t.table === 'users')?.repairedInMysql, 1);
    assert.ok(state.tables.get('tenants')?.has(DEFAULT_TENANT_ID));
    assert.ok(state.tables.get('users')?.has(regUser.id));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    bundle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
    if (prevSsoSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSsoSecret;
    if (prevDbDriver === undefined) delete process.env.TELO_DB_DRIVER;
    else process.env.TELO_DB_DRIVER = prevDbDriver;
    if (prevMysqlHost === undefined) delete process.env.MYSQL_HOST;
    else process.env.MYSQL_HOST = prevMysqlHost;
  }
});

test('campus-admin enforces 409 pre-delete integrity guards for departments/majors and logs all 5 admin audit actions', async () => {
  const prevDbDriver = process.env.TELO_DB_DRIVER;
  const prevMysqlHost = process.env.MYSQL_HOST;
  delete process.env.TELO_DB_DRIVER;
  delete process.env.MYSQL_HOST;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t11-audit-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT });
  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Login as admin
    const loginRes = await fetchJson(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
    const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie };

    // Create a teacher account to bind into org hierarchy
    const teacherRes = await fetchJson(`${base}/api/admin/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'org_guard_teacher',
        displayName: '护栏测试教师',
        password: 'TeacherGuard#2026',
        role: 'teacher'
      })
    });
    assert.equal(teacherRes.status, 201);
    const teacherId = (teacherRes.data.user as { id: string }).id;

    // Create department & major
    const deptRes = await fetchJson(`${base}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ code: 'D77', name: '智能装备学院' })
    });
    assert.equal(deptRes.status, 201);
    const deptId = (deptRes.data.department as { id: string }).id;

    const majorRes = await fetchJson(`${base}/api/admin/campus/org/majors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ deptId, code: '260102', name: '智能制造工程技术', degreeLevel: '职业本科' })
    });
    assert.equal(majorRes.status, 201);
    const majorId = (majorRes.data.major as { id: string }).id;

    // Bind member -> triggers org_member_upsert audit log
    const memberRes = await fetchJson(`${base}/api/admin/campus/org/members`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ userId: teacherId, deptId, majorId, orgRole: 'dept_admin' })
    });
    assert.equal(memberRes.status, 201);
    const memberId = (memberRes.data.member as { id: string }).id;

    // Attempt to delete non-empty department (1 major + 1 member) -> MUST reject 409 with Chinese counts
    const blockedDeptRes = await fetchJson(`${base}/api/admin/campus/org/departments/${deptId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(blockedDeptRes.status, 409);
    assert.match(String(blockedDeptRes.data.error || ''), /1\s*个专业.*1\s*条成员/);
    assert.equal(blockedDeptRes.data.majorCount, 1);
    assert.equal(blockedDeptRes.data.memberCount, 1);

    // Attempt to delete non-empty major (1 member) -> MUST reject 409 with Chinese count
    const blockedMajorRes = await fetchJson(`${base}/api/admin/campus/org/majors/${majorId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(blockedMajorRes.status, 409);
    assert.match(String(blockedMajorRes.data.error || ''), /1\s*条成员/);
    assert.equal(blockedMajorRes.data.memberCount, 1);

    // Clear member binding -> department MUST STILL be blocked 409 because 1 major remains
    bundle.appDb.db.prepare('DELETE FROM org_group_members WHERE id = ?').run(memberId);
    const blockedDeptByMajor = await fetchJson(`${base}/api/admin/campus/org/departments/${deptId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(blockedDeptByMajor.status, 409);
    assert.match(String(blockedDeptByMajor.data.error || ''), /1\s*个专业.*0\s*条成员/);

    // Now delete major -> succeeds 200 & logs org_major_delete
    const delMajorRes = await fetchJson(`${base}/api/admin/campus/org/majors/${majorId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(delMajorRes.status, 200);
    assert.equal(delMajorRes.data.ok, true);

    // Now delete empty department -> succeeds 200 & logs org_dept_delete
    const delDeptRes = await fetchJson(`${base}/api/admin/campus/org/departments/${deptId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(delDeptRes.status, 200);
    assert.equal(delDeptRes.data.ok, true);

    // Deleting already-deleted department/major returns 404
    const missingDeptRes = await fetchJson(`${base}/api/admin/campus/org/departments/${deptId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(missingDeptRes.status, 404);

    // Create & delete quota policy -> logs quota_policy_delete
    const quotaPut = await fetchJson(`${base}/api/admin/campus/quotas`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        scopeType: 'campus',
        scopeId: 'all',
        period: 'monthly',
        tokenLimit: 500000,
        warnRatio: 0.8,
        enabled: true
      })
    });
    assert.equal(quotaPut.status, 200);
    const policyId = (quotaPut.data.policy as { id: string }).id;
    const quotaDel = await fetchJson(`${base}/api/admin/campus/quotas/${policyId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(quotaDel.status, 200);

    // Create & delete resource distribution -> logs resource_distribute_delete
    const distPost = await fetchJson(`${base}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        resourceType: 'skill',
        resourceId: 'campus-bk-research',
        resourceName: '职业本科专业调研与人培编审',
        scopeType: 'campus',
        scopeId: 'all',
        enabled: true
      })
    });
    assert.equal(distPost.status, 201);
    const grantId = (distPost.data.grant as { id: string }).id;
    const distDel = await fetchJson(`${base}/api/admin/campus/resources/distribute/${grantId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(distDel.status, 200);

    // Verify all 5 audit actions are persisted and queryable via /api/admin/campus/audit
    const auditRes = await fetchJson(`${base}/api/admin/campus/audit?limit=50`, {
      headers: adminHeaders
    });
    assert.equal(auditRes.status, 200);
    const audits = auditRes.data.audits as Array<{ action: string; summary: string }>;
    const requiredActions = [
      'org_member_upsert',
      'org_major_delete',
      'org_dept_delete',
      'quota_policy_delete',
      'resource_distribute_delete'
    ];
    for (const action of requiredActions) {
      const hit = audits.find((a) => a.action === action);
      assert.ok(hit, `Expected audit log with action=${action}`);
      assert.ok(hit.summary && /[\u4e00-\u9fa5]/.test(hit.summary), `Expected Chinese summary for ${action}`);
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    bundle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevDbDriver === undefined) delete process.env.TELO_DB_DRIVER;
    else process.env.TELO_DB_DRIVER = prevDbDriver;
    if (prevMysqlHost === undefined) delete process.env.MYSQL_HOST;
    else process.env.MYSQL_HOST = prevMysqlHost;
  }
});
