import fs from 'node:fs';
import path from 'node:path';
import {
  Agent,
  type AgentEvent,
  type AgentTool,
  type StreamFn,
  type ThinkingLevel as PiThinkingLevel
} from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Message,
  type Model
} from '@earendil-works/pi-ai';
import { streamSimple as streamOpenAICompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as streamAnthropicMessages } from '@earendil-works/pi-ai/api/anthropic-messages';
import {
  deriveDelegationTaskTitle,
  type AgentRunDTO,
  type BotDTO,
  type ChannelAttachmentDTO,
  type ClarityQuestionDTO,
  type ClarityRequestDTO,
  type DelegateTraceItemDTO,
  type EnhancePromptResponse,
  type KbToolCitationDTO,
  type MessageDTO,
  type PermissionPolicy,
  type ResolveClarityRequest,
  type RunMode,
  type SkillTelemetryTriggerMode,
  type ThinkingLevel,
  type TokenStatsDTO,
  type ToolApprovalDTO,
  type ToolEventDTO,
  type UserDTO
} from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import { newId } from './crypto.js';
import {
  canUserIdAccessProject,
  canUserIdManageProject,
  getProjectMountedLocalPath,
  getProjectWorkspaceDir,
  listProjectFilesForUser,
  readProjectFileBufferByNameForUser,
  readProjectFileReadableTextForUser,
  readProjectTextFileForUser,
  renameProjectFileForUser,
  resolveExistingProjectFilePathForUser,
  upsertProjectFileForUser
} from './files.js';
import {
  auditPptxDeckLayout,
  buildPptxBuffer,
  editPptxBuffer,
  formatPptxOutlineText,
  getPptxPalette,
  normalizePptxTheme,
  parsePptxBuffer,
  type PptxEditOperation
} from './pptx-studio.js';
import {
  buildProDocxBuffer,
  buildProDocxWithQa,
  buildProXlsxBuffer,
  patchDocxSectionBuffer,
  patchXlsxCellsBuffer,
  type ProXlsxSheetInput
} from './office-engine.js';
import {
  assembleSurveyReport,
  parseTabularBuffer,
  refillSurveyDataFromTables,
  runBundledSurveyChartRenderer
} from './survey-report-assembler.js';
import {
  formatDeliverableQaNotice,
  inspectAndAutoRepairDeliverable,
  inspectDeliverableBuffer,
  type DeliverableQaReport
} from './deliverable-visual-qa.js';
import { getUserSettings, resolveProviderForModel, type ResolvedProvider } from './settings.js';
import {
  getSkillDetailForUser,
  listSkillsForUser,
  loadExpertPromptContext,
  readSkillReferenceForUser,
  runRoleValidatorScript
} from './catalog.js';
import { getTenantGovernance } from './admin.js';
import { buildPluginWorkspaceTools, PLUGIN_WRITE_TOOLS } from './plugins.js';
import { buildConnectorToolsForUser, resolveConfiguredSearchConnector } from './connectors.js';
import {
  formatExpandedKbHitsForPrompt,
  listAccessibleKbIdsForUser,
  quickLocalSearchAccessibleKbs,
  readKbFileSectionForUser,
  searchKnowledgeBasesForUser
} from './kb.js';
import { buildDualMcpOntologyPromptBlock } from './ontology/index.js';
import { extractMemoriesFromTurn, loadMemoryPromptBlock } from './memories.js';
import { loadRecentWikiMemorySummaryBlock } from './library.js';
import { createMockPiStreamFn } from './harness/mock-stream.js';
import { buildAllWorkspaceTools } from './tools/index.js';
import {
  applyHarnessContextTransform,
  applyThinkingOffToPayload,
  buildCompactDelegationDigest,
  buildStructuredSystemPrompt,
  buildSystemPrompt,
  checkToolExecutionPolicy,
  createAgentRun,
  detectPhantomDeliveryClaim,
  finishAgentRun,
  getTenantHarnessPolicy,
  globalHarnessHooks,
  guardBinaryValidatorInput,
  HarnessGuard,
  isLocalOrMockBaseUrl,
  isToolDisabledByCapabilityPolicy,
  mapThinkingLevel,
  normalizeRequestForPrefixCache,
  recordSkillRunTelemetry,
  resolveContextCompactTriggerChars,
  resolveDelegationModelId,
  resolveThinkingFormat,
  SessionToolSpillStore,
  shouldAutoRunValidator,
  shouldSpillToolOutput,
  type DelegationModelTier,
  type HarnessBudgetConfig,
  type ResolvedThinkingFormat
} from './harness/index.js';
export {
  applyThinkingOffToPayload,
  detectPhantomDeliveryClaim,
  guardBinaryValidatorInput,
  resolveDelegationModelId,
  resolveThinkingFormat,
  shouldAutoRunValidator,
  type DelegationModelTier,
  type ResolvedThinkingFormat
};
import { getBotByIdOrSlug, listBotsForUser, listBotTeamsForUser, mirrorBotRowById } from './bots.js';
import {
  checkTokenQuotaForUser,
  isCampusResourceAuthorizedForUser,
  recordAiAuditLog,
  recordTokenUsageLedger,
  releaseTokenQuotaReservation,
  reserveTokenQuotaForUser,
  settleTokenQuotaReservation
} from './campus-org.js';
import {
  buildTeloChiefTools,
  ensureBotDmChannel,
  finishDelegationStep,
  recordDelegationStepStart,
  resolveDelegationScopeFromSessionKey
} from './telo-chief-tools.js';
import type { BrowserEngineManager } from './browser-engine.js';
import {
  detectPythonRuntime,
  runProjectScriptForUser,
  snapshotProjectDirFiles,
  syncChangedProjectDirFiles
} from './project-sandbox.js';
import { classifyLocalCommand, executeLocalCommand, isLocalShellEnabled } from './local-shell.js';
import {
  buildProjectContextPromptBlock,
  upsertProjectContextEntries,
  type ProjectContextSectionKey
} from './project-context.js';
import {
  assessDelegationQuality,
  buildCompactSkillsSummary,
  buildPremisesGateSection,
  extractRunResultSummary,
  extractUserCorrectionNote,
  formatBotNotesPromptBlock,
  isSkillAllowedForBot,
  listBotNotesForUser,
  selectAutoInjectedSkills,
  upsertBotNoteForUser
} from './bot-intelligence.js';

export const MAX_SAME_BOT_DELEGATIONS_PER_TURN = 2;
export const MAX_TOTAL_DELEGATIONS_PER_TURN = 4;

const WEB_BROWSER_TOOLS = new Set([
  'web_search',
  'fetch_webpage',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_read_page'
]);

function formatBrowserElementsBrief(
  elements: Array<{
    index: number;
    ref?: string;
    tag: string;
    text: string;
    selector: string;
    href?: string;
    placeholder?: string;
    type?: string;
  }>
): string {
  if (!elements.length) return '（当前页面未识别到可见交互元素）';
  return elements
    .slice(0, 40)
    .map((el) => {
      const refId = el.ref || `e${el.index}`;
      const typeTag = el.tag === 'input' && el.type && el.type !== 'text' ? `[${el.type}]` : '';
      const hint = el.placeholder && el.placeholder !== el.text ? ` (${el.placeholder})` : '';
      return `[${refId}] <${el.tag}${typeTag}> ${el.text}${hint}`;
    })
    .join('\n');
}

function formatHumanTakeoverNote(state: { needsHumanTakeover?: boolean; humanTakeoverReason?: string | null }): string {
  if (!state.needsHumanTakeover) return '';
  return `\n\n【需要人工接管】${state.humanTakeoverReason || '当前页面包含登录或安全人机验证，请提醒用户在右侧浏览器画面中亲自完成操作后再继续，切勿尝试绕过验证。'}`;
}

export type SseEmitFn = (event: string, data: unknown) => void;

export interface SessionRunParams {
  user: UserDTO;
  sessionId: string;
  projectId: string | null;
  selectedExpertId: string | null;
  selectedKbIds: string[];
  mode: RunMode;
  permission: PermissionPolicy;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  history: MessageDTO[];
  userContent: string;
  emit: SseEmitFn;
  bot?: BotDTO | null;
  sourceType?: AgentRunDTO['sourceType'];
  sourceTitle?: string;
  channelId?: string | null;
  taskSessionId?: string | null;
  extraContextBlock?: string;
  delegateDepth?: number;
  parentSessionId?: string;
  rootSourceType?: AgentRunDTO['sourceType'];
  parentSignal?: AbortSignal;
  parentGetAssistantTextLength?: () => number;
  onDelegatedClarityResolved?: (
    note: string,
    meta: { title: string; compactSummary: string; skipped: boolean }
  ) => void;
  harnessOverrides?: Partial<HarnessBudgetConfig>;
  skipPersonalMemory?: boolean;
  onBeforeFinalizeRework?: (snapshot: {
    content: string;
    toolEvents: ToolEventDTO[];
    attachments: ChannelAttachmentDTO[];
    validatorReport: string;
  }) => { reworkPrompt: string; eventTag?: string; progressStep?: string } | null;
}

export interface MiniTaskTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model?: string;
}

function estimateConservativeTokens(text: string): number {
  const s = (text || '').trim();
  if (!s) return 0;
  const cjkCount = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const nonCjkCount = Math.max(0, s.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount * 1.2 + nonCjkCount / 4));
}

function resolveLiveModelTokenUsage(
  rawPrompt: unknown,
  rawCompletion: unknown,
  promptText: string,
  completionText: string,
  model: string
): MiniTaskTokenUsage {
  const pNum =
    typeof rawPrompt === 'number' && Number.isFinite(rawPrompt) && rawPrompt > 0
      ? Math.floor(rawPrompt)
      : 0;
  const cNum =
    typeof rawCompletion === 'number' && Number.isFinite(rawCompletion) && rawCompletion > 0
      ? Math.floor(rawCompletion)
      : 0;
  const promptTokens = pNum > 0 ? pNum : estimateConservativeTokens(promptText);
  const completionTokens = cNum > 0 ? cNum : estimateConservativeTokens(completionText);
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    model
  };
}

export interface PartialTokenStatsAttachment {
  promptTokens: number;
  completionTokens: number;
  model?: string;
  runId?: string;
}

export function getPartialTokenStatsFromError(err: unknown): PartialTokenStatsAttachment | null {
  if (!err || typeof err !== 'object') return null;
  const raw = err as {
    partialTokenStats?: TokenStatsDTO;
    partialModel?: string;
    partialRunId?: string;
  };
  const promptTokens = Math.max(0, Math.floor(Number(raw.partialTokenStats?.promptTokens || 0)));
  const completionTokens = Math.max(0, Math.floor(Number(raw.partialTokenStats?.completionTokens || 0)));
  if (promptTokens + completionTokens <= 0) return null;
  return {
    promptTokens,
    completionTokens,
    model: typeof raw.partialModel === 'string' && raw.partialModel ? raw.partialModel : undefined,
    runId: typeof raw.partialRunId === 'string' && raw.partialRunId ? raw.partialRunId : undefined
  };
}

export interface SessionRunOutcome {
  content: string;
  thinking: string;
  model: string;
  tokenStats: TokenStatsDTO;
  toolEvents: ToolEventDTO[];
  runId: string;
  durationMs: number;
  delegateTraces: DelegateTraceItemDTO[];
  attachments: ChannelAttachmentDTO[];
  harnessEvents: string[];
  validatorReport: string;
  reworkCount?: number;
  errorCode?: string;
  errorMessage?: string;
}

interface PendingApprovalEntry {
  approval: ToolApprovalDTO;
  resolve: (decision: 'approved' | 'rejected') => void;
}

interface PendingClarityEntry {
  clarity: ClarityRequestDTO;
  resolve: (result: ResolveClarityRequest) => void;
}

const WRITE_TOOLS = new Set([
  'write_project_file',
  'edit_project_file',
  'rename_project_file',
  'export_office_document',
  'assemble_survey_report',
  'create_pptx_deck',
  'edit_pptx_deck',
  'patch_docx_section',
  'patch_xlsx_cells',
  ...PLUGIN_WRITE_TOOLS
]);

export function isTransientScratchArtifactName(name: string): boolean {
  const base = String(name || '').trim().replace(/^.*[\\/]/, '');
  if (!base) return true;
  return /^(?:_|zz-)/i.test(base);
}

function cleanAssistantTailForPrediction(raw: string, maxChars = 220): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\|[^\n]*\|/g, ' ')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(-maxChars).replace(/^[，。、；：,.;:\s]+/u, '').trim();
}

function isTrivialGreetingOrAck(text: string): boolean {
  const s = text.trim();
  if (s.length <= 2) return true;
  return /^(?:你好|您好|嗨|哈喽|早|早安|晚上好|hi|hello|hey|谢谢|多谢|感谢|收到|好的|好哒|行|明白|知道了|了解|ok|okay|嗯|嗯嗯|好的谢谢|收到谢谢)[！!。.~～\s]*$/iu.test(
    s
  );
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(escaped, 'i');
}

export function formatHistoryToolReceipt(toolEvents?: ToolEventDTO[]): string {
  if (!Array.isArray(toolEvents) || toolEvents.length === 0) return '';
  const steers = toolEvents
    .filter((t) => t && t.toolName === '__user_steer__' && t.summary)
    .map((t) => t.summary.replace(/\s+/g, ' ').trim().slice(0, 160));
  const items = toolEvents
    .filter(
      (t) =>
        t &&
        t.toolName &&
        t.toolName !== 'search_knowledge_base' &&
        t.toolName !== 'read_knowledge_base_file' &&
        t.toolName !== '__user_steer__'
    )
    .slice(0, 6)
    .map((t) => {
      const st = t.status === 'done' ? '已完成' : t.status === 'rejected' ? '已拒绝' : t.status === 'error' ? '失败' : '执行中';
      return `${t.toolName}(${st})`;
    });
  const lines: string[] = [];
  if (steers.length > 0) {
    lines.push(`[本轮用户中途引导：${steers.join('；')}]`);
  }
  if (items.length > 0) {
    lines.push(`[系统回执·本轮实际已调用工具：${items.join('、')}]`);
  }
  return lines.length > 0 ? `\n${lines.join('\n')}` : '';
}

export function shouldSkipAutoKbLightSearch(userContent: string): boolean {
  const raw = String(userContent || '').trim();
  if (!raw || raw.length < 4) return true;
  // Always allow light search when user explicitly asks about docs/guides/policies/KBs
  if (/知识库|使用说明|指南|手册|规定|制度|办法|标准|出处|政策|通知|文档|资料|怎么绑定|微信扫码|免费领取|额度/i.test(raw)) {
    return false;
  }
  // Skip pure workspace/chief operations (creating bots, groups, scheduled tasks, memory ops)
  if (
    /(?:新建|创建|添加|删除|停用|更新|修改|盘点).{0,10}(?:助手|bot|群聊|专家团|工作群|定时任务|日程|提醒)/i.test(raw) ||
    /(?:拉群|组建.{0,8}群|cron|记住我|记一下|查一下个人记忆|个人记忆)/i.test(raw)
  ) {
    return true;
  }
  // Skip pure short copy-rewrite / translation / humanizer commands
  if (
    /^\/skill:(?:humanizer-chinese|brainstorming|discernment-nudge)\b/i.test(raw) ||
    /(?:把下面这句|把这段话|改得自然|去\s*AI\s*味|润色一下这句|翻译成|仅输出改写|只输出改写)/i.test(raw)
  ) {
    return true;
  }
  // Skip short casual greetings / role intro questions
  if (/^(?:你好|您好|hi|hello|在吗|谢谢|好的|收到|明白|请用\d+字以内说明你的(?:核心)?职责)[！!。.?？\s]*$/i.test(raw)) {
    return true;
  }
  return false;
}

function getApprovalScope(toolName: string): { key: string; label: string } {
  if (toolName === 'run_local_command') {
    return { key: 'local_command', label: '本会话记住：允许本机终端修改命令' };
  }
  if (WRITE_TOOLS.has(toolName)) {
    return { key: 'write_project_files', label: '本会话记住：允许本项目内写入文件' };
  }
  return { key: `tool:${toolName}`, label: `本会话记住：允许调用 ${toolName}` };
}

function getSyncedProjectFileName(
  appDb: AppDatabase | undefined,
  tenantId: string | undefined,
  projectId: string | null | undefined,
  fileName: string
): string | null {
  if (!appDb || !tenantId || !projectId || !fileName) return null;
  try {
    const row = appDb.db
      .prepare('SELECT name FROM project_files WHERE tenant_id = ? AND project_id = ? AND name = ? LIMIT 1')
      .get(tenantId, projectId, fileName) as { name: string } | undefined;
    return row?.name || null;
  } catch {
    return null;
  }
}

function expandAttachmentMarkersForModel(
  raw: string,
  appDb?: AppDatabase,
  tenantId?: string,
  userId?: string,
  projectId?: string | null
): string {
  const re = /^<!--TELO_ATT:([\s\S]*?)-->\r?\n?/;
  const match = re.exec(raw);
  if (!match) return raw;
  const rest = raw.slice(match[0].length).trim();
  try {
    const items = JSON.parse(match[1] || '[]') as Array<{
      name?: string;
      isImage?: boolean;
      sizeBytes?: number;
      attachmentId?: string;
      projectId?: string;
      inlineText?: string;
    }>;
    if (!Array.isArray(items) || items.length === 0) return rest || raw;
    const blocks: string[] = [];
    const legacyProjectFiles: Array<{ name: string }> = [];

    for (const item of items) {
      const name = String(item.name || '未命名文件');
      if (item.attachmentId && appDb && tenantId && userId) {
        const row = appDb.db
          .prepare(
            'SELECT id, name, ext, mime_type, size_bytes, extracted_text FROM chat_attachments WHERE id = ? AND tenant_id = ? AND user_id = ?'
          )
          .get(item.attachmentId, tenantId, userId) as
          | {
              id: string;
              name: string;
              ext: string;
              mime_type: string;
              size_bytes: number;
              extracted_text: string;
            }
          | undefined;
        if (row) {
          const syncedName = getSyncedProjectFileName(appDb, tenantId, projectId, row.name);
          const syncedNote = syncedName
            ? `；原文件已同步至当前项目目录「${syncedName}」，可直接用于脚本计算、套版导出或 PPT 编辑`
            : '';
          if (item.isImage || String(row.mime_type || '').startsWith('image/')) {
            blocks.push(
              `[用户上传了图片附件「${row.name}」（attachmentId=${row.id}，${Math.max(1, Math.round(row.size_bytes / 1024))} KB${syncedNote}）]`
            );
          } else if (row.extracted_text && row.extracted_text.trim()) {
            const full = row.extracted_text;
            const excerpt = full.slice(0, 12000);
            const truncNote =
              full.length > 12000
                ? `\n…（已注入前 12,000 字，共 ${full.length} 字；如需阅读后半部分请调用 read_chat_attachment(attachmentId="${row.id}", offset=12000)）`
                : '';
            blocks.push(`【用户上传附件：${row.name}（attachmentId=${row.id}${syncedNote}）】\n${excerpt}${truncNote}`);
          } else {
            blocks.push(
              `[用户上传了附件「${row.name}」（attachmentId=${row.id}，${row.ext} 格式，未提取到纯文本正文${syncedNote}）]`
            );
          }
          continue;
        }
      }
      if (item.projectId && item.name) {
        legacyProjectFiles.push({ name });
      } else if (item.inlineText) {
        blocks.push(`【附件：${name}】\n${String(item.inlineText || '').slice(0, 4000)}`);
      } else if (item.name) {
        blocks.push(`[用户附带${item.isImage ? '图片' : '文件'}：「${name}」]`);
      }
    }

    if (legacyProjectFiles.length > 0) {
      blocks.push(
        `[用户附带了以下项目文件（已保存在当前项目工作区，可直接读取）：${legacyProjectFiles
          .map((f) => `「${f.name}」`)
          .join('、')}]`
      );
    }
    return [blocks.join('\n\n'), rest || '请查看并处理我发送的附件。'].filter(Boolean).join('\n\n');
  } catch {
    return rest || raw;
  }
}

function extractTurnChatAttachmentContext(
  rawUserContent: string,
  history: MessageDTO[],
  appDb: AppDatabase,
  tenantId: string,
  userId: string,
  projectId?: string | null
): string {
  const re = /^<!--TELO_ATT:([\s\S]*?)-->\r?\n?/;
  const candidateTexts: string[] = [rawUserContent];
  for (let i = history.length - 1; i >= 0 && candidateTexts.length < 3; i--) {
    if (history[i].role === 'user' && /^<!--TELO_ATT:/.test(history[i].content || '')) {
      candidateTexts.push(history[i].content);
    }
  }
  const seenIds = new Set<string>();
  const blocks: string[] = [];
  let totalChars = 0;

  for (const text of candidateTexts) {
    const match = re.exec(text || '');
    if (!match) continue;
    try {
      const items = JSON.parse(match[1] || '[]') as Array<{
        name?: string;
        isImage?: boolean;
        attachmentId?: string;
        inlineText?: string;
      }>;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (item.attachmentId && !seenIds.has(item.attachmentId)) {
          seenIds.add(item.attachmentId);
          const row = appDb.db
            .prepare(
              'SELECT id, name, ext, mime_type, size_bytes, extracted_text FROM chat_attachments WHERE id = ? AND tenant_id = ? AND user_id = ?'
            )
            .get(item.attachmentId, tenantId, userId) as
            | {
                id: string;
                name: string;
                ext: string;
                mime_type: string;
                size_bytes: number;
                extracted_text: string;
              }
            | undefined;
          if (!row) continue;
          const syncedName = getSyncedProjectFileName(appDb, tenantId, projectId, row.name);
          const syncedNote = syncedName
            ? `；原文件已同步至项目目录「${syncedName}」，可直接用脚本/套版/PPT 工具读取`
            : '';
          const remaining = Math.max(0, 9000 - totalChars);
          if (item.isImage || String(row.mime_type || '').startsWith('image/')) {
            blocks.push(
              `- 图片附件「${row.name}」（attachmentId=${row.id}，${Math.max(1, Math.round(row.size_bytes / 1024))} KB${syncedNote}）`
            );
          } else if (row.extracted_text && row.extracted_text.trim()) {
            const perCap = Math.min(4500, remaining);
            const excerpt = perCap > 200 ? row.extracted_text.slice(0, perCap) : '';
            const moreNote =
              row.extracted_text.length > excerpt.length
                ? `\n…（已透传前 ${excerpt.length} 字，全文共 ${row.extracted_text.length} 字，请调用 \`read_chat_attachment(attachmentId="${row.id}", offset=${excerpt.length})\` 续读）`
                : '';
            const block = `### 附件：${row.name}（attachmentId=${row.id}${syncedNote}）\n${excerpt}${moreNote}`;
            blocks.push(block);
            totalChars += block.length;
          } else {
            blocks.push(
              `- 附件「${row.name}」（attachmentId=${row.id}，${row.ext} 格式，未提取到纯文本正文${syncedNote}）`
            );
          }
        } else if (item.inlineText && item.name && !seenIds.has(`inline:${item.name}`)) {
          seenIds.add(`inline:${item.name}`);
          const excerpt = String(item.inlineText).slice(0, 2000);
          blocks.push(`### 附件：${item.name}\n${excerpt}`);
          totalChars += excerpt.length;
        }
      }
    } catch {
      // ignore malformed attachment JSON
    }
  }

  if (blocks.length === 0) return '';
  return `## 用户本轮上传的对话附件（系统已自动透传，长文档可直接调用 read_chat_attachment 读取全文）\n\n${blocks.join('\n\n')}`;
}

function historyToPiMessages(
  history: MessageDTO[],
  appDb?: AppDatabase,
  tenantId?: string,
  userId?: string
): Message[] {
  const out: Message[] = [];
  for (const m of history) {
    const ts = Date.parse(m.createdAt) || Date.now();
    if (m.role === 'user') {
      out.push({
        role: 'user',
        content: expandAttachmentMarkersForModel(m.content, appDb, tenantId, userId),
        timestamp: ts
      });
    } else if (m.role === 'assistant') {
      const receipt = formatHistoryToolReceipt(m.toolEvents);
      out.push({
        role: 'assistant',
        content: [{ type: 'text', text: receipt ? `${m.content}${receipt}` : m.content }],
        api: 'openai-completions',
        provider: 'openai',
        model: m.model || 'deepseek-flash',
        usage: {
          input: m.tokenStats?.promptTokens ?? 0,
          output: m.tokenStats?.completionTokens ?? 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: m.tokenStats?.totalTokens ?? 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: 'stop',
        timestamp: ts
      });
    }
  }
  return out;
}


export class PiRuntimeManager {
  private readonly activeAgents = new Map<string, Agent>();
  private readonly activeRunContexts = new Map<
    string,
    {
      tenantId: string;
      userId: string;
      emit: SseEmitFn;
      toolEvents: ToolEventDTO[];
      markParagraphBreak: () => void;
    }
  >();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly pendingClarities = new Map<string, PendingClarityEntry>();
  private readonly childToParentSession = new Map<string, string>();
  private readonly activeChildSessions = new Map<string, Set<string>>();
  private readonly sessionRememberedApprovals = new Map<string, Set<string>>();
  private readonly forcedThinkingMiniModels = new Set<string>();

  private resolveRootSessionId(sessionId: string): string {
    let curr = sessionId;
    const visited = new Set<string>();
    while (this.childToParentSession.has(curr) && !visited.has(curr)) {
      visited.add(curr);
      curr = this.childToParentSession.get(curr)!;
    }
    return curr;
  }

  private resolveApprovalMemoryKey(sessionId: string): string {
    const root = this.resolveRootSessionId(sessionId);
    const chMatch = /^chn:([^:]+)(?::|$)/.exec(root);
    return chMatch ? `chn:${chMatch[1]}` : root;
  }

  hasRememberedApproval(sessionId: string, toolName: string): boolean {
    const key = this.resolveApprovalMemoryKey(sessionId);
    const scope = getApprovalScope(toolName);
    return Boolean(this.sessionRememberedApprovals.get(key)?.has(scope.key));
  }

  clearRememberedApprovals(sessionId: string): void {
    this.sessionRememberedApprovals.delete(this.resolveApprovalMemoryKey(sessionId));
  }

  constructor(
    private readonly appDb: AppDatabase,
    private readonly browserEngine?: BrowserEngineManager
  ) {}

  isSessionActive(sessionId: string): boolean {
    return this.activeAgents.has(sessionId);
  }

  isMockModelForUser(user: UserDTO, modelId?: string): boolean {
    const settings = getUserSettings(this.appDb, user.id);
    const effective = (modelId && modelId.trim()) || settings.defaultModel || 'deepseek-flash';
    const provider = resolveProviderForModel(this.appDb, user.tenantId, user.id, effective);
    return Boolean(!provider || provider.baseUrl.startsWith('mock://'));
  }

  private collectActiveDescendantSessions(sessionId: string): string[] {
    const result: string[] = [];
    const queue = Array.from(this.activeChildSessions.get(sessionId) || []);
    const seen = new Set<string>([sessionId]);
    while (queue.length > 0) {
      const cid = queue.shift()!;
      if (seen.has(cid)) continue;
      seen.add(cid);
      result.push(cid);
      const grandChildren = this.activeChildSessions.get(cid);
      if (grandChildren) {
        for (const gc of grandChildren) queue.push(gc);
      }
    }
    return result;
  }

  steerSession(sessionId: string, content: string): boolean {
    const rawTrimmed = content.trim();
    if (!rawTrimmed) return false;

    const agent = this.activeAgents.get(sessionId);
    const childIds = this.collectActiveDescendantSessions(sessionId);
    const activeChildren = childIds
      .map((cid) => ({ cid, childAgent: this.activeAgents.get(cid), childCtx: this.activeRunContexts.get(cid) }))
      .filter(
        (
          entry
        ): entry is {
          cid: string;
          childAgent: Agent;
          childCtx: {
            tenantId: string;
            userId: string;
            emit: SseEmitFn;
            toolEvents: ToolEventDTO[];
            markParagraphBreak: () => void;
          } | undefined;
        } => Boolean(entry.childAgent)
      );

    if (!agent && activeChildren.length === 0) return false;

    const ctx = this.activeRunContexts.get(sessionId);
    const expanded = ctx
      ? expandAttachmentMarkersForModel(rawTrimmed, this.appDb, ctx.tenantId, ctx.userId)
      : rawTrimmed;

    if (agent) {
      agent.steer({
        role: 'user',
        content: expanded,
        timestamp: Date.now()
      });
    }

    // Forward user steering directly into any running delegated specialist so it adjusts
    // smoothly on its next step without discarding completed reads/calculations.
    for (const child of activeChildren) {
      const childExpanded = child.childCtx
        ? expandAttachmentMarkersForModel(rawTrimmed, this.appDb, child.childCtx.tenantId, child.childCtx.userId)
        : expanded;
      child.childAgent.steer({
        role: 'user',
        content: `[用户在执行中途发来引导纠偏，请在下一步顺势吸收并调整，保留已完成的有效数据与文件] ${childExpanded}`,
        timestamp: Date.now()
      });
    }

    if (ctx) {
      ctx.markParagraphBreak();
      const steerItem: ToolEventDTO = {
        toolCallId: newId('steer'),
        toolName: '__user_steer__',
        summary:
          activeChildren.length > 0
            ? `${rawTrimmed}（已实时透传给正在执行的专职助手）`
            : rawTrimmed,
        status: 'done',
        resultPreview: ''
      };
      ctx.toolEvents.push(steerItem);
      ctx.emit('tool_start', steerItem);
      ctx.emit('tool_end', {
        toolCallId: steerItem.toolCallId,
        toolName: steerItem.toolName,
        status: 'done',
        resultPreview: ''
      });
      if (activeChildren.length > 0) {
        ctx.emit('delegate_progress', {
          step: `已收到引导「${rawTrimmed.slice(0, 28)}」，专职助手正在顺势调整…`
        });
      }
    }
    return true;
  }

  abortSession(sessionId: string): boolean {
    const agent = this.activeAgents.get(sessionId);
    if (!agent) return false;
    agent.abort();
    for (const [id, entry] of this.pendingApprovals.entries()) {
      if (entry.approval.sessionId === sessionId) {
        entry.resolve('rejected');
        this.pendingApprovals.delete(id);
      }
    }
    const rawId = sessionId.replace(/^chn:/, '');
    for (const [id, entry] of this.pendingClarities.entries()) {
      if (entry.clarity.sourceId === sessionId || entry.clarity.sourceId === rawId) {
        entry.resolve({ skipped: true });
        this.pendingClarities.delete(id);
      }
    }
    return true;
  }

  resolveClarity(
    tenantId: string,
    userId: string,
    clarityId: string,
    payload: ResolveClarityRequest
  ): ClarityRequestDTO | null {
    const row = this.appDb.db
      .prepare('SELECT * FROM clarity_requests WHERE id = ? AND tenant_id = ? AND user_id = ?')
      .get(clarityId, tenantId, userId) as
      | {
          id: string;
          source_type: string;
          source_id: string;
          title: string;
          subtitle: string;
          questions_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;

    const status: ClarityRequestDTO['status'] = payload.skipped ? 'skipped' : 'submitted';
    const answers = payload.answers || {};
    const customNotes = payload.customNotes || {};
    const now = new Date().toISOString();

    this.appDb.db
      .prepare('UPDATE clarity_requests SET status = ?, answers_json = ?, custom_notes_json = ?, resolved_at = ? WHERE id = ?')
      .run(status, JSON.stringify(answers), JSON.stringify(customNotes), now, clarityId);

    const pending = this.pendingClarities.get(clarityId);
    const savedAnchorOffset = pending?.clarity.anchorOffset;
    if (pending) {
      pending.resolve({ skipped: Boolean(payload.skipped), answers, customNotes });
      this.pendingClarities.delete(clarityId);
    }

    let questions: ClarityQuestionDTO[] = [];
    try {
      questions = JSON.parse(row.questions_json) as ClarityQuestionDTO[];
    } catch {
      questions = [];
    }

    return {
      id: row.id,
      sourceType: row.source_type === 'chat' ? 'chat' : 'messages',
      sourceId: row.source_id,
      title: row.title,
      subtitle: row.subtitle || undefined,
      questions,
      status,
      answers,
      customNotes,
      anchorOffset: savedAnchorOffset,
      createdAt: row.created_at,
      resolvedAt: now
    };
  }

  resolveApproval(
    tenantId: string,
    userId: string,
    approvalId: string,
    decision: 'approved' | 'rejected',
    options?: { rememberForSession?: boolean }
  ): ToolApprovalDTO | null {
    const row = this.appDb.db
      .prepare('SELECT * FROM tool_approvals WHERE id = ? AND tenant_id = ? AND user_id = ?')
      .get(approvalId, tenantId, userId) as
      | {
          id: string;
          session_id: string;
          tool_name: string;
          summary: string;
          args_preview: string;
          status: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;

    const scope = getApprovalScope(row.tool_name);
    const rememberedForSession = Boolean(decision === 'approved' && options?.rememberForSession);
    if (rememberedForSession) {
      const memKey = this.resolveApprovalMemoryKey(row.session_id);
      let set = this.sessionRememberedApprovals.get(memKey);
      if (!set) {
        set = new Set<string>();
        this.sessionRememberedApprovals.set(memKey, set);
      }
      set.add(scope.key);
    }

    const now = new Date().toISOString();
    this.appDb.db
      .prepare('UPDATE tool_approvals SET status = ?, resolved_at = ? WHERE id = ?')
      .run(decision, now, approvalId);

    const pending = this.pendingApprovals.get(approvalId);
    if (pending) {
      pending.resolve(decision);
      this.pendingApprovals.delete(approvalId);
    }

    return {
      id: row.id,
      sessionId: row.session_id,
      toolName: row.tool_name,
      summary: row.summary,
      argsPreview: row.args_preview,
      status: decision,
      rememberScopeKey: scope.key,
      rememberScopeLabel: scope.label,
      ...(rememberedForSession ? { rememberedForSession: true } : {}),
      createdAt: row.created_at
    };
  }

  private buildWorkspaceTools(opts: {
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
  }): AgentTool<any>[] {
    const {
      user,
      sessionId,
      parentRunId,
      sourceType,
      sourceTitle,
      projectId,
      selectedKbIds,
      emit,
      bot,
      mode,
      permission,
      fallbackModelId,
      fallbackThinking,
      delegateDepth,
      rootSourceType,
      delegateTraces,
      attachments,
      turnAttachmentContext,
      guard,
      spillStore,
      getAssistantTextLength,
      parentGetAssistantTextLength,
      onClarityResolvedTextNote,
      onDelegatedClarityResolved,
      onBotNoteSaved,
      onSkillUsed
    } = opts;
    const tools: AgentTool<any>[] = [];
    const upsertAttachment = (att: ChannelAttachmentDTO) => {
      if (isTransientScratchArtifactName(att.name)) return;
      const idx = attachments.findIndex(
        (a) => (att.fileId && a.fileId === att.fileId) || a.name === att.name
      );
      if (idx >= 0) {
        attachments[idx] = att;
      } else {
        attachments.push(att);
      }
    };
    const turnConfirmedClarities: Array<{ botName: string; title: string; summary: string }> = [];
    let delegateQueue: Promise<void> = Promise.resolve();
    const runSerializedDelegate = async <T>(fn: () => Promise<T>): Promise<T> => {
      const prev = delegateQueue;
      let release!: () => void;
      delegateQueue = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };
    const MAX_PARALLEL_DELEGATES = 3;
    let activeParallelDelegates = 0;
    const parallelWaiters: Array<() => void> = [];
    const runParallelDelegate = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (activeParallelDelegates >= MAX_PARALLEL_DELEGATES) {
        await new Promise<void>((resolve) => parallelWaiters.push(resolve));
      }
      activeParallelDelegates += 1;
      try {
        return await fn();
      } finally {
        activeParallelDelegates -= 1;
        const next = parallelWaiters.shift();
        if (next) next();
      }
    };
    const artifactSourceMeta = {
      sourceType: (sourceType === 'channel' || rootSourceType === 'channel' ? 'messages' : 'chat') as 'messages' | 'chat',
      sourceId: sessionId.replace(/^chn:/, ''),
      sourceTitle,
      updaterName: bot?.name || user.displayName || user.username
    };

    const allowTool = (toolName: string): boolean => {
      if (!bot) return true;
      if (
        toolName === 'load_skill_guide' ||
        toolName === 'read_skill_reference' ||
        toolName === 'save_bot_note' ||
        toolName === 'read_tool_spill'
      ) {
        return true;
      }
      if (toolName === 'delegate_to_bot') {
        return delegateDepth < 1 && bot.allowedDelegateBotIds.length > 0;
      }
      if (isToolDisabledByCapabilityPolicy(bot.capabilityPolicy, toolName)) {
        return false;
      }
      if (toolName === 'patch_docx_section') {
        if (bot.roleType === 'coordinator') return false;
        return (
          bot.toolMode === 'all' ||
          bot.toolIds.includes('export_office_document') ||
          bot.toolIds.includes(toolName)
        );
      }
      if (toolName === 'assemble_survey_report') {
        if (bot.roleType === 'coordinator') return false;
        return (
          bot.toolMode === 'all' ||
          bot.slug === 'reviewer' ||
          bot.toolIds.includes('export_office_document') ||
          bot.toolIds.includes(toolName)
        );
      }
      if (toolName === 'parse_official_college_data') {
        if (bot.roleType === 'coordinator') return false;
        return (
          bot.toolMode === 'all' ||
          bot.slug === 'researcher' ||
          bot.slug === 'sheet-analyst' ||
          bot.slug === 'teaching-expert' ||
          bot.slug === 'doc-writer' ||
          bot.toolIds.includes(toolName)
        );
      }
      if (toolName === 'inspect_office_deliverable') {
        return (
          bot.toolMode === 'all' ||
          bot.toolIds.includes('export_office_document') ||
          bot.toolIds.includes('create_pptx_deck') ||
          bot.toolIds.includes('inspect_office_deliverable')
        );
      }
      if (toolName === 'patch_xlsx_cells') {
        if (bot.roleType === 'coordinator') return false;
        return (
          bot.toolMode === 'all' ||
          bot.toolIds.includes('export_office_document') ||
          bot.toolIds.includes('run_project_script') ||
          bot.toolIds.includes('patch_xlsx_cells')
        );
      }
      if (bot.toolMode === 'all') return true;
      if (
        WEB_BROWSER_TOOLS.has(toolName) &&
        (/research/i.test(bot.slug) || bot.toolIds.includes('fetch_url'))
      ) {
        return true;
      }
      return bot.toolIds.includes(toolName);
    };

    return buildAllWorkspaceTools({
      appDb: this.appDb,
      browserEngine: this.browserEngine || null,
      pendingClarities: this.pendingClarities,
      runSessionTurn: (p) => this.runSessionTurn(p),
      user,
      sessionId,
      parentRunId,
      sourceType,
      sourceTitle,
      projectId,
      selectedKbIds,
      emit,
      bot,
      mode,
      permission,
      fallbackModelId,
      fallbackThinking,
      delegateDepth,
      rootSourceType,
      delegateTraces,
      attachments,
      turnAttachmentContext,
      guard,
      spillStore,
      getAssistantTextLength,
      parentGetAssistantTextLength,
      onClarityResolvedTextNote,
      onDelegatedClarityResolved,
      onBotNoteSaved,
      onSkillUsed,
      allowTool,
      upsertAttachment,
      turnConfirmedClarities,
      runSerializedDelegate,
      runParallelDelegate,
      artifactSourceMeta
    });
  }


  private waitForToolApproval(
    user: UserDTO,
    sessionId: string,
    toolName: string,
    args: unknown,
    emit: SseEmitFn,
    signal?: AbortSignal,
    requestedByBotName?: string
  ): Promise<'approved' | 'rejected'> {
    const id = newId('appr');
    const now = new Date().toISOString();
    const argObj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const fileLabel =
      typeof argObj.name === 'string'
        ? `「${argObj.name}」`
        : typeof argObj.fileName === 'string'
          ? `「${argObj.fileName}」`
          : '';
    const summaryMap: Record<string, string> = {
      write_project_file: `写入项目文件${fileLabel}`,
      edit_project_file: `局部改稿${fileLabel}`,
      rename_project_file: `重命名文件「${String(argObj.oldName || '')}」→「${String(argObj.newName || '')}」`,
      export_office_document: `导出成品文档${fileLabel}`,
      assemble_survey_report:
        argObj.mode === 'refill_survey'
          ? `回填问卷实测数据并刷新报告${fileLabel}`
          : argObj.mode === 'render_charts'
            ? `调用内置脚本一键生成调研图表${fileLabel}`
            : `确定性拼装调研终稿与 14 附件${fileLabel}`,
      create_pptx_deck: `制作可编辑 PPT${fileLabel}`,
      edit_pptx_deck: `局部修改 PPT${fileLabel}`,
      patch_docx_section: `局部修改 Word${fileLabel}`,
      patch_xlsx_cells: `局部修改 Excel${fileLabel}`,
      inspect_office_deliverable: `质检成品文档${fileLabel}`,
      run_local_command:
        typeof argObj.purpose === 'string' && argObj.purpose.trim()
          ? `本机终端：${argObj.purpose.trim().slice(0, 64)}`
          : `执行本机终端命令：${String(argObj.command || '').slice(0, 56)}`
    };
    const summary = summaryMap[toolName] || `调用工具 ${toolName}`;
    const argsPreview = JSON.stringify(argObj, null, 2).slice(0, 600);

    this.appDb.db
      .prepare(
        `INSERT INTO tool_approvals (id, tenant_id, user_id, session_id, tool_name, summary, args_preview, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(id, user.tenantId, user.id, sessionId, toolName, summary, argsPreview, now);

    const scope = getApprovalScope(toolName);
    const approval: ToolApprovalDTO = {
      id,
      sessionId,
      toolName,
      summary,
      argsPreview,
      status: 'pending',
      requestedByBotName,
      rememberScopeKey: scope.key,
      rememberScopeLabel: scope.label,
      createdAt: now
    };

    emit('approval_required', approval);

    return new Promise<'approved' | 'rejected'>((resolve) => {
      const finish = (decision: 'approved' | 'rejected') => {
        this.pendingApprovals.delete(id);
        emit('approval_resolved', { approvalId: id, decision });
        resolve(decision);
      };

      this.pendingApprovals.set(id, { approval, resolve: finish });

      if (signal) {
        if (signal.aborted) {
          this.appDb.db
            .prepare('UPDATE tool_approvals SET status = ?, resolved_at = ? WHERE id = ?')
            .run('rejected', new Date().toISOString(), id);
          finish('rejected');
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            if (this.pendingApprovals.has(id)) {
              this.appDb.db
                .prepare('UPDATE tool_approvals SET status = ?, resolved_at = ? WHERE id = ?')
                .run('rejected', new Date().toISOString(), id);
              finish('rejected');
            }
          },
          { once: true }
        );
      }
    });
  }

  async runSessionTurn(params: SessionRunParams): Promise<SessionRunOutcome> {
    const {
      user,
      sessionId,
      projectId,
      selectedExpertId,
      selectedKbIds,
      mode,
      permission,
      modelId,
      thinkingLevel,
      history,
      userContent,
      emit,
      bot = null,
      sourceType = 'session',
      sourceTitle = '工作台会话',
      channelId: explicitChannelId,
      taskSessionId: explicitTaskSessionId,
      extraContextBlock = '',
      delegateDepth = 0,
      parentSessionId,
      rootSourceType: explicitRootSourceType,
      parentSignal,
      parentGetAssistantTextLength,
      onDelegatedClarityResolved,
      harnessOverrides,
      skipPersonalMemory = false,
      onBeforeFinalizeRework
    } = params;
    const rootSourceType: AgentRunDTO['sourceType'] = explicitRootSourceType || sourceType;

    const startedAtMs = Date.now();
    const settings = getUserSettings(this.appDb, user.id);
    const effectiveModelId = (bot?.model && bot.model.trim()) || modelId;
    const rawThinking: ThinkingLevel =
      bot?.thinkingLevel && bot.thinkingLevel !== 'default' ? bot.thinkingLevel : thinkingLevel;
    // Speedup #4: Downgrade coordinator routing thinking to 'off' unless user explicitly configured
    // a non-default thinkingLevel on the coordinator Bot itself.
    const effectiveThinking: ThinkingLevel =
      bot?.roleType === 'coordinator' && bot.thinkingLevel === 'default' && delegateDepth === 0
        ? 'off'
        : rawThinking;
    const effectiveSkipPersonalMemory = skipPersonalMemory || delegateDepth > 0;
    const rawProjectId = projectId || bot?.defaultProjectId || null;
    const effectiveProjectId =
      rawProjectId && canUserIdAccessProject(this.appDb, user.tenantId, user.id, rawProjectId)
        ? rawProjectId
        : null;
    const effectiveKbIds = Array.from(new Set([...selectedKbIds, ...(bot?.kbIds || [])]));

    const runId = createAgentRun(this.appDb, {
      tenantId: user.tenantId,
      userId: user.id,
      botId: bot?.id ?? null,
      botName: bot?.name || 'Telo',
      avatarStyle: bot?.avatarStyle || 'bot-blue',
      sourceType,
      sourceId: sessionId,
      sourceTitle,
      taskPreview: userContent,
      model: effectiveModelId,
      channelId: explicitChannelId,
      taskSessionId: explicitTaskSessionId
    });

    if (effectiveModelId && !isCampusResourceAuthorizedForUser(this.appDb, user, 'model', effectiveModelId)) {
      const tip = `模型「${effectiveModelId}」未向您所在院系或专业分发授权，请切换为已授权模型后重试。`;
      emit('error', { code: 'model_not_authorized', message: tip });
      const durationMs = Date.now() - startedAtMs;
      finishAgentRun(this.appDb, runId, {
        status: 'error',
        stepsCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        durationMs,
        errorMessage: '所选模型未向当前组织授权'
      });
      return {
        content: '',
        thinking: '',
        model: effectiveModelId,
        tokenStats: {},
        toolEvents: [],
        runId,
        durationMs,
        delegateTraces: [],
        attachments: [],
        harnessEvents: [],
        validatorReport: '',
        errorCode: 'model_not_authorized'
      };
    }

    const provider: ResolvedProvider | null = resolveProviderForModel(
      this.appDb,
      user.tenantId,
      user.id,
      effectiveModelId
    );

    if (!effectiveSkipPersonalMemory) {
      const newlySavedMemories = extractMemoriesFromTurn(
        this.appDb,
        user.tenantId,
        user.id,
        sessionId,
        userContent,
        Boolean(settings.memoryEnabled)
      );
      for (const mem of newlySavedMemories) {
        if (mem.kind === 'explicit') {
          emit('memory_saved', { memory: mem });
        }
      }
    }

    if (!provider || (!provider.apiKey && !isLocalOrMockBaseUrl(provider.baseUrl))) {
      const tip =
        '尚未配置可用的模型 API Key。请点击左下角「设置 → 模型与服务商」，填入 DeepSeek API Key 或切换为本机/校内算力地址（如 http://127.0.0.1:8000/v1）后即可开始对话。';
      emit('error', { code: 'missing_api_key', message: tip });
      const durationMs = Date.now() - startedAtMs;
      finishAgentRun(this.appDb, runId, {
        status: 'error',
        stepsCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        durationMs,
        errorMessage: '未配置可用模型密钥'
      });
      return {
        content: '',
        thinking: '',
        model: effectiveModelId,
        tokenStats: {},
        toolEvents: [],
        runId,
        durationMs,
        delegateTraces: [],
        attachments: [],
        harnessEvents: [],
        validatorReport: '',
        errorCode: 'missing_api_key'
      };
    }

    const resolvedModelId =
      provider.models.length > 0 && !provider.models.includes(effectiveModelId)
        ? provider.models[0]!
        : effectiveModelId;

    const isAnthropicEndpoint = /anthropic\.com|\/anthropic/i.test(provider.baseUrl);
    const scannedMeta = provider.modelMeta?.[resolvedModelId];
    const useProviderDefault = effectiveThinking === 'default';
    const isThinkingOff = effectiveThinking === 'off';
    const thinkingFormat = resolveThinkingFormat(provider.baseUrl, resolvedModelId);
    const piModel: Model<'openai-completions' | 'anthropic-messages'> = {
      id: resolvedModelId,
      name: resolvedModelId,
      api: isAnthropicEndpoint ? 'anthropic-messages' : 'openai-completions',
      provider: provider.name,
      baseUrl: provider.baseUrl,
      reasoning: !useProviderDefault,
      ...(!isAnthropicEndpoint && !useProviderDefault
        ? {
            compat: {
              supportsReasoningEffort: true,
              thinkingFormat
            }
          }
        : {}),
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: scannedMeta?.contextWindow || 128000,
      maxTokens: scannedMeta?.maxTokens || 8192
    };

    const tenantHarnessPolicy = getTenantHarnessPolicy(this.appDb, user.tenantId);
    const dynamicCompactTrigger =
      harnessOverrides?.contextCompactTriggerChars ??
      resolveContextCompactTriggerChars(piModel.contextWindow, tenantHarnessPolicy.contextCompactTriggerChars);
    const guard = new HarnessGuard({
      maxTurns: bot?.maxTurns || tenantHarnessPolicy.maxTurnsDefault || 24,
      tokenBudget: Math.max(96_000, Math.min(240_000, piModel.contextWindow * 2)),
      ...(harnessOverrides || {}),
      contextCompactTriggerChars: dynamicCompactTrigger
    });

    let fullContent = '';
    let fullThinking = '';
    let needsParagraphBreakBeforeText = false;
    let pendingClaritySummaryNote = '';
    let tokenStats: TokenStatsDTO = {};
    const toolEvents: ToolEventDTO[] = [];
    const delegateTraces: DelegateTraceItemDTO[] = [];
    const attachments: ChannelAttachmentDTO[] = [];
    let validatorReport = '';

    // Pre-turn grounded KB retrieval
    let kbContextBlock = '';
    if (effectiveKbIds.length > 0) {
      const kbCallId = newId('kbs');
      const startItem: ToolEventDTO = {
        toolCallId: kbCallId,
        toolName: 'search_knowledge_base',
        summary: `在已选的 ${effectiveKbIds.length} 个知识库中查找参考资料`,
        status: 'running'
      };
      toolEvents.push(startItem);
      emit('tool_start', startItem);

      const hits = await searchKnowledgeBasesForUser(
        this.appDb,
        user.tenantId,
        user.id,
        effectiveKbIds,
        userContent,
        6
      );
      const uniqueHitFiles = Array.from(new Set(hits.map((h) => h.fileName)));
      const preview =
        hits.length > 0
          ? `找到 ${hits.length} 段参考内容，来自：${uniqueHitFiles.join('、')}`
          : '已选知识库中未找到直接相关内容';
      const preCitations: KbToolCitationDTO[] = hits.map((h) => ({
        kbId: h.kbId,
        kbName: h.kbName,
        fileId: h.fileId,
        fileName: h.fileName,
        chunkIndex: h.chunkIndex,
        snippet: h.snippet.slice(0, 220)
      }));
      startItem.status = 'done';
      startItem.resultPreview = preview;
      if (preCitations.length > 0) {
        startItem.citations = preCitations;
      }
      if (hits.length > 0) {
        startItem.summary = `已参考 ${uniqueHitFiles.length} 份知识库资料（${uniqueHitFiles.slice(0, 2).join('、')}${uniqueHitFiles.length > 2 ? ' 等' : ''}）`;
      }
      emit('tool_end', {
        toolCallId: kbCallId,
        toolName: 'search_knowledge_base',
        status: 'done',
        resultPreview: preview,
        ...(preCitations.length > 0 ? { citations: preCitations } : {})
      });

      const ontologyPreamble = buildDualMcpOntologyPromptBlock(
        this.appDb,
        user,
        effectiveKbIds,
        userContent
      );
      if (hits.length > 0) {
        kbContextBlock = [
          ontologyPreamble,
          '## 已勾选知识库检索到的权威原文片段（回答时请优先依据并注明标准格式 `[出处：知识库名 / 文件名 #片段N]`；如片段被截断请调用 `read_knowledge_base_file` 继续读全，原文未提及请明确说明「原文没有提及」）\n' +
            formatExpandedKbHitsForPrompt(this.appDb, user.tenantId, hits, { expandNeighbors: true, maxPerBlockChars: 1750 })
        ]
          .filter(Boolean)
          .join('\n\n');
      } else {
        kbContextBlock = [
          ontologyPreamble,
          '## 知识库检索提示\n已勾选的知识库未检索到与当前问题直接匹配的原文，若需核对完整文档可调用 `read_knowledge_base_file`，确实未提及请诚实说明「原文没有提及」。'
        ]
          .filter(Boolean)
          .join('\n\n');
      }
    } else if (delegateDepth === 0 && !shouldSkipAutoKbLightSearch(userContent)) {
      const autoHits = quickLocalSearchAccessibleKbs(this.appDb, user.tenantId, user.id, userContent, 4, 5.6);
      if (autoHits.length > 0) {
        const kbCallId = newId('kba');
        const uniqueAutoFiles = Array.from(new Set(autoHits.map((h) => h.fileName)));
        const preview = `已自动匹配 ${autoHits.length} 段参考内容，来自：${uniqueAutoFiles.join('、')}`;
        const autoCitations: KbToolCitationDTO[] = autoHits.map((h) => ({
          kbId: h.kbId,
          kbName: h.kbName,
          fileId: h.fileId,
          fileName: h.fileName,
          chunkIndex: h.chunkIndex,
          snippet: h.snippet.slice(0, 220)
        }));
        const autoItem: ToolEventDTO = {
          toolCallId: kbCallId,
          toolName: 'search_knowledge_base',
          summary: `已参考 ${uniqueAutoFiles.length} 份知识库资料（${uniqueAutoFiles.slice(0, 2).join('、')}${uniqueAutoFiles.length > 2 ? ' 等' : ''}）`,
          status: 'done',
          resultPreview: preview,
          citations: autoCitations
        };
        toolEvents.push(autoItem);
        emit('tool_start', { ...autoItem, status: 'running' });
        emit('tool_end', {
          toolCallId: kbCallId,
          toolName: 'search_knowledge_base',
          status: 'done',
          resultPreview: preview,
          citations: autoCitations
        });
        kbContextBlock =
          '## 自动命中的空间知识库参考片段（若与问题相关请优先参考并注明标准格式 `[出处：知识库名 / 文件名 #片段N]`；如片段截断可直接调 `read_knowledge_base_file` 读全）\n' +
          formatExpandedKbHitsForPrompt(this.appDb, user.tenantId, autoHits, { expandNeighbors: true, maxPerBlockChars: 1750 });
      }
    }

    // v0.15.0: Built-in Bots use the unified 3-layer progressive skill system (retiring the broken dual-track roleAssetSlug loader);
    // standalone sessions without a Bot retain selectedExpertId support.
    const govForExpert = user.role === 'admin' ? null : getTenantGovernance(this.appDb, user.tenantId);
    const expertAllowed =
      !selectedExpertId ||
      user.role === 'admin' ||
      !govForExpert?.disabledExpertIds.includes(selectedExpertId);
    const expertCtx =
      !bot && selectedExpertId && expertAllowed ? loadExpertPromptContext(this.appDb.repoRoot, selectedExpertId) : null;
    const activeValidatorName = bot?.validatorName || null;

    // v0.10.0: All bots and sessions inherit all enabled general cross-cutting skills by default,
    // while prioritizing each Bot's assigned domain skills and strictly honoring user & governance toggles.
    const govDisabledSkills =
      user.role === 'admin'
        ? new Set<string>()
        : new Set(getTenantGovernance(this.appDb, user.tenantId).disabledSkillIds);
    const allEnabledSkills = listSkillsForUser(this.appDb, user.tenantId, user.id).filter(
      (s) => s.enabled && s.kind === 'skill' && !govDisabledSkills.has(s.id)
    );
    const preferredSkillSet = new Set(bot?.skillIds || []);
    const orderedSkills =
      preferredSkillSet.size > 0
        ? [
            ...allEnabledSkills.filter((s) => preferredSkillSet.has(s.id) || preferredSkillSet.has(s.slug)),
            ...allEnabledSkills.filter((s) => !preferredSkillSet.has(s.id) && !preferredSkillSet.has(s.slug))
          ]
        : allEnabledSkills;

    // v0.7.3: Explicit Pi-native `/skill:<slug>` command resolution (strictly honors enabled skills!)
    let invokedSkillsBlock = '';
    const seenSkillIds = new Set<string>();
    const usedSkillsThisRun = new Map<string, SkillTelemetryTriggerMode>();
    const trackSkillUsage = (slug: string, triggerMode: SkillTelemetryTriggerMode) => {
      const clean = String(slug || '').trim();
      if (!clean) return;
      const prev = usedSkillsThisRun.get(clean);
      if (!prev || prev === 'auto') {
        usedSkillsThisRun.set(clean, triggerMode);
      }
    };
    const skillCmdMatches = Array.from(
      userContent.matchAll(/(?:^|\s)\/skill:([\u4e00-\u9fa5A-Za-z0-9_.-]+)/gi)
    );
    if (skillCmdMatches.length > 0) {
      const loadedGuides: string[] = [];
      for (const m of skillCmdMatches) {
        if (loadedGuides.length >= 3) break;
        const token = (m[1] || '').trim().toLowerCase();
        if (!token) continue;
        const matched = allEnabledSkills.find(
          (s) =>
            s.slug.toLowerCase() === token ||
            s.id.toLowerCase() === token ||
            s.name.toLowerCase() === token ||
            s.label.toLowerCase() === token
        );
        if (!matched || seenSkillIds.has(matched.id)) continue;
        seenSkillIds.add(matched.id);
        const detail = getSkillDetailForUser(this.appDb, user.tenantId, user.id, matched.id);
        if (!detail) continue;
        const callId = newId('skc');
        const guideText = (detail.skillMd || matched.desc || '').trim().slice(0, 8000);
        const evItem: ToolEventDTO = {
          toolCallId: callId,
          toolName: 'load_skill_guide',
          summary: `按 /skill:${matched.slug} 启用技能「${matched.label}」`,
          status: 'done',
          resultPreview: `已加载完整操作规范（${guideText.length} 字）`
        };
        toolEvents.push(evItem);
        emit('tool_start', { ...evItem, status: 'running' });
        emit('tool_end', {
          toolCallId: callId,
          toolName: 'load_skill_guide',
          status: 'done',
          resultPreview: evItem.resultPreview
        });
        loadedGuides.push(`### 技能「${matched.label}」(\`/skill:${matched.slug}\`)\n${guideText}`);
        trackSkillUsage(matched.slug, 'manual_cmd');
      }
      if (loadedGuides.length > 0) {
        invokedSkillsBlock =
          '## 用户通过 /skill: 显式调用的技能规程（本次回复必须严格按以下规程执行并交付）\n\n' +
          loadedGuides.join('\n\n');
      }
    }

    // v0.12.0: Deterministic Skill Auto-Pre-Injection for low-cost models (skip duplicates of /skill: and loaded roleAsset)
    const excludeFromAuto = new Set<string>(seenSkillIds);
    if (expertCtx?.expert.slug) {
      const strippedRoleSlug = expertCtx.expert.slug.replace(/^teachcub-/, '');
      excludeFromAuto.add(strippedRoleSlug);
      excludeFromAuto.add(`sk-${strippedRoleSlug}`);
    }
    const autoSkillResult = selectAutoInjectedSkills({
      appDb: this.appDb,
      tenantId: user.tenantId,
      userId: user.id,
      bot,
      allEnabledSkills,
      userContent,
      extraContextBlock,
      excludeSkillIds: excludeFromAuto,
      maxSkills: 2
    });
    const alreadyLoadedIds = new Set<string>([...seenSkillIds]);
    for (const sk of autoSkillResult.skills) {
      alreadyLoadedIds.add(sk.id);
      alreadyLoadedIds.add(sk.slug);
      trackSkillUsage(sk.slug, 'auto');
    }
    const skillsSummary = buildCompactSkillsSummary(
      orderedSkills,
      bot?.skillIds || [],
      alreadyLoadedIds,
      bot?.capabilityPolicy?.unselectedSkills ?? 'enabled'
    );

    // v0.12.0: Per-Bot persistent notes (rules / lessons / background) & pre-flight premises gate
    const botNotes = bot ? listBotNotesForUser(this.appDb, user.tenantId, user.id, bot.id) : [];
    const botNotesSection = bot ? formatBotNotesPromptBlock(botNotes, bot.name) : '';
    const isInteractiveForGate = rootSourceType !== 'im' && rootSourceType !== 'scheduled';
    const premisesGateSection = bot ? buildPremisesGateSection(bot, isInteractiveForGate) : '';
    let savedBotNoteThisTurn = false;

    // Coordinator delegation roster section (includes uninstalled built-in specialists + 6 expert team templates)
    let delegateRosterSection = '';
    if (bot && delegateDepth < 1 && bot.allowedDelegateBotIds.length > 0) {
      const canAny = bot.allowedDelegateBotIds.includes('*');
      const candidates = listBotsForUser(this.appDb, user).filter(
        (b) =>
          b.id !== bot.id &&
          b.roleType !== 'coordinator' &&
          (canAny || bot.allowedDelegateBotIds.includes(b.id) || bot.allowedDelegateBotIds.includes(b.slug))
      );
      const teamTemplates = canAny ? listBotTeamsForUser(this.appDb, user) : [];
      if (candidates.length > 0) {
        const botLines = candidates
          .map(
            (c) =>
              `- **${c.name}**(\`${c.slug}\`): ${c.shortTitle || c.duty.slice(0, 26)}`
          )
          .join('\n');
        const teamLines =
          teamTemplates.length > 0
            ? '\n专家团模板（`create_team_group`）：' +
              teamTemplates.map((t) => `${t.name}(\`${t.slug}\`)`).join('、')
            : '';
        delegateRosterSection =
          '## 调度与专职名册\n' +
          '- 能 1 位专家端到端交付的直接 `delegate_to_bot`（写清 `doneMeans` 验收标准）；跨岗复合任务先 `create_team_group` 再派活，**无前后依赖的子任务可同轮并行派发**，有依赖的按序接力。\n' +
          '- 系统会自动把本轮聊天附件与项目口径卡透传给专家，并对缺项自动打回补修 1 轮；专家已落盘满足要求的成品后**直接整合汇报交付**，不要再重复派发同一专家或转交他人反复润色/复审（除非用户明确要求独立审校）。\n' +
          botLines +
          teamLines;
      }
    }

    const recentUserContext = [
      userContent,
      ...history
        .filter((h) => h.role === 'user')
        .slice(-2)
        .map((h) => h.content)
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1200);

    const legacyMemoryBlock = effectiveSkipPersonalMemory
      ? ''
      : loadMemoryPromptBlock(
          this.appDb,
          user.tenantId,
          user.id,
          Boolean(settings.memoryEnabled),
          recentUserContext
        );
    const wikiMemorySummaryBlock = effectiveSkipPersonalMemory
      ? ''
      : loadRecentWikiMemorySummaryBlock(
          this.appDb,
          user.tenantId,
          user.id,
          Boolean(settings.memoryEnabled),
          8,
          bot?.id || null,
          recentUserContext
        );
    const memorySection = [legacyMemoryBlock, wikiMemorySummaryBlock].filter(Boolean).join('\n\n');

    const projectContextSection = buildProjectContextPromptBlock(
      this.appDb,
      user.tenantId,
      user.id,
      effectiveProjectId
    );
    const turnAttachmentContext = extractTurnChatAttachmentContext(
      userContent,
      history,
      this.appDb,
      user.tenantId,
      user.id,
      effectiveProjectId
    );

    const spillStore = new SessionToolSpillStore(this.appDb.dataDir, sessionId);
    const tools = this.buildWorkspaceTools({
      user,
      sessionId,
      parentRunId: runId,
      sourceType,
      sourceTitle,
      projectId: effectiveProjectId,
      selectedKbIds: effectiveKbIds,
      emit,
      bot,
      mode,
      permission,
      fallbackModelId: effectiveModelId,
      fallbackThinking: effectiveThinking,
      delegateDepth,
      rootSourceType,
      delegateTraces,
      attachments,
      turnAttachmentContext,
      guard,
      spillStore,
      getAssistantTextLength: () => fullContent.length,
      parentGetAssistantTextLength,
      onClarityResolvedTextNote: (note: string) => {
        pendingClaritySummaryNote = pendingClaritySummaryNote
          ? `${pendingClaritySummaryNote.trimEnd()}\n${note.trimStart()}`
          : note;
        needsParagraphBreakBeforeText = true;
      },
      onDelegatedClarityResolved,
      onBotNoteSaved: () => {
        savedBotNoteThisTurn = true;
      },
      onSkillUsed: (skillSlug, triggerMode) => {
        trackSkillUsage(skillSlug, triggerMode);
      }
    });

    const isMock = provider.baseUrl.startsWith('mock://');
    const wrapPayloadForPrefixCache = (rawOpts: Record<string, unknown>, isAnthropic: boolean) => {
      const prevOnPayload = typeof rawOpts.onPayload === 'function' ? rawOpts.onPayload : undefined;
      const baseOpts: Record<string, unknown> = { ...rawOpts };
      if (useProviderDefault) {
        delete baseOpts.reasoning;
        if (!isAnthropic) {
          delete baseOpts.maxTokens;
        }
      }
      if (!isThinkingOff && !tenantHarnessPolicy.prefixCacheOptimization) {
        return baseOpts;
      }
      return {
        ...baseOpts,
        onPayload: (payload: unknown, m: unknown) => {
          const next = prevOnPayload ? prevOnPayload(payload, m) : payload;
          return normalizeRequestForPrefixCache(next ?? payload, {
            format: thinkingFormat,
            isAnthropic,
            thinkingOff: isThinkingOff,
            stableToolOrder: tenantHarnessPolicy.prefixCacheOptimization
          });
        }
      };
    };
    const streamFn: StreamFn = isMock
      ? createMockPiStreamFn(new Set(tools.map((t) => t.name)))
      : isAnthropicEndpoint
        ? (model, context, options) => {
            const opts = wrapPayloadForPrefixCache((options || {}) as Record<string, unknown>, true);
            return streamAnthropicMessages(model as Model<'anthropic-messages'>, context, {
              ...(opts || {}),
              apiKey: provider.apiKey || 'local-no-key'
            });
          }
        : (model, context, options) => {
            const opts = wrapPayloadForPrefixCache((options || {}) as Record<string, unknown>, false);
            return streamOpenAICompletions(model as Model<'openai-completions'>, context, {
              ...(opts || {}),
              apiKey: provider.apiKey || 'local-no-key'
            });
          };

    const connectorsSummary = tools
      .filter((t) => t.name.startsWith('mcp_'))
      .map((t) => `- ${t.label} (${t.name})：${t.description}`)
      .join('\n');

    const builtPrompt = buildStructuredSystemPrompt({
      globalInstructions: settings.globalInstructions,
      mode,
      projectId: effectiveProjectId,
      bot,
      premisesGateSection,
      botNotesSection,
      projectContextSection,
      delegateRosterSection,
      expertSection: expertCtx?.systemSection,
      autoSkillsBlock: autoSkillResult.promptBlock,
      skillsSummary,
      connectorsSummary,
      invokedSkillsBlock,
      memorySection,
      kbContextBlock,
      hasKnowledgeBase: tools.some(
        (t) => t.name === 'search_knowledge_base' || t.name === 'read_knowledge_base_file'
      ),
      extraContextBlock,
      hasBrowserEngine: Boolean(this.browserEngine),
      hasProjectScript: tools.some((t) => t.name === 'run_project_script'),
      hasLocalShell: tools.some((t) => t.name === 'run_local_command'),
      prefixCacheOptimization: tenantHarnessPolicy.prefixCacheOptimization
    });

    // v0.20.1: Keep systemPrompt strictly static across turns when prefixCacheOptimization is enabled;
    // attach per-turn volatile context (KB, memory, auto-skills, notes) ephemerally before the latest user message.
    const effectiveSystemPrompt = tenantHarnessPolicy.prefixCacheOptimization
      ? builtPrompt.staticPrefix
      : builtPrompt.fullPrompt;
    const dynamicTurnContext = tenantHarnessPolicy.prefixCacheOptimization
      ? builtPrompt.dynamicSuffix
      : '';
    const exposedToolNames = new Set(tools.map((t) => t.name));

    const agent = new Agent({
      initialState: {
        systemPrompt: effectiveSystemPrompt,
        model: piModel,
        thinkingLevel: mapThinkingLevel(effectiveThinking),
        tools,
        messages: historyToPiMessages(history, this.appDb, user.tenantId, user.id)
      },
      streamFn,
      getApiKey: () => provider.apiKey || 'local-no-key',
      sessionId,
      maxRetryDelayMs: 6000,
      transformContext: (messages) =>
        applyHarnessContextTransform(
          messages,
          guard,
          harnessOverrides?.contextCompactTriggerChars !== undefined ? undefined : piModel.contextWindow,
          tenantHarnessPolicy,
          { dynamicTurnContext, spillStore }
        ),
      beforeToolCall: async ({ toolCall, args }, signal) => {
        const policyBlock = checkToolExecutionPolicy({
          toolName: toolCall.name,
          exposedToolNames,
          mode,
          writeTools: WRITE_TOOLS
        });
        if (policyBlock) return policyBlock;
        const guardCheck = guard.checkBeforeTool(toolCall.name);
        if (guardCheck) return guardCheck;
        const hookBlock = await globalHarnessHooks.runBeforeToolCall({
          toolName: toolCall.name,
          args,
          sessionId,
          botSlug: bot?.slug
        });
        if (hookBlock) return hookBlock;

        if (toolCall.name === 'run_local_command') {
          const argObj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
          const cmd = String(argObj.command || '').trim();
          const projectDir = effectiveProjectId
            ? getProjectWorkspaceDir(this.appDb, user.tenantId, effectiveProjectId)
            : null;
          const targetCwd = typeof argObj.cwd === 'string' && argObj.cwd.trim() ? argObj.cwd.trim() : projectDir || undefined;
          const cls = classifyLocalCommand(cmd, { cwd: targetCwd, projectDir });
          if (cls.tier === 'blocked') {
            return { block: true, reason: cls.reason };
          }
          if (mode === 'plan' && cls.tier !== 'silent_readonly') {
            return {
              block: true,
              reason: '当前处于「规划」模式，仅允许只读诊断命令，非只读执行已禁用，请先确认方案后再切回智能体模式。'
            };
          }
          if (cls.tier === 'needs_approval') {
            if (!isInteractiveForGate) {
              return {
                block: true,
                reason: `${cls.reason}（当前为非交互通道，已安全拦截，请在 Telo 桌面端内点击确认后执行）。`
              };
            }
            if (!this.hasRememberedApproval(sessionId, toolCall.name)) {
              const decision = await guard.runPaused(() =>
                this.waitForToolApproval(
                  user,
                  sessionId,
                  toolCall.name,
                  {
                    command: cmd,
                    cwd: targetCwd || '(默认目录)',
                    purpose: typeof argObj.purpose === 'string' ? argObj.purpose : '',
                    riskNote: cls.reason
                  },
                  emit,
                  signal,
                  delegateDepth > 0 && bot ? bot.name : undefined
                )
              );
              if (decision === 'rejected') {
                return { block: true, reason: '用户已拒绝执行本次本机终端修改命令。' };
              }
            }
          }
          return undefined;
        }

        if (WRITE_TOOLS.has(toolCall.name)) {
          if (mode === 'plan') {
            return {
              block: true,
              reason: '当前处于「规划」模式，写文件工具已禁用，请先与用户确认方案后再切回智能体模式。'
            };
          }
          if (permission === 'ask' && !this.hasRememberedApproval(sessionId, toolCall.name)) {
            const decision = await guard.runPaused(() =>
              this.waitForToolApproval(
                user,
                sessionId,
                toolCall.name,
                args,
                emit,
                signal,
                delegateDepth > 0 && bot ? bot.name : undefined
              )
            );
            if (decision === 'rejected') {
              return { block: true, reason: '用户已拒绝本次写入项目文件的请求。' };
            }
          }
        }
        return undefined;
      },
      afterToolCall: async ({ toolCall, args, result, isError }) => {
        guard.recordToolOutcome(toolCall.name, isError);
        await globalHarnessHooks.runAfterToolCall({
          toolName: toolCall.name,
          args,
          isError,
          sessionId,
          botSlug: bot?.slug
        });
        // Closed-loop auto-validator when a specialist with a bound Python validator writes/edits a file
        if (
          !isError &&
          activeValidatorName &&
          effectiveProjectId &&
          (toolCall.name === 'write_project_file' || toolCall.name === 'edit_project_file')
        ) {
          const argObj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
          const targetFile = typeof argObj.name === 'string' ? argObj.name : '';
          if (shouldAutoRunValidator(activeValidatorName, targetFile)) {
            const absPath = resolveExistingProjectFilePathForUser(
              this.appDb,
              user.tenantId,
              user.id,
              effectiveProjectId,
              targetFile
            );
            if (absPath) {
              const valRes = await runRoleValidatorScript(this.appDb.repoRoot, activeValidatorName, absPath, []);
              guard.recordEvent(`auto_validator:${activeValidatorName}`);
              const statusNote =
                valRes.exitCode === 0
                  ? `自动质检 ${activeValidatorName}.py 通过`
                  : `自动质检 ${activeValidatorName}.py 提示需修订（退出码 ${valRes.exitCode}）`;
              validatorReport = `${statusNote}：${valRes.output.slice(0, 240)}`;
              const existingText = Array.isArray(result.content)
                ? result.content
                    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
                    .map((c) => c.text)
                    .join('\n')
                : '';
              const combinedText = `${existingText}\n\n【Harness 自动质检回执 · ${statusNote}】\n${valRes.output.slice(0, 600)}`;
              if (tenantHarnessPolicy.toolPruneEnabled && shouldSpillToolOutput(toolCall.name, combinedText)) {
                const spilled = spillStore.spill(toolCall.name, combinedText, undefined, toolCall.id);
                guard.toolPrunedCount += 1;
                guard.toolPrunedSavedChars += Math.max(0, combinedText.length - spilled.stubText.length);
                guard.recordEvent('tool_output_spilled');
                return { content: [{ type: 'text', text: spilled.stubText }] };
              }
              return {
                content: [{ type: 'text', text: combinedText }]
              };
            }
          }
        }
        // v0.20.1: Instant arrival-time spill-to-disk for oversized tool outputs
        // Keeps message history append-only (preserving KV prefix cache) with zero data loss
        const turnWarn = !isError ? guard.getRemainingTurnsWarning(toolCall.name) : null;
        if (!isError && tenantHarnessPolicy.toolPruneEnabled && Array.isArray(result.content)) {
          const rawText = result.content
            .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
            .map((c) => c.text)
            .join('\n');
          if (shouldSpillToolOutput(toolCall.name, rawText)) {
            const spilled = spillStore.spill(toolCall.name, rawText, undefined, toolCall.id);
            guard.toolPrunedCount += 1;
            guard.toolPrunedSavedChars += Math.max(0, rawText.length - spilled.stubText.length);
            guard.recordEvent('tool_output_spilled');
            return {
              content: [{ type: 'text', text: turnWarn ? `${spilled.stubText}${turnWarn}` : spilled.stubText }]
            };
          }
          if (turnWarn) {
            return {
              content: [...result.content, { type: 'text', text: turnWarn }]
            };
          }
        } else if (turnWarn && Array.isArray(result.content)) {
          return {
            content: [...result.content, { type: 'text', text: turnWarn }]
          };
        }
        return undefined;
      }
    });

    const unsub = agent.subscribe((ev: AgentEvent) => {
      if (ev.type === 'message_update') {
        const ae = ev.assistantMessageEvent;
        if (ae.type === 'text_delta') {
          if (needsParagraphBreakBeforeText && ae.delta.length > 0) {
            needsParagraphBreakBeforeText = false;
            if (pendingClaritySummaryNote) {
              const note = pendingClaritySummaryNote;
              pendingClaritySummaryNote = '';
              fullContent += note;
              emit('delta', { text: note });
            } else if (fullContent.trim().length > 0 && !/\n\n$/.test(fullContent)) {
              const sep = fullContent.endsWith('\n') ? '\n' : '\n\n';
              fullContent += sep;
              emit('delta', { text: sep });
            }
          }
          fullContent += ae.delta;
          emit('delta', { text: ae.delta });
        } else if (ae.type === 'thinking_delta') {
          fullThinking += ae.delta;
          emit('thinking_delta', { text: ae.delta });
        }
      } else if (ev.type === 'tool_execution_start') {
        if (fullContent.trim().length > 0) {
          needsParagraphBreakBeforeText = true;
        }
        const argObj = (ev.args && typeof ev.args === 'object' ? ev.args : {}) as Record<string, unknown>;
        const toolLabels: Record<string, string> = {
          list_project_files: '查看项目文件列表',
          write_project_file: `${String(argObj.name || '新文件')}`,
          edit_project_file: `修改 ${String(argObj.name || '文件')}`,
          read_project_file: `${String(argObj.name || '文件')}`,
          find_project_files: `查找「${String(argObj.pattern || '*')}」`,
          rename_project_file: `${String(argObj.oldName || '')} → ${String(argObj.newName || '')}`,
          export_office_document: `生成 ${String(argObj.fileName || '成品文档')}`,
          assemble_survey_report:
            argObj.mode === 'refill_survey'
              ? `回填一手问卷并刷新 ${String(argObj.outputMdFileName || argObj.reportFileName || '调研报告')}`
              : argObj.mode === 'render_charts'
                ? `一键绘制调研图表 ${String(argObj.chartsSpecFileName || 'survey_charts_spec.json')}`
                : `确定性拼装调研报告与 14 附件 ${String(argObj.exportDocxFileName || argObj.outputMdFileName || '')}`,
          create_pptx_deck: `制作 PPT ${String(argObj.fileName || '演示文稿.pptx')}`,
          parse_official_college_data: `解析官方院校备案库与招考表格（${String(argObj.province || '')}·${String(argObj.majorName || '')}）`,
          read_pptx_deck: `读取 PPT ${String(argObj.fileName || '演示文稿.pptx')}`,
          edit_pptx_deck: `局部修改 PPT ${String(argObj.fileName || '演示文稿.pptx')}`,
          extract_lesson_media: `从「${String(argObj.sourceFileName || '教案')}」按小节精准拆图`,
          render_microcourse: `渲染动画微课 ${String(argObj.outputMp4Name || argObj.storyboardFileName || 'storyboard.json')}`,
          patch_docx_section: `局部修改 Word ${String(argObj.fileName || '文档.docx')}`,
          patch_xlsx_cells: `局部修改表格 ${String(argObj.fileName || '表格.xlsx')}`,
          inspect_office_deliverable: `交付前质检 ${String(argObj.fileName || '成品文档')}`,
          manage_task_checklist: '更新任务进度清单',
          ask_clarification: `${String(argObj.title || '确认关键前提').slice(0, 32)}`,
          load_skill_guide: `读取「${String(argObj.skillId || '')}」操作规范`,
          read_skill_reference: `查阅「${String(argObj.skillId || '')}」参考模板 ${String(argObj.refPath || '')}`,
          read_chat_attachment: `读取对话附件全文`,
          delegate_to_bot: `请 ${getBotByIdOrSlug(this.appDb, user.tenantId, String(argObj.targetBot || ''))?.name || String(argObj.targetBot || '')} 协助处理`,
          list_workspace_resources: '查看空间助手与资源概览',
          create_or_update_bot: argObj.updateExistingSlug
            ? `更新助手「${String(argObj.name || argObj.updateExistingSlug)}」`
            : `新建专职助手「${String(argObj.name || '新助手')}」`,
          create_team_group: `组建协作群「${String(argObj.name || '协作群')}」`,
          manage_scheduled_task:
            argObj.action === 'create'
              ? `创建定时任务「${String(argObj.name || '')}」`
              : argObj.action === 'toggle'
                ? '切换定时任务启停状态'
                : argObj.action === 'delete'
                  ? '删除定时任务'
                  : '查看空间定时任务',
          search_personal_memory: argObj.query
            ? `查阅个人记忆「${String(argObj.query).slice(0, 24)}」`
            : '查阅全部个人记忆',
          save_personal_memory: `记录个人记忆「${String(argObj.title || '').slice(0, 24)}」`,
          delete_personal_memory: `删除个人记忆「${String(argObj.keyword || '').slice(0, 24)}」`,
          save_bot_note: `记入岗位备忘「${String(argObj.content || '').slice(0, 28)}」`,
          update_project_context: '更新项目共享口径卡',
          run_project_script: argObj.purpose
            ? `运行脚本：${String(argObj.purpose).slice(0, 34)}`
            : `运行 ${argObj.language === 'python' ? 'Python' : 'Node'} 项目计算脚本`,
          run_local_command: argObj.purpose
            ? `本机终端：${String(argObj.purpose).slice(0, 38)}`
            : `执行终端命令「${String(argObj.command || '').slice(0, 38)}」`,
          search_project_files: `搜索「${String(argObj.query || '').slice(0, 32)}」`,
          search_knowledge_base: `查找「${String(argObj.query || '').slice(0, 36)}」相关资料`,
          read_knowledge_base_file: argObj.fileName
            ? argObj.query
              ? `精读「${String(argObj.fileName).slice(0, 30)}」中「${String(argObj.query).slice(0, 18)}」相关章节`
              : argObj.startChunk
                ? `精读「${String(argObj.fileName).slice(0, 32)}」第 ${String(argObj.startChunk)} 段起原文`
                : `精读知识库文档「${String(argObj.fileName).slice(0, 34)}」`
            : '查看可用知识库文档列表',
          run_role_validator: `核验文件 ${String(argObj.fileName || '')}`,
          fetch_url: `读取网页 ${String(argObj.url || '').slice(0, 40)}`,
          web_search: `联网搜索「${String(argObj.query || '').slice(0, 56)}」`,
          fetch_webpage: `读取网页 ${String(argObj.url || '').slice(0, 40)}`,
          browser_navigate: `浏览器打开 ${String(argObj.url || '').slice(0, 40)}`,
          browser_click: `浏览器点击 ${String(argObj.ref || argObj.text || argObj.selector || '页面位置').slice(0, 28)}`,
          browser_type: `浏览器${argObj.ref ? `在 ${String(argObj.ref)} ` : ''}输入「${String(argObj.text || '').slice(0, 24)}」`,
          browser_read_page: '读取右侧浏览器当前页面',
          format_academic_citation: `按 ${String(argObj.style || 'gbt7714').toLowerCase() === 'gbt7714' ? 'GB/T 7714' : String(argObj.style || '').toUpperCase()} 标准排版`,
          export_ics_calendar: `生成日程 ${String(argObj.fileName || '')}`,
          generate_quiz_sheet: `生成测验卷 ${String(argObj.fileName || '')}`,
          analyze_csv_table: `分析表格 ${String(argObj.fileName || '')}`,
          call_custom_connector: '调用外部服务'
        };
        const matchedTool = tools.find((t) => t.name === ev.toolName);
        const summary =
          toolLabels[ev.toolName] ||
          (matchedTool?.label ? `调用连接器：${matchedTool.label}` : ev.toolName);
        const item: ToolEventDTO = {
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          summary,
          status: 'running'
        };
        toolEvents.push(item);
        emit('tool_start', item);
      } else if (ev.type === 'tool_execution_end') {
        const preview = Array.isArray(ev.result?.content)
          ? ev.result.content
              .filter((c: { type?: string }) => c.type === 'text')
              .map((c: { text?: string }) => c.text || '')
              .join('\n')
              .slice(0, 300)
          : '';
        const status: ToolEventDTO['status'] = ev.isError
          ? preview.includes('拒绝')
            ? 'rejected'
            : 'error'
          : 'done';
        const rawDetails = ev.result?.details as { citations?: KbToolCitationDTO[] } | undefined;
        const citations =
          Array.isArray(rawDetails?.citations) && rawDetails.citations.length > 0
            ? rawDetails.citations
            : undefined;
        const existing = toolEvents.find((t) => t.toolCallId === ev.toolCallId);
        if (existing) {
          existing.status = status;
          existing.resultPreview = preview;
          if (citations) {
            existing.citations = citations;
          }
        }
        emit('tool_end', {
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          status,
          resultPreview: preview,
          ...(citations ? { citations } : {})
        });
      } else if (ev.type === 'turn_end') {
        if (ev.message.role === 'assistant' && ev.message.usage) {
          const u = ev.message.usage as {
            input?: number;
            output?: number;
            totalTokens?: number;
            cacheRead?: number;
            cacheWrite?: number;
          };
          const inTok = Number(u.input || 0);
          const outTok = Number(u.output || 0);
          const totTok = Number(u.totalTokens || inTok + outTok);
          const crTok = Number(u.cacheRead || 0);
          const cwTok = Number(u.cacheWrite || 0);
          tokenStats = {
            promptTokens: (tokenStats.promptTokens || 0) + inTok,
            completionTokens: (tokenStats.completionTokens || 0) + outTok,
            totalTokens: (tokenStats.totalTokens || 0) + totTok,
            cacheReadTokens: (tokenStats.cacheReadTokens || 0) + crTok,
            cacheWriteTokens: (tokenStats.cacheWriteTokens || 0) + cwTok
          };
          guard.recordTurnUsage(inTok, outTok, {
            cacheReadTokens: crTok,
            cacheWriteTokens: cwTok
          });
        } else {
          guard.recordTurnUsage(0, 0);
        }
      }
    });

    this.activeAgents.set(sessionId, agent);
    if (parentSessionId) {
      this.childToParentSession.set(sessionId, parentSessionId);
      let children = this.activeChildSessions.get(parentSessionId);
      if (!children) {
        children = new Set<string>();
        this.activeChildSessions.set(parentSessionId, children);
      }
      children.add(sessionId);
    }
    this.activeRunContexts.set(sessionId, {
      tenantId: user.tenantId,
      userId: user.id,
      emit,
      toolEvents,
      markParagraphBreak: () => {
        if (fullContent.trim().length > 0) {
          needsParagraphBreakBeforeText = true;
        }
      }
    });
    const onParentAbort = () => {
      try {
        if (!this.abortSession(sessionId)) {
          agent.abort();
        }
      } catch {
        // ignore abort error
      }
    };
    if (parentSignal) {
      if (parentSignal.aborted) {
        onParentAbort();
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    let finalStatus: 'done' | 'error' | 'aborted' = 'done';
    let runError = '';
    let warmReworkCount = 0;
    try {
      await agent.prompt(
        expandAttachmentMarkersForModel(userContent, this.appDb, user.tenantId, user.id, effectiveProjectId)
      );
      if (agent.state.errorMessage && !fullContent) {
        fullContent = `模型调用未完成：${agent.state.errorMessage}`;
        emit('delta', { text: fullContent });
        finalStatus = 'error';
        runError = agent.state.errorMessage;
      }

      // Speedup #3: Warm Agent instance reuse for bounded 1-round auto-rework (keeps all round-1 tool outputs/reads)
      if (finalStatus === 'done' && onBeforeFinalizeRework && !agent.signal?.aborted) {
        const reworkPlan = onBeforeFinalizeRework({
          content: fullContent,
          toolEvents,
          attachments,
          validatorReport
        });
        if (reworkPlan?.reworkPrompt) {
          warmReworkCount += 1;
          guard.grantReworkGraceTurns(6);
          guard.recordEvent(reworkPlan.eventTag || 'auto_rework');
          const previousContent = fullContent;
          fullContent = '';
          needsParagraphBreakBeforeText = false;
          await agent.prompt(reworkPlan.reworkPrompt);
          if (!fullContent.trim()) {
            fullContent = previousContent;
          }
        }
      }

      // Deterministic anti-phantom-delivery guard: if a low-cost model role-played delegation or file export
      // without actually invoking tools, force 1 real retry so users never receive fake deliverables.
      if (finalStatus === 'done' && !isMock && delegateDepth === 0) {
        const phantomReason = detectPhantomDeliveryClaim({
          bot,
          replyContent: fullContent,
          toolEvents,
          attachments
        });
        if (phantomReason) {
          guard.grantReworkGraceTurns(6);
          guard.recordEvent('anti_phantom_retry');
          fullContent = '';
          needsParagraphBreakBeforeText = false;
          emit('delta', { text: '\n\n（检测到上一段未实际调用工具，正在重新真实派活与生成成品…）\n\n' });
          await agent.prompt(`[系统硬校验拦截] ${phantomReason}`);
        }
      }

      // Strip any model-mimicked "[系统回执·本轮实际已调用工具：...]" tail so it never leaks into saved history
      fullContent = fullContent
        .replace(/\n?\[系统回执[·・:：]\s*本轮实际已调用工具[：:][^\]]*\]/g, '')
        .trimEnd();

      // Deterministic safety net: capture explicit user standing corrections ("下次…/以后…/记住…")
      // into this Bot's persistent notes even if a low-cost model forgot to call save_bot_note.
      if (bot && delegateDepth === 0 && !savedBotNoteThisTurn && finalStatus === 'done') {
        const autoCorrection = extractUserCorrectionNote(userContent);
        if (autoCorrection) {
          try {
            const saved = upsertBotNoteForUser(this.appDb, user.tenantId, user.id, bot.id, autoCorrection);
            const noteCallId = newId('bnauto');
            const kindLabel =
              saved.note.kind === 'rule' ? '工作规矩' : saved.note.kind === 'lesson' ? '踩坑教训' : '长期背景';
            const autoEvent: ToolEventDTO = {
              toolCallId: noteCallId,
              toolName: 'save_bot_note',
              summary: `已自动记入「${bot.name}」${kindLabel}：${saved.note.content.slice(0, 30)}`,
              status: 'done',
              resultPreview: saved.note.content
            };
            toolEvents.push(autoEvent);
            emit('tool_start', { ...autoEvent, status: 'running' });
            emit('tool_end', {
              toolCallId: noteCallId,
              toolName: 'save_bot_note',
              status: 'done',
              resultPreview: saved.note.content
            });
            emit('workspace_updated', {
              scopes: ['bots'],
              action: 'bot_note_saved',
              botId: bot.id,
              noteId: saved.note.id
            });
          } catch {
            // ignore non-critical note capture errors
          }
        }
      }
    } catch (err) {
      finalStatus = agent.signal?.aborted ? 'aborted' : 'error';
      runError = err instanceof Error ? err.message : String(err);
      if (
        err &&
        typeof err === 'object' &&
        (tokenStats.promptTokens || 0) + (tokenStats.completionTokens || 0) > 0
      ) {
        const enriched = err as {
          partialTokenStats?: TokenStatsDTO;
          partialModel?: string;
          partialRunId?: string;
        };
        enriched.partialTokenStats = { ...tokenStats };
        enriched.partialModel = effectiveModelId;
        enriched.partialRunId = runId;
      }
      throw err;
    } finally {
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
      unsub();
      this.activeAgents.delete(sessionId);
      this.activeRunContexts.delete(sessionId);
      if (parentSessionId) {
        this.childToParentSession.delete(sessionId);
        const children = this.activeChildSessions.get(parentSessionId);
        if (children) {
          children.delete(sessionId);
          if (children.size === 0) this.activeChildSessions.delete(parentSessionId);
        }
      }
      const durationMs = Date.now() - startedAtMs;
      finishAgentRun(this.appDb, runId, {
        status: finalStatus,
        stepsCount: Math.max(1, guard.turnsUsed),
        promptTokens: tokenStats.promptTokens || 0,
        completionTokens: tokenStats.completionTokens || 0,
        cacheReadTokens: tokenStats.cacheReadTokens || guard.totalCacheReadTokens || 0,
        cacheWriteTokens: tokenStats.cacheWriteTokens || guard.totalCacheWriteTokens || 0,
        durationMs,
        validatorReport,
        harnessEvents: guard.harnessEvents,
        errorMessage: runError,
        resultSummary: finalStatus === 'done' ? extractRunResultSummary(fullContent) : ''
      });
      if (usedSkillsThisRun.size > 0) {
        const reworkTriggered =
          sourceTitle.includes('自动验收补修') ||
          delegateTraces.some((t) => (t.reworkCount || 0) > 0) ||
          guard.harnessEvents.some((e) => e.startsWith('auto_rework:'));
        recordSkillRunTelemetry(
          this.appDb,
          Array.from(usedSkillsThisRun.entries()).map(([skillSlug, triggerMode]) => ({
            tenantId: user.tenantId,
            runId,
            skillSlug,
            botSlug: bot?.slug || '',
            triggerMode,
            outcome: finalStatus,
            reworkTriggered,
            durationMs
          }))
        );
      }
    }

    const durationMs = Date.now() - startedAtMs;
    return {
      content: fullContent || '（本次回复为空）',
      thinking: fullThinking,
      model: effectiveModelId,
      tokenStats,
      toolEvents,
      runId,
      durationMs,
      delegateTraces,
      attachments,
      harnessEvents: guard.harnessEvents,
      validatorReport,
      ...(warmReworkCount > 0 ? { reworkCount: warmReworkCount } : {}),
      ...(finalStatus === 'error' && runError ? { errorCode: 'agent_error', errorMessage: runError } : {})
    };
  }

  /**
   * Shared low-thinking lightweight model caller for all background mini-tasks
   * (auto-title, predict-next-input, prompt enhancement, personal memory distillation).
   * Always resolves configured provider (following defaultModel when unspecified) and
   * requests low / disabled thinking with automatic graceful retry if upstream rejects extra fields.
   */
  private async callMiniTaskModel(
    user: UserDTO,
    opts: {
      preferredModel?: string;
      systemPrompt: string;
      userContent: string;
      temperature: number;
      maxTokens: number;
      timeoutMs: number;
    }
  ): Promise<{ text: string; usedModel: string; tokenUsage: MiniTaskTokenUsage } | null> {
    const userSettings = getUserSettings(this.appDb, user.id);
    const chosen = (opts.preferredModel || '').trim();
    const targetModelId =
      (chosen && chosen !== 'off' ? chosen : '') || (userSettings.defaultModel || '').trim();
    const provider = resolveProviderForModel(this.appDb, user.tenantId, user.id, targetModelId);
    if (!provider || provider.baseUrl.startsWith('mock://')) return null;

    const isSeededPlaceholderLocal =
      !provider.apiKey && provider.name === '本地算力盒子 (OpenAI 兼容)';
    if (isSeededPlaceholderLocal) return null;
    if (!provider.apiKey && !isLocalOrMockBaseUrl(provider.baseUrl)) return null;

    const actualModel =
      targetModelId && provider.models.includes(targetModelId)
        ? targetModelId
        : provider.models[0] || targetModelId;
    if (!actualModel) return null;

    const isAnthropic =
      provider.presetId === 'anthropic' || /anthropic\.com|\/anthropic/i.test(provider.baseUrl);
    const sig = `${provider.baseUrl} ${actualModel}`.toLowerCase();
    const thinkingOffHint: Record<string, unknown> = isAnthropic
      ? { thinking: { type: 'disabled' } }
      : /openrouter\.ai/.test(sig)
        ? { reasoning: { effort: 'none' } }
        : /dashscope|qwen|siliconflow|hy4|hunyuan/.test(sig)
          ? { enable_thinking: false }
          : /deepseek|volces\.com|bigmodel\.cn|zhipu|glm|zcode|doubao/.test(sig)
            ? { thinking: { type: 'disabled' } }
            : { reasoning_effort: 'none' };

    const promptTextForEstimate = `${opts.systemPrompt}\n${opts.userContent}`;

    const sendOnce = async (
      withThinkingOff: boolean,
      maxTokens: number,
      timeoutMs: number
    ): Promise<{
      ok: boolean;
      status: number;
      text: string;
      finishReason?: string;
      hasReasoning?: boolean;
      tokenUsage?: MiniTaskTokenUsage;
    }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        if (isAnthropic) {
          const resp = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/v1/messages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': provider.apiKey,
              'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
              model: actualModel,
              max_tokens: maxTokens,
              temperature: opts.temperature,
              ...(withThinkingOff ? thinkingOffHint : {}),
              system: opts.systemPrompt,
              messages: [{ role: 'user', content: opts.userContent }]
            }),
            signal: controller.signal
          });
          if (!resp.ok) return { ok: false, status: resp.status, text: '' };
          const data = (await resp.json()) as {
            stop_reason?: string;
            content?: Array<{ type?: string; text?: string }>;
            usage?: { input_tokens?: number; output_tokens?: number };
          };
          const out = (data.content || [])
            .filter((c) => c.type === 'text' && c.text)
            .map((c) => c.text)
            .join('\n')
            .replace(/<think>[\s\S]*?<\/think>/gi, '')
            .trim();
          const hasReasoning = (data.content || []).some((c) => c.type === 'thinking');
          const tokenUsage = resolveLiveModelTokenUsage(
            data.usage?.input_tokens,
            data.usage?.output_tokens,
            promptTextForEstimate,
            out,
            actualModel
          );
          return {
            ok: Boolean(out),
            status: resp.status,
            text: out,
            finishReason: data.stop_reason === 'max_tokens' ? 'length' : data.stop_reason,
            hasReasoning,
            tokenUsage
          };
        }

        const resp = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {})
          },
          body: JSON.stringify({
            model: actualModel,
            temperature: opts.temperature,
            max_tokens: maxTokens,
            ...(withThinkingOff ? thinkingOffHint : {}),
            messages: [
              { role: 'system', content: opts.systemPrompt },
              { role: 'user', content: opts.userContent }
            ]
          }),
          signal: controller.signal
        });
        if (!resp.ok) return { ok: false, status: resp.status, text: '' };
        const data = (await resp.json()) as {
          choices?: Array<{
            finish_reason?: string;
            message?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null };
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            completion_tokens_details?: { reasoning_tokens?: number };
          };
        };
        const choice = data.choices?.[0];
        const out = (choice?.message?.content || '')
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .trim();
        const hasReasoning = Boolean(
          choice?.message?.reasoning_content ||
            choice?.message?.reasoning ||
            (data.usage?.completion_tokens_details?.reasoning_tokens || 0) > 0
        );
        const tokenUsage = resolveLiveModelTokenUsage(
          data.usage?.prompt_tokens,
          data.usage?.completion_tokens,
          promptTextForEstimate,
          out,
          actualModel
        );
        return {
          ok: Boolean(out),
          status: resp.status,
          text: out,
          finishReason: choice?.finish_reason,
          hasReasoning,
          tokenUsage
        };
      } finally {
        clearTimeout(timer);
      }
    };

    const modelCacheKey = `${provider.baseUrl}::${actualModel}`;
    const forcedThinkingTokens = Math.max(opts.maxTokens, 768);
    const forcedThinkingTimeout = Math.max(opts.timeoutMs, 12000);
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    const addUsage = (u?: MiniTaskTokenUsage) => {
      if (!u) return;
      totalPromptTokens += u.promptTokens;
      totalCompletionTokens += u.completionTokens;
    };
    const buildUsage = (): MiniTaskTokenUsage => ({
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens: totalPromptTokens + totalCompletionTokens,
      model: actualModel
    });

    const returnEmptyWithUsage = (): { text: string; usedModel: string; tokenUsage: MiniTaskTokenUsage } | null => {
      if (totalPromptTokens + totalCompletionTokens > 0) {
        return { text: '', usedModel: actualModel, tokenUsage: buildUsage() };
      }
      return null;
    };

    try {
      if (this.forcedThinkingMiniModels.has(modelCacheKey)) {
        const direct = await sendOnce(false, forcedThinkingTokens, forcedThinkingTimeout);
        addUsage(direct.tokenUsage);
        if (direct.ok && direct.text) {
          return { text: direct.text, usedModel: actualModel, tokenUsage: buildUsage() };
        }
        return returnEmptyWithUsage();
      }

      const first = await sendOnce(true, opts.maxTokens, opts.timeoutMs);
      addUsage(first.tokenUsage);
      if (first.ok && first.text) {
        return { text: first.text, usedModel: actualModel, tokenUsage: buildUsage() };
      }
      if (first.status === 200 && !first.text) {
        if (first.finishReason === 'length' || first.hasReasoning) {
          this.forcedThinkingMiniModels.add(modelCacheKey);
        }
        const retry = await sendOnce(false, forcedThinkingTokens, forcedThinkingTimeout);
        addUsage(retry.tokenUsage);
        if (retry.ok && retry.text) {
          return { text: retry.text, usedModel: actualModel, tokenUsage: buildUsage() };
        }
      } else if (first.status === 400 || first.status === 422) {
        const retry = await sendOnce(false, Math.max(opts.maxTokens, 160), opts.timeoutMs);
        addUsage(retry.tokenUsage);
        if (retry.ok && retry.text) {
          return { text: retry.text, usedModel: actualModel, tokenUsage: buildUsage() };
        }
      }
      return returnEmptyWithUsage();
    } catch {
      return returnEmptyWithUsage();
    }
  }

  async enhancePrompt(
    user: UserDTO,
    rawText: string,
    selectedKbNames: string[] = []
  ): Promise<EnhancePromptResponse & { tokenUsage?: MiniTaskTokenUsage }> {
    const cleaned = rawText.trim();
    const userSettings = getUserSettings(this.appDb, user.id);
    const preferredModel = (userSettings.enhancePromptModel || '').trim();
    const kbHint = selectedKbNames.length ? `已挂载知识库：${selectedKbNames.join('、')}。\n` : '';

    const live = await this.callMiniTaskModel(user, {
      preferredModel,
      systemPrompt:
        '你是中文提示词优化助手。请基于用户输入的原始草稿做克制而精准的润色：完整保留原意，按任务轻重适度补全目标、关键约束和期望输出形式；如涉及事实数据或规范，补充「缺项标注【待补充】、不编造」要求。不要生硬套模板或把简单需求拉成长篇八股。只输出优化后的提示词正文，不加前后客套话。',
      userContent: `${kbHint}原始输入：${cleaned}`,
      temperature: 0.3,
      maxTokens: 480,
      timeoutMs: 9000
    });
    if (live?.text) {
      return { enhanced: live.text, usedModel: live.usedModel, tokenUsage: live.tokenUsage };
    }

    const fallbackModel = preferredModel || userSettings.defaultModel || 'local';
    const kbLine = selectedKbNames.length
      ? `\n2. 优先依据已挂载知识库（${selectedKbNames.join('、')}）中的原文内容，并在结论处注明出处。`
      : '\n2. 如缺少关键基础数据或规范原文，请明确标注【待补充】，绝不编造。';

    const enhanced = `请围绕以下需求给出清晰、可直接使用的中文结果：\n\n【目标】\n${cleaned}\n\n【要求】\n1. 先给核心结论或结构框架，再展开具体内容。${kbLine}\n3. 结尾简要列出待确认项或下一步建议。`;

    return {
      enhanced,
      usedModel: `${fallbackModel} (structured-fallback)`,
      tokenUsage: live?.tokenUsage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    };
  }

  async generateShortTitle(user: UserDTO, firstUserText: string): Promise<string | null> {
    const userSettings = getUserSettings(this.appDb, user.id);
    const rawSetting = (userSettings.autoTitleModel ?? '').trim();
    if (rawSetting === 'off') return null;

    let textBody = firstUserText || '';
    let attachmentNames: string[] = [];
    const attMatch = /^<!--TELO_ATT:([\s\S]*?)-->\r?\n?/.exec(textBody);
    if (attMatch) {
      textBody = textBody.slice(attMatch[0].length);
      try {
        const items = JSON.parse(attMatch[1] || '[]') as Array<{ name?: string }>;
        if (Array.isArray(items)) {
          attachmentNames = items
            .map((it) => (typeof it?.name === 'string' ? it.name.trim() : ''))
            .filter(Boolean);
        }
      } catch {
        // ignore malformed attachment marker
      }
    }

    const cleaned = textBody
      .replace(/^[\s]*(?:请|麻烦|帮忙|帮我|你能帮我|请你帮我|请帮我|能不能帮我)+/u, '')
      .replace(/\s+/g, ' ')
      .trim();
    const effectiveSource =
      cleaned || (attachmentNames.length > 0 ? `分析 ${attachmentNames.slice(0, 2).join('、')}` : '');
    if (!effectiveSource) return null;

    const modelInput =
      attachmentNames.length > 0 && cleaned
        ? `附件：${attachmentNames.slice(0, 2).join('、')}\n需求：${cleaned}`
        : effectiveSource;

    const quotaCheck = checkTokenQuotaForUser(this.appDb, user);
    const live = quotaCheck.allowed
      ? await this.callMiniTaskModel(user, {
          preferredModel: rawSetting,
          systemPrompt:
            '根据用户首条消息提炼一个 6 到 14 字的简洁中文对话标题。只输出标题本身，不要引号、前缀、技能英文名和多余标点。',
          userContent: modelInput.slice(0, 320),
          temperature: 0.2,
          maxTokens: 64,
          timeoutMs: 8000
        })
      : null;
    if (live?.tokenUsage && live.tokenUsage.promptTokens + live.tokenUsage.completionTokens > 0) {
      recordTokenUsageLedger(this.appDb, {
        tenantId: user.tenantId,
        userId: user.id,
        deptId: user.deptId ?? null,
        majorId: user.majorId ?? null,
        source: 'auto_title',
        model: live.tokenUsage.model || live.usedModel,
        promptTokens: live.tokenUsage.promptTokens,
        completionTokens: live.tokenUsage.completionTokens
      });
    }
    if (live?.text) {
      const firstLine =
        live.text
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) || '';
      const raw = firstLine
        .replace(/^(?:标题|会话标题|对话标题)\s*[:：]\s*/u, '')
        .replace(/^[「"“'《*#\-•\s]+|[」"”'》.。!！?？*\s]+$/gu, '')
        .trim();
      const isBoilerplateIntro =
        /^我是(?:混元|DeepSeek|通义|千问|豆包|Kimi|智谱|AI|人工智能|一个)/u.test(raw) ||
        raw.length > 26;
      if (raw.length >= 2 && !isBoilerplateIntro) return raw.slice(0, 20);
    }

    const fallbackClean = effectiveSource
      .replace(/^(?:@[\u4e00-\u9fa5A-Za-z0-9_.-]+\s*)+/u, '')
      .replace(/(?:^|\s)\/skill:[a-zA-Z0-9_.-]+\s*/gi, ' ')
      .replace(
        /^(?:请)?(?:帮我)?(?:继续)?(?:严格)?(?:使用|调用|按照|按|用)\s*(?:[a-zA-Z0-9]+[-_][a-zA-Z0-9_.-]+\s*(?:技能|规程|规范)?|[a-zA-Z0-9_.-]+\s*(?:技能|规程|规范))[，,：:\s]*/iu,
        ''
      )
      .replace(/^(?:基于|根据|结合|针对|围绕)(?:我)?(?:刚)?(?:上传的|提供的|这份|这个|以下|附件中的)?\s*/u, '')
      .trim();
    const fallbackCandidate = fallbackClean || effectiveSource;
    const clauses = fallbackCandidate
      .split(/[。！？\n；;，,]/u)
      .map((c) => c.trim())
      .filter((c) => c.length >= 4 && !/^(?:使用|调用)\s*[a-zA-Z0-9]+[-_][a-zA-Z0-9_.-]+/i.test(c));
    const firstClause = clauses[0] || fallbackCandidate;
    return firstClause.length > 16 ? `${firstClause.slice(0, 15)}…` : firstClause;
  }

  async predictNextUserInput(
    user: UserDTO,
    userText: string,
    assistantText: string
  ): Promise<{ prediction: string; usedModel: string; tokenUsage?: MiniTaskTokenUsage }> {
    const zeroUsage: MiniTaskTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const userSettings = getUserSettings(this.appDb, user.id);
    if (!userSettings.predictNextInput) {
      return { prediction: '', usedModel: 'disabled', tokenUsage: zeroUsage };
    }
    const cleanUser = (userText || '')
      .replace(/^<!--TELO_ATT:[\s\S]*?-->\r?\n?/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanAssistant = assistantText.trim();
    if (!cleanUser || !cleanAssistant || cleanAssistant.length < 24) {
      return { prediction: '', usedModel: 'skipped', tokenUsage: zeroUsage };
    }
    if (/本次回复为空|模型响应出错|请先配置模型服务商|暂未配置可用/u.test(cleanAssistant)) {
      return { prediction: '', usedModel: 'skipped', tokenUsage: zeroUsage };
    }
    if (isTrivialGreetingOrAck(cleanUser) && cleanAssistant.length < 180) {
      return { prediction: '', usedModel: 'skipped', tokenUsage: zeroUsage };
    }

    const preferredModel =
      userSettings.autoTitleModel && userSettings.autoTitleModel !== 'off'
        ? userSettings.autoTitleModel
        : '';
    const userSnippet = cleanUser.slice(0, 120);
    const assistantTail = cleanAssistantTailForPrediction(cleanAssistant, 220);

    const live = await this.callMiniTaskModel(user, {
      preferredModel,
      systemPrompt:
        '根据这轮问答结尾，预测用户下一句最可能发的简短中文指令（8-18字以内）。只输出这一句本身，不要引号、序号或解释。',
      userContent: `问：${userSnippet}\n答尾：${assistantTail}`,
      temperature: 0.3,
      maxTokens: 32,
      timeoutMs: 7000
    });
    if (live?.text) {
      const firstLine =
        live.text
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) || '';
      const out = firstLine
        .replace(/^["“'「\-\d.、\s]+|["”'」]+$/gu, '')
        .trim();
      if (out.length >= 4 && out.length <= 30) {
        return { prediction: out, usedModel: live.usedModel, tokenUsage: live.tokenUsage };
      }
      return { prediction: '', usedModel: 'unavailable', tokenUsage: live.tokenUsage };
    }

    return { prediction: '', usedModel: 'unavailable', tokenUsage: live?.tokenUsage ?? zeroUsage };
  }

  /**
   * v0.7.1: Ephemeral `/btw` side-question (borrows recent conversation context,
   * never writes to history, never mutates files or triggers tools).
   */
  async answerBtwQuestion(
    user: UserDTO,
    opts: {
      question: string;
      contextMessages: Array<{ sender: string; content: string }>;
      model?: string;
    }
  ): Promise<{
    question: string;
    answer: string;
    usedModel: string;
    durationMs: number;
    tokenUsage?: MiniTaskTokenUsage;
  }> {
    const started = Date.now();
    const question = opts.question.trim();
    const userSettings = getUserSettings(this.appDb, user.id);
    const modelId =
      (opts.model || '').trim() ||
      (userSettings.defaultModel || '').trim() ||
      (userSettings.autoTitleModel || '').trim() ||
      'deepseek-flash';
    const provider = resolveProviderForModel(this.appDb, user.tenantId, user.id, modelId);
    const actualModel =
      provider && provider.models.includes(modelId) ? modelId : provider?.models[0] || modelId;

    const contextSummary = opts.contextMessages
      .slice(-6)
      .map((m) => `- ${m.sender}：${m.content.replace(/\s+/g, ' ').trim().slice(0, 260)}`)
      .join('\n');

    const btwSystemPrompt =
      '用户正在进行主线对话，但用 /btw 顺便提了一个临时插问。请结合附带的近期上下文，用简短清晰的中文直接给出答案（不超过 6 行）。不客套、不更改主线任务，也不要虚构未提供的数据。';
    const btwUserPrompt = `${contextSummary ? `【当前对话近期上下文】\n${contextSummary}\n\n` : ''}【顺便一问】${question}`;
    let liveTokenUsage: MiniTaskTokenUsage | undefined;

    if (
      provider &&
      (provider.apiKey || isLocalOrMockBaseUrl(provider.baseUrl)) &&
      !provider.baseUrl.startsWith('mock://')
    ) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14000);
      try {
        const isAnthropic =
          provider.presetId === 'anthropic' || /anthropic\.com|\/anthropic/i.test(provider.baseUrl);

        if (isAnthropic) {
          const resp = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/v1/messages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': provider.apiKey,
              'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
              model: actualModel,
              max_tokens: 512,
              system: btwSystemPrompt,
              messages: [{ role: 'user', content: btwUserPrompt }]
            }),
            signal: controller.signal
          });
          if (resp.ok) {
            const data = (await resp.json()) as {
              content?: Array<{ type?: string; text?: string }>;
              usage?: { input_tokens?: number; output_tokens?: number };
            };
            const out = (data.content || [])
              .filter((c) => c.type === 'text' && c.text)
              .map((c) => c.text)
              .join('\n')
              .trim();
            liveTokenUsage = resolveLiveModelTokenUsage(
              data.usage?.input_tokens,
              data.usage?.output_tokens,
              `${btwSystemPrompt}\n${btwUserPrompt}`,
              out,
              actualModel
            );
            if (out) {
              return {
                question,
                answer: out,
                usedModel: actualModel,
                durationMs: Date.now() - started,
                tokenUsage: liveTokenUsage
              };
            }
          }
        } else {
          const resp = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {})
            },
            body: JSON.stringify({
              model: actualModel,
              temperature: 0.3,
              max_tokens: 512,
              messages: [
                { role: 'system', content: btwSystemPrompt },
                { role: 'user', content: btwUserPrompt }
              ]
            }),
            signal: controller.signal
          });
          if (resp.ok) {
            const data = (await resp.json()) as {
              choices?: Array<{ message?: { content?: string } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            const out = (data.choices?.[0]?.message?.content || '').trim();
            liveTokenUsage = resolveLiveModelTokenUsage(
              data.usage?.prompt_tokens,
              data.usage?.completion_tokens,
              `${btwSystemPrompt}\n${btwUserPrompt}`,
              out,
              actualModel
            );
            if (out) {
              return {
                question,
                answer: out,
                usedModel: actualModel,
                durationMs: Date.now() - started,
                tokenUsage: liveTokenUsage
              };
            }
          }
        }
      } catch {
        // Fallback cleanly below
      } finally {
        clearTimeout(timer);
      }
    }

    // Crisp contextual local fallback (never pollutes history)
    const lastCtx = opts.contextMessages.slice(-1)[0];
    const ctxNote = lastCtx
      ? `（已结合当前对话最近一条由「${lastCtx.sender}」发送的上下文，本次提问不会写入主对话记录）`
      : '（本次顺便一问为独立临时卡片，不会写入主对话记录）';
    const answer = [
      `关于「**${question}**」的快捷说明：`,
      '',
      /学分|学时|换算/i.test(question)
        ? '- 高校常规换算口径为 **1 学分 ≈ 16～18 理论学时**（实验/实践环节通常为 24～32 学时或 1 周集中实践），具体以本校教务处现行修订办法为准。'
        : /比例|占比|评分|成绩/i.test(question)
          ? '- 建议在方案中明确过程性考核与期末考核的权重区间（常见 40% / 60% 或 50% / 50%），并列明每项评分细则以备审阅。'
          : `- 这是一条基于当前上下文的轻量旁白答复：如需把结论沉淀进主线或生成文件，直接在下方正常发送指令即可。`,
      '',
      ctxNote
    ].join('\n');

    return {
      question,
      answer,
      usedModel: `${actualModel} (local)`,
      durationMs: Math.max(1, Date.now() - started),
      tokenUsage: liveTokenUsage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    };
  }

  /**
   * v0.7.4: Real LLM-gated personal memory distiller.
   * Uses lightweight background model to judge whether a turn contains durable personal facts,
   * decisions, or preferences — returning `{ shouldSave: false }` for capability queries / generic Q&A,
   * and structured distilled facts (never raw prompt dumps) when worth remembering.
   */
  async extractMemoryInsight(
    user: UserDTO,
    opts: {
      userText: string;
      assistantReply: string;
      existingPages: Array<{ id: string; title: string; summary: string; preview: string }>;
    }
  ): Promise<{
    shouldSave: boolean;
    matchPageId?: string | null;
    title?: string;
    tags?: string[];
    facts?: string[];
    note?: string;
    conflict?: { fieldLabel: string; oldValue: string; suggestedValue: string } | null;
  } | null> {
    if (!checkTokenQuotaForUser(this.appDb, user).allowed) {
      return null;
    }
    const userSettings = getUserSettings(this.appDb, user.id);
    const preferredModel =
      userSettings.autoTitleModel && userSettings.autoTitleModel !== 'off'
        ? userSettings.autoTitleModel
        : '';

    const existingList =
      opts.existingPages.length > 0
        ? opts.existingPages
            .slice(0, 16)
            .map((p) => `- id=${p.id} | 标题=「${p.title}」 | 摘要=${p.summary.slice(0, 80)} | 已有要点=${p.preview.slice(0, 140)}`)
            .join('\n')
        : '（暂无已有记忆页）';

    const systemPrompt = [
      '你是个人私有记忆提炼器，只输出严格合法的 JSON（不要输出 Markdown 代码块或任何多余文字）。',
      '任务：判断下面这一轮对话是否包含「值得长期沉淀进用户个人记忆」的真实个人事实、明确偏好、岗位背景或已拍板的项目口径/硬指标。',
      '',
      '【必须返回 {"shouldSave": false} 的情况（严禁误记）】：',
      '1. 用户在问 AI 能做什么、支持事项、功能清单、产品怎么用、怎么绑定/配置；',
      '2. 通用知识科普、概念解释、泛化清单、或通篇标注【待补充】尚未落定事实的草稿；',
      '3. 纯粹的一次性写作/格式指令（如“按六类列出”“用中文清单呈现”“不要编造”）；',
      '4. 普通寒暄、感谢、泛泛追问，没有透露用户自身事实、偏好或已确定的项目决策；',
      '5. 一次性文档/PPT/Excel/网页生成任务（例如“帮我做个4页PPT”“整理这份会议纪要”）或带有「[测试]」「测试用」标记的演练请求，除非用户明确声明了自己的长期事实/偏好/已拍板规则。',
      '',
      '【应当返回 shouldSave: true 的情况】：',
      '1. 用户明确说出自己的学校类型、学院/部门、岗位、主讲课程、工作对象或长期格式/协作偏好；',
      '2. 用户拍板或告知了具体项目/课程/制度的确定指标、口径、时间节点或规则变更；',
      '3. 用户明确要求“记住 / 记一下 / 以后按这个标准来”。',
      '',
      '当 shouldSave 为 true 时，输出如下 JSON 结构：',
      '{"shouldSave":true,"matchPageId":null或已有页id,"title":"4到16字精准中文主题标题","tags":["标签1","标签2"],"facts":["提炼后的客观事实/偏好/决定（每条12-60字，绝不照抄用户提问或任务要求）"],"note":"一句话干净的纯文本摘要（不含#/*/---等Markdown符号）","conflict":null或{"fieldLabel":"冲突项","oldValue":"原记录旧值","suggestedValue":"本次新值"}}',
      '规则：若本次新事实与已有页某项明确数值/日期/规则相矛盾，必须填 conflict 而不是静默覆盖；标题和标签必须严格贴合真实内容，绝不强行归类到无关主题。'
    ].join('\n');

    const userPayload = [
      `【已有个人记忆页】\n${existingList}`,
      `【本轮用户输入】\n${opts.userText.slice(0, 900)}`,
      `【本轮助手回复摘要】\n${opts.assistantReply.slice(0, 900)}`
    ].join('\n\n');

    try {
      const live = await this.callMiniTaskModel(user, {
        preferredModel,
        systemPrompt,
        userContent: userPayload,
        temperature: 0.1,
        maxTokens: 450,
        timeoutMs: 7500
      });
      if (live?.tokenUsage && live.tokenUsage.promptTokens + live.tokenUsage.completionTokens > 0) {
        recordTokenUsageLedger(this.appDb, {
          tenantId: user.tenantId,
          userId: user.id,
          deptId: user.deptId ?? null,
          majorId: user.majorId ?? null,
          source: 'memory_extract',
          model: live.tokenUsage.model || live.usedModel,
          promptTokens: live.tokenUsage.promptTokens,
          completionTokens: live.tokenUsage.completionTokens
        });
      }
      const rawText = live?.text || '';

      if (!rawText) return null;
      const jsonMatch = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').match(/\{[\s\S]*\}/);
      if (!jsonMatch) return null;
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      if (parsed.shouldSave === false) {
        return { shouldSave: false };
      }
      if (parsed.shouldSave !== true) return null;
      const facts = Array.isArray(parsed.facts)
        ? parsed.facts.map((f) => String(f || '').trim()).filter((f) => f.length >= 4).slice(0, 4)
        : [];
      const title = String(parsed.title || '').trim().slice(0, 24);
      if (!title || facts.length === 0) return { shouldSave: false };
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags.map((t) => String(t || '').replace(/^#/, '').trim()).filter(Boolean).slice(0, 4)
        : [];
      const note = typeof parsed.note === 'string' ? parsed.note.trim().slice(0, 140) : '';
      const matchPageId = typeof parsed.matchPageId === 'string' && parsed.matchPageId.trim() ? parsed.matchPageId.trim() : null;
      let conflict: { fieldLabel: string; oldValue: string; suggestedValue: string } | null = null;
      if (parsed.conflict && typeof parsed.conflict === 'object') {
        const c = parsed.conflict as Record<string, unknown>;
        const oldValue = String(c.oldValue || '').trim();
        const suggestedValue = String(c.suggestedValue || '').trim();
        if (oldValue && suggestedValue && oldValue !== suggestedValue) {
          conflict = {
            fieldLabel: String(c.fieldLabel || '核心口径').trim().slice(0, 24),
            oldValue: oldValue.slice(0, 180),
            suggestedValue: suggestedValue.slice(0, 180)
          };
        }
      }
      return { shouldSave: true, matchPageId, title, tags, facts, note, conflict };
    } catch {
      return null;
    }
  }
}
