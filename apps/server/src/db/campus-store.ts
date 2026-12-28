import type { DatabaseSync } from 'node:sqlite';
import type {
  AiAuditLogDTO,
  CampusDbMode,
  CampusResourceGrantDTO,
  CampusResourceType,
  OrgDepartmentDTO,
  OrgMajorDTO,
  OrgMemberDTO,
  TokenQuotaPolicyDTO,
  TokenUsageLedgerItemDTO,
  UpsertCampusResourceGrantRequest,
  UpsertTokenQuotaPolicyRequest
} from '@teachcub/shared';
import {
  deleteCampusResourceGrantRecord,
  deleteDepartmentRecord,
  deleteMajorRecord,
  deleteOrgMemberRecord,
  deleteTokenQuotaPolicyRecord,
  listAiAuditLogs,
  listCampusResourceGrants,
  listDepartments,
  listMajors,
  listOrgMembers,
  listTokenQuotaPolicies,
  listTokenUsageLedger,
  upsertCampusResourceGrant,
  upsertDepartment,
  upsertMajor,
  upsertOrgMember,
  upsertTokenQuotaPolicy
} from '../campus-org.js';
import type { AppDatabase } from '../db.js';
import type { CampusMysqlRepository } from './campus-mysql-repo.js';
import type { CampusMysqlPool } from './mysql-adapter.js';
import { isMysqlPrimaryStrict } from './storage-mode.js';

// ============================================================================
// Production MySQL-Primary Bootstrap Hydration & Unified CampusDataStore
// ============================================================================

export const PRIMARY_HYDRATE_TABLES = [
  'tenants',
  'users',
  'org_departments',
  'org_majors',
  'org_group_members',
  'bots',
  'knowledge_bases',
  'kb_files',
  'mcp_connectors',
  'projects',
  'project_files',
  'project_handoffs',
  'chat_sessions',
  'chat_messages',
  'campus_resource_grants',
  'token_quota_policies',
  'token_usage_ledger',
  'token_quota_reservations',
  'campus_tasks',
  'campus_task_logs',
  'ai_audit_logs',
  'delegation_steps',
  'sso_consumed_tokens'
] as const;

export interface MysqlPrimaryBootstrapReport {
  mode: CampusDbMode;
  primaryAuthoritative: boolean;
  hydratedTables: number;
  hydratedRows: number;
  seededToMysqlRows: number;
  bootstrappedAt: string | null;
  lastError: string | null;
}

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function normalizeSqliteVal(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return String(v);
}

/**
 * In `mysql-primary` mode, MySQL/Dameng is the authoritative source of truth across restarts
 * and horizontally scaled instances. On startup we pull authoritative rows from MySQL into
 * the local read-through cache, and only push local bootstrap rows (e.g. fresh tenant/admin)
 * upward when a table in MySQL is completely empty.
 */
export async function hydrateSqliteCacheFromMysqlPrimary(
  sqliteDb: DatabaseSync,
  mysqlPool: CampusMysqlPool,
  opts?: { tables?: readonly string[] }
): Promise<MysqlPrimaryBootstrapReport> {
  const targetTables = opts?.tables && opts.tables.length > 0 ? opts.tables : PRIMARY_HYDRATE_TABLES;
  let hydratedTables = 0;
  let hydratedRows = 0;
  let seededToMysqlRows = 0;

  try {
    for (const table of targetTables) {
      if (!SAFE_IDENT_RE.test(table)) continue;
      // Discover valid SQLite columns so extra MySQL columns never cause SQLite INSERT errors
      const colInfo = sqliteDb.prepare(`PRAGMA table_info(\`${table}\`)`).all() as Array<{ name: string }>;
      if (colInfo.length === 0) continue;
      const validCols = new Set(colInfo.map((c) => c.name));

      const mysqlRows = await mysqlPool.query<Record<string, unknown>>(`SELECT * FROM \`${table}\``);
      if (mysqlRows.length > 0) {
        hydratedTables += 1;
        for (const rawRow of mysqlRows) {
          const cols = Object.keys(rawRow).filter((k) => validCols.has(k) && SAFE_IDENT_RE.test(k));
          if (cols.length === 0) continue;
          const colList = cols.map((c) => `\`${c}\``).join(', ');
          const placeholders = cols.map(() => '?').join(', ');
          const values = cols.map((c) => normalizeSqliteVal(rawRow[c]));
          sqliteDb
            .prepare(`INSERT OR REPLACE INTO \`${table}\` (${colList}) VALUES (${placeholders})`)
            .run(...values);
          hydratedRows += 1;
        }
      } else {
        // Fresh MySQL table: push any locally seeded initial rows (e.g. default tenant/admin) upward
        const localRows = sqliteDb
          .prepare(`SELECT * FROM \`${table}\``)
          .all() as Array<Record<string, string | number | null>>;
        for (const lr of localRows) {
          await mysqlPool.upsertRow(table, lr);
          seededToMysqlRows += 1;
        }
      }
    }

    return {
      mode: 'mysql-primary',
      primaryAuthoritative: true,
      hydratedTables,
      hydratedRows,
      seededToMysqlRows,
      bootstrappedAt: new Date().toISOString(),
      lastError: null
    };
  } catch (err) {
    return {
      mode: 'mysql-primary',
      primaryAuthoritative: false,
      hydratedTables,
      hydratedRows,
      seededToMysqlRows,
      bootstrappedAt: new Date().toISOString(),
      lastError: err instanceof Error ? err.message : String(err)
    };
  }
}

export interface CampusDataStore {
  readonly mode: CampusDbMode;
  isMysqlPrimaryActive(): boolean;
  listDepartments(tenantId: string): Promise<OrgDepartmentDTO[]>;
  upsertDepartment(
    tenantId: string,
    input: { id?: string; code: string; name: string; sortOrder?: number }
  ): Promise<OrgDepartmentDTO>;
  deleteDepartment(tenantId: string, deptId: string): Promise<void>;
  listMajors(tenantId: string, deptId?: string): Promise<OrgMajorDTO[]>;
  upsertMajor(
    tenantId: string,
    input: { id?: string; deptId: string; code: string; name: string; degreeLevel?: string }
  ): Promise<OrgMajorDTO>;
  deleteMajor(tenantId: string, majorId: string): Promise<void>;
  listOrgMembers(tenantId: string, filters?: { deptId?: string; majorId?: string }): Promise<OrgMemberDTO[]>;
  upsertOrgMember(
    tenantId: string,
    input: { userId: string; deptId?: string | null; majorId?: string | null; orgRole?: string }
  ): Promise<OrgMemberDTO>;
  deleteOrgMember(tenantId: string, memberId: string): Promise<void>;
  listQuotaPolicies(tenantId: string): Promise<TokenQuotaPolicyDTO[]>;
  upsertQuotaPolicy(
    tenantId: string,
    actorName: string,
    input: UpsertTokenQuotaPolicyRequest
  ): Promise<TokenQuotaPolicyDTO>;
  deleteQuotaPolicy(tenantId: string, policyId: string): Promise<void>;
  listResourceGrants(tenantId: string, resourceType?: CampusResourceType): Promise<CampusResourceGrantDTO[]>;
  upsertResourceGrant(
    tenantId: string,
    actorName: string,
    input: UpsertCampusResourceGrantRequest
  ): Promise<CampusResourceGrantDTO>;
  deleteResourceGrant(tenantId: string, grantId: string): Promise<void>;
  listTokenUsageLedger(
    tenantId: string,
    filters?: { userId?: string; deptId?: string; limit?: number }
  ): Promise<TokenUsageLedgerItemDTO[]>;
  listAuditLogs(
    tenantId: string,
    filters?: { action?: string; deptId?: string; limit?: number }
  ): Promise<AiAuditLogDTO[]>;
}

/**
 * Unified async Campus data access facade.
 * - When `dbMode === 'mysql-primary'` and MySQL pool is ready: reads directly from MySQL
 *   and performs synchronous write-through to MySQL BEFORE updating the local cache
 *   (fail-closed when `TELO_MYSQL_STRICT=1`).
 * - When `dbMode === 'sqlite'` or `'mysql-mirror'`: delegates transparently to local SQLite
 *   (with existing async mirror queue in mirror mode).
 */
export function createCampusDataStore(
  getAppDb: () => AppDatabase,
  opts: {
    mode: CampusDbMode;
    mysqlPool: CampusMysqlPool | null;
    mysqlRepo: CampusMysqlRepository | null;
  }
): CampusDataStore {
  const useMysqlPrimary = (): boolean =>
    opts.mode === 'mysql-primary' && Boolean(opts.mysqlRepo) && Boolean(opts.mysqlPool?.ready);

  const runPrimaryWrite = async <T>(
    mysqlWrite: () => Promise<T>,
    sqliteSync: () => T
  ): Promise<T> => {
    if (opts.mode === 'mysql-primary' && opts.mysqlRepo) {
      if (!opts.mysqlPool?.ready) {
        if (isMysqlPrimaryStrict()) {
          throw new Error('MySQL 主库当前不可用（TELO_MYSQL_STRICT=1 严格模式已阻断写操作）');
        }
        return sqliteSync();
      }
      try {
        const res = await mysqlWrite();
        // Keep local in-process cache in sync after authoritative MySQL commit
        try {
          sqliteSync();
        } catch {
          // Local cache sync is best-effort once primary commit succeeded
        }
        return res;
      } catch (err) {
        if (isMysqlPrimaryStrict()) throw err;
        return sqliteSync();
      }
    }
    return sqliteSync();
  };

  return {
    mode: opts.mode,
    isMysqlPrimaryActive: useMysqlPrimary,

    async listDepartments(tenantId) {
      if (useMysqlPrimary()) return opts.mysqlRepo!.listDepartments(tenantId);
      return listDepartments(getAppDb(), tenantId);
    },

    async upsertDepartment(tenantId, input) {
      const appDb = getAppDb();
      return runPrimaryWrite(
        () => opts.mysqlRepo!.upsertDepartment(tenantId, input),
        () => upsertDepartment(appDb, tenantId, input)
      );
    },

    async deleteDepartment(tenantId, deptId) {
      const appDb = getAppDb();
      await runPrimaryWrite<void>(
        async () => {
          await opts.mysqlRepo!.deleteDepartment(tenantId, deptId);
        },
        () => {
          deleteDepartmentRecord(appDb, tenantId, deptId);
        }
      );
    },

    async listMajors(tenantId, deptId) {
      if (useMysqlPrimary()) return opts.mysqlRepo!.listMajors(tenantId, deptId);
      return listMajors(getAppDb(), tenantId, deptId);
    },

    async upsertMajor(tenantId, input) {
      const appDb = getAppDb();
      return runPrimaryWrite(
        () => opts.mysqlRepo!.upsertMajor(tenantId, input),
        () => upsertMajor(appDb, tenantId, input)
      );
    },

    async deleteMajor(tenantId, majorId) {
      const appDb = getAppDb();
      await runPrimaryWrite<void>(
        async () => {
          await opts.mysqlRepo!.deleteMajor(tenantId, majorId);
        },
        () => {
          deleteMajorRecord(appDb, tenantId, majorId);
        }
      );
    },

    async listOrgMembers(tenantId, filters) {
      if (useMysqlPrimary()) return opts.mysqlRepo!.listOrgMembers(tenantId, filters);
      return listOrgMembers(getAppDb(), tenantId, filters);
    },

    async upsertOrgMember(tenantId, input) {
      const appDb = getAppDb();
      return runPrimaryWrite(
        () => opts.mysqlRepo!.upsertOrgMember(tenantId, input),
        () => upsertOrgMember(appDb, tenantId, input)
      );
    },

    async deleteOrgMember(tenantId, memberId) {
      const appDb = getAppDb();
      await runPrimaryWrite<void>(
        async () => {
          await opts.mysqlPool!.deleteById('org_group_members', memberId, tenantId);
        },
        () => {
          deleteOrgMemberRecord(appDb, tenantId, memberId);
        }
      );
    },

    async listQuotaPolicies(tenantId) {
      if (useMysqlPrimary()) return opts.mysqlRepo!.listQuotaPolicies(tenantId);
      return listTokenQuotaPolicies(getAppDb(), tenantId);
    },

    async upsertQuotaPolicy(tenantId, actorName, input) {
      const appDb = getAppDb();
      return runPrimaryWrite(
        () => opts.mysqlRepo!.upsertQuotaPolicy(tenantId, actorName, input),
        () => upsertTokenQuotaPolicy(appDb, tenantId, actorName, input)
      );
    },

    async deleteQuotaPolicy(tenantId, policyId) {
      const appDb = getAppDb();
      await runPrimaryWrite<void>(
        async () => {
          await opts.mysqlRepo!.deleteQuotaPolicy(tenantId, policyId);
        },
        () => {
          deleteTokenQuotaPolicyRecord(appDb, tenantId, policyId);
        }
      );
    },

    async listResourceGrants(tenantId, resourceType) {
      if (useMysqlPrimary()) return opts.mysqlRepo!.listResourceGrants(tenantId, resourceType);
      return listCampusResourceGrants(getAppDb(), tenantId, resourceType);
    },

    async upsertResourceGrant(tenantId, actorName, input) {
      const appDb = getAppDb();
      return runPrimaryWrite(
        () => opts.mysqlRepo!.upsertResourceGrant(tenantId, actorName, input),
        () => upsertCampusResourceGrant(appDb, tenantId, actorName, input)
      );
    },

    async deleteResourceGrant(tenantId, grantId) {
      const appDb = getAppDb();
      await runPrimaryWrite<void>(
        async () => {
          await opts.mysqlRepo!.deleteResourceGrant(tenantId, grantId);
        },
        () => {
          deleteCampusResourceGrantRecord(appDb, tenantId, grantId);
        }
      );
    },

    async listTokenUsageLedger(tenantId, filters) {
      if (useMysqlPrimary()) return opts.mysqlRepo!.listTokenUsageLedger(tenantId, filters);
      return listTokenUsageLedger(getAppDb(), tenantId, filters);
    },

    async listAuditLogs(tenantId, filters) {
      if (useMysqlPrimary()) return opts.mysqlRepo!.listAuditLogs(tenantId, filters);
      return listAiAuditLogs(getAppDb(), tenantId, filters);
    }
  };
}
