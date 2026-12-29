import { Router } from 'express';
import type { KbWikiPageType } from '@teachcub/shared';
import type { AppDatabase } from '../db.js';
import type { AuthedRequest } from '../auth.js';
import { canUserAccessSharedKb, requireAdmin } from '../admin.js';
import { getUserOrgContext } from '../campus-org.js';
import { isProtectedExternalKbId } from '../kb.js';
import {
  createKbFolder,
  decideOntologyProposal,
  ensureBuiltinOntologyKbs,
  executeOntologyMcpTool,
  extractAndStageUnstructuredUpdate,
  getKbOntologyGraph,
  getKbSemanticGraph,
  ingestStructuredOntologyData,
  isKbReadonlyBuiltin,
  listKbFolders,
  listKbWikiPages,
  listOntologyProposals,
  upsertKbWikiPage,
  type StructuredOntologyIngestInput
} from './engine.js';

import {
  getOntologyConceptInstances,
  getOntologyGatewayStatus,
  getOntologyWorkspaceSnapshot,
  runOntologyWorkspaceAction,
  saveOntologySemanticItem
} from './docker-gateway.js';

const ONTOLOGY_MCP_TOOL_DEFS = [
  {
    name: 'ontology_browse',
    description: '浏览当前用户有权限访问的校级公共底座与专业本体知识库清单及实体类型。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'context_assemble',
    description: '按当前提问与专业权限装配确定性本体上下文（严格区分已确认现行事实与历史记录）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询关键词或业务问题' },
        limit: { type: 'number', description: '返回最大对象数（1-24）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ontology_query',
    description: '按实体类型、确认状态或关键词精确筛选本体对象。',
    inputSchema: {
      type: 'object',
      properties: {
        object_type: { type: 'string' },
        verification_status: { type: 'string' },
        text: { type: 'string' },
        limit: { type: 'number' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ontology_get_object',
    description: '按稳定对象键（entityKey）读取单个本体对象及其全部关联边。',
    inputSchema: {
      type: 'object',
      properties: { object_id: { type: 'string' } },
      required: ['object_id'],
      additionalProperties: false
    }
  },
  {
    name: 'resolve_entity',
    description: '按标准名或别名解析实体，遇重名歧义如实返回候选不猜测。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'evidence_read',
    description: '按证据文档 ID 读取对应知识库原文片段，实现零幻觉出处溯源。',
    inputSchema: {
      type: 'object',
      properties: { doc_id: { type: 'string' } },
      required: ['doc_id'],
      additionalProperties: false
    }
  },
  {
    name: 'quality_report',
    description: '返回当前可见本体库的已确认数、历史记录数、缺失证据节点与待审提案统计。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
];

function checkKbReadAccess(appDb: AppDatabase, req: AuthedRequest, kbId: string): { ok: boolean; isOwner: boolean; readonlyBuiltin: boolean } {
  const user = req.authUser!;
  if (!kbId || isProtectedExternalKbId(kbId)) {
    return { ok: false, isOwner: false, readonlyBuiltin: false };
  }
  const row = appDb.db
    .prepare(
      'SELECT id, user_id, scope, external_kb_id, readonly_builtin FROM knowledge_bases WHERE id = ? AND tenant_id = ? LIMIT 1'
    )
    .get(kbId, user.tenantId) as
    | { id: string; user_id: string; scope: string; external_kb_id?: string | null; readonly_builtin?: number }
    | undefined;
  if (!row || isProtectedExternalKbId(row.external_kb_id)) {
    return { ok: false, isOwner: false, readonlyBuiltin: false };
  }
  const readonlyBuiltin = Boolean(row.readonly_builtin) || row.id.startsWith('kb_official_');
  const isOwner = row.user_id === user.id;
  if (row.scope === 'shared') {
    const allowed = canUserAccessSharedKb(appDb, user.tenantId, user.id, user.role, row.id);
    return { ok: allowed, isOwner, readonlyBuiltin };
  }
  return { ok: isOwner || user.role === 'admin', isOwner, readonlyBuiltin };
}

function canReviewOntologyForUser(appDb: AppDatabase, req: AuthedRequest): boolean {
  const user = req.authUser!;
  if (user.role === 'admin') return true;
  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  return org.orgRoles.has('campus_admin') || org.orgRoles.has('dept_admin') || org.orgRoles.has('major_lead');
}

export function createOntologyRouter(appDb: AppDatabase): Router {
  const router = Router();

  // ---- Standard Streamable-HTTP JSON-RPC 2.0 Ontology MCP Endpoint ----
  router.post('/mcp/ontology', (req: AuthedRequest, res) => {
    const user = req.authUser!;
    ensureBuiltinOntologyKbs(appDb, user.tenantId, user.id);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    const rpcId = body.id ?? null;
    const method = String(body.method || '');

    if (method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'telo-campus-ontology-mcp', version: '0.21.0' }
        }
      });
      return;
    }

    if (method === 'tools/list') {
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: { tools: ONTOLOGY_MCP_TOOL_DEFS }
      });
      return;
    }

    if (method === 'tools/call') {
      const params = body.params || {};
      const toolName = String(params.name || '').trim();
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      if (!ONTOLOGY_MCP_TOOL_DEFS.some((t) => t.name === toolName)) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `未知的只读本体工具：${toolName}` }
        });
        return;
      }
      const result = executeOntologyMcpTool(appDb, user, toolName, toolArgs);
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result
        }
      });
      return;
    }

    res.status(400).json({
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` }
    });
  });

  // ---- KB Folder Tree & File Meta (folderPath + tags) ----
  router.get('/knowledge-bases/:id/folders', (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该知识库目录' });
      return;
    }
    res.json({ folders: listKbFolders(appDb, req.authUser!.tenantId, req.params.id) });
  });

  router.post('/knowledge-bases/:id/folders', (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该知识库' });
      return;
    }
    if (access.readonlyBuiltin && req.authUser!.role !== 'admin') {
      res.status(403).json({ error: '内置本体知识库为只读，无法新建目录' });
      return;
    }
    try {
      const folder = createKbFolder(
        appDb,
        req.authUser!.tenantId,
        req.params.id,
        (req.body || {}) as { name: string; parentPath?: string }
      );
      res.status(201).json({ folder });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建目录失败' });
    }
  });

  router.patch('/knowledge-bases/:id/files/:fileId/meta', (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该知识库' });
      return;
    }
    if (access.readonlyBuiltin && req.authUser!.role !== 'admin') {
      res.status(403).json({ error: '内置本体知识库为只读，禁止修改文件目录或标签' });
      return;
    }
    const body = (req.body || {}) as { folderPath?: string; tags?: string[] };
    const existing = appDb.db
      .prepare('SELECT id, folder_path, tags_json FROM kb_files WHERE id = ? AND kb_id = ? AND tenant_id = ? LIMIT 1')
      .get(req.params.fileId, req.params.id, req.authUser!.tenantId) as
      | { id: string; folder_path: string; tags_json: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: '未找到目标文件' });
      return;
    }
    const nextFolder = typeof body.folderPath === 'string' && body.folderPath.trim() ? body.folderPath.trim() : existing.folder_path;
    const nextTags = Array.isArray(body.tags)
      ? JSON.stringify(body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12))
      : existing.tags_json;
    appDb.db
      .prepare('UPDATE kb_files SET folder_path = ?, tags_json = ? WHERE id = ?')
      .run(nextFolder, nextTags, existing.id);
    res.json({ ok: true, folderPath: nextFolder, tags: JSON.parse(nextTags || '[]') });
  });

  // ---- KB Wiki Pages (Available on BOTH Built-in Ontology KBs & Personal KBs) ----
  router.get('/knowledge-bases/:id/wiki/pages', (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该知识库 Wiki' });
      return;
    }
    res.json({ pages: listKbWikiPages(appDb, req.authUser!.tenantId, req.params.id) });
  });

  router.post('/knowledge-bases/:id/wiki/pages', (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该知识库' });
      return;
    }
    if (access.readonlyBuiltin && req.authUser!.role !== 'admin') {
      res.status(403).json({ error: '内置本体知识库为只读，无法修改 Wiki' });
      return;
    }
    try {
      const page = upsertKbWikiPage(
        appDb,
        req.authUser!.tenantId,
        req.params.id,
        req.authUser!.displayName,
        (req.body || {}) as {
          slug?: string;
          title: string;
          pageType?: KbWikiPageType;
          folder?: string;
          content: string;
          sourceFileIds?: string[];
        }
      );
      res.status(201).json({ page });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存 Wiki 页面失败' });
    }
  });

  router.delete('/knowledge-bases/:id/wiki/pages/:pageId', (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该知识库' });
      return;
    }
    if (access.readonlyBuiltin && req.authUser!.role !== 'admin') {
      res.status(403).json({ error: '内置本体知识库为只读，禁止删除 Wiki 页面' });
      return;
    }
    appDb.db
      .prepare('DELETE FROM kb_wiki_pages WHERE id = ? AND kb_id = ? AND tenant_id = ?')
      .run(req.params.pageId, req.params.id, req.authUser!.tenantId);
    res.json({ ok: true });
  });

  // ---- Semantic Graph & Ontology Graph (Built-in / Ontology-Enabled KBs) ----
  router.get('/knowledge-bases/:id/semantic-graph', async (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权查看该知识库语义图谱' });
      return;
    }
    const graph = await getKbSemanticGraph(appDb, req.authUser!.tenantId, req.params.id);
    res.json(graph);
  });

  router.get('/knowledge-bases/:id/ontology-graph', (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权查看该专业本体图谱（请确认当前账号具备对应专业或领导权限）' });
      return;
    }
    const graph = getKbOntologyGraph(appDb, req.authUser!.tenantId, req.params.id);
    res.json(graph);
  });

  // ---- Dual-Track Automated Update Endpoints ----
  router.post('/knowledge-bases/:id/ontology/ingest-structured', (req: AuthedRequest, res) => {
    if (!canReviewOntologyForUser(appDb, req)) {
      res.status(403).json({ error: '仅管理员或专业负责人可触发本体结构化同步' });
      return;
    }
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权操作该知识库' });
      return;
    }
    const result = ingestStructuredOntologyData(
      appDb,
      req.authUser!.tenantId,
      req.params.id,
      req.authUser!.displayName,
      (req.body || {}) as StructuredOntologyIngestInput,
      'structured'
    );
    res.json(result);
  });

  router.post('/knowledge-bases/:id/ontology/extract-doc', (req: AuthedRequest, res) => {
    if (!canReviewOntologyForUser(appDb, req)) {
      res.status(403).json({ error: '仅管理员或专业负责人可触发文档增量抽取' });
      return;
    }
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权操作该知识库' });
      return;
    }
    const body = (req.body || {}) as { fileId?: string; title?: string; content?: string };
    let title = String(body.title || '').trim();
    let content = String(body.content || '').trim();
    if (body.fileId && !content) {
      const f = appDb.db
        .prepare('SELECT name FROM kb_files WHERE id = ? AND kb_id = ? AND tenant_id = ? LIMIT 1')
        .get(body.fileId, req.params.id, req.authUser!.tenantId) as { name: string } | undefined;
      if (f) title = title || f.name;
      const chunks = appDb.db
        .prepare('SELECT content FROM kb_chunks WHERE tenant_id = ? AND file_id = ? ORDER BY chunk_index ASC')
        .all(req.authUser!.tenantId, body.fileId) as Array<{ content: string }>;
      content = chunks.map((c) => c.content).join('\n\n');
    }
    if (!content) {
      res.status(400).json({ error: '请提供待抽取的文档正文或有效 fileId' });
      return;
    }
    const result = extractAndStageUnstructuredUpdate(
      appDb,
      req.authUser!.tenantId,
      req.params.id,
      req.authUser!.displayName,
      { fileId: body.fileId || null, title: title || '未命名文档', content }
    );
    res.json(result);
  });

  // ---- Admin Ontology Proposal Review & Rollback ----
  router.get('/admin/campus/ontology/proposals', requireAdmin, (req: AuthedRequest, res) => {
    const proposals = listOntologyProposals(appDb, req.authUser!.tenantId, {
      kbId: typeof req.query.kbId === 'string' ? req.query.kbId : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined
    });
    res.json({ proposals });
  });

  router.post('/admin/campus/ontology/proposals/:proposalId/:action', requireAdmin, (req: AuthedRequest, res) => {
    const action = req.params.action;
    if (action !== 'approve' && action !== 'reject' && action !== 'rollback') {
      res.status(400).json({ error: '不支持的审核动作（仅支持 approve / reject / rollback）' });
      return;
    }
    try {
      const note = typeof req.body?.reviewNote === 'string' ? req.body.reviewNote.trim() : '';
      const proposal = decideOntologyProposal(
        appDb,
        req.authUser!,
        req.params.proposalId,
        action,
        note
      );
      res.json({ proposal });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '本体提案处理失败' });
    }
  });

  // Bind/update a KB's ontology flag & major/dept visibility from Admin -> 资源管理 -> 知识库
  router.patch('/admin/campus/knowledge-bases/:id/ontology-scope', requireAdmin, (req: AuthedRequest, res) => {
    const kbId = req.params.id;
    const existing = appDb.db
      .prepare('SELECT id FROM knowledge_bases WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(kbId, req.authUser!.tenantId) as { id: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: '未找到目标知识库' });
      return;
    }
    const body = (req.body || {}) as {
      visibility?: string;
      deptId?: string | null;
      majorId?: string | null;
      majorCode?: string;
      hasOntology?: boolean;
      readonlyBuiltin?: boolean;
    };
    const vis =
      body.visibility && ['campus_shared', 'dept_shared', 'major_shared', 'private'].includes(body.visibility)
        ? body.visibility
        : undefined;
    if (vis) {
      appDb.db
        .prepare('UPDATE knowledge_bases SET visibility = ? WHERE id = ?')
        .run(vis, kbId);
    }
    if (body.deptId !== undefined) {
      appDb.db
        .prepare('UPDATE knowledge_bases SET dept_id = ? WHERE id = ?')
        .run(body.deptId || null, kbId);
    }
    if (body.majorId !== undefined) {
      appDb.db
        .prepare('UPDATE knowledge_bases SET major_id = ? WHERE id = ?')
        .run(body.majorId || null, kbId);
    }
    if (typeof body.majorCode === 'string') {
      appDb.db
        .prepare('UPDATE knowledge_bases SET major_code = ? WHERE id = ?')
        .run(body.majorCode.trim().slice(0, 32), kbId);
    }
    if (typeof body.hasOntology === 'boolean') {
      appDb.db
        .prepare('UPDATE knowledge_bases SET has_ontology = ? WHERE id = ?')
        .run(body.hasOntology ? 1 : 0, kbId);
    }
    if (typeof body.readonlyBuiltin === 'boolean') {
      appDb.db
        .prepare('UPDATE knowledge_bases SET readonly_builtin = ? WHERE id = ?')
        .run(body.readonlyBuiltin ? 1 : 0, kbId);
    }
    res.json({ ok: true });
  });

  // Expose rich 5-major ontology workspace (proxies to standalone Ontology Docker if configured, else real bundled snapshots)
  router.get('/knowledge-bases/:id/ontology-workspace', async (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该本体知识库' });
      return;
    }
    const requestedScope = typeof req.query.scope === 'string' ? req.query.scope.trim() : undefined;
    const out = await getOntologyWorkspaceSnapshot(appDb, req.authUser!, requestedScope);
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.json(out);
  });

  router.get('/knowledge-bases/:id/ontology-workspace/instances/:conceptKey', async (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权访问该本体知识库' });
      return;
    }
    const scope = typeof req.query.scope === 'string' ? req.query.scope.trim() : '';
    const out = await getOntologyConceptInstances(appDb, req.authUser!, scope, req.params.conceptKey);
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.json(out.data);
  });

  router.post('/knowledge-bases/:id/ontology-workspace/actions/:action', async (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权操作该本体知识库' });
      return;
    }
    const action = req.params.action === 'simulate' ? 'simulate' : 'validate';
    const body = (req.body || {}) as Record<string, unknown>;
    const scope = String(body.scope || '').trim();
    const out = await runOntologyWorkspaceAction(appDb, req.authUser!, scope, action, body);
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.json(out.data);
  });

  router.post('/knowledge-bases/:id/ontology-workspace/semantics', async (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权操作该本体知识库' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const scope = String(body.scope || '').trim();
    const out = await saveOntologySemanticItem(appDb, req.authUser!, scope, null, body);
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.status(201).json({ item: out.item });
  });

  router.put('/knowledge-bases/:id/ontology-workspace/semantics/:termId', async (req: AuthedRequest, res) => {
    const access = checkKbReadAccess(appDb, req, req.params.id);
    if (!access.ok) {
      res.status(403).json({ error: '无权操作该本体知识库' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const scope = String(body.scope || '').trim();
    const out = await saveOntologySemanticItem(appDb, req.authUser!, scope, req.params.termId, body);
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.json({ item: out.item });
  });

  router.get('/admin/campus/ontology/gateway-status', requireAdmin, (_req: AuthedRequest, res) => {
    res.json({ gateway: getOntologyGatewayStatus() });
  });

  // Expose readonly helper for non-admin guard tests
  router.get('/knowledge-bases/:id/readonly-check', (req: AuthedRequest, res) => {
    res.json({
      readonlyBuiltin: isKbReadonlyBuiltin(appDb, req.authUser!.tenantId, req.params.id)
    });
  });

  return router;
}
