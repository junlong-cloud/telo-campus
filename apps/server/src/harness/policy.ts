import type { HarnessPolicyDTO } from '@teachcub/shared';
import type { AppDatabase } from '../db.js';

// ============================================================================
// Centralized Harness Policy (Configurable via Env + Tenant Governance Store)
// ============================================================================

export const DEFAULT_HARNESS_POLICY: HarnessPolicyDTO = {
  prefixCacheOptimization: process.env.TELO_HARNESS_PREFIX_CACHE !== '0',
  toolPruneEnabled: process.env.TELO_HARNESS_TOOL_PRUNE !== '0',
  toolPruneKeepRecent: Math.max(1, Math.min(12, Number(process.env.TELO_HARNESS_TOOL_PRUNE_KEEP_RECENT || 3) || 3)),
  toolPruneMaxChars: Math.max(400, Math.min(12_000, Number(process.env.TELO_HARNESS_TOOL_PRUNE_MAX_CHARS || 1600) || 1600)),
  contextCompactTriggerChars: Math.max(
    18_000,
    Math.min(120_000, Number(process.env.TELO_HARNESS_COMPACT_TRIGGER_CHARS || 36_000) || 36_000)
  ),
  maxTurnsDefault: Math.max(6, Math.min(48, Number(process.env.TELO_HARNESS_MAX_TURNS || 24) || 24))
};

export function normalizeHarnessPolicy(
  raw?: Partial<HarnessPolicyDTO> | null,
  base: HarnessPolicyDTO = DEFAULT_HARNESS_POLICY
): HarnessPolicyDTO {
  const src = raw || {};
  return {
    prefixCacheOptimization:
      typeof src.prefixCacheOptimization === 'boolean'
        ? src.prefixCacheOptimization
        : base.prefixCacheOptimization,
    toolPruneEnabled:
      typeof src.toolPruneEnabled === 'boolean' ? src.toolPruneEnabled : base.toolPruneEnabled,
    toolPruneKeepRecent:
      typeof src.toolPruneKeepRecent === 'number' && Number.isFinite(src.toolPruneKeepRecent)
        ? Math.max(1, Math.min(12, Math.round(src.toolPruneKeepRecent)))
        : base.toolPruneKeepRecent,
    toolPruneMaxChars:
      typeof src.toolPruneMaxChars === 'number' && Number.isFinite(src.toolPruneMaxChars)
        ? Math.max(400, Math.min(12_000, Math.round(src.toolPruneMaxChars)))
        : base.toolPruneMaxChars,
    contextCompactTriggerChars:
      typeof src.contextCompactTriggerChars === 'number' && Number.isFinite(src.contextCompactTriggerChars)
        ? Math.max(18_000, Math.min(120_000, Math.round(src.contextCompactTriggerChars)))
        : base.contextCompactTriggerChars,
    maxTurnsDefault:
      typeof src.maxTurnsDefault === 'number' && Number.isFinite(src.maxTurnsDefault)
        ? Math.max(6, Math.min(48, Math.round(src.maxTurnsDefault)))
        : base.maxTurnsDefault,
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : base.updatedAt
  };
}

export function getTenantHarnessPolicy(appDb: AppDatabase, tenantId: string): HarnessPolicyDTO {
  try {
    const row = appDb.db
      .prepare('SELECT config_json FROM tenant_governance WHERE tenant_id = ?')
      .get(tenantId) as { config_json?: string } | undefined;
    if (row?.config_json) {
      const parsed = JSON.parse(row.config_json) as { harnessPolicy?: Partial<HarnessPolicyDTO> };
      if (parsed?.harnessPolicy) {
        return normalizeHarnessPolicy(parsed.harnessPolicy);
      }
    }
  } catch {
    // Fallback cleanly to defaults if table is unavailable
  }
  return { ...DEFAULT_HARNESS_POLICY };
}

export function saveTenantHarnessPolicy(
  appDb: AppDatabase,
  tenantId: string,
  patch: Partial<HarnessPolicyDTO>
): HarnessPolicyDTO {
  const current = getTenantHarnessPolicy(appDb, tenantId);
  const next = normalizeHarnessPolicy(
    {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString()
    },
    current
  );
  const now = next.updatedAt || new Date().toISOString();
  try {
    const existing = appDb.db
      .prepare('SELECT config_json FROM tenant_governance WHERE tenant_id = ?')
      .get(tenantId) as { config_json?: string } | undefined;
    let cfg: Record<string, unknown> = {};
    if (existing?.config_json) {
      try {
        cfg = JSON.parse(existing.config_json) as Record<string, unknown>;
      } catch {
        cfg = {};
      }
    }
    cfg.harnessPolicy = next;
    if (existing) {
      appDb.db
        .prepare('UPDATE tenant_governance SET config_json = ?, updated_at = ? WHERE tenant_id = ?')
        .run(JSON.stringify(cfg), now, tenantId);
    } else {
      appDb.db
        .prepare(
          `INSERT INTO tenant_governance (tenant_id, config_json, sso_secret_enc, updated_at)
           VALUES (?, ?, '', ?)`
        )
        .run(tenantId, JSON.stringify(cfg), now);
    }
  } catch {
    // Keep non-fatal in stripped test fixtures
  }
  return next;
}
