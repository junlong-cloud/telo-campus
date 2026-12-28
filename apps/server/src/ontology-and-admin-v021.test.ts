import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer } from './app.js';
import { parseMysqlSchemaTableNames, resolveMysqlSchemaPath } from './db/mysql-adapter.js';

async function startTempServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-v021-test-'));
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const prevDriver = process.env.TELO_DB_DRIVER;
  process.env.TELO_DB_DRIVER = 'sqlite';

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
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  return { baseUrl, cleanup };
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

test('v0.21 Built-in Ontology KBs: strict major/role isolation, read-only guard, Dual-MCP, and dual-track auto-update + rollback', async () => {
  const { baseUrl, cleanup } = await startTempServer();
  try {
    const adminCookie = await loginAs(baseUrl, 'admin', process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123');

    // 1. Admin sees both built-in ontology KBs seeded idempotently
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

    const publicBaseKb = adminKbs.find((k) => k.id.startsWith('kb_official_campus_base_'));
    const garmentKb = adminKbs.find((k) => k.id.startsWith('kb_official_major_280402_'));
    assert.ok(publicBaseKb, 'Expected seeded Public Base ontology KB');
    assert.ok(garmentKb, 'Expected seeded Garment 280402 ontology KB');
    assert.equal(publicBaseKb.hasOntology, true);
    assert.equal(publicBaseKb.readonlyBuiltin, true);
    assert.equal(garmentKb.hasOntology, true);
    assert.equal(garmentKb.readonlyBuiltin, true);
    assert.equal(garmentKb.majorCode, '280402');
    assert.ok((garmentKb.ontologyEntityCount || 0) >= 8, 'Expected seeded ontology entities for 280402');
    assert.ok((garmentKb.wikiPageCount || 0) >= 2, 'Expected seeded Wiki pages for 280402');
    assert.ok((garmentKb.pendingProposalCount || 0) >= 1, 'Expected seeded pending proposals for 280402');

    // 2. Create another dept/major (D02 / 460301) and three teachers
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
    const uOther = await createUser('teacher_other', '智造李老师');
    const uDeptHead = await createUser('dept_head_d01', '服装系王主任');

    const deptListRes = await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    const d01 = deptListRes.departments.find((d: { code: string }) => d.code === 'D01');
    assert.ok(d01, 'Expected seeded D01 department');

    const majorListRes = await fetch(`${baseUrl}/api/admin/campus/org/majors`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    const m280402 = majorListRes.majors.find((m: { code: string }) => m.code === '280402');
    assert.ok(m280402, 'Expected seeded 280402 major');

    const d02Res = await fetch(`${baseUrl}/api/admin/campus/org/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ code: 'D02', name: '智能制造学院' })
    }).then((r) => r.json());
    const m460301Res = await fetch(`${baseUrl}/api/admin/campus/org/majors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ deptId: d02Res.department.id, code: '460301', name: '智能制造工程技术' })
    }).then((r) => r.json());

    const bindMember = async (userId: string, deptId: string, majorId: string | null, orgRole: string) => {
      const r = await fetch(`${baseUrl}/api/admin/campus/org/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ userId, deptId, majorId, orgRole })
      });
      assert.ok(r.status === 200 || r.status === 201, `Expected 200/201, got ${r.status}`);
    };
    await bindMember(uGarment.id, d01.id, m280402.id, 'teacher');
    await bindMember(uOther.id, d02Res.department.id, m460301Res.major.id, 'teacher');
    await bindMember(uDeptHead.id, d01.id, null, 'dept_admin');

    const garmentCookie = await loginAs(baseUrl, 'teacher_garment', 'Password123!');
    const otherCookie = await loginAs(baseUrl, 'teacher_other', 'Password123!');
    const deptHeadCookie = await loginAs(baseUrl, 'dept_head_d01', 'Password123!');

    // 3. Verify strict major/role visibility on KB list
    const listKbIds = async (cookie: string) => {
      const r = await fetch(`${baseUrl}/api/knowledge-bases`, { headers: { Cookie: cookie } });
      assert.equal(r.status, 200);
      return ((await r.json()).knowledgeBases as Array<{ id: string }>).map((k) => k.id);
    };
    const garmentVisible = await listKbIds(garmentCookie);
    assert.ok(garmentVisible.includes(publicBaseKb.id), 'Garment teacher must see Public Base');
    assert.ok(garmentVisible.includes(garmentKb.id), 'Garment teacher must see 280402 KB');

    const otherVisible = await listKbIds(otherCookie);
    assert.ok(otherVisible.includes(publicBaseKb.id), 'Other major teacher must see Public Base');
    assert.ok(!otherVisible.includes(garmentKb.id), 'Other major teacher MUST NOT see 280402 KB');

    const deptHeadVisible = await listKbIds(deptHeadCookie);
    assert.ok(deptHeadVisible.includes(garmentKb.id), 'D01 dept_admin must see 280402 KB in own dept');

    // 4. Verify direct graph & Dual-MCP permission enforcement (ZERO cross-major leakage)
    const otherGraphRes = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}/ontology-graph`, {
      headers: { Cookie: otherCookie }
    });
    assert.equal(otherGraphRes.status, 403, 'Other major teacher must get 403 on 280402 ontology graph');

    const callOntologyMcp = async (cookie: string, method: string, params: Record<string, unknown> = {}) => {
      const r = await fetch(`${baseUrl}/api/mcp/ontology`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
      assert.equal(r.status, 200);
      return r.json();
    };

    const mcpToolsRes = await callOntologyMcp(garmentCookie, 'tools/list');
    assert.ok(mcpToolsRes.result.tools.length >= 6, 'Ontology MCP must expose core read-only query tools');

    const garmentSearch = await callOntologyMcp(garmentCookie, 'tools/call', {
      name: 'ontology_query',
      arguments: { text: '服装工程技术' }
    });
    const garmentText = garmentSearch.result.content[0].text as string;
    assert.ok(garmentText.includes('280402'), 'Garment teacher MCP query must return 280402 entities');

    const otherSearch = await callOntologyMcp(otherCookie, 'tools/call', {
      name: 'ontology_query',
      arguments: { text: '服装工程技术' }
    });
    const otherText = otherSearch.result.content[0].text as string;
    assert.ok(!otherText.includes('280402'), 'Other major teacher MCP query MUST NOT leak 280402 entities');

    // 5. Verify built-in ontology KB is strictly read-only (403) for non-admins
    const roFolderRes = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: garmentCookie },
      body: JSON.stringify({ path: '非法新建目录' })
    });
    assert.equal(roFolderRes.status, 403, 'Teacher must get 403 creating folder in built-in read-only KB');

    const roWikiRes = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}/wiki/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: garmentCookie },
      body: JSON.stringify({ title: '非法词条', content: '不应写入' })
    });
    assert.equal(roWikiRes.status, 403, 'Teacher must get 403 writing Wiki in built-in read-only KB');

    const roDeleteRes = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}`, {
      method: 'DELETE',
      headers: { Cookie: garmentCookie }
    });
    assert.ok(
      roDeleteRes.status === 403 || roDeleteRes.status === 404,
      `Teacher must be blocked from deleting built-in KB, got ${roDeleteRes.status}`
    );

    // 6. Verify Dual-Track Auto-Update + Approve + Rollback
    const ingestRes = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}/ontology/ingest-structured`, {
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
            properties: { hours: 64, credits: 4 },
            confidence: 0.95
          },
          {
            entityKey: 'major:280402',
            entityType: '专业',
            name: '服装工程技术（修订建议版）',
            summary: '模拟修改已确认实体以触发审批流',
            confidence: 0.9
          }
        ]
      })
    });
    assert.equal(ingestRes.status, 200);
    const ingestData = await ingestRes.json();
    assert.equal(ingestData.autoAppliedEntities, 1, 'New high-confidence structured entity must auto-apply');
    assert.equal(ingestData.stagedProposals.length, 1, 'Mutating confirmed entity must stage conflict proposal');

    const stagedProposalId = ingestData.stagedProposals[0].id as string;

    const approveRes = await fetch(
      `${baseUrl}/api/admin/campus/ontology/proposals/${stagedProposalId}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ reviewNote: '测试审批通过' })
      }
    );
    assert.equal(approveRes.status, 200);
    const graphAfterApprove = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}/ontology-graph`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    const majorAfterApprove = graphAfterApprove.entities.find((e: { entityKey: string }) => e.entityKey === 'major:280402');
    assert.equal(majorAfterApprove.name, '服装工程技术（修订建议版）');

    const rollbackRes = await fetch(
      `${baseUrl}/api/admin/campus/ontology/proposals/${stagedProposalId}/rollback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ reviewNote: '测试一键回滚' })
      }
    );
    assert.equal(rollbackRes.status, 200);
    const graphAfterRollback = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}/ontology-graph`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    const majorAfterRollback = graphAfterRollback.entities.find((e: { entityKey: string }) => e.entityKey === 'major:280402');
    assert.equal(majorAfterRollback.name, '服装工程技术（280402）');

    const extractRes = await fetch(`${baseUrl}/api/knowledge-bases/${garmentKb.id}/ontology/extract-doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        title: '2026年纺织服装产教新规通知',
        content: '根据教职成〔2026〕88号与国家职业编码 6-14-01-09 要求，建议增设《数字化服装工效学》（48学时）。'
      })
    });
    assert.equal(extractRes.status, 200);
    const extractData = await extractRes.json();
    assert.ok(extractData.autoAppliedEntities >= 2, 'High-confidence policy & OSTA code should auto-apply');
    assert.ok(extractData.stagedProposals.length >= 1, 'Course candidate should stage for review');

    // 7. Personal KB CRUD: folders + Wiki work cleanly for regular teacher
    const personalKbRes = await fetch(`${baseUrl}/api/knowledge-bases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
      body: JSON.stringify({ name: '李老师的个人教研库', description: '日常备课资料', isShared: false })
    });
    assert.equal(personalKbRes.status, 201);
    const personalKbId = (await personalKbRes.json()).knowledgeBase.id as string;

    const pFolderRes = await fetch(`${baseUrl}/api/knowledge-bases/${personalKbId}/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
      body: JSON.stringify({ name: '教学案例' })
    });
    assert.equal(pFolderRes.status, 201);

    const pWikiRes = await fetch(`${baseUrl}/api/knowledge-bases/${personalKbId}/wiki/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
      body: JSON.stringify({ title: '数控加工核心要点', folder: '教学案例', content: '# 要点\n参见 [[index]]' })
    });
    assert.equal(pWikiRes.status, 201);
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
    assert.equal(typeof ana.kpis.totalSessions, 'number');
    assert.equal(typeof ana.kpis.todayNewSessions, 'number');
    assert.equal(typeof ana.kpis.activeSessions, 'number');
    assert.equal(ana.dailyTrend.length, 7);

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
    assert.equal(recBefore.allowAdminTranscriptInspection, false, 'Transcript inspection must be OFF by default');
    assert.ok(recBefore.records.length >= 1);
    assert.equal(recBefore.records[0].transcriptPreview, null);

    // Verify bots & connectors governance endpoints return 200 with valid columns
    const botsRes = await fetch(`${baseUrl}/api/admin/campus/bots`, { headers: { Cookie: adminCookie } });
    assert.equal(botsRes.status, 200);
    const connRes = await fetch(`${baseUrl}/api/admin/campus/connectors`, { headers: { Cookie: adminCookie } });
    assert.equal(connRes.status, 200);

    const putGovRes = await fetch(`${baseUrl}/api/admin/campus/governance-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        rules: { complianceNotice: '请核对国家教学标准原文' },
        security: { allowAdminTranscriptInspection: true, sensitiveWords: ['测试敏感词'] },
        notices: { bannerEnabled: true, bannerText: '本学期职业本科人培修订已启动', bannerTone: 'warn' }
      })
    });
    assert.equal(putGovRes.status, 200);

    const bannerRes = await fetch(`${baseUrl}/api/campus/notice-banner`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    assert.equal(bannerRes.enabled, true);
    assert.equal(bannerRes.text, '本学期职业本科人培修订已启动');
    assert.equal(bannerRes.tone, 'warn');

    const csvRes = await fetch(`${baseUrl}/api/admin/campus/ledger/export.csv`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(csvRes.status, 200);
    const csvBytes = Buffer.from(await csvRes.arrayBuffer());
    assert.ok(
      csvBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
      'Ledger CSV must include raw UTF-8 BOM bytes for Excel'
    );
    const csvText = csvBytes.subarray(3).toString('utf8');
    assert.ok(csvText.includes('总Tokens'), 'Ledger CSV must include Chinese column headers');

    const revRes = await fetch(`${baseUrl}/api/admin/campus/reviews`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    assert.ok(revRes.pendingCount >= 1, 'Review center must include seeded pending ontology proposals');

    const fbSubmit = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        category: 'content',
        title: '建议补充 2026 纺织新政策',
        content: '请在全校公共底座中补充最新产教融合指导文件。',
        pageContext: 'kb'
      })
    });
    assert.equal(fbSubmit.status, 201);
    const fbId = (await fbSubmit.json()).feedback.id as string;

    const fbList = await fetch(`${baseUrl}/api/admin/campus/feedback`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json());
    assert.ok(fbList.items.some((i: { id: string }) => i.id === fbId));

    const fbPatch = await fetch(`${baseUrl}/api/admin/campus/feedback/${fbId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'resolved', adminReply: '已安排管理员上传并触发增量抽取。' })
    });
    assert.equal(fbPatch.status, 200);
  } finally {
    await cleanup();
  }
});
