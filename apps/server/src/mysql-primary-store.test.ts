import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OrgDepartmentDTO, TokenQuotaPolicyDTO } from '@teachcub/shared';
import { initDatabase } from './db.js';
import { createServer } from './app.js';
import { resolveDbMode, isMysqlPrimaryStrict } from './db/storage-mode.js';
import {
  createCampusDataStore,
  hydrateSqliteCacheFromMysqlPrimary
} from './db/campus-store.js';
import type { CampusMysqlPool } from './db/mysql-adapter.js';
import type { CampusMysqlRepository } from './db/campus-mysql-repo.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Pillar 4.1: resolveDbMode defaults MySQL to mysql-primary and honors explicit mysql-mirror & strict flags', () => {
  assert.equal(resolveDbMode('sqlite', {}), 'sqlite');
  assert.equal(resolveDbMode('sqlite', { TELO_DB_MODE: 'mysql-primary' }), 'sqlite');
  assert.equal(resolveDbMode('mysql', {}), 'mysql-primary');
  assert.equal(resolveDbMode('mysql', { TELO_DB_MODE: 'mysql-primary' }), 'mysql-primary');
  assert.equal(resolveDbMode('mysql', { TELO_DB_MODE: 'mysql-mirror' }), 'mysql-mirror');
  assert.equal(resolveDbMode('mysql', { TEACHCUB_DB_MODE: 'mirror' }), 'mysql-mirror');

  assert.equal(isMysqlPrimaryStrict({}), false);
  assert.equal(isMysqlPrimaryStrict({ TELO_MYSQL_STRICT: '1' }), true);
  assert.equal(isMysqlPrimaryStrict({ TELO_MYSQL_STRICT: '0' }), false);
});

test('Pillar 4.2: hydrateSqliteCacheFromMysqlPrimary pulls authoritative MySQL rows into SQLite and seeds empty MySQL tables', async () => {
  const tmpDir = makeTempDir('telo-mysql-primary-hydrate-');
  const appDb = initDatabase({ dataDir: tmpDir });
  try {
    const tenantId = (
      appDb.db.prepare('SELECT id FROM tenants LIMIT 1').get() as { id: string }
    ).id;

    // Seed fake authoritative MySQL rows for org_departments, leave org_majors empty in MySQL
    const mysqlState: Record<string, Array<Record<string, unknown>>> = {
      org_departments: [
        {
          id: 'dept_mysql_auth_1',
          tenant_id: tenantId,
          code: 'MYSQL-CS',
          name: '人工智能与计算机学院（MySQL主库权威行）',
          sort_order: 1,
          created_at: '2026-12-28T00:00:00.000Z',
          extra_unknown_mysql_col: 'should_be_ignored_safely'
        }
      ],
      tenants: []
    };
    const upsertedToMysql: Array<{ table: string; row: Record<string, unknown> }> = [];

    const mockPool = {
      ready: true,
      async query<T>(sql: string): Promise<T[]> {
        const m = sql.match(/FROM\s+`([a-zA-Z0-9_]+)`/i);
        const table = m ? m[1] : '';
        return (mysqlState[table] || []) as T[];
      },
      async upsertRow(table: string, row: Record<string, unknown>): Promise<void> {
        upsertedToMysql.push({ table, row });
      }
    } as unknown as CampusMysqlPool;

    const report = await hydrateSqliteCacheFromMysqlPrimary(appDb.db, mockPool, {
      tables: ['org_departments', 'tenants']
    });

    assert.equal(report.mode, 'mysql-primary');
    assert.equal(report.primaryAuthoritative, true);
    assert.equal(report.hydratedTables, 1);
    assert.equal(report.hydratedRows, 1);
    assert.ok(report.seededToMysqlRows >= 1, 'empty MySQL tenants table should be seeded from local bootstrap');
    assert.equal(report.lastError, null);

    // Verify authoritative MySQL row was hydrated into SQLite cache safely ignoring unknown columns
    const hydratedDept = appDb.db
      .prepare('SELECT id, code, name FROM org_departments WHERE id = ?')
      .get('dept_mysql_auth_1') as { id: string; code: string; name: string } | undefined;
    assert.equal(hydratedDept?.code, 'MYSQL-CS');
    assert.equal(hydratedDept?.name, '人工智能与计算机学院（MySQL主库权威行）');

    // Verify empty MySQL table received bootstrap seed
    assert.ok(upsertedToMysql.some((u) => u.table === 'tenants' && u.row.id === tenantId));
  } finally {
    appDb.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pillar 4.3: CampusDataStore reads directly from MySQL, writes through synchronously, and fails closed under TELO_MYSQL_STRICT=1', async () => {
  const tmpDir = makeTempDir('telo-campus-store-');
  const appDb = initDatabase({ dataDir: tmpDir });
  const prevStrict = process.env.TELO_MYSQL_STRICT;
  try {
    const tenantId = (
      appDb.db.prepare('SELECT id FROM tenants LIMIT 1').get() as { id: string }
    ).id;

    let mysqlReady = true;
    let shouldFailWrite = false;
    const mysqlDepts: OrgDepartmentDTO[] = [
      {
        id: 'dept_from_mysql',
        code: 'CLOTHING',
        name: '服装工程学院（MySQL直读）',
        sortOrder: 1,
        majorCount: 2,
        memberCount: 5,
        createdAt: '2026-12-28T00:00:00.000Z'
      }
    ];
    const mysqlPolicies: TokenQuotaPolicyDTO[] = [];

    const mockPool = {
      get ready() {
        return mysqlReady;
      },
      async deleteById(_table: string, id: string): Promise<number> {
        if (shouldFailWrite) throw new Error('MySQL connection lost during delete');
        const idx = mysqlDepts.findIndex((d) => d.id === id);
        if (idx >= 0) mysqlDepts.splice(idx, 1);
        return idx >= 0 ? 1 : 0;
      }
    } as unknown as CampusMysqlPool;

    const mockRepo = {
      async listDepartments(): Promise<OrgDepartmentDTO[]> {
        return [...mysqlDepts];
      },
      async upsertDepartment(
        _tid: string,
        input: { code: string; name: string; sortOrder?: number }
      ): Promise<OrgDepartmentDTO> {
        if (shouldFailWrite) throw new Error('MySQL write timeout');
        const row: OrgDepartmentDTO = {
          id: `dept_my_${mysqlDepts.length + 1}`,
          code: input.code,
          name: input.name,
          sortOrder: input.sortOrder ?? 0,
          majorCount: 0,
          memberCount: 0,
          createdAt: new Date().toISOString()
        };
        mysqlDepts.push(row);
        return row;
      },
      async deleteDepartment(_tid: string, id: string): Promise<number> {
        return mockPool.deleteById('org_departments', id, _tid);
      },
      async listQuotaPolicies(): Promise<TokenQuotaPolicyDTO[]> {
        return [...mysqlPolicies];
      },
      async upsertQuotaPolicy(
        _tid: string,
        actorName: string,
        input: { scopeType: 'campus'; scopeId: string; period: 'monthly'; tokenLimit: number }
      ): Promise<TokenQuotaPolicyDTO> {
        if (shouldFailWrite) throw new Error('MySQL quota write rejected');
        const pol: TokenQuotaPolicyDTO = {
          id: 'qpol_my_1',
          scopeType: input.scopeType,
          scopeId: input.scopeId || 'all',
          period: input.period,
          tokenLimit: input.tokenLimit,
          warnRatio: 0.8,
          enabled: true,
          usedTokens: 0,
          updatedBy: actorName,
          updatedAt: new Date().toISOString()
        };
        mysqlPolicies.push(pol);
        return pol;
      }
    } as unknown as CampusMysqlRepository;

    const store = createCampusDataStore(() => appDb, {
      mode: 'mysql-primary',
      mysqlPool: mockPool,
      mysqlRepo: mockRepo
    });

    assert.equal(store.mode, 'mysql-primary');
    assert.equal(store.isMysqlPrimaryActive(), true);

    // 1. Direct read hits MySQL primary
    const depts = await store.listDepartments(tenantId);
    assert.equal(depts.length, 1);
    assert.equal(depts[0].id, 'dept_from_mysql');

    // 2. Synchronous write-through updates MySQL first AND syncs local SQLite cache
    const created = await store.upsertDepartment(tenantId, {
      code: 'MECH',
      name: '智能制造学院',
      sortOrder: 2
    });
    assert.equal(created.code, 'MECH');
    assert.equal(mysqlDepts.length, 2);
    const cachedSqlite = appDb.db
      .prepare('SELECT code, name FROM org_departments WHERE tenant_id = ? AND code = ?')
      .get(tenantId, 'MECH') as { code: string; name: string } | undefined;
    assert.equal(cachedSqlite?.name, '智能制造学院');

    // 3. Quota upsert passes actorName cleanly to both MySQL & SQLite
    const pol = await store.upsertQuotaPolicy(tenantId, '校级管理员', {
      scopeType: 'campus',
      scopeId: 'all',
      period: 'monthly',
      tokenLimit: 500_000
    });
    assert.equal(pol.updatedBy, '校级管理员');
    assert.equal(mysqlPolicies.length, 1);

    // 4. Fail-closed under TELO_MYSQL_STRICT=1 when MySQL write fails
    process.env.TELO_MYSQL_STRICT = '1';
    shouldFailWrite = true;
    await assert.rejects(
      () => store.upsertDepartment(tenantId, { code: 'STRICT_FAIL', name: '严格模式测试学院' }),
      /MySQL write timeout/
    );

    // 5. Fail-closed under TELO_MYSQL_STRICT=1 when MySQL pool is offline
    shouldFailWrite = false;
    mysqlReady = false;
    assert.equal(store.isMysqlPrimaryActive(), false);
    await assert.rejects(
      () => store.upsertDepartment(tenantId, { code: 'OFFLINE_FAIL', name: '断连测试学院' }),
      /TELO_MYSQL_STRICT=1/
    );
  } finally {
    if (prevStrict === undefined) delete process.env.TELO_MYSQL_STRICT;
    else process.env.TELO_MYSQL_STRICT = prevStrict;
    appDb.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pillar 4.4: /api/health and /api/admin/campus/db-health expose dbMode & primaryAuthoritative cleanly', async () => {
  const tmpDir = makeTempDir('telo-health-dbmode-');
  const bundle = createServer({ dataDir: tmpDir });
  const server = bundle.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      dbDriver: string;
      dbMode: string;
    };
    assert.equal(health.ok, true);
    assert.equal(health.dbDriver, 'sqlite');
    assert.equal(health.dbMode, 'sqlite');

    // Login as seeded campus admin
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD || 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';

    const dbHealthRes = await fetch(`${base}/api/admin/campus/db-health`, {
      headers: { Cookie: cookie }
    });
    assert.equal(dbHealthRes.status, 200);
    const dbHealth = (await dbHealthRes.json()) as {
      dbDriver: string;
      dbMode: string;
      primaryAuthoritative: boolean;
    };
    assert.equal(dbHealth.dbDriver, 'sqlite');
    assert.equal(dbHealth.dbMode, 'sqlite');
    assert.equal(dbHealth.primaryAuthoritative, false);

    // Exercise async campusStore CRUD route end-to-end
    const createDept = await fetch(`${base}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ code: 'P4_TEST', name: '数据底座验收学院', sortOrder: 9 })
    });
    assert.equal(createDept.status, 201);
    const deptPayload = (await createDept.json()) as { department: OrgDepartmentDTO };
    assert.equal(deptPayload.department.code, 'P4_TEST');

    const listRes = await fetch(`${base}/api/admin/campus/org/departments`, {
      headers: { Cookie: cookie }
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { departments: OrgDepartmentDTO[] };
    assert.ok(listBody.departments.some((d) => d.code === 'P4_TEST'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await bundle.closeAsync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
