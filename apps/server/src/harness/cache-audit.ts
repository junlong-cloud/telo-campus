import crypto from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { PREFIX_CACHE_BOUNDARY_MARKER } from './prompt-builder.js';
import { EPHEMERAL_TURN_CONTEXT_MARKER } from './context-manager.js';

// ============================================================================
// v0.20.1: Prefix-Cache Drift Auditor & Prompt Token Budget Breakdown
// Enables deterministic CI/eval checks that verify [tools] + [systemPrompt] +
// [shared conversation history] remain byte-identical across consecutive turns.
// ============================================================================

export interface PromptBudgetBreakdown {
  toolsSchemaChars: number;
  staticSystemPromptChars: number;
  dynamicTurnContextChars: number;
  conversationHistoryChars: number;
  totalChars: number;
  estimatedTokens: number;
  cacheablePrefixChars: number;
  cacheablePrefixPct: number;
  toolsOrderHash: string;
  systemPromptHash: string;
  warnings: string[];
}

export interface WireTurnSnapshot {
  tools: unknown[];
  systemPrompt: string;
  messages: unknown[];
}

export interface PrefixCacheDriftReport {
  stable: boolean;
  toolsIdentical: boolean;
  systemPromptIdentical: boolean;
  sharedHistoryMessagesChecked: number;
  firstDivergence: string | null;
  sharedPrefixChars: number;
  totalTurn2Chars: number;
  estimatedPrefixCacheHitPct: number;
  warnings: string[];
}

function sha16(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function stableJson(val: unknown): string {
  try {
    return JSON.stringify(val) ?? '';
  } catch {
    return '';
  }
}

function estimateMixedTokens(chars: number): number {
  // Mixed Chinese + English/JSON averages ~2.2 chars/token on DeepSeek/BPE tokenizers
  return Math.ceil(Math.max(0, chars) / 2.2);
}

export function analyzePromptBudget(input: {
  staticSystemPrompt: string;
  dynamicTurnContext?: string;
  tools: unknown[];
  messages: AgentMessage[] | unknown[];
}): PromptBudgetBreakdown {
  const warnings: string[] = [];
  const toolsJson = stableJson(input.tools || []);
  const toolsSchemaChars = toolsJson.length;
  const staticSystemPromptChars = (input.staticSystemPrompt || '').length;
  const dynamicTurnContextChars = (input.dynamicTurnContext || '').length;

  if (input.staticSystemPrompt.includes(PREFIX_CACHE_BOUNDARY_MARKER)) {
    warnings.push('systemPrompt 仍包含动态后缀边界标记，动态内容跨轮变化将打穿整段历史对话的 KV 缓存');
  }

  let historyChars = 0;
  let ephemeralCount = 0;
  for (const m of input.messages || []) {
    const serialized = stableJson(m);
    historyChars += serialized.length;
    if (serialized.includes(EPHEMERAL_TURN_CONTEXT_MARKER)) {
      ephemeralCount += 1;
    }
  }
  if (ephemeralCount > 1) {
    warnings.push(`检测到 ${ephemeralCount} 条临时上下文注入块，可能存在历史污染或重复喂入`);
  }

  const totalChars = toolsSchemaChars + staticSystemPromptChars + historyChars;
  // Static cacheable prefix = tools + staticSystemPrompt (+ history excluding ephemeral tail)
  const cacheablePrefixChars = Math.max(0, totalChars - dynamicTurnContextChars);
  const cacheablePrefixPct =
    totalChars > 0 ? Math.round((cacheablePrefixChars / totalChars) * 1000) / 10 : 100;

  return {
    toolsSchemaChars,
    staticSystemPromptChars,
    dynamicTurnContextChars,
    conversationHistoryChars: historyChars,
    totalChars,
    estimatedTokens: estimateMixedTokens(totalChars),
    cacheablePrefixChars,
    cacheablePrefixPct,
    toolsOrderHash: sha16(toolsJson),
    systemPromptHash: sha16(input.staticSystemPrompt || ''),
    warnings
  };
}

/**
 * Compares two consecutive wire-level LLM requests in exact KV prefix-cache order:
 *   1) `tools` schema array (order + definitions)
 *   2) `systemPrompt`
 *   3) shared prefix of `messages` (ignoring any trailing new-turn ephemeral injection on turn1)
 */
export function auditPrefixCacheStability(
  turn1: WireTurnSnapshot,
  turn2: WireTurnSnapshot
): PrefixCacheDriftReport {
  const warnings: string[] = [];
  const t1Tools = stableJson(turn1.tools || []);
  const t2Tools = stableJson(turn2.tools || []);
  const toolsIdentical = t1Tools === t2Tools;

  const t1Sys = String(turn1.systemPrompt || '');
  const t2Sys = String(turn2.systemPrompt || '');
  const systemPromptIdentical = t1Sys === t2Sys;

  const t1Msgs = (turn1.messages || []).map((m) => stableJson(m));
  const t2Msgs = (turn2.messages || []).map((m) => stableJson(m));

  const totalTurn2Chars = t2Tools.length + t2Sys.length + t2Msgs.reduce((s, x) => s + x.length, 0);

  let sharedPrefixChars = 0;
  let firstDivergence: string | null = null;
  let sharedHistoryMessagesChecked = 0;

  if (!toolsIdentical) {
    firstDivergence = 'tools: 工具列表顺序或定义在连续两轮间发生漂移（缓存从第 0 字节全部失效）';
    warnings.push(firstDivergence);
  } else {
    sharedPrefixChars += t2Tools.length;
    if (!systemPromptIdentical) {
      firstDivergence = 'systemPrompt: 系统提示词在连续两轮间发生改动（导致整段对话历史缓存全部失效）';
      warnings.push(firstDivergence);
    } else {
      sharedPrefixChars += t2Sys.length;
      const minLen = Math.min(t1Msgs.length, t2Msgs.length);
      for (let i = 0; i < minLen; i += 1) {
        // Stop counting once we hit the turn-1 ephemeral context block (expected to move to turn-2 tail)
        if (t1Msgs[i]!.includes(EPHEMERAL_TURN_CONTEXT_MARKER)) {
          break;
        }
        sharedHistoryMessagesChecked += 1;
        if (t1Msgs[i] === t2Msgs[i]) {
          sharedPrefixChars += t2Msgs[i]!.length;
        } else {
          firstDivergence = `messages[${i}]: 历史消息在第 ${i} 条被中途回改，打穿其后的 KV 前缀缓存`;
          warnings.push(firstDivergence);
          break;
        }
      }
    }
  }

  const estimatedPrefixCacheHitPct =
    totalTurn2Chars > 0 ? Math.round((sharedPrefixChars / totalTurn2Chars) * 1000) / 10 : 100;

  return {
    stable: toolsIdentical && systemPromptIdentical && firstDivergence === null,
    toolsIdentical,
    systemPromptIdentical,
    sharedHistoryMessagesChecked,
    firstDivergence,
    sharedPrefixChars,
    totalTurn2Chars,
    estimatedPrefixCacheHitPct,
    warnings
  };
}
