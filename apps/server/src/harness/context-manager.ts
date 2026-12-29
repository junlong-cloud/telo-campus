import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { HarnessPolicyDTO } from '@teachcub/shared';
import { DEFAULT_HARNESS_POLICY } from './policy.js';
import {
  DEFAULT_HARNESS_BUDGET,
  PHASE_BOUNDARY_LABELS,
  resolveContextCompactTriggerChars,
  type HarnessGuard
} from './guard.js';
import type { SessionToolSpillStore } from './tool-spill.js';

// ============================================================================
// DSH + v0.20.1 Context Manager:
// 1) Ephemeral Per-Turn Dynamic Context Injection (`injectEphemeralTurnContext`)
//    -> keeps `systemPrompt` & older turns byte-identical for KV prefix cache
// 2) Spill-Backed Tool-Result Pruning (`pruneVerboseToolResults`)
// 3) Strict Tool-Call / Tool-Result Pairing Guard (`findBalancedCompactionSplit`)
// 4) Phase-Boundary & Hard-Threshold Compaction + High-Watermark Convergence
// ============================================================================

export const EPHEMERAL_TURN_CONTEXT_MARKER = '<!-- TELO_EPHEMERAL_TURN_CONTEXT -->';

export interface HarnessContextTransformOptions {
  dynamicTurnContext?: string;
  spillStore?: SessionToolSpillStore | null;
}

/**
 * Attaches per-turn volatile context (KB snippets, personal memory, auto-triggered skills,
 * bot notes, project context card, attachment passthrough) onto the latest `user` message
 * ONLY inside the transient LLM request array — never saved to DB, never mutating `systemPrompt`
 * or older turns, and preserving strict alternating user/assistant roles for DeepSeek & Anthropic.
 */
export function injectEphemeralTurnContext(
  messages: AgentMessage[],
  dynamicContext?: string
): AgentMessage[] {
  const clean = String(dynamicContext || '').trim();
  if (!clean) return messages;
  // Idempotent: if already injected in this transient array, do not duplicate
  if (messages.some((m) => extractMessagePlainText(m).includes(EPHEMERAL_TURN_CONTEXT_MARKER))) {
    return messages;
  }

  const ephemeralHeader = `${EPHEMERAL_TURN_CONTEXT_MARKER}\n【本轮参考背景（临时挂载，不写入长期历史；以下为本轮自动召回的知识库、记忆与上下文，请结合下方最新提问参考使用）】\n\n${clean}\n\n---\n\n`;

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if ((messages[i] as { role?: string })?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) {
    const ephemeralMsg: AgentMessage = {
      role: 'user',
      content: ephemeralHeader.trimEnd(),
      timestamp: 0
    };
    const leadSys =
      messages.length > 0 && (messages[0] as { role?: string })?.role === 'system'
        ? [messages[0]!]
        : [];
    const rest = leadSys.length ? messages.slice(1) : messages;
    return [...leadSys, ephemeralMsg, ...rest];
  }

  const target = messages[lastUserIdx]!;
  const rawContent = (target as { content?: unknown }).content;
  let nextContent: unknown;
  if (typeof rawContent === 'string') {
    nextContent = `${ephemeralHeader}${rawContent}`;
  } else if (Array.isArray(rawContent)) {
    const hasNonText = rawContent.some(
      (b) => !b || typeof b !== 'object' || (b as { type?: string }).type !== 'text'
    );
    if (!hasNonText) {
      // Collapse pure-text user content to a single string so OpenAI/DeepSeek gateways
      // always receive a clean string `content` rather than multi-part text arrays.
      const combined = rawContent
        .map((b) => String((b as { text?: unknown }).text || ''))
        .join('\n');
      nextContent = `${ephemeralHeader}${combined}`;
    } else {
      nextContent = [{ type: 'text', text: ephemeralHeader }, ...rawContent];
    }
  } else {
    nextContent = ephemeralHeader;
  }

  const next = [...messages];
  next[lastUserIdx] = {
    ...target,
    content: nextContent
  } as AgentMessage;
  return next;
}

export interface ToolPruneOutcome {
  messages: AgentMessage[];
  prunedCount: number;
  savedChars: number;
}

function getMessageTextLength(msg: AgentMessage): number {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    return content.reduce((sum, blk) => {
      if (blk && typeof blk === 'object' && 'text' in blk && typeof (blk as { text?: unknown }).text === 'string') {
        return sum + (blk as { text: string }).text.length;
      }
      return sum + 120;
    }, 0);
  }
  return 120;
}

function extractMessagePlainText(msg: AgentMessage): string {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((blk) =>
        blk && typeof blk === 'object' && 'text' in blk && typeof (blk as { text?: unknown }).text === 'string'
          ? (blk as { text: string }).text
          : ''
      )
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function getAssistantToolCallIds(msg: AgentMessage): string[] {
  if ((msg as { role?: string }).role !== 'assistant') return [];
  const content = (msg as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const blk of content) {
    if (blk && typeof blk === 'object' && (blk as { type?: string }).type === 'toolCall') {
      const id = String((blk as { id?: string }).id || '').trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

function getToolResultCallId(msg: AgentMessage): string | null {
  if ((msg as { role?: string }).role !== 'toolResult') return null;
  const id = String((msg as { toolCallId?: string }).toolCallId || '').trim();
  return id || null;
}

/**
 * DSH `ctx.toolResultPruner` equivalent:
 * Preserves the latest `keepRecentToolResults` tool outputs verbatim and folds older verbose
 * tool outputs (> maxChars) into concise reference stubs while keeping toolCall/toolResult pairing intact.
 */
export function pruneVerboseToolResults(
  messages: AgentMessage[],
  opts?: { keepRecentToolResults?: number; maxChars?: number; spillStore?: SessionToolSpillStore | null }
): ToolPruneOutcome {
  const keepRecent = Math.max(1, opts?.keepRecentToolResults ?? DEFAULT_HARNESS_POLICY.toolPruneKeepRecent);
  const maxChars = Math.max(400, opts?.maxChars ?? DEFAULT_HARNESS_POLICY.toolPruneMaxChars);

  const toolResultIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if ((messages[i] as { role?: string })?.role === 'toolResult') {
      toolResultIndices.push(i);
    }
  }
  if (toolResultIndices.length <= keepRecent) {
    return { messages, prunedCount: 0, savedChars: 0 };
  }

  const pruneableIndices = new Set(toolResultIndices.slice(0, toolResultIndices.length - keepRecent));
  let prunedCount = 0;
  let savedChars = 0;

  const nextMessages = messages.map((msg, idx) => {
    if (!pruneableIndices.has(idx)) return msg;
    const text = extractMessagePlainText(msg);
    if (
      text.length <= maxChars ||
      text.startsWith('[Harness 已裁剪历史工具输出') ||
      text.startsWith('[Harness 大结果已落盘')
    ) {
      return msg;
    }
    const toolName = String((msg as { toolName?: string }).toolName || 'tool');
    const toolCallId = String((msg as { toolCallId?: string }).toolCallId || '').trim() || undefined;
    let stub: string;
    if (opts?.spillStore) {
      stub = opts.spillStore.spill(toolName, text, undefined, toolCallId).stubText;
    } else {
      const firstLines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(' | ')
        .slice(0, 220);
      stub = `[Harness 已裁剪历史工具输出 · ${toolName} · 原长 ${text.length} 字 · 首段摘要：${firstLines}${firstLines.length >= 220 ? '…' : ''} · 如需原文请重新按路径/段落读取]`;
    }
    prunedCount += 1;
    savedChars += Math.max(0, text.length - stub.length);
    const rawContent = (msg as { content?: unknown }).content;
    return {
      ...msg,
      content: typeof rawContent === 'string' ? stub : [{ type: 'text', text: stub }]
    } as AgentMessage;
  });

  return { messages: nextMessages, prunedCount, savedChars };
}

/**
 * DSH `toolPairingBalancedBefore` / `toolPairingBalancedAfter` equivalent:
 * Finds a split index `splitAt` inside `body` (so `older = body.slice(0, splitAt)` and
 * `recent = body.slice(splitAt)`) that NEVER leaves:
 *  - an orphaned `toolResult` at the head of `recent`, OR
 *  - an assistant message with `toolCall` IDs at the tail of `older` whose matching `toolResult` lives in `recent`.
 */
export function findBalancedCompactionSplit(body: AgentMessage[], desiredKeepTail: number): number {
  let splitAt = Math.max(0, body.length - desiredKeepTail);
  if (splitAt <= 0 || splitAt >= body.length) return 0;

  // Walk splitAt backward until no toolCall/toolResult pair crosses the boundary
  while (splitAt > 0) {
    const headMsg = body[splitAt]!;
    if ((headMsg as { role?: string }).role === 'toolResult') {
      splitAt -= 1;
      continue;
    }
    // Collect any toolCall IDs emitted in `older` whose toolResult appears in `recent`
    const recentResultIds = new Set<string>();
    for (let i = splitAt; i < body.length; i += 1) {
      const rid = getToolResultCallId(body[i]!);
      if (rid) recentResultIds.add(rid);
    }
    let crossedCallIndex = -1;
    for (let i = splitAt - 1; i >= 0; i -= 1) {
      const callIds = getAssistantToolCallIds(body[i]!);
      if (callIds.some((id) => recentResultIds.has(id))) {
        crossedCallIndex = i;
        break;
      }
    }
    if (crossedCallIndex !== -1) {
      splitAt = crossedCallIndex;
      continue;
    }
    break;
  }

  return splitAt;
}

/**
 * Pi-native transformContext hook:
 * Step 1: Prune older verbose tool outputs (DSH toolResultPruner) to keep KV budget lean.
 * Step 2: Check phase-boundary / hard compaction & high-watermark convergence.
 * Step 3: Split at a strictly tool-pair-balanced boundary and synthesize decision/action summary.
 */
export async function applyHarnessContextTransform(
  messages: AgentMessage[],
  guard: HarnessGuard,
  modelContextWindow?: number,
  policyOverrides?: Partial<HarnessPolicyDTO>,
  extra?: HarnessContextTransformOptions
): Promise<AgentMessage[]> {
  const policy: HarnessPolicyDTO = {
    ...DEFAULT_HARNESS_POLICY,
    ...(policyOverrides || {})
  };

  let workingMessages = messages;
  const approxPrePruneChars = workingMessages.reduce((sum, m) => sum + getMessageTextLength(m), 0);
  const preTriggerChars =
    typeof modelContextWindow === 'number' && modelContextWindow > 0
      ? resolveContextCompactTriggerChars(
          modelContextWindow,
          guard.config.contextCompactTriggerChars || DEFAULT_HARNESS_BUDGET.contextCompactTriggerChars
        )
      : guard.config.contextCompactTriggerChars;

  // When instant arrival-time spilling (`extra.spillStore`) AND prefixCacheOptimization are active,
  // keep normal multi-step turns strictly append-only (don't mutate mid-history and bust KV cache!)
  // and only trigger retrospective pruning under genuine near-compaction pressure (>= 90% threshold).
  const allowRetrospectivePrune =
    policy.toolPruneEnabled &&
    (!extra?.spillStore ||
      !policy.prefixCacheOptimization ||
      approxPrePruneChars >= Math.round(preTriggerChars * 0.9));

  if (allowRetrospectivePrune) {
    const pruned = pruneVerboseToolResults(workingMessages, {
      keepRecentToolResults: policy.toolPruneKeepRecent,
      maxChars: policy.toolPruneMaxChars,
      spillStore: extra?.spillStore ?? null
    });
    if (pruned.prunedCount > 0) {
      workingMessages = pruned.messages;
      guard.toolPrunedCount += pruned.prunedCount;
      guard.toolPrunedSavedChars += pruned.savedChars;
      guard.recordEvent('tool_results_pruned');
    }
  }

  const finalizeWithEphemeral = (arr: AgentMessage[]): AgentMessage[] =>
    extra?.dynamicTurnContext ? injectEphemeralTurnContext(arr, extra.dynamicTurnContext) : arr;

  const occupancyRatio = guard.getContextOccupancyRatio(modelContextWindow);
  const highWatermarkTriggered =
    !guard.highWatermarkNotified &&
    (occupancyRatio >= guard.config.contextHighWatermarkRatio ||
      guard.getElapsedActiveMs() >= Math.round(guard.config.timeoutMs * 0.78) ||
      (guard.config.maxTurns >= 6 && guard.turnsUsed >= guard.config.maxTurns - 2));

  const buildHighWatermarkNote = (): string => {
    const reasons: string[] = [];
    if (occupancyRatio >= guard.config.contextHighWatermarkRatio) {
      reasons.push(`真实上下文占用已达 ${Math.round(occupancyRatio * 100)}%`);
    }
    if (guard.getElapsedActiveMs() >= Math.round(guard.config.timeoutMs * 0.78)) {
      reasons.push(`已耗时 ${Math.round(guard.getElapsedActiveMs() / 1000)}s 接近单次时限`);
    }
    if (guard.config.maxTurns >= 6 && guard.turnsUsed >= guard.config.maxTurns - 2) {
      reasons.push(`已用 ${guard.turnsUsed}/${guard.config.maxTurns} 步`);
    }
    return `【Harness 高水位收敛指令（${reasons.join('、') || '资源高水位'}）】请立刻在现有已完成进度与落盘文件基础上收口整合交付：写清已完成结论、已生成文件清单与尚未完成的清晰断点，不要再开启新一轮探索、不要重复委派或反复试错。`;
  };

  if (workingMessages.length <= 10) {
    if (!highWatermarkTriggered) return finalizeWithEphemeral(workingMessages);
    guard.highWatermarkNotified = true;
    guard.recordEvent('context_high_watermark_converge');
    const leadSys =
      workingMessages.length > 0 && (workingMessages[0] as { role?: string }).role === 'system'
        ? [workingMessages[0]!]
        : [];
    const rest = leadSys.length ? workingMessages.slice(1) : workingMessages;
    return finalizeWithEphemeral([
      ...leadSys,
      { role: 'user', content: buildHighWatermarkNote(), timestamp: Date.now() },
      ...rest
    ]);
  }

  const approxChars = workingMessages.reduce((sum, m) => sum + getMessageTextLength(m), 0);
  const effectiveTriggerChars =
    typeof modelContextWindow === 'number' && modelContextWindow > 0
      ? resolveContextCompactTriggerChars(
          modelContextWindow,
          guard.config.contextCompactTriggerChars || DEFAULT_HARNESS_BUDGET.contextCompactTriggerChars
        )
      : guard.config.contextCompactTriggerChars;

  const phaseBoundaryHit =
    guard.phaseBoundaryPending &&
    (occupancyRatio >= guard.config.contextPhaseCompactRatio ||
      (occupancyRatio === 0 && approxChars >= Math.round(effectiveTriggerChars * 0.72)));
  const hardThresholdHit =
    occupancyRatio >= guard.config.contextHardCompactRatio || approxChars >= effectiveTriggerChars;

  if (!phaseBoundaryHit && !hardThresholdHit) {
    if (!highWatermarkTriggered) return finalizeWithEphemeral(workingMessages);
    guard.highWatermarkNotified = true;
    guard.recordEvent('context_high_watermark_converge');
    const leadSys =
      workingMessages.length > 0 && (workingMessages[0] as { role?: string }).role === 'system'
        ? [workingMessages[0]!]
        : [];
    const rest = leadSys.length ? workingMessages.slice(1) : workingMessages;
    return finalizeWithEphemeral([
      ...leadSys,
      { role: 'user', content: buildHighWatermarkNote(), timestamp: Date.now() },
      ...rest
    ]);
  }

  const leadSystem =
    workingMessages.length > 0 && (workingMessages[0] as { role?: string }).role === 'system'
      ? [workingMessages[0]!]
      : [];
  const body = leadSystem.length ? workingMessages.slice(1) : workingMessages;
  const desiredKeepTail = body.length > 18 ? 16 : Math.max(4, Math.min(6, Math.floor(body.length / 2)));
  if (body.length <= desiredKeepTail + 1) return finalizeWithEphemeral(workingMessages);

  const splitAt = findBalancedCompactionSplit(body, desiredKeepTail);
  if (splitAt <= 1 || splitAt >= body.length) return finalizeWithEphemeral(workingMessages);

  const older = body.slice(0, splitAt);
  const recent = body.slice(splitAt);

  const decisionBullets: string[] = [];
  const actionBullets: string[] = [];
  const contextBullets: string[] = [];

  for (const m of older) {
    const role = (m as { role?: string }).role || 'msg';
    const clean = extractMessagePlainText(m).replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    const tag = role === 'user' ? '用户' : role === 'assistant' ? '助手' : '工具';
    const isAction =
      role === 'toolResult' ||
      /已创建|已新建|已写入|已导出|已保存|已更新|已委派|已完成|已删除|已组建|校验脚本/.test(clean);
    const isDecision =
      /决定|确认|定稿|采用|要求|偏好|口径|目标|约束|红线|截止|学分|学时|课时|方案|预算|规范|记住/.test(clean);

    if (isAction) {
      actionBullets.push(`- [${tag}] ${clean.slice(0, 160)}${clean.length > 160 ? '…' : ''}`);
    } else if (isDecision) {
      decisionBullets.push(`- [${tag}] ${clean.slice(0, 180)}${clean.length > 180 ? '…' : ''}`);
    } else {
      contextBullets.push(`- [${tag}] ${clean.slice(0, 160)}${clean.length > 160 ? '…' : ''}`);
    }
  }

  const phaseTool = phaseBoundaryHit ? guard.consumePhaseBoundary() : null;
  const phaseLabel = phaseTool ? PHASE_BOUNDARY_LABELS[phaseTool] || phaseTool : '';
  const usageTag = occupancyRatio > 0 ? ` · 真实窗口占用 ${Math.round(occupancyRatio * 100)}%` : '';
  const summarySections: string[] = [
    phaseTool
      ? `【Harness 阶段边界自动压缩（${phaseLabel}${usageTag}）· 已归并较早 ${older.length} 条记录，保留最近 ${recent.length} 条原话】`
      : `【Harness 自动上下文压缩${usageTag} · 已归并较早 ${older.length} 条记录，保留最近 ${recent.length} 条原话】`
  ];
  if (decisionBullets.length > 0) {
    summarySections.push(`### 已确认目标与关键决策\n${decisionBullets.slice(-10).join('\n')}`);
  }
  if (actionBullets.length > 0) {
    summarySections.push(`### 已完成任务与工具产出\n${actionBullets.slice(-8).join('\n')}`);
  }
  if (contextBullets.length > 0) {
    summarySections.push(`### 较早对话脉络要点\n${contextBullets.slice(-8).join('\n')}`);
  }
  if (highWatermarkTriggered) {
    guard.highWatermarkNotified = true;
    guard.recordEvent('context_high_watermark_converge');
    summarySections.push(buildHighWatermarkNote());
  } else {
    summarySections.push('（请保持以上已确认结论、产出的资源与约束口径，继续处理下方最新对话）');
  }

  guard.recordEvent(phaseTool ? 'context_phase_compacted' : 'context_auto_compacted');
  if (guard.lastTurnInputTokens > 0) {
    guard.lastTurnInputTokens = Math.round(guard.lastTurnInputTokens * 0.5);
  }
  const summaryMsg: AgentMessage = {
    role: 'user',
    content: summarySections.join('\n\n'),
    timestamp: Date.now()
  };
  return finalizeWithEphemeral([...leadSystem, summaryMsg, ...recent]);
}
