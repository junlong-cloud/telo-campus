#!/usr/bin/env node
/**
 * Telo-Campus MySQL 8.0 / 达梦兼容模式建表与连通性自检脚本
 * 用法：设置 MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE 后执行
 *   npm run db:init-mysql
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function loadDotEnvIfPresent() {
  const envPath = path.join(repoRoot, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadDotEnvIfPresent();

const host = process.env.MYSQL_HOST || '127.0.0.1';
const port = Number(process.env.MYSQL_PORT || 3306);
const user = process.env.MYSQL_USER || 'root';
const password = process.env.MYSQL_PASSWORD || '';
const database = process.env.MYSQL_DATABASE || 'telo_campus';

const schemaCandidates = [
  path.join(repoRoot, 'apps', 'server', 'src', 'db', 'schema.mysql.sql'),
  path.join(repoRoot, 'apps', 'server', 'dist', 'db', 'schema.mysql.sql')
];
const schemaPath = schemaCandidates.find((p) => fs.existsSync(p));
if (!schemaPath) {
  console.error('[init-mysql] 未找到 schema.mysql.sql');
  process.exit(1);
}

const rawSql = fs.readFileSync(schemaPath, 'utf8');
const statements = rawSql
  .split(/\r?\n/)
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')
  .split(/;\s*(?:\r?\n|$)/)
  .map((s) => s.trim())
  .filter(Boolean);

console.log(`[init-mysql] 连接 ${user}@${host}:${port}/${database}，准备执行 ${statements.length} 条建表语句...`);

const allowPublicKeyRetrieval = String(process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL || '1').trim() !== '0';
const useSsl = String(process.env.MYSQL_SSL || '').trim() === '1' || String(process.env.MYSQL_SSL || '').trim().toLowerCase() === 'true';

const conn = await mysql.createConnection({
  host,
  port,
  user,
  password,
  charset: 'utf8mb4',
  ...(useSsl ? { ssl: { rejectUnauthorized: false } } : { allowPublicKeyRetrieval })
});

try {
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database.replace(/`/g, '')}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } catch (err) {
    // Non-root campus DB users often have privileges only on the pre-created schema
    if (err?.code !== 'ER_DBACCESS_DENIED_ERROR') throw err;
  }
  await conn.query(`USE \`${database.replace(/`/g, '')}\``);
  for (const stmt of statements) {
    await conn.query(stmt);
  }
  const [rows] = await conn.query('SHOW TABLES');
  const tableCount = Array.isArray(rows) ? rows.length : 0;
  console.log(`[init-mysql] 完成！库 ${database} 当前共有 ${tableCount} 张表，连通性与建表全部通过。`);
} finally {
  await conn.end();
}
