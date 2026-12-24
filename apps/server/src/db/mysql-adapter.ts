import fs from 'node:fs';
import path from 'node:path';
import mysql, { type Pool, type PoolOptions } from 'mysql2/promise';

export type CampusDbDriver = 'mysql' | 'sqlite';

export interface MysqlConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  charset: string;
  connectionLimit: number;
}

export interface CampusMysqlPool {
  config: MysqlConnectionConfig;
  pool: Pool;
  ready: boolean;
  lastError: string | null;
  ensureSchema(): Promise<void>;
  ping(): Promise<boolean>;
  upsertRow(table: string, row: Record<string, string | number | null>): Promise<void>;
  close(): Promise<void>;
}

const ALLOWED_MIRROR_TABLES = new Set([
  'users',
  'projects',
  'project_files',
  'project_handoffs',
  'bots',
  'mcp_connectors',
  'org_departments',
  'org_majors',
  'org_group_members',
  'campus_tasks',
  'campus_task_logs',
  'token_quota_policies',
  'token_usage_ledger',
  'campus_resource_grants',
  'ai_audit_logs'
]);

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function resolveDbDriver(): CampusDbDriver {
  const raw = String(process.env.TELO_DB_DRIVER || process.env.DB_DRIVER || '').trim().toLowerCase();
  if (raw === 'mysql') return 'mysql';
  if (raw === 'sqlite') return 'sqlite';
  return String(process.env.MYSQL_HOST || '').trim() ? 'mysql' : 'sqlite';
}

export function readMysqlConfigFromEnv(): MysqlConnectionConfig | null {
  const host = String(process.env.MYSQL_HOST || '').trim();
  if (!host) return null;
  const port = Math.max(1, Math.min(65535, Number(process.env.MYSQL_PORT || '3306') || 3306));
  const user = String(process.env.MYSQL_USER || 'root').trim();
  const password = String(process.env.MYSQL_PASSWORD || '');
  const database = String(process.env.MYSQL_DATABASE || 'telo_campus').trim();
  const charset = String(process.env.MYSQL_CHARSET || 'utf8mb4').trim();
  const connectionLimit = Math.max(2, Math.min(50, Number(process.env.MYSQL_POOL_LIMIT || '10') || 10));
  return { host, port, user, password, database, charset, connectionLimit };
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

export function splitMysqlStatements(sqlContent: string): string[] {
  const stripped = sqlContent
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  return stripped
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createMysqlAdapter(repoRoot: string, explicitConfig?: MysqlConnectionConfig | null): CampusMysqlPool | null {
  const config = explicitConfig ?? readMysqlConfigFromEnv();
  if (!config) return null;

  const allowPublicKeyRetrieval =
    String(process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL || '1').trim() !== '0';
  const useSsl =
    String(process.env.MYSQL_SSL || '').trim() === '1' ||
    String(process.env.MYSQL_SSL || '').trim().toLowerCase() === 'true';

  const poolOpts: PoolOptions = {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    charset: config.charset,
    waitForConnections: true,
    connectionLimit: config.connectionLimit,
    queueLimit: 0,
    connectTimeout: 8_000,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : { allowPublicKeyRetrieval })
  };

  const pool = mysql.createPool(poolOpts);
  const adapter: CampusMysqlPool = {
    config,
    pool,
    ready: false,
    lastError: null,
    async ensureSchema() {
      const schemaPath = resolveMysqlSchemaPath(repoRoot);
      const raw = fs.readFileSync(schemaPath, 'utf8');
      const statements = splitMysqlStatements(raw);
      const conn = await pool.getConnection();
      try {
        for (const stmt of statements) {
          await conn.query(stmt);
        }
        adapter.ready = true;
        adapter.lastError = null;
      } catch (err) {
        adapter.ready = false;
        adapter.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        conn.release();
      }
    },
    async ping() {
      try {
        await pool.query('SELECT 1 AS ok');
        adapter.ready = true;
        adapter.lastError = null;
        return true;
      } catch (err) {
        adapter.ready = false;
        adapter.lastError = err instanceof Error ? err.message : String(err);
        return false;
      }
    },
    async upsertRow(table, row) {
      if (!ALLOWED_MIRROR_TABLES.has(table)) {
        throw new Error(`Unsupported MySQL mirror table: ${table}`);
      }
      const cols = Object.keys(row).filter((c) => SAFE_IDENT_RE.test(c));
      if (cols.length === 0) return;
      const placeholders = cols.map(() => '?').join(', ');
      const colList = cols.map((c) => `\`${c}\``).join(', ');
      const updates = cols
        .filter((c) => c !== 'id')
        .map((c) => `\`${c}\` = VALUES(\`${c}\`)`)
        .join(', ');
      const values = cols.map((c) => row[c] ?? null);
      const sql = updates
        ? `INSERT INTO \`${table}\` (${colList}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updates}`
        : `INSERT IGNORE INTO \`${table}\` (${colList}) VALUES (${placeholders})`;
      await pool.execute(sql, values);
    },
    async close() {
      adapter.ready = false;
      await pool.end();
    }
  };

  return adapter;
}

/**
 * Best-effort async write-through helper so campus governance & task writes mirror cleanly
 * to MySQL when TELO_DB_DRIVER=mysql is configured, without blocking SQLite dev/test execution.
 */
export function mirrorCampusRowToMysql(
  mysqlPool: CampusMysqlPool | null | undefined,
  table: string,
  row: Record<string, string | number | null>
): void {
  if (!mysqlPool || !mysqlPool.ready) return;
  void mysqlPool.upsertRow(table, row).catch(() => {
    // Non-fatal mirror failure is tracked on pool.lastError via periodic health check
  });
}
