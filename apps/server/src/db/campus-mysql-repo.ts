import type { DatabaseSync } from 'node:sqlite';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type {
  AiAuditLogDTO,
  CampusOrgRole,
  CampusResourceGrantDTO,
  CampusResourceType,
  CampusTaskArtifactDTO,
  CampusTaskDTO,
  CampusTaskLogDTO,
  CampusTaskStatus,
  OrgDepartmentDTO,
  OrgMajorDTO,
  OrgMemberDTO,
  TokenQuotaPeriod,
  TokenQuotaPolicyDTO,
  TokenQuotaScope,
  TokenUsageLedgerItemDTO,
  UpsertCampusResourceGrantRequest,
  UpsertTokenQuotaPolicyRequest
} from '@teachcub/shared';
import { newId } from '../crypto.js';
import type { CampusMysqlPool, MysqlParam } from './mysql-adapter.js';

export type MysqlModelTier = 'fast' | 'default' | 'strong';

export interface MysqlUserOrgContext {
  userId: string;
  tenantId: string;
  role: string;
  primaryDeptId: string | null;
  primaryMajorId: string | null;
  deptIds: Set<string>;
  majorIds: Set<string>;
  orgRoles: Set<CampusOrgRole>;
}

export interface MysqlQuotaReservationResult {
  allowed: boolean;
  reservationId?: string;
  reservedTokens?: number;
  reason?: string;
  violatedScope?: TokenQuotaScope;
  usedTokens?: number;
  limitTokens?: number;
  period?: TokenQuotaPeriod;
}

export interface MysqlQuotaSettlementResult {
  alreadySettled: boolean;
  ledger: TokenUsageLedgerItemDTO;
}

export interface MysqlProjectRow {
  id: string;
  tenant_id: string;
  user_id: string;
  group_id?: string | null;
  name: string;
  description: string;
  is_bot_workspace?: number;
  owner_bot_id?: string | null;
  local_path?: string | null;
  pinned?: number;
  visibility?: string;
  dept_id?: string | null;
  major_id?: string | null;
  created_at: string;
}

export interface MysqlProjectHandoffRow {
  project_id: string;
  tenant_id: string;
  user_id: string;
  visibility?: string;
  dept_id?: string | null;
  major_id?: string | null;
  content: string;
  updated_at: string;
}

export interface MysqlChatSessionRow {
  id: string;
  tenant_id: string;
  user_id: string;
  project_id?: string | null;
  title: string;
  mode?: string;
  permission?: string;
  model?: string;
  thinking_level?: string;
  selected_kb_ids_json?: string;
  selected_expert_id?: string | null;
  pinned?: number;
  archived?: number;
  created_at: string;
  updated_at: string;
}

export interface MysqlChatMessageRow {
  id: string;
  tenant_id: string;
  user_id: string;
  session_id: string;
  role: string;
  content: string;
  thinking?: string;
  model?: string;
  token_stats_json?: string;
  tool_events_json?: string;
  wiki_notices_json?: string | null;
  attachments_json?: string | null;
  created_at: string;
}

export interface MysqlTaskCreateInput {
  id?: string;
  tenantId: string;
  userId: string;
  deptId?: string | null;
  majorId?: string | null;
  projectId?: string | null;
  botSlug?: string;
  skillSlug?: string;
  title: string;
  prompt: string;
  inputContext?: Record<string, unknown>;
  modelTier?: MysqlModelTier;
  callbackUrl?: string;
  sessionId?: string | null;
}

export interface TableReconciliationDiff {
  table: string;
  sqliteCount: number;
  mysqlCount: number;
  missingInMysqlIds: string[];
  missingInSqliteIds: string[];
  repairedInMysql: number;
  inSync: boolean;
}

export interface CampusReconciliationReport {
  checkedAt: string;
  inSync: boolean;
  tables: TableReconciliationDiff[];
  sqliteLedgerTokens: number;
  mysqlLedgerTokens: number;
  ledgerTokenDelta: number;
}

const VALID_ORG_ROLES = new Set<CampusOrgRole>(['campus_admin', 'dept_admin', 'major_lead', 'teacher', 'student']);
const VALID_QUOTA_SCOPES = new Set<TokenQuotaScope>(['campus', 'dept', 'major', 'user']);
const VALID_QUOTA_PERIODS = new Set<TokenQuotaPeriod>(['daily', 'weekly', 'monthly']);
const VALID_RESOURCE_TYPES = new Set<CampusResourceType>(['model', 'skill', 'bot', 'connector', 'kb']);

export const DEFAULT_RECONCILE_TABLES = [
  'tenants',
  'users',
  'org_departments',
  'org_majors',
  'org_group_members',
  'token_quota_policies',
  'token_usage_ledger',
  'campus_resource_grants',
  'ai_audit_logs',
  'campus_tasks',
  'campus_task_logs',
  'projects',
  'project_handoffs',
  'chat_sessions',
  'knowledge_bases',
  'kb_files',
  'mcp_connectors',
  'bots'
] as const;

const TABLE_PK_MAP: Record<string, string> = {
  project_handoffs: 'project_id',
  user_settings: 'user_id',
  tenant_governance: 'tenant_id',
  kb_access_grants: 'kb_id',
  delegation_steps: 'step_id',
  sso_consumed_tokens: 'replay_key'
};

export function clampMysqlLimit(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(1, Math.min(max, Math.floor(n))) : fallback;
}

function normalizeOrgRole(raw?: string | null): CampusOrgRole {
  const v = String(raw || '').trim().toLowerCase() as CampusOrgRole;
  return VALID_ORG_ROLES.has(v) ? v : 'teacher';
}

function computePeriodStartIso(period: TokenQuotaPeriod, now = new Date()): string {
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

function estimateTokenCostCny(model: string, promptTokens: number, completionTokens: number): number {
  const low = String(model || '').toLowerCase();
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

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface RawTaskRow extends RowDataPacket {
  id: string;
  tenant_id: string;
  user_id: string;
  dept_id: string | null;
  major_id: string | null;
  project_id: string | null;
  bot_slug: string;
  skill_slug: string;
  title: string;
  prompt: string;
  input_context_json: string;
  model_tier: string;
  model_used: string;
  status: string;
  current_phase: string;
  step_count: number;
  elapsed_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  artifacts_json: string;
  pending_clarification_json: string | null;
  pending_approval_json: string | null;
  result_summary: string;
  result_content: string;
  error_message: string;
  callback_url: string;
  session_id: string | null;
  run_id: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

function mapRawTaskRow(row: RawTaskRow, logs?: CampusTaskLogDTO[]): CampusTaskDTO {
  const promptTokens = Number(row.prompt_tokens ?? 0);
  const completionTokens = Number(row.completion_tokens ?? 0);
  return {
    taskId: row.id,
    userId: row.user_id,
    deptId: row.dept_id || null,
    majorId: row.major_id || null,
    projectId: row.project_id || null,
    botSlug: row.bot_slug,
    skillSlug: row.skill_slug || '',
    title: row.title,
    prompt: row.prompt,
    modelTier: (row.model_tier === 'fast' || row.model_tier === 'strong' ? row.model_tier : 'default') as MysqlModelTier,
    modelUsed: row.model_used || '',
    status: row.status as CampusTaskStatus,
    currentPhase: row.current_phase || '',
    stepCount: Number(row.step_count ?? 0),
    elapsedMs: Number(row.elapsed_ms ?? 0),
    tokenStats: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens
    },
    artifacts: safeParseJson<CampusTaskArtifactDTO[]>(row.artifacts_json, []),
    pendingClarification: safeParseJson(row.pending_clarification_json, null),
    pendingApproval: safeParseJson(row.pending_approval_json, null),
    resultSummary: row.result_summary || '',
    resultContent: row.result_content || '',
    errorMessage: row.error_message || '',
    sessionId: row.session_id || null,
    runId: row.run_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at || null,
    ...(logs ? { logs } : {})
  };
}

const DEFAULT_RESERVE_TOKENS = Math.max(
  0,
  Number(process.env.TELO_QUOTA_RESERVE_TOKENS || '256') || 256
);

/**
 * Decoupled fully-async MySQL 8.0+ / Dameng repository layer for Telo-Campus.
 * Covers org hierarchy, concurrency-safe quota & ledger transactions, audit logs,
 * open tasks & logs, core projects/sessions, and SQLite <-> MySQL data reconciliation.
 */
export class CampusMysqlRepository {
  constructor(private readonly mysqlPool: CampusMysqlPool) {}

  // ==========================================================================
  // Organization Hierarchy
  // ==========================================================================

  async getUserOrgContext(
    tenantId: string,
    userId: string,
    userRole?: string,
    conn?: PoolConnection
  ): Promise<MysqlUserOrgContext> {
    const exec = conn ?? this.mysqlPool.pool;
    const [uRows] = await exec.execute<RowDataPacket[]>(
      'SELECT role, dept_id, major_id FROM users WHERE id = ? AND tenant_id = ? LIMIT 1',
      [userId, tenantId]
    );
    const uRow = uRows[0] as { role?: string; dept_id?: string | null; major_id?: string | null } | undefined;

    const deptIds = new Set<string>();
    const majorIds = new Set<string>();
    const orgRoles = new Set<CampusOrgRole>();
    if (uRow?.dept_id) deptIds.add(uRow.dept_id);
    if (uRow?.major_id) majorIds.add(uRow.major_id);

    const [mRows] = await exec.execute<RowDataPacket[]>(
      'SELECT dept_id, major_id, org_role FROM org_group_members WHERE tenant_id = ? AND user_id = ?',
      [tenantId, userId]
    );
    for (const m of mRows as Array<{ dept_id?: string | null; major_id?: string | null; org_role?: string | null }>) {
      if (m.dept_id) deptIds.add(m.dept_id);
      if (m.major_id) majorIds.add(m.major_id);
      if (m.org_role) orgRoles.add(normalizeOrgRole(m.org_role));
    }

    return {
      userId,
      tenantId,
      role: userRole || uRow?.role || 'teacher',
      primaryDeptId: uRow?.dept_id || Array.from(deptIds)[0] || null,
      primaryMajorId: uRow?.major_id || Array.from(majorIds)[0] || null,
      deptIds,
      majorIds,
      orgRoles
    };
  }

  async listDepartments(tenantId: string): Promise<OrgDepartmentDTO[]> {
    const rows = await this.mysqlPool.query<{
      id: string;
      code: string;
      name: string;
      sort_order: number;
      major_count: number;
      member_count: number;
      created_at: string;
    }>(
      `SELECT d.id, d.code, d.name, d.sort_order, d.created_at,
              (SELECT COUNT(*) FROM org_majors m WHERE m.tenant_id = d.tenant_id AND m.dept_id = d.id) AS major_count,
              (SELECT COUNT(DISTINCT gm.user_id) FROM org_group_members gm WHERE gm.tenant_id = d.tenant_id AND gm.dept_id = d.id) AS member_count
       FROM org_departments d
       WHERE d.tenant_id = ?
       ORDER BY d.sort_order ASC, d.created_at ASC`,
      [tenantId]
    );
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

  async upsertDepartment(
    tenantId: string,
    input: { id?: string; code: string; name: string; sortOrder?: number }
  ): Promise<OrgDepartmentDTO> {
    const code = String(input.code || '').trim().slice(0, 64);
    const name = String(input.name || '').trim().slice(0, 128);
    if (!code || !name) throw new Error('院系编码与院系名称不能为空');

    return this.mysqlPool.withTransaction(async (conn) => {
      const [existingRows] = await conn.execute<RowDataPacket[]>(
        'SELECT id, sort_order, created_at FROM org_departments WHERE tenant_id = ? AND code = ? FOR UPDATE',
        [tenantId, code]
      );
      const existing = existingRows[0] as { id: string; sort_order: number; created_at: string } | undefined;
      const sortOrder = Number.isFinite(input.sortOrder) ? Number(input.sortOrder) : existing?.sort_order ?? 0;
      if (existing) {
        await conn.execute('UPDATE org_departments SET name = ?, sort_order = ? WHERE id = ?', [
          name,
          sortOrder,
          existing.id
        ]);
        return { id: existing.id, code, name, sortOrder, createdAt: existing.created_at };
      }
      const id = input.id || newId('dept');
      const now = new Date().toISOString();
      await conn.execute(
        'INSERT INTO org_departments (id, tenant_id, code, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, tenantId, code, name, sortOrder, now]
      );
      return { id, code, name, sortOrder, majorCount: 0, memberCount: 0, createdAt: now };
    });
  }

  async deleteDepartment(tenantId: string, id: string): Promise<number> {
    return this.mysqlPool.deleteById('org_departments', id, tenantId);
  }

  async listMajors(tenantId: string, deptId?: string): Promise<OrgMajorDTO[]> {
    const sql = deptId
      ? `SELECT m.*, d.name AS dept_name,
                (SELECT COUNT(DISTINCT gm.user_id) FROM org_group_members gm WHERE gm.tenant_id = m.tenant_id AND gm.major_id = m.id) AS member_count
         FROM org_majors m
         LEFT JOIN org_departments d ON d.id = m.dept_id
         WHERE m.tenant_id = ? AND m.dept_id = ?
         ORDER BY m.code ASC`
      : `SELECT m.*, d.name AS dept_name,
                (SELECT COUNT(DISTINCT gm.user_id) FROM org_group_members gm WHERE gm.tenant_id = m.tenant_id AND gm.major_id = m.id) AS member_count
         FROM org_majors m
         LEFT JOIN org_departments d ON d.id = m.dept_id
         WHERE m.tenant_id = ?
         ORDER BY m.code ASC`;
    const rows = await this.mysqlPool.query<{
      id: string;
      dept_id: string;
      dept_name?: string;
      code: string;
      name: string;
      degree_level: string;
      member_count?: number;
      created_at: string;
    }>(sql, deptId ? [tenantId, deptId] : [tenantId]);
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

  async upsertMajor(
    tenantId: string,
    input: { id?: string; deptId: string; code: string; name: string; degreeLevel?: string }
  ): Promise<OrgMajorDTO> {
    const deptId = String(input.deptId || '').trim();
    const code = String(input.code || '').trim().slice(0, 64);
    const name = String(input.name || '').trim().slice(0, 128);
    const degreeLevel = String(input.degreeLevel || '职业本科').trim().slice(0, 64) || '职业本科';
    if (!deptId || !code || !name) throw new Error('所属院系、专业代码与专业名称不能为空');

    return this.mysqlPool.withTransaction(async (conn) => {
      const [deptRows] = await conn.execute<RowDataPacket[]>(
        'SELECT id, name FROM org_departments WHERE id = ? AND tenant_id = ? LIMIT 1',
        [deptId, tenantId]
      );
      const dept = deptRows[0] as { id: string; name: string } | undefined;
      if (!dept) throw new Error('指定的所属院系不存在');

      const [existingRows] = await conn.execute<RowDataPacket[]>(
        'SELECT id, created_at FROM org_majors WHERE tenant_id = ? AND code = ? FOR UPDATE',
        [tenantId, code]
      );
      const existing = existingRows[0] as { id: string; created_at: string } | undefined;
      if (existing) {
        await conn.execute('UPDATE org_majors SET dept_id = ?, name = ?, degree_level = ? WHERE id = ?', [
          deptId,
          name,
          degreeLevel,
          existing.id
        ]);
        return { id: existing.id, deptId, deptName: dept.name, code, name, degreeLevel, createdAt: existing.created_at };
      }

      const id = input.id || newId('maj');
      const now = new Date().toISOString();
      await conn.execute(
        'INSERT INTO org_majors (id, tenant_id, dept_id, code, name, degree_level, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, tenantId, deptId, code, name, degreeLevel, now]
      );
      return { id, deptId, deptName: dept.name, code, name, degreeLevel, memberCount: 0, createdAt: now };
    });
  }

  async deleteMajor(tenantId: string, id: string): Promise<number> {
    return this.mysqlPool.deleteById('org_majors', id, tenantId);
  }

  async listOrgMembers(
    tenantId: string,
    filters?: { deptId?: string; majorId?: string }
  ): Promise<OrgMemberDTO[]> {
    const clauses = ['gm.tenant_id = ?'];
    const params: MysqlParam[] = [tenantId];
    if (filters?.deptId) {
      clauses.push('gm.dept_id = ?');
      params.push(filters.deptId);
    }
    if (filters?.majorId) {
      clauses.push('gm.major_id = ?');
      params.push(filters.majorId);
    }
    const rows = await this.mysqlPool.query<{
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
    }>(
      `SELECT gm.*, u.username, u.display_name, d.name AS dept_name, m.name AS major_name
       FROM org_group_members gm
       LEFT JOIN users u ON u.id = gm.user_id
       LEFT JOIN org_departments d ON d.id = gm.dept_id
       LEFT JOIN org_majors m ON m.id = gm.major_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY gm.created_at DESC`,
      params
    );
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

  async upsertOrgMember(
    tenantId: string,
    input: { id?: string; userId: string; deptId?: string | null; majorId?: string | null; orgRole?: string }
  ): Promise<OrgMemberDTO> {
    const userId = String(input.userId || '').trim();
    if (!userId) throw new Error('必须指定成员 userId');
    const deptId = input.deptId ? String(input.deptId).trim() : null;
    const majorId = input.majorId ? String(input.majorId).trim() : null;
    const orgRole = normalizeOrgRole(input.orgRole);

    return this.mysqlPool.withTransaction(async (conn) => {
      const [existingRows] = await conn.execute<RowDataPacket[]>(
        `SELECT id, created_at FROM org_group_members
         WHERE tenant_id = ? AND user_id = ? AND COALESCE(dept_id, '') = COALESCE(?, '') AND COALESCE(major_id, '') = COALESCE(?, '')
         LIMIT 1 FOR UPDATE`,
        [tenantId, userId, deptId, majorId]
      );
      const existing = existingRows[0] as { id: string; created_at: string } | undefined;
      const now = new Date().toISOString();
      let id: string;
      let createdAt: string;
      if (existing) {
        id = existing.id;
        createdAt = existing.created_at;
        await conn.execute('UPDATE org_group_members SET org_role = ? WHERE id = ?', [orgRole, id]);
      } else {
        id = input.id || newId('orgm');
        createdAt = now;
        await conn.execute(
          `INSERT INTO org_group_members (id, tenant_id, user_id, dept_id, major_id, org_role, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, tenantId, userId, deptId, majorId, orgRole, createdAt]
        );
      }

      if (deptId || majorId) {
        await conn.execute(
          `UPDATE users
           SET dept_id = COALESCE(?, dept_id), major_id = COALESCE(?, major_id)
           WHERE id = ? AND tenant_id = ?`,
          [deptId, majorId, userId, tenantId]
        );
      }
      return { id, userId, deptId, majorId, orgRole, createdAt };
    });
  }

  // ==========================================================================
  // Token Quota Policies, Atomic Reservation & Ledger Consistency
  // ==========================================================================

  private async queryScopedUsedTokens(
    conn: PoolConnection | CampusMysqlPool['pool'],
    tenantId: string,
    scopeType: TokenQuotaScope,
    scopeId: string,
    sinceIso: string
  ): Promise<number> {
    let sql: string;
    let params: MysqlParam[];
    if (scopeType === 'campus') {
      sql = 'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND created_at >= ?';
      params = [tenantId, sinceIso];
    } else if (scopeType === 'dept') {
      sql =
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND dept_id = ? AND created_at >= ?';
      params = [tenantId, scopeId, sinceIso];
    } else if (scopeType === 'major') {
      sql =
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND major_id = ? AND created_at >= ?';
      params = [tenantId, scopeId, sinceIso];
    } else {
      sql =
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND user_id = ? AND created_at >= ?';
      params = [tenantId, scopeId, sinceIso];
    }
    const [rows] = await conn.execute<RowDataPacket[]>(sql, params);
    return Number((rows[0] as { total?: number } | undefined)?.total ?? 0);
  }

  private async queryScopedActiveReservations(
    conn: PoolConnection | CampusMysqlPool['pool'],
    tenantId: string,
    scopeType: TokenQuotaScope,
    scopeId: string,
    nowIso: string
  ): Promise<number> {
    let sql: string;
    let params: MysqlParam[];
    if (scopeType === 'campus') {
      sql =
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND status = 'active' AND expires_at >= ?";
      params = [tenantId, nowIso];
    } else if (scopeType === 'dept') {
      sql =
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND dept_id = ? AND status = 'active' AND expires_at >= ?";
      params = [tenantId, scopeId, nowIso];
    } else if (scopeType === 'major') {
      sql =
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND major_id = ? AND status = 'active' AND expires_at >= ?";
      params = [tenantId, scopeId, nowIso];
    } else {
      sql =
        "SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_quota_reservations WHERE tenant_id = ? AND user_id = ? AND status = 'active' AND expires_at >= ?";
      params = [tenantId, scopeId, nowIso];
    }
    const [rows] = await conn.execute<RowDataPacket[]>(sql, params);
    return Number((rows[0] as { total?: number } | undefined)?.total ?? 0);
  }

  async getPeriodUsedTokens(
    tenantId: string,
    scopeType: TokenQuotaScope,
    scopeId: string,
    period: TokenQuotaPeriod
  ): Promise<number> {
    return this.queryScopedUsedTokens(
      this.mysqlPool.pool,
      tenantId,
      scopeType,
      scopeId,
      computePeriodStartIso(period)
    );
  }

  async listQuotaPolicies(tenantId: string): Promise<TokenQuotaPolicyDTO[]> {
    const rows = await this.mysqlPool.query<{
      id: string;
      scope_type: TokenQuotaScope;
      scope_id: string;
      period: TokenQuotaPeriod;
      token_limit: number;
      warn_ratio: number;
      enabled: number;
      updated_by: string;
      updated_at: string;
    }>(
      'SELECT * FROM token_quota_policies WHERE tenant_id = ? ORDER BY scope_type ASC, updated_at DESC',
      [tenantId]
    );

    const out: TokenQuotaPolicyDTO[] = [];
    for (const r of rows) {
      const usedTokens = await this.getPeriodUsedTokens(tenantId, r.scope_type, r.scope_id, r.period);
      out.push({
        id: r.id,
        scopeType: r.scope_type,
        scopeId: r.scope_id,
        period: r.period,
        tokenLimit: Number(r.token_limit),
        warnRatio: Number(r.warn_ratio ?? 0.8),
        enabled: Boolean(r.enabled),
        usedTokens,
        updatedBy: r.updated_by || '',
        updatedAt: r.updated_at
      });
    }
    return out;
  }

  async upsertQuotaPolicy(
    tenantId: string,
    actorName: string,
    input: UpsertTokenQuotaPolicyRequest
  ): Promise<TokenQuotaPolicyDTO> {
    const scopeType = VALID_QUOTA_SCOPES.has(input.scopeType) ? input.scopeType : 'campus';
    const scopeId = scopeType === 'campus' ? 'all' : String(input.scopeId || '').trim();
    if (!scopeId) throw new Error('请指定额度策略适用对象 ID');
    const period = VALID_QUOTA_PERIODS.has(input.period) ? input.period : 'monthly';
    const tokenLimit = Math.max(0, Math.floor(Number(input.tokenLimit) || 0));
    const warnRatio = Math.max(0.1, Math.min(1, Number(input.warnRatio ?? 0.8) || 0.8));
    const enabled = input.enabled !== false ? 1 : 0;
    const safeActorName = String(actorName || '').trim().slice(0, 64);
    const now = new Date().toISOString();

    const id = await this.mysqlPool.withTransaction(async (conn) => {
      const [existingRows] = await conn.execute<RowDataPacket[]>(
        `SELECT id FROM token_quota_policies
         WHERE tenant_id = ? AND scope_type = ? AND scope_id = ? AND period = ? FOR UPDATE`,
        [tenantId, scopeType, scopeId, period]
      );
      const existing = existingRows[0] as { id: string } | undefined;
      if (existing) {
        await conn.execute(
          `UPDATE token_quota_policies
           SET token_limit = ?, warn_ratio = ?, enabled = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`,
          [tokenLimit, warnRatio, enabled, safeActorName, now, existing.id]
        );
        return existing.id;
      }
      const nextId = newId('qpol');
      await conn.execute(
        `INSERT INTO token_quota_policies
         (id, tenant_id, scope_type, scope_id, period, token_limit, warn_ratio, enabled, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [nextId, tenantId, scopeType, scopeId, period, tokenLimit, warnRatio, enabled, safeActorName, now]
      );
      return nextId;
    });

    const usedTokens = await this.getPeriodUsedTokens(tenantId, scopeType, scopeId, period);
    return {
      id,
      scopeType,
      scopeId,
      period,
      tokenLimit,
      warnRatio,
      enabled: Boolean(enabled),
      usedTokens,
      updatedBy: safeActorName,
      updatedAt: now
    };
  }

  async deleteQuotaPolicy(tenantId: string, id: string): Promise<number> {
    return this.mysqlPool.deleteById('token_quota_policies', id, tenantId);
  }

  /**
   * Concurrency-safe MySQL quota check & atomic reservation.
   * Acquires deterministic `FOR UPDATE` row locks on matching enabled policies so concurrent
   * callers across multiple Node instances cannot race past a shared campus/dept/major/user pool.
   */
  async checkAndReserveTokenQuota(input: {
    tenantId: string;
    userId: string;
    role?: string;
    deptId?: string | null;
    majorId?: string | null;
    estimatedTokens?: number;
    taskId?: string | null;
    source?: string;
    ttlMs?: number;
  }): Promise<MysqlQuotaReservationResult> {
    const ttlMs = Math.max(5_000, Math.min(3_600_000, input.ttlMs ?? 300_000));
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

    return this.mysqlPool.withTransaction(async (conn) => {
      const [policyRows] = await conn.execute<RowDataPacket[]>(
        `SELECT id, scope_type, scope_id, period, token_limit
         FROM token_quota_policies
         WHERE tenant_id = ? AND enabled = 1 AND token_limit > 0
         ORDER BY id ASC
         FOR UPDATE`,
        [input.tenantId]
      );

      if (policyRows.length === 0) {
        return { allowed: true, reservedTokens: 0 };
      }

      const org = await this.getUserOrgContext(input.tenantId, input.userId, input.role, conn);
      if (input.deptId) org.deptIds.add(input.deptId);
      if (input.majorId) org.majorIds.add(input.majorId);

      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAtIso = new Date(now.getTime() + ttlMs).toISOString();

      await conn.execute(
        `UPDATE token_quota_reservations
         SET status = 'expired'
         WHERE tenant_id = ? AND status = 'active' AND expires_at < ?`,
        [input.tenantId, nowIso]
      );

      const matched = (
        policyRows as Array<{
          id: string;
          scope_type: TokenQuotaScope;
          scope_id: string;
          period: TokenQuotaPeriod;
          token_limit: number;
        }>
      ).filter(
        (p) =>
          p.scope_type === 'campus' ||
          (p.scope_type === 'user' && p.scope_id === input.userId) ||
          (p.scope_type === 'dept' && org.deptIds.has(p.scope_id)) ||
          (p.scope_type === 'major' && org.majorIds.has(p.scope_id))
      );

      if (matched.length === 0) {
        return { allowed: true, reservedTokens: 0 };
      }

      let minRemaining = Number.POSITIVE_INFINITY;
      const explicitEstimate = input.estimatedTokens !== undefined ? Math.max(0, Math.floor(input.estimatedTokens)) : null;

      for (const p of matched) {
        const limit = Number(p.token_limit);
        const settled = await this.queryScopedUsedTokens(
          conn,
          input.tenantId,
          p.scope_type,
          p.scope_id,
          computePeriodStartIso(p.period, now)
        );
        const activeReserved = await this.queryScopedActiveReservations(
          conn,
          input.tenantId,
          p.scope_type,
          p.scope_id,
          nowIso
        );
        const effectiveUsed = settled + activeReserved;
        const remaining = limit - effectiveUsed;
        if (remaining < minRemaining) minRemaining = remaining;

        const exceeds =
          effectiveUsed >= limit || (explicitEstimate !== null && explicitEstimate > 0 && effectiveUsed + explicitEstimate > limit);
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

      const reserveTokens =
        explicitEstimate !== null
          ? explicitEstimate
          : DEFAULT_RESERVE_TOKENS > 0
            ? Math.min(DEFAULT_RESERVE_TOKENS, Math.max(1, Math.floor(minRemaining)))
            : 0;

      const reservationId = newId('qres');
      await conn.execute(
        `INSERT INTO token_quota_reservations
         (id, tenant_id, user_id, dept_id, major_id, task_id, source, reserved_tokens, status, created_at, expires_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
        [
          reservationId,
          input.tenantId,
          input.userId,
          input.deptId ?? org.primaryDeptId,
          input.majorId ?? org.primaryMajorId,
          input.taskId ?? null,
          input.source || 'api_task',
          reserveTokens,
          nowIso,
          expiresAtIso
        ]
      );

      return {
        allowed: true,
        reservationId,
        reservedTokens: reserveTokens
      };
    });
  }

  /**
   * Atomically settles an active reservation and writes the exact usage row into `token_usage_ledger`.
   * Idempotent: repeated calls with the same `reservationId` return the previously settled state
   * without double-charging the ledger.
   */
  async settleTokenQuotaReservation(
    reservationId: string,
    usage: {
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
  ): Promise<MysqlQuotaSettlementResult> {
    const promptTokens = Math.max(0, Math.floor(Number(usage.promptTokens) || 0));
    const completionTokens = Math.max(0, Math.floor(Number(usage.completionTokens) || 0));
    const totalTokens = promptTokens + completionTokens;
    const estimatedCostCny = estimateTokenCostCny(usage.model, promptTokens, completionTokens);

    return this.mysqlPool.withTransaction(async (conn) => {
      const [resvRows] = await conn.execute<RowDataPacket[]>(
        'SELECT * FROM token_quota_reservations WHERE id = ? FOR UPDATE',
        [reservationId]
      );
      const resv = resvRows[0] as
        | {
            id: string;
            status: string;
            dept_id: string | null;
            major_id: string | null;
            task_id: string | null;
          }
        | undefined;

      if (resv && resv.status === 'settled') {
        const [existingRows] = await conn.execute<RowDataPacket[]>(
          `SELECT * FROM token_usage_ledger
           WHERE tenant_id = ? AND user_id = ? AND (task_id = ? OR id = ?)
           ORDER BY created_at DESC LIMIT 1`,
          [usage.tenantId, usage.userId, usage.taskId ?? resv.task_id ?? '', `led_${reservationId}`]
        );
        const ex = existingRows[0] as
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
        return {
          alreadySettled: true,
          ledger: ex
            ? {
                id: ex.id,
                userId: ex.user_id,
                deptId: ex.dept_id,
                majorId: ex.major_id,
                taskId: ex.task_id,
                runId: ex.run_id,
                source: ex.source,
                model: ex.model,
                promptTokens: Number(ex.prompt_tokens),
                completionTokens: Number(ex.completion_tokens),
                totalTokens: Number(ex.total_tokens),
                estimatedCostCny: Number(ex.estimated_cost_cny),
                createdAt: ex.created_at
              }
            : {
                id: `led_${reservationId}`,
                userId: usage.userId,
                deptId: usage.deptId ?? resv.dept_id ?? null,
                majorId: usage.majorId ?? resv.major_id ?? null,
                taskId: usage.taskId ?? resv.task_id ?? null,
                runId: usage.runId ?? null,
                source: usage.source || 'api_task',
                model: usage.model || '',
                promptTokens,
                completionTokens,
                totalTokens,
                estimatedCostCny,
                createdAt: new Date().toISOString()
              }
        };
      }

      const now = new Date().toISOString();
      if (resv) {
        await conn.execute(
          "UPDATE token_quota_reservations SET status = 'settled', settled_at = ? WHERE id = ?",
          [now, reservationId]
        );
      }

      const org = await this.getUserOrgContext(usage.tenantId, usage.userId, undefined, conn);
      const deptId = usage.deptId ?? resv?.dept_id ?? org.primaryDeptId;
      const majorId = usage.majorId ?? resv?.major_id ?? org.primaryMajorId;
      const ledgerId = resv ? `led_${reservationId}` : newId('led');

      await conn.execute(
        `INSERT INTO token_usage_ledger (
          id, tenant_id, user_id, dept_id, major_id, task_id, run_id,
          source, model, prompt_tokens, completion_tokens, total_tokens, estimated_cost_cny, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ledgerId,
          usage.tenantId,
          usage.userId,
          deptId,
          majorId,
          usage.taskId ?? resv?.task_id ?? null,
          usage.runId ?? null,
          usage.source || 'api_task',
          usage.model || '',
          promptTokens,
          completionTokens,
          totalTokens,
          estimatedCostCny,
          now
        ]
      );

      return {
        alreadySettled: false,
        ledger: {
          id: ledgerId,
          userId: usage.userId,
          deptId,
          majorId,
          taskId: usage.taskId ?? resv?.task_id ?? null,
          runId: usage.runId ?? null,
          source: usage.source || 'api_task',
          model: usage.model || '',
          promptTokens,
          completionTokens,
          totalTokens,
          estimatedCostCny,
          createdAt: now
        }
      };
    });
  }

  async releaseTokenQuotaReservation(reservationId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const res = await this.mysqlPool.execute(
      "UPDATE token_quota_reservations SET status = 'released', settled_at = ? WHERE id = ? AND status = 'active'",
      [now, reservationId]
    );
    return res.affectedRows > 0;
  }

  async recordTokenUsageLedger(input: {
    id?: string;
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
  }): Promise<TokenUsageLedgerItemDTO> {
    const promptTokens = Math.max(0, Math.floor(Number(input.promptTokens) || 0));
    const completionTokens = Math.max(0, Math.floor(Number(input.completionTokens) || 0));
    const totalTokens = promptTokens + completionTokens;
    const estimatedCostCny = estimateTokenCostCny(input.model, promptTokens, completionTokens);
    const id = input.id || newId('led');
    const now = new Date().toISOString();

    return this.mysqlPool.withTransaction(async (conn) => {
      const org = await this.getUserOrgContext(input.tenantId, input.userId, undefined, conn);
      const deptId = input.deptId ?? org.primaryDeptId;
      const majorId = input.majorId ?? org.primaryMajorId;
      await conn.execute(
        `INSERT INTO token_usage_ledger (
          id, tenant_id, user_id, dept_id, major_id, task_id, run_id,
          source, model, prompt_tokens, completion_tokens, total_tokens, estimated_cost_cny, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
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
        ]
      );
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
    });
  }

  async listTokenUsageLedger(
    tenantId: string,
    opts?: { deptId?: string; userId?: string; limit?: number }
  ): Promise<TokenUsageLedgerItemDTO[]> {
    const limit = clampMysqlLimit(opts?.limit, 50, 200);
    const clauses = ['l.tenant_id = ?'];
    const params: MysqlParam[] = [tenantId];
    if (opts?.deptId) {
      clauses.push('l.dept_id = ?');
      params.push(opts.deptId);
    }
    if (opts?.userId) {
      clauses.push('l.user_id = ?');
      params.push(opts.userId);
    }
    const rows = await this.mysqlPool.query<{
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
    }>(
      `SELECT l.*, u.username, u.display_name, d.name AS dept_name
       FROM token_usage_ledger l
       LEFT JOIN users u ON u.id = l.user_id
       LEFT JOIN org_departments d ON d.id = l.dept_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY l.created_at DESC
       LIMIT ${limit}`,
      params
    );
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

  // ==========================================================================
  // Resource Grants & Audit Logs
  // ==========================================================================

  async listResourceGrants(tenantId: string, resourceType?: CampusResourceType): Promise<CampusResourceGrantDTO[]> {
    const sql = resourceType
      ? 'SELECT * FROM campus_resource_grants WHERE tenant_id = ? AND resource_type = ? ORDER BY updated_at DESC'
      : 'SELECT * FROM campus_resource_grants WHERE tenant_id = ? ORDER BY updated_at DESC';
    const rows = await this.mysqlPool.query<{
      id: string;
      resource_type: CampusResourceType;
      resource_id: string;
      resource_name: string;
      scope_type: TokenQuotaScope;
      scope_id: string;
      enabled: number;
      updated_by: string;
      updated_at: string;
    }>(sql, resourceType ? [tenantId, resourceType] : [tenantId]);
    return rows.map((r) => ({
      id: r.id,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      resourceName: r.resource_name,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      enabled: Boolean(r.enabled),
      updatedBy: r.updated_by || '',
      updatedAt: r.updated_at
    }));
  }

  async upsertResourceGrant(
    tenantId: string,
    actorName: string,
    input: UpsertCampusResourceGrantRequest
  ): Promise<CampusResourceGrantDTO> {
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
    const id = await this.mysqlPool.withTransaction(async (conn) => {
      const [existingRows] = await conn.execute<RowDataPacket[]>(
        `SELECT id FROM campus_resource_grants
         WHERE tenant_id = ? AND resource_type = ? AND resource_id = ? AND scope_type = ? AND scope_id = ? FOR UPDATE`,
        [tenantId, input.resourceType, resourceId, scopeType, scopeId]
      );
      const existing = existingRows[0] as { id: string } | undefined;
      if (existing) {
        await conn.execute(
          `UPDATE campus_resource_grants
           SET resource_name = ?, enabled = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`,
          [resourceName, enabled, safeActorName, now, existing.id]
        );
        return existing.id;
      }
      const nextId = newId('rgr');
      await conn.execute(
        `INSERT INTO campus_resource_grants
         (id, tenant_id, resource_type, resource_id, resource_name, scope_type, scope_id, enabled, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [nextId, tenantId, input.resourceType, resourceId, resourceName, scopeType, scopeId, enabled, safeActorName, now]
      );
      return nextId;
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

  async deleteResourceGrant(tenantId: string, id: string): Promise<number> {
    return this.mysqlPool.deleteById('campus_resource_grants', id, tenantId);
  }

  async recordAuditLog(input: {
    id?: string;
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
  }): Promise<AiAuditLogDTO> {
    const id = input.id || newId('aud');
    const now = new Date().toISOString();
    const metaJson = input.meta ? JSON.stringify(input.meta) : null;
    const summary = input.summary.slice(0, 600);
    await this.mysqlPool.execute(
      `INSERT INTO ai_audit_logs
       (id, tenant_id, user_id, dept_id, major_id, actor_name, action, target_type, target_id, status, summary, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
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
        summary,
        metaJson,
        now
      ]
    );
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
      summary,
      createdAt: now
    };
  }

  async listAuditLogs(
    tenantId: string,
    opts?: { action?: string; deptId?: string; limit?: number }
  ): Promise<AiAuditLogDTO[]> {
    const limit = clampMysqlLimit(opts?.limit, 60, 200);
    const clauses = ['tenant_id = ?'];
    const params: MysqlParam[] = [tenantId];
    if (opts?.action) {
      clauses.push('action = ?');
      params.push(opts.action);
    }
    if (opts?.deptId) {
      clauses.push('dept_id = ?');
      params.push(opts.deptId);
    }
    const rows = await this.mysqlPool.query<{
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
    }>(
      `SELECT id, user_id, dept_id, major_id, actor_name, action, target_type, target_id, status, summary, created_at
       FROM ai_audit_logs
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT ${limit}`,
      params
    );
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

  // ==========================================================================
  // Open Tasks & Task Logs (Concurrency-Safe Sequence Allocation)
  // ==========================================================================

  async createTask(input: MysqlTaskCreateInput): Promise<CampusTaskDTO> {
    const taskId = input.id || newId('ctask');
    const sessionId = input.sessionId ?? newId('csess');
    const now = new Date().toISOString();
    const botSlug = (input.botSlug || 'telo-bot').trim();
    const skillSlug = (input.skillSlug || '').trim();
    const modelTier: MysqlModelTier =
      input.modelTier === 'fast' || input.modelTier === 'strong' ? input.modelTier : 'default';
    const title = String(input.title || input.prompt.replace(/\s+/g, ' ').slice(0, 60)).trim().slice(0, 255);

    await this.mysqlPool.execute(
      `INSERT INTO campus_tasks (
        id, tenant_id, user_id, dept_id, major_id, project_id, bot_slug, skill_slug,
        title, prompt, input_context_json, model_tier, model_used, status, current_phase,
        step_count, elapsed_ms, prompt_tokens, completion_tokens, artifacts_json,
        pending_clarification_json, pending_approval_json, result_summary, result_content,
        error_message, callback_url, session_id, run_id, created_at, updated_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'queued', '排队等待执行', 0, 0, 0, 0, '[]', NULL, NULL, '', '', '', ?, ?, NULL, ?, ?, NULL)`,
      [
        taskId,
        input.tenantId,
        input.userId,
        input.deptId ?? null,
        input.majorId ?? null,
        input.projectId ?? null,
        botSlug,
        skillSlug,
        title,
        input.prompt,
        JSON.stringify(input.inputContext || {}),
        modelTier,
        (input.callbackUrl || '').slice(0, 512),
        sessionId,
        now,
        now
      ]
    );
    return (await this.getTask(taskId))!;
  }

  async getTask(taskId: string, includeLogs = false): Promise<CampusTaskDTO | null> {
    const rows = await this.mysqlPool.query<RawTaskRow>('SELECT * FROM campus_tasks WHERE id = ? LIMIT 1', [taskId]);
    const row = rows[0];
    if (!row) return null;
    const logs = includeLogs ? await this.getTaskLogs(taskId) : undefined;
    return mapRawTaskRow(row, logs);
  }

  async listTasks(
    tenantId: string,
    opts?: { userId?: string; status?: string; deptId?: string; majorId?: string; limit?: number }
  ): Promise<CampusTaskDTO[]> {
    const limit = clampMysqlLimit(opts?.limit, 50, 200);
    const clauses = ['tenant_id = ?'];
    const params: MysqlParam[] = [tenantId];
    if (opts?.userId) {
      clauses.push('user_id = ?');
      params.push(opts.userId);
    }
    if (opts?.status) {
      clauses.push('status = ?');
      params.push(opts.status);
    }
    if (opts?.deptId) {
      clauses.push('dept_id = ?');
      params.push(opts.deptId);
    }
    if (opts?.majorId) {
      clauses.push('major_id = ?');
      params.push(opts.majorId);
    }
    const rows = await this.mysqlPool.query<RawTaskRow>(
      `SELECT * FROM campus_tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`,
      params
    );
    return rows.map((r) => mapRawTaskRow(r));
  }

  async updateTaskStatus(
    taskId: string,
    status: CampusTaskStatus,
    currentPhase: string,
    extra?: Record<string, string | number | null>
  ): Promise<void> {
    const ALLOWED_PATCH_COLS = new Set([
      'model_used',
      'step_count',
      'elapsed_ms',
      'prompt_tokens',
      'completion_tokens',
      'artifacts_json',
      'pending_clarification_json',
      'pending_approval_json',
      'result_summary',
      'result_content',
      'error_message',
      'run_id',
      'finished_at'
    ]);
    const now = new Date().toISOString();
    const sets = ['`status` = ?', '`current_phase` = ?', '`updated_at` = ?'];
    const params: MysqlParam[] = [status, currentPhase.slice(0, 250), now];
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (!ALLOWED_PATCH_COLS.has(k)) continue;
        sets.push(`\`${k}\` = ?`);
        params.push(v);
      }
    }
    params.push(taskId);
    await this.mysqlPool.execute(`UPDATE campus_tasks SET ${sets.join(', ')} WHERE id = ?`, params);
  }

  /**
   * Concurrency-safe log append: acquires a row lock on the parent task before allocating
   * `MAX(seq) + 1`, preventing duplicate sequence collisions under concurrent writes.
   */
  async appendTaskLog(
    taskId: string,
    eventType: string,
    message: string,
    payload?: unknown
  ): Promise<CampusTaskLogDTO> {
    const id = newId('tlog');
    const now = new Date().toISOString();
    const trimmedMsg = message.slice(0, 600);
    const payloadJson = payload !== undefined ? JSON.stringify(payload) : null;

    const seq = await this.mysqlPool.withTransaction(async (conn) => {
      await conn.execute('SELECT id FROM campus_tasks WHERE id = ? FOR UPDATE', [taskId]);
      const [seqRows] = await conn.execute<RowDataPacket[]>(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM campus_task_logs WHERE task_id = ?',
        [taskId]
      );
      const nextSeq = Number((seqRows[0] as { max_seq?: number } | undefined)?.max_seq ?? 0) + 1;
      await conn.execute(
        `INSERT INTO campus_task_logs (id, task_id, seq, event_type, message, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, taskId, nextSeq, eventType, trimmedMsg, payloadJson, now]
      );
      return nextSeq;
    });

    return { id, seq, eventType, message: trimmedMsg, createdAt: now };
  }

  async getTaskLogs(taskId: string, limit = 100): Promise<CampusTaskLogDTO[]> {
    const safeLimit = clampMysqlLimit(limit, 100, 500);
    const rows = await this.mysqlPool.query<{
      id: string;
      seq: number;
      event_type: string;
      message: string;
      created_at: string;
    }>(
      `SELECT id, seq, event_type, message, created_at
       FROM campus_task_logs
       WHERE task_id = ?
       ORDER BY seq ASC
       LIMIT ${safeLimit}`,
      [taskId]
    );
    return rows.map((r) => ({
      id: r.id,
      seq: Number(r.seq),
      eventType: r.event_type,
      message: r.message,
      createdAt: r.created_at
    }));
  }

  // ==========================================================================
  // Core Projects, Handoffs & Chat Sessions / Messages
  // ==========================================================================

  async upsertProject(row: MysqlProjectRow): Promise<void> {
    await this.mysqlPool.upsertRow('projects', {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      group_id: row.group_id ?? null,
      name: row.name,
      description: row.description ?? '',
      is_bot_workspace: row.is_bot_workspace ? 1 : 0,
      owner_bot_id: row.owner_bot_id ?? null,
      local_path: row.local_path ?? null,
      pinned: row.pinned ? 1 : 0,
      visibility: row.visibility || 'private',
      dept_id: row.dept_id ?? null,
      major_id: row.major_id ?? null,
      created_at: row.created_at
    });
  }

  async getProject(tenantId: string, projectId: string): Promise<MysqlProjectRow | null> {
    const rows = await this.mysqlPool.query<MysqlProjectRow>(
      'SELECT * FROM projects WHERE tenant_id = ? AND id = ? LIMIT 1',
      [tenantId, projectId]
    );
    return rows[0] ?? null;
  }

  async listProjects(tenantId: string, userId?: string): Promise<MysqlProjectRow[]> {
    if (userId) {
      return this.mysqlPool.query<MysqlProjectRow>(
        'SELECT * FROM projects WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC',
        [tenantId, userId]
      );
    }
    return this.mysqlPool.query<MysqlProjectRow>(
      'SELECT * FROM projects WHERE tenant_id = ? ORDER BY created_at DESC',
      [tenantId]
    );
  }

  async upsertProjectHandoff(row: MysqlProjectHandoffRow): Promise<void> {
    await this.mysqlPool.execute(
      `INSERT INTO project_handoffs (project_id, tenant_id, user_id, visibility, dept_id, major_id, content, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE user_id = ?, visibility = ?, dept_id = ?, major_id = ?, content = ?, updated_at = ?`,
      [
        row.project_id,
        row.tenant_id,
        row.user_id,
        row.visibility || 'private',
        row.dept_id ?? null,
        row.major_id ?? null,
        row.content,
        row.updated_at,
        row.user_id,
        row.visibility || 'private',
        row.dept_id ?? null,
        row.major_id ?? null,
        row.content,
        row.updated_at
      ]
    );
  }

  async getProjectHandoff(tenantId: string, projectId: string): Promise<MysqlProjectHandoffRow | null> {
    const rows = await this.mysqlPool.query<MysqlProjectHandoffRow>(
      'SELECT * FROM project_handoffs WHERE tenant_id = ? AND project_id = ? LIMIT 1',
      [tenantId, projectId]
    );
    return rows[0] ?? null;
  }

  async upsertChatSession(row: MysqlChatSessionRow): Promise<void> {
    await this.mysqlPool.upsertRow('chat_sessions', {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      project_id: row.project_id ?? null,
      title: row.title,
      mode: row.mode || 'agent',
      permission: row.permission || 'ask',
      model: row.model || 'deepseek-flash',
      thinking_level: row.thinking_level || 'default',
      selected_kb_ids_json: row.selected_kb_ids_json || '[]',
      selected_expert_id: row.selected_expert_id ?? null,
      pinned: row.pinned ? 1 : 0,
      archived: row.archived ? 1 : 0,
      created_at: row.created_at,
      updated_at: row.updated_at
    });
  }

  async listChatSessions(tenantId: string, userId: string, limit = 100): Promise<MysqlChatSessionRow[]> {
    const safeLimit = clampMysqlLimit(limit, 100, 500);
    return this.mysqlPool.query<MysqlChatSessionRow>(
      `SELECT * FROM chat_sessions WHERE tenant_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT ${safeLimit}`,
      [tenantId, userId]
    );
  }

  async appendChatMessage(row: MysqlChatMessageRow): Promise<void> {
    await this.mysqlPool.upsertRow('chat_messages', {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      session_id: row.session_id,
      role: row.role,
      content: row.content,
      thinking: row.thinking || '',
      model: row.model || '',
      token_stats_json: row.token_stats_json || '{}',
      tool_events_json: row.tool_events_json || '[]',
      wiki_notices_json: row.wiki_notices_json ?? null,
      attachments_json: row.attachments_json ?? null,
      created_at: row.created_at
    });
  }

  async listChatMessages(tenantId: string, sessionId: string, limit = 200): Promise<MysqlChatMessageRow[]> {
    const safeLimit = clampMysqlLimit(limit, 200, 1000);
    return this.mysqlPool.query<MysqlChatMessageRow>(
      `SELECT * FROM chat_messages WHERE tenant_id = ? AND session_id = ? ORDER BY created_at ASC LIMIT ${safeLimit}`,
      [tenantId, sessionId]
    );
  }

  // ==========================================================================
  // SQLite <-> MySQL Data Reconciliation Self-Check & Backfill Tool
  // ==========================================================================

  async reconcileWithSqlite(
    sqliteDb: DatabaseSync,
    opts?: { tables?: string[]; repairMissingInMysql?: boolean }
  ): Promise<CampusReconciliationReport> {
    const targetTables = opts?.tables && opts.tables.length > 0 ? opts.tables : [...DEFAULT_RECONCILE_TABLES];
    const diffs: TableReconciliationDiff[] = [];

    for (const table of targetTables) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) continue;
      const pk = TABLE_PK_MAP[table] || 'id';

      const sqliteRows = sqliteDb
        .prepare(`SELECT \`${pk}\` AS pk_val FROM \`${table}\``)
        .all() as Array<{ pk_val: string }>;
      const mysqlRows = await this.mysqlPool.query<{ pk_val: string }>(
        `SELECT \`${pk}\` AS pk_val FROM \`${table}\``
      );

      const sqliteIds = new Set(sqliteRows.map((r) => String(r.pk_val)));
      const mysqlIds = new Set(mysqlRows.map((r) => String(r.pk_val)));

      const missingInMysqlIds: string[] = [];
      for (const id of sqliteIds) {
        if (!mysqlIds.has(id)) missingInMysqlIds.push(id);
      }
      const missingInSqliteIds: string[] = [];
      for (const id of mysqlIds) {
        if (!sqliteIds.has(id)) missingInSqliteIds.push(id);
      }

      let repairedInMysql = 0;
      if (opts?.repairMissingInMysql && missingInMysqlIds.length > 0) {
        for (const id of missingInMysqlIds) {
          const fullRow = sqliteDb
            .prepare(`SELECT * FROM \`${table}\` WHERE \`${pk}\` = ? LIMIT 1`)
            .get(id) as Record<string, string | number | null> | undefined;
          if (!fullRow) continue;
          if (table === 'project_handoffs') {
            await this.upsertProjectHandoff(fullRow as unknown as MysqlProjectHandoffRow);
          } else {
            await this.mysqlPool.upsertRow(table, fullRow);
          }
          repairedInMysql += 1;
        }
      }

      const effectiveMissingInMysql = opts?.repairMissingInMysql ? [] : missingInMysqlIds;
      diffs.push({
        table,
        sqliteCount: sqliteIds.size,
        mysqlCount: mysqlIds.size + repairedInMysql,
        missingInMysqlIds: effectiveMissingInMysql,
        missingInSqliteIds,
        repairedInMysql,
        inSync: effectiveMissingInMysql.length === 0 && missingInSqliteIds.length === 0
      });
    }

    const sqliteLedgerRow = sqliteDb
      .prepare('SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger')
      .get() as { total?: number } | undefined;
    const mysqlLedgerRows = await this.mysqlPool.query<{ total: number }>(
      'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger'
    );
    const sqliteLedgerTokens = Number(sqliteLedgerRow?.total ?? 0);
    const mysqlLedgerTokens = Number(mysqlLedgerRows[0]?.total ?? 0);
    const ledgerTokenDelta = sqliteLedgerTokens - mysqlLedgerTokens;

    return {
      checkedAt: new Date().toISOString(),
      inSync: diffs.every((d) => d.inSync) && ledgerTokenDelta === 0,
      tables: diffs,
      sqliteLedgerTokens,
      mysqlLedgerTokens,
      ledgerTokenDelta
    };
  }
}

export function createCampusMysqlRepository(mysqlPool: CampusMysqlPool): CampusMysqlRepository {
  return new CampusMysqlRepository(mysqlPool);
}
