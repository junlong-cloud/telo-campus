import type { CampusDbMode } from '@teachcub/shared';
import type { CampusDbDriver } from './mysql-adapter.js';

// ============================================================================
// Storage Mode Resolution (SQLite Dev vs MySQL Mirror vs MySQL Primary)
// ============================================================================

export function resolveDbMode(
  dbDriver: CampusDbDriver,
  env: NodeJS.ProcessEnv = process.env
): CampusDbMode {
  if (dbDriver !== 'mysql') return 'sqlite';
  const raw = String(env.TELO_DB_MODE || env.TEACHCUB_DB_MODE || '')
    .trim()
    .toLowerCase();
  if (raw === 'mysql-mirror' || raw === 'mirror') return 'mysql-mirror';
  // Production MySQL deployments default to authoritative mysql-primary mode
  return 'mysql-primary';
}

export function isMysqlPrimaryStrict(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.TELO_MYSQL_STRICT || '').trim() === '1';
}
