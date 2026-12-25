#!/usr/bin/env node
/**
 * Telo-Campus MySQL 8.0 / 达梦兼容模式建表与连通性自检脚本
 * 用法：设置 MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE 后执行
 *   npm run db:init-mysql
 * 可选参数：
 *   --verify-idempotent   连续执行两遍 DDL 并校验零异常告警与表数量一致
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MIN_EXPECTED_TABLES = 39;

function loadDotEnvIfPresent() {
  const envPath = path.join(repoRoot, '.env');
  if (!fs.existsSync(envPath)) return;
  let content;
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) {
      line = line.slice(7).trim();
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!ENV_KEY_RE.test(key)) continue;
    if (process.env[key] !== undefined) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx >= 0) {
        value = value.slice(0, commentIdx).trim();
      }
    }

    process.env[key] = value;
  }
}

function splitMysqlStatements(sqlContent) {
  const statements = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sqlContent.length; i += 1) {
    const ch = sqlContent[i];
    const next = i + 1 < sqlContent.length ? sqlContent[i + 1] : '';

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
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === '-' && next === '-' && (i + 2 >= sqlContent.length || /\s/.test(sqlContent[i + 2]))) {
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

loadDotEnvIfPresent();

const host = process.env.MYSQL_HOST || '127.0.0.1';
const port = Number(process.env.MYSQL_PORT || 3306);
const user = process.env.MYSQL_USER || 'root';
const password = process.env.MYSQL_PASSWORD || '';
const database = process.env.MYSQL_DATABASE || 'telo_campus';
const rawSsl = String(process.env.MYSQL_SSL || '').trim().toLowerCase();
const sslMode =
  rawSsl === '1' || rawSsl === 'true' || rawSsl === 'required' || rawSsl === 'verify'
    ? 'required'
    : rawSsl === 'skip-verify' || rawSsl === 'insecure' || rawSsl === 'no-verify'
      ? 'skip-verify'
      : 'disabled';
const rawPubKey = String(process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL || '').trim().toLowerCase();
const allowPublicKeyRetrieval =
  rawPubKey === '0' || rawPubKey === 'false'
    ? false
    : rawPubKey === '1' || rawPubKey === 'true'
      ? true
      : sslMode === 'disabled';

const verifyIdempotent = process.argv.includes('--verify-idempotent');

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
const statements = splitMysqlStatements(rawSql);

console.log(
  `[init-mysql] 连接 ${user}@${host}:${port}/${database}（ssl=${sslMode}, allowPublicKeyRetrieval=${allowPublicKeyRetrieval}），准备执行 ${statements.length} 条语句...`
);

const conn = await mysql.createConnection({
  host,
  port,
  user,
  password,
  charset: 'utf8mb4',
  connectTimeout: 10_000,
  allowPublicKeyRetrieval,
  ...(sslMode === 'required'
    ? { ssl: { rejectUnauthorized: true } }
    : sslMode === 'skip-verify'
      ? { ssl: { rejectUnauthorized: false } }
      : {})
});

async function runSchemaPass(passLabel) {
  const unexpectedWarnings = [];
  for (const stmt of statements) {
    await conn.query(stmt);
    const [warnRows] = await conn.query('SHOW WARNINGS');
    for (const w of warnRows) {
      if (Number(w.Code) !== 1050) {
        unexpectedWarnings.push(`${w.Code}: ${w.Message}`);
      }
    }
  }
  const [rows] = await conn.query('SHOW TABLES');
  const tableCount = Array.isArray(rows) ? rows.length : 0;
  console.log(
    `[init-mysql] ${passLabel}：库 ${database} 共 ${tableCount} 张表，非 1050 告警 ${unexpectedWarnings.length} 条。`
  );
  if (unexpectedWarnings.length > 0) {
    for (const w of unexpectedWarnings) console.warn(`  [warn] ${w}`);
  }
  return { tableCount, unexpectedWarnings };
}

try {
  const safeDb = database.replace(/`/g, '');
  try {
    await conn.query(
      `CREATE DATABASE IF NOT EXISTS \`${safeDb}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
  } catch (err) {
    // Non-root campus DB users often have privileges only on the pre-created schema
    if (err?.code !== 'ER_DBACCESS_DENIED_ERROR' && err?.code !== 'ER_ACCESS_DENIED_ERROR') throw err;
  }
  await conn.query(`USE \`${safeDb}\``);

  const pass1 = await runSchemaPass('第 1 轮建表');
  if (verifyIdempotent) {
    const pass2 = await runSchemaPass('第 2 轮幂等复验');
    if (
      pass1.tableCount < MIN_EXPECTED_TABLES ||
      pass2.tableCount < MIN_EXPECTED_TABLES ||
      pass1.tableCount !== pass2.tableCount ||
      pass1.unexpectedWarnings.length > 0 ||
      pass2.unexpectedWarnings.length > 0
    ) {
      console.error(`[init-mysql] 幂等、零告警或表数量校验未通过（要求 >= ${MIN_EXPECTED_TABLES} 张表）`);
      process.exitCode = 1;
    } else {
      console.log(`[init-mysql] 幂等校验通过！库 ${database} 稳定包含 ${pass2.tableCount} 张表且零弃用告警。`);
    }
  } else {
    console.log(`[init-mysql] 完成！库 ${database} 当前共有 ${pass1.tableCount} 张表，连通性与建表全部通过。`);
  }
} finally {
  await conn.end();
}
