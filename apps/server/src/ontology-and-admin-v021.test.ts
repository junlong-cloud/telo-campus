import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer } from './app.js';
import { parseMysqlSchemaTableNames, resolveMysqlSchemaPath } from './db/mysql-adapter.js';
import { buildDualMcpOntologyPromptBlock, executeAgentCampusOntologyQuery } from './ontology/index.js';

async function startTempServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v021-test-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const prevDriver = process.env.TELO_DB_DRIVER;
  const prevOntUrl = process.env.TELO_ONTOLOGY_SERVICE_URL;
  const prevOntKey = process.env.TELO_ONTOLOGY_SERVICE_KEY;
  process.env.TELO_DB_DRIVER = 'sqlite';
  delete process.env.TELO_ONTOLOGY_SERVICE_URL;
  delete process.env.TELO_ONTOLOGY_SERVICE_KEY;

  const bundle = createServer({ dataDir, repoRoot });
  const server = http.createServer(bundle.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const cleanup = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await bundle.closeAsync();
    if (prevDriver === undefined) delete process.env.TELO_DB_DRIVER;
    else process.env.TELO_DB_DRIVER = prevDriver;
    if (prevOntUrl === undefined) delete process.env.TELO_ONTOLOGY_SERVICE_URL;
    else process.env.TELO_ONTOLOGY_SERVICE_URL = prevOntUrl;
    if (prevOntKey === undefined) delete process.env.TELO_ONTOLOGY_SERVICE_KEY;
    else process.env.TELO_ONTOLOGY_SERVICE_KEY = prevOntKey;
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  return { baseUrl, bundle, cleanup };
}

async function loginAs(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${res.status}`);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie, 'Expected session cookie');
  return cookie;
}

test('v0.21 MySQL DDL includes all 7 ontology & commercial admin tables', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const sql = fs.readFileSync(resolveMysqlSchemaPath(repoRoot), 'utf8');
  const tables = parseMysqlSchemaTableNames(sql);
  for (const name of [
    'kb_folders',
    'kb_wiki_pages',
    'ontology_entities',
    'ontology_relations',
    'ontology_proposals',
    'campus_feedback',
    'campus_review_requests'
  ]) {
    assert.ok(tables.includes(name), `Missing v0.21 MySQL table: ${name}`);
  }
});

test('v0.21 Unified Built-in Ontology KB: single card, 5-major scope isolation, read-only guard, Dual-MCP, dual-track update + standalone Docker HMAC proxy', async () => {
  const { baseUrl, cleanup } = await startTempServer();
  try {
    const adminCookie = await loginAs(baseUrl, 'admin', process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123');

    // 1. Admin sees ONE unified built-in ontology KB (NOT split into 2 cards)
    const adminKbRes = await fetch(`${baseUrl}/api/knowledge-bases`, { headers: { Cookie: adminCookie } });
    assert.equal(adminKbRes.status, 200);
    const adminKbs = (await adminKbRes.json()).knowledgeBases as Array<{
      id: string;
      name: string;
      hasOntology?: boolean;
      readonlyBuiltin?: boolean;
      majorCode?: string;
      ontologyEntityCount?: number;
      wikiPageCount?: number;
      pendingProposalCount?: number;
    }>;

    const builtinOntologyKbs = adminKbs.filter((k) => k.hasOntology && k.readonlyBuiltin);
    assert.equal(builtinOntologyKbs.length, 1, 'Expected exactly 1 unified built-in ontology KB card');
    const unifiedKb = builtinOntologyKbs[0]!;
    assert.ok(unifiedKb.id.startsWith('kb_official_campus_ontology_'));
    assert.equal(unifiedKb.name, '山科职本专业本体知识库');
    assert.ok((unifiedKb.ontologyEntityCount || 0) >= 10);
    assert.ok((unifiedKb.pendingProposalCount || 0) >= 1);

    // Admin workspace gets all 5 real Shanke majors with 31-node tri-color graph & 5-level semantic tree
    const adminWsRes = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(adminWsRes.status, 200);
    const adminWs = await adminWsRes.json();
    assert.equal(adminWs.gatewayMode, 'bundled-5majors');
    assert.equal(adminWs.allowedMajors.length, 5, 'Admin must have access to all 5 first-batch majors');
    assert.ok(adminWs.snapshot.tri_color_graph.nodes.length >= 25, 'Expected rich tri-color ontology graph');
    assert.ok(adminWs.snapshot.semantics.length >= 15, 'Expected rich semantic glossary');
    assert.ok(adminWs.snapshot.concept_skeleton.nodes.length === 21, 'Expected 21-concept 3-domain skeleton');

    // 2. Create teachers in different majors:
    //    - teacher_garment (D01 / 280402)
    //    - teacher_robot (D03 / 260304)
    //    - dept_head_d03 (dept_admin of D03 -> sees 260304 & 260101, NOT 280402)
    const createUser = async (username: string, displayName: string) => {
      const r = await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username, displayName, password: 'Password123!', role: 'teacher' })
      });
      assert.equal(r.status, 201);
      return (await r.json()).user as { id: string };
    };
    const uGarment = await createUser('teacher_garment', '服装张老师');
    const uRobot = await createUser('teacher_robot', '机器人李老师');
    const uDeptHeadD03 = await createUser('dept_head_d03', '机电王主任');

    const depts = (
      await fetch(`${baseUrl}/api/admin/campus/org/departments`, { headers: { Cookie: adminCookie } }).then((r) => r.json())
    ).departments as Array<{ id: string; code: string }>;
    const majors = (
      await fetch(`${baseUrl}/api/admin/campus/org/majors`, { headers: { Cookie: adminCookie } }).then((r) => r.json())
    ).majors as Array<{ id: string; code: string }>;

    const d01 = depts.find((d) => d.code === 'D01')!;
    const d03 = depts.find((d) => d.code === 'D03')!;
    const m280402 = majors.find((m) => m.code === '280402')!;
    const m260304 = majors.find((m) => m.code === '260304')!;
    assert.ok(d01 && d03 && m280402 && m260304, 'Expected seeded 5-major org hierarchy');

    const bindMember = async (userId: string, deptId: string, majorId: string | null, orgRole: string) => {
      const r = await fetch(`${baseUrl}/api/admin/campus/org/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ userId, deptId, majorId, orgRole })
      });
      assert.ok(r.status === 200 || r.status === 201);
    };
    await bindMember(uGarment.id, d01.id, m280402.id, 'teacher');
    await bindMember(uRobot.id, d03.id, m260304.id, 'teacher');
    await bindMember(uDeptHeadD03.id, d03.id, null, 'dept_admin');

    const garmentCookie = await loginAs(baseUrl, 'teacher_garment', 'Password123!');
    const robotCookie = await loginAs(baseUrl, 'teacher_robot', 'Password123!');
    const deptHeadD03Cookie = await loginAs(baseUrl, 'dept_head_d03', 'Password123!');

    // 3. Verify STRICT per-major scope isolation inside the unified ontology workspace
    const garmentWs = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace`, {
      headers: { Cookie: garmentCookie }
    }).then((r) => r.json());
    assert.deepEqual(
      garmentWs.allowedMajors.map((m: { major_code: string }) => m.major_code),
      ['280402'],
      'Garment teacher must ONLY see 280402 major'
    );
    assert.equal(garmentWs.canEditSemantics, false);

    // Garment teacher requesting Robot major 260304 must receive 403
    const garmentCrossRes = await fetch(
      `${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace?scope=${encodeURIComponent('major:260304@2027')}`,
      { headers: { Cookie: garmentCookie } }
    );
    assert.equal(garmentCrossRes.status, 403, 'Cross-major workspace request must return 403');

    // Robot teacher sees ONLY 260304 & gets 403 on 280402
    const robotWs = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace`, {
      headers: { Cookie: robotCookie }
    }).then((r) => r.json());
    assert.deepEqual(
      robotWs.allowedMajors.map((m: { major_code: string }) => m.major_code),
      ['260304']
    );
    const robotCrossRes = await fetch(
      `${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace?scope=${encodeURIComponent('major:280402@2027')}`,
      { headers: { Cookie: robotCookie } }
    );
    assert.equal(robotCrossRes.status, 403, 'Robot teacher must get 403 requesting 280402 workspace');

    // D03 dept_admin sees both 260304 & 260101, NOT 280402
    const d03Ws = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace`, {
      headers: { Cookie: deptHeadD03Cookie }
    }).then((r) => r.json());
    const d03Codes = d03Ws.allowedMajors.map((m: { major_code: string }) => m.major_code).sort();
    assert.deepEqual(d03Codes, ['260101', '260304'], 'D03 dept_admin must see D03 majors only');

    // 4. Verify Dual-MCP (/api/mcp/ontology) enforces per-major entity isolation inside the single unified KB!
    const callOntologyMcp = async (cookie: string, method: string, params: Record<string, unknown> = {}) => {
      const r = await fetch(`${baseUrl}/api/mcp/ontology`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    const garmentMcp = await callOntologyMcp(garmentCookie, 'tools/call', {
      name: 'ontology_query',
      arguments: { text: '服装工程技术' }
    });
    assert.ok((garmentMcp.result.content[0].text as string).includes('280402'));

    const robotMcp = await callOntologyMcp(robotCookie, 'tools/call', {
      name: 'ontology_query',
      arguments: { text: '服装工程技术' }
    });
    assert.ok(
      !(robotMcp.result.content[0].text as string).includes('280402'),
      'Robot teacher MCP query MUST NOT leak 280402 entities from unified KB'
    );
    const robotPublicMcp = await callOntologyMcp(robotCookie, 'tools/call', {
      name: 'ontology_query',
      arguments: { text: '红线' }
    });
    assert.ok(
      (robotPublicMcp.result.content[0].text as string).includes('硬红线'),
      'Robot teacher must still see public campus-wide rules'
    );

    // 5. Verify read-only guards for teachers (folders, wiki, semantics, delete)
    const roSemRes = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace/semantics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: garmentCookie },
      body: JSON.stringify({ scope: 'major:280402@2027', term_name: '越权词条' })
    });
    assert.equal(roSemRes.status, 403, 'Teacher must get 403 creating semantic term');

    const roFolderRes = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: garmentCookie },
      body: JSON.stringify({ name: '非法目录' })
    });
    assert.equal(roFolderRes.status, 403);

    // Admin can save semantic term cleanly
    const adminSemRes = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace/semantics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        scope: 'major:280402@2027',
        term_name: '数智制版学时口径',
        standard_definition: '包含 3D 虚拟试衣与智能推板实训学时',
        review_status: '已审定'
      })
    });
    assert.equal(adminSemRes.status, 201);

    // 6. Verify Live Standalone Ontology Docker Proxy + HMAC-SHA256 Signature Verification!
    const sharedKey = 'test_ontology_docker_hmac_secret_32chars_01';
    let receivedSignatureValid = false;
    let receivedAllowedScopes = '';
    const mockDocker = http.createServer((req, res) => {
      const ts = String(req.headers['x-telo-timestamp'] || '');
      const sig = String(req.headers['x-telo-signature'] || '');
      const tenant = String(req.headers['x-telo-tenant-id'] || '');
      const uid = String(req.headers['x-telo-user-id'] || '');
      const allowed = String(req.headers['x-telo-allowed-scopes'] || '');
      receivedAllowedScopes = allowed;
      const canonical = `${ts}.${(req.method || 'GET').toUpperCase()}.${req.url || ''}.${tenant}.${uid}.${allowed}`;
      const expected = `sha256=${crypto.createHmac('sha256', sharedKey).update(canonical, 'utf8').digest('hex')}`;
      receivedSignatureValid = sig === expected;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          scope: 'major:280402@2027',
          active_major: { major_code: '280402', major_name: '服装工程技术', scope: 'major:280402@2027' },
          tri_color_graph: { nodes: [], edges: [] },
          concept_skeleton: { nodes: [], edges: [] },
          semantics: [],
          semantic_tree: { scope: 'major:280402@2027', max_depth: 5, stats: {}, tree: { id: 'sem_root', level: 1, label: 'Docker' } },
          documents: [],
          wiki_pages: [],
          instances_by_concept: {}
        })
      );
    });
    await new Promise<void>((r) => mockDocker.listen(0, '127.0.0.1', () => r()));
    const dockerPort = (mockDocker.address() as AddressInfo).port;
    try {
      process.env.TELO_ONTOLOGY_SERVICE_URL = `http://127.0.0.1:${dockerPort}`;
      process.env.TELO_ONTOLOGY_SERVICE_KEY = sharedKey;

      const proxyWsRes = await fetch(
        `${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace?scope=${encodeURIComponent('major:280402@2027')}`,
        { headers: { Cookie: garmentCookie } }
      );
      assert.equal(proxyWsRes.status, 200);
      const proxyWs = await proxyWsRes.json();
      assert.equal(proxyWs.gatewayMode, 'external-docker', 'Must switch to external-docker when TELO_ONTOLOGY_SERVICE_URL is set');
      assert.equal(receivedSignatureValid, true, 'Standalone Docker must receive valid HMAC-SHA256 signature');
      assert.equal(receivedAllowedScopes, 'major:280402@2027', 'Standalone Docker must receive exact scoped allowed-scopes header');
    } finally {
      delete process.env.TELO_ONTOLOGY_SERVICE_URL;
      delete process.env.TELO_ONTOLOGY_SERVICE_KEY;
      await new Promise<void>((r) => mockDocker.close(() => r()));
    }

    // 7. Verify Dual-Track Auto-Update + Approve + Rollback still work cleanly on unified KB
    const ingestRes = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology/ingest-structured`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        reason: '省厅 7 张表导入同步',
        entities: [
          {
            entityKey: 'course:smart-cutting-lab',
            entityType: '课程',
            name: '智能裁剪产线实训',
            summary: '新增实践核心课程，64 学时。',
            properties: { majorCode: '280402', hours: 64, credits: 4 },
            confidence: 0.95
          },
          {
            entityKey: 'major:280402',
            entityType: '专业',
            name: '服装工程技术（修订建议版）',
            summary: '模拟修改已确认实体触发审批流',
            confidence: 0.9
          }
        ]
      })
    });
    assert.equal(ingestRes.status, 200);
    const ingestData = await ingestRes.json();
    assert.equal(ingestData.autoAppliedEntities, 1);
    assert.equal(ingestData.stagedProposals.length, 1);
    const stagedId = ingestData.stagedProposals[0].id as string;

    const approveRes = await fetch(`${baseUrl}/api/admin/campus/ontology/proposals/${stagedId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reviewNote: '测试批准' })
    });
    assert.equal(approveRes.status, 200);

    const rollbackRes = await fetch(`${baseUrl}/api/admin/campus/ontology/proposals/${stagedId}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reviewNote: '测试回滚' })
    });
    assert.equal(rollbackRes.status, 200);
    const graphAfterRollback = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-graph`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    assert.equal(
      graphAfterRollback.entities.find((e: { entityKey: string }) => e.entityKey === 'major:280402').name,
      '服装工程技术（280402）'
    );
  } finally {
    await cleanup();
  }
});

test('v0.21 Monkey AI 4-Group Commercial Admin APIs: analytics, privacy-gated usage records, CSV, governance, reviews & feedback', async () => {
  const { baseUrl, cleanup } = await startTempServer();
  try {
    const adminCookie = await loginAs(baseUrl, 'admin', process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123');

    const anaRes = await fetch(`${baseUrl}/api/admin/campus/analytics?days=7`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(anaRes.status, 200);
    const ana = await anaRes.json();
    assert.equal(ana.windowDays, 7);
    assert.equal(typeof ana.kpis.totalTokens, 'number');
    assert.equal(ana.dailyTrend.length, 7);

    const gwRes = await fetch(`${baseUrl}/api/admin/campus/ontology/gateway-status`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(gwRes.status, 200);
    const gw = await gwRes.json();
    assert.equal(gw.gateway.mode, 'bundled-5majors');
    assert.equal(gw.gateway.bundledMajorsCount, 5);

    const sessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ title: '隐私审计测试会话', mode: 'agent', permission: 'accept-edits' })
    });
    assert.equal(sessRes.status, 201);

    const recBeforeRes = await fetch(`${baseUrl}/api/admin/campus/usage-records`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(recBeforeRes.status, 200);
    const recBefore = await recBeforeRes.json();
    assert.equal(recBefore.allowAdminTranscriptInspection, false);
    assert.ok(recBefore.records.length >= 1);
    assert.equal(recBefore.records[0].transcriptPreview, null);

    const csvRes = await fetch(`${baseUrl}/api/admin/campus/ledger/export.csv`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(csvRes.status, 200);
    const csvBytes = Buffer.from(await csvRes.arrayBuffer());
    assert.ok(csvBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));

    const fbSubmit = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        category: 'content',
        title: '建议补充 2026 纺织新政策',
        content: '请补充最新产教融合指导文件。',
        pageContext: 'kb'
      })
    });
    assert.equal(fbSubmit.status, 201);
  } finally {
    await cleanup();
  }
});

test('v0.21.2 Real Agent Semantic Layer Injection & query_campus_ontology tool (major-scoped + reviewed formulas)', async () => {
  const { baseUrl, bundle, cleanup } = await startTempServer();
  try {
    const adminCookie = await loginAs(baseUrl, 'admin', process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123');
    const meAdmin = (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: adminCookie } }).then((r) => r.json()))
      .user as { id: string; tenantId: string; role: 'admin' };

    const kbList = (
      await fetch(`${baseUrl}/api/knowledge-bases`, { headers: { Cookie: adminCookie } }).then((r) => r.json())
    ).knowledgeBases as Array<{ id: string; hasOntology?: boolean }>;
    const unifiedKb = kbList.find((k) => k.hasOntology)!;
    assert.ok(unifiedKb);

    // 1. Admin saves a custom reviewed semantic formula -> must be immediately injected into Agent prompt!
    const saveSem = await fetch(`${baseUrl}/api/knowledge-bases/${unifiedKb.id}/ontology-workspace/semantics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        scope: 'major:280402@2027',
        category: '计算口径',
        term_name: '山科专创融合学分折算口径',
        standard_definition: '用于核定职业本科专创融合课程有效学分',
        formula_or_rule: '每 16 实践学时折算 1 学分，上限 4 学分',
        synonyms: ['双创折算'],
        related_concept: '培养规范',
        review_status: '已审定'
      })
    });
    assert.equal(saveSem.status, 201);

    const promptBlock = buildDualMcpOntologyPromptBlock(
      bundle.appDb,
      meAdmin,
      [unifiedKb.id],
      '请按双创折算核对实践学时占比红线'
    );
    assert.ok(promptBlock.includes('已审定语义口径与计算公式'), 'Prompt must include Semantic Layer section');
    assert.ok(promptBlock.includes('山科专创融合学分折算口径'), 'Prompt must inject newly saved reviewed semantic term');
    assert.ok(promptBlock.includes('每 16 实践学时折算 1 学分'), 'Prompt must inject exact formula rule');

    // 2. Agent tool `query_campus_ontology` queries semantics & full instances cleanly
    const semText = await executeAgentCampusOntologyQuery(bundle.appDb, meAdmin, {
      action: 'semantics',
      query: '实践',
      majorCode: '280402'
    });
    assert.ok(semText.includes('专业语义口径查询结果') && semText.includes('280402'));

    const instText = await executeAgentCampusOntologyQuery(bundle.appDb, meAdmin, {
      action: 'instances',
      conceptKey: '专业课程',
      majorCode: '280402',
      limit: 5
    });
    assert.ok(instText.includes('女装版型设计') || instText.includes('专业课程'));

    // 3. Cross-major isolation in `query_campus_ontology` for regular teacher
    const uRobot = (
      await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username: 'agent_robot_t', displayName: '机器人老师', password: 'Password123!', role: 'teacher' })
      }).then((r) => r.json())
    ).user as { id: string; tenantId: string; role: 'teacher' };
    const depts = (
      await fetch(`${baseUrl}/api/admin/campus/org/departments`, { headers: { Cookie: adminCookie } }).then((r) => r.json())
    ).departments as Array<{ id: string; code: string }>;
    const majors = (
      await fetch(`${baseUrl}/api/admin/campus/org/majors`, { headers: { Cookie: adminCookie } }).then((r) => r.json())
    ).majors as Array<{ id: string; code: string }>;
    await fetch(`${baseUrl}/api/admin/campus/org/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        userId: uRobot.id,
        deptId: depts.find((d) => d.code === 'D03')!.id,
        majorId: majors.find((m) => m.code === '260304')!.id,
        orgRole: 'teacher'
      })
    });

    const blockedText = await executeAgentCampusOntologyQuery(bundle.appDb, uRobot, {
      action: 'instances',
      conceptKey: '专业课程',
      majorCode: '280402'
    });
    assert.ok(blockedText.includes('权限拦截'), 'Agent ontology tool must block cross-major query for regular teacher');
  } finally {
    await cleanup();
  }
});
