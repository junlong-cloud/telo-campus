import type { AgentTool } from '@earendil-works/pi-agent-core';
import type {
  AgentRunDTO,
  BotDTO,
  ChannelAttachmentDTO,
  ClarityRequestDTO,
  DelegateTraceItemDTO,
  PermissionPolicy,
  ResolveClarityRequest,
  RunMode,
  SkillTelemetryTriggerMode,
  ThinkingLevel,
  UserDTO
} from '@teachcub/shared';
import type { BrowserEngineManager } from '../browser-engine.js';
import type { AppDatabase } from '../db.js';
import type { HarnessGuard, SessionToolSpillStore } from '../harness/index.js';
import type { SessionRunOutcome, SessionRunParams, SseEmitFn } from '../pi-runtime.js';

export interface PendingClarityEntry {
  clarity: ClarityRequestDTO;
  resolve: (result: ResolveClarityRequest) => void;
}

export interface WorkspaceToolContext {
  appDb: AppDatabase;
  browserEngine: BrowserEngineManager | null;
  pendingClarities: Map<string, PendingClarityEntry>;
  runSessionTurn: (params: SessionRunParams) => Promise<SessionRunOutcome>;
  user: UserDTO;
  sessionId: string;
  parentRunId: string;
  sourceType: AgentRunDTO['sourceType'];
  sourceTitle: string;
  projectId: string | null;
  selectedKbIds: string[];
  emit: SseEmitFn;
  bot: BotDTO | null;
  mode: RunMode;
  permission: PermissionPolicy;
  fallbackModelId: string;
  fallbackThinking: ThinkingLevel;
  delegateDepth: number;
  rootSourceType: AgentRunDTO['sourceType'];
  delegateTraces: DelegateTraceItemDTO[];
  attachments: ChannelAttachmentDTO[];
  turnAttachmentContext?: string;
  guard: HarnessGuard;
  spillStore?: SessionToolSpillStore | null;
  getAssistantTextLength?: () => number;
  parentGetAssistantTextLength?: () => number;
  onClarityResolvedTextNote?: (note: string) => void;
  onDelegatedClarityResolved?: (
    note: string,
    meta: { title: string; compactSummary: string; skipped: boolean }
  ) => void;
  onBotNoteSaved?: () => void;
  onSkillUsed?: (skillSlug: string, mode: SkillTelemetryTriggerMode) => void;
  allowTool: (toolName: string) => boolean;
  upsertAttachment: (att: ChannelAttachmentDTO) => void;
  turnConfirmedClarities: Array<{ botName: string; title: string; summary: string }>;
  runSerializedDelegate: <T>(fn: () => Promise<T>) => Promise<T>;
  runParallelDelegate: <T>(fn: () => Promise<T>) => Promise<T>;
  artifactSourceMeta: {
    sourceType: 'messages' | 'chat';
    sourceId: string;
    sourceTitle: string;
    updaterName: string;
  };
  pluginToolNames: Set<string>;
}

export interface WorkspaceToolModule {
  name: string;
  build: (ctx: WorkspaceToolContext) => AgentTool<any>[];
}

export function mergeUniqueTools(list: AgentTool<any>[]): AgentTool<any>[] {
  const seen = new Set<string>();
  const out: AgentTool<any>[] = [];
  for (const t of list) {
    if (!seen.has(t.name)) {
      seen.add(t.name);
      out.push(t);
    }
  }
  return out;
}
