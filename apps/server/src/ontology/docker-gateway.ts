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

export function canUserConfigureOntologySemantics(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>
): boolean {
  if (user.role === 'admin') return true;
  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  return (
    org.orgRoles.has('campus_admin') ||
    org.orgRoles.has('dept_admin') ||
    org.orgRoles.has('major_lead')
  );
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
  const canEditSemantics = canUserConfigureOntologySemantics(appDb, user);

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
  if (!canUserConfigureOntologySemantics(appDb, user)) {
    return { ok: false, status: 403, error: '仅管理员、院系管理员或专业负责人可配置与审定语义口径' };
  }

  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  const targetScope = scope || perm.allowedMajors[0]?.scope || 'major:280402@2027';
  if (!perm.isUnrestricted && !perm.allowedScopes.includes(targetScope)) {
    return { ok: false, status: 403, error: `无权修改专业空间「${targetScope}」的语义口径` };
  }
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

/**
 * Returns reviewed semantic glossary entries (terms, calculation formulas, redline rules, synonyms)
 * strictly within the current user's permitted major scope(s) for direct Agent prompt grounding.
 */
export function getAuthorizedSemanticGlossaryForAgent(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  query: string,
  opts?: { majorCode?: string; limit?: number; includePending?: boolean }
): {
  scope: string;
  majorName: string;
  items: StoredSemanticOverride[];
} | null {
  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  if (perm.allowedMajors.length === 0) return null;

  const requestedCode = String(opts?.majorCode || '').trim();
  const targetMajor =
    (requestedCode
      ? perm.allowedMajors.find((m) => m.major_code === requestedCode)
      : perm.allowedMajors.find((m) => query.includes(m.major_code) || query.includes(m.major_name))) ||
    perm.allowedMajors[0]!;

  const bundle = loadBundledFiveMajorsSnapshots();
  const rawSnap = bundle.snapshots[targetMajor.scope];
  if (!rawSnap) return null;

  const hydrated = applySemanticOverridesToSnapshot(appDb, user.tenantId, targetMajor.scope, rawSnap);
  const allItems = (Array.isArray(hydrated.semantics) ? hydrated.semantics : []) as StoredSemanticOverride[];
  const eligible = opts?.includePending
    ? allItems
    : allItems.filter((s) => s.review_status === '已审定');

  const qLower = String(query || '').trim().toLowerCase();
  const tokens = qLower
    .replace(/[，、。？！?,.()（）《》「」]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  // Also extract CJK bigrams so natural Chinese sentences without spaces still match terms & formulas
  const cjkBigrams: string[] = [];
  const cjkRuns = qLower.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2 && cjkBigrams.length < 40; i += 1) {
      cjkBigrams.push(run.slice(i, i + 2));
    }
  }

  const scored = eligible.map((item) => {
    const termLower = item.term_name.toLowerCase();
    const hay = `${termLower} ${item.category} ${item.standard_definition} ${item.formula_or_rule || ''} ${(item.synonyms || []).join(' ')} ${item.related_concept}`.toLowerCase();
    let score = item.category === '计算口径' || item.category === '培养规范' ? 2 : 1;
    if (qLower) {
      if (hay.includes(qLower)) score += 16;
      if (termLower.length >= 2 && qLower.includes(termLower)) score += 24;
      for (const syn of item.synonyms || []) {
        const sl = syn.trim().toLowerCase();
        if (sl.length >= 2 && qLower.includes(sl)) score += 22;
      }
    }
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 4;
    }
    for (const bg of cjkBigrams) {
      if (termLower.includes(bg) || (item.formula_or_rule || '').toLowerCase().includes(bg)) {
        score += 2;
      } else if (hay.includes(bg)) {
        score += 1;
      }
    }
    return { item, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const limit = Math.max(1, Math.min(20, opts?.limit ?? 8));
  return {
    scope: targetMajor.scope,
    majorName: `${targetMajor.major_code} ${targetMajor.major_name}`,
    items: scored.slice(0, limit).map((x) => x.item)
  };
}

/**
 * On-demand Agent read-only tool executor (`query_campus_ontology`):
 * Routes through Standalone Ontology Docker when configured, otherwise uses
 * the bundled 5-major snapshots + reviewed semantic overrides, strictly enforcing
 * per-major permissions.
 */
export async function executeAgentCampusOntologyQuery(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  params: {
    action?: 'overview' | 'semantics' | 'entities' | 'instances';
    query?: string;
    conceptKey?: string;
    majorCode?: string;
    limit?: number;
  }
): Promise<string> {
  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  if (perm.allowedMajors.length === 0) {
    return '当前账号暂未分配已开通的专业本体空间（无权读取专业本体与计算口径）。';
  }

  const reqCode = String(params.majorCode || '').trim();
  if (reqCode && !perm.isUnrestricted && !perm.allowedMajors.some((m) => m.major_code === reqCode)) {
    return `权限拦截：当前账号无权查询专业代码「${reqCode}」的本体与语义口径，仅允许查询：${perm.allowedMajors.map((m) => `${m.major_code} ${m.major_name}`).join('、')}。`;
  }

  const q = String(params.query || '').trim();
  const targetMajor =
    (reqCode
      ? perm.allowedMajors.find((m) => m.major_code === reqCode)
      : perm.allowedMajors.find((m) => q.includes(m.major_code) || q.includes(m.major_name))) ||
    perm.allowedMajors[0]!;

  const action = params.action || 'overview';
  const limit = Math.max(1, Math.min(30, Number(params.limit) || 12));

  // Route through live standalone Ontology Docker if configured, else real bundled snapshot
  const ws = await getOntologyWorkspaceSnapshot(appDb, user, targetMajor.scope);
  if (!ws.ok) return `无法读取本体数据：${ws.error}`;
  const snap = ws.snapshot as {
    active_major?: OntologyMajorMeta;
    semantics?: StoredSemanticOverride[];
    concept_skeleton?: { nodes?: Array<{ key: string; domain: string; instance_count: number; summary: string }> };
    tri_color_graph?: {
      nodes?: Array<{ id: string; kind: string; label: string; desc: string; concept_key?: string }>;
      edges?: Array<{ source: string; target: string; label: string }>;
    };
  };

  if (action === 'semantics') {
    const allSem = (snap.semantics || []).filter((s) => s.review_status === '已审定');
    const qLower = q.toLowerCase();
    const matched = qLower
      ? allSem.filter((s) =>
          `${s.term_name} ${s.category} ${s.standard_definition} ${s.formula_or_rule || ''} ${(s.synonyms || []).join(' ')} ${s.related_concept}`
            .toLowerCase()
            .includes(qLower)
        )
      : allSem;
    const picked = (matched.length > 0 ? matched : allSem).slice(0, limit);
    const lines = [
      `## 专业语义口径查询结果（${targetMajor.major_code} ${targetMajor.major_name} · 来源=${ws.gatewayMode}）`,
      `共匹配 ${matched.length} 条已审定口径（展示前 ${picked.length} 条）：`
    ];
    for (const s of picked) {
      lines.push(
        `- **${s.term_name}**（${s.category}｜关联概念：${s.related_concept}）：${s.standard_definition}${
          s.formula_or_rule ? `；【计算公式/约束】${s.formula_or_rule}` : ''
        }${s.synonyms?.length ? `；同义词：${s.synonyms.join('、')}` : ''}`
      );
    }
    return lines.join('\n');
  }

  if (action === 'instances') {
    const conceptKey = String(params.conceptKey || '').trim() || '专业课程';
    const inst = await getOntologyConceptInstances(appDb, user, targetMajor.scope, conceptKey);
    if (!inst.ok) {
      const avail = (snap.concept_skeleton?.nodes || []).map((n) => `${n.key}(${n.instance_count})`).join('、');
      return `${inst.error}。可查概念包括：${avail}`;
    }
    const payload = inst.data as {
      count?: number;
      note?: string;
      columns?: string[];
      rows?: Array<Record<string, unknown>>;
    };
    let rows = payload.rows || [];
    if (q) {
      const ql = q.toLowerCase();
      const filtered = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(ql));
      if (filtered.length > 0) rows = filtered;
    }
    const cols = payload.columns || [];
    const shown = rows.slice(0, limit);
    const lines = [
      `## 本体概念实例明细：${conceptKey}（${targetMajor.major_code} ${targetMajor.major_name}，共 ${payload.count ?? rows.length} 条，展示 ${shown.length} 条）`,
      payload.note ? `说明：${payload.note}` : '',
      cols.length > 0 ? `| ${cols.join(' | ')} |` : '',
      cols.length > 0 ? `| ${cols.map(() => '---').join(' | ')} |` : '',
      ...shown.map((r) => `| ${cols.map((c) => String(r[c] ?? '—').replace(/\|/g, '/').replace(/\r?\n/g, ' ')).join(' | ')} |`)
    ].filter(Boolean);
    return lines.join('\n');
  }

  if (action === 'entities') {
    const nodes = snap.tri_color_graph?.nodes || [];
    const edges = snap.tri_color_graph?.edges || [];
    const ql = q.toLowerCase();
    const matched = ql
      ? nodes.filter((n) => `${n.label} ${n.desc} ${n.concept_key || ''}`.toLowerCase().includes(ql))
      : nodes;
    const picked = (matched.length > 0 ? matched : nodes).slice(0, limit);
    const idSet = new Set(picked.map((n) => n.id));
    const nodeNameById = new Map(nodes.map((n) => [n.id, n.label.replace(/\n/g, '')]));
    const rels = edges.filter((e) => idSet.has(e.source) || idSet.has(e.target)).slice(0, 20);
    const lines = [
      `## 本体图谱对象与关系（${targetMajor.major_code} ${targetMajor.major_name} · 来源=${ws.gatewayMode}）`,
      ...picked.map((n) => `- [${n.kind}/${n.concept_key || '本体'}] **${n.label.replace(/\n/g, '')}**：${n.desc}`),
      rels.length > 0 ? '\n### 关键业务关系' : '',
      ...rels.map((e) => `- ${nodeNameById.get(e.source) || e.source} —${e.label}→ ${nodeNameById.get(e.target) || e.target}`)
    ].filter(Boolean);
    return lines.join('\n');
  }

  // Default: overview
  const concepts = snap.concept_skeleton?.nodes || [];
  const reviewedSemCount = (snap.semantics || []).filter((s) => s.review_status === '已审定').length;
  return [
    `## 专业本体库总览（当前授权专业：${perm.allowedMajors.map((m) => `${m.major_code} ${m.major_name}`).join('、')}）`,
    `当前定位专业：**${targetMajor.major_code} ${targetMajor.major_name}**（依据：${targetMajor.basis}；示范核心课：《${targetMajor.flagship_course}》；数据源：${ws.gatewayMode}）`,
    `- 已审定语义口径与计算公式：**${reviewedSemCount} 条**（可调用 action="semantics" 查询精确公式与红线）`,
    `- 本体核心概念及实例数：${concepts.map((c) => `${c.key}(${c.instance_count})`).join('、')}`,
    '- 如需某类明细全表（如全部专业课程、标杆院校、国家职业编码），可调用 action="instances" 并传入 conceptKey。'
  ].join('\n');
}
