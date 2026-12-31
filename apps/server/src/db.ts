import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CampusDbMode, UserSettingsDTO } from '@teachcub/shared';
import { hashPassword, newId, SecretBox, verifyPassword } from './crypto.js';
import {
  createMysqlAdapter,
  mirrorCampusRowToMysql,
  resolveDbDriver,
  type CampusDbDriver,
  type CampusMysqlPool
} from './db/mysql-adapter.js';
import {
  createCampusMysqlRepository,
  type CampusMysqlRepository
} from './db/campus-mysql-repo.js';
import {
  createCampusDataStore,
  hydrateSqliteCacheFromMysqlPrimary,
  type CampusDataStore,
  type MysqlPrimaryBootstrapReport
} from './db/campus-store.js';
import { resolveDbMode } from './db/storage-mode.js';

export const DEFAULT_TENANT_ID = 'tenant-default';

export const DEFAULT_USER_SETTINGS: UserSettingsDTO = {
  language: 'zh-CN',
  themeMode: 'light',
  fontFamily: '系统默认无衬线',
  fontSize: '标准 (14px)',
  sidebarScheduled: true,
  sidebarExperts: true,
  sidebarSkills: true,
  sidebarKb: true,
  showThinking: true,
  autoCollapseThinking: true,
  transcriptDensity: 'comfortable',
  contextDisplay: 'remaining',
  defaultMode: 'agent',
  defaultPermission: 'accept-edits',
  defaultModel: 'deepseek-flash',
  thinkingLevel: 'default',
  globalInstructions: '',
  memoryEnabled: true,
  keepAwake: false,
  preventScreenSleep: false,
  autoTitleModel: '',
  predictNextInput: false,
  enhancePromptModel: '',
  desktopCloseToTray: true
};

export interface AppDatabase {
  db: DatabaseSync;
  dbDriver: CampusDbDriver;
  dbMode: CampusDbMode;
  mysqlPool: CampusMysqlPool | null;
  mysqlRepo: CampusMysqlRepository | null;
  campusStore: CampusDataStore;
  getPrimaryBootstrapReport(): MysqlPrimaryBootstrapReport | null;
  repoRoot: string;
  dataDir: string;
  uploadsDir: string;
  cacheDir: string;
  secretBox: SecretBox;
  defaultAgentPrompt: string;
  ensureUserDefaults(tenantId: string, userId: string): void;
  close(): void;
  closeAsync(timeoutMs?: number): Promise<void>;
}

function loadDefaultAgentMd(repoRoot: string): string {
  const candidates = [
    path.join(repoRoot, 'assets', 'presets', 'AGENT.md'),
    path.resolve(process.cwd(), 'assets', 'presets', 'AGENT.md'),
    path.resolve(process.cwd(), '..', '..', 'assets', 'presets', 'AGENT.md')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8').trim();
    }
  }
  return '';
}

export const INSTALL_MARKER_FILE = '.telo-initialized';

export function resolveStorageConfigPath(repoRoot: string): string {
  const desktopUserData = (process.env.TELO_DESKTOP_USER_DATA_DIR || '').trim();
  const baseDir = desktopUserData ? path.resolve(desktopUserData) : path.join(repoRoot, 'data');
  return path.join(baseDir, 'storage-path.json');
}

export interface StoragePathConfig {
  dataDir: string;
  initializedFromExisting?: boolean;
  updatedAt?: string;
}

export function readStoragePathConfig(repoRoot: string): StoragePathConfig | null {
  try {
    const cfgPath = resolveStorageConfigPath(repoRoot);
    if (!fs.existsSync(cfgPath)) return null;
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      dataDir?: string;
      initializedFromExisting?: boolean;
      updatedAt?: string;
    };
    const candidate = (raw.dataDir || '').trim();
    if (!candidate) return null;
    return {
      dataDir: path.resolve(candidate),
      initializedFromExisting: Boolean(raw.initializedFromExisting),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined
    };
  } catch {
    return null;
  }
}

export function readConfiguredDataDir(repoRoot: string): string | null {
  return readStoragePathConfig(repoRoot)?.dataDir ?? null;
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrChildPath(target: string, parent: string): boolean {
  const normTarget = normalizePathForCompare(target);
  const normParent = normalizePathForCompare(parent);
  if (!normParent) return false;
  if (normTarget === normParent) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return normTarget.startsWith(normParent + sep);
}

function isStrictChildPath(target: string, parent: string): boolean {
  const normTarget = normalizePathForCompare(target);
  const normParent = normalizePathForCompare(parent);
  if (!normParent || normTarget === normParent) return false;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return normTarget.startsWith(normParent + sep);
}

function isBlockedSystemDirectory(resolved: string): boolean {
  const parsed = path.parse(resolved);
  if (normalizePathForCompare(resolved) === normalizePathForCompare(parsed.root)) {
    return true;
  }
  if (process.platform === 'win32') {
    const sysDrive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
    const blockedWinRoots = [
      `${sysDrive}\\Windows`,
      `${sysDrive}\\Program Files`,
      `${sysDrive}\\Program Files (x86)`,
      `${sysDrive}\\ProgramData`,
      `${sysDrive}\\System Volume Information`,
      `${sysDrive}\\$Recycle.Bin`,
      `${sysDrive}\\Recovery`,
      `${sysDrive}\\PerfLogs`
    ];
    if (blockedWinRoots.some((b) => isSameOrChildPath(resolved, b))) {
      return true;
    }
    // Also reject any drive's Program Files / Windows / System Volume Information
    const parts = resolved.split(/[\\/]+/).filter(Boolean);
    const topSeg = (parts[1] || '').toLowerCase();
    if (
      topSeg === 'windows' ||
      topSeg === 'program files' ||
      topSeg === 'program files (x86)' ||
      topSeg === 'programdata' ||
      topSeg === 'system volume information' ||
      topSeg === '$recycle.bin'
    ) {
      return true;
    }
    return false;
  }

  const blockedPosixRoots = [
    '/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/lib64',
    '/var',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/root',
    '/run',
    '/System',
    '/Library',
    '/Applications'
  ];
  return blockedPosixRoots.some((b) => isSameOrChildPath(resolved, b));
}

function resolveCanonicalWithExistingAncestor(resolved: string): string {
  const missingParts: string[] = [];
  let probe = resolved;
  while (true) {
    if (fs.existsSync(probe)) {
      const realBase = fs.realpathSync(probe);
      return missingParts.length > 0 ? path.join(realBase, ...missingParts.reverse()) : realBase;
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      return resolved;
    }
    missingParts.push(path.basename(probe));
    probe = parent;
  }
}

function isAllowedStorageLocation(
  candidate: string,
  context: { repoRoot: string; dataDir?: string }
): boolean {
  if (isBlockedSystemDirectory(candidate)) return false;

  const extraRoots = (process.env.TELO_STORAGE_ALLOWED_ROOTS || '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s));
  for (const root of extraRoots) {
    if (isSameOrChildPath(candidate, root)) return true;
  }

  const homeDir = os.homedir();
  if (homeDir && isStrictChildPath(candidate, homeDir)) {
    return true;
  }

  const desktopUserData = (process.env.TELO_DESKTOP_USER_DATA_DIR || '').trim();
  if (desktopUserData && isSameOrChildPath(candidate, path.resolve(desktopUserData))) {
    return true;
  }

  if (context.dataDir) {
    const resolvedCurrent = path.resolve(context.dataDir);
    if (isSameOrChildPath(candidate, resolvedCurrent)) return true;
    const parent = path.dirname(resolvedCurrent);
    if (
      parent &&
      normalizePathForCompare(parent) !== normalizePathForCompare(path.parse(parent).root) &&
      !isBlockedSystemDirectory(parent) &&
      isStrictChildPath(candidate, parent)
    ) {
      return true;
    }
  }

  if (context.repoRoot) {
    const repoData = path.join(path.resolve(context.repoRoot), 'data');
    if (isSameOrChildPath(candidate, repoData)) return true;
  }

  // On Windows, allow dedicated data folders on non-system drives (e.g. D:\TeloData), never drive root itself
  if (process.platform === 'win32') {
    const sysDrive = (process.env.SystemDrive || 'C:').toLowerCase().replace(/[\\/]+$/, '');
    const parsed = path.parse(candidate);
    const drive = parsed.root.toLowerCase().replace(/[\\/]+$/, '');
    if (drive && /^[a-z]:$/.test(drive) && drive !== sysDrive) {
      const rest = candidate.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
      if (rest.length >= 1) return true;
    }
  }

  return false;
}

export function validateStorageTargetDir(
  rawDir: string,
  context: { repoRoot: string; dataDir?: string }
): { ok: true; resolved: string } | { ok: false; error: string } {
  const trimmed = (rawDir || '').trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > 320) {
    return { ok: false, error: '请输入有效的数据保存路径' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: '数据保存路径必须为绝对路径' };
  }
  const resolved = path.resolve(trimmed);
  if (!isAllowedStorageLocation(resolved, context)) {
    return {
      ok: false,
      error: '该路径不在允许的数据存储目录范围内，请选择用户目录或非系统盘的独立子目录'
    };
  }
  let canonical: string;
  try {
    canonical = resolveCanonicalWithExistingAncestor(resolved);
  } catch {
    return { ok: false, error: '无法校验目标路径，请确认父目录存在且可访问' };
  }
  if (!isAllowedStorageLocation(canonical, context)) {
    return {
      ok: false,
      error: '目标路径或其符号链接指向系统受限目录，已拒绝保存'
    };
  }
  return { ok: true, resolved: canonical };
}

export interface InitialAdminPasswordResolution {
  password: string;
  usedCustom: boolean;
  warning?: string;
}

const WEAK_ADMIN_PASSWORD_PATTERNS = [/^replace_with_/i, /^change_?me/i, /^请替换/];

export function resolveInitialAdminPassword(dbDriver: CampusDbDriver): InitialAdminPasswordResolution {
  const rawEnv = String(process.env.TELO_INITIAL_ADMIN_PASSWORD || '').trim();
  const isProdOrMysql =
    dbDriver === 'mysql' || String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';

  if (rawEnv.length >= 8) {
    const isWeakOrPlaceholder =
      rawEnv === 'admin123' || WEAK_ADMIN_PASSWORD_PATTERNS.some((re) => re.test(rawEnv));
    return {
      password: rawEnv,
      usedCustom: true,
      ...(isWeakOrPlaceholder
        ? {
            warning:
              '[Telo-Campus Security] 警告：环境变量 TELO_INITIAL_ADMIN_PASSWORD 使用了默认弱口令或占位串，请尽快替换为 8 位以上高熵强口令并在首次登录后修改 admin 密码。'
          }
        : {})
    };
  }

  if (rawEnv.length > 0) {
    return {
      password: 'admin123',
      usedCustom: false,
      warning: `[Telo-Campus Security] 警告：环境变量 TELO_INITIAL_ADMIN_PASSWORD 长度不足 8 位（当前 ${rawEnv.length} 位），已忽略并回退至默认开发口令 admin123；生产部署请配置 8 位以上强口令并在首次登录后改密。`
    };
  }

  if (isProdOrMysql) {
    return {
      password: 'admin123',
      usedCustom: false,
      warning:
        '[Telo-Campus Security] 警告：当前处于生产或 MySQL 模式但未配置 TELO_INITIAL_ADMIN_PASSWORD，首次初始化仍使用默认弱口令 admin123！请配置 8 位以上强口令并在首次登录后立即修改 admin 密码。'
    };
  }

  return { password: 'admin123', usedCustom: false };
}

export function mirrorInitialTenantsAndUsersToMysql(
  db: DatabaseSync,
  mysqlPool: CampusMysqlPool | null | undefined
): { tenants: number; users: number } {
  if (!mysqlPool) return { tenants: 0, users: 0 };
  let tenantCount = 0;
  let userCount = 0;
  try {
    const tenantRows = db
      .prepare('SELECT id, name, sso_enabled, sso_config_json, created_at FROM tenants')
      .all() as Array<{
      id: string;
      name: string;
      sso_enabled?: number | null;
      sso_config_json?: string | null;
      created_at: string;
    }>;
    for (const t of tenantRows) {
      mirrorCampusRowToMysql(mysqlPool, 'tenants', {
        id: t.id,
        name: t.name,
        sso_enabled: Number(t.sso_enabled ?? 0),
        sso_config_json: t.sso_config_json ?? '{}',
        created_at: t.created_at
      });
      tenantCount += 1;
    }

    const userRows = db
      .prepare(
        `SELECT id, tenant_id, username, display_name, password_hash, role, auth_source,
                disabled, allowed_expert_ids_json, dept_id, major_id, external_user_id, created_at
         FROM users`
      )
      .all() as Array<{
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
    }>;
    for (const u of userRows) {
      mirrorCampusRowToMysql(mysqlPool, 'users', {
        id: u.id,
        tenant_id: u.tenant_id,
        username: u.username,
        display_name: u.display_name,
        password_hash: u.password_hash,
        role: u.role || 'teacher',
        auth_source: u.auth_source || 'local',
        disabled: Number(u.disabled ?? 0),
        allowed_expert_ids_json: u.allowed_expert_ids_json ?? null,
        dept_id: u.dept_id ?? null,
        major_id: u.major_id ?? null,
        external_user_id: u.external_user_id ?? null,
        created_at: u.created_at
      });
      userCount += 1;
    }
  } catch {
    // Non-fatal if SQLite handle was closed concurrently during short-lived shutdown
  }
  return { tenants: tenantCount, users: userCount };
}

export function initDatabase(options?: { dataDir?: string; repoRoot?: string }): AppDatabase {
  const repoRoot = options?.repoRoot ?? path.resolve(process.cwd(), '..', '..');
  const explicitDataDir = options?.dataDir || process.env.TEACHCUB_DATA_DIR || '';
  const storageCfg = !explicitDataDir ? readStoragePathConfig(repoRoot) : null;
  let configuredDir: string | null = null;
  if (storageCfg?.dataDir) {
    const checked = validateStorageTargetDir(storageCfg.dataDir, { repoRoot });
    if (!checked.ok) {
      throw new Error(`已配置的存储路径未通过安全校验，服务已拒绝启动。请检查 storage-path.json 或改用环境变量 TEACHCUB_DATA_DIR。`);
    }
    configuredDir = checked.resolved;
  }
  const defaultDataDir = path.join(repoRoot, 'data');
  const dataDir = explicitDataDir ? path.resolve(explicitDataDir) : configuredDir ?? defaultDataDir;

  const redirectedFromExistingInstall = Boolean(
    process.env.TELO_EXISTING_INSTALL_REDIRECT === '1' ||
      (configuredDir &&
        normalizePathForCompare(configuredDir) !== normalizePathForCompare(defaultDataDir) &&
        (storageCfg?.initializedFromExisting ||
          fs.existsSync(path.join(defaultDataDir, 'teachcub.db')) ||
          fs.existsSync(path.join(defaultDataDir, INSTALL_MARKER_FILE))))
  );
  const existingTargetMarker = fs.existsSync(path.join(dataDir, INSTALL_MARKER_FILE));
  const targetDbPath = path.join(dataDir, 'teachcub.db');
  const allowEmptyInit = process.env.TELO_ALLOW_EMPTY_INIT === '1';

  if (redirectedFromExistingInstall && !fs.existsSync(targetDbPath) && !allowEmptyInit) {
    throw new Error(
      '检测到已有安装切换到空的数据目录，为防止默认管理员账号被重置，服务已拒绝启动。请先将原有数据目录中的 teachcub.db 与密钥文件迁移至新目录，或显式设置 TELO_ALLOW_EMPTY_INIT=1 确认全新初始化。'
    );
  }

  const uploadsDir = path.join(dataDir, 'uploads');
  const cacheDir = path.join(dataDir, 'cache');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const dbPath = targetDbPath;
  const db = new DatabaseSync(dbPath);
  const secretBox = new SecretBox(dataDir);
  const defaultAgentPrompt = loadDefaultAgentMd(repoRoot);

  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA cache_size = -16000;');
  db.exec('PRAGMA temp_store = MEMORY;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sso_enabled INTEGER NOT NULL DEFAULT 0,
      sso_config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'teacher',
      auth_source TEXT NOT NULL DEFAULT 'local',
      created_at TEXT NOT NULL,
      UNIQUE(tenant_id, username)
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      settings_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS model_providers (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key_enc TEXT NOT NULL DEFAULT '',
      models_json TEXT NOT NULL DEFAULT '[]',
      is_default INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '待配置',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_groups (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      collapsed INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      group_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_files (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      storage_rel_path TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'text/plain',
      ext TEXT NOT NULL DEFAULT 'TXT',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, name)
    );

    CREATE TABLE IF NOT EXISTS chat_attachments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      ext TEXT NOT NULL DEFAULT 'FILE',
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      storage_rel_path TEXT NOT NULL,
      extracted_text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_attachments_owner ON chat_attachments(tenant_id, user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      project_id TEXT,
      title TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'agent',
      permission TEXT NOT NULL DEFAULT 'ask',
      model TEXT NOT NULL DEFAULT 'deepseek-flash',
      thinking_level TEXT NOT NULL DEFAULT 'default',
      selected_kb_ids_json TEXT NOT NULL DEFAULT '[]',
      selected_expert_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      thinking TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      token_stats_json TEXT NOT NULL DEFAULT '{}',
      tool_events_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tool_approvals (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      summary TEXT NOT NULL,
      args_preview TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS user_skills (
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, user_id, skill_id)
    );

    CREATE TABLE IF NOT EXISTS user_skill_sources (
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      dir_path TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      live_link INTEGER NOT NULL DEFAULT 0,
      is_custom INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, user_id, dir_path)
    );

    CREATE TABLE IF NOT EXISTS knowledge_bases (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'personal',
      external_kb_id TEXT,
      engine TEXT NOT NULL DEFAULT 'local',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_files (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      name TEXT NOT NULL,
      file_type TEXT NOT NULL,
      ext TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      uploader_name TEXT NOT NULL DEFAULT '',
      storage_rel_path TEXT NOT NULL,
      external_doc_id TEXT,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ready',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_chunks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      chunk_index INTEGER NOT NULL DEFAULT 1,
      content TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_chunk_embeddings (
      chunk_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kb_chunk_embeddings_kb
      ON kb_chunk_embeddings(tenant_id, kb_id);

    CREATE TABLE IF NOT EXISTS kb_engine_configs (
      tenant_id TEXT PRIMARY KEY,
      base_url TEXT NOT NULL,
      api_key_enc TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_memories (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      content TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'explicit',
      source_session_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS file_annotations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mode TEXT NOT NULL,
      anchor_json TEXT NOT NULL DEFAULT '{}',
      comment TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS file_snapshots (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      before_content TEXT NOT NULL DEFAULT '',
      after_content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS microcourse_aesthetic_samples (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      major_name TEXT NOT NULL DEFAULT '',
      course_name TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL,
      shot_id TEXT NOT NULL DEFAULT '',
      start_sec REAL,
      end_sec REAL,
      polarity TEXT NOT NULL DEFAULT 'negative',
      comment TEXT NOT NULL DEFAULT '',
      frame_rel_path TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS microcourse_rework_ledger (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      major_name TEXT NOT NULL DEFAULT '',
      course_name TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL,
      shot_id TEXT NOT NULL DEFAULT '',
      start_sec REAL,
      end_sec REAL,
      category TEXT NOT NULL DEFAULT 'general',
      comment TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS microcourse_style_packs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      major_name TEXT NOT NULL DEFAULT '',
      course_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      visual_theme TEXT NOT NULL DEFAULT 'cinema-fullbleed-dark',
      semantic_colors_json TEXT NOT NULL DEFAULT '{}',
      voice TEXT NOT NULL DEFAULT 'zh-CN-YunxiNeural',
      fps INTEGER NOT NULL DEFAULT 30,
      full_bleed INTEGER NOT NULL DEFAULT 1,
      sample_frame_rel_path TEXT NOT NULL DEFAULT '',
      source_project_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tenant_governance (
      tenant_id TEXT PRIMARY KEY,
      config_json TEXT NOT NULL DEFAULT '{}',
      sso_secret_enc TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_access_grants (
      kb_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      access_mode TEXT NOT NULL DEFAULT 'all',
      allowed_user_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_folders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      parent_path TEXT NOT NULL DEFAULT '/',
      created_at TEXT NOT NULL,
      UNIQUE(tenant_id, kb_id, path)
    );

    CREATE TABLE IF NOT EXISTS kb_wiki_pages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      page_type TEXT NOT NULL DEFAULT 'concept',
      folder TEXT NOT NULL DEFAULT '概览',
      content TEXT NOT NULL DEFAULT '',
      source_file_ids_json TEXT NOT NULL DEFAULT '[]',
      linked_slugs_json TEXT NOT NULL DEFAULT '[]',
      updated_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, kb_id, slug)
    );

    CREATE TABLE IF NOT EXISTS ontology_entities (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      name TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      properties_json TEXT NOT NULL DEFAULT '{}',
      verification_status TEXT NOT NULL DEFAULT 'confirmed',
      source_doc_ids_json TEXT NOT NULL DEFAULT '[]',
      weknora_doc_id TEXT,
      confidence REAL NOT NULL DEFAULT 1.0,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, kb_id, entity_key)
    );

    CREATE TABLE IF NOT EXISTS ontology_relations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      from_entity_key TEXT NOT NULL,
      rel_type TEXT NOT NULL,
      to_entity_key TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      verification_status TEXT NOT NULL DEFAULT 'confirmed',
      evidence_doc_id TEXT,
      properties_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, kb_id, from_entity_key, rel_type, to_entity_key)
    );

    CREATE TABLE IF NOT EXISTS ontology_proposals (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      source_track TEXT NOT NULL DEFAULT 'document',
      action_type TEXT NOT NULL DEFAULT 'update_entity',
      target_entity_key TEXT NOT NULL,
      target_name TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      diff_summary TEXT NOT NULL DEFAULT '',
      before_json TEXT,
      after_json TEXT,
      evidence_doc_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      submitted_by TEXT NOT NULL DEFAULT '',
      reviewed_by TEXT,
      review_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS campus_feedback (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL DEFAULT '',
      dept_id TEXT,
      category TEXT NOT NULL DEFAULT 'suggestion',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      page_context TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      admin_reply TEXT NOT NULL DEFAULT '',
      replied_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS campus_review_requests (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'shared_resource',
      target_id TEXT NOT NULL,
      target_name TEXT NOT NULL,
      dept_id TEXT,
      major_id TEXT,
      summary TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      submitted_by TEXT NOT NULL DEFAULT '',
      reviewed_by TEXT,
      review_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      reviewed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_ontology_entities_kb ON ontology_entities(tenant_id, kb_id, entity_type);
    CREATE INDEX IF NOT EXISTS idx_ontology_relations_kb ON ontology_relations(tenant_id, kb_id, from_entity_key);
    CREATE INDEX IF NOT EXISTS idx_ontology_proposals_status ON ontology_proposals(tenant_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_kb_wiki_pages_kb ON kb_wiki_pages(tenant_id, kb_id);
    CREATE INDEX IF NOT EXISTS idx_campus_feedback_tenant ON campus_feedback(tenant_id, status, created_at);

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      cron_expr TEXT NOT NULL,
      schedule_config_json TEXT NOT NULL DEFAULT '',
      schedule_label TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      project_id TEXT,
      expert_id TEXT,
      selected_kb_ids_json TEXT NOT NULL DEFAULT '[]',
      model TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      last_status TEXT NOT NULL DEFAULT 'idle',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_task_runs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      trigger_type TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'running',
      output TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      session_id TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS im_bots (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'connected',
      credentials_enc TEXT NOT NULL DEFAULT '',
      webhook_token TEXT NOT NULL,
      project_id TEXT,
      expert_id TEXT,
      selected_kb_ids_json TEXT NOT NULL DEFAULT '[]',
      model TEXT NOT NULL DEFAULT '',
      access_mode TEXT NOT NULL DEFAULT 'owner_only',
      allowlist_json TEXT NOT NULL DEFAULT '[]',
      enable_chat INTEGER NOT NULL DEFAULT 1,
      notify_task_done INTEGER NOT NULL DEFAULT 1,
      notify_scheduled INTEGER NOT NULL DEFAULT 1,
      last_active_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS im_message_logs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'inbound',
      sender TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      reply TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ok',
      session_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS installed_plugins (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      config_enc TEXT NOT NULL DEFAULT '',
      installed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, user_id, plugin_id)
    );

    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      short_title TEXT NOT NULL DEFAULT '',
      avatar_style TEXT NOT NULL DEFAULT 'bot-blue',
      avatar_text TEXT NOT NULL DEFAULT 'T',
      avatar_config_json TEXT NOT NULL DEFAULT '',
      role_type TEXT NOT NULL DEFAULT 'specialist',
      duty TEXT NOT NULL DEFAULT '',
      background_notes TEXT NOT NULL DEFAULT '',
      workflow_hint TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      thinking_level TEXT NOT NULL DEFAULT 'default',
      credit_source TEXT NOT NULL DEFAULT 'auto',
      visibility TEXT NOT NULL DEFAULT 'all',
      default_project_id TEXT,
      allowed_delegate_ids_json TEXT NOT NULL DEFAULT '[]',
      skill_ids_json TEXT NOT NULL DEFAULT '[]',
      tool_mode TEXT NOT NULL DEFAULT 'all',
      tool_ids_json TEXT NOT NULL DEFAULT '[]',
      kb_ids_json TEXT NOT NULL DEFAULT '[]',
      validator_name TEXT,
      role_asset_slug TEXT,
      max_turns INTEGER NOT NULL DEFAULT 12,
      enabled INTEGER NOT NULL DEFAULT 1,
      installed INTEGER NOT NULL DEFAULT 0,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, slug)
    );

    CREATE TABLE IF NOT EXISTS chat_channels (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'dm',
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avatar_style TEXT NOT NULL DEFAULT 'bot-blue',
      avatar_text TEXT NOT NULL DEFAULT 'T',
      member_bot_ids_json TEXT NOT NULL DEFAULT '[]',
      project_id TEXT,
      kb_ids_json TEXT NOT NULL DEFAULT '[]',
      group_summary TEXT NOT NULL DEFAULT '',
      last_message_preview TEXT NOT NULL DEFAULT '',
      last_message_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS channel_messages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      parent_message_id TEXT,
      sender_type TEXT NOT NULL DEFAULT 'user',
      sender_name TEXT NOT NULL DEFAULT '',
      sender_bot_id TEXT,
      sender_avatar_style TEXT NOT NULL DEFAULT 'bot-blue',
      sender_avatar_text TEXT NOT NULL DEFAULT 'T',
      content TEXT NOT NULL DEFAULT '',
      thinking TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      tool_events_json TEXT NOT NULL DEFAULT '[]',
      delegate_traces_json TEXT NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      token_stats_json TEXT NOT NULL DEFAULT '{}',
      run_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      bot_id TEXT,
      bot_name TEXT NOT NULL DEFAULT 'Telo Bot',
      avatar_style TEXT NOT NULL DEFAULT 'bot-blue',
      source_type TEXT NOT NULL DEFAULT 'session',
      source_id TEXT NOT NULL DEFAULT '',
      source_title TEXT NOT NULL DEFAULT '',
      task_preview TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running',
      model TEXT NOT NULL DEFAULT '',
      steps_count INTEGER NOT NULL DEFAULT 0,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      validator_report TEXT NOT NULL DEFAULT '',
      harness_events_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS skill_run_telemetry (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      skill_slug TEXT NOT NULL,
      bot_slug TEXT NOT NULL DEFAULT '',
      trigger_mode TEXT NOT NULL DEFAULT 'auto',
      outcome TEXT NOT NULL DEFAULT 'done',
      rework_triggered INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wiki_pages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      origin TEXT NOT NULL DEFAULT 'ai',
      linked_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wiki_sources (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'messages',
      source_id TEXT NOT NULL,
      source_title TEXT NOT NULL DEFAULT '',
      user_quote TEXT NOT NULL DEFAULT '',
      assistant_conclusion TEXT NOT NULL DEFAULT '',
      captured_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wiki_conflicts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      field_label TEXT NOT NULL DEFAULT '核心口径',
      old_value TEXT NOT NULL DEFAULT '',
      suggested_value TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL DEFAULT 'messages',
      source_id TEXT NOT NULL DEFAULT '',
      source_title TEXT NOT NULL DEFAULT '',
      user_quote TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS wiki_revisions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_model_configs (
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      slot TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      provider_name TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      api_key_enc TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, user_id, slot)
    );

    CREATE TABLE IF NOT EXISTS project_handoffs (
      project_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clarity_requests (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'messages',
      source_id TEXT NOT NULL,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      questions_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      answers_json TEXT NOT NULL DEFAULT '{}',
      custom_notes_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS mcp_connectors (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      preset_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '通用工具',
      transport TEXT NOT NULL DEFAULT 'http',
      endpoint_url TEXT NOT NULL,
      auth_type TEXT NOT NULL DEFAULT 'none',
      auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
      secret_enc TEXT NOT NULL DEFAULT '',
      custom_headers_enc TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'idle',
      tools_json TEXT NOT NULL DEFAULT '[]',
      last_error TEXT NOT NULL DEFAULT '',
      last_tested_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_connectors_tenant_user
      ON mcp_connectors (tenant_id, user_id);

    CREATE TABLE IF NOT EXISTS bot_notes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'rule',
      content TEXT NOT NULL,
      source_quote TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_bot_notes_lookup
      ON bot_notes (tenant_id, user_id, bot_id, kind, updated_at DESC);

    -- Telo-Campus v0.19: Higher-Ed Org, Open Task Queue, Quota Pool, Asset Distribution & Audit
    CREATE TABLE IF NOT EXISTS org_departments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(tenant_id, code)
    );

    CREATE TABLE IF NOT EXISTS org_majors (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      dept_id TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      degree_level TEXT NOT NULL DEFAULT '职业本科',
      created_at TEXT NOT NULL,
      UNIQUE(tenant_id, code)
    );

    CREATE TABLE IF NOT EXISTS org_group_members (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      dept_id TEXT,
      major_id TEXT,
      org_role TEXT NOT NULL DEFAULT 'teacher',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_group_members(tenant_id, user_id);
    CREATE INDEX IF NOT EXISTS idx_org_members_dept_major ON org_group_members(tenant_id, dept_id, major_id);

    CREATE TABLE IF NOT EXISTS campus_tasks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      dept_id TEXT,
      major_id TEXT,
      project_id TEXT,
      bot_slug TEXT NOT NULL DEFAULT 'telo-bot',
      skill_slug TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      input_context_json TEXT NOT NULL DEFAULT '{}',
      model_tier TEXT NOT NULL DEFAULT 'default',
      model_used TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      current_phase TEXT NOT NULL DEFAULT '排队等待执行',
      step_count INTEGER NOT NULL DEFAULT 0,
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      pending_clarification_json TEXT,
      pending_approval_json TEXT,
      result_summary TEXT NOT NULL DEFAULT '',
      result_content TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      callback_url TEXT NOT NULL DEFAULT '',
      session_id TEXT,
      run_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_campus_tasks_scope ON campus_tasks(tenant_id, dept_id, major_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_campus_tasks_user ON campus_tasks(tenant_id, user_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS campus_task_logs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      message TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_campus_task_logs_task ON campus_task_logs(task_id, seq);

    CREATE TABLE IF NOT EXISTS token_quota_policies (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      period TEXT NOT NULL DEFAULT 'monthly',
      token_limit INTEGER NOT NULL DEFAULT 0,
      warn_ratio REAL NOT NULL DEFAULT 0.8,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, scope_type, scope_id, period)
    );

    CREATE TABLE IF NOT EXISTS token_usage_ledger (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      dept_id TEXT,
      major_id TEXT,
      task_id TEXT,
      run_id TEXT,
      source TEXT NOT NULL DEFAULT 'api_task',
      model TEXT NOT NULL DEFAULT '',
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_cny REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_token_ledger_tenant_time ON token_usage_ledger(tenant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_token_ledger_dept_time ON token_usage_ledger(tenant_id, dept_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_token_ledger_major_time ON token_usage_ledger(tenant_id, major_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_token_ledger_user_time ON token_usage_ledger(tenant_id, user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_token_ledger_task ON token_usage_ledger(task_id);

    CREATE TABLE IF NOT EXISTS token_quota_reservations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      dept_id TEXT,
      major_id TEXT,
      task_id TEXT,
      source TEXT NOT NULL DEFAULT 'api_task',
      reserved_tokens INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      settled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_quota_resv_active ON token_quota_reservations(tenant_id, status, expires_at);

    CREATE TABLE IF NOT EXISTS campus_resource_grants (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      resource_name TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT,
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, resource_type, resource_id, scope_type, scope_id)
    );

    CREATE TABLE IF NOT EXISTS ai_audit_logs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      dept_id TEXT,
      major_id TEXT,
      actor_name TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ok',
      summary TEXT NOT NULL,
      meta_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_audit_tenant_time ON ai_audit_logs(tenant_id, created_at DESC);

    -- v0.19 Bot Collaboration UX: Structured delegation step checkpoint & single-step retry ledger
    CREATE TABLE IF NOT EXISTS delegation_steps (
      step_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      scope_type TEXT NOT NULL DEFAULT 'channel',
      scope_id TEXT NOT NULL,
      parent_run_id TEXT NOT NULL DEFAULT '',
      message_id TEXT,
      target_bot TEXT NOT NULL,
      target_bot_id TEXT NOT NULL DEFAULT '',
      target_bot_name TEXT NOT NULL DEFAULT '',
      avatar_style TEXT NOT NULL DEFAULT 'bot-blue',
      task_title TEXT NOT NULL DEFAULT '',
      task_prompt TEXT NOT NULL DEFAULT '',
      done_means TEXT NOT NULL DEFAULT '',
      project_id TEXT,
      target_channel_id TEXT,
      target_channel_name TEXT,
      model_tier TEXT NOT NULL DEFAULT 'default',
      compact_return INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'running',
      error TEXT NOT NULL DEFAULT '',
      compact_summary TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      retryable INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delegation_steps_scope
      ON delegation_steps (tenant_id, user_id, scope_type, scope_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_delegation_steps_parent_run
      ON delegation_steps (parent_run_id);

    -- Persistent one-time Campus SSO token anti-replay ledger (survives process restarts)
    CREATE TABLE IF NOT EXISTS sso_consumed_tokens (
      replay_key TEXT PRIMARY KEY,
      exp_sec INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sso_consumed_tokens_exp
      ON sso_consumed_tokens (exp_sec);
  `);

  // Safe additive column migrations for existing v0.1/v0.2 databases
  const addColumnSafe = (sql: string): boolean => {
    try {
      db.exec(sql);
      return true;
    } catch {
      // Column already exists
      return false;
    }
  };
  addColumnSafe('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE users ADD COLUMN allowed_expert_ids_json TEXT');
  addColumnSafe('ALTER TABLE users ADD COLUMN dept_id TEXT');
  addColumnSafe('ALTER TABLE users ADD COLUMN major_id TEXT');
  addColumnSafe('ALTER TABLE users ADD COLUMN external_user_id TEXT');
  addColumnSafe("ALTER TABLE projects ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'");
  addColumnSafe('ALTER TABLE projects ADD COLUMN dept_id TEXT');
  addColumnSafe('ALTER TABLE projects ADD COLUMN major_id TEXT');
  addColumnSafe("ALTER TABLE project_handoffs ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'");
  addColumnSafe('ALTER TABLE project_handoffs ADD COLUMN dept_id TEXT');
  addColumnSafe('ALTER TABLE project_handoffs ADD COLUMN major_id TEXT');
  addColumnSafe("ALTER TABLE mcp_connectors ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'");
  addColumnSafe('ALTER TABLE mcp_connectors ADD COLUMN dept_id TEXT');
  addColumnSafe('ALTER TABLE mcp_connectors ADD COLUMN major_id TEXT');
  addColumnSafe("ALTER TABLE knowledge_bases ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'");
  addColumnSafe('ALTER TABLE knowledge_bases ADD COLUMN dept_id TEXT');
  addColumnSafe('ALTER TABLE knowledge_bases ADD COLUMN major_id TEXT');
  addColumnSafe('ALTER TABLE knowledge_bases ADD COLUMN has_ontology INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE knowledge_bases ADD COLUMN readonly_builtin INTEGER NOT NULL DEFAULT 0');
  addColumnSafe("ALTER TABLE knowledge_bases ADD COLUMN major_code TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE kb_files ADD COLUMN folder_path TEXT NOT NULL DEFAULT '/'");
  addColumnSafe("ALTER TABLE kb_files ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
  addColumnSafe('ALTER TABLE bots ADD COLUMN dept_id TEXT');
  addColumnSafe('ALTER TABLE bots ADD COLUMN major_id TEXT');
  addColumnSafe("ALTER TABLE model_providers ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'api-key'");
  addColumnSafe("ALTER TABLE model_providers ADD COLUMN category TEXT NOT NULL DEFAULT 'llm'");
  addColumnSafe("ALTER TABLE model_providers ADD COLUMN preset_id TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE model_providers ADD COLUMN subscription_account TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE model_providers ADD COLUMN model_meta_json TEXT NOT NULL DEFAULT '{}'");
  addColumnSafe("ALTER TABLE project_files ADD COLUMN source_type TEXT NOT NULL DEFAULT 'upload'");
  addColumnSafe('ALTER TABLE project_files ADD COLUMN source_id TEXT');
  addColumnSafe("ALTER TABLE project_files ADD COLUMN source_title TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE project_files ADD COLUMN updater_name TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE channel_messages ADD COLUMN wiki_notices_json TEXT NOT NULL DEFAULT '[]'");
  addColumnSafe("ALTER TABLE chat_messages ADD COLUMN wiki_notices_json TEXT NOT NULL DEFAULT '[]'");
  addColumnSafe("ALTER TABLE chat_messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'");
  addColumnSafe("ALTER TABLE chat_messages ADD COLUMN delegate_traces_json TEXT NOT NULL DEFAULT '[]'");
  addColumnSafe("ALTER TABLE bots ADD COLUMN avatar_config_json TEXT NOT NULL DEFAULT ''");
  const addedChannelPinned = addColumnSafe('ALTER TABLE chat_channels ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE chat_channels ADD COLUMN pinned_at TEXT');
  addColumnSafe('ALTER TABLE chat_channels ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 0');
  addColumnSafe("ALTER TABLE channel_messages ADD COLUMN reply_to_json TEXT NOT NULL DEFAULT ''");
  addColumnSafe('ALTER TABLE channel_messages ADD COLUMN task_session_id TEXT');
  addColumnSafe('ALTER TABLE projects ADD COLUMN is_bot_workspace INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE projects ADD COLUMN owner_bot_id TEXT');
  addColumnSafe('ALTER TABLE projects ADD COLUMN local_path TEXT');
  addColumnSafe('ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE chat_sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE chat_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE wiki_pages ADD COLUMN bot_id TEXT');
  addColumnSafe("ALTER TABLE wiki_pages ADD COLUMN bot_name TEXT NOT NULL DEFAULT ''");
  addColumnSafe('ALTER TABLE bots ADD COLUMN deprecated INTEGER NOT NULL DEFAULT 0');
  addColumnSafe("ALTER TABLE bots ADD COLUMN required_premises TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE bots ADD COLUMN done_means TEXT NOT NULL DEFAULT ''");
  addColumnSafe('ALTER TABLE bots ADD COLUMN prompt_version INTEGER NOT NULL DEFAULT 0');
  addColumnSafe("ALTER TABLE bots ADD COLUMN capability_policy_json TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE bots ADD COLUMN mcp_policy_json TEXT NOT NULL DEFAULT ''");
  addColumnSafe("ALTER TABLE agent_runs ADD COLUMN result_summary TEXT NOT NULL DEFAULT ''");
  addColumnSafe('ALTER TABLE agent_runs ADD COLUMN channel_id TEXT');
  addColumnSafe('ALTER TABLE agent_runs ADD COLUMN task_session_id TEXT');
  addColumnSafe('ALTER TABLE agent_runs ADD COLUMN hidden_in_notes INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE agent_runs ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0');
  addColumnSafe('ALTER TABLE agent_runs ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0');
  addColumnSafe("ALTER TABLE scheduled_tasks ADD COLUMN schedule_config_json TEXT NOT NULL DEFAULT ''");
  if (addedChannelPinned) {
    try {
      db.exec("UPDATE chat_channels SET pinned = 1, pinned_at = created_at WHERE kind = 'dm' AND name = 'Telo Bot'");
    } catch {
      // Ignore if table empty
    }
  }

  // v0.13.0: Composite indexes on hot query paths + SQLite FTS5 trigram index for kb_chunks
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_kb_chunks_tenant_kb_file
      ON kb_chunks (tenant_id, kb_id, file_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_kb_chunks_file_tenant
      ON kb_chunks (file_id, tenant_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_kb_files_tenant_kb_updated
      ON kb_files (tenant_id, kb_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_kb_chunk_embeddings_lookup
      ON kb_chunk_embeddings (tenant_id, kb_id, model, chunk_id);
    CREATE INDEX IF NOT EXISTS idx_channel_messages_channel_parent_created
      ON channel_messages (channel_id, parent_message_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_channel_messages_parent
      ON channel_messages (parent_message_id);
    CREATE INDEX IF NOT EXISTS idx_channel_messages_quota
      ON channel_messages (tenant_id, user_id, sender_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_channel_messages_task_session
      ON channel_messages (tenant_id, user_id, task_session_id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_session_created
      ON chat_messages (session_id, user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_quota
      ON chat_messages (tenant_id, user_id, role, created_at);
    CREATE INDEX IF NOT EXISTS idx_chat_channels_user_sort
      ON chat_channels (tenant_id, user_id, pinned DESC, last_message_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_updated
      ON chat_sessions (tenant_id, user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_files_project_updated
      ON project_files (tenant_id, project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_bot_lookup
      ON agent_runs (tenant_id, user_id, bot_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_skill_telemetry_tenant_slug
      ON skill_run_telemetry (tenant_id, skill_slug, created_at DESC);
  `);

  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
        chunk_id UNINDEXED,
        tenant_id UNINDEXED,
        kb_id UNINDEXED,
        file_name,
        content,
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS trg_kb_chunks_fts_ai AFTER INSERT ON kb_chunks BEGIN
        INSERT INTO kb_chunks_fts (chunk_id, tenant_id, kb_id, file_name, content)
        VALUES (new.id, new.tenant_id, new.kb_id, new.file_name, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_kb_chunks_fts_ad AFTER DELETE ON kb_chunks BEGIN
        DELETE FROM kb_chunks_fts WHERE chunk_id = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_kb_chunks_fts_au AFTER UPDATE ON kb_chunks BEGIN
        DELETE FROM kb_chunks_fts WHERE chunk_id = old.id;
        INSERT INTO kb_chunks_fts (chunk_id, tenant_id, kb_id, file_name, content)
        VALUES (new.id, new.tenant_id, new.kb_id, new.file_name, new.content);
      END;
    `);
    const chunkCount = (db.prepare('SELECT COUNT(*) AS cnt FROM kb_chunks').get() as { cnt: number } | undefined)?.cnt ?? 0;
    const ftsCount = (db.prepare('SELECT COUNT(*) AS cnt FROM kb_chunks_fts').get() as { cnt: number } | undefined)?.cnt ?? 0;
    if (chunkCount > 0 && ftsCount !== chunkCount) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM kb_chunks_fts');
        db.exec(`
          INSERT INTO kb_chunks_fts (chunk_id, tenant_id, kb_id, file_name, content)
          SELECT id, tenant_id, kb_id, file_name, content FROM kb_chunks
        `);
        db.exec('COMMIT');
      } catch (ftsErr) {
        db.exec('ROLLBACK');
        throw ftsErr;
      }
    }
  } catch {
    // Non-fatal fallback if SQLite build lacks FTS5 trigram support
  }

  // One-time v0.7.5 defaults migration for upgraded databases:
  // move legacy hardcoded autoTitleModel/thinkingLevel defaults to provider-default / follow-default-model
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_flags (
      flag TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const migratedV075 = db.prepare("SELECT flag FROM schema_flags WHERE flag = 'v075_defaults'").get();
  if (!migratedV075) {
    try {
      const rows = db.prepare('SELECT user_id, settings_json FROM user_settings').all() as Array<{
        user_id: string;
        settings_json: string;
      }>;
      const nowIso = new Date().toISOString();
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.settings_json) as Record<string, unknown>;
          let changed = false;
          if (parsed.autoTitleModel === 'deepseek-flash') {
            parsed.autoTitleModel = '';
            changed = true;
          }
          if (parsed.enhancePromptModel === 'deepseek-flash') {
            parsed.enhancePromptModel = '';
            changed = true;
          }
          if (parsed.thinkingLevel === 'medium') {
            parsed.thinkingLevel = 'default';
            changed = true;
          }
          if (changed) {
            db.prepare('UPDATE user_settings SET settings_json = ?, updated_at = ? WHERE user_id = ?').run(
              JSON.stringify(parsed),
              nowIso,
              r.user_id
            );
          }
        } catch {
          // ignore malformed row
        }
      }
      db.prepare("INSERT OR IGNORE INTO schema_flags (flag, applied_at) VALUES ('v075_defaults', ?)").run(nowIso);
    } catch {
      // ignore migration failure
    }
  }
  const migratedV017AcceptEdits = db
    .prepare("SELECT flag FROM schema_flags WHERE flag = 'v017_default_accept_edits'")
    .get();
  if (!migratedV017AcceptEdits) {
    try {
      const rows = db.prepare('SELECT user_id, settings_json FROM user_settings').all() as Array<{
        user_id: string;
        settings_json: string;
      }>;
      const nowIso = new Date().toISOString();
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.settings_json) as Record<string, unknown>;
          let changed = false;
          if (!parsed.defaultPermission || parsed.defaultPermission === 'ask') {
            parsed.defaultPermission = 'accept-edits';
            changed = true;
          }
          if (parsed.desktopCloseToTray === undefined) {
            parsed.desktopCloseToTray = true;
            changed = true;
          }
          if (changed) {
            db.prepare('UPDATE user_settings SET settings_json = ?, updated_at = ? WHERE user_id = ?').run(
              JSON.stringify(parsed),
              nowIso,
              r.user_id
            );
          }
        } catch {
          // ignore malformed row
        }
      }
      db.prepare("INSERT OR IGNORE INTO schema_flags (flag, applied_at) VALUES ('v017_default_accept_edits', ?)").run(
        nowIso
      );
    } catch {
      // ignore migration failure
    }
  }
  const migratedBrandPrompt = db.prepare("SELECT flag FROM schema_flags WHERE flag = 'v080_telo_prompt_brand'").get();
  if (!migratedBrandPrompt) {
    try {
      const rows = db.prepare('SELECT user_id, settings_json FROM user_settings').all() as Array<{
        user_id: string;
        settings_json: string;
      }>;
      const nowIso = new Date().toISOString();
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.settings_json) as Record<string, unknown>;
          if (
            typeof parsed.globalInstructions === 'string' &&
            parsed.globalInstructions.includes('# TeachCub 教育伙伴 · 默认工作指令')
          ) {
            parsed.globalInstructions = parsed.globalInstructions.replace(
              '# TeachCub 教育伙伴 · 默认工作指令',
              '# Telo 高校 AI 工作伙伴 · 默认工作指令'
            );
            db.prepare('UPDATE user_settings SET settings_json = ?, updated_at = ? WHERE user_id = ?').run(
              JSON.stringify(parsed),
              nowIso,
              r.user_id
            );
          }
        } catch {
          // ignore
        }
      }
      db.prepare("INSERT OR IGNORE INTO schema_flags (flag, applied_at) VALUES ('v080_telo_prompt_brand', ?)").run(
        nowIso
      );
    } catch {
      // ignore
    }
  }

  const now = new Date().toISOString();

  // Seed default tenant
  const tenantExists = db.prepare('SELECT id FROM tenants WHERE id = ?').get(DEFAULT_TENANT_ID);
  if (!tenantExists) {
    db.prepare('INSERT INTO tenants (id, name, sso_enabled, created_at) VALUES (?, ?, 0, ?)').run(
      DEFAULT_TENANT_ID,
      '默认独立工作空间',
      now
    );
  }

  function ensureUserDefaults(tenantId: string, userId: string): void {
    const ts = new Date().toISOString();
    const existingSet = db.prepare('SELECT user_id FROM user_settings WHERE user_id = ?').get(userId);
    if (!existingSet) {
      const initSettings: UserSettingsDTO = {
        ...DEFAULT_USER_SETTINGS,
        globalInstructions: defaultAgentPrompt
      };
      db.prepare('INSERT INTO user_settings (user_id, tenant_id, settings_json, updated_at) VALUES (?, ?, ?, ?)').run(
        userId,
        tenantId,
        JSON.stringify(initSettings),
        ts
      );
    }

    const existingProv = db.prepare('SELECT id FROM model_providers WHERE tenant_id = ? AND user_id = ? LIMIT 1').get(tenantId, userId);
    if (!existingProv) {
      const envDeepSeekKey = process.env.DEEPSEEK_API_KEY || '';
      db.prepare(
        `INSERT INTO model_providers (id, tenant_id, user_id, name, base_url, api_key_enc, models_json, is_default, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        newId('prov'),
        tenantId,
        userId,
        'DeepSeek',
        'https://api.deepseek.com/v1',
        secretBox.encrypt(envDeepSeekKey),
        JSON.stringify(['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner']),
        1,
        envDeepSeekKey ? '已配置' : '待填密钥',
        ts
      );

      db.prepare(
        `INSERT INTO model_providers (id, tenant_id, user_id, name, base_url, api_key_enc, models_json, is_default, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        newId('prov'),
        tenantId,
        userId,
        '本地算力盒子 (OpenAI 兼容)',
        'http://127.0.0.1:8000/v1',
        '',
        JSON.stringify(['qwen-3.8-27b']),
        0,
        '就绪',
        ts
      );
    }
  }

  const dbDriver = resolveDbDriver();
  const dbMode = resolveDbMode(dbDriver);
  const isProdOrMysql =
    dbDriver === 'mysql' || String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';

  // Seed default admin ONLY on genuine fresh install (never silently re-seed on existing install redirected to empty dir)
  const anyUser = db.prepare('SELECT id FROM users LIMIT 1').get();
  const markerPath = path.join(dataDir, INSTALL_MARKER_FILE);
  if (!anyUser) {
    if ((redirectedFromExistingInstall || existingTargetMarker) && !allowEmptyInit) {
      db.close();
      throw new Error(
        '检测到已有安装指向空用户库，已禁止自动重建默认管理员账号（admin/admin123）。请恢复原数据库或显式设置 TELO_ALLOW_EMPTY_INIT=1 后重试。'
      );
    }
    const adminPwd = resolveInitialAdminPassword(dbDriver);
    if (adminPwd.warning) {
      console.warn(adminPwd.warning);
    }
    const adminId = newId('usr');
    db.prepare(
      `INSERT INTO users (id, tenant_id, username, display_name, password_hash, role, auth_source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(adminId, DEFAULT_TENANT_ID, 'admin', '系统管理员', hashPassword(adminPwd.password), 'admin', 'local', now);
    ensureUserDefaults(DEFAULT_TENANT_ID, adminId);
  } else {
    const existingAdmin = db
      .prepare('SELECT id, password_hash FROM users WHERE tenant_id = ? AND username = ?')
      .get(DEFAULT_TENANT_ID, 'admin') as { id: string; password_hash: string } | undefined;
    if (existingAdmin && verifyPassword('TeachCub2026!', existingAdmin.password_hash)) {
      const adminPwd = resolveInitialAdminPassword(dbDriver);
      if (adminPwd.warning) {
        console.warn(adminPwd.warning);
      }
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
        hashPassword(adminPwd.password),
        existingAdmin.id
      );
    } else if (isProdOrMysql && existingAdmin && verifyPassword('admin123', existingAdmin.password_hash)) {
      console.warn(
        '[Telo-Campus Security] 警告：当前生产或 MySQL 模式下管理员账号 admin 仍在使用默认弱口令 admin123，请尽快登录管理后台修改密码。'
      );
    }
  }
  try {
    if (!fs.existsSync(markerPath)) {
      fs.writeFileSync(markerPath, JSON.stringify({ initializedAt: now }, null, 2), { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    // Non-fatal if filesystem does not support mode or marker write
  }

  const mysqlPool = dbDriver === 'mysql' ? createMysqlAdapter(repoRoot) : null;
  const mysqlRepo = mysqlPool ? createCampusMysqlRepository(mysqlPool) : null;
  let primaryBootstrapReport: MysqlPrimaryBootstrapReport | null = null;
  if (mysqlPool) {
    void mysqlPool
      .ensureSchema()
      .then(async () => {
        if (dbMode === 'mysql-primary') {
          primaryBootstrapReport = await hydrateSqliteCacheFromMysqlPrimary(db, mysqlPool);
        } else {
          mirrorInitialTenantsAndUsersToMysql(db, mysqlPool);
        }
        mysqlPool.startHealthMonitor();
        void mysqlPool.flushMirrorQueue(3_000);
      })
      .catch(() => {
        // Pool readiness stays false; queue initial tenants/users so background reconnect flushes them automatically
        mirrorInitialTenantsAndUsersToMysql(db, mysqlPool);
        mysqlPool.startHealthMonitor();
      });
  }

  let sqliteClosed = false;
  let mysqlCloseStarted = false;
  let closeAsyncPromise: Promise<void> | null = null;
  const safeCloseSqlite = () => {
    if (sqliteClosed) return;
    sqliteClosed = true;
    try {
      db.close();
    } catch {
      // Ignore if SQLite handle was already closed
    }
  };

  const campusStore = createCampusDataStore(() => appDb, {
    mode: dbMode,
    mysqlPool,
    mysqlRepo
  });

  const appDb: AppDatabase = {
    db,
    dbDriver,
    dbMode,
    mysqlPool,
    mysqlRepo,
    campusStore,
    getPrimaryBootstrapReport: () => primaryBootstrapReport,
    repoRoot,
    dataDir,
    uploadsDir,
    cacheDir,
    secretBox,
    defaultAgentPrompt,
    ensureUserDefaults,
    close() {
      const activeMysqlPool = appDb.mysqlPool;
      if (activeMysqlPool && !mysqlCloseStarted) {
        mysqlCloseStarted = true;
        try {
          activeMysqlPool.stopHealthMonitor();
        } catch {
          // ignore
        }
        void activeMysqlPool.close().catch(() => {});
      }
      safeCloseSqlite();
    },
    closeAsync(timeoutMs = 5_000): Promise<void> {
      if (closeAsyncPromise) return closeAsyncPromise;
      closeAsyncPromise = (async () => {
        const activeMysqlPool = appDb.mysqlPool;
        if (activeMysqlPool && !mysqlCloseStarted) {
          mysqlCloseStarted = true;
          const flushTimeout = Math.max(
            100,
            Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 5_000, 5_000)
          );
          try {
            activeMysqlPool.stopHealthMonitor();
          } catch {
            // ignore
          }
          try {
            await activeMysqlPool.close(flushTimeout);
          } catch {
            // Best-effort MySQL pool flush & teardown
          }
        }
        safeCloseSqlite();
      })();
      return closeAsyncPromise;
    }
  };

  return appDb;
}
