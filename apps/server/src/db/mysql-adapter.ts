import fs from 'node:fs';
import path from 'node:path';
import mysql, {
  type Pool,
  type PoolConnection,
  type PoolOptions,
  type ResultSetHeader,
  type RowDataPacket
} from 'mysql2/promise';

export type CampusDbDriver = 'mysql' | 'sqlite';

export type MysqlParam = string | number | boolean | null | Date | Buffer;

export type MysqlSslMode = 'disabled' | 'required' | 'skip-verify';

export interface MysqlConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  charset: string;
  connectionLimit: number;
  queueLimit?: number;
  idleTimeoutMs?: number;
  healthCheckIntervalMs?: number;
  sslMode?: MysqlSslMode;
  allowPublicKeyRetrieval?: boolean;
}

export interface MysqlMirrorMetrics {
  enqueued: number;
  succeeded: number;
  failed: number;
  retried: number;
  dropped: number;
  pending: number;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
}

export interface MysqlEnsureSchemaResult {
  executedStatements: number;
  tableCount: number;
  warnings: Array<{ code: number; message: string }>;
}

export interface MysqlHealthSnapshot {
  ready: boolean;
  host: string;
  port: number;
  database: string;
  sslMode: MysqlSslMode;
  allowPublicKeyRetrieval: boolean;
  tableCount: number | null;
  lastPingAt: string | null;
  lastError: string | null;
  mirror: MysqlMirrorMetrics;
}

export interface MysqlTransactionOptions {
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

export interface CampusMysqlPool {
  config: MysqlConnectionConfig;
  pool: Pool;
  ready: boolean;
  lastError: string | null;
  lastPingAt: string | null;
  ensureSchema(): Promise<MysqlEnsureSchemaResult>;
  ping(): Promise<boolean>;
  query<T = Record<string, unknown>>(sql: string, params?: MysqlParam[]): Promise<T[]>;
  execute(sql: string, params?: MysqlParam[]): Promise<{ affectedRows: number; insertId: number }>;
  withTransaction<T>(fn: (conn: PoolConnection) => Promise<T>, opts?: MysqlTransactionOptions): Promise<T>;
  upsertRow(table: string, row: Record<string, string | number | null>, conn?: PoolConnection): Promise<void>;
  deleteById(table: string, id: string, tenantId?: string, conn?: PoolConnection): Promise<number>;
  enqueueMirrorUpsert(table: string, row: Record<string, string | number | null>): void;
  enqueueMirrorDelete(table: string, id: string, tenantId?: string): void;
  flushMirrorQueue(timeoutMs?: number): Promise<{ flushed: number; remaining: number; failed: number }>;
  startHealthMonitor(intervalMs?: number): void;
  stopHealthMonitor(): void;
  getHealthSnapshot(): MysqlHealthSnapshot;
  close(timeoutMs?: number): Promise<void>;
}

const ALLOWED_MIRROR_TABLES = new Set([
  'tenants',
  'users',
  'projects',
  'project_files',
  'project_handoffs',
  'chat_sessions',
  'chat_messages',
  'bots',
  'knowledge_bases',
  'kb_files',
  'mcp_connectors',
  'agent_runs',
  'org_departments',
  'org_majors',
  'org_group_members',
  'campus_tasks',
  'campus_task_logs',
  'token_quota_policies',
  'token_usage_ledger',
  'token_quota_reservations',
  'campus_resource_grants',
  'ai_audit_logs',
  'delegation_steps',
  'sso_consumed_tokens'
]);

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_MIRROR_QUEUE_SIZE = 500;
const MAX_MIRROR_ATTEMPTS = 3;

const RETRYABLE_MYSQL_ERRNOS = new Set([
  1205, // ER_LOCK_WAIT_TIMEOUT
  1213, // ER_LOCK_DEADLOCK
  2006, // CR_SERVER_GONE_ERROR
  2013  // CR_SERVER_LOST
]);

const RETRYABLE_MYSQL_CODES = new Set([
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED'
]);

const CONNECTION_LOSS_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED'
]);

export function isRetryableMysqlError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errno?: number; code?: string };
  if (typeof e.errno === 'number' && RETRYABLE_MYSQL_ERRNOS.has(e.errno)) return true;
  if (typeof e.code === 'string' && RETRYABLE_MYSQL_CODES.has(e.code)) return true;
  return false;
}

export function isConnectionLossMysqlError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errno?: number; code?: string };
  if (e.errno === 2006 || e.errno === 2013) return true;
  if (typeof e.code === 'string' && CONNECTION_LOSS_CODES.has(e.code)) return true;
  return false;
}

export function resolveDbDriver(): CampusDbDriver {
  const raw = String(process.env.TELO_DB_DRIVER || process.env.DB_DRIVER || '').trim().toLowerCase();
  if (raw === 'mysql') return 'mysql';
  if (raw === 'sqlite') return 'sqlite';
  return String(process.env.MYSQL_HOST || '').trim() ? 'mysql' : 'sqlite';
}

export function parseMysqlSslMode(raw?: string | null): MysqlSslMode {
  const v = String(raw || '').trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'required' || v === 'verify') return 'required';
  if (v === 'skip-verify' || v === 'insecure' || v === 'no-verify') return 'skip-verify';
  return 'disabled';
}

export function readMysqlConfigFromEnv(): MysqlConnectionConfig | null {
  const host = String(process.env.MYSQL_HOST || '').trim();
  if (!host) return null;
  const port = Math.max(1, Math.min(65535, Number(process.env.MYSQL_PORT || '3306') || 3306));
  const user = String(process.env.MYSQL_USER || 'root').trim();
  const password = String(process.env.MYSQL_PASSWORD || '');
  const database = String(process.env.MYSQL_DATABASE || 'telo_campus').trim();
  const charset = String(process.env.MYSQL_CHARSET || 'utf8mb4').trim();
  const connectionLimit = Math.max(2, Math.min(100, Number(process.env.MYSQL_POOL_LIMIT || '16') || 16));
  const queueLimit = Math.max(0, Math.min(5000, Number(process.env.MYSQL_QUEUE_LIMIT || '200') || 200));
  const idleTimeoutMs = Math.max(10_000, Math.min(600_000, Number(process.env.MYSQL_IDLE_TIMEOUT_MS || '60000') || 60_000));
  const healthCheckIntervalMs = Math.max(
    5_000,
    Math.min(300_000, Number(process.env.MYSQL_HEALTH_INTERVAL_MS || '30000') || 30_000)
  );
  const sslMode = parseMysqlSslMode(process.env.MYSQL_SSL);
  const rawPubKey = String(process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL || '').trim().toLowerCase();
  const allowPublicKeyRetrieval =
    rawPubKey === '0' || rawPubKey === 'false'
      ? false
      : rawPubKey === '1' || rawPubKey === 'true'
        ? true
        : sslMode === 'disabled';

  return {
    host,
    port,
    user,
    password,
    database,
    charset,
    connectionLimit,
    queueLimit,
    idleTimeoutMs,
    healthCheckIntervalMs,
    sslMode,
    allowPublicKeyRetrieval
  };
}

export function resolveMysqlSchemaPath(repoRoot: string): string {
  const candidates = [
    path.join(repoRoot, 'apps', 'server', 'src', 'db', 'schema.mysql.sql'),
    path.join(repoRoot, 'apps', 'server', 'dist', 'db', 'schema.mysql.sql'),
    path.resolve(import.meta.dirname, 'schema.mysql.sql')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0]!;
}

/**
 * Extract all CREATE TABLE names from schema.mysql.sql for migration checks & schema parity tests.
 */
export function parseMysqlSchemaTableNames(sqlContent: string): string[] {
  const out: string[] = [];
  const re = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+`?([a-zA-Z_][a-zA-Z0-9_]*)`?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sqlContent)) !== null) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

/**
 * Quote- and comment-aware SQL statement splitter for MySQL / Dameng DDL scripts.
 * Handles `--` line comments, `/* ... *\/` block comments, `'...'` / `"..."` string literals
 * with backslash/doubled escapes, and backticked identifiers.
 */
export function splitMysqlStatements(sqlContent: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sqlContent.length; i += 1) {
    const ch = sqlContent[i]!;
    const next = i + 1 < sqlContent.length ? sqlContent[i + 1]! : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        current += '\n';
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (inSingle) {
      current += ch;
      if (ch === '\\' && next) {
        current += next;
        i += 1;
      } else if (ch === "'" && next === "'") {
        current += next;
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (inDouble) {
      current += ch;
      if (ch === '\\' && next) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (inBacktick) {
      current += ch;
      if (ch === '`') {
        inBacktick = false;
      }
      continue;
    }

    // Outside quotes/comments
    if (ch === '-' && next === '-' && (i + 2 >= sqlContent.length || /\s/.test(sqlContent[i + 2]!))) {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Builds an upsert SQL statement using parameterized `ON DUPLICATE KEY UPDATE col = ?`.
 * Avoids deprecated `VALUES(col)` (MySQL 8.0.20+ warning 1287) and remains compatible with
 * MySQL 8.0 / 8.4 / 9.x and Dameng DM8 MySQL compatibility mode.
 */
const TABLE_KEY_COLUMNS: Record<string, string[]> = {
  project_handoffs: ['project_id'],
  user_settings: ['user_id'],
  tenant_governance: ['tenant_id'],
  kb_access_grants: ['kb_id'],
  delegation_steps: ['step_id'],
  sso_consumed_tokens: ['replay_key']
};

export function buildSafeDeleteByIdSql(
  table: string,
  id: string,
  tenantId?: string
): { sql: string; params: Array<string | number | null> } {
  if (!ALLOWED_MIRROR_TABLES.has(table)) {
    throw new Error(`Unsupported MySQL mirror table: ${table}`);
  }
  const pkCol = TABLE_KEY_COLUMNS[table]?.[0] ?? 'id';
  if (!SAFE_IDENT_RE.test(pkCol)) {
    throw new Error(`Unsupported MySQL mirror key column: ${pkCol}`);
  }
  const useTenantFilter = Boolean(tenantId && pkCol !== 'tenant_id');
  const sql = useTenantFilter
    ? `DELETE FROM \`${table}\` WHERE \`${pkCol}\` = ? AND \`tenant_id\` = ?`
    : `DELETE FROM \`${table}\` WHERE \`${pkCol}\` = ?`;
  const params = useTenantFilter ? [id, tenantId!] : [id];
  return { sql, params };
}

export function buildSafeUpsertSql(
  table: string,
  row: Record<string, string | number | null>,
  keyColumns: string[] = TABLE_KEY_COLUMNS[table] ?? ['id']
): { sql: string; params: Array<string | number | null> } | null {
  if (!ALLOWED_MIRROR_TABLES.has(table)) {
    throw new Error(`Unsupported MySQL mirror table: ${table}`);
  }
  const cols = Object.keys(row).filter((c) => SAFE_IDENT_RE.test(c));
  if (cols.length === 0) return null;
  const keySet = new Set(keyColumns);
  const placeholders = cols.map(() => '?').join(', ');
  const colList = cols.map((c) => `\`${c}\``).join(', ');
  const updateCols = cols.filter((c) => !keySet.has(c));
  const insertParams = cols.map((c) => row[c] ?? null);

  if (updateCols.length === 0) {
    return {
      sql: `INSERT IGNORE INTO \`${table}\` (${colList}) VALUES (${placeholders})`,
      params: insertParams
    };
  }
  const updateClause = updateCols.map((c) => `\`${c}\` = ?`).join(', ');
  const updateParams = updateCols.map((c) => row[c] ?? null);
  return {
    sql: `INSERT INTO \`${table}\` (${colList}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updateClause}`,
    params: [...insertParams, ...updateParams]
  };
}

type MirrorQueueEntry =
  | {
      kind: 'upsert';
      table: string;
      row: Record<string, string | number | null>;
      attempts: number;
    }
  | {
      kind: 'delete';
      table: string;
      id: string;
      tenantId?: string;
      attempts: number;
    };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createMysqlAdapter(repoRoot: string, explicitConfig?: MysqlConnectionConfig | null): CampusMysqlPool | null {
  const config = explicitConfig ?? readMysqlConfigFromEnv();
  if (!config) return null;

  const sslMode: MysqlSslMode = config.sslMode ?? 'disabled';
  const allowPublicKeyRetrieval =
    config.allowPublicKeyRetrieval !== undefined ? config.allowPublicKeyRetrieval : sslMode === 'disabled';

  const poolOpts: PoolOptions = {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    charset: config.charset || 'utf8mb4',
    waitForConnections: true,
    connectionLimit: Math.max(2, config.connectionLimit || 16),
    maxIdle: Math.max(2, config.connectionLimit || 16),
    idleTimeout: config.idleTimeoutMs ?? 60_000,
    queueLimit: config.queueLimit ?? 200,
    connectTimeout: 10_000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
    allowPublicKeyRetrieval,
    ...(sslMode === 'required'
      ? { ssl: { rejectUnauthorized: true } }
      : sslMode === 'skip-verify'
        ? { ssl: { rejectUnauthorized: false } }
        : {})
  };

  const pool = mysql.createPool(poolOpts);
  const mirrorQueue: MirrorQueueEntry[] = [];
  let draining = false;
  let activeDrainPromise: Promise<{ flushed: number; failed: number }> | null = null;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let healthTimer: NodeJS.Timeout | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let lastTableCount: number | null = null;

  const metrics: MysqlMirrorMetrics = {
    enqueued: 0,
    succeeded: 0,
    failed: 0,
    retried: 0,
    dropped: 0,
    pending: 0,
    consecutiveFailures: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null
  };

  function recordFailure(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    adapter.lastError = msg;
    metrics.lastError = msg;
    metrics.lastFailureAt = new Date().toISOString();
    metrics.consecutiveFailures += 1;
    if (isConnectionLossMysqlError(err)) {
      adapter.ready = false;
    }
  }

  function recordSuccess(): void {
    metrics.succeeded += 1;
    metrics.consecutiveFailures = 0;
    metrics.lastSuccessAt = new Date().toISOString();
    metrics.lastError = null;
  }

  function scheduleDrain(delayMs = 0): void {
    if (closed || draining || mirrorQueue.length === 0) return;
    if (delayMs <= 0) {
      void drainMirrorQueue();
      return;
    }
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void drainMirrorQueue();
    }, delayMs);
    retryTimer.unref?.();
  }

  async function drainMirrorQueue(): Promise<{ flushed: number; failed: number }> {
    if (activeDrainPromise) return activeDrainPromise;
    if (draining || closed) return { flushed: 0, failed: 0 };
    if (!adapter.ready) return { flushed: 0, failed: 0 };
    draining = true;
    const run = (async () => {
      let flushed = 0;
      let failed = 0;
      try {
        while (!closed && adapter.ready && mirrorQueue.length > 0) {
          const entry = mirrorQueue.shift()!;
          metrics.pending = mirrorQueue.length;
          try {
            if (entry.kind === 'upsert') {
              await adapter.upsertRow(entry.table, entry.row);
            } else {
              await adapter.deleteById(entry.table, entry.id, entry.tenantId);
            }
            flushed += 1;
            recordSuccess();
          } catch (err) {
            recordFailure(err);
            const nextAttempt = entry.attempts + 1;
            if (!closed && isRetryableMysqlError(err) && nextAttempt < MAX_MIRROR_ATTEMPTS) {
              entry.attempts = nextAttempt;
              metrics.retried += 1;
              mirrorQueue.unshift(entry);
              metrics.pending = mirrorQueue.length;
              const backoff = Math.min(3_000, 120 * 2 ** nextAttempt);
              if (!isConnectionLossMysqlError(err)) {
                await sleep(backoff);
                continue;
              }
              // Connection lost: wait for health monitor or scheduled retry
              scheduleDrain(backoff);
              break;
            } else {
              metrics.failed += 1;
              failed += 1;
            }
          }
        }
      } finally {
        metrics.pending = mirrorQueue.length;
        draining = false;
        activeDrainPromise = null;
      }
      return { flushed, failed };
    })();
    activeDrainPromise = run;
    return run;
  }

  const adapter: CampusMysqlPool = {
    config: { ...config, sslMode, allowPublicKeyRetrieval },
    pool,
    ready: false,
    lastError: null,
    lastPingAt: null,

    async ensureSchema(): Promise<MysqlEnsureSchemaResult> {
      const schemaPath = resolveMysqlSchemaPath(repoRoot);
      const raw = fs.readFileSync(schemaPath, 'utf8');
      const statements = splitMysqlStatements(raw);
      const conn = await pool.getConnection();
      const warnings: Array<{ code: number; message: string }> = [];
      try {
        for (const stmt of statements) {
          await conn.query(stmt);
          const [warnRows] = await conn.query<RowDataPacket[]>('SHOW WARNINGS');
          for (const w of warnRows) {
            const code = Number(w.Code ?? 0);
            // Ignore benign 1050 "Table already exists" from idempotent CREATE TABLE IF NOT EXISTS
            if (code !== 1050) {
              warnings.push({ code, message: String(w.Message ?? '') });
            }
          }
        }
        const [tblRows] = await conn.query<RowDataPacket[]>('SHOW TABLES');
        lastTableCount = tblRows.length;
        adapter.ready = true;
        adapter.lastError = null;
        adapter.lastPingAt = new Date().toISOString();
        if (mirrorQueue.length > 0) {
          scheduleDrain(0);
        }
        return {
          executedStatements: statements.length,
          tableCount: tblRows.length,
          warnings
        };
      } catch (err) {
        adapter.ready = false;
        adapter.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        conn.release();
      }
    },

    async ping(): Promise<boolean> {
      if (closed) return false;
      try {
        await pool.query('SELECT 1 AS ok');
        const wasDown = !adapter.ready;
        adapter.ready = true;
        adapter.lastError = null;
        adapter.lastPingAt = new Date().toISOString();
        if (wasDown && mirrorQueue.length > 0) {
          scheduleDrain(0);
        }
        return true;
      } catch (err) {
        adapter.ready = false;
        adapter.lastError = err instanceof Error ? err.message : String(err);
        adapter.lastPingAt = new Date().toISOString();
        return false;
      }
    },

    async query<T = Record<string, unknown>>(sql: string, params: MysqlParam[] = []): Promise<T[]> {
      try {
        const [rows] = await pool.execute<RowDataPacket[]>(sql, params);
        return rows as unknown as T[];
      } catch (err) {
        if (isConnectionLossMysqlError(err)) {
          adapter.ready = false;
          adapter.lastError = err instanceof Error ? err.message : String(err);
        }
        throw err;
      }
    },

    async execute(sql: string, params: MysqlParam[] = []): Promise<{ affectedRows: number; insertId: number }> {
      try {
        const [res] = await pool.execute<ResultSetHeader>(sql, params);
        return {
          affectedRows: Number(res.affectedRows ?? 0),
          insertId: Number(res.insertId ?? 0)
        };
      } catch (err) {
        if (isConnectionLossMysqlError(err)) {
          adapter.ready = false;
          adapter.lastError = err instanceof Error ? err.message : String(err);
        }
        throw err;
      }
    },

    async withTransaction<T>(
      fn: (conn: PoolConnection) => Promise<T>,
      opts?: MysqlTransactionOptions
    ): Promise<T> {
      const maxRetries = Math.max(0, Math.min(6, opts?.maxRetries ?? 3));
      const baseDelay = Math.max(10, opts?.retryBaseDelayMs ?? 25);
      let lastErr: unknown;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const conn = await pool.getConnection();
        let begun = false;
        try {
          await conn.beginTransaction();
          begun = true;
          const result = await fn(conn);
          await conn.commit();
          return result;
        } catch (err) {
          lastErr = err;
          if (begun) {
            try {
              await conn.rollback();
            } catch {
              // Connection may already be broken; pool will discard it on release/destroy
            }
          }
          if (isConnectionLossMysqlError(err)) {
            adapter.ready = false;
            adapter.lastError = err instanceof Error ? err.message : String(err);
          }
          if (attempt < maxRetries && isRetryableMysqlError(err)) {
            const jitter = Math.floor(Math.random() * baseDelay);
            await sleep(baseDelay * 2 ** attempt + jitter);
            continue;
          }
          throw err;
        } finally {
          conn.release();
        }
      }
      throw lastErr;
    },

    async upsertRow(table, row, conn) {
      const built = buildSafeUpsertSql(table, row);
      if (!built) return;
      const executor = conn ?? pool;
      await executor.execute(built.sql, built.params);
    },

    async deleteById(table, id, tenantId, conn) {
      const { sql, params } = buildSafeDeleteByIdSql(table, id, tenantId);
      const executor = conn ?? pool;
      const [res] = await executor.execute<ResultSetHeader>(sql, params);
      return Number(res.affectedRows ?? 0);
    },

    enqueueMirrorUpsert(table, row) {
      if (closed) return;
      if (!ALLOWED_MIRROR_TABLES.has(table)) {
        recordFailure(new Error(`Unsupported MySQL mirror table: ${table}`));
        metrics.failed += 1;
        return;
      }
      if (mirrorQueue.length >= MAX_MIRROR_QUEUE_SIZE) {
        mirrorQueue.shift();
        metrics.dropped += 1;
      }
      mirrorQueue.push({ kind: 'upsert', table, row: { ...row }, attempts: 0 });
      metrics.enqueued += 1;
      metrics.pending = mirrorQueue.length;
      if (adapter.ready) {
        scheduleDrain(0);
      }
    },

    enqueueMirrorDelete(table, id, tenantId) {
      if (closed) return;
      if (!ALLOWED_MIRROR_TABLES.has(table)) {
        recordFailure(new Error(`Unsupported MySQL mirror table: ${table}`));
        metrics.failed += 1;
        return;
      }
      if (mirrorQueue.length >= MAX_MIRROR_QUEUE_SIZE) {
        mirrorQueue.shift();
        metrics.dropped += 1;
      }
      mirrorQueue.push({ kind: 'delete', table, id, tenantId, attempts: 0 });
      metrics.enqueued += 1;
      metrics.pending = mirrorQueue.length;
      if (adapter.ready) {
        scheduleDrain(0);
      }
    },

    async flushMirrorQueue(timeoutMs = 5_000) {
      const deadline = Date.now() + Math.max(100, timeoutMs);
      let totalFlushed = 0;
      let totalFailed = 0;
      while (!closed && (mirrorQueue.length > 0 || draining || activeDrainPromise !== null) && Date.now() < deadline) {
        if (activeDrainPromise) {
          const res = await activeDrainPromise;
          totalFlushed += res.flushed;
          totalFailed += res.failed;
          continue;
        }
        if (!adapter.ready) {
          const ok = await adapter.ping();
          if (!ok) break;
        }
        const res = await drainMirrorQueue();
        totalFlushed += res.flushed;
        totalFailed += res.failed;
        if (res.flushed === 0 && res.failed === 0 && mirrorQueue.length > 0) {
          await sleep(20);
        }
      }
      return { flushed: totalFlushed, remaining: mirrorQueue.length, failed: totalFailed };
    },

    startHealthMonitor(intervalMs?: number) {
      if (closed || healthTimer) return;
      const ms = Math.max(2_000, intervalMs ?? config.healthCheckIntervalMs ?? 30_000);
      healthTimer = setInterval(() => {
        if (closed) return;
        void adapter.ping().then((ok) => {
          if (ok && mirrorQueue.length > 0) {
            scheduleDrain(0);
          }
        });
      }, ms);
      healthTimer.unref?.();
    },

    stopHealthMonitor() {
      if (healthTimer) {
        clearInterval(healthTimer);
        healthTimer = null;
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    },

    getHealthSnapshot(): MysqlHealthSnapshot {
      return {
        ready: adapter.ready,
        host: config.host,
        port: config.port,
        database: config.database,
        sslMode,
        allowPublicKeyRetrieval,
        tableCount: lastTableCount,
        lastPingAt: adapter.lastPingAt,
        lastError: adapter.lastError,
        mirror: { ...metrics, pending: mirrorQueue.length }
      };
    },

    async close(timeoutMs = 5_000) {
      if (closePromise) return closePromise;
      if (closed) return;
      closePromise = (async () => {
        adapter.stopHealthMonitor();
        const flushTimeout = Math.max(
          100,
          Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 5_000, 5_000)
        );
        if (adapter.ready && (mirrorQueue.length > 0 || draining || activeDrainPromise !== null)) {
          try {
            await Promise.race([
              adapter.flushMirrorQueue(flushTimeout),
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, flushTimeout);
                t.unref?.();
              })
            ]);
          } catch {
            // Best-effort flush before teardown
          }
        }
        closed = true;
        adapter.ready = false;
        try {
          await pool.end();
        } catch {
          // Ignore if pool was already closed
        }
      })();
      return closePromise;
    }
  };

  return adapter;
}

/**
 * Reliable async write-through mirror helper: buffers writes into the pool's bounded retry queue
 * with failure metrics & automatic health recovery rather than silently dropping errors.
 */
export function mirrorCampusRowToMysql(
  mysqlPool: CampusMysqlPool | null | undefined,
  table: string,
  row: Record<string, string | number | null>
): void {
  if (!mysqlPool) return;
  mysqlPool.enqueueMirrorUpsert(table, row);
}

export function mirrorCampusDeleteToMysql(
  mysqlPool: CampusMysqlPool | null | undefined,
  table: string,
  id: string,
  tenantId?: string
): void {
  if (!mysqlPool) return;
  mysqlPool.enqueueMirrorDelete(table, id, tenantId);
}
