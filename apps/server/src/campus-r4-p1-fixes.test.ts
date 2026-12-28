import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { UserDTO } from '@teachcub/shared';
import { createServer } from './app.js';
import { canUserAccessSharedKb } from './admin.js';
import { getBotByIdOrSlug, getRunnableBotForUser } from './bots.js';
import {
  clearSsoReplayMemoryCache,
  isSsoTokenExchanged,
  signCampusSsoToken
} from './campus-sso.js';
import { buildConnectorToolsForUser } from './connectors.js';
import {
  buildSafeDeleteByIdSql,
  buildSafeUpsertSql,
  parseMysqlSchemaTableNames,
  resolveMysqlSchemaPath,
  type CampusMysqlPool,
  type MysqlParam
} from './db/mysql-adapter.js';
import { CampusMysqlRepository, clampMysqlLimit } from './db/campus-mysql-repo.js';
import { HarnessGuard } from './harness.js';
import {
  buildTeloChiefTools,
  executeRetryDelegationStep,
  finishDelegationStep,
  recordDelegationStepStart
} from './telo-chief-tools.js';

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
    async flushMirrorQueue() {
      return { flushed: 0, remaining: 0, failed: 0 };
    },
    async close() {}
  } as unknown as CampusMysqlPool;
  return { upserts, deletes, pool };
}

async function startTestServer(existingDataDir?: string) {
  const ownsDir = !existingDataDir;
  const dataDir = existingDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r4-p1-'));
  const bundle = createServer({ dataDir, repoRoot: REPO_ROOT });
  const srv = http.createServer(bundle.app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const cleanup = async (removeDir = ownsDir) => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await bundle.closeAsync(2_000);
    if (removeDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
  return { bundle, baseUrl, dataDir, cleanup };
}

async function loginCookie(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  return (res.headers.get('set-cookie') || '').split(';')[0] || '';
}

function loadUserDto(bundle: ReturnType<typeof createServer>, username: string): UserDTO {
  const row = bundle.appDb.db
    .prepare(
      `SELECT id, tenant_id, username, display_name, role, auth_source, dept_id, major_id, external_user_id, created_at
       FROM users WHERE username = ? LIMIT 1`
    )
    .get(username) as {
    id: string;
    tenant_id: string;
    username: string;
    display_name: string;
    role: 'admin' | 'teacher' | 'student';
    auth_source: 'local' | 'sso';
    dept_id: string | null;
    major_id: string | null;
    external_user_id: string | null;
    created_at: string;
  };
  assert.ok(row, `Expected user ${username}`);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    authSource: row.auth_source,
    deptId: row.dept_id,
    majorId: row.major_id,
    externalUserId: row.external_user_id,
    createdAt: row.created_at
  };
}

// ============================================================================
// F-01: Disabled or grant-revoked Bots blocked across channels, tasks, retry & scheduled tools
// ============================================================================

test('R4-F01: disabled or grant-revoked Bots cannot bypass via channels, tasks, retry-step, or manage_scheduled_task', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginCookie(baseUrl, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const adminDto = loadUserDto(bundle, 'admin');

    const deptA = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'R4F01-A', name: '智能制造学院' })
    })).json()) as { department: { id: string } }).department;
    const deptB = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'R4F01-B', name: '服装设计学院' })
    })).json()) as { department: { id: string } }).department;

    const createTeacher = async (username: string, deptId: string) => {
      const r = await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123', displayName: username, role: 'teacher' })
      });
      assert.equal(r.status, 201);
      const dto = loadUserDto(bundle, username);
      await fetch(`${baseUrl}/api/admin/campus/org/members`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: dto.id, deptId, orgRole: 'teacher' })
      });
      const cookie = await loginCookie(baseUrl, username, 'password123');
      return { dto: loadUserDto(bundle, username), cookie };
    };

    const teacherA = await createTeacher('r4_f01_ta', deptA.id);
    const teacherB = await createTeacher('r4_f01_tb', deptB.id);

    // Ensure built-in doc-writer exists and create a DM + group channel for teacherA BEFORE disabling
    const docBot = getBotByIdOrSlug(bundle.appDb, 'tenant-default', 'doc-writer');
    assert.ok(docBot, 'Expected built-in doc-writer');
    assert.ok(getRunnableBotForUser(bundle.appDb, teacherA.dto, docBot.id));

    const preDmRes = await fetch(`${baseUrl}/api/channels/dm/${docBot.id}`, {
      method: 'POST',
      headers: { Cookie: teacherA.cookie }
    });
    assert.equal(preDmRes.status, 201);
    const preDm = ((await preDmRes.json()) as { channel: { id: string } }).channel;

    const preGroupRes = await fetch(`${baseUrl}/api/channels`, {
      method: 'POST',
      headers: { Cookie: teacherA.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试群', memberBotIds: ['telo-bot'] })
    });
    assert.equal(preGroupRes.status, 201);
    const preGroup = ((await preGroupRes.json()) as { channel: { id: string } }).channel;

    // Seed a failed delegation step targeting doc-bot BEFORE disabling
    const step = recordDelegationStepStart(bundle.appDb, {
      tenantId: 'tenant-default',
      userId: teacherA.dto.id,
      scopeType: 'channel',
      scopeId: preGroup.id,
      parentRunId: 'run_f01_parent',
      targetBot: docBot.slug,
      targetBotId: docBot.id,
      targetBotName: docBot.name,
      avatarStyle: docBot.avatarStyle,
      taskTitle: '测试单步重试',
      taskPrompt: '请整理提纲',
      doneMeans: '输出大纲'
    });
    finishDelegationStep(bundle.appDb, step.stepId, {
      status: 'failed',
      durationMs: 120,
      error: '模拟超时',
      retryable: true
    });

    // Seed a completed campus_task targeting doc-bot BEFORE disabling (to test confirmTask guard)
    const now = new Date().toISOString();
    const taskId = 'ctask_r4_f01_confirm';
    bundle.appDb.db
      .prepare(
        `INSERT INTO campus_tasks (
          id, tenant_id, user_id, dept_id, major_id, project_id, bot_slug, skill_slug,
          title, prompt, input_context_json, model_tier, model_used, status, current_phase,
          step_count, elapsed_ms, prompt_tokens, completion_tokens, artifacts_json,
          result_summary, result_content, error_message, callback_url, session_id, run_id,
          created_at, updated_at, finished_at
        ) VALUES (?, 'tenant-default', ?, ?, NULL, NULL, ?, '', 'F01续跑测试', '测试提示', '{}',
          'default', '', 'completed', '第1批完成', 1, 100, 0, 0, '[]', '', '', '', '', 'csess_f01', NULL, ?, ?, ?)`
      )
      .run(taskId, teacherA.dto.id, deptA.id, docBot.slug, now, now, now);

    // 1. Admin globally disables doc-bot (enabled = 0)
    bundle.appDb.db.prepare('UPDATE bots SET enabled = 0 WHERE id = ?').run(docBot.id);
    assert.equal(getRunnableBotForUser(bundle.appDb, teacherA.dto, docBot.id), null);
    assert.equal(getRunnableBotForUser(bundle.appDb, adminDto, docBot.id), null, 'Disabled bot must not be runnable even for admin');

    // DM / Group create / Group patch / Existing DM message send -> ALL blocked
    assert.equal(
      (await fetch(`${baseUrl}/api/channels/dm/${docBot.id}`, { method: 'POST', headers: { Cookie: teacherA.cookie } })).status,
      404
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/channels`, {
          method: 'POST',
          headers: { Cookie: teacherA.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '禁用助手群', memberBotIds: [docBot.id] })
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/channels/${preGroup.id}`, {
          method: 'PATCH',
          headers: { Cookie: teacherA.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberBotIds: [docBot.id] })
        })
      ).status,
      403
    );
    const sendDisabledDm = await fetch(`${baseUrl}/api/channels/${preDm.id}/messages`, {
      method: 'POST',
      headers: { Cookie: teacherA.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '尝试触发已禁用助手' })
    });
    assert.equal(sendDisabledDm.status, 403, 'Sending message to DM whose bot is disabled must return 403');
    const orphanCount = (
      bundle.appDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM channel_messages WHERE channel_id = ? AND sender_type = 'user'")
        .get(preDm.id) as { cnt: number }
    ).cnt;
    assert.equal(orphanCount, 0, 'Blocked message send must not leave orphan user message');

    // submitTask & confirmTask blocked with 403
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/tasks`, {
          method: 'POST',
          headers: { Cookie: teacherA.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '触发禁用助手', prompt: 'hello', targetBot: docBot.slug })
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/tasks/${taskId}/confirm`, {
          method: 'POST',
          headers: { Cookie: teacherA.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'continue', message: '继续' })
        })
      ).status,
      403
    );

    // executeRetryDelegationStep blocked with 403
    const retryDisabled = await executeRetryDelegationStep({
      appDb: bundle.appDb,
      runtime: bundle.runtime,
      user: teacherA.dto,
      scopeType: 'channel',
      scopeId: preGroup.id,
      stepId: step.stepId
    });
    assert.equal(retryDisabled.httpStatus, 403);
    assert.equal(retryDisabled.body.ok, false);

    // manage_scheduled_task rejects disabled bot
    const chiefToolsA = buildTeloChiefTools({
      appDb: bundle.appDb,
      user: teacherA.dto,
      sessionId: 'sess-r4-f01',
      sourceType: 'session',
      sourceTitle: 'r4-f01',
      defaultProjectId: null,
      emit: () => {},
      guard: new HarnessGuard(),
      allowTool: () => true
    });
    const schedToolA = chiefToolsA.find((t) => t.name === 'manage_scheduled_task');
    assert.ok(schedToolA);
    const schedDisabledRes = await schedToolA.execute('tc-1', {
      action: 'create',
      name: '禁用助手定时任务',
      cronExpr: '0 9 * * 1',
      prompt: '巡检',
      expertId: docBot.slug
    });
    assert.equal((schedDisabledRes as { isError?: boolean }).isError, true);

    // 2. Re-enable doc-bot, but restrict campus_resource_grants strictly to Dept A -> Teacher B must be blocked everywhere
    bundle.appDb.db.prepare('UPDATE bots SET enabled = 1 WHERE id = ?').run(docBot.id);
    await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'bot',
        resourceId: docBot.slug,
        resourceName: docBot.name,
        scopeType: 'dept',
        scopeId: deptA.id
      })
    });

    assert.ok(getRunnableBotForUser(bundle.appDb, teacherA.dto, docBot.slug));
    assert.equal(getRunnableBotForUser(bundle.appDb, teacherB.dto, docBot.slug), null);
    assert.equal(
      (await fetch(`${baseUrl}/api/channels/dm/${docBot.id}`, { method: 'POST', headers: { Cookie: teacherB.cookie } })).status,
      404
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/tasks`, {
          method: 'POST',
          headers: { Cookie: teacherB.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '跨院系越权任务', prompt: 'hello', targetBot: docBot.slug })
        })
      ).status,
      403
    );

    // Revoke step retry for Teacher B too
    const stepB = recordDelegationStepStart(bundle.appDb, {
      tenantId: 'tenant-default',
      userId: teacherB.dto.id,
      scopeType: 'channel',
      scopeId: 'chn_b',
      parentRunId: 'run_b',
      targetBot: docBot.slug,
      targetBotId: docBot.id,
      targetBotName: docBot.name,
      avatarStyle: docBot.avatarStyle,
      taskTitle: 'B重试',
      taskPrompt: 'hello',
      doneMeans: 'ok'
    });
    finishDelegationStep(bundle.appDb, stepB.stepId, { status: 'failed', durationMs: 120, error: 'err', retryable: true });
    const retryRevokedB = await executeRetryDelegationStep({
      appDb: bundle.appDb,
      runtime: bundle.runtime,
      user: teacherB.dto,
      scopeType: 'channel',
      scopeId: 'chn_b',
      stepId: stepB.stepId
    });
    assert.equal(retryRevokedB.httpStatus, 403);
  } finally {
    await cleanup();
  }
});

// ============================================================================
// F-02: Campus admin PATCH on dept_shared / major_shared KB must NOT elevate visibility to campus_shared
// ============================================================================

test('R4-F02: campus admin editing dept_shared or major_shared KB preserves visibility and P0-3 fail-closed guard', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginCookie(baseUrl, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const deptA = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'R4F02-A', name: '机电工程学院' })
    })).json()) as { department: { id: string } }).department;
    const deptB = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'R4F02-B', name: '商学院' })
    })).json()) as { department: { id: string } }).department;
    const majorA = ((await (await fetch(`${baseUrl}/api/admin/campus/org/majors`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deptId: deptA.id, code: '260102', name: '智能制造工程技术' })
    })).json()) as { major: { id: string } }).major;

    const createUser = async (username: string, deptId: string, orgRole: string, majorId?: string) => {
      await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123', displayName: username, role: 'teacher' })
      });
      const dto = loadUserDto(bundle, username);
      await fetch(`${baseUrl}/api/admin/campus/org/members`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: dto.id, deptId, majorId: majorId ?? null, orgRole })
      });
      const cookie = await loginCookie(baseUrl, username, 'password123');
      return { dto: loadUserDto(bundle, username), cookie };
    };

    const deptAdminA = await createUser('r4_f02_da', deptA.id, 'dept_admin', majorA.id);
    const teacherB = await createUser('r4_f02_tb', deptB.id, 'teacher');

    // Dept admin A creates dept_shared KB
    const createKbRes = await fetch(`${baseUrl}/api/knowledge-bases`, {
      method: 'POST',
      headers: { Cookie: deptAdminA.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '机电院系内部资料库', description: '原描述', scope: 'shared' })
    });
    assert.equal(createKbRes.status, 201);
    const deptKb = ((await createKbRes.json()) as { knowledgeBase: { id: string } }).knowledgeBase;

    // Seed a major_shared KB as well
    const now = new Date().toISOString();
    const majorKbId = 'kb_r4_f02_major_shared';
    bundle.appDb.db
      .prepare(
        `INSERT INTO knowledge_bases (id, tenant_id, user_id, name, description, scope, visibility, dept_id, major_id, engine, created_at, updated_at)
         VALUES (?, 'tenant-default', ?, '智能制造专业共享库', '初始描述', 'shared', 'major_shared', ?, ?, 'local', ?, ?)`
      )
      .run(majorKbId, deptAdminA.dto.id, deptA.id, majorA.id, now, now);

    // Campus admin renames BOTH KBs (one without scope, one with explicit scope='shared')
    const patchDept = await fetch(`${baseUrl}/api/knowledge-bases/${deptKb.id}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '机电院系内部资料库（已审校）', description: '更新说明' })
    });
    assert.equal(patchDept.status, 200);

    const patchMajor = await fetch(`${baseUrl}/api/knowledge-bases/${majorKbId}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '智能制造专业共享库（2026）', scope: 'shared' })
    });
    assert.equal(patchMajor.status, 200);

    const deptRow = bundle.appDb.db
      .prepare('SELECT visibility, dept_id FROM knowledge_bases WHERE id = ?')
      .get(deptKb.id) as { visibility: string; dept_id: string | null };
    assert.equal(deptRow.visibility, 'dept_shared', 'Campus admin rename must NOT elevate dept_shared to campus_shared');
    assert.equal(deptRow.dept_id, deptA.id);

    const majorRow = bundle.appDb.db
      .prepare('SELECT visibility, dept_id, major_id FROM knowledge_bases WHERE id = ?')
      .get(majorKbId) as { visibility: string; dept_id: string | null; major_id: string | null };
    assert.equal(majorRow.visibility, 'major_shared', 'Campus admin edit must NOT elevate major_shared to campus_shared');
    assert.equal(majorRow.major_id, majorA.id);

    // Delete all campus_resource_grants for deptKb -> Teacher B MUST remain blocked (zero Fail-Open)
    bundle.appDb.db
      .prepare("DELETE FROM campus_resource_grants WHERE resource_type = 'kb' AND resource_id = ?")
      .run(deptKb.id);
    assert.equal(
      canUserAccessSharedKb(bundle.appDb, 'tenant-default', teacherB.dto.id, teacherB.dto.role, deptKb.id),
      false,
      'After removing grants, Dept B teacher must still be blocked from dept_shared KB'
    );
    assert.equal(
      canUserAccessSharedKb(bundle.appDb, 'tenant-default', teacherB.dto.id, teacherB.dto.role, majorKbId),
      false
    );
  } finally {
    await cleanup();
  }
});

// ============================================================================
// F-03: Persistent sso_consumed_tokens anti-replay across restart + lowercase bearer
// ============================================================================

test('R4-F03: consumed campusToken persists across process restart, mirrors to MySQL, prunes expired rows, and supports case-insensitive Bearer', async () => {
  const prevSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  const ssoSecret = 'r4_f03_strong_sso_secret_2026_alpha11';
  process.env.TELO_CAMPUS_SSO_SECRET = ssoSecret;

  const sharedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-r4-f03-'));
  try {
    const jti = 'jti-r4-f03-persist-001';
    const oneTimeTok = signCampusSsoToken(
      { sub: 'r4_f03_admin', username: 'r4_f03_admin', displayName: '教务管理员', role: 'admin', jti },
      ssoSecret,
      600
    );

    // Server instance #1: consume token & verify SQLite + MySQL mirror write
    const srv1 = await startTestServer(sharedDataDir);
    const spy = createMirrorSpy();
    srv1.bundle.appDb.mysqlPool = spy.pool;
    try {
      const ex1 = await fetch(`${srv1.baseUrl}/api/auth/campus-sso/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: oneTimeTok })
      });
      assert.equal(ex1.status, 200);

      const persistedRow = srv1.bundle.appDb.db
        .prepare('SELECT replay_key, exp_sec FROM sso_consumed_tokens WHERE replay_key = ?')
        .get(`jti:${jti}`) as { replay_key: string; exp_sec: number } | undefined;
      assert.ok(persistedRow, 'Consumed token must be persisted in SQLite sso_consumed_tokens');
      assert.ok(persistedRow.exp_sec > Math.floor(Date.now() / 1000));

      assert.ok(
        spy.upserts.some((u) => u.table === 'sso_consumed_tokens' && u.row.replay_key === `jti:${jti}`),
        'Consumed token must be mirrored to MySQL sso_consumed_tokens'
      );

      // Seed an already-expired token row to verify DB pruning
      srv1.bundle.appDb.db
        .prepare('INSERT INTO sso_consumed_tokens (replay_key, exp_sec) VALUES (?, ?)')
        .run('jti:expired-row-001', Math.floor(Date.now() / 1000) - 30);
    } finally {
      await srv1.cleanup(false);
    }

    // Simulate full process restart: clear in-memory Map & boot server instance #2 on the SAME dataDir
    clearSsoReplayMemoryCache();
    const srv2 = await startTestServer(sharedDataDir);
    const spy2 = createMirrorSpy();
    srv2.bundle.appDb.mysqlPool = spy2.pool;
    try {
      assert.equal(isSsoTokenExchanged(oneTimeTok, jti), false, 'Memory cache should be empty immediately after restart');
      assert.equal(
        isSsoTokenExchanged(oneTimeTok, jti, srv2.bundle.appDb),
        true,
        'Persistent SQLite check must detect consumed token after restart'
      );

      // Verify expired row was pruned and mirror-deleted
      const prunedRow = srv2.bundle.appDb.db
        .prepare('SELECT replay_key FROM sso_consumed_tokens WHERE replay_key = ?')
        .get('jti:expired-row-001');
      assert.equal(prunedRow, undefined, 'Expired sso_consumed_tokens row should be pruned');
      assert.ok(
        spy2.deletes.some((d) => d.table === 'sso_consumed_tokens' && d.id === 'jti:expired-row-001'),
        'Pruned expired token should mirror-delete from MySQL'
      );

      // Clear memory cache again to prove HTTP routes themselves hit SQLite persistence
      clearSsoReplayMemoryCache();
      const replayExchange = await fetch(`${srv2.baseUrl}/api/auth/campus-sso/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: oneTimeTok })
      });
      assert.equal(replayExchange.status, 401, 'Replaying consumed token on /exchange after restart must return 401');

      clearSsoReplayMemoryCache();
      const replayBearerLower = await fetch(`${srv2.baseUrl}/api/v1/tasks`, {
        headers: { Authorization: `bearer ${oneTimeTok}` }
      });
      assert.equal(replayBearerLower.status, 401, 'Consumed token with lowercase bearer must return 401');

      // Fresh unconsumed token with lowercase `bearer ` prefix MUST work
      const freshTok = signCampusSsoToken(
        { sub: 'r4_f03_teacher', username: 'r4_f03_teacher', displayName: '林老师', role: 'teacher', jti: 'jti-fresh-r4-002' },
        ssoSecret,
        300
      );
      const lowerBearerMe = await fetch(`${srv2.baseUrl}/api/auth/me`, {
        headers: { Authorization: `bearer ${freshTok}` }
      });
      assert.equal(lowerBearerMe.status, 200);
      const meJson = (await lowerBearerMe.json()) as { user?: { username?: string } };
      assert.equal(meJson.user?.username, 'r4_f03_teacher', 'Lowercase bearer prefix must be accepted for valid token');
    } finally {
      await srv2.cleanup(false);
    }
  } finally {
    fs.rmSync(sharedDataDir, { recursive: true, force: true });
    if (prevSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSecret;
  }
});

// ============================================================================
// F-04 & F-05: delegation_steps/sso_consumed_tokens PK mapping & clampMysqlLimit NaN guard
// ============================================================================

test('R4-F04 & R4-F05: delegation_steps & sso_consumed_tokens use true PK columns and clampMysqlLimit prevents LIMIT NaN', async () => {
  // F-04 SQL builders
  const delStep = buildSafeDeleteByIdSql('delegation_steps', 'step_abc', 'tenant-default');
  assert.equal(delStep.sql, 'DELETE FROM `delegation_steps` WHERE `step_id` = ? AND `tenant_id` = ?');
  assert.deepEqual(delStep.params, ['step_abc', 'tenant-default']);

  const upsertStep = buildSafeUpsertSql('delegation_steps', {
    step_id: 'step_abc',
    tenant_id: 'tenant-default',
    status: 'completed'
  });
  assert.ok(upsertStep);
  const updateClauseStep = upsertStep.sql.split('ON DUPLICATE KEY UPDATE')[1] || '';
  assert.ok(!updateClauseStep.includes('`step_id`'), 'Primary key step_id must be excluded from ON DUPLICATE KEY UPDATE');

  const delSso = buildSafeDeleteByIdSql('sso_consumed_tokens', 'jti:xyz');
  assert.equal(delSso.sql, 'DELETE FROM `sso_consumed_tokens` WHERE `replay_key` = ?');
  assert.deepEqual(delSso.params, ['jti:xyz']);

  const upsertSso = buildSafeUpsertSql('sso_consumed_tokens', {
    replay_key: 'jti:xyz',
    exp_sec: 1_999_999_999
  });
  assert.ok(upsertSso);
  assert.match(upsertSso.sql, /ON DUPLICATE KEY UPDATE `exp_sec` = \?/);

  // F-05 clampMysqlLimit unit matrix
  assert.equal(clampMysqlLimit(undefined, 50, 200), 50);
  assert.equal(clampMysqlLimit(null, 50, 200), 50);
  assert.equal(clampMysqlLimit('', 50, 200), 50);
  assert.equal(clampMysqlLimit(NaN, 50, 200), 50);
  assert.equal(clampMysqlLimit('abc', 60, 200), 60);
  assert.equal(clampMysqlLimit(Infinity, 100, 500), 100);
  assert.equal(clampMysqlLimit(-10, 50, 200), 1);
  assert.equal(clampMysqlLimit(0, 50, 200), 1);
  assert.equal(clampMysqlLimit(9999, 50, 200), 200);
  assert.equal(clampMysqlLimit(37.8, 50, 200), 37);

  // F-04 reconcileWithSqlite + F-05 all 6 LIMIT queries against mock pool capturing SQL
  const executedSqls: string[] = [];
  const mockPool = {
    ready: true,
    async query<T = Record<string, unknown>>(sql: string, _params?: MysqlParam[]): Promise<T[]> {
      executedSqls.push(sql);
      assert.ok(!/LIMIT\s+NaN/i.test(sql), `Detected invalid LIMIT NaN in SQL: ${sql}`);
      if (/SUM\(total_tokens\)/i.test(sql)) {
        return [{ total: 0 } as unknown as T];
      }
      if (/FROM `delegation_steps`/.test(sql)) {
        assert.match(sql, /^SELECT `step_id` AS pk_val FROM `delegation_steps`$/);
        return [];
      }
      if (/FROM `sso_consumed_tokens`/.test(sql)) {
        assert.match(sql, /^SELECT `replay_key` AS pk_val FROM `sso_consumed_tokens`$/);
        return [];
      }
      return [];
    },
    async execute(sql: string) {
      executedSqls.push(sql);
      return { affectedRows: 1, insertId: 0 };
    },
    async withTransaction<T>(fn: (conn: unknown) => Promise<T>): Promise<T> {
      const fakeConn = {
        async execute(sql: string, params?: unknown[]) {
          executedSqls.push(JSON.stringify({ sql, params }));
          return [[], undefined];
        }
      };
      return fn(fakeConn);
    }
  } as unknown as CampusMysqlPool;

  const repo = new CampusMysqlRepository(mockPool);
  const badLimit = Number('not-a-number');
  await repo.listTokenUsageLedger('tenant-default', { limit: badLimit });
  await repo.listAuditLogs('tenant-default', { limit: badLimit });
  await repo.listTasks('tenant-default', { limit: badLimit });
  await repo.getTaskLogs('ctask_1', badLimit);
  await repo.listChatSessions('tenant-default', 'usr_1', badLimit);
  await repo.listChatMessages('tenant-default', 'sess_1', badLimit);

  const { bundle, cleanup } = await startTestServer();
  try {
    const rec = await repo.reconcileWithSqlite(bundle.appDb.db, {
      tables: ['delegation_steps', 'sso_consumed_tokens']
    });
    assert.equal(rec.inSync, true);
    assert.equal(rec.tables.length, 2);
  } finally {
    await cleanup();
  }
});

// ============================================================================
// F-07: VARCHAR length guards (100-char displayName, 240-char KB/project/resource names, 300-char task title)
//       + 2 missing MySQL mirrors (DELETE /project-groups/:id & DELETE /projects/:id across users)
// ============================================================================

test('R4-F07: truncates VARCHAR columns safely for STRICT_TRANS_TABLES and mirrors project-group & cross-user project deletion updates', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const spy = createMirrorSpy();
    bundle.appDb.mysqlPool = spy.pool;

    const adminCookie = await loginCookie(baseUrl, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const longDisplayName = '张'.repeat(100);
    bundle.appDb.db.prepare("UPDATE users SET display_name = ? WHERE username = 'admin'").run(longDisplayName);

    // 1. Quota policy & resource grant with 100-char actor displayName and 240-char resourceName
    const quotaRes = await fetch(`${baseUrl}/api/admin/campus/quotas`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopeType: 'campus', scopeId: 'all', period: 'monthly', tokenLimit: 500000 })
    });
    assert.equal(quotaRes.status, 200);
    const quotaMirror = spy.upserts.find((u) => u.table === 'token_quota_policies');
    assert.ok(quotaMirror);
    assert.equal(String(quotaMirror.row.updated_by || '').length, 64, 'updated_by must be truncated to 64 chars');

    const longResourceName = '产教融合本体知识图谱连接器'.repeat(25);
    const grantRes = await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'skill',
        resourceId: 'campus-bk-research',
        resourceName: longResourceName,
        scopeType: 'campus',
        scopeId: 'all'
      })
    });
    assert.equal(grantRes.status, 201);
    const grantMirror = spy.upserts.find((u) => u.table === 'campus_resource_grants');
    assert.ok(grantMirror);
    assert.equal(String(grantMirror.row.updated_by || '').length, 64);
    assert.equal(String(grantMirror.row.resource_name || '').length, 191);

    // Also verify CampusMysqlRepository direct truncation (updated_by 64, resource_name 191, task title 255)
    const capturedExecParams: Array<{ sql: string; params: unknown[] }> = [];
    const repoPool = {
      ready: true,
      pool: {
        async execute() {
          return [[{ used: 0 }], undefined];
        }
      },
      async query(sql: string) {
        if (/FROM campus_tasks WHERE id = \?/i.test(sql)) {
          return [
            {
              id: 'ctask_trunc',
              tenant_id: 'tenant-default',
              user_id: 'usr_1',
              dept_id: null,
              major_id: null,
              project_id: null,
              bot_slug: 'telo-bot',
              skill_slug: '',
              title: 'x'.repeat(255),
              prompt: 'p',
              input_context_json: '{}',
              model_tier: 'default',
              model_used: '',
              status: 'queued',
              current_phase: '排队',
              step_count: 0,
              elapsed_ms: 0,
              prompt_tokens: 0,
              completion_tokens: 0,
              artifacts_json: '[]',
              pending_clarification_json: null,
              pending_approval_json: null,
              result_summary: '',
              result_content: '',
              error_message: '',
              callback_url: '',
              session_id: 'csess_1',
              run_id: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              finished_at: null
            }
          ];
        }
        return [{ total: 0 }];
      },
      async execute(sql: string, params: unknown[] = []) {
        capturedExecParams.push({ sql, params });
        return { affectedRows: 1, insertId: 0 };
      },
      async withTransaction<T>(fn: (conn: unknown) => Promise<T>): Promise<T> {
        return fn({
          async execute(sql: string, params: unknown[] = []) {
            capturedExecParams.push({ sql, params });
            return [[], undefined];
          }
        });
      }
    } as unknown as CampusMysqlPool;
    const mysqlRepo = new CampusMysqlRepository(repoPool);
    const repoQuota = await mysqlRepo.upsertQuotaPolicy('tenant-default', longDisplayName, {
      scopeType: 'campus',
      scopeId: 'all',
      period: 'daily',
      tokenLimit: 1000
    });
    assert.equal(repoQuota.updatedBy.length, 64);
    const repoGrant = await mysqlRepo.upsertResourceGrant('tenant-default', longDisplayName, {
      resourceType: 'skill',
      resourceId: 'sk1',
      resourceName: longResourceName,
      scopeType: 'campus',
      scopeId: 'all'
    });
    assert.equal(repoGrant.updatedBy.length, 64);
    assert.equal(repoGrant.resourceName.length, 191);
    await mysqlRepo.createTask({
      id: 'ctask_trunc',
      tenantId: 'tenant-default',
      userId: 'usr_1',
      title: '题'.repeat(300),
      prompt: 'hello'
    });
    const taskInsert = capturedExecParams.find((c) => /INSERT INTO campus_tasks/i.test(c.sql));
    assert.ok(taskInsert);
    assert.equal(String(taskInsert.params[8] || '').length, 255, 'campus_tasks.title must be truncated to 255 chars');

    // 2. KB & Project name truncation (191 chars)
    const longName = '专业人培核心空间'.repeat(35);
    const kbRes = await fetch(`${baseUrl}/api/knowledge-bases`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: longName, description: 'test', scope: 'personal' })
    });
    assert.equal(kbRes.status, 201);
    const createdKb = ((await kbRes.json()) as { knowledgeBase: { id: string; name: string } }).knowledgeBase;
    assert.equal(createdKb.name.length, 191);

    const groupRes = await fetch(`${baseUrl}/api/project-groups`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试分组' })
    });
    assert.equal(groupRes.status, 201);
    const group = ((await groupRes.json()) as { group: { id: string } }).group;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: longName, groupId: group.id, visibility: 'campus_shared' })
    });
    assert.equal(projRes.status, 201);
    const proj = ((await projRes.json()) as { project: { id: string; name: string } }).project;
    assert.equal(proj.name.length, 191);

    // 3. DELETE /project-groups/:id mirrors updated projects row with group_id = null
    spy.upserts.length = 0;
    const delGrpRes = await fetch(`${baseUrl}/api/project-groups/${group.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(delGrpRes.status, 200);
    const projUnlinkedMirror = spy.upserts.find((u) => u.table === 'projects' && u.row.id === proj.id);
    assert.ok(projUnlinkedMirror, 'DELETE /project-groups/:id must mirror affected projects row');
    assert.equal(projUnlinkedMirror.row.group_id, null);

    // 4. DELETE /projects/:id clears ALL users' chat_sessions.project_id in tenant AND mirrors them
    await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r4_f07_teacher', password: 'password123', displayName: '王老师', role: 'teacher' })
    });
    const teacherCookie = await loginCookie(baseUrl, 'r4_f07_teacher', 'password123');
    const teacherProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Cookie: teacherCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '王老师教研项目', visibility: 'private' })
    });
    assert.equal(teacherProjRes.status, 201);
    const teacherProj = ((await teacherProjRes.json()) as { project: { id: string } }).project;

    const teacherSessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Cookie: teacherCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '教师会话', projectId: teacherProj.id })
    });
    assert.equal(teacherSessRes.status, 201);
    const teacherSess = ((await teacherSessRes.json()) as { session: { id: string } }).session;

    const adminSessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '管理员会话', projectId: proj.id })
    });
    assert.equal(adminSessRes.status, 201);
    const adminSess = ((await adminSessRes.json()) as { session: { id: string } }).session;

    // Admin deletes BOTH own project (proj) and teacher's project (teacherProj)
    spy.upserts.length = 0;
    spy.deletes.length = 0;
    const delProjRes = await fetch(`${baseUrl}/api/projects/${proj.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(delProjRes.status, 200);
    const delTeacherProjRes = await fetch(`${baseUrl}/api/projects/${teacherProj.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(delTeacherProjRes.status, 200);

    const adminSessRow = bundle.appDb.db
      .prepare('SELECT project_id FROM chat_sessions WHERE id = ?')
      .get(adminSess.id) as { project_id: string | null };
    const teacherSessRow = bundle.appDb.db
      .prepare('SELECT project_id FROM chat_sessions WHERE id = ?')
      .get(teacherSess.id) as { project_id: string | null };
    assert.equal(adminSessRow.project_id, null);
    assert.equal(teacherSessRow.project_id, null, 'Admin deleting teacher project must also unlink teacher session');

    assert.ok(
      spy.upserts.some((u) => u.table === 'chat_sessions' && u.row.id === adminSess.id && u.row.project_id === null),
      'DELETE /projects/:id must mirror admin unlinked chat_session'
    );
    assert.ok(
      spy.upserts.some((u) => u.table === 'chat_sessions' && u.row.id === teacherSess.id && u.row.project_id === null),
      'DELETE /projects/:id must mirror teacher unlinked chat_session'
    );
  } finally {
    await cleanup();
  }
});

// ============================================================================
// F-08: MCP connector execute() callback enforces campus_resource_grants revocation in real time
// ============================================================================

test('R4-F08: MCP connector tool execute() blocks immediately when campus_resource_grants is revoked mid-session', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginCookie(baseUrl, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const deptA = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'R4F08-A', name: '计算机学院' })
    })).json()) as { department: { id: string } }).department;
    const deptB = ((await (await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'R4F08-B', name: '人文学院' })
    })).json()) as { department: { id: string } }).department;

    await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r4_f08_ta', password: 'password123', displayName: '赵老师', role: 'teacher' })
    });
    const tA = loadUserDto(bundle, 'r4_f08_ta');
    await fetch(`${baseUrl}/api/admin/campus/org/members`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: tA.id, deptId: deptA.id, orgRole: 'teacher' })
    });

    const now = new Date().toISOString();
    const connId = 'mcp_r4_f08_live';
    bundle.appDb.db
      .prepare(
        `INSERT INTO mcp_connectors (
          id, tenant_id, user_id, preset_id, name, description, category, transport,
          endpoint_url, auth_type, auth_header_name, secret_enc, custom_headers_enc,
          visibility, dept_id, major_id, enabled, status, tools_json, last_error, created_at, updated_at
        ) VALUES (?, 'tenant-default', 'admin', 'campus-ontology-graph', '产教本体图谱', '测试', '图谱', 'http',
          'http://127.0.0.1:1/never-called', 'none', 'Authorization', '', '',
          'campus_shared', NULL, NULL, 1, 'connected', ?, '', ?, ?)`
      )
      .run(connId, JSON.stringify([{ name: 'query_graph', description: '查询图谱' }]), now, now);

    // Initially granted to Dept A -> build tool instance
    const grantResA = await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'connector',
        resourceId: connId,
        resourceName: '产教本体图谱',
        scopeType: 'dept',
        scopeId: deptA.id
      })
    });
    const grantAId = ((await grantResA.json()) as { grant: { id: string } }).grant.id;

    const tools = buildConnectorToolsForUser(bundle.appDb, 'tenant-default', tA.id);
    assert.equal(tools.length, 1);
    const graphTool = tools[0]!;

    // Mid-session: admin revokes Dept A grant and restricts connector to Dept B
    await fetch(`${baseUrl}/api/admin/campus/resources/distribute/${grantAId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    await fetch(`${baseUrl}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'connector',
        resourceId: connId,
        resourceName: '产教本体图谱',
        scopeType: 'dept',
        scopeId: deptB.id
      })
    });

    // Existing tool instance MUST reject execution immediately with isError: true
    const execResult = (await graphTool.execute('call-revoked', {}, undefined, undefined)) as {
      isError?: boolean;
      content?: Array<{ text?: string }>;
    };
    assert.equal(execResult.isError, true, 'Revoked connector must fail immediately inside execute()');
    assert.match(execResult.content?.[0]?.text || '', /已停用或已移除/);
  } finally {
    await cleanup();
  }
});

// ============================================================================
// F-09: cancelTask redacts callback_failed internal URL & network error for non-admin teachers
// ============================================================================

test('R4-F09: cancelTask redacts callback_failed internal URL for teachers while keeping detail for admins', async () => {
  const { bundle, baseUrl, cleanup } = await startTestServer();
  try {
    const adminCookie = await loginCookie(baseUrl, 'admin', process.env.TELO_INITIAL_ADMIN_PASSWORD || 'admin123');
    const adminDto = loadUserDto(bundle, 'admin');

    await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'r4_f09_teacher', password: 'password123', displayName: '孙老师', role: 'teacher' })
    });
    const teacherDto = loadUserDto(bundle, 'r4_f09_teacher');
    const teacherCookie = await loginCookie(baseUrl, 'r4_f09_teacher', 'password123');

    const seedTaskWithCallbackFailure = (taskId: string, ownerId: string) => {
      const now = new Date().toISOString();
      bundle.appDb.db
        .prepare(
          `INSERT INTO campus_tasks (
            id, tenant_id, user_id, dept_id, major_id, project_id, bot_slug, skill_slug,
            title, prompt, input_context_json, model_tier, model_used, status, current_phase,
            step_count, elapsed_ms, prompt_tokens, completion_tokens, artifacts_json,
            result_summary, result_content, error_message, callback_url, session_id, run_id,
            created_at, updated_at, finished_at
          ) VALUES (?, 'tenant-default', ?, NULL, NULL, NULL, 'telo-bot', '', '回调脱敏测试', 'hello', '{}',
            'default', '', 'waiting_clarification', '等待澄清', 1, 100, 0, 0, '[]', '', '', '',
            'http://10.88.77.66:9090/internal/ruoyi-hook', 'csess_f09', NULL, ?, ?, NULL)`
        )
        .run(taskId, ownerId, now, now);
      bundle.appDb.db
        .prepare(
          `INSERT INTO campus_task_logs (id, task_id, seq, event_type, message, payload_json, created_at)
           VALUES (?, ?, 1, 'callback_failed', ?, ?, ?)`
        )
        .run(
          `tlog_${taskId}`,
          taskId,
          '回调推送失败（http://10.88.77.66:9090/internal/ruoyi-hook）：connect ECONNREFUSED 10.88.77.66:9090',
          JSON.stringify({ url: 'http://10.88.77.66:9090/internal/ruoyi-hook', attempts: 2 }),
          now
        );
    };

    seedTaskWithCallbackFailure('ctask_r4_f09_teacher', teacherDto.id);
    seedTaskWithCallbackFailure('ctask_r4_f09_admin', adminDto.id);

    const teacherCancelRes = await fetch(`${baseUrl}/api/v1/tasks/ctask_r4_f09_teacher/cancel`, {
      method: 'POST',
      headers: { Cookie: teacherCookie, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(teacherCancelRes.status, 200);
    const teacherBody = (await teacherCancelRes.json()) as {
      task: { status: string; logs?: Array<{ eventType: string; message: string }> };
    };
    assert.equal(teacherBody.task.status, 'cancelled');
    const teacherCbLog = teacherBody.task.logs?.find((l) => l.eventType === 'callback_failed');
    assert.ok(teacherCbLog, 'Expected callback_failed log in response');
    assert.ok(!teacherCbLog.message.includes('10.88.77.66'), 'Teacher cancelTask must redact internal IP');
    assert.ok(!teacherCbLog.message.includes('9090'), 'Teacher cancelTask must redact internal port');
    assert.ok(!teacherCbLog.message.includes('ECONNREFUSED'), 'Teacher cancelTask must redact raw network error');

    const adminCancelRes = await fetch(`${baseUrl}/api/v1/tasks/ctask_r4_f09_admin/cancel`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(adminCancelRes.status, 200);
    const adminBody = (await adminCancelRes.json()) as {
      task: { logs?: Array<{ eventType: string; message: string }> };
    };
    const adminCbLog = adminBody.task.logs?.find((l) => l.eventType === 'callback_failed');
    assert.ok(adminCbLog);
    assert.ok(adminCbLog.message.includes('10.88.77.66:9090'), 'Admin cancelTask should preserve diagnostic URL detail');
  } finally {
    await cleanup();
  }
});

// ============================================================================
// F-10 / F-11 / F-12 / 39-table parity contract checks
// ============================================================================

test('R4-F10/F11/F12: schema.mysql.sql has 46 tables and scripts + JDK 11 Java examples satisfy hardening contracts', () => {
  const schemaPath = resolveMysqlSchemaPath(REPO_ROOT);
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  const tables = parseMysqlSchemaTableNames(schemaSql);
  assert.equal(tables.length, 46, `Expected exactly 46 tables in schema.mysql.sql, got ${tables.length}`);
  assert.ok(tables.includes('sso_consumed_tokens'));
  assert.ok(tables.includes('delegation_steps'));
  assert.ok(tables.includes('ontology_entities'));
  assert.ok(tables.includes('ontology_proposals'));
  assert.ok(tables.includes('campus_feedback'));

  const initScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'init-mysql.mjs'), 'utf8');
  assert.match(initScript, /MIN_EXPECTED_TABLES\s*=\s*46/);
  assert.match(initScript, /startsWith\('export '\)/);
  assert.match(initScript, /search\(\/\\s\+#\/\)/);

  const smokeScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'smoke-campus-api.mjs'), 'utf8');
  assert.ok(!smokeScript.includes('demo-key'), 'smoke script comment must not use weak demo-key');
  assert.match(smokeScript, /\/cancel/);
  assert.match(smokeScript, /dbHealthReconcile\.reconciliation\.inSync,\s*true/);
  assert.match(smokeScript, /Authorization:\s*`Bearer \$\{adminToken\}`/);

  const javaDir = path.join(REPO_ROOT, 'docs', 'ruoyi-integration-examples');
  const taskClientJava = fs.readFileSync(path.join(javaDir, 'TeloCampusTaskClient.java'), 'utf8');
  assert.match(taskClientJava, /requireAsciiHeaderValue\("X-Campus-Role"/);
  assert.match(taskClientJava, /appendQuery\(qs,\s*"majorId",\s*majorId\)/);
  assert.match(taskClientJava, /Objects\.requireNonNull\(pollInterval/);
  assert.match(taskClientJava, /Objects\.requireNonNull\(maxWait/);

  const webhookJava = fs.readFileSync(path.join(javaDir, 'TeloWebhookVerifier.java'), 'utf8');
  const lowerIdx = webhookJava.indexOf('signatureHeader.trim().toLowerCase(Locale.ROOT)');
  const startsIdx = webhookJava.indexOf('provided.startsWith(SIG_PREFIX)');
  assert.ok(lowerIdx > 0 && startsIdx > lowerIdx, 'TeloWebhookVerifier must normalize lowercase before startsWith');

  const ssoSignerJava = fs.readFileSync(path.join(javaDir, 'TeloCampusSsoSigner.java'), 'utf8');
  assert.match(ssoSignerJava, /replace_with_/);
  assert.match(ssoSignerJava, /change_me/);
  assert.match(ssoSignerJava, /ttlSeconds <= 300/);
  assert.match(ssoSignerJava, /deptCode/);

  // Ensure zero Java 16+ APIs in all 3 Java files
  for (const fname of ['TeloCampusTaskClient.java', 'TeloWebhookVerifier.java', 'TeloCampusSsoSigner.java']) {
    const src = fs.readFileSync(path.join(javaDir, fname), 'utf8');
    assert.ok(!/\.toList\(\)/.test(src), `${fname} must remain JDK 11 compatible (no Stream.toList())`);
    assert.ok(!/\bpublic\s+record\s+/.test(src), `${fname} must remain JDK 11 compatible (no record)`);
    assert.ok(!/"""/.test(src), `${fname} must remain JDK 11 compatible (no text blocks)`);
  }
});
