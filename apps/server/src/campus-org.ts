import type {
  AiAuditLogDTO,
  CampusOrgRole,
  CampusResourceGrantDTO,
  CampusResourceType,
  OrgDepartmentDTO,
  OrgMajorDTO,
  OrgMemberDTO,
  ResourceVisibility,
  TokenQuotaPeriod,
  TokenQuotaPolicyDTO,
  TokenQuotaScope,
  TokenUsageLedgerItemDTO,
  UpsertCampusResourceGrantRequest,
  UpsertTokenQuotaPolicyRequest,
  UserDTO
} from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import { newId } from './crypto.js';
import { mirrorCampusDeleteToMysql, mirrorCampusRowToMysql } from './db/mysql-adapter.js';

const VALID_VISIBILITIES = new Set<ResourceVisibility>([
  'private',
  'major_shared',
  'dept_shared',
  'campus_shared'
]);

const VALID_ORG_ROLES = new Set<CampusOrgRole>([
  'campus_admin',
  'dept_admin',
  'major_lead',
  'teacher',
  'student'
]);

const VALID_QUOTA_SCOPES = new Set<TokenQuotaScope>(['campus', 'dept', 'major', 'user']);
const VALID_QUOTA_PERIODS = new Set<TokenQuotaPeriod>(['daily', 'weekly', 'monthly']);
const VALID_RESOURCE_TYPES = new Set<CampusResourceType>(['model', 'skill', 'bot', 'connector', 'kb']);

export function normalizeVisibility(raw?: string | null): ResourceVisibility {
  const v = String(raw || '').trim().toLowerCase() as ResourceVisibility;
  return VALID_VISIBILITIES.has(v) ? v : 'private';
}

export function normalizeOrgRole(raw?: string | null): CampusOrgRole {
  const v = String(raw || '').trim().toLowerCase() as CampusOrgRole;
  return VALID_ORG_ROLES.has(v) ? v : 'teacher';
}

export interface UserOrgContext {
  userId: string;
  tenantId: string;
  role: string;
  primaryDeptId: string | null;
  primaryMajorId: string | null;
  deptIds: Set<string>;
  majorIds: Set<string>;
  adminDeptIds: Set<string>;
  orgRoles: Set<CampusOrgRole>;
}

export function getUserOrgContext(
  appDb: AppDatabase,
  tenantId: string,
  userId: string,
  userRole?: string
): UserOrgContext {
  const uRow = appDb.db
    .prepare('SELECT role, dept_id, major_id FROM users WHERE id = ? AND tenant_id = ?')
    .get(userId, tenantId) as { role?: string; dept_id?: string | null; major_id?: string | null } | undefined;

  const deptIds = new Set<string>();
  const majorIds = new Set<string>();
  const adminDeptIds = new Set<string>();
  const orgRoles = new Set<CampusOrgRole>();
  if (uRow?.dept_id) deptIds.add(uRow.dept_id);
  if (uRow?.major_id) majorIds.add(uRow.major_id);

  const memberRows = appDb.db
    .prepare(
      `SELECT dept_id, major_id, org_role
       FROM org_group_members
       WHERE tenant_id = ? AND user_id = ?`
    )
    .all(tenantId, userId) as Array<{
    dept_id?: string | null;
    major_id?: string | null;
    org_role?: string | null;
  }>;

  for (const m of memberRows) {
    if (m.dept_id) deptIds.add(m.dept_id);
    if (m.major_id) majorIds.add(m.major_id);
    if (m.org_role) {
      const normalized = normalizeOrgRole(m.org_role);
      orgRoles.add(normalized);
      if (normalized === 'dept_admin' && m.dept_id) {
        adminDeptIds.add(m.dept_id);
      }
    }
  }

  return {
    userId,
    tenantId,
    role: userRole || uRow?.role || 'teacher',
    primaryDeptId: uRow?.dept_id || Array.from(deptIds)[0] || null,
    primaryMajorId: uRow?.major_id || Array.from(majorIds)[0] || null,
    deptIds,
    majorIds,
    adminDeptIds,
    orgRoles
  };
}

export interface ScopedResourceRef {
  tenantId: string;
  ownerUserId: string;
  visibility?: string | null;
  deptId?: string | null;
  majorId?: string | null;
}

/**
 * 3-Tier Higher-Ed Resource Access Control:
 * - Admin & Owner always allowed within same tenant;
 * - campus_shared: every active member in the same tenant;
 * - dept_shared: members belonging to the same deptId;
 * - major_shared: members belonging to the same majorId;
 * - private (default): owner or admin only.
 * NOTE: Personal memories (`user_memories`) and `bot_notes` NEVER use this helper and stay strictly private per `user_id`.
 */
export function canUserAccessScopedResource(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  resource: ScopedResourceRef
): boolean {
  if (resource.tenantId !== user.tenantId) return false;
  if (user.role === 'admin') return true;
  if (resource.ownerUserId === user.id) return true;

  const vis = normalizeVisibility(resource.visibility);
  if (vis === 'private') return false;
  if (vis === 'campus_shared') return true;

  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  if (org.orgRoles.has('campus_admin')) return true;
  if (vis === 'dept_shared') {
    return Boolean(resource.deptId && org.deptIds.has(resource.deptId));
  }
  if (vis === 'major_shared') {
    if (resource.deptId && org.adminDeptIds.has(resource.deptId)) return true;
    return Boolean(resource.majorId && org.majorIds.has(resource.majorId));
  }
  return false;
}

export function canUserManageScopedResource(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  resource: ScopedResourceRef
): boolean {
  if (resource.tenantId !== user.tenantId) return false;
  if (user.role === 'admin' || resource.ownerUserId === user.id) return true;
  const vis = normalizeVisibility(resource.visibility);
  if (vis === 'private') return false;
  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  if (org.orgRoles.has('campus_admin')) return true;
  if (resource.deptId && org.adminDeptIds.has(resource.deptId)) return true;
  return false;
}

/**
 * Validates and resolves `(visibility, deptId, majorId)` for resource creation/update.
 * Prevents non-admin users from publishing `campus_shared` resources or spoofing another dept/major's ID.
 */
export function resolveAuthorizedResourceScope(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  input: {
    visibility?: string | null;
    deptId?: string | null;
    majorId?: string | null;
  }
): { ok: true; visibility: ResourceVisibility; deptId: string | null; majorId: string | null } | { ok: false; error: string } {
  const vis = normalizeVisibility(input.visibility);
  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  const isCampusAdmin = user.role === 'admin' || org.orgRoles.has('campus_admin');

  if (vis === 'campus_shared' && !isCampusAdmin) {
    return { ok: false, error: '仅校级管理员可发布全校共享资源' };
  }

  let deptId: string | null =
    input.deptId !== undefined
      ? input.deptId
        ? String(input.deptId).trim()
        : null
      : vis === 'dept_shared' || vis === 'major_shared'
        ? org.primaryDeptId
        : null;
  let majorId: string | null =
    input.majorId !== undefined
      ? input.majorId
        ? String(input.majorId).trim()
        : null
      : vis === 'major_shared'
        ? org.primaryMajorId
        : null;

  if (!isCampusAdmin) {
    if (deptId && !org.deptIds.has(deptId)) {
      return { ok: false, error: '无权指定非本院系的共享范围' };
    }
    if (majorId && !org.majorIds.has(majorId)) {
      return { ok: false, error: '无权指定非本专业的共享范围' };
    }
    if (vis === 'private') {
      deptId = null;
      majorId = null;
    }
  }

  return { ok: true, visibility: vis, deptId, majorId };
}

// ============================================================================
// Organization Hierarchy CRUD (Department -> Major -> Group Members)
// ============================================================================

export function listDepartments(appDb: AppDatabase, tenantId: string): OrgDepartmentDTO[] {
  const rows = appDb.db
    .prepare(
      `SELECT d.*,
              (SELECT COUNT(*) FROM org_majors m WHERE m.tenant_id = d.tenant_id AND m.dept_id = d.id) AS major_count,
              (SELECT COUNT(DISTINCT gm.user_id) FROM org_group_members gm WHERE gm.tenant_id = d.tenant_id AND gm.dept_id = d.id) AS member_count
       FROM org_departments d
       WHERE d.tenant_id = ?
       ORDER BY d.sort_order ASC, d.created_at ASC`
    )
    .all(tenantId) as Array<{
    id: string;
    code: string;
    name: string;
    sort_order: number;
    major_count?: number;
    member_count?: number;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    sortOrder: Number(r.sort_order ?? 0),
    majorCount: Number(r.major_count ?? 0),
    memberCount: Number(r.member_count ?? 0),
    createdAt: r.created_at
  }));
}

export function upsertDepartment(
  appDb: AppDatabase,
  tenantId: string,
  input: { code: string; name: string; sortOrder?: number }
): OrgDepartmentDTO {
  const code = String(input.code || '').trim().slice(0, 64);
  const name = String(input.name || '').trim().slice(0, 128);
  if (!code || !name) throw new Error('院系编码与院系名称不能为空');

  const existing = appDb.db
    .prepare('SELECT * FROM org_departments WHERE tenant_id = ? AND code = ?')
    .get(tenantId, code) as { id: string; sort_order: number; created_at: string } | undefined;

  const sortOrder = Number.isFinite(input.sortOrder) ? Number(input.sortOrder) : existing?.sort_order ?? 0;
  if (existing) {
    appDb.db
      .prepare('UPDATE org_departments SET name = ?, sort_order = ? WHERE id = ?')
      .run(name, sortOrder, existing.id);
    mirrorCampusRowToMysql(appDb.mysqlPool, 'org_departments', {
      id: existing.id,
      tenant_id: tenantId,
      code,
      name,
      sort_order: sortOrder,
      created_at: existing.created_at
    });
    return { id: existing.id, code, name, sortOrder, createdAt: existing.created_at };
  }

  const id = newId('dept');
  const now = new Date().toISOString();
  appDb.db
    .prepare(
      `INSERT INTO org_departments (id, tenant_id, code, name, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(id, tenantId, code, name, sortOrder, now);
  mirrorCampusRowToMysql(appDb.mysqlPool, 'org_departments', {
    id,
    tenant_id: tenantId,
    code,
    name,
    sort_order: sortOrder,
    created_at: now
  });
  return { id, code, name, sortOrder, majorCount: 0, memberCount: 0, createdAt: now };
}

export function listMajors(appDb: AppDatabase, tenantId: string, deptId?: string): OrgMajorDTO[] {
  const rows = (
    deptId
      ? appDb.db
          .prepare(
            `SELECT m.*, d.name AS dept_name,
                    (SELECT COUNT(DISTINCT gm.user_id) FROM org_group_members gm WHERE gm.tenant_id = m.tenant_id AND gm.major_id = m.id) AS member_count
             FROM org_majors m
             LEFT JOIN org_departments d ON d.id = m.dept_id
             WHERE m.tenant_id = ? AND m.dept_id = ?
             ORDER BY m.code ASC`
          )
          .all(tenantId, deptId)
      : appDb.db
          .prepare(
            `SELECT m.*, d.name AS dept_name,
                    (SELECT COUNT(DISTINCT gm.user_id) FROM org_group_members gm WHERE gm.tenant_id = m.tenant_id AND gm.major_id = m.id) AS member_count
             FROM org_majors m
             LEFT JOIN org_departments d ON d.id = m.dept_id
             WHERE m.tenant_id = ?
             ORDER BY m.code ASC`
          )
          .all(tenantId)
  ) as Array<{
    id: string;
    dept_id: string;
    dept_name?: string;
    code: string;
    name: string;
    degree_level: string;
    member_count?: number;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    deptId: r.dept_id,
    deptName: r.dept_name || '',
    code: r.code,
    name: r.name,
    degreeLevel: r.degree_level || '职业本科',
    memberCount: Number(r.member_count ?? 0),
    createdAt: r.created_at
  }));
}

export function upsertMajor(
  appDb: AppDatabase,
  tenantId: string,
  input: { deptId: string; code: string; name: string; degreeLevel?: string }
): OrgMajorDTO {
  const deptId = String(input.deptId || '').trim();
  const code = String(input.code || '').trim().slice(0, 64);
  const name = String(input.name || '').trim().slice(0, 128);
  const degreeLevel = String(input.degreeLevel || '职业本科').trim().slice(0, 64) || '职业本科';
  if (!deptId || !code || !name) throw new Error('所属院系、专业代码与专业名称不能为空');

  const dept = appDb.db
    .prepare('SELECT id, name FROM org_departments WHERE id = ? AND tenant_id = ?')
    .get(deptId, tenantId) as { id: string; name: string } | undefined;
  if (!dept) throw new Error('指定的所属院系不存在');

  const existing = appDb.db
    .prepare('SELECT * FROM org_majors WHERE tenant_id = ? AND code = ?')
    .get(tenantId, code) as { id: string; created_at: string } | undefined;

  if (existing) {
    appDb.db
      .prepare('UPDATE org_majors SET dept_id = ?, name = ?, degree_level = ? WHERE id = ?')
      .run(deptId, name, degreeLevel, existing.id);
    mirrorCampusRowToMysql(appDb.mysqlPool, 'org_majors', {
      id: existing.id,
      tenant_id: tenantId,
      dept_id: deptId,
      code,
      name,
      degree_level: degreeLevel,
      created_at: existing.created_at
    });
    return { id: existing.id, deptId, deptName: dept.name, code, name, degreeLevel, createdAt: existing.created_at };
  }

  const id = newId('maj');
  const now = new Date().toISOString();
  appDb.db
    .prepare(
      `INSERT INTO org_majors (id, tenant_id, dept_id, code, name, degree_level, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, tenantId, deptId, code, name, degreeLevel, now);
  mirrorCampusRowToMysql(appDb.mysqlPool, 'org_majors', {
    id,
    tenant_id: tenantId,
    dept_id: deptId,
    code,
    name,
    degree_level: degreeLevel,
    created_at: now
  });
  return { id, deptId, deptName: dept.name, code, name, degreeLevel, memberCount: 0, createdAt: now };
}

export function listOrgMembers(
  appDb: AppDatabase,
  tenantId: string,
  filters?: { deptId?: string; majorId?: string }
): OrgMemberDTO[] {
  const clauses = ['gm.tenant_id = ?'];
  const params: Array<string> = [tenantId];
  if (filters?.deptId) {
    clauses.push('gm.dept_id = ?');
    params.push(filters.deptId);
  }
  if (filters?.majorId) {
    clauses.push('gm.major_id = ?');
    params.push(filters.majorId);
  }
  const rows = appDb.db
    .prepare(
      `SELECT gm.*, u.username, u.display_name, d.name AS dept_name, m.name AS major_name
       FROM org_group_members gm
       LEFT JOIN users u ON u.id = gm.user_id
       LEFT JOIN org_departments d ON d.id = gm.dept_id
       LEFT JOIN org_majors m ON m.id = gm.major_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY gm.created_at DESC`
    )
    .all(...params) as Array<{
    id: string;
    user_id: string;
    username?: string;
    display_name?: string;
    dept_id: string | null;
    dept_name?: string;
    major_id: string | null;
    major_name?: string;
    org_role: string;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    username: r.username || '',
    displayName: r.display_name || '',
    deptId: r.dept_id || null,
    deptName: r.dept_name || '',
    majorId: r.major_id || null,
    majorName: r.major_name || '',
    orgRole: normalizeOrgRole(r.org_role),
    createdAt: r.created_at
  }));
}

export function upsertOrgMember(
  appDb: AppDatabase,
  tenantId: string,
  input: { userId: string; deptId?: string | null; majorId?: string | null; orgRole?: string }
): OrgMemberDTO {
  const userId = String(input.userId || '').trim();
  if (!userId) throw new Error('必须指定成员 userId');
  const deptId = input.deptId ? String(input.deptId).trim() : null;
  const majorId = input.majorId ? String(input.majorId).trim() : null;
  const orgRole = normalizeOrgRole(input.orgRole);

  const existing = appDb.db
    .prepare(
      `SELECT id, created_at FROM org_group_members
       WHERE tenant_id = ? AND user_id = ? AND COALESCE(dept_id, '') = COALESCE(?, '') AND COALESCE(major_id, '') = COALESCE(?, '')
       LIMIT 1`
    )
    .get(tenantId, userId, deptId, majorId) as { id: string; created_at: string } | undefined;

  const now = new Date().toISOString();
  let id: string;
  let createdAt: string;
  if (existing) {
    id = existing.id;
    createdAt = existing.created_at;
    appDb.db.prepare('UPDATE org_group_members SET org_role = ? WHERE id = ?').run(orgRole, id);
  } else {
    id = newId('orgm');
    createdAt = now;
    appDb.db
      .prepare(
        `INSERT INTO org_group_members (id, tenant_id, user_id, dept_id, major_id, org_role, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, tenantId, userId, deptId, majorId, orgRole, createdAt);
  }

  // Keep user's primary dept_id / major_id synced for fast task & ledger attribution
  if (deptId || majorId) {
    appDb.db
      .prepare(
        `UPDATE users
         SET dept_id = COALESCE(?, dept_id), major_id = COALESCE(?, major_id)
         WHERE id = ? AND tenant_id = ?`
      )
      .run(deptId, majorId, userId, tenantId);

    const syncedUser = appDb.db
      .prepare(
        `SELECT id, tenant_id, username, display_name, password_hash, role, auth_source,
                disabled, allowed_expert_ids_json, dept_id, major_id, external_user_id, created_at
         FROM users
         WHERE id = ? AND tenant_id = ?
         LIMIT 1`
      )
      .get(userId, tenantId) as
      | {
          id: string;
          tenant_id: string;
          username: string;
          display_name: string;
          password_hash: string;
          role: string;
          auth_source: string;
          disabled?: number | null;
          allowed_expert_ids_json?: string | null;
          dept_id?: string | null;
          major_id?: string | null;
          external_user_id?: string | null;
          created_at: string;
        }
      | undefined;
    if (syncedUser) {
      mirrorCampusRowToMysql(appDb.mysqlPool, 'users', {
        id: syncedUser.id,
        tenant_id: syncedUser.tenant_id,
        username: syncedUser.username,
        display_name: syncedUser.display_name,
        password_hash: syncedUser.password_hash,
        role: syncedUser.role || 'teacher',
        auth_source: syncedUser.auth_source || 'local',
        disabled: Number(syncedUser.disabled ?? 0),
        allowed_expert_ids_json: syncedUser.allowed_expert_ids_json ?? null,
        dept_id: syncedUser.dept_id ?? null,
        major_id: syncedUser.major_id ?? null,
        external_user_id: syncedUser.external_user_id ?? null,
        created_at: syncedUser.created_at
      });
    }
  }

  mirrorCampusRowToMysql(appDb.mysqlPool, 'org_group_members', {
    id,
    tenant_id: tenantId,
    user_id: userId,
    dept_id: deptId,
    major_id: majorId,
    org_role: orgRole,
    created_at: createdAt
  });

  return { id, userId, deptId, majorId, orgRole, createdAt };
}

// ============================================================================
// Token Quota Governance & Usage Ledger (Monkey AI Shared Pool Pattern)
// ============================================================================

export function computePeriodStartIso(period: TokenQuotaPeriod, now = new Date()): string {
  const d = new Date(now.getTime());
  if (period === 'daily') {
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }
  if (period === 'weekly') {
    const day = d.getUTCDay();
    const diff = day === 0 ? 6 : day - 1;
    d.setUTCDate(d.getUTCDate() - diff);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }
  d.setUTCDate(1);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

export function estimateTokenCostCny(model: string, promptTokens: number, completionTokens: number): number {
  const low = String(model || '').toLowerCase();
  // Conservative blended CNY per 1M tokens reference rates
  let inputRate = 1.5;
  let outputRate = 4.0;
  if (/flash|mini|haiku|lite|qwen.*7b|qwen.*14b/.test(low)) {
    inputRate = 0.5;
    outputRate = 1.5;
  } else if (/opus|pro|gpt-5|claude-4|sonnet|gemini-.*neon/.test(low)) {
    inputRate = 12.0;
    outputRate = 36.0;
  }
  const cny = (promptTokens * inputRate + completionTokens * outputRate) / 1_000_000;
  return Math.round(cny * 10000) / 10000;
}

export function getPeriodUsedTokens(
  appDb: AppDatabase,
  tenantId: string,
  scopeType: TokenQuotaScope,
  scopeId: string,
  period: TokenQuotaPeriod
): number {
  const sinceIso = computePeriodStartIso(period);
  if (scopeType === 'campus') {
    const row = appDb.db
      .prepare(
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND created_at >= ?'
      )
      .get(tenantId, sinceIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }
  if (scopeType === 'dept') {
    const row = appDb.db
      .prepare(
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND dept_id = ? AND created_at >= ?'
      )
      .get(tenantId, scopeId, sinceIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }
  if (scopeType === 'major') {
    const row = appDb.db
      .prepare(
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND major_id = ? AND created_at >= ?'
      )
      .get(tenantId, scopeId, sinceIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }
  const row = appDb.db
    .prepare(
      'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND user_id = ? AND created_at >= ?'
    )
    .get(tenantId, scopeId, sinceIso) as { total?: number } | undefined;
  return Number(row?.total ?? 0);
}

export interface TokenQuotaCheckResult {
  allowed: boolean;
  reason?: string;
  violatedScope?: TokenQuotaScope;
  usedTokens?: number;
  limitTokens?: number;
  period?: TokenQuotaPeriod;
  reservationId?: string;
}

export interface TokenQuotaReservationResult extends TokenQuotaCheckResult {
  reservationId?: string;
  reservedTokens?: number;
}

const MAX_TOKEN_LIMIT_CAP = 1_000_000_000_000; // 1T tokens ceiling to prevent SQLite int64 overflow
const DEFAULT_QUOTA_RESERVE_TOKENS = Math.max(
  0,
  Number(process.env.TELO_QUOTA_RESERVE_TOKENS || '2000') || 2000
);
const reservationDbRegistry = new Map<string, AppDatabase>();

function runSqliteImmediateTx<T>(db: AppDatabase['db'], fn: () => T): T {
  let started = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    started = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/within a transaction/i.test(msg)) throw err;
  }
  try {
    const result = fn();
    if (started) db.exec('COMMIT');
    return result;
  } catch (err) {
    if (started) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error
      }
    }
    throw err;
  }
}

export function getPeriodActiveReservedTokens(
  appDb: AppDatabase,
  tenantId: string,
  scopeType: TokenQuotaScope,
  scopeId: string,
  nowIso = new Date().toISOString()
): number {
  if (scopeType === 'campus') {
    const row = appDb.db
      .prepare(
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND status = 'active' AND expires_at >= ?"
      )
      .get(tenantId, nowIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }
  if (scopeType === 'dept') {
    const row = appDb.db
      .prepare(
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND dept_id = ? AND status = 'active' AND expires_at >= ?"
      )
      .get(tenantId, scopeId, nowIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }
  if (scopeType === 'major') {
    const row = appDb.db
      .prepare(
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND major_id = ? AND status = 'active' AND expires_at >= ?"
      )
      .get(tenantId, scopeId, nowIso) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }
  const row = appDb.db
    .prepare(
      "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND user_id = ? AND status = 'active' AND expires_at >= ?"
    )
    .get(tenantId, scopeId, nowIso) as { total?: number } | undefined;
  return Number(row?.total ?? 0);
}

export function checkTokenQuotaForUser(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>
): TokenQuotaCheckResult {
  const policies = appDb.db
    .prepare(
      `SELECT * FROM token_quota_policies
       WHERE tenant_id = ? AND enabled = 1 AND token_limit > 0`
    )
    .all(user.tenantId) as Array<{
    id: string;
    scope_type: TokenQuotaScope;
    scope_id: string;
    period: TokenQuotaPeriod;
    token_limit: number;
  }>;

  if (policies.length === 0) return { allowed: true };

  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  const nowIso = new Date().toISOString();
  const scopeLabelMap: Record<TokenQuotaScope, string> = {
    campus: '全校公共额度池',
    dept: '所属院系额度池',
    major: '所属专业额度池',
    user: '个人 Token 额度'
  };
  const periodLabelMap: Record<TokenQuotaPeriod, string> = {
    daily: '今日',
    weekly: '本周',
    monthly: '本月'
  };

  for (const p of policies) {
    const matches =
      p.scope_type === 'campus' ||
      (p.scope_type === 'user' && p.scope_id === user.id) ||
      (p.scope_type === 'dept' && org.deptIds.has(p.scope_id)) ||
      (p.scope_type === 'major' && org.majorIds.has(p.scope_id));
    if (!matches) continue;

    const limit = Number(p.token_limit);
    const settled = getPeriodUsedTokens(appDb, user.tenantId, p.scope_type, p.scope_id, p.period);
    const activeReserved = getPeriodActiveReservedTokens(appDb, user.tenantId, p.scope_type, p.scope_id, nowIso);
    const effectiveUsed = settled + activeReserved;
    if (effectiveUsed >= limit) {
      return {
        allowed: false,
        violatedScope: p.scope_type,
        usedTokens: effectiveUsed,
        limitTokens: limit,
        period: p.period,
        reason: `${scopeLabelMap[p.scope_type]}${periodLabelMap[p.period]}额度已用尽（已用 ${settled.toLocaleString()}${activeReserved > 0 ? ` + 在途预占 ${activeReserved.toLocaleString()}` : ''} / 上限 ${limit.toLocaleString()} Tokens），请联系管理员扩容或等待下周期自动刷新。`
      };
    }
  }

  return { allowed: true };
}

/**
 * Atomic quota check + in-flight token reservation backed by `token_quota_reservations`
 * (SQLite `BEGIN IMMEDIATE` + MySQL write-through mirror) to defeat concurrent burst bypasses.
 * Callers MUST settle via `settleTokenQuotaReservation` or release via `releaseTokenQuotaReservation` in `finally`.
 */
export function tryReserveTokenQuotaForUser(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  estimatedReserveTokens?: number
): TokenQuotaReservationResult {
  return reserveTokenQuotaForUser(appDb, user, {
    ...(estimatedReserveTokens !== undefined ? { estimatedTokens: estimatedReserveTokens } : {}),
    clampToRemaining: true,
    source: 'inflight_guard'
  });
}

/**
 * Concurrency-safe atomic quota check & reservation (SQLite `BEGIN IMMEDIATE`).
 * Prevents burst concurrent requests from all passing the quota check before any
 * request finishes and books its actual token usage.
 */
export function reserveTokenQuotaForUser(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  opts?: {
    estimatedTokens?: number;
    clampToRemaining?: boolean;
    deptId?: string | null;
    majorId?: string | null;
    taskId?: string | null;
    source?: string;
    ttlMs?: number;
  }
): TokenQuotaReservationResult {
  const ttlMs = Math.max(5_000, Math.min(3_600_000, opts?.ttlMs ?? 300_000));
  const scopeLabelMap: Record<TokenQuotaScope, string> = {
    campus: '全校公共额度池',
    dept: '所属院系额度池',
    major: '所属专业额度池',
    user: '个人 Token 额度'
  };
  const periodLabelMap: Record<TokenQuotaPeriod, string> = {
    daily: '今日',
    weekly: '本周',
    monthly: '本月'
  };

  let createdMirrorRow: Record<string, string | number | null> | null = null;
  const result = runSqliteImmediateTx<TokenQuotaReservationResult>(appDb.db, () => {
    const policies = appDb.db
      .prepare(
        `SELECT id, scope_type, scope_id, period, token_limit
         FROM token_quota_policies
         WHERE tenant_id = ? AND enabled = 1 AND token_limit > 0
         ORDER BY id ASC`
      )
      .all(user.tenantId) as Array<{
      id: string;
      scope_type: TokenQuotaScope;
      scope_id: string;
      period: TokenQuotaPeriod;
      token_limit: number;
    }>;

    if (policies.length === 0) {
      return { allowed: true, reservedTokens: 0 };
    }

    const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
    if (opts?.deptId) org.deptIds.add(opts.deptId);
    if (opts?.majorId) org.majorIds.add(opts.majorId);

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAtIso = new Date(now.getTime() + ttlMs).toISOString();

    appDb.db
      .prepare(
        `UPDATE token_quota_reservations
         SET status = 'expired'
         WHERE tenant_id = ? AND status = 'active' AND expires_at < ?`
      )
      .run(user.tenantId, nowIso);

    const matched = policies.filter(
      (p) =>
        p.scope_type === 'campus' ||
        (p.scope_type === 'user' && p.scope_id === user.id) ||
        (p.scope_type === 'dept' && org.deptIds.has(p.scope_id)) ||
        (p.scope_type === 'major' && org.majorIds.has(p.scope_id))
    );

    if (matched.length === 0) {
      return { allowed: true, reservedTokens: 0 };
    }

    const explicitEstimate =
      opts?.estimatedTokens !== undefined && Number.isFinite(opts.estimatedTokens)
        ? Math.max(0, Math.floor(opts.estimatedTokens))
        : null;
    const strictExplicit = explicitEstimate !== null && !opts?.clampToRemaining;
    let minRemaining = Number.POSITIVE_INFINITY;

    for (const p of matched) {
      const limit = Number(p.token_limit);
      const settled = getPeriodUsedTokens(appDb, user.tenantId, p.scope_type, p.scope_id, p.period);
      const activeReserved = getPeriodActiveReservedTokens(appDb, user.tenantId, p.scope_type, p.scope_id, nowIso);
      const effectiveUsed = settled + activeReserved;
      const remaining = limit - effectiveUsed;
      if (remaining < minRemaining) minRemaining = remaining;

      const exceeds =
        effectiveUsed >= limit ||
        (strictExplicit && explicitEstimate! > 0 && effectiveUsed + explicitEstimate! > limit);
      if (exceeds) {
        return {
          allowed: false,
          violatedScope: p.scope_type,
          usedTokens: effectiveUsed,
          limitTokens: limit,
          period: p.period,
          reason: `${scopeLabelMap[p.scope_type]}${periodLabelMap[p.period]}额度已用尽（已用/预占 ${effectiveUsed.toLocaleString()} / 上限 ${limit.toLocaleString()} Tokens），请联系管理员扩容或等待下周期自动刷新。`
        };
      }
    }

    const desiredReserve = explicitEstimate !== null ? explicitEstimate : DEFAULT_QUOTA_RESERVE_TOKENS;
    const reserveTokens = strictExplicit
      ? explicitEstimate!
      : desiredReserve > 0
        ? Math.min(desiredReserve, Math.max(1, Math.floor(minRemaining)))
        : 0;

    const reservationId = newId('qres');
    const deptId = opts?.deptId ?? org.primaryDeptId;
    const majorId = opts?.majorId ?? org.primaryMajorId;
    const source = opts?.source || 'api_task';

    appDb.db
      .prepare(
        `INSERT INTO token_quota_reservations (
          id, tenant_id, user_id, dept_id, major_id, task_id, source,
          reserved_tokens, status, created_at, expires_at, settled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`
      )
      .run(
        reservationId,
        user.tenantId,
        user.id,
        deptId,
        majorId,
        opts?.taskId ?? null,
        source,
        reserveTokens,
        nowIso,
        expiresAtIso
      );

    createdMirrorRow = {
      id: reservationId,
      tenant_id: user.tenantId,
      user_id: user.id,
      dept_id: deptId,
      major_id: majorId,
      task_id: opts?.taskId ?? null,
      source,
      reserved_tokens: reserveTokens,
      status: 'active',
      created_at: nowIso,
      expires_at: expiresAtIso,
      settled_at: null
    };

    return {
      allowed: true,
      reservationId,
      reservedTokens: reserveTokens
    };
  });

  if (result.allowed && result.reservationId) {
    if (reservationDbRegistry.size > 10_000) {
      const oldestKey = reservationDbRegistry.keys().next().value;
      if (oldestKey) reservationDbRegistry.delete(oldestKey);
    }
    reservationDbRegistry.set(result.reservationId, appDb);
  }
  if (createdMirrorRow) {
    mirrorCampusRowToMysql(appDb.mysqlPool, 'token_quota_reservations', createdMirrorRow);
  }
  return result;
}

const MAX_LEDGER_TOKENS_PER_ENTRY = 1_000_000_000;

function clampLedgerTokenCount(value: unknown): number {
  const raw = Number(value);
  return Number.isFinite(raw) ? Math.max(0, Math.min(MAX_LEDGER_TOKENS_PER_ENTRY, Math.floor(raw))) : 0;
}

/**
 * Atomically settles a quota reservation and books actual token usage into `token_usage_ledger`.
 * Idempotent: calling twice with the same `reservationId` will NOT double-charge.
 */
export function settleTokenQuotaReservation(
  appDb: AppDatabase,
  reservationId: string | null | undefined,
  input: {
    tenantId: string;
    userId: string;
    deptId?: string | null;
    majorId?: string | null;
    taskId?: string | null;
    runId?: string | null;
    source: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
  }
): TokenUsageLedgerItemDTO {
  if (!reservationId) {
    return recordTokenUsageLedger(appDb, input);
  }

  const promptTokens = clampLedgerTokenCount(input.promptTokens);
  const completionTokens = clampLedgerTokenCount(input.completionTokens);
  const totalTokens = promptTokens + completionTokens;
  const estimatedCostCny = estimateTokenCostCny(input.model, promptTokens, completionTokens);
  const now = new Date().toISOString();

  let resvMirrorRow: Record<string, string | number | null> | null = null;
  let ledgerMirrorRow: Record<string, string | number | null> | null = null;

  const ledger = runSqliteImmediateTx<TokenUsageLedgerItemDTO>(appDb.db, () => {
    const resv = appDb.db
      .prepare('SELECT * FROM token_quota_reservations WHERE id = ?')
      .get(reservationId) as
      | {
          id: string;
          tenant_id: string;
          user_id: string;
          dept_id: string | null;
          major_id: string | null;
          task_id: string | null;
          source: string;
          reserved_tokens: number;
          status: string;
          created_at: string;
          expires_at: string;
          settled_at: string | null;
        }
      | undefined;

    const deterministicLedgerId = `led_${reservationId}`;
    if (resv && resv.status === 'settled') {
      const existing = appDb.db
        .prepare('SELECT * FROM token_usage_ledger WHERE id = ? LIMIT 1')
        .get(deterministicLedgerId) as
        | {
            id: string;
            user_id: string;
            dept_id: string | null;
            major_id: string | null;
            task_id: string | null;
            run_id: string | null;
            source: string;
            model: string;
            prompt_tokens: number;
            completion_tokens: number;
            total_tokens: number;
            estimated_cost_cny: number;
            created_at: string;
          }
        | undefined;
      if (existing) {
        return {
          id: existing.id,
          userId: existing.user_id,
          deptId: existing.dept_id,
          majorId: existing.major_id,
          taskId: existing.task_id,
          runId: existing.run_id,
          source: existing.source,
          model: existing.model,
          promptTokens: Number(existing.prompt_tokens),
          completionTokens: Number(existing.completion_tokens),
          totalTokens: Number(existing.total_tokens),
          estimatedCostCny: Number(existing.estimated_cost_cny),
          createdAt: existing.created_at
        };
      }
    }

    if (resv) {
      appDb.db
        .prepare("UPDATE token_quota_reservations SET status = 'settled', settled_at = ? WHERE id = ?")
        .run(now, reservationId);
      resvMirrorRow = {
        id: resv.id,
        tenant_id: resv.tenant_id,
        user_id: resv.user_id,
        dept_id: resv.dept_id,
        major_id: resv.major_id,
        task_id: resv.task_id,
        source: resv.source,
        reserved_tokens: resv.reserved_tokens,
        status: 'settled',
        created_at: resv.created_at,
        expires_at: resv.expires_at,
        settled_at: now
      };
    }

    const org = getUserOrgContext(appDb, input.tenantId, input.userId);
    const deptId = input.deptId ?? resv?.dept_id ?? org.primaryDeptId;
    const majorId = input.majorId ?? resv?.major_id ?? org.primaryMajorId;
    const id = resv ? deterministicLedgerId : newId('led');

    appDb.db
      .prepare(
        `INSERT OR IGNORE INTO token_usage_ledger (
          id, tenant_id, user_id, dept_id, major_id, task_id, run_id,
          source, model, prompt_tokens, completion_tokens, total_tokens, estimated_cost_cny, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.tenantId,
        input.userId,
        deptId,
        majorId,
        input.taskId ?? resv?.task_id ?? null,
        input.runId ?? null,
        input.source || 'api_task',
        input.model || '',
        promptTokens,
        completionTokens,
        totalTokens,
        estimatedCostCny,
        now
      );

    ledgerMirrorRow = {
      id,
      tenant_id: input.tenantId,
      user_id: input.userId,
      dept_id: deptId,
      major_id: majorId,
      task_id: input.taskId ?? resv?.task_id ?? null,
      run_id: input.runId ?? null,
      source: input.source || 'api_task',
      model: input.model || '',
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      estimated_cost_cny: estimatedCostCny,
      created_at: now
    };

    return {
      id,
      userId: input.userId,
      deptId,
      majorId,
      taskId: input.taskId ?? resv?.task_id ?? null,
      runId: input.runId ?? null,
      source: input.source || 'api_task',
      model: input.model || '',
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCostCny,
      createdAt: now
    };
  });

  if (resvMirrorRow) {
    mirrorCampusRowToMysql(appDb.mysqlPool, 'token_quota_reservations', resvMirrorRow);
  }
  reservationDbRegistry.delete(reservationId);
  if (ledgerMirrorRow) {
    mirrorCampusRowToMysql(appDb.mysqlPool, 'token_usage_ledger', ledgerMirrorRow);
  }
  return ledger;
}

export function releaseTokenQuotaReservation(
  appDb: AppDatabase,
  reservationId: string | null | undefined
): boolean;
export function releaseTokenQuotaReservation(
  reservationId: string | null | undefined
): boolean;
export function releaseTokenQuotaReservation(
  appDbOrReservationId: AppDatabase | string | null | undefined,
  maybeReservationId?: string | null | undefined
): boolean {
  let appDb: AppDatabase | undefined;
  let reservationId: string | null | undefined;
  if (typeof appDbOrReservationId === 'string' || appDbOrReservationId == null) {
    reservationId = appDbOrReservationId ?? undefined;
    appDb = reservationId ? reservationDbRegistry.get(reservationId) : undefined;
  } else {
    appDb = appDbOrReservationId;
    reservationId = maybeReservationId;
  }
  if (!reservationId) return false;
  reservationDbRegistry.delete(reservationId);
  if (!appDb) return false;
  try {
    const now = new Date().toISOString();
    const row = appDb.db
      .prepare("SELECT * FROM token_quota_reservations WHERE id = ? AND status = 'active'")
      .get(reservationId) as Record<string, string | number | null> | undefined;
    if (!row) return false;
    appDb.db
      .prepare("UPDATE token_quota_reservations SET status = 'released', settled_at = ? WHERE id = ? AND status = 'active'")
      .run(now, reservationId);
    mirrorCampusRowToMysql(appDb.mysqlPool, 'token_quota_reservations', {
      ...row,
      status: 'released',
      settled_at: now
    });
    return true;
  } catch {
    return false;
  }
}

export function deleteDepartmentRecord(appDb: AppDatabase, tenantId: string, id: string): void {
  appDb.db.prepare('DELETE FROM org_departments WHERE id = ? AND tenant_id = ?').run(id, tenantId);
  mirrorCampusDeleteToMysql(appDb.mysqlPool, 'org_departments', id, tenantId);
}

export function deleteMajorRecord(appDb: AppDatabase, tenantId: string, id: string): void {
  appDb.db.prepare('DELETE FROM org_majors WHERE id = ? AND tenant_id = ?').run(id, tenantId);
  mirrorCampusDeleteToMysql(appDb.mysqlPool, 'org_majors', id, tenantId);
}

export function deleteOrgMemberRecord(appDb: AppDatabase, tenantId: string, id: string): boolean {
  const existing = appDb.db
    .prepare('SELECT id, user_id FROM org_group_members WHERE id = ? AND tenant_id = ? LIMIT 1')
    .get(id, tenantId) as { id: string; user_id: string } | undefined;
  if (!existing) return false;
  appDb.db.prepare('DELETE FROM org_group_members WHERE id = ? AND tenant_id = ?').run(id, tenantId);
  mirrorCampusDeleteToMysql(appDb.mysqlPool, 'org_group_members', id, tenantId);

  // Re-sync user's primary dept_id / major_id from any remaining memberships (or clear to null)
  const remaining = appDb.db
    .prepare(
      `SELECT dept_id, major_id FROM org_group_members
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(tenantId, existing.user_id) as { dept_id?: string | null; major_id?: string | null } | undefined;
  appDb.db
    .prepare('UPDATE users SET dept_id = ?, major_id = ? WHERE id = ? AND tenant_id = ?')
    .run(remaining?.dept_id ?? null, remaining?.major_id ?? null, existing.user_id, tenantId);
  const syncedUser = appDb.db
    .prepare(
      `SELECT id, tenant_id, username, display_name, password_hash, role, auth_source,
              disabled, allowed_expert_ids_json, dept_id, major_id, external_user_id, created_at
       FROM users
       WHERE id = ? AND tenant_id = ?
       LIMIT 1`
    )
    .get(existing.user_id, tenantId) as
    | {
        id: string;
        tenant_id: string;
        username: string;
        display_name: string;
        password_hash: string;
        role: string;
        auth_source: string;
        disabled?: number | null;
        allowed_expert_ids_json?: string | null;
        dept_id?: string | null;
        major_id?: string | null;
        external_user_id?: string | null;
        created_at: string;
      }
    | undefined;
  if (syncedUser) {
    mirrorCampusRowToMysql(appDb.mysqlPool, 'users', {
      id: syncedUser.id,
      tenant_id: syncedUser.tenant_id,
      username: syncedUser.username,
      display_name: syncedUser.display_name,
      password_hash: syncedUser.password_hash,
      role: syncedUser.role || 'teacher',
      auth_source: syncedUser.auth_source || 'local',
      disabled: Number(syncedUser.disabled ?? 0),
      allowed_expert_ids_json: syncedUser.allowed_expert_ids_json ?? null,
      dept_id: syncedUser.dept_id ?? null,
      major_id: syncedUser.major_id ?? null,
      external_user_id: syncedUser.external_user_id ?? null,
      created_at: syncedUser.created_at
    });
  }
  return true;
}

export function deleteTokenQuotaPolicyRecord(appDb: AppDatabase, tenantId: string, id: string): void {
  appDb.db.prepare('DELETE FROM token_quota_policies WHERE id = ? AND tenant_id = ?').run(id, tenantId);
  mirrorCampusDeleteToMysql(appDb.mysqlPool, 'token_quota_policies', id, tenantId);
}

export function deleteCampusResourceGrantRecord(appDb: AppDatabase, tenantId: string, id: string): void {
  appDb.db.prepare('DELETE FROM campus_resource_grants WHERE id = ? AND tenant_id = ?').run(id, tenantId);
  mirrorCampusDeleteToMysql(appDb.mysqlPool, 'campus_resource_grants', id, tenantId);
}

export function listTokenQuotaPolicies(appDb: AppDatabase, tenantId: string): TokenQuotaPolicyDTO[] {
  const rows = appDb.db
    .prepare('SELECT * FROM token_quota_policies WHERE tenant_id = ? ORDER BY scope_type ASC, updated_at DESC')
    .all(tenantId) as Array<{
    id: string;
    scope_type: TokenQuotaScope;
    scope_id: string;
    period: TokenQuotaPeriod;
    token_limit: number;
    warn_ratio: number;
    enabled: number;
    updated_by: string;
    updated_at: string;
  }>;

  const deptNames = new Map(
    (appDb.db.prepare('SELECT id, name FROM org_departments WHERE tenant_id = ?').all(tenantId) as Array<{ id: string; name: string }>).map(
      (r) => [r.id, r.name]
    )
  );
  const majorNames = new Map(
    (appDb.db.prepare('SELECT id, name FROM org_majors WHERE tenant_id = ?').all(tenantId) as Array<{ id: string; name: string }>).map(
      (r) => [r.id, r.name]
    )
  );
  const userNames = new Map(
    (appDb.db.prepare('SELECT id, display_name FROM users WHERE tenant_id = ?').all(tenantId) as Array<{ id: string; display_name: string }>).map(
      (r) => [r.id, r.display_name]
    )
  );

  return rows.map((r) => {
    const scopeLabel =
      r.scope_type === 'campus'
        ? '全校公共额度池'
        : r.scope_type === 'dept'
          ? deptNames.get(r.scope_id) || r.scope_id
          : r.scope_type === 'major'
            ? majorNames.get(r.scope_id) || r.scope_id
            : userNames.get(r.scope_id) || r.scope_id;
    return {
      id: r.id,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      scopeLabel,
      period: r.period,
      tokenLimit: Number(r.token_limit),
      warnRatio: Number(r.warn_ratio ?? 0.8),
      enabled: Boolean(r.enabled),
      usedTokens: getPeriodUsedTokens(appDb, tenantId, r.scope_type, r.scope_id, r.period),
      updatedBy: r.updated_by || '',
      updatedAt: r.updated_at
    };
  });
}

export function upsertTokenQuotaPolicy(
  appDb: AppDatabase,
  tenantId: string,
  actorName: string,
  input: UpsertTokenQuotaPolicyRequest
): TokenQuotaPolicyDTO {
  if (!VALID_QUOTA_SCOPES.has(input.scopeType)) {
    throw new Error('无效的额度作用域 scopeType，仅支持 campus / dept / major / user');
  }
  if (!VALID_QUOTA_PERIODS.has(input.period)) {
    throw new Error('无效的额度刷新周期 period，仅支持 daily / weekly / monthly');
  }
  const scopeType = input.scopeType;
  const scopeId = scopeType === 'campus' ? 'all' : String(input.scopeId || '').trim();
  if (!scopeId) throw new Error('请指定额度策略适用对象 ID');
  const period = input.period;
  const rawLimit = Number(input.tokenLimit);
  if (!Number.isFinite(rawLimit) || rawLimit < 0 || rawLimit > MAX_TOKEN_LIMIT_CAP) {
    throw new Error(`tokenLimit 必须为 0 至 ${MAX_TOKEN_LIMIT_CAP.toLocaleString()} 之间的有效数值`);
  }
  const tokenLimit = Math.floor(rawLimit);
  const rawWarn = input.warnRatio === undefined ? 0.8 : Number(input.warnRatio);
  if (!Number.isFinite(rawWarn) || rawWarn < 0.1 || rawWarn > 1) {
    throw new Error('warnRatio 必须为 0.1 至 1.0 之间的有效数值');
  }
  const warnRatio = rawWarn;
  const enabled = input.enabled !== false ? 1 : 0;
  const safeActorName = String(actorName || '').trim().slice(0, 64);
  const now = new Date().toISOString();

  const existing = appDb.db
    .prepare(
      `SELECT id FROM token_quota_policies
       WHERE tenant_id = ? AND scope_type = ? AND scope_id = ? AND period = ?`
    )
    .get(tenantId, scopeType, scopeId, period) as { id: string } | undefined;

  const id = existing?.id || newId('qpol');
  if (existing) {
    appDb.db
      .prepare(
        `UPDATE token_quota_policies
         SET token_limit = ?, warn_ratio = ?, enabled = ?, updated_by = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(tokenLimit, warnRatio, enabled, safeActorName, now, id);
  } else {
    appDb.db
      .prepare(
        `INSERT INTO token_quota_policies (id, tenant_id, scope_type, scope_id, period, token_limit, warn_ratio, enabled, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, tenantId, scopeType, scopeId, period, tokenLimit, warnRatio, enabled, safeActorName, now);
  }

  mirrorCampusRowToMysql(appDb.mysqlPool, 'token_quota_policies', {
    id,
    tenant_id: tenantId,
    scope_type: scopeType,
    scope_id: scopeId,
    period,
    token_limit: tokenLimit,
    warn_ratio: warnRatio,
    enabled,
    updated_by: safeActorName,
    updated_at: now
  });

  return {
    id,
    scopeType,
    scopeId,
    period,
    tokenLimit,
    warnRatio,
    enabled: Boolean(enabled),
    usedTokens: getPeriodUsedTokens(appDb, tenantId, scopeType, scopeId, period),
    updatedBy: safeActorName,
    updatedAt: now
  };
}

export function recordTokenUsageLedger(
  appDb: AppDatabase,
  input: {
    tenantId: string;
    userId: string;
    deptId?: string | null;
    majorId?: string | null;
    taskId?: string | null;
    runId?: string | null;
    source: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
  }
): TokenUsageLedgerItemDTO {
  const promptTokens = clampLedgerTokenCount(input.promptTokens);
  const completionTokens = clampLedgerTokenCount(input.completionTokens);
  const totalTokens = promptTokens + completionTokens;
  const org = getUserOrgContext(appDb, input.tenantId, input.userId);
  const deptId = input.deptId ?? org.primaryDeptId;
  const majorId = input.majorId ?? org.primaryMajorId;
  const estimatedCostCny = estimateTokenCostCny(input.model, promptTokens, completionTokens);
  const id = newId('led');
  const now = new Date().toISOString();

  appDb.db
    .prepare(
      `INSERT INTO token_usage_ledger (
        id, tenant_id, user_id, dept_id, major_id, task_id, run_id,
        source, model, prompt_tokens, completion_tokens, total_tokens, estimated_cost_cny, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.tenantId,
      input.userId,
      deptId,
      majorId,
      input.taskId ?? null,
      input.runId ?? null,
      input.source || 'api_task',
      input.model || '',
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCostCny,
      now
    );

  mirrorCampusRowToMysql(appDb.mysqlPool, 'token_usage_ledger', {
    id,
    tenant_id: input.tenantId,
    user_id: input.userId,
    dept_id: deptId,
    major_id: majorId,
    task_id: input.taskId ?? null,
    run_id: input.runId ?? null,
    source: input.source || 'api_task',
    model: input.model || '',
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    estimated_cost_cny: estimatedCostCny,
    created_at: now
  });

  return {
    id,
    userId: input.userId,
    deptId,
    majorId,
    taskId: input.taskId ?? null,
    runId: input.runId ?? null,
    source: input.source || 'api_task',
    model: input.model || '',
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostCny,
    createdAt: now
  };
}

export function listTokenUsageLedger(
  appDb: AppDatabase,
  tenantId: string,
  opts?: { deptId?: string; userId?: string; limit?: number }
): TokenUsageLedgerItemDTO[] {
  const rawLimit = Number(opts?.limit ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
  const clauses = ['l.tenant_id = ?'];
  const params: Array<string | number> = [tenantId];
  if (opts?.deptId) {
    clauses.push('l.dept_id = ?');
    params.push(opts.deptId);
  }
  if (opts?.userId) {
    clauses.push('l.user_id = ?');
    params.push(opts.userId);
  }
  params.push(limit);

  const rows = appDb.db
    .prepare(
      `SELECT l.*, u.username, u.display_name, d.name AS dept_name
       FROM token_usage_ledger l
       LEFT JOIN users u ON u.id = l.user_id
       LEFT JOIN org_departments d ON d.id = l.dept_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY l.created_at DESC
       LIMIT ?`
    )
    .all(...params) as Array<{
    id: string;
    user_id: string;
    username?: string;
    display_name?: string;
    dept_id: string | null;
    dept_name?: string;
    major_id: string | null;
    task_id: string | null;
    run_id: string | null;
    source: string;
    model: string;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    estimated_cost_cny: number;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    username: r.username || '',
    displayName: r.display_name || '',
    deptId: r.dept_id || null,
    deptName: r.dept_name || '',
    majorId: r.major_id || null,
    taskId: r.task_id || null,
    runId: r.run_id || null,
    source: r.source,
    model: r.model,
    promptTokens: Number(r.prompt_tokens ?? 0),
    completionTokens: Number(r.completion_tokens ?? 0),
    totalTokens: Number(r.total_tokens ?? 0),
    estimatedCostCny: Number(r.estimated_cost_cny ?? 0),
    createdAt: r.created_at
  }));
}

// ============================================================================
// Unified Campus Resource Distribution (Models / Skills / Bots / Connectors / KBs)
// ============================================================================

export function listCampusResourceGrants(
  appDb: AppDatabase,
  tenantId: string,
  resourceType?: CampusResourceType
): CampusResourceGrantDTO[] {
  const rows = (
    resourceType
      ? appDb.db
          .prepare(
            'SELECT * FROM campus_resource_grants WHERE tenant_id = ? AND resource_type = ? ORDER BY updated_at DESC'
          )
          .all(tenantId, resourceType)
      : appDb.db
          .prepare('SELECT * FROM campus_resource_grants WHERE tenant_id = ? ORDER BY updated_at DESC')
          .all(tenantId)
  ) as Array<{
    id: string;
    resource_type: CampusResourceType;
    resource_id: string;
    resource_name: string;
    scope_type: TokenQuotaScope;
    scope_id: string;
    enabled: number;
    updated_by: string;
    updated_at: string;
  }>;

  const deptNames = new Map(
    (appDb.db.prepare('SELECT id, name FROM org_departments WHERE tenant_id = ?').all(tenantId) as Array<{ id: string; name: string }>).map(
      (r) => [r.id, r.name]
    )
  );
  const majorNames = new Map(
    (appDb.db.prepare('SELECT id, name FROM org_majors WHERE tenant_id = ?').all(tenantId) as Array<{ id: string; name: string }>).map(
      (r) => [r.id, r.name]
    )
  );

  return rows.map((r) => ({
    id: r.id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    resourceName: r.resource_name,
    scopeType: r.scope_type,
    scopeId: r.scope_id,
    scopeLabel:
      r.scope_type === 'campus'
        ? '全校'
        : r.scope_type === 'dept'
          ? deptNames.get(r.scope_id) || r.scope_id
          : r.scope_type === 'major'
            ? majorNames.get(r.scope_id) || r.scope_id
            : r.scope_id,
    enabled: Boolean(r.enabled),
    updatedBy: r.updated_by || '',
    updatedAt: r.updated_at
  }));
}

export function upsertCampusResourceGrant(
  appDb: AppDatabase,
  tenantId: string,
  actorName: string,
  input: UpsertCampusResourceGrantRequest
): CampusResourceGrantDTO {
  if (!VALID_RESOURCE_TYPES.has(input.resourceType)) {
    throw new Error('不支持的资源分发类型');
  }
  const resourceId = String(input.resourceId || '').trim().slice(0, 128);
  const resourceName = String(input.resourceName || resourceId).trim().slice(0, 191);
  const scopeType = VALID_QUOTA_SCOPES.has(input.scopeType) ? input.scopeType : 'campus';
  const scopeId = scopeType === 'campus' ? 'all' : String(input.scopeId || '').trim();
  if (!resourceId || !scopeId) throw new Error('资源 ID 与分发目标不能为空');

  const enabled = input.enabled !== false ? 1 : 0;
  const safeActorName = String(actorName || '').trim().slice(0, 64);
  const now = new Date().toISOString();
  const existing = appDb.db
    .prepare(
      `SELECT id FROM campus_resource_grants
       WHERE tenant_id = ? AND resource_type = ? AND resource_id = ? AND scope_type = ? AND scope_id = ?`
    )
    .get(tenantId, input.resourceType, resourceId, scopeType, scopeId) as { id: string } | undefined;

  const id = existing?.id || newId('rgr');
  if (existing) {
    appDb.db
      .prepare(
        `UPDATE campus_resource_grants
         SET resource_name = ?, enabled = ?, updated_by = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(resourceName, enabled, safeActorName, now, id);
  } else {
    appDb.db
      .prepare(
        `INSERT INTO campus_resource_grants (
          id, tenant_id, resource_type, resource_id, resource_name, scope_type, scope_id, enabled, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, tenantId, input.resourceType, resourceId, resourceName, scopeType, scopeId, enabled, safeActorName, now);
  }

  mirrorCampusRowToMysql(appDb.mysqlPool, 'campus_resource_grants', {
    id,
    tenant_id: tenantId,
    resource_type: input.resourceType,
    resource_id: resourceId,
    resource_name: resourceName,
    scope_type: scopeType,
    scope_id: scopeId,
    enabled,
    updated_by: safeActorName,
    updated_at: now
  });

  return {
    id,
    resourceType: input.resourceType,
    resourceId,
    resourceName,
    scopeType,
    scopeId,
    enabled: Boolean(enabled),
    updatedBy: safeActorName,
    updatedAt: now
  };
}

/**
 * Runtime enforcement for Monkey AI-style Campus Asset Distribution (`campus_resource_grants`):
 * - Campus admin always has access;
 * - If no distribution policy is configured for `(resourceType, resourceId)`, defaults to allowed (zero-config compatible);
 * - Once one or more grants are configured for a resource, non-admin users must match at least one enabled grant
 *   (campus / user's deptIds / user's majorIds / userId).
 */
export function isCampusResourceAuthorizedForUser(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  resourceType: CampusResourceType,
  resourceId: string
): boolean {
  if (user.role === 'admin') return true;
  const raw = String(resourceId || '').trim();
  if (!raw) return true;
  const alt = raw.startsWith('sk-') ? raw.slice(3) : `sk-${raw}`;

  const rows = appDb.db
    .prepare(
      `SELECT scope_type, scope_id, enabled
       FROM campus_resource_grants
       WHERE tenant_id = ? AND resource_type = ? AND (resource_id = ? OR resource_id = ?)`
    )
    .all(user.tenantId, resourceType, raw, alt) as Array<{
    scope_type: TokenQuotaScope;
    scope_id: string;
    enabled: number;
  }>;

  if (rows.length === 0) return true;

  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  return rows.some((r) => {
    if (!r.enabled) return false;
    if (r.scope_type === 'campus') return true;
    if (r.scope_type === 'user') return r.scope_id === user.id;
    if (r.scope_type === 'dept') return org.deptIds.has(r.scope_id);
    if (r.scope_type === 'major') return org.majorIds.has(r.scope_id);
    return false;
  });
}

// ============================================================================
// AI Audit Log
// ============================================================================

export function recordAiAuditLog(
  appDb: AppDatabase,
  input: {
    tenantId: string;
    userId: string;
    deptId?: string | null;
    majorId?: string | null;
    actorName: string;
    action: string;
    targetType?: string;
    targetId?: string;
    status?: string;
    summary: string;
    meta?: Record<string, unknown>;
  }
): AiAuditLogDTO {
  const id = newId('aud');
  const now = new Date().toISOString();
  const metaJson = input.meta ? JSON.stringify(input.meta) : null;
  appDb.db
    .prepare(
      `INSERT INTO ai_audit_logs (
        id, tenant_id, user_id, dept_id, major_id, actor_name, action, target_type, target_id, status, summary, meta_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.tenantId,
      input.userId,
      input.deptId ?? null,
      input.majorId ?? null,
      input.actorName || '',
      input.action,
      input.targetType || '',
      input.targetId || '',
      input.status || 'ok',
      input.summary.slice(0, 600),
      metaJson,
      now
    );

  mirrorCampusRowToMysql(appDb.mysqlPool, 'ai_audit_logs', {
    id,
    tenant_id: input.tenantId,
    user_id: input.userId,
    dept_id: input.deptId ?? null,
    major_id: input.majorId ?? null,
    actor_name: input.actorName || '',
    action: input.action,
    target_type: input.targetType || '',
    target_id: input.targetId || '',
    status: input.status || 'ok',
    summary: input.summary.slice(0, 600),
    meta_json: metaJson,
    created_at: now
  });

  return {
    id,
    userId: input.userId,
    deptId: input.deptId ?? null,
    majorId: input.majorId ?? null,
    actorName: input.actorName || '',
    action: input.action,
    targetType: input.targetType || '',
    targetId: input.targetId || '',
    status: input.status || 'ok',
    summary: input.summary.slice(0, 600),
    createdAt: now
  };
}

export function listAiAuditLogs(
  appDb: AppDatabase,
  tenantId: string,
  opts?: { action?: string; deptId?: string; limit?: number }
): AiAuditLogDTO[] {
  const rawLimit = Number(opts?.limit ?? 60);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 60;
  const clauses = ['tenant_id = ?'];
  const params: Array<string | number> = [tenantId];
  if (opts?.action) {
    clauses.push('action = ?');
    params.push(opts.action);
  }
  if (opts?.deptId) {
    clauses.push('dept_id = ?');
    params.push(opts.deptId);
  }
  params.push(limit);

  const rows = appDb.db
    .prepare(
      `SELECT id, user_id, dept_id, major_id, actor_name, action, target_type, target_id, status, summary, created_at
       FROM ai_audit_logs
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(...params) as Array<{
    id: string;
    user_id: string;
    dept_id: string | null;
    major_id: string | null;
    actor_name: string;
    action: string;
    target_type: string;
    target_id: string;
    status: string;
    summary: string;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    deptId: r.dept_id || null,
    majorId: r.major_id || null,
    actorName: r.actor_name,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    status: r.status,
    summary: r.summary,
    createdAt: r.created_at
  }));
}
