import type { ThinkingLevel as PiThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ThinkingLevel, UserDTO } from '@teachcub/shared';
import type { AppDatabase } from '../db.js';
import { getUserSettings, resolveProviderForModel } from '../settings.js';

// ============================================================================
// Model Protocol & DeepSeek-Flash / Multi-Provider Envelope Normalization
// ============================================================================

export type DelegationModelTier = 'default' | 'fast' | 'strong';
export type ResolvedThinkingFormat = 'openai' | 'openrouter' | 'deepseek' | 'zai' | 'qwen';

export function isLocalOrMockBaseUrl(baseUrl: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(baseUrl) || baseUrl.startsWith('mock://');
}

export function mapThinkingLevel(level: ThinkingLevel): PiThinkingLevel {
  if (level === 'default' || level === 'off') return 'off';
  if (level === 'low') return 'low';
  if (level === 'high') return 'high';
  return 'medium';
}

export function resolveThinkingFormat(baseUrl: string, modelId: string): ResolvedThinkingFormat {
  const sig = `${baseUrl} ${modelId}`.toLowerCase();
  if (/openrouter\.ai/.test(sig)) return 'openrouter';
  if (/deepseek/.test(sig)) return 'deepseek';
  if (/zhipu|bigmodel\.cn|glm|zcode|volces\.com|doubao/.test(sig)) return 'zai';
  if (/dashscope|qwen|siliconflow/.test(sig)) return 'qwen';
  return 'openai';
}

export function applyThinkingOffToPayload(
  payload: unknown,
  format: ResolvedThinkingFormat,
  isAnthropic: boolean
): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const p = payload as Record<string, unknown>;
  if (isAnthropic) {
    p.thinking = { type: 'disabled' };
    return p;
  }
  if (format === 'qwen') {
    p.enable_thinking = false;
    delete p.reasoning_effort;
  } else if (format === 'deepseek' || format === 'zai') {
    p.thinking = { type: 'disabled' };
    delete p.reasoning_effort;
  } else if (format === 'openrouter') {
    p.reasoning = { effort: 'none' };
    delete p.reasoning_effort;
  } else {
    p.reasoning_effort = 'none';
  }
  return p;
}

/**
 * DSH-inspired request envelope stabilizer for DeepSeek-flash / OpenAI-compatible KV prefix cache:
 * - Keeps tool declaration order deterministic (sorted by function name) so re-ordered arrays never bust KV prefix cache;
 * - Keeps reasoning/thinking envelope consistent across turns and compaction calls.
 */
export function normalizeRequestForPrefixCache(
  payload: unknown,
  opts: {
    format: ResolvedThinkingFormat;
    isAnthropic: boolean;
    thinkingOff?: boolean;
    stableToolOrder?: boolean;
  }
): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const p = payload as Record<string, unknown>;
  if (opts.stableToolOrder !== false && Array.isArray(p.tools) && p.tools.length > 1) {
    p.tools = [...p.tools].sort((a, b) => {
      const nameA = String(
        (a as { function?: { name?: string }; name?: string })?.function?.name ||
          (a as { name?: string })?.name ||
          ''
      );
      const nameB = String(
        (b as { function?: { name?: string }; name?: string })?.function?.name ||
          (b as { name?: string })?.name ||
          ''
      );
      return nameA.localeCompare(nameB);
    });
  }
  if (opts.thinkingOff) {
    applyThinkingOffToPayload(p, opts.format, opts.isAnthropic);
  }
  return p;
}

/**
 * Resolve delegated specialist model by complexity tier:
 * - 'fast': prefer configured fast auxiliary model (enhancePromptModel / autoTitleModel) when a valid provider exists;
 * - 'strong': prefer main fallback model (or target's explicit model);
 * - 'default': preserve target bot's own configured model -> fallbackModelId.
 */
export function resolveDelegationModelId(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId'>,
  targetBotModel: string | null | undefined,
  fallbackModelId: string,
  tier: DelegationModelTier = 'default'
): string {
  const defaultChoice = (targetBotModel || '').trim() || fallbackModelId;
  if (tier === 'strong') {
    return fallbackModelId || defaultChoice;
  }
  if (tier === 'fast') {
    const settings = getUserSettings(appDb, user.id);
    const candidates = [settings.enhancePromptModel, settings.autoTitleModel]
      .map((s) => String(s || '').trim())
      .filter((s) => Boolean(s) && s.toLowerCase() !== 'off');
    for (const candidate of candidates) {
      if (resolveProviderForModel(appDb, user.tenantId, user.id, candidate)) {
        return candidate;
      }
    }
  }
  return defaultChoice;
}
