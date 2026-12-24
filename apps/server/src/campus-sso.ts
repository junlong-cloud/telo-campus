import crypto from 'node:crypto';
import type { Request } from 'express';
import { Router } from 'express';
import type { UserDTO, UserRole } from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import { DEFAULT_TENANT_ID } from './db.js';
import { generateSessionToken, hashPassword, hashToken, newId } from './crypto.js';
import {
  recordAiAuditLog,
  upsertDepartment,
  upsertMajor,
  upsertOrgMember
} from './campus-org.js';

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
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getConfiguredServiceKey(): string {
  return String(process.env.TELO_CAMPUS_SERVICE_KEY || '').trim();
}

function getConfiguredSsoSecret(): string {
  return String(process.env.TELO_CAMPUS_SSO_SECRET || process.env.TELO_CAMPUS_SERVICE_KEY || '').trim();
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
  if (!secret || !token.startsWith('campus.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as CampusSsoIdentityPayload;
    if (typeof parsed.exp === 'number' && parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    if (!parsed.username && !parsed.sub) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function provisionOrSyncCampusUser(
  appDb: AppDatabase,
  identity: CampusSsoIdentityPayload,
  tenantId = DEFAULT_TENANT_ID
): UserDTO {
  const externalUserId = String(identity.sub || identity.username || '').trim().slice(0, 128);
  const rawUsername = String(identity.username || identity.sub || '')
    .trim()
    .replace(/[^a-zA-Z0-9._@-]/g, '_')
    .slice(0, 64);
  const username = rawUsername || `sso_${externalUserId.slice(0, 16)}`;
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

  let row = appDb.db
    .prepare(
      `SELECT id, tenant_id, username, display_name, role, auth_source, dept_id, major_id, external_user_id, created_at
       FROM users
       WHERE tenant_id = ? AND (external_user_id = ? OR username = ?)
       LIMIT 1`
    )
    .get(tenantId, externalUserId, username) as
    | {
        id: string;
        tenant_id: string;
        username: string;
        display_name: string;
        role: string;
        auth_source: string;
        dept_id?: string | null;
        major_id?: string | null;
        external_user_id?: string | null;
        created_at: string;
      }
    | undefined;

  const now = new Date().toISOString();
  if (!row) {
    const id = newId('usr');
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
        hashPassword(crypto.randomBytes(24).toString('hex')),
        role,
        deptId,
        majorId,
        externalUserId,
        now
      );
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
    row.display_name = displayName;
    row.dept_id = nextDeptId;
    row.major_id = nextMajorId;
  }

  if (deptId || majorId) {
    upsertOrgMember(appDb, tenantId, {
      userId: row.id,
      deptId: deptId ?? row.dept_id ?? null,
      majorId: majorId ?? row.major_id ?? null,
      orgRole: identity.orgRole || (role === 'admin' ? 'campus_admin' : role)
    });
  }

  return {
    id: row.id,
    tenantId: row.tenant_id,
    username: row.username,
    displayName: row.display_name,
    role: (row.role === 'admin' || row.role === 'student' ? row.role : 'teacher') as UserRole,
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
 * 2) Signed HMAC-SHA256 Campus SSO token (`Authorization: Bearer campus.<payload>.<sig>` or `?campusToken=...`).
 */
export function resolveCampusBridgeUser(appDb: AppDatabase, req: Request): UserDTO | null {
  const configuredServiceKey = getConfiguredServiceKey();
  const providedServiceKey = String(req.headers['x-campus-service-key'] || '').trim();
  if (configuredServiceKey && providedServiceKey && timingSafeEqualStr(providedServiceKey, configuredServiceKey)) {
    const rawUid = String(req.headers['x-campus-user-id'] || '').trim();
    const rawUsername = String(req.headers['x-campus-username'] || rawUid).trim();
    if (rawUsername) {
      const roleHeader = String(req.headers['x-campus-role'] || '').trim().toLowerCase();
      const role: UserRole =
        roleHeader === 'admin' || roleHeader === 'student' || roleHeader === 'teacher'
          ? (roleHeader as UserRole)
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
      return provisionOrSyncCampusUser(appDb, {
        sub: rawUid || rawUsername,
        username: rawUsername,
        displayName: decodeHeader(req.headers['x-campus-display-name']) || rawUsername,
        role,
        deptCode: decodeHeader(req.headers['x-campus-dept-code']) || undefined,
        deptName: decodeHeader(req.headers['x-campus-dept-name']) || undefined,
        majorCode: decodeHeader(req.headers['x-campus-major-code']) || undefined,
        majorName: decodeHeader(req.headers['x-campus-major-name']) || undefined,
        orgRole: decodeHeader(req.headers['x-campus-org-role']) || undefined
      });
    }
  }

  const ssoSecret = getConfiguredSsoSecret();
  if (ssoSecret) {
    const authHeader = String(req.headers.authorization || '').trim();
    const bearerToken = authHeader.startsWith('Bearer campus.') ? authHeader.slice(7).trim() : '';
    const queryToken = typeof req.query.campusToken === 'string' ? req.query.campusToken.trim() : '';
    const candidate = bearerToken || queryToken;
    if (candidate) {
      const payload = verifyCampusSsoToken(candidate, ssoSecret);
      if (payload) {
        return provisionOrSyncCampusUser(appDb, payload);
      }
    }
  }

  return null;
}

export function createCampusSsoRouter(appDb: AppDatabase, sessionCookieName: string): Router {
  const router = Router();
  router.post('/campus-sso/exchange', (req, res) => {
    const secret = getConfiguredSsoSecret();
    if (!secret) {
      res.status(503).json({ error: '服务器尚未配置 TELO_CAMPUS_SSO_SECRET 或 TELO_CAMPUS_SERVICE_KEY' });
      return;
    }
    const token = String((req.body as { token?: string })?.token || '').trim();
    const payload = verifyCampusSsoToken(token, secret);
    if (!payload) {
      res.status(401).json({ error: '高校单点登录令牌无效或已过期' });
      return;
    }
    const user = provisionOrSyncCampusUser(appDb, payload);
    const sessionToken = generateSessionToken();
    const now = new Date();
    const expires = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    appDb.db
      .prepare(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(newId('asess'), user.tenantId, user.id, hashToken(sessionToken), expires.toISOString(), now.toISOString());

    res.cookie(sessionCookieName, sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 14 * 24 * 60 * 60 * 1000
    });
    res.json({ ok: true, user, token: sessionToken });
  });
  return router;
}
