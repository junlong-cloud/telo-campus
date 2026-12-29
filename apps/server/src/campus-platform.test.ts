import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer } from './app.js';
import {
  parseMysqlSchemaTableNames,
  resolveMysqlSchemaPath,
  splitMysqlStatements
} from './db/mysql-adapter.js';
import { signCampusSsoToken } from './campus-sso.js';

function startMockLlmServer(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += String(c);
      });
      req.on('end', () => {
        if (req.url?.includes('/chat/completions')) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache'
          });
          const chunk1 = {
            id: 'chatcmpl-campus-test',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'campus-mock-fast',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  content: '已完成职业本科服装工程技术第 1 批政策与国标底稿整理，核心指标均已核对来源。'
                },
                finish_reason: null
              }
            ]
          };
          const chunk2 = {
            id: 'chatcmpl-campus-test',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'campus-mock-fast',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 }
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
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

test('MySQL production DDL covers all campus governance tables and is MySQL-clean', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const schemaPath = resolveMysqlSchemaPath(repoRoot);
  assert.ok(fs.existsSync(schemaPath), `Expected schema.mysql.sql at ${schemaPath}`);
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const tables = parseMysqlSchemaTableNames(sql);

  const requiredTables = [
    'users',
    'projects',
    'project_files',
    'project_handoffs',
    'mcp_connectors',
    'user_memories',
    'org_departments',
    'org_majors',
    'org_group_members',
    'campus_tasks',
    'campus_task_logs',
    'token_quota_policies',
    'token_usage_ledger',
    'campus_resource_grants',
    'ai_audit_logs'
  ];
  for (const t of requiredTables) {
    assert.ok(tables.includes(t), `Missing required table in schema.mysql.sql: ${t}`);
  }
  assert.ok(!/\bAUTOINCREMENT\b|USING\s+fts5|\bPRAGMA\b/i.test(sql), 'MySQL DDL must not contain SQLite-only syntax');
  const statements = splitMysqlStatements(sql);
  assert.ok(statements.length >= requiredTables.length, 'Expected one valid CREATE statement per table');
});

test('Campus SSO bridge, 3-tier shared spaces, personal memory privacy, open task API, and quota enforcement', async () => {
  const prevServiceKey = process.env.TELO_CAMPUS_SERVICE_KEY;
  const prevSsoSecret = process.env.TELO_CAMPUS_SSO_SECRET;
  process.env.TELO_CAMPUS_SERVICE_KEY = 'test-campus-service-key-2026';
  process.env.TELO_CAMPUS_SSO_SECRET = 'test-campus-sso-secret-2026';

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-campus-e2e-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const bundle = createServer({ dataDir, repoRoot });
  const mockLlm = await startMockLlmServer();

  const server = http.createServer(bundle.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health reports campus edition & dbDriver
    const health = (await (await fetch(`${base}/api/health`)).json()) as {
      edition: string;
      dbDriver: string;
      version: string;
    };
    assert.equal(health.edition, 'campus');
    assert.equal(health.dbDriver, 'sqlite');
    assert.equal(health.version, '0.19.0');

    // 2. RuoYi Service-Key Header auto-provisions Teacher A (Dept D01, Major 280402)
    const teacherAHeaders = {
      'X-Campus-Service-Key': 'test-campus-service-key-2026',
      'X-Campus-User-Id': 'ry-1001',
      'X-Campus-Username': 'demo_teacher_a',
      'X-Campus-Display-Name': encodeURIComponent('张老师'),
      'X-Campus-Role': 'teacher',
      'X-Campus-Dept-Code': 'D01',
      'X-Campus-Dept-Name': encodeURIComponent('服装与纺织学院'),
      'X-Campus-Major-Code': '280402',
      'X-Campus-Major-Name': encodeURIComponent('服装工程技术')
    };
    const meARes = await fetch(`${base}/api/auth/me`, { headers: teacherAHeaders });
    assert.equal(meARes.status, 200);
    const meA = (await meARes.json()) as { user: { id: string; deptId: string; majorId: string; authSource: string } };
    assert.ok(meA.user?.id);
    assert.equal(meA.user.authSource, 'sso');
    assert.ok(meA.user.deptId, 'deptId should be auto-provisioned');
    assert.ok(meA.user.majorId, 'majorId should be auto-provisioned');

    // 3. Signed Campus SSO token provisions Teacher B (same major 280402) and Teacher C (other dept D02)
    const tokenB = signCampusSsoToken(
      {
        sub: 'ry-1002',
        username: 'wang_teacher',
        displayName: '王老师',
        role: 'teacher',
        deptCode: 'D01',
        deptName: '服装与纺织学院',
        majorCode: '280402',
        majorName: '服装工程技术'
      },
      'test-campus-sso-secret-2026'
    );
    const exB = await fetch(`${base}/api/auth/campus-sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tokenB })
    });
    assert.equal(exB.status, 200);
    const bodyB = (await exB.json()) as { token: string; user: { id: string; majorId: string } };
    assert.equal(bodyB.user.majorId, meA.user.majorId);
    const teacherBHeaders = { Authorization: `Bearer ${bodyB.token}` };

    const tokenC = signCampusSsoToken(
      {
        sub: 'ry-2001',
        username: 'li_mech',
        displayName: '李老师',
        role: 'teacher',
        deptCode: 'D02',
        deptName: '机械工程学院',
        majorCode: '250101',
        majorName: '机械设计制造及自动化'
      },
      'test-campus-sso-secret-2026'
    );
    const teacherCHeaders = { Authorization: `Bearer ${tokenC}` };

    // 4. Teacher A creates a major_shared project, uploads file, updates handoff, and saves personal memory
    const createProjRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { ...teacherAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '2026服装工程技术人培调研空间',
        description: '服装工程技术教研室共享空间',
        visibility: 'major_shared'
      })
    });
    assert.equal(createProjRes.status, 201);
    const { project: sharedProj } = (await createProjRes.json()) as {
      project: { id: string; visibility: string; majorId: string };
    };
    assert.equal(sharedProj.visibility, 'major_shared');

    const form = new FormData();
    form.append('file', new Blob(['# 国标条款核对\n学制4年，总学分160。'], { type: 'text/markdown' }), 'A1-国标对照.md');
    const upRes = await fetch(`${base}/api/projects/${sharedProj.id}/files`, {
      method: 'POST',
      headers: teacherAHeaders,
      body: form
    });
    assert.equal(upRes.status, 201);
    const { file: uploadedFile } = (await upRes.json()) as { file: { id: string } };

    const putHandoffRes = await fetch(`${base}/api/projects/${sharedProj.id}/handoff`, {
      method: 'PUT',
      headers: { ...teacherAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# 教研室阶段交接\n第1批国标底稿已完成。' })
    });
    assert.equal(putHandoffRes.status, 200);

    const addMemRes = await fetch(`${base}/api/memories`, {
      method: 'POST',
      headers: { ...teacherAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '张老师个人隐私偏好：汇报喜欢分点短段落' })
    });
    assert.equal(addMemRes.status, 201);

    // Same-major Teacher B CAN see project, read file, read handoff, CANNOT delete project, CANNOT see Teacher A's memories
    const projsB = (await (await fetch(`${base}/api/projects`, { headers: teacherBHeaders })).json()) as {
      projects: Array<{ id: string; isShared?: boolean }>;
    };
    assert.ok(projsB.projects.some((p) => p.id === sharedProj.id && p.isShared), 'Same-major teacher must see shared project');

    const fileContentB = (await (
      await fetch(`${base}/api/projects/${sharedProj.id}/files/${uploadedFile.id}/content`, { headers: teacherBHeaders })
    ).json()) as { content: string };
    assert.ok(fileContentB.content.includes('总学分160'), 'Same-major teacher must read shared project files');

    const handoffB = (await (
      await fetch(`${base}/api/projects/${sharedProj.id}/handoff`, { headers: teacherBHeaders })
    ).json()) as { handoff: { content: string } };
    assert.ok(handoffB.handoff.content.includes('第1批国标底稿已完成'), 'Same-major teacher must read shared handoff');

    const delByB = await fetch(`${base}/api/projects/${sharedProj.id}`, {
      method: 'DELETE',
      headers: teacherBHeaders
    });
    assert.equal(delByB.status, 403, 'Non-owner same-major teacher must NOT delete shared project');

    const memsB = (await (await fetch(`${base}/api/memories`, { headers: teacherBHeaders })).json()) as {
      explicitMemories: Array<{ content: string }>;
    };
    assert.ok(
      !memsB.explicitMemories.some((m) => m.content.includes('张老师个人隐私偏好')),
      'Personal user_memories must remain strictly isolated per user'
    );

    // Other-dept Teacher C CANNOT see major_shared project or files
    const projsC = (await (await fetch(`${base}/api/projects`, { headers: teacherCHeaders })).json()) as {
      projects: Array<{ id: string }>;
    };
    assert.ok(!projsC.projects.some((p) => p.id === sharedProj.id), 'Other-dept teacher must NOT see major_shared project');
    const filesC = await fetch(`${base}/api/projects/${sharedProj.id}/files`, { headers: teacherCHeaders });
    assert.equal(filesC.status, 404);

    // 5. Admin logs in, publishes campus_shared ontology connector, Teacher B sees it
    const adminLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' })
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = (adminLogin.headers.get('set-cookie') || '').split(';')[0] || '';
    assert.ok(adminCookie.includes('teachcub_session='), 'Admin login should set session cookie');
    const adminHeaders = { Cookie: adminCookie };

    const connRes = await fetch(`${base}/api/connectors`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        presetId: 'campus-ontology-graph',
        name: '山科产教融合本体库',
        endpointUrl: 'https://ontology.campus.edu.cn/mcp',
        visibility: 'campus_shared',
        autoTest: false
      })
    });
    assert.equal(connRes.status, 201);
    const { connector: sharedConn } = (await connRes.json()) as { connector: { id: string; visibility: string } };
    assert.equal(sharedConn.visibility, 'campus_shared');

    const connsB = (await (await fetch(`${base}/api/connectors`, { headers: teacherBHeaders })).json()) as {
      connectors: Array<{ id: string; isShared?: boolean }>;
      presets: Array<{ presetId: string }>;
    };
    assert.ok(connsB.presets.some((p) => p.presetId === 'campus-ontology-graph'));
    assert.ok(connsB.connectors.some((c) => c.id === sharedConn.id && c.isShared));

    // 6. Configure mock LLM provider for Teacher A and submit Open Task via POST /api/v1/tasks
    const now = new Date().toISOString();
    bundle.appDb.db
      .prepare(
        `INSERT INTO model_providers (id, tenant_id, user_id, name, base_url, api_key_enc, models_json, is_default, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?)`
      )
      .run(
        'prov-campus-mock',
        'tenant-default',
        meA.user.id,
        'CampusMockLLM',
        mockLlm.url,
        bundle.appDb.secretBox.encrypt('sk-mock-key'),
        JSON.stringify(['campus-mock-fast']),
        now
      );

    const submitRes = await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...teacherAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '服装工程技术第1批调研附件',
        prompt: '请梳理280402服装工程技术专业第1批国标与政策底稿要点',
        projectId: sharedProj.id,
        skillSlug: 'campus-bk-research',
        model: 'campus-mock-fast',
        modelTier: 'fast',
        inputContext: { majorCode: '280402', degreeLevel: '职业本科' }
      })
    });
    assert.equal(submitRes.status, 202);
    const { task: queuedTask } = (await submitRes.json()) as { task: { taskId: string } };

    // Poll until terminal state
    interface PolledTask {
      taskId: string;
      status: string;
      resultContent: string;
      tokenStats: { totalTokens: number };
      logs: Array<{ eventType: string }>;
    }
    let finalTask: PolledTask | null = null;
    for (let i = 0; i < 40; i += 1) {
      const r = (await (
        await fetch(`${base}/api/v1/tasks/${queuedTask.taskId}`, { headers: teacherAHeaders })
      ).json()) as { task?: PolledTask };
      if (r.task && ['completed', 'failed', 'timed_out', 'cancelled'].includes(r.task.status)) {
        finalTask = r.task;
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(finalTask, 'Task should complete within polling window');
    const resolvedTask: PolledTask = finalTask;
    assert.equal(resolvedTask.status, 'completed');
    assert.ok(resolvedTask.resultContent.includes('服装工程技术'));
    assert.ok(
      resolvedTask.tokenStats.totalTokens >= 100,
      `Expected token ledger > 0, got ${resolvedTask.tokenStats.totalTokens}`
    );
    assert.ok(resolvedTask.logs.length >= 2);

    // 7. Token Quota Policy Enforcement (limit = 10 tokens -> next task returns 429)
    const quotaRes = await fetch(`${base}/api/admin/campus/quotas`, {
      method: 'PUT',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeType: 'user',
        scopeId: meA.user.id,
        period: 'daily',
        tokenLimit: 10,
        warnRatio: 0.8,
        enabled: true
      })
    });
    assert.equal(quotaRes.status, 200);

    const blockedRes = await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: { ...teacherAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '再跑一次任务应被配额拦截' })
    });
    assert.equal(blockedRes.status, 429, 'Exceeded token quota must return HTTP 429');

    // 7b. Web channel chat also enforces the same shared Token quota pool (HTTP 429)
    const chListA = (await (await fetch(`${base}/api/channels`, { headers: teacherAHeaders })).json()) as {
      channels: Array<{ id: string }>;
    };
    assert.ok(chListA.channels.length > 0, 'Teacher A should have default Telo Bot channel');
    const blockedChanRes = await fetch(`${base}/api/channels/${chListA.channels[0]!.id}/messages`, {
      method: 'POST',
      headers: { ...teacherAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '网页端对话同样应受共享 Token 额度池拦截' })
    });
    assert.equal(blockedChanRes.status, 429, 'Web channel chat must also enforce Campus Token quota pool');

    // 7c. Higher-Ed Bot framework & runtime asset distribution enforcement
    const botsPayload = (await (await fetch(`${base}/api/bots`, { headers: teacherAHeaders })).json()) as {
      bots: Array<{ slug: string; maxTurns: number; skillIds: string[]; installed: boolean }>;
      teams: Array<{ slug: string; name: string }>;
    };
    const chief = botsPayload.bots.find((b) => b.slug === 'telo-bot');
    const teachingBot = botsPayload.bots.find((b) => b.slug === 'teaching-expert');
    assert.ok(chief && chief.maxTurns === 36, 'telo-bot maxTurns should be 36');
    assert.ok(teachingBot && teachingBot.skillIds.includes('campus-bk-research'));
    assert.equal(botsPayload.teams[0]?.slug, 'renpei-research-team', 'renpei-research-team should lead built-in teams');

    // Restrict campus-bk-research skill ONLY to Dept D01 -> Teacher A sees it, Teacher C (D02) does NOT
    const restrictRes = await fetch(`${base}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'skill',
        resourceId: 'campus-bk-research',
        resourceName: '职业本科分步调研与附件生成',
        scopeType: 'dept',
        scopeId: meA.user.deptId
      })
    });
    assert.equal(restrictRes.status, 201);
    const skillsA = (await (await fetch(`${base}/api/skills`, { headers: teacherAHeaders })).json()) as {
      skills: Array<{ slug: string }>;
    };
    const skillsC = (await (await fetch(`${base}/api/skills`, { headers: teacherCHeaders })).json()) as {
      skills: Array<{ slug: string }>;
    };
    assert.ok(skillsA.skills.some((s) => s.slug === 'campus-bk-research'), 'Authorized dept teacher must see distributed skill');
    assert.ok(!skillsC.skills.some((s) => s.slug === 'campus-bk-research'), 'Unauthorized dept teacher must NOT see dept-restricted skill');

    // 8. Admin Campus Overview, Resource Distribution, Ledger & Audit accuracy
    const distRes = await fetch(`${base}/api/admin/campus/resources/distribute`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceType: 'bot',
        resourceId: 'teaching-expert',
        resourceName: '教研专家',
        scopeType: 'campus',
        scopeId: 'all'
      })
    });
    assert.equal(distRes.status, 201);

    const overview = (await (
      await fetch(`${base}/api/admin/campus/overview`, { headers: adminHeaders })
    ).json()) as {
      kpis: { totalDepartments: number; totalMajors: number; totalTasks: number; totalTokens30d: number };
      recentAudits: Array<{ action: string }>;
    };
    assert.ok(overview.kpis.totalDepartments >= 2);
    assert.ok(overview.kpis.totalMajors >= 2);
    assert.ok(overview.kpis.totalTasks >= 1);
    assert.ok(overview.kpis.totalTokens30d >= 100);
    assert.ok(overview.recentAudits.some((a) => a.action === 'quota_blocked'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await mockLlm.close();
    bundle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prevServiceKey === undefined) delete process.env.TELO_CAMPUS_SERVICE_KEY;
    else process.env.TELO_CAMPUS_SERVICE_KEY = prevServiceKey;
    if (prevSsoSecret === undefined) delete process.env.TELO_CAMPUS_SSO_SECRET;
    else process.env.TELO_CAMPUS_SSO_SECRET = prevSsoSecret;
  }
});
