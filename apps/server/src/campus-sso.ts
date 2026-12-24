import crypto from 'node:crypto';
import type { Request } from 'express';
import { Router } from 'express';
import type { UserDTO, UserRole } from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import { DEFAULT_TENANT_ID } from './db.js';
import { generateSessionToken, hashPassword, hashToken, newId } from './crypto.js';
import { mirrorCampusDeleteToMysql, mirrorCampusRowToMysql } from './db/mysql-adapter.js';
import {
  recordAiAuditLog,
  upsertDepartment,
  upsertMajor,
  upsertOrgMember
} from './campus-org.js';
import {
  attachOrgRoles,
  MANUAL_LOGOUT_COOKIE_NAME,
  resolveClearSessionCookieOptions,
  resolveSessionCookieOptions
} from './auth.js';

export interface CampusSsoIdentityPayload {
  sub?: string;
  username: string;
  displayName?: string;
  role?: UserRole;
  deptCode?: string;
  deptName?: string;
  majorCode?: string;
  majorName?: string;
  orgRole?: string;
  exp?: number;
  nbf?: number;
  jti?: string;
  alg?: string;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const WEAK_PLACEHOLDER_PATTERNS = [
  /^replace_with_/i,
  /^change_?me/i,
  /^请替换/,
  /^your[_-]/i,
  /^example/i,
  /^default[_-]?secret/i,
  /^secret$/i,
  /^test$/i
];

export function isStrongConfiguredSecret(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 16) return false;
  return !WEAK_PLACEHOLDER_PATTERNS.some((re) => re.test(s));
}

function getConfiguredServiceKey(): string {
  const raw = String(process.env.TELO_CAMPUS_SERVICE_KEY || '').trim();
  return isStrongConfiguredSecret(raw) ? raw : '';
}

function getConfiguredSsoSecret(): string {
  const raw = String(process.env.TELO_CAMPUS_SSO_SECRET || process.env.TELO_CAMPUS_SERVICE_KEY || '').trim();
  return isStrongConfiguredSecret(raw) ? raw : '';
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_REPLAY_CACHE_ENTRIES = 10_000;
const DB_REPLAY_PRUNE_INTERVAL_SEC = 60;
const exchangedTokenDigests = new Map<string, number>();
const lastDbPruneSecByDb = new WeakMap<object, number>();

export function clearSsoReplayMemoryCache(): void {
  exchangedTokenDigests.clear();
}

function pruneReplayCache(nowSec: number): void {
  for (const [k, expSec] of exchangedTokenDigests.entries()) {
    if (expSec <= nowSec) exchangedTokenDigests.delete(k);
  }
  while (exchangedTokenDigests.size >= MAX_REPLAY_CACHE_ENTRIES) {
    const oldest = exchangedTokenDigests.keys().next().value;
    if (!oldest) break;
    exchangedTokenDigests.delete(oldest);
  }
}

function pruneDbReplayTokens(appDb: AppDatabase, nowSec: number, force = false): void {
  const prev = lastDbPruneSecByDb.get(appDb.db) ?? 0;
  if (!force && nowSec - prev < DB_REPLAY_PRUNE_INTERVAL_SEC) return;
  lastDbPruneSecByDb.set(appDb.db, nowSec);
  try {
    const expiredRows = appDb.db
      .prepare('SELECT replay_key FROM sso_consumed_tokens WHERE exp_sec <= ? LIMIT 200')
      .all(nowSec) as Array<{ replay_key: string }>;
    if (expiredRows.length > 0) {
      appDb.db.prepare('DELETE FROM sso_consumed_tokens WHERE exp_sec <= ?').run(nowSec);
      if (appDb.mysqlPool) {
        for (const r of expiredRows) {
          mirrorCampusDeleteToMysql(appDb.mysqlPool, 'sso_consumed_tokens', r.replay_key);
        }
      }
    }
  } catch {
    // Ignore when called against synthetic lightweight test DBs lacking the table
  }
}

function getReplayKey(token: string, jti?: string): string {
  if (jti) {
    const clean = String(jti).trim();
    if (clean.length > 0 && clean.length <= 120) {
      return `jti:${clean}`;
    }
    if (clean.length > 120) {
      return `jtih:${hashToken(clean)}`;
    }
  }
  return `sha:${hashToken(token)}`;
}

export function isSsoTokenExchanged(token: string, jti?: string, appDb?: AppDatabase): boolean {
  const nowSec = Math.floor(Date.now() / 1000);
  pruneReplayCache(nowSec);
  const key = getReplayKey(token, jti);
  const expSec = exchangedTokenDigests.get(key);
  if (expSec !== undefined && expSec > nowSec) {
    return true;
  }
  if (appDb) {
    pruneDbReplayTokens(appDb, nowSec);
    try {
      const row = appDb.db
        .prepare('SELECT exp_sec FROM sso_consumed_tokens WHERE replay_key = ? LIMIT 1')
        .get(key) as { exp_sec?: number } | undefined;
      if (row && Number(row.exp_sec ?? 0) > nowSec) {
        exchangedTokenDigests.set(key, Number(row.exp_sec));
        return true;
      }
    } catch {
      // Fallback safely if table is unavailable
    }
  }
  return false;
}

function markSsoTokenExchanged(
  token: string,
  jti: string | undefined,
  expSec: number,
  appDb?: AppDatabase
): boolean {
  const nowSec = Math.floor(Date.now() / 1000);
  pruneReplayCache(nowSec);
  const key = getReplayKey(token, jti);
  const prevExp = exchangedTokenDigests.get(key);
  if (prevExp !== undefined && prevExp > nowSec) {
    return false;
  }
  const storedExp = Math.max(Math.floor(expSec), nowSec + 60);
  if (appDb) {
    pruneDbReplayTokens(appDb, nowSec);
    try {
      appDb.db
        .prepare('DELETE FROM sso_consumed_tokens WHERE replay_key = ? AND exp_sec <= ?')
        .run(key, nowSec);
      const ins = appDb.db
        .prepare('INSERT OR IGNORE INTO sso_consumed_tokens (replay_key, exp_sec) VALUES (?, ?)')
        .run(key, storedExp);
      if (Number(ins.changes ?? 0) === 0) {
        const existing = appDb.db
          .prepare('SELECT exp_sec FROM sso_consumed_tokens WHERE replay_key = ? LIMIT 1')
          .get(key) as { exp_sec?: number } | undefined;
        if (existing && Number(existing.exp_sec ?? 0) > nowSec) {
          exchangedTokenDigests.set(key, Number(existing.exp_sec));
        }
        return false;
      }
      mirrorCampusRowToMysql(appDb.mysqlPool, 'sso_consumed_tokens', {
        replay_key: key,
        exp_sec: storedExp
      });
    } catch {
      // Fall back to in-memory cache if synthetic DB lacks sso_consumed_tokens
    }
  }
  exchangedTokenDigests.set(key, storedExp);
  return true;
}

export function isSecureCookieRequest(req: Request): boolean {
  if (process.env.TELO_COOKIE_SECURE === '1') return true;
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  return proto === 'https';
}

/**
 * Sign a compact HMAC-SHA256 Campus SSO token (`campus.<b64urlPayload>.<b64urlSig>`)
 * suitable for RuoYi backend-to-backend calls or iframe SSO embedding.
 */
export function signCampusSsoToken(
  payload: CampusSsoIdentityPayload,
  secret: string,
  ttlSeconds = 3600
): string {
  const body = {
    ...payload,
    exp: payload.exp ?? Math.floor(Date.now() / 1000) + ttlSeconds
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `campus.${encoded}.${sig}`;
}

export function verifyCampusSsoToken(token: string, secret: string): CampusSsoIdentityPayload | null {
  if (!isStrongConfiguredSecret(secret) || !token.startsWith('campus.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, encoded, sig] = parts;
  if (!encoded || !sig || !BASE64URL_RE.test(encoded) || !BASE64URL_RE.test(sig)) return null;
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const rawJson = Buffer.from(encoded, 'base64url').toString('utf8');
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (
      Object.prototype.hasOwnProperty.call(parsed, '__proto__') ||
      Object.prototype.hasOwnProperty.call(parsed, 'constructor') ||
      Object.prototype.hasOwnProperty.call(parsed, 'prototype')
    ) {
      return null;
    }
    const payload = parsed as CampusSsoIdentityPayload;
    // Reject algorithm-confusion attempts (only absent or HS256 permitted)
    if (payload.alg !== undefined && String(payload.alg).toUpperCase() !== 'HS256') {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    // Require explicit finite expiration timestamp
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
      return null;
    }
    if (typeof payload.nbf === 'number' && (!Number.isFinite(payload.nbf) || payload.nbf > nowSec + 60)) {
      return null;
    }
    if (!payload.username && !payload.sub) return null;
    return payload;
  } catch {
    return null;
  }
}

export function provisionOrSyncCampusUser(
  appDb: AppDatabase,
  identity: CampusSsoIdentityPayload,
  tenantId = DEFAULT_TENANT_ID
): UserDTO | null {
  const externalUserId = String(identity.sub || identity.username || '').trim().slice(0, 128);
  const rawUsername = String(identity.username || identity.sub || '')
    .trim()
    .replace(/[^a-zA-Z0-9._@-]/g, '_')
    .slice(0, 64);
  let username = rawUsername || `sso_${externalUserId.slice(0, 16)}`;
  const displayName = String(identity.displayName || username).trim().slice(0, 128);
  const role: UserRole =
    identity.role === 'admin' || identity.role === 'student' || identity.role === 'teacher'
      ? identity.role
      : 'teacher';

  let deptId: string | null = null;
  let majorId: string | null = null;
  if (identity.deptCode) {
    const dept = upsertDepartment(appDb, tenantId, {
      code: identity.deptCode,
      name: identity.deptName || identity.deptCode
    });
    deptId = dept.id;
    if (identity.majorCode) {
      const maj = upsertMajor(appDb, tenantId, {
        deptId: dept.id,
        code: identity.majorCode,
        name: identity.majorName || identity.majorCode
      });
      majorId = maj.id;
    }
  }

  type ProvisionRow = {
    id: string;
    tenant_id: string;
    username: string;
    display_name: string;
    role: string;
    auth_source: string;
    disabled?: number;
    dept_id?: string | null;
    major_id?: string | null;
    external_user_id?: string | null;
    created_at: string;
  };

  // Match strictly by external_user_id first; only match by username on existing SSO accounts
  // to prevent an external SSO login with username='admin' from hijacking a local super-admin account.
  let row = appDb.db
    .prepare(
      `SELECT id, tenant_id, username, display_name, role, auth_source, disabled, dept_id, major_id, external_user_id, created_at
       FROM users
       WHERE tenant_id = ? AND external_user_id = ?
       LIMIT 1`
    )
    .get(tenantId, externalUserId) as ProvisionRow | undefined;

  if (!row) {
    const byUsername = appDb.db
      .prepare(
        `SELECT id, tenant_id, username, display_name, role, auth_source, disabled, dept_id, major_id, external_user_id, created_at
         FROM users
         WHERE tenant_id = ? AND username = ?
         LIMIT 1`
      )
      .get(tenantId, username) as ProvisionRow | undefined;
    if (byUsername) {
      if (byUsername.auth_source === 'sso' && (!byUsername.external_user_id || byUsername.external_user_id === externalUserId)) {
        row = byUsername;
      } else {
        // Collision with a local account or another SSO external_user_id -> never hijack; isolate username
        const suffix = hashToken(externalUserId).slice(0, 8);
        username = `sso_${username.slice(0, 48)}_${suffix}`;
      }
    }
  }

  // Disabled users MUST NOT authenticate through SSO or service-key headers
  if (row && Number(row.disabled ?? 0) !== 0) {
    return null;
  }

  const now = new Date().toISOString();
  if (!row) {
    const id = newId('usr');
    const passwordHash = hashPassword(crypto.randomBytes(24).toString('hex'));
    appDb.db
      .prepare(
        `INSERT INTO users (
          id, tenant_id, username, display_name, password_hash, role, auth_source,
          disabled, dept_id, major_id, external_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'sso', 0, ?, ?, ?, ?)`
      )
      .run(
        id,
        tenantId,
        username,
        displayName,
        passwordHash,
        role,
        deptId,
        majorId,
        externalUserId,
        now
      );
    mirrorCampusRowToMysql(appDb.mysqlPool, 'users', {
      id,
      tenant_id: tenantId,
      username,
      display_name: displayName,
      password_hash: passwordHash,
      role,
      auth_source: 'sso',
      disabled: 0,
      allowed_expert_ids_json: null,
      dept_id: deptId,
      major_id: majorId,
      external_user_id: externalUserId,
      created_at: now
    });
    appDb.ensureUserDefaults(tenantId, id);
    recordAiAuditLog(appDb, {
      tenantId,
      userId: id,
      deptId,
      majorId,
      actorName: displayName,
      action: 'sso_provision',
      targetType: 'user',
      targetId: id,
      summary: `通过高校统一身份/若依网关自动开通账号：${displayName}（${username}）`
    });
    row = {
      id,
      tenant_id: tenantId,
      username,
      display_name: displayName,
      role,
      auth_source: 'sso',
      disabled: 0,
      dept_id: deptId,
      major_id: majorId,
      external_user_id: externalUserId,
      created_at: now
    };
  } else {
    const nextDeptId = deptId ?? row.dept_id ?? null;
    const nextMajorId = majorId ?? row.major_id ?? null;
    appDb.db
      .prepare(
        `UPDATE users
         SET display_name = ?, dept_id = ?, major_id = ?, external_user_id = COALESCE(external_user_id, ?)
         WHERE id = ?`
      )
      .run(displayName, nextDeptId, nextMajorId, externalUserId, row.id);
    const updatedUser = appDb.db
      .prepare(
        `SELECT id, tenant_id, username, display_name, password_hash, role, auth_source,
                disabled, allowed_expert_ids_json, dept_id, major_id, external_user_id, created_at
         FROM users WHERE id = ? LIMIT 1`
      )
      .get(row.id) as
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
    if (updatedUser) {
      mirrorCampusRowToMysql(appDb.mysqlPool, 'users', {
        id: updatedUser.id,
        tenant_id: updatedUser.tenant_id,
        username: updatedUser.username,
        display_name: updatedUser.display_name,
        password_hash: updatedUser.password_hash,
        role: updatedUser.role || 'teacher',
        auth_source: updatedUser.auth_source || 'sso',
        disabled: Number(updatedUser.disabled ?? 0),
        allowed_expert_ids_json: updatedUser.allowed_expert_ids_json ?? null,
        dept_id: updatedUser.dept_id ?? null,
        major_id: updatedUser.major_id ?? null,
        external_user_id: updatedUser.external_user_id ?? null,
        created_at: updatedUser.created_at
      });
    }
    row.display_name = displayName;
    row.dept_id = nextDeptId;
    row.major_id = nextMajorId;
  }

  const effectiveRole: UserRole =
    row.role === 'admin' || row.role === 'student' ? (row.role as UserRole) : 'teacher';

  if (deptId || majorId) {
    // Prevent non-admin users from self-escalating org_role to campus_admin via identity claim
    const requestedOrgRole = String(identity.orgRole || '').trim().toLowerCase();
    let safeOrgRole = requestedOrgRole || (effectiveRole === 'admin' ? 'campus_admin' : effectiveRole);
    if (safeOrgRole === 'campus_admin' && effectiveRole !== 'admin') {
      safeOrgRole = effectiveRole;
    }
    upsertOrgMember(appDb, tenantId, {
      userId: row.id,
      deptId: deptId ?? row.dept_id ?? null,
      majorId: majorId ?? row.major_id ?? null,
      orgRole: safeOrgRole
    });
  }

  return {
    id: row.id,
    tenantId: row.tenant_id,
    username: row.username,
    displayName: row.display_name,
    role: effectiveRole,
    authSource: row.auth_source === 'sso' ? 'sso' : 'local',
    deptId: row.dept_id || null,
    majorId: row.major_id || null,
    externalUserId: row.external_user_id || null,
    createdAt: row.created_at
  };
}

/**
 * Resolve an authenticated Campus user from either:
 * 1) Trusted RuoYi/School backend headers (`X-Campus-Service-Key` + `X-Campus-User-Id`/`X-Campus-Username`);
 * 2) Signed HMAC-SHA256 Campus SSO token (`Authorization: Bearer campus.<payload>.<sig>`).
 * NOTE: URL query `?campusToken=...` is intentionally NOT accepted on API endpoints (use POST /api/auth/campus-sso/exchange).
 */
export function resolveCampusBridgeUser(appDb: AppDatabase, req: Request): UserDTO | null {
  const configuredServiceKey = getConfiguredServiceKey();
  const providedServiceKey = String(req.headers['x-campus-service-key'] || '').trim();
  if (configuredServiceKey && providedServiceKey && timingSafeEqualStr(providedServiceKey, configuredServiceKey)) {
    const rawUid = String(req.headers['x-campus-user-id'] || '').trim();
    const rawUsername = String(req.headers['x-campus-username'] || rawUid).trim();
    if (rawUsername) {
      const roleHeader = String(req.headers['x-campus-role'] || '').trim().toLowerCase();
      const allowHeaderAdmin = process.env.TELO_CAMPUS_ALLOW_HEADER_ADMIN === '1';
      let role: UserRole =
        roleHeader === 'student' || roleHeader === 'teacher'
          ? (roleHeader as UserRole)
          : roleHeader === 'admin' && allowHeaderAdmin
            ? 'admin'
            : 'teacher';
      const decodeHeader = (val: unknown): string => {
        const s = String(val || '').trim();
        if (!s) return '';
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      };
      let rawOrgRole = decodeHeader(req.headers['x-campus-org-role']) || undefined;
      if (!allowHeaderAdmin && rawOrgRole && rawOrgRole.toLowerCase() === 'campus_admin') {
        rawOrgRole = 'teacher';
      }
      if (roleHeader === 'admin' && !allowHeaderAdmin) {
        role = 'teacher';
      }
      return provisionOrSyncCampusUser(appDb, {
        sub: rawUid || rawUsername,
        username: rawUsername,
        displayName: decodeHeader(req.headers['x-campus-display-name']) || rawUsername,
        role,
        deptCode: decodeHeader(req.headers['x-campus-dept-code']) || undefined,
        deptName: decodeHeader(req.headers['x-campus-dept-name']) || undefined,
        majorCode: decodeHeader(req.headers['x-campus-major-code']) || undefined,
        majorName: decodeHeader(req.headers['x-campus-major-name']) || undefined,
        orgRole: rawOrgRole
      });
    }
  }

  const ssoSecret = getConfiguredSsoSecret();
  if (ssoSecret) {
    const authHeader = String(req.headers.authorization || '').trim();
    const bearerMatch = /^bearer\s+(campus\.\S+)$/i.exec(authHeader);
    const bearerToken = bearerMatch ? bearerMatch[1]! : '';
    if (bearerToken) {
      const payload = verifyCampusSsoToken(bearerToken, ssoSecret);
      if (payload && !isSsoTokenExchanged(bearerToken, payload.jti, appDb)) {
        return provisionOrSyncCampusUser(appDb, payload);
      }
    }
  }

  return null;
}

export function createCampusSsoRouter(appDb: AppDatabase, sessionCookieName: string): Router {
  const router = Router();
  router.post('/campus-sso/exchange', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    const secret = getConfiguredSsoSecret();
    if (!secret) {
      res.status(503).json({ error: '服务器尚未配置安全强度的 TELO_CAMPUS_SSO_SECRET 或 TELO_CAMPUS_SERVICE_KEY' });
      return;
    }
    const token = String((req.body as { token?: string })?.token || '').trim();
    const payload = verifyCampusSsoToken(token, secret);
    if (!payload) {
      res.status(401).json({ error: '高校单点登录令牌无效或已过期' });
      return;
    }
    if (!markSsoTokenExchanged(token, payload.jti, Number(payload.exp), appDb)) {
      res.status(401).json({ error: '该高校单点登录令牌已被使用，请重新发起单点登录' });
      return;
    }
    const user = provisionOrSyncCampusUser(appDb, payload);
    if (!user) {
      res.status(403).json({ error: '该账号已被停用，请联系校级管理员' });
      return;
    }
    const sessionToken = generateSessionToken();
    const now = new Date();
    const expires = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    appDb.db
      .prepare(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(newId('asess'), user.tenantId, user.id, hashToken(sessionToken), expires.toISOString(), now.toISOString());

    res.cookie(
      sessionCookieName,
      sessionToken,
      resolveSessionCookieOptions(req, 14 * 24 * 60 * 60 * 1000)
    );
    res.clearCookie(MANUAL_LOGOUT_COOKIE_NAME, resolveClearSessionCookieOptions(req));
    res.json({ ok: true, user: attachOrgRoles(appDb, user), token: sessionToken });
  });
  return router;
}
