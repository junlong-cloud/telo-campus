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
import { quickLocalSearchAccessibleKbs } from './kb.js';
import { resolveConfiguredSearchConnector } from './connectors.js';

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
  closeCalls: number;
  flushCalls: number;
}

function createInMemoryMockMysqlPool(opts?: { closeDelayMs?: number }): {
  pool: CampusMysqlPool;
  state: MockMysqlState;
} {
  const state: MockMysqlState = {
    tables: new Map(),
    upserts: [],
    deletes: [],
    closeCalls: 0,
    flushCalls: 0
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
      state.flushCalls += 1;
      return { flushed: 0, remaining: 0, failed: 0 };
    },
    startHealthMonitor() {},
    stopHealthMonitor() {},
    getHealthSnapshot(): MysqlHealthSnapshot {
      return {
        ready: pool.ready,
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
    async close() {
      state.closeCalls += 1;
      state.flushCalls += 1;
      if (opts?.closeDelayMs) {
        await new Promise((r) => setTimeout(r, opts.closeDelayMs));
      }
      pool.ready = false;
    }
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

async function loginAs(base: string, username: string, password: string): Promise<string> {
  const res = await fetchJson(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.data)}`);
  return (res.headers.get('set-cookie') || '').split(';')[0]!;
}

test('T12-1 & T12-2: Shared KB campus_resource_grants dept/major isolation, RBAC 403 guard, dept_admin auto-grant & WeKnora fallback', async () => {
  const prevDbDriver = process.env.TELO_DB_DRIVER;
  const prevMysqlHost = process.env.MYSQL_HOST;
  delete process.env.TELO_DB_DRIVER;
  delete process.env.MYSQL_HOST;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t12-kb-grants-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT });
  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookie = await loginAs(base, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie };

    // Create 2 departments & 2 majors under Dept A
    const deptA = (
      (
        await fetchJson(`${base}/api/admin/campus/org/departments`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ code: 'DA12', name: '计算机与软件学院' })
        })
      ).data.department as { id: string }
    ).id;
    const deptB = (
      (
        await fetchJson(`${base}/api/admin/campus/org/departments`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ code: 'DB12', name: '建筑工程学院' })
        })
      ).data.department as { id: string }
    ).id;
    const majorA1 = (
      (
        await fetchJson(`${base}/api/admin/campus/org/majors`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ deptId: deptA, code: 'MA1201', name: '软件工程技术' })
        })
      ).data.major as { id: string }
    ).id;
    const majorA2 = (
      (
        await fetchJson(`${base}/api/admin/campus/org/majors`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ deptId: deptA, code: 'MA1202', name: '大数据工程技术' })
        })
      ).data.major as { id: string }
    ).id;

    // Create users: teacherA1 (Dept A, Major A1), teacherA2 (Dept A, Major A2), deptAdminA (dept_admin of Dept A), teacherB (Dept B), studentB (Dept B)
    const createUser = async (username: string, displayName: string, role: 'teacher' | 'student') => {
      const r = await fetchJson(`${base}/api/admin/users`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ username, displayName, password: 'Pass#T12User', role })
      });
      assert.equal(r.status, 201);
      return (r.data.user as { id: string }).id;
    };

    const teacherA1Id = await createUser('t12_teacher_a1', '软件教研室教师', 'teacher');
    const teacherA2Id = await createUser('t12_teacher_a2', '大数据教研室教师', 'teacher');
    const deptAdminAId = await createUser('t12_dept_admin_a', '计算机院系管理员', 'teacher');
    const teacherBId = await createUser('t12_teacher_b', '建工学院教师', 'teacher');
    const studentBId = await createUser('t12_student_b', '建工学院学生', 'student');

    const bindMember = async (userId: string, deptId: string, majorId: string | null, orgRole: string) => {
      const r = await fetchJson(`${base}/api/admin/campus/org/members`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ userId, deptId, majorId, orgRole })
      });
      assert.equal(r.status, 201);
    };

    await bindMember(teacherA1Id, deptA, majorA1, 'teacher');
    await bindMember(teacherA2Id, deptA, majorA2, 'teacher');
    await bindMember(deptAdminAId, deptA, majorA1, 'dept_admin');
    await bindMember(teacherBId, deptB, null, 'teacher');
    await bindMember(studentBId, deptB, null, 'student');

    const cookieA1 = await loginAs(base, 't12_teacher_a1', 'Pass#T12User');
    const cookieA2 = await loginAs(base, 't12_teacher_a2', 'Pass#T12User');
    const cookieDeptAdminA = await loginAs(base, 't12_dept_admin_a', 'Pass#T12User');
    const cookieB = await loginAs(base, 't12_teacher_b', 'Pass#T12User');
    const cookieStudentB = await loginAs(base, 't12_student_b', 'Pass#T12User');

    const hdrA1 = { 'Content-Type': 'application/json', Cookie: cookieA1 };
    const hdrA2 = { 'Content-Type': 'application/json', Cookie: cookieA2 };
    const hdrDeptAdminA = { 'Content-Type': 'application/json', Cookie: cookieDeptAdminA };
    const hdrB = { 'Content-Type': 'application/json', Cookie: cookieB };
    const hdrStudentB = { 'Content-Type': 'application/json', Cookie: cookieStudentB };

    // Verify /api/auth/me exposes orgRoles for dept_admin so frontend UI can enable shared KB scope
    const meDeptAdmin = await fetchJson(`${base}/api/auth/me`, { headers: hdrDeptAdminA });
    assert.equal(meDeptAdmin.status, 200);
    assert.ok(
      ((meDeptAdmin.data.user as { orgRoles?: string[] }).orgRoles || []).includes('dept_admin'),
      'GET /api/auth/me must expose dept_admin in orgRoles'
    );

    // (a) Admin creates Dept A shared KB & Major A1 shared KB, and distributes via campus_resource_grants
    const deptSharedKbRes = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '计算机学院内部培养方案库', scope: 'shared' })
    });
    assert.equal(deptSharedKbRes.status, 201);
    const deptSharedKbId = (deptSharedKbRes.data.knowledgeBase as { id: string }).id;

    const uploadDeptDoc = await fetchJson(`${base}/api/knowledge-bases/${deptSharedKbId}/files`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: '计算机院级培养红线.md',
        content: '# 计算机院级培养红线\n本院专属指标编码 CS-DEPT-998811，所有软件与大数据专业实践占比须超过 62%。'
      })
    });
    assert.equal(uploadDeptDoc.status, 201);

    const grantDeptRes = await fetchJson(`${base}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        resourceType: 'kb',
        resourceId: deptSharedKbId,
        resourceName: '计算机学院内部培养方案库',
        scopeType: 'dept',
        scopeId: deptA,
        enabled: true
      })
    });
    assert.equal(grantDeptRes.status, 201);

    // Dept A teacher can list, access files, explicitly search, and auto-recall
    const listA1 = await fetchJson(`${base}/api/knowledge-bases`, { headers: hdrA1 });
    const kbsA1 = listA1.data.knowledgeBases as Array<{ id: string; isOfficial?: boolean }>;
    assert.ok(kbsA1.some((k) => k.id === deptSharedKbId), 'Dept A teacher must see Dept A shared KB');
    assert.ok(kbsA1.some((k) => k.isOfficial), 'Official guide KB must stay zero-config accessible');
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${deptSharedKbId}/files`, { headers: hdrA1 })).status, 200);
    const searchA1 = await fetchJson(`${base}/api/knowledge-bases/search`, {
      method: 'POST',
      headers: hdrA1,
      body: JSON.stringify({ kbIds: [deptSharedKbId], query: 'CS-DEPT-998811 实践占比', topK: 5 })
    });
    assert.equal(searchA1.status, 200);
    assert.ok((searchA1.data.hits as unknown[]).length >= 1, 'Dept A teacher must get hits from Dept A shared KB');
    const quickA1 = quickLocalSearchAccessibleKbs(
      bundle.appDb,
      DEFAULT_TENANT_ID,
      teacherA1Id,
      'CS-DEPT-998811 计算机院级培养红线'
    );
    assert.ok(quickA1.some((h) => h.kbId === deptSharedKbId), 'Dept A quickLocalSearch must recall Dept A KB');

    // Dept B teacher MUST NOT see, access (404), explicitly search (0 hits), or auto-recall (0 hits)
    const listB = await fetchJson(`${base}/api/knowledge-bases`, { headers: hdrB });
    const kbsB = listB.data.knowledgeBases as Array<{ id: string; isOfficial?: boolean }>;
    assert.ok(!kbsB.some((k) => k.id === deptSharedKbId), 'Dept B teacher must NOT see Dept A shared KB');
    assert.ok(kbsB.some((k) => k.isOfficial), 'Dept B teacher must still see Official guide KB');
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${deptSharedKbId}/files`, { headers: hdrB })).status, 404);
    const searchB = await fetchJson(`${base}/api/knowledge-bases/search`, {
      method: 'POST',
      headers: hdrB,
      body: JSON.stringify({ kbIds: [deptSharedKbId], query: 'CS-DEPT-998811 实践占比', topK: 5 })
    });
    assert.equal(searchB.status, 200);
    assert.equal((searchB.data.hits as unknown[]).length, 0, 'Dept B explicit search on Dept A KB must return 0 hits');
    const quickB = quickLocalSearchAccessibleKbs(
      bundle.appDb,
      DEFAULT_TENANT_ID,
      teacherBId,
      'CS-DEPT-998811 计算机院级培养红线'
    );
    assert.equal(
      quickB.filter((h) => h.kbId === deptSharedKbId).length,
      0,
      'Dept B quickLocalSearch must return 0 hits for Dept A KB'
    );

    // Major-level isolation inside same department (Major A1 vs Major A2)
    const majorKbRes = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '软件工程专业题库', scope: 'shared' })
    });
    assert.equal(majorKbRes.status, 201);
    const majorKbId = (majorKbRes.data.knowledgeBase as { id: string }).id;
    await fetchJson(`${base}/api/knowledge-bases/${majorKbId}/files`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '软件命题细则.md', content: '软件工程核心代码 SW-MAJ-774422 仅限软件专业查阅。' })
    });
    await fetchJson(`${base}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        resourceType: 'kb',
        resourceId: majorKbId,
        resourceName: '软件工程专业题库',
        scopeType: 'major',
        scopeId: majorA1,
        enabled: true
      })
    });
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${majorKbId}/files`, { headers: hdrA1 })).status, 200);
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${majorKbId}/files`, { headers: hdrA2 })).status, 404);
    const searchMajorA2 = await fetchJson(`${base}/api/knowledge-bases/search`, {
      method: 'POST',
      headers: hdrA2,
      body: JSON.stringify({ kbIds: [majorKbId], query: 'SW-MAJ-774422', topK: 5 })
    });
    assert.equal((searchMajorA2.data.hits as unknown[]).length, 0, 'Major A2 teacher must get 0 hits on Major A1 KB');

    // (b) Regular teacher & student blocked (403) from creating or upgrading personal KB to scope: 'shared'
    const teacherCreateShared = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: hdrB,
      body: JSON.stringify({ name: '普通教师越权共享库', scope: 'shared' })
    });
    assert.equal(teacherCreateShared.status, 403);
    assert.match(String(teacherCreateShared.data.error || ''), /管理员/);

    const studentCreateShared = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: hdrStudentB,
      body: JSON.stringify({ name: '学生越权共享库', scope: 'shared' })
    });
    assert.equal(studentCreateShared.status, 403);

    const teacherPersonal = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: hdrB,
      body: JSON.stringify({ name: '普通教师个人库', scope: 'personal' })
    });
    assert.equal(teacherPersonal.status, 201);
    const teacherPersonalId = (teacherPersonal.data.knowledgeBase as { id: string }).id;

    const teacherUpgradeShared = await fetchJson(`${base}/api/knowledge-bases/${teacherPersonalId}`, {
      method: 'PATCH',
      headers: hdrB,
      body: JSON.stringify({ scope: 'shared' })
    });
    assert.equal(teacherUpgradeShared.status, 403);
    assert.match(String(teacherUpgradeShared.data.error || ''), /管理员/);

    // dept_admin creates a shared KB -> auto-bound to Dept A grant + audit log + invisible to Dept B
    const deptAdminKbRes = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: hdrDeptAdminA,
      body: JSON.stringify({ name: '计算机院系自建共享库', scope: 'shared' })
    });
    assert.equal(deptAdminKbRes.status, 201);
    const deptAdminKbId = (deptAdminKbRes.data.knowledgeBase as { id: string }).id;
    await fetchJson(`${base}/api/knowledge-bases/${deptAdminKbId}/files`, {
      method: 'POST',
      headers: hdrDeptAdminA,
      body: JSON.stringify({ name: '院系教研纪要.md', content: '院系专属教研暗号 DEPT-ADM-556677 仅计算机学院可见。' })
    });

    // Verify auto-created campus_resource_grants row & audit log
    const autoGrant = bundle.appDb.db
      .prepare(
        "SELECT scope_type, scope_id, enabled FROM campus_resource_grants WHERE tenant_id = ? AND resource_type = 'kb' AND resource_id = ?"
      )
      .all(DEFAULT_TENANT_ID, deptAdminKbId) as Array<{ scope_type: string; scope_id: string; enabled: number }>;
    assert.equal(autoGrant.length, 1);
    assert.equal(autoGrant[0]!.scope_type, 'dept');
    assert.equal(autoGrant[0]!.scope_id, deptA);
    assert.equal(autoGrant[0]!.enabled, 1);

    // Dept A colleague sees & searches it; Dept B gets 404 & 0 hits
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${deptAdminKbId}/files`, { headers: hdrA1 })).status, 200);
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${deptAdminKbId}/files`, { headers: hdrB })).status, 404);
    const searchDeptAdminB = await fetchJson(`${base}/api/knowledge-bases/search`, {
      method: 'POST',
      headers: hdrB,
      body: JSON.stringify({ kbIds: [deptAdminKbId], query: 'DEPT-ADM-556677', topK: 5 })
    });
    assert.equal((searchDeptAdminB.data.hits as unknown[]).length, 0);

    // dept_admin updates personal KB -> shared -> also auto-binds grant & logs kb_shared_update
    const deptAdminPers = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: hdrDeptAdminA,
      body: JSON.stringify({ name: '待升级草稿库', scope: 'personal' })
    });
    assert.equal(deptAdminPers.status, 201);
    const deptAdminPersId = (deptAdminPers.data.knowledgeBase as { id: string }).id;
    const deptAdminUpgrade = await fetchJson(`${base}/api/knowledge-bases/${deptAdminPersId}`, {
      method: 'PATCH',
      headers: hdrDeptAdminA,
      body: JSON.stringify({ name: '已升级院系共享库', scope: 'shared' })
    });
    assert.equal(deptAdminUpgrade.status, 200);
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${deptAdminPersId}/files`, { headers: hdrA1 })).status, 200);
    assert.equal((await fetchJson(`${base}/api/knowledge-bases/${deptAdminPersId}/files`, { headers: hdrB })).status, 404);

    const audits = bundle.appDb.db
      .prepare("SELECT action, target_id FROM ai_audit_logs WHERE tenant_id = ? AND action IN ('kb_shared_create', 'kb_shared_update')")
      .all(DEFAULT_TENANT_ID) as Array<{ action: string; target_id: string }>;
    assert.ok(audits.some((a) => a.action === 'kb_shared_create' && a.target_id === deptAdminKbId));
    assert.ok(audits.some((a) => a.action === 'kb_shared_update' && a.target_id === deptAdminPersId));

    // Verify WeKnora external 5xx failure cleanly degrades to local keyword retrieval
    const mockWeKnora500 = http.createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated weknora 500' }));
    });
    await new Promise<void>((r) => mockWeKnora500.listen(0, '127.0.0.1', () => r()));
    const weKnoraUrl = `http://127.0.0.1:${(mockWeKnora500.address() as AddressInfo).port}`;
    try {
      bundle.appDb.db
        .prepare(
          `INSERT INTO kb_engine_configs (tenant_id, base_url, api_key_enc, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(tenant_id) DO UPDATE SET base_url = excluded.base_url, api_key_enc = excluded.api_key_enc`
        )
        .run(DEFAULT_TENANT_ID, weKnoraUrl, bundle.appDb.secretBox.encrypt('wk-test-key'), new Date().toISOString());
      bundle.appDb.db
        .prepare('UPDATE knowledge_bases SET external_kb_id = ? WHERE id = ?')
        .run('ext-simulated-500-kb', deptSharedKbId);

      const fallbackSearch = await fetchJson(`${base}/api/knowledge-bases/search`, {
        method: 'POST',
        headers: hdrA1,
        body: JSON.stringify({ kbIds: [deptSharedKbId], query: 'CS-DEPT-998811', topK: 3 })
      });
      assert.equal(fallbackSearch.status, 200);
      assert.ok(
        (fallbackSearch.data.hits as Array<{ kbId: string }>).some((h) => h.kbId === deptSharedKbId),
        'External WeKnora 5xx must silently degrade to local KB search'
      );
    } finally {
      await new Promise<void>((r) => mockWeKnora500.close(() => r()));
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await bundle.closeAsync(2_000);
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevDbDriver === undefined) delete process.env.TELO_DB_DRIVER;
    else process.env.TELO_DB_DRIVER = prevDbDriver;
    if (prevMysqlHost === undefined) delete process.env.MYSQL_HOST;
    else process.env.MYSQL_HOST = prevMysqlHost;
  }
});

test('T12-3: Shared Bocha/Tavily search connectors resolve for regular teachers with dept isolation & Bot scope validation', async () => {
  const prevDbDriver = process.env.TELO_DB_DRIVER;
  const prevMysqlHost = process.env.MYSQL_HOST;
  delete process.env.TELO_DB_DRIVER;
  delete process.env.MYSQL_HOST;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t12-search-bots-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT });
  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookie = await loginAs(base, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie };

    const deptA = (
      (
        await fetchJson(`${base}/api/admin/campus/org/departments`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ code: 'SD01', name: '智能制造学院' })
        })
      ).data.department as { id: string }
    ).id;
    const deptB = (
      (
        await fetchJson(`${base}/api/admin/campus/org/departments`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ code: 'SD02', name: '现代服务学院' })
        })
      ).data.department as { id: string }
    ).id;
    const majorA = (
      (
        await fetchJson(`${base}/api/admin/campus/org/majors`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ deptId: deptA, code: 'SM01', name: '智能制造工程技术' })
        })
      ).data.major as { id: string }
    ).id;
    const majorB = (
      (
        await fetchJson(`${base}/api/admin/campus/org/majors`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ deptId: deptB, code: 'SM02', name: '电子商务技术' })
        })
      ).data.major as { id: string }
    ).id;

    const mkTeacher = async (username: string, deptId: string | null, majorId: string | null) => {
      const r = await fetchJson(`${base}/api/admin/users`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ username, displayName: username, password: 'Pass#T12Search', role: 'teacher' })
      });
      assert.equal(r.status, 201);
      const id = (r.data.user as { id: string }).id;
      if (deptId) {
        await fetchJson(`${base}/api/admin/campus/org/members`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ userId: id, deptId, majorId, orgRole: 'teacher' })
        });
      }
      const cookie = await loginAs(base, username, 'Pass#T12Search');
      return { id, headers: { 'Content-Type': 'application/json', Cookie: cookie } };
    };

    const tA1 = await mkTeacher('t12_search_a1', deptA, majorA);
    const tA2 = await mkTeacher('t12_search_a2', deptA, majorA);
    const tB = await mkTeacher('t12_search_b', deptB, majorB);
    const tC = await mkTeacher('t12_search_c', null, null);

    // Initially all teachers fall back to free
    assert.equal(resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tA1.id).provider, 'free');
    assert.equal(resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tB.id).provider, 'free');

    // Admin creates dept_shared Bocha for Dept A and dept_shared Tavily for Dept B
    const deptABocha = await fetchJson(`${base}/api/connectors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        presetId: 'bocha-search',
        name: '智能制造学院博查搜索',
        endpointUrl: 'https://mcp.bochaai.com/sse',
        authType: 'bearer',
        secret: 'sk-bocha-dept-a-111',
        visibility: 'dept_shared',
        deptId: deptA,
        enabled: true
      })
    });
    assert.equal(deptABocha.status, 201);
    const deptABochaId = (deptABocha.data.connector as { id: string }).id;

    const deptBTavily = await fetchJson(`${base}/api/connectors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        presetId: 'tavily-search',
        name: '现代服务学院 Tavily',
        endpointUrl: 'https://mcp.tavily.com/mcp/?tavilyApiKey=tvly-dept-b-222',
        authType: 'none',
        visibility: 'dept_shared',
        deptId: deptB,
        enabled: true
      })
    });
    assert.equal(deptBTavily.status, 201);

    // Dept A teacher hits Dept A Bocha; Dept B hits Dept B Tavily; unassigned Dept C stays free
    const resA = resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tA1.id);
    assert.equal(resA.provider, 'bocha');
    assert.equal(resA.apiKey, 'sk-bocha-dept-a-111');

    const resB = resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tB.id);
    assert.equal(resB.provider, 'tavily');
    assert.equal(resB.apiKey, 'tvly-dept-b-222');

    assert.equal(resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tC.id).provider, 'free');

    // Admin configures campus_shared connected Bocha -> Dept C teacher now resolves it!
    const campusBocha = await fetchJson(`${base}/api/connectors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        presetId: 'bocha-search',
        name: '全校共享博查搜索',
        endpointUrl: 'https://mcp.bochaai.com/sse',
        authType: 'bearer',
        secret: 'sk-bocha-campus-333',
        visibility: 'campus_shared',
        enabled: true
      })
    });
    assert.equal(campusBocha.status, 201);
    const campusBochaId = (campusBocha.data.connector as { id: string }).id;
    bundle.appDb.db.prepare("UPDATE mcp_connectors SET status = 'connected' WHERE id = ?").run(campusBochaId);

    const resC = resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tC.id);
    assert.equal(resC.provider, 'bocha');
    assert.equal(resC.apiKey, 'sk-bocha-campus-333');

    // Personal connected Tavily for tA1 takes precedence over shared connected Bocha!
    const personalTavily = await fetchJson(`${base}/api/connectors`, {
      method: 'POST',
      headers: tA1.headers,
      body: JSON.stringify({
        presetId: 'tavily-search',
        name: '个人直连 Tavily',
        endpointUrl: 'https://mcp.tavily.com/mcp/?tavilyApiKey=tvly-personal-a1-999',
        authType: 'none',
        visibility: 'private',
        enabled: true
      })
    });
    assert.equal(personalTavily.status, 201);
    const personalTavilyId = (personalTavily.data.connector as { id: string }).id;
    // Before personal is connected, shared connected campusBocha wins over personal idle
    const resABeforeConnect = resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tA1.id);
    assert.equal(resABeforeConnect.apiKey, 'sk-bocha-campus-333');
    // Once personal is connected, personal connected wins over shared connected
    bundle.appDb.db.prepare("UPDATE mcp_connectors SET status = 'connected' WHERE id = ?").run(personalTavilyId);
    const resAAfterConnect = resolveConfiguredSearchConnector(bundle.appDb, DEFAULT_TENANT_ID, tA1.id);
    assert.equal(resAAfterConnect.provider, 'tavily');
    assert.equal(resAAfterConnect.apiKey, 'tvly-personal-a1-999');

    // Clean up deptABocha check
    assert.ok(deptABochaId);

    // Bot shared scope validation:
    // 1. Teacher A1 creates dept_shared bot for own Dept A -> 201, deptId persisted, visible to A2, hidden from B
    const botA1Res = await fetchJson(`${base}/api/bots`, {
      method: 'POST',
      headers: tA1.headers,
      body: JSON.stringify({
        name: '智能制造教研助教',
        duty: '辅助智能制造学院教研资料整理',
        visibility: 'dept_shared',
        deptId: deptA
      })
    });
    assert.equal(botA1Res.status, 201);
    const botA1 = botA1Res.data.bot as { id: string; visibility: string; deptId: string | null };
    assert.equal(botA1.visibility, 'dept_shared');
    assert.equal(botA1.deptId, deptA);

    const botsForA2 = ((await fetchJson(`${base}/api/bots`, { headers: tA2.headers })).data.bots as Array<{ id: string }>);
    assert.ok(botsForA2.some((b) => b.id === botA1.id), 'Colleague in Dept A must see Dept A dept_shared bot');
    const botsForB = ((await fetchJson(`${base}/api/bots`, { headers: tB.headers })).data.bots as Array<{ id: string }>);
    assert.ok(!botsForB.some((b) => b.id === botA1.id), 'Teacher in Dept B must NOT see Dept A dept_shared bot');

    // 2. Teacher A1 attempting to create or patch a bot into Dept B / Major B / campus_shared -> 403
    const spoofDeptCreate = await fetchJson(`${base}/api/bots`, {
      method: 'POST',
      headers: tA1.headers,
      body: JSON.stringify({
        name: '越权跨院系助手',
        duty: '尝试挂到其他院系',
        visibility: 'dept_shared',
        deptId: deptB
      })
    });
    assert.equal(spoofDeptCreate.status, 403);

    const spoofMajorPatch = await fetchJson(`${base}/api/bots/${botA1.id}`, {
      method: 'PATCH',
      headers: tA1.headers,
      body: JSON.stringify({ visibility: 'major_shared', majorId: majorB })
    });
    assert.equal(spoofMajorPatch.status, 403);

    const spoofCampusCreate = await fetchJson(`${base}/api/bots`, {
      method: 'POST',
      headers: tA1.headers,
      body: JSON.stringify({
        name: '越权全校助手',
        duty: '尝试全校发布',
        visibility: 'campus_shared'
      })
    });
    assert.equal(spoofCampusCreate.status, 403);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await bundle.closeAsync(2_000);
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevDbDriver === undefined) delete process.env.TELO_DB_DRIVER;
    else process.env.TELO_DB_DRIVER = prevDbDriver;
    if (prevMysqlHost === undefined) delete process.env.MYSQL_HOST;
    else process.env.MYSQL_HOST = prevMysqlHost;
  }
});

test('T12-4: Core asset MySQL write-through mirroring (knowledge_bases, kb_files, mcp_connectors, bots) & 18-table zero-drift reconciliation + repair', async () => {
  assert.equal(DEFAULT_RECONCILE_TABLES.length, 18, 'DEFAULT_RECONCILE_TABLES must cover all 18 core campus tables');
  for (const tbl of ['knowledge_bases', 'kb_files', 'mcp_connectors', 'bots']) {
    assert.ok(
      (DEFAULT_RECONCILE_TABLES as readonly string[]).includes(tbl),
      `DEFAULT_RECONCILE_TABLES must include ${tbl}`
    );
  }

  const prevDbDriver = process.env.TELO_DB_DRIVER;
  const prevMysqlHost = process.env.MYSQL_HOST;
  delete process.env.TELO_DB_DRIVER;
  delete process.env.MYSQL_HOST;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t12-mirror18-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT });
  const { pool: mockPool, state } = createInMemoryMockMysqlPool();
  bundle.appDb.mysqlPool = mockPool;
  bundle.appDb.mysqlRepo = createCampusMysqlRepository(mockPool);

  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    mirrorInitialTenantsAndUsersToMysql(bundle.appDb.db, mockPool);

    const adminCookie = await loginAs(base, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie };

    // 1. Trigger official KB seeding + create/update/delete custom KB + kb_files
    const initKbList = await fetchJson(`${base}/api/knowledge-bases`, { headers: adminHeaders });
    assert.equal(initKbList.status, 200);
    assert.ok((state.tables.get('knowledge_bases')?.size ?? 0) >= 1, 'Official KB must be mirrored');
    assert.ok((state.tables.get('kb_files')?.size ?? 0) >= 4, 'Official KB files must be mirrored');

    const kb1Res = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '镜像校验库 A', scope: 'shared', description: '初始简介' })
    });
    assert.equal(kb1Res.status, 201);
    const kb1Id = (kb1Res.data.knowledgeBase as { id: string }).id;
    assert.equal(state.tables.get('knowledge_bases')?.get(kb1Id)?.name, '镜像校验库 A');

    await fetchJson(`${base}/api/knowledge-bases/${kb1Id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ name: '镜像校验库 A-改名' })
    });
    assert.equal(state.tables.get('knowledge_bases')?.get(kb1Id)?.name, '镜像校验库 A-改名');

    const f1Res = await fetchJson(`${base}/api/knowledge-bases/${kb1Id}/files`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'doc1.md', content: '# 文档一\n测试内容' })
    });
    assert.equal(f1Res.status, 201);
    const f1Id = (f1Res.data.file as { id: string }).id;
    assert.ok(state.tables.get('kb_files')?.has(f1Id), 'Uploaded kb_file must be mirrored');

    await fetchJson(`${base}/api/knowledge-bases/${kb1Id}/files/${f1Id}/content`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ content: '# 文档一更新\n新的测试正文' })
    });
    assert.ok(Number(state.tables.get('kb_files')?.get(f1Id)?.size_bytes ?? 0) > 10);

    // Create disposable KB + file, then delete KB -> both KB and child file deleted from MySQL
    const kbTempRes = await fetchJson(`${base}/api/knowledge-bases`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '待删临时库', scope: 'personal' })
    });
    const kbTempId = (kbTempRes.data.knowledgeBase as { id: string }).id;
    const fTempRes = await fetchJson(`${base}/api/knowledge-bases/${kbTempId}/files`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'temp.md', content: '临时文件' })
    });
    const fTempId = (fTempRes.data.file as { id: string }).id;
    assert.ok(state.tables.get('kb_files')?.has(fTempId));

    const delKbRes = await fetchJson(`${base}/api/knowledge-bases/${kbTempId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(delKbRes.status, 200);
    assert.equal(state.tables.get('knowledge_bases')?.has(kbTempId), false);
    assert.equal(state.tables.get('kb_files')?.has(fTempId), false);

    // 2. mcp_connectors CRUD + JSON import + never leak plaintext secret
    const plainSecret = 'sk-super-secret-bocha-plaintext-9988';
    const connRes = await fetchJson(`${base}/api/connectors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        presetId: 'bocha-search',
        name: '镜像测试连接器',
        endpointUrl: 'https://mcp.bochaai.com/sse',
        authType: 'bearer',
        secret: plainSecret,
        visibility: 'campus_shared',
        enabled: true
      })
    });
    assert.equal(connRes.status, 201);
    const connId = (connRes.data.connector as { id: string }).id;
    const mirroredConn = state.tables.get('mcp_connectors')?.get(connId);
    assert.ok(mirroredConn, 'Created connector must be mirrored to MySQL');
    assert.notEqual(mirroredConn.secret_enc, plainSecret, 'Mirrored secret_enc MUST stay encrypted (never plaintext)');
    assert.ok(String(mirroredConn.secret_enc || '').length > 0);
    assert.equal(mirroredConn.visibility, 'campus_shared');

    const patchConnRes = await fetchJson(`${base}/api/connectors/${connId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ name: '镜像测试连接器-改名' })
    });
    assert.equal(patchConnRes.status, 200);
    assert.equal(state.tables.get('mcp_connectors')?.get(connId)?.name, '镜像测试连接器-改名');

    const importRes = await fetchJson(`${base}/api/connectors/import-json`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        json: JSON.stringify({
          mcpServers: {
            importedTool: {
              url: 'https://example.com/mcp',
              headers: { Authorization: 'Bearer sk-import-plain-token' }
            }
          }
        })
      })
    });
    assert.equal(importRes.status, 201);
    const importedId = ((importRes.data.imported as Array<{ id: string }>)[0]!).id;
    const mirroredImported = state.tables.get('mcp_connectors')?.get(importedId);
    assert.ok(mirroredImported);
    assert.notEqual(mirroredImported.secret_enc, 'sk-import-plain-token');

    await fetchJson(`${base}/api/connectors/${importedId}`, { method: 'DELETE', headers: adminHeaders });
    assert.equal(state.tables.get('mcp_connectors')?.has(importedId), false);

    // 3. bots builtin seeding + custom CRUD + delete
    const botsListRes = await fetchJson(`${base}/api/bots`, { headers: adminHeaders });
    assert.equal(botsListRes.status, 200);
    assert.ok((state.tables.get('bots')?.size ?? 0) >= 5, 'Builtin bots must be mirrored to MySQL');

    const botCreateRes = await fetchJson(`${base}/api/bots`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '镜像测试助手', duty: '验证写穿镜像', visibility: 'all' })
    });
    assert.equal(botCreateRes.status, 201);
    const botId = (botCreateRes.data.bot as { id: string }).id;
    assert.equal(state.tables.get('bots')?.get(botId)?.name, '镜像测试助手');

    await fetchJson(`${base}/api/bots/${botId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ name: '镜像测试助手-新名' })
    });
    assert.equal(state.tables.get('bots')?.get(botId)?.name, '镜像测试助手-新名');

    const botTempRes = await fetchJson(`${base}/api/bots`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '临时可删助手', duty: '测试删除镜像' })
    });
    const botTempId = (botTempRes.data.bot as { id: string }).id;
    assert.ok(state.tables.get('bots')?.has(botTempId));
    await fetchJson(`${base}/api/bots/${botTempId}`, { method: 'DELETE', headers: adminHeaders });
    assert.equal(state.tables.get('bots')?.has(botTempId), false);

    // 4. db-health?reconcile=1 verifies 18 tables zero-drift
    const healthRes = await fetchJson(`${base}/api/admin/campus/db-health?reconcile=1`, { headers: adminHeaders });
    assert.equal(healthRes.status, 200);
    const rec = healthRes.data.reconciliation as {
      inSync: boolean;
      tables: Array<{
        table: string;
        sqliteCount: number;
        mysqlCount: number;
        missingInMysqlIds: string[];
        repairedInMysql: number;
        inSync: boolean;
      }>;
    };
    assert.equal(rec.tables.length, 18);
    assert.equal(rec.inSync, true, `Expected 18-table zero drift, got: ${JSON.stringify(rec.tables.filter((t) => !t.inSync))}`);

    // 5. Drop 1 row from each of the 4 newly-mirrored tables -> detect drift -> repair=1 restores zero-drift!
    state.tables.get('knowledge_bases')?.delete(kb1Id);
    state.tables.get('kb_files')?.delete(f1Id);
    state.tables.get('mcp_connectors')?.delete(connId);
    state.tables.get('bots')?.delete(botId);

    const driftRes = await fetchJson(`${base}/api/admin/campus/db-health?reconcile=1`, { headers: adminHeaders });
    const driftRec = driftRes.data.reconciliation as typeof rec;
    assert.equal(driftRec.inSync, false);
    assert.deepEqual(driftRec.tables.find((t) => t.table === 'knowledge_bases')?.missingInMysqlIds, [kb1Id]);
    assert.deepEqual(driftRec.tables.find((t) => t.table === 'kb_files')?.missingInMysqlIds, [f1Id]);
    assert.deepEqual(driftRec.tables.find((t) => t.table === 'mcp_connectors')?.missingInMysqlIds, [connId]);
    assert.deepEqual(driftRec.tables.find((t) => t.table === 'bots')?.missingInMysqlIds, [botId]);

    const repairRes = await fetchJson(`${base}/api/admin/campus/db-health?reconcile=1&repair=1`, { headers: adminHeaders });
    const repairRec = repairRes.data.reconciliation as typeof rec;
    assert.equal(repairRec.inSync, true);
    assert.equal(repairRec.tables.find((t) => t.table === 'knowledge_bases')?.repairedInMysql, 1);
    assert.equal(repairRec.tables.find((t) => t.table === 'kb_files')?.repairedInMysql, 1);
    assert.equal(repairRec.tables.find((t) => t.table === 'mcp_connectors')?.repairedInMysql, 1);
    assert.equal(repairRec.tables.find((t) => t.table === 'bots')?.repairedInMysql, 1);
    assert.ok(state.tables.get('knowledge_bases')?.has(kb1Id));
    assert.ok(state.tables.get('kb_files')?.has(f1Id));
    assert.ok(state.tables.get('mcp_connectors')?.has(connId));
    assert.ok(state.tables.get('bots')?.has(botId));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await bundle.closeAsync(2_000);
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevDbDriver === undefined) delete process.env.TELO_DB_DRIVER;
    else process.env.TELO_DB_DRIVER = prevDbDriver;
    if (prevMysqlHost === undefined) delete process.env.MYSQL_HOST;
    else process.env.MYSQL_HOST = prevMysqlHost;
  }
});

test('T12-5: bundle.closeAsync() awaits async MySQL pool flush/close before closing SQLite and is idempotent', async () => {
  const prevDbDriver = process.env.TELO_DB_DRIVER;
  const prevMysqlHost = process.env.MYSQL_HOST;
  delete process.env.TELO_DB_DRIVER;
  delete process.env.MYSQL_HOST;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-t12-shutdown-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT });

  const events: string[] = [];
  const { pool: mockPool } = createInMemoryMockMysqlPool();
  const originalClose = mockPool.close.bind(mockPool);
  let capturedTimeoutMs: number | undefined;

  mockPool.close = async (timeoutMs?: number) => {
    capturedTimeoutMs = timeoutMs;
    events.push('mysql:close:start');
    // Confirm SQLite is still open while MySQL mirror queue is flushing
    const row = bundle.appDb.db.prepare('SELECT 1 AS ok').get() as { ok: number };
    assert.equal(row.ok, 1, 'SQLite must remain open until mysqlPool.close() finishes flushing');
    await new Promise((r) => setTimeout(r, 80));
    await originalClose(timeoutMs);
    events.push('mysql:close:done');
  };

  bundle.appDb.mysqlPool = mockPool;
  bundle.appDb.mysqlRepo = createCampusMysqlRepository(mockPool);

  try {
    const started = Date.now();
    await bundle.closeAsync(3_500);
    const elapsed = Date.now() - started;

    assert.ok(elapsed >= 60, `closeAsync must await mysqlPool.close() flush delay, elapsed=${elapsed}ms`);
    assert.equal(capturedTimeoutMs, 3_500, 'closeAsync must forward timeoutMs to mysqlPool.close()');
    assert.deepEqual(events, ['mysql:close:start', 'mysql:close:done']);
    assert.equal(mockPool.ready, false);

    // SQLite handle must now be closed
    assert.throws(() => {
      bundle.appDb.db.prepare('SELECT 1').get();
    }, 'SQLite must be closed after closeAsync resolves');

    // Repeated calls to closeAsync() and sync close() must be 100% idempotent without throwing
    await bundle.closeAsync(1_000);
    await bundle.appDb.closeAsync(1_000);
    bundle.close();
    bundle.appDb.close();
    assert.deepEqual(events, ['mysql:close:start', 'mysql:close:done'], 'mysqlPool.close() must run only once');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevDbDriver === undefined) delete process.env.TELO_DB_DRIVER;
    else process.env.TELO_DB_DRIVER = prevDbDriver;
    if (prevMysqlHost === undefined) delete process.env.MYSQL_HOST;
    else process.env.MYSQL_HOST = prevMysqlHost;
  }
});
