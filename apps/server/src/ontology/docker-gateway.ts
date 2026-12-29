import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UserDTO } from '@teachcub/shared';
import type { AppDatabase } from '../db.js';
import { getUserOrgContext, recordAiAuditLog } from '../campus-org.js';

// ============================================================================
// Standalone Ontology Docker Proxy Gateway + HMAC Auth + Real 5-Major Fallback
// ============================================================================

export interface OntologyMajorMeta {
  major_code: string;
  major_name: string;
  scope: string;
  status: string;
  basis: string;
  flagship_course: string;
  quick_queries: string[];
  ready: boolean;
}

export interface OntologyWorkspaceBundle {
  generatedFrom: string;
  defaultScope: string;
  majors: OntologyMajorMeta[];
  snapshots: Record<string, Record<string, unknown>>;
}

export interface OntologyGatewayStatus {
  mode: 'external-docker' | 'bundled-5majors';
  serviceUrl: string;
  hmacSigningEnabled: boolean;
  timeoutMs: number;
  bundledMajorsCount: number;
  lastReachable: boolean | null;
  lastError: string;
}

export interface AllowedMajorScopeInfo {
  isUnrestricted: boolean;
  allowedMajorCodes: Set<string> | null; // null => all majors allowed
  allowedScopes: string[];
  allMajors: OntologyMajorMeta[];
  allowedMajors: OntologyMajorMeta[];
  deptIds: string[];
}

let cachedBundle: OntologyWorkspaceBundle | null = null;
let lastDockerReachable: boolean | null = null;
let lastDockerError = '';

function resolveSnapshotsPath(): string {
  const candidates = [
    process.env.TEACHCUB_REPO_ROOT
      ? path.join(process.env.TEACHCUB_REPO_ROOT, 'assets', 'ontology', 'shanke-5majors-snapshots.json')
      : '',
    path.resolve(import.meta.dirname, '..', '..', '..', '..', 'assets', 'ontology', 'shanke-5majors-snapshots.json'),
    path.resolve(process.cwd(), 'assets', 'ontology', 'shanke-5majors-snapshots.json')
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0] || path.resolve(process.cwd(), 'assets', 'ontology', 'shanke-5majors-snapshots.json');
}

export function loadBundledFiveMajorsSnapshots(): OntologyWorkspaceBundle {
  if (cachedBundle) return cachedBundle;
  const fp = resolveSnapshotsPath();
  if (!fs.existsSync(fp)) {
    cachedBundle = {
      generatedFrom: 'missing',
      defaultScope: 'major:280402@2027',
      majors: [],
      snapshots: {}
    };
    return cachedBundle;
  }
  const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as OntologyWorkspaceBundle;
  cachedBundle = raw;
  return raw;
}

export function getOntologyServiceConfig(): {
  serviceUrl: string;
  serviceKey: string;
  timeoutMs: number;
} {
  const rawUrl = String(process.env.TELO_ONTOLOGY_SERVICE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(process.env.TELO_ONTOLOGY_SERVICE_KEY || '').trim();
  const rawTimeout = Number(process.env.TELO_ONTOLOGY_TIMEOUT_MS || 4500);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(500, Math.min(30000, Math.floor(rawTimeout))) : 4500;
  return { serviceUrl: rawUrl, serviceKey, timeoutMs };
}

export function getOntologyGatewayStatus(): OntologyGatewayStatus {
  const cfg = getOntologyServiceConfig();
  const bundle = loadBundledFiveMajorsSnapshots();
  return {
    mode: cfg.serviceUrl ? 'external-docker' : 'bundled-5majors',
    serviceUrl: cfg.serviceUrl,
    hmacSigningEnabled: Boolean(cfg.serviceKey && cfg.serviceKey.length >= 16),
    timeoutMs: cfg.timeoutMs,
    bundledMajorsCount: bundle.majors.length,
    lastReachable: cfg.serviceUrl ? lastDockerReachable : null,
    lastError: cfg.serviceUrl ? lastDockerError : ''
  };
}

/**
 * Computes tamper-proof HMAC-SHA256 headers for Telo -> Standalone Ontology Docker requests.
 * Canonical string: `<timestamp>.<METHOD>.<pathAndQuery>.<tenantId>.<userId>.<allowedScopesCsv>`
 */
export function signOntologyGatewayHeaders(
  ctx: {
    tenantId: string;
    userId: string;
    userRole: string;
    deptIds: string[];
    majorCodes: string[];
    allowedScopes: string[];
  },
  method: string,
  pathAndQuery: string,
  serviceKey: string,
  timestampSec = Math.floor(Date.now() / 1000)
): Record<string, string> {
  const allowedCsv = [...ctx.allowedScopes].sort().join(',');
  const headers: Record<string, string> = {
    'X-Telo-Tenant-Id': ctx.tenantId,
    'X-Telo-User-Id': ctx.userId,
    'X-Telo-User-Role': ctx.userRole,
    'X-Telo-Dept-Ids': ctx.deptIds.join(','),
    'X-Telo-Major-Codes': ctx.majorCodes.join(','),
    'X-Telo-Allowed-Scopes': allowedCsv,
    'X-Telo-Timestamp': String(timestampSec)
  };
  if (serviceKey) {
    const canonical = `${timestampSec}.${method.toUpperCase()}.${pathAndQuery}.${ctx.tenantId}.${ctx.userId}.${allowedCsv}`;
    const mac = crypto.createHmac('sha256', serviceKey).update(canonical, 'utf8').digest('hex');
    headers['X-Telo-Signature'] = `sha256=${mac}`;
  }
  return headers;
}

/**
 * Strictly resolves which major codes & ontology scopes a user may inspect.
 * - admin / campus_admin => all majors
 * - dept_admin => majors in their managed departments
 * - teacher / major_lead / student => ONLY their bound major(s)
 */
export function resolveAllowedMajorScopeInfo(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>
): AllowedMajorScopeInfo {
  const bundle = loadBundledFiveMajorsSnapshots();
  const allMajors = bundle.majors;
  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);

  if (user.role === 'admin' || org.orgRoles.has('campus_admin')) {
    return {
      isUnrestricted: true,
      allowedMajorCodes: null,
      allowedScopes: allMajors.map((m) => m.scope),
      allMajors,
      allowedMajors: allMajors,
      deptIds: Array.from(org.deptIds)
    };
  }

  const allowedCodes = new Set<string>();

  if (org.majorIds.size > 0) {
    const ph = Array.from(org.majorIds).map(() => '?').join(',');
    const rows = appDb.db
      .prepare(`SELECT code FROM org_majors WHERE tenant_id = ? AND id IN (${ph})`)
      .all(user.tenantId, ...Array.from(org.majorIds)) as Array<{ code?: string }>;
    for (const r of rows) {
      if (r.code) allowedCodes.add(String(r.code).trim());
    }
  }

  if (org.adminDeptIds.size > 0) {
    const ph = Array.from(org.adminDeptIds).map(() => '?').join(',');
    const rows = appDb.db
      .prepare(`SELECT code FROM org_majors WHERE tenant_id = ? AND dept_id IN (${ph})`)
      .all(user.tenantId, ...Array.from(org.adminDeptIds)) as Array<{ code?: string }>;
    for (const r of rows) {
      if (r.code) allowedCodes.add(String(r.code).trim());
    }
  }

  const allowedMajors = allMajors.filter((m) => allowedCodes.has(m.major_code));
  return {
    isUnrestricted: false,
    allowedMajorCodes: allowedCodes,
    allowedScopes: allowedMajors.map((m) => m.scope),
    allMajors,
    allowedMajors,
    deptIds: Array.from(org.deptIds)
  };
}

async function fetchExternalOntologyJson(
  method: 'GET' | 'POST' | 'PUT',
  pathAndQuery: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const cfg = getOntologyServiceConfig();
  if (!cfg.serviceUrl) return { ok: false, error: 'not_configured' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const resp = await fetch(`${cfg.serviceUrl}${pathAndQuery}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      lastDockerReachable = false;
      lastDockerError = `HTTP ${resp.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`;
      return { ok: false, error: lastDockerError };
    }
    const data = (await resp.json()) as Record<string, unknown>;
    lastDockerReachable = true;
    lastDockerError = '';
    return { ok: true, data };
  } catch (err) {
    lastDockerReachable = false;
    lastDockerError = err instanceof Error ? err.message : 'connect_failed';
    return { ok: false, error: lastDockerError };
  } finally {
    clearTimeout(timer);
  }
}

interface StoredSemanticOverride {
  term_id: string;
  scope: string;
  category: string;
  term_name: string;
  standard_definition: string;
  formula_or_rule: string;
  synonyms: string[];
  related_concept: string;
  authority_source: string;
  review_status: string;
  reviewer_note?: string;
  weknora_knowledge_id?: string;
}

function readSemanticOverrides(appDb: AppDatabase, tenantId: string): Record<string, StoredSemanticOverride[]> {
  const row = appDb.db
    .prepare('SELECT config_json FROM tenant_governance WHERE tenant_id = ? LIMIT 1')
    .get(tenantId) as { config_json?: string } | undefined;
  if (!row?.config_json) return {};
  try {
    const parsed = JSON.parse(row.config_json) as {
      ontologySemanticOverrides?: Record<string, StoredSemanticOverride[]>;
    };
    return parsed.ontologySemanticOverrides && typeof parsed.ontologySemanticOverrides === 'object'
      ? parsed.ontologySemanticOverrides
      : {};
  } catch {
    return {};
  }
}

function writeSemanticOverrides(
  appDb: AppDatabase,
  tenantId: string,
  overrides: Record<string, StoredSemanticOverride[]>
): void {
  const row = appDb.db
    .prepare('SELECT config_json FROM tenant_governance WHERE tenant_id = ? LIMIT 1')
    .get(tenantId) as { config_json?: string } | undefined;
  let full: Record<string, unknown> = {};
  if (row?.config_json) {
    try {
      full = JSON.parse(row.config_json) as Record<string, unknown>;
    } catch {
      full = {};
    }
  }
  full.ontologySemanticOverrides = overrides;
  const now = new Date().toISOString();
  if (row) {
    appDb.db
      .prepare('UPDATE tenant_governance SET config_json = ?, updated_at = ? WHERE tenant_id = ?')
      .run(JSON.stringify(full), now, tenantId);
  } else {
    appDb.db
      .prepare(
        `INSERT INTO tenant_governance (tenant_id, config_json, sso_secret_enc, updated_at)
         VALUES (?, ?, '', ?)`
      )
      .run(tenantId, JSON.stringify(full), now);
  }
}

function applySemanticOverridesToSnapshot(
  appDb: AppDatabase,
  tenantId: string,
  scope: string,
  snapshot: Record<string, unknown>
): Record<string, unknown> {
  const overrides = readSemanticOverrides(appDb, tenantId)[scope];
  if (!overrides || overrides.length === 0) return snapshot;
  const cloned = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  const list = Array.isArray(cloned.semantics) ? (cloned.semantics as StoredSemanticOverride[]) : [];
  for (const ov of overrides) {
    const idx = list.findIndex((x) => x.term_id === ov.term_id);
    if (idx >= 0) list[idx] = { ...list[idx], ...ov };
    else list.push(ov);
  }
  cloned.semantics = list;
  // Reflect updated review_status in semantic_tree L3 nodes
  const tree = (cloned.semantic_tree as { tree?: { children?: Array<{ children?: Array<Record<string, unknown>> }> } })?.tree;
  if (tree?.children) {
    const mapById = new Map(list.map((s) => [s.term_id, s]));
    for (const dom of tree.children) {
      for (const node of dom.children || []) {
        const updated = mapById.get(String(node.term_id || ''));
        if (updated) {
          node.label = updated.term_name;
          node.review_status = updated.review_status;
          node.category = updated.category;
        }
      }
    }
  }
  return cloned;
}

export async function getOntologyWorkspaceSnapshot(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  requestedScope?: string
): Promise<
  | {
      ok: true;
      snapshot: Record<string, unknown>;
      gatewayMode: 'external-docker' | 'bundled-5majors';
      gatewayUrl: string;
      canEditSemantics: boolean;
      allowedMajors: OntologyMajorMeta[];
    }
  | { ok: false; status: number; error: string }
> {
  const bundle = loadBundledFiveMajorsSnapshots();
  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  const canEditSemantics =
    user.role === 'admin' ||
    getUserOrgContext(appDb, user.tenantId, user.id, user.role).orgRoles.has('campus_admin');

  if (perm.allowedMajors.length === 0) {
    return {
      ok: false,
      status: 403,
      error: '当前账号所属专业暂未开通专业本体空间（仅管理员、所属院系管理员及本专业教师可访问对应专业本体）'
    };
  }

  let targetScope = String(requestedScope || '').trim();
  if (!targetScope) {
    targetScope = perm.allowedMajors[0]!.scope;
  } else if (!perm.isUnrestricted && !perm.allowedScopes.includes(targetScope)) {
    return {
      ok: false,
      status: 403,
      error: `无权访问专业本体空间「${targetScope}」，当前账号仅可访问所属专业授权范围`
    };
  }

  const cfg = getOntologyServiceConfig();
  if (cfg.serviceUrl) {
    const pq = `/api/bootstrap?scope=${encodeURIComponent(targetScope)}`;
    const headers = signOntologyGatewayHeaders(
      {
        tenantId: user.tenantId,
        userId: user.id,
        userRole: user.role,
        deptIds: perm.deptIds,
        majorCodes: perm.allowedMajorCodes ? Array.from(perm.allowedMajorCodes) : perm.allMajors.map((m) => m.major_code),
        allowedScopes: perm.allowedScopes
      },
      'GET',
      pq,
      cfg.serviceKey
    );
    const ext = await fetchExternalOntologyJson('GET', pq, headers);
    if (ext.ok) {
      const snap = { ...ext.data, majors: perm.allowedMajors };
      return {
        ok: true,
        snapshot: snap,
        gatewayMode: 'external-docker',
        gatewayUrl: cfg.serviceUrl,
        canEditSemantics,
        allowedMajors: perm.allowedMajors
      };
    }
  }

  const rawSnap = bundle.snapshots[targetScope] || bundle.snapshots[bundle.defaultScope];
  if (!rawSnap) {
    return { ok: false, status: 404, error: `未找到专业本体快照：${targetScope}` };
  }
  const hydrated = applySemanticOverridesToSnapshot(appDb, user.tenantId, targetScope, {
    ...rawSnap,
    majors: perm.allowedMajors
  });

  return {
    ok: true,
    snapshot: hydrated,
    gatewayMode: 'bundled-5majors',
    gatewayUrl: cfg.serviceUrl,
    canEditSemantics,
    allowedMajors: perm.allowedMajors
  };
}

export async function getOntologyConceptInstances(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  scope: string,
  conceptKey: string
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  const targetScope = scope || perm.allowedMajors[0]?.scope || 'major:280402@2027';
  if (!perm.isUnrestricted && !perm.allowedScopes.includes(targetScope)) {
    return { ok: false, status: 403, error: '无权访问该专业本体实例明细' };
  }

  const cfg = getOntologyServiceConfig();
  if (cfg.serviceUrl) {
    const pq = `/api/ontology/instances/${encodeURIComponent(conceptKey)}?scope=${encodeURIComponent(targetScope)}`;
    const headers = signOntologyGatewayHeaders(
      {
        tenantId: user.tenantId,
        userId: user.id,
        userRole: user.role,
        deptIds: perm.deptIds,
        majorCodes: perm.allowedMajorCodes ? Array.from(perm.allowedMajorCodes) : perm.allMajors.map((m) => m.major_code),
        allowedScopes: perm.allowedScopes
      },
      'GET',
      pq,
      cfg.serviceKey
    );
    const ext = await fetchExternalOntologyJson('GET', pq, headers);
    if (ext.ok) return { ok: true, data: ext.data };
  }

  const bundle = loadBundledFiveMajorsSnapshots();
  const snap = bundle.snapshots[targetScope];
  const byConcept = (snap?.instances_by_concept || {}) as Record<string, Record<string, unknown>>;
  const found = byConcept[conceptKey];
  if (!found) {
    return { ok: false, status: 404, error: `未找到概念「${conceptKey}」的实例数据` };
  }
  return { ok: true, data: found };
}

export async function runOntologyWorkspaceAction(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  scope: string,
  action: 'validate' | 'simulate',
  body: Record<string, unknown> = {}
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  const targetScope = scope || perm.allowedMajors[0]?.scope || 'major:280402@2027';
  if (!perm.isUnrestricted && !perm.allowedScopes.includes(targetScope)) {
    return { ok: false, status: 403, error: '无权在该专业本体空间执行校验或推演' };
  }

  const cfg = getOntologyServiceConfig();
  if (cfg.serviceUrl) {
    const pq = `/api/actions/${action}`;
    const headers = signOntologyGatewayHeaders(
      {
        tenantId: user.tenantId,
        userId: user.id,
        userRole: user.role,
        deptIds: perm.deptIds,
        majorCodes: perm.allowedMajorCodes ? Array.from(perm.allowedMajorCodes) : perm.allMajors.map((m) => m.major_code),
        allowedScopes: perm.allowedScopes
      },
      'POST',
      pq,
      cfg.serviceKey
    );
    const ext = await fetchExternalOntologyJson('POST', pq, headers, { ...body, scope: targetScope });
    if (ext.ok) return { ok: true, data: ext.data };
  }

  const bundle = loadBundledFiveMajorsSnapshots();
  const snap = bundle.snapshots[targetScope];
  if (!snap) return { ok: false, status: 404, error: '未找到目标专业快照' };
  if (action === 'validate') {
    return { ok: true, data: { validation: snap.validation, guardrails: snap.guardrails } };
  }
  return { ok: true, data: { scenarios: snap.simulations } };
}

export async function saveOntologySemanticItem(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role' | 'displayName'>,
  scope: string,
  termId: string | null,
  body: Record<string, unknown>
): Promise<{ ok: true; item: StoredSemanticOverride } | { ok: false; status: number; error: string }> {
  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  if (user.role !== 'admin' && !org.orgRoles.has('campus_admin')) {
    return { ok: false, status: 403, error: '内置本体知识库语义口径仅允许系统/校级管理员审定编辑' };
  }

  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  const targetScope = scope || perm.allowedMajors[0]?.scope || 'major:280402@2027';
  const cfg = getOntologyServiceConfig();

  if (cfg.serviceUrl) {
    const pq = termId ? `/api/semantics/${encodeURIComponent(termId)}` : '/api/semantics';
    const method = termId ? 'PUT' : 'POST';
    const headers = signOntologyGatewayHeaders(
      {
        tenantId: user.tenantId,
        userId: user.id,
        userRole: user.role,
        deptIds: perm.deptIds,
        majorCodes: perm.allMajors.map((m) => m.major_code),
        allowedScopes: perm.allowedScopes
      },
      method,
      pq,
      cfg.serviceKey
    );
    const ext = await fetchExternalOntologyJson(method, pq, headers, { ...body, scope: targetScope });
    if (ext.ok && ext.data.item) {
      return { ok: true, item: ext.data.item as StoredSemanticOverride };
    }
  }

  const termName = String(body.term_name || '').trim();
  if (!termName) return { ok: false, status: 400, error: '规范中文名称不能为空' };

  const item: StoredSemanticOverride = {
    term_id: termId || `SEM-CUSTOM-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    scope: targetScope,
    category: String(body.category || '权威术语').trim(),
    term_name: termName,
    standard_definition: String(body.standard_definition || '').trim(),
    formula_or_rule: String(body.formula_or_rule || '').trim(),
    synonyms: Array.isArray(body.synonyms)
      ? body.synonyms.map((s) => String(s).trim()).filter(Boolean)
      : [],
    related_concept: String(body.related_concept || '培养规范').trim(),
    authority_source: String(body.authority_source || '校级管理员在线审定').trim(),
    review_status: String(body.review_status || '已审定').trim(),
    reviewer_note: String(body.reviewer_note || '').trim()
  };

  const allOverrides = readSemanticOverrides(appDb, user.tenantId);
  const list = allOverrides[targetScope] || [];
  const idx = list.findIndex((x) => x.term_id === item.term_id);
  if (idx >= 0) list[idx] = { ...list[idx], ...item };
  else list.push(item);
  allOverrides[targetScope] = list;
  writeSemanticOverrides(appDb, user.tenantId, allOverrides);

  recordAiAuditLog(appDb, {
    tenantId: user.tenantId,
    userId: user.id,
    actorName: user.displayName,
    action: termId ? 'ontology_semantic_update' : 'ontology_semantic_create',
    targetType: 'ontology_semantic',
    targetId: item.term_id,
    summary: `审定语义口径「${item.term_name}」(${item.review_status}) @ ${targetScope}`
  });

  return { ok: true, item };
}
