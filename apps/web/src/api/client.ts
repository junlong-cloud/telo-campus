import type {
  ActiveRunSummaryDTO,
  AdminAnalyticsResponse,
  AdminCreateUserRequest,
  AdminOverviewResponse,
  AdminSharedKbDTO,
  AdminUpdateUserRequest,
  AdminUsageRecordDTO,
  AdminUserDTO,
  AgentRunDTO,
  AiAuditLogDTO,
  ApiErrorResponse,
  AuthMeResponse,
  BotActivityResponse,
  BotAvatarConfig,
  BotDTO,
  BotNoteDTO,
  BotNoteKind,
  BotTeamDTO,
  BrowserActionRequest,
  BrowserReadPageResponse,
  BrowserStateDTO,
  BtwRequest,
  BtwResponse,
  CampusAdminOverviewResponse,
  CampusFeedbackDTO,
  CampusGovernanceSettingsDTO,
  CampusResourceGrantDTO,
  CampusResourceType,
  CampusReviewItemDTO,
  CampusTaskDTO,
  ChannelMessageDTO,
  ChatAttachmentDTO,
  ChatAttachmentPreviewResponse,
  ChatChannelDTO,
  ClarityRequestDTO,
  ClearCacheResponse,
  CompactSessionResponse,
  CreateBotRequest,
  CreateChannelRequest,
  CreateFileAnnotationRequest,
  CreateImBotRequest,
  CreateKbRequest,
  CreateMcpConnectorRequest,
  CreateProviderRequest,
  CreateScheduledTaskRequest,
  CreateSessionRequest,
  CreateWikiPageRequest,
  DelegateTraceItemDTO,
  DelegationStepDTO,
  EnhancePromptRequest,
  EnhancePromptResponse,
  ExpertDetailResponse,
  ExpertDTO,
  FileAnnotationDTO,
  FileSnapshotDTO,
  HarnessObservabilityResponse,
  HarnessPolicyDTO,
  HealthResponse,
  ImBotDTO,
  ImMessageLogDTO,
  ImPlatform,
  ImPlatformBindRowDTO,
  ImQrSessionDTO,
  ImQuickQrStartResponse,
  ImQuickQrStatusResponse,
  ImTestPushResponse,
  ImportMcpJsonRequest,
  ImportMcpJsonResponse,
  InstallPluginRequest,
  KbCitationResolveResponse,
  KbEngineStatusDTO,
  KbFileContentResponse,
  KbFileDTO,
  KbFolderDTO,
  KbModelsConfigResponse,
  KbModelSlot,
  KbRebuildVectorsResponse,
  KbSearchHitDTO,
  KbSemanticGraphResponse,
  KbToolCitationDTO,
  KbWikiPageDTO,
  KbWikiPageType,
  KnowledgeBaseDTO,
  LibraryArtifactDTO,
  LoginRequest,
  McpConnectorDTO,
  McpConnectorPresetDTO,
  MemoriesResponse,
  OntologyGraphResponse,
  OntologyProposalDTO,
  MemoryItemDTO,
  MessageDTO,
  ModelProviderDTO,
  OrgDepartmentDTO,
  OrgMajorDTO,
  OrgMemberDTO,
  MicrocourseThreeLibrarySummaryDTO,
  ProjectMediaMetaResponse,
  VideoReviewFeedbackRequest,
  VideoReviewFeedbackResponse,
  PptxDeckPreviewResponse,
  PptxDirectEditRequest,
  PptxDirectEditResponse,
  PredictNextInputRequest,
  PredictNextInputResponse,
  PreferenceSuggestionDTO,
  ProjectDTO,
  ProjectFileContentResponse,
  ProjectFileDTO,
  ProjectFileLocalPathResponse,
  ProjectFilePreviewResponse,
  ProjectGroupDTO,
  ProjectHandoffDTO,
  ProjectLocalPathResponse,
  RegisterRequest,
  ResolveClarityRequest,
  ResolveWikiConflictRequest,
  ResourceVisibility,
  RetryDelegationStepResponse,
  ScanProviderModelsRequest,
  ScanProviderModelsResponse,
  ScheduledTaskDTO,
  ScheduledTaskRunDTO,
  SessionDetailResponse,
  SessionDTO,
  LocalSkillImportResponse,
  LocalSkillsScanResponse,
  SkillDetailResponse,
  SkillDTO,
  SkillListResponse,
  SkillUploadResponse,
  SteerSessionResponse,
  StorageInfoDTO,
  TenantGovernanceDTO,
  TestMcpConnectorResponse,
  TokenQuotaPolicyDTO,
  TokenUsageLedgerItemDTO,
  ToolApprovalDTO,
  ToolCatalogItemDTO,
  UpdateBotNoteRequest,
  UpdateBotRequest,
  UpdateChannelRequest,
  UpdateKbEngineRequest,
  UpdateKbModelSlotRequest,
  UpdateKbRequest,
  UpdateMcpConnectorRequest,
  UpdateImBotRequest,
  UpdatePluginRequest,
  UpdateProviderRequest,
  UpdateScheduledTaskRequest,
  UpsertCampusResourceGrantRequest,
  UpsertTokenQuotaPolicyRequest,
  UpdateSessionRequest,
  UpdateStoragePathRequest,
  UpdateWikiPageRequest,
  UserDTO,
  UserSettingsDTO,
  XlsxPatchRequest,
  XlsxPatchResponse,
  WebPluginDTO,
  WikiConflictDTO,
  WikiGraphDTO,
  WikiNoticeDTO,
  WikiPageDetailResponse,
  WikiPageDTO,
  WorkspaceUpdatedEventDTO
} from '@teachcub/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  const fallback = `请求失败（HTTP ${res.status}）`;
  try {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = (await res.json()) as Partial<ApiErrorResponse> &
        Record<string, unknown> & { message?: string };
      const msg = data.error || data.message || fallback;
      return new ApiError(msg, res.status, data.code, data);
    }
    const text = (await res.text()).trim();
    return new ApiError(text || fallback, res.status);
  } catch {
    return new ApiError(fallback, res.status);
  }
}

type UnauthorizedListener = (info: { url: string; status: number }) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

export function onUnauthorizedApiResponse(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function notifyUnauthorizedIfSessionEndpoint(url: string, status: number): void {
  if (status !== 401) return;
  if (
    url.includes('/api/auth/login') ||
    url.includes('/api/auth/register') ||
    url.includes('/api/auth/campus-sso/exchange')
  ) {
    return;
  }
  for (const listener of unauthorizedListeners) {
    try {
      listener({ url, status });
    } catch {
      // ignore listener error
    }
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, {
    ...init,
    headers,
    credentials: 'include'
  });
  if (!res.ok) {
    notifyUnauthorizedIfSessionEndpoint(url, res.status);
    throw await parseErrorResponse(res);
  }
  return (await res.json()) as T;
}

export interface StreamEventHandlers {
  onUserMessage?: (msg: MessageDTO) => void;
  onMessagesReplaced?: (payload: { removedIds: string[] }) => void;
  onDelta?: (payload: { text: string }) => void;
  onThinkingDelta?: (payload: { text: string }) => void;
  onToolStart?: (payload: { toolCallId: string; toolName: string; summary: string }) => void;
  onApprovalRequired?: (approval: ToolApprovalDTO) => void;
  onApprovalResolved?: (payload: { approvalId: string; decision: 'approved' | 'rejected' }) => void;
  onClarityRequired?: (clarity: ClarityRequestDTO) => void;
  onClarityResolved?: (payload: { clarityId: string; status: 'submitted' | 'skipped'; answers?: Record<string, string[]>; customNotes?: Record<string, string> }) => void;
  onWikiNotice?: (payload: { notices: WikiNoticeDTO[] }) => void;
  onToolEnd?: (payload: {
    toolCallId: string;
    toolName: string;
    status: 'done' | 'rejected' | 'error';
    resultPreview: string;
    citations?: KbToolCitationDTO[];
  }) => void;
  onDelegateStart?: (payload: {
    stepId?: string;
    botId: string;
    targetBot?: string;
    botName: string;
    avatarStyle: string;
    task: string;
    taskTitle?: string;
    channelId?: string;
    channelName?: string;
  }) => void;
  onDelegateProgress?: (payload: {
    botId?: string;
    botName?: string;
    channelId?: string;
    step: string;
  }) => void;
  onDelegateEnd?: (payload: DelegateTraceItemDTO) => void;
  onProjectFilesChanged?: (payload: { projectId: string }) => void;
  onBrowserUpdated?: (state: BrowserStateDTO) => void;
  onMemorySaved?: (payload: { memory: MemoryItemDTO }) => void;
  onWorkspaceUpdated?: (payload: WorkspaceUpdatedEventDTO) => void;
  onSessionUpdated?: (payload: { session: SessionDTO }) => void;
  onDone?: (payload: { message: MessageDTO; session: SessionDTO }) => void;
  onRunQueued?: (payload: { runId: string; queuePosition: number; maxConcurrent: number; message: string }) => void;
  onRunStarted?: (payload: { runId: string }) => void;
  onStreamIdle?: () => void;
  onError?: (payload: { message: string }) => void;
}

function dispatchSseBlock(block: string, handlers: StreamEventHandlers): void {
  const lines = block.split(/\r?\n/);
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const rawLine of lines) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colonIdx = rawLine.indexOf(':');
    const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      eventName = value.trim() || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return;
  const rawData = dataLines.join('\n');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    if (eventName === 'error') {
      handlers.onError?.({ message: rawData || '流式输出异常' });
    }
    return;
  }

  switch (eventName) {
    case 'user_message':
      handlers.onUserMessage?.(parsed as MessageDTO);
      break;
    case 'messages_replaced':
      handlers.onMessagesReplaced?.(parsed as { removedIds: string[] });
      break;
    case 'delta':
      handlers.onDelta?.(parsed as { text: string });
      break;
    case 'thinking_delta':
      handlers.onThinkingDelta?.(parsed as { text: string });
      break;
    case 'tool_start':
      handlers.onToolStart?.(parsed as { toolCallId: string; toolName: string; summary: string });
      break;
    case 'approval_required':
      handlers.onApprovalRequired?.(parsed as ToolApprovalDTO);
      break;
    case 'approval_resolved':
      handlers.onApprovalResolved?.(parsed as { approvalId: string; decision: 'approved' | 'rejected' });
      break;
    case 'clarity_required':
      handlers.onClarityRequired?.(parsed as ClarityRequestDTO);
      break;
    case 'clarity_resolved':
      handlers.onClarityResolved?.(
        parsed as { clarityId: string; status: 'submitted' | 'skipped'; answers?: Record<string, string[]>; customNotes?: Record<string, string> }
      );
      break;
    case 'wiki_notice':
      handlers.onWikiNotice?.(parsed as { notices: WikiNoticeDTO[] });
      break;
    case 'tool_end':
      handlers.onToolEnd?.(
        parsed as {
          toolCallId: string;
          toolName: string;
          status: 'done' | 'rejected' | 'error';
          resultPreview: string;
          citations?: KbToolCitationDTO[];
        }
      );
      break;
    case 'delegate_start':
      handlers.onDelegateStart?.(
        parsed as {
          stepId?: string;
          botId: string;
          targetBot?: string;
          botName: string;
          avatarStyle: string;
          task: string;
          taskTitle?: string;
          channelId?: string;
          channelName?: string;
        }
      );
      break;
    case 'delegate_progress':
      handlers.onDelegateProgress?.(
        parsed as {
          botId?: string;
          botName?: string;
          channelId?: string;
          step: string;
        }
      );
      break;
    case 'delegate_end':
      handlers.onDelegateEnd?.(parsed as DelegateTraceItemDTO);
      break;
    case 'project_files_changed':
      handlers.onProjectFilesChanged?.(parsed as { projectId: string });
      break;
    case 'browser_updated':
      handlers.onBrowserUpdated?.(parsed as BrowserStateDTO);
      break;
    case 'memory_saved':
      handlers.onMemorySaved?.(parsed as { memory: MemoryItemDTO });
      break;
    case 'workspace_updated':
      handlers.onWorkspaceUpdated?.(parsed as WorkspaceUpdatedEventDTO);
      break;
    case 'session_updated':
      handlers.onSessionUpdated?.(parsed as { session: SessionDTO });
      break;
    case 'done':
      handlers.onDone?.(parsed as { message: MessageDTO; session: SessionDTO });
      break;
    case 'run_queued':
      handlers.onRunQueued?.(
        parsed as { runId: string; queuePosition: number; maxConcurrent: number; message: string }
      );
      break;
    case 'run_started':
      handlers.onRunStarted?.(parsed as { runId: string });
      break;
    case 'stream_idle':
      handlers.onStreamIdle?.();
      break;
    case 'error':
      handlers.onError?.(parsed as { message: string });
      break;
    default:
      break;
  }
}

export const api = {
  health: () => requestJson<HealthResponse>('/api/health'),

  // Auth
  authMe: () => requestJson<AuthMeResponse & { frameAncestors?: string[] }>('/api/auth/me'),
  desktopLocalLogin: () =>
    requestJson<{ user: UserDTO; autoLoggedIn?: boolean }>('/api/auth/desktop-local-login', {
      method: 'POST'
    }),
  authRegister: (body: RegisterRequest) =>
    requestJson<{ user: UserDTO }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  authLogin: (body: LoginRequest) =>
    requestJson<{ user: UserDTO }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  authLogout: () =>
    requestJson<{ ok: true }>('/api/auth/logout', {
      method: 'POST'
    }),

  // Settings & Providers
  getSettings: () => requestJson<{ settings: UserSettingsDTO }>('/api/settings'),
  updateSettings: (body: Partial<UserSettingsDTO>) =>
    requestJson<{ settings: UserSettingsDTO }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  resetGlobalInstructions: () =>
    requestJson<{ settings: UserSettingsDTO }>('/api/settings/reset-instructions', {
      method: 'POST'
    }),
  listProviders: () => requestJson<{ providers: ModelProviderDTO[] }>('/api/providers'),
  scanProviderModels: (payload: ScanProviderModelsRequest) =>
    requestJson<ScanProviderModelsResponse>('/api/providers/scan', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  createProvider: (body: CreateProviderRequest) =>
    requestJson<{ provider: ModelProviderDTO }>('/api/providers', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  updateProvider: (id: string, body: UpdateProviderRequest) =>
    requestJson<{ provider: ModelProviderDTO }>(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  deleteProvider: (id: string) =>
    requestJson<{ ok: true }>(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  testProvider: (id: string) =>
    requestJson<{ ok: boolean; latencyMs: number; message: string }>(
      `/api/providers/${encodeURIComponent(id)}/test`,
      { method: 'POST' }
    ),

  // Projects, Groups & Files
  listProjects: () =>
    requestJson<{ groups: ProjectGroupDTO[]; projects: ProjectDTO[] }>('/api/projects'),
  createProjectGroup: (name: string) =>
    requestJson<{ group: ProjectGroupDTO }>('/api/project-groups', {
      method: 'POST',
      body: JSON.stringify({ name })
    }),
  updateProjectGroup: (id: string, body: { name?: string; collapsed?: boolean }) =>
    requestJson<{ group: ProjectGroupDTO }>(`/api/project-groups/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  deleteProjectGroup: (id: string) =>
    requestJson<{ ok: true }>(`/api/project-groups/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  createProject: (body: {
    name: string;
    groupId?: string | null;
    description?: string;
    localPath?: string | null;
    visibility?: ResourceVisibility;
  }) =>
    requestJson<{ project: ProjectDTO }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  updateProject: (
    id: string,
    body: {
      name?: string;
      groupId?: string | null;
      description?: string;
      localPath?: string | null;
      pinned?: boolean;
      visibility?: ResourceVisibility;
    }
  ) =>
    requestJson<{ project: ProjectDTO }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  getProjectLocalPath: (projectId: string) =>
    requestJson<ProjectLocalPathResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/local-path`
    ),
  deleteProject: (id: string) =>
    requestJson<{ ok: true }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  getProjectFileLocalPath: (projectId: string, fileId: string) =>
    requestJson<ProjectFileLocalPathResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/local-path`
    ),
  listProjectFiles: (projectId: string) =>
    requestJson<{ files: ProjectFileDTO[] }>(`/api/projects/${encodeURIComponent(projectId)}/files`),
  createProjectFile: (projectId: string, body: { name: string; content: string }) =>
    requestJson<{ file: ProjectFileDTO }>(`/api/projects/${encodeURIComponent(projectId)}/files`, {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  uploadProjectFile: (projectId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return requestJson<{ file: ProjectFileDTO }>(
      `/api/projects/${encodeURIComponent(projectId)}/files`,
      {
        method: 'POST',
        body: form
      }
    );
  },
  getProjectFileContent: (projectId: string, fileId: string) =>
    requestJson<ProjectFileContentResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/content`
    ),
  getProjectFileDownloadUrl: (projectId: string, fileId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download`,
  deleteProjectFile: (projectId: string, fileId: string) =>
    requestJson<{ ok: true }>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE' }
    ),

  // Sessions & Streaming
  listSessions: () => requestJson<{ sessions: SessionDTO[] }>('/api/sessions'),
  createSession: (body: CreateSessionRequest = {}) =>
    requestJson<{ session: SessionDTO }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  getSession: (id: string) =>
    requestJson<SessionDetailResponse>(`/api/sessions/${encodeURIComponent(id)}`),
  updateSession: (id: string, body: UpdateSessionRequest) =>
    requestJson<{ session: SessionDTO }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  deleteSession: (id: string) =>
    requestJson<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  abortSession: (id: string) =>
    requestJson<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/abort`, {
      method: 'POST'
    }),
  listSessionSteps: (id: string) =>
    requestJson<{ steps: DelegationStepDTO[] }>(`/api/sessions/${encodeURIComponent(id)}/steps`),
  retrySessionStep: (id: string, stepId: string, extraHint?: string) =>
    requestJson<RetryDelegationStepResponse>(`/api/sessions/${encodeURIComponent(id)}/retry-step`, {
      method: 'POST',
      body: JSON.stringify({ stepId, ...(extraHint ? { extraHint } : {}) })
    }),
  resolveApproval: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    rememberForSession = false
  ) =>
    requestJson<{ approval: ToolApprovalDTO }>(
      `/api/approvals/${encodeURIComponent(approvalId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, rememberForSession })
      }
    ),
  listActiveSessionRuns: () =>
    requestJson<{ runs: ActiveRunSummaryDTO[] }>('/api/sessions/active-runs'),
  enhancePrompt: (body: EnhancePromptRequest) =>
    requestJson<EnhancePromptResponse>('/api/prompt/enhance', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  predictNextInput: (body: PredictNextInputRequest) =>
    requestJson<PredictNextInputResponse>('/api/prompt/predict-next', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  askBtw: (body: BtwRequest) =>
    requestJson<BtwResponse>('/api/btw', {
      method: 'POST',
      body: JSON.stringify(body)
    }),

  // v0.2.0: Experts & Skills
  listExperts: () => requestJson<{ experts: ExpertDTO[] }>('/api/experts'),
  getExpert: (id: string) =>
    requestJson<ExpertDetailResponse>(`/api/experts/${encodeURIComponent(id)}`),
  listSkills: () => requestJson<SkillListResponse>('/api/skills'),
  getSkill: (id: string) =>
    requestJson<SkillDetailResponse>(`/api/skills/${encodeURIComponent(id)}`),
  toggleSkill: (id: string, enabled: boolean) =>
    requestJson<{ skill: SkillDTO }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled })
    }),
  uploadSkill: (
    file: File,
    opts?: { slug?: string; label?: string; overwrite?: boolean }
  ) => {
    const fd = new FormData();
    fd.append('file', file);
    if (opts?.slug?.trim()) fd.append('slug', opts.slug.trim());
    if (opts?.label?.trim()) fd.append('label', opts.label.trim());
    if (opts?.overwrite) fd.append('overwrite', 'true');
    return requestJson<SkillUploadResponse>('/api/skills/upload', {
      method: 'POST',
      body: fd
    });
  },
  deleteSkill: (id: string) =>
    requestJson<{ ok: true; restoredBuiltin?: boolean }>(
      `/api/skills/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  scanLocalSkills: () => requestJson<LocalSkillsScanResponse>('/api/skills/local/scan'),
  upsertLocalSkillDirectory: (body: { dirPath: string; label?: string; liveLink?: boolean }) =>
    requestJson<LocalSkillsScanResponse>('/api/skills/local/directories', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  removeLocalSkillDirectory: (dirPath: string) =>
    requestJson<LocalSkillsScanResponse>(
      `/api/skills/local/directories?dirPath=${encodeURIComponent(dirPath)}`,
      { method: 'DELETE' }
    ),
  importLocalSkills: (body: {
    folderPath?: string;
    overwrite?: boolean;
    items?: Array<{ skillPath: string; slug?: string; overwrite?: boolean; sourceDirLabel?: string }>;
  }) =>
    requestJson<LocalSkillImportResponse>('/api/skills/local/import', {
      method: 'POST',
      body: JSON.stringify(body)
    }),

  // v0.2.0: Knowledge Bases & Document Retrieval Engine
  listKnowledgeBases: () =>
    requestJson<{ knowledgeBases: KnowledgeBaseDTO[]; engine: KbEngineStatusDTO }>(
      '/api/knowledge-bases'
    ),
  createKnowledgeBase: (body: CreateKbRequest) =>
    requestJson<{ knowledgeBase: KnowledgeBaseDTO }>('/api/knowledge-bases', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  updateKnowledgeBase: (id: string, body: UpdateKbRequest) =>
    requestJson<{ knowledgeBase: KnowledgeBaseDTO }>(
      `/api/knowledge-bases/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body)
      }
    ),
  deleteKnowledgeBase: (id: string) =>
    requestJson<{ ok: true }>(`/api/knowledge-bases/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  listKbFiles: (kbId: string) =>
    requestJson<{ knowledgeBase: KnowledgeBaseDTO; files: KbFileDTO[] }>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/files`
    ),
  getKbFileContent: (kbId: string, fileId: string) =>
    requestJson<KbFileContentResponse>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/files/${encodeURIComponent(fileId)}/content`
    ),
  updateKbFileContent: (kbId: string, fileId: string, content: string) =>
    requestJson<KbFileContentResponse>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/files/${encodeURIComponent(fileId)}/content`,
      {
        method: 'PUT',
        body: JSON.stringify({ content })
      }
    ),
  uploadKbFile: (kbId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return requestJson<{ file: KbFileDTO }>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/files`,
      {
        method: 'POST',
        body: form
      }
    );
  },
  createKbTextFile: (kbId: string, body: { name: string; content: string }) =>
    requestJson<{ file: KbFileDTO }>(`/api/knowledge-bases/${encodeURIComponent(kbId)}/files`, {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  depositProjectFileToKb: (
    kbId: string,
    body: {
      projectId: string;
      fileId: string;
      versionTag?: string;
      dataCutoffDate?: string;
      stageLabel?: string;
    }
  ) =>
    requestJson<{ file: KbFileDTO }>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/deposit-project-file`,
      {
        method: 'POST',
        body: JSON.stringify(body)
      }
    ),
  deleteKbFile: (kbId: string, fileId: string) =>
    requestJson<{ ok: true }>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE' }
    ),
  rebuildKbVectors: (kbId: string, body?: { force?: boolean }) =>
    requestJson<KbRebuildVectorsResponse>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/rebuild-vectors`,
      {
        method: 'POST',
        body: JSON.stringify(body || {})
      }
    ),
  searchKnowledgeBases: (body: { kbIds: string[]; query: string; topK?: number }) =>
    requestJson<{ hits: KbSearchHitDTO[] }>('/api/knowledge-bases/search', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  resolveKbCitation: (params: {
    citation?: string;
    quote?: string;
    kbId?: string;
    fileId?: string;
    chunkIndex?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.citation) qs.set('citation', params.citation);
    if (params.quote) qs.set('quote', params.quote);
    if (params.kbId) qs.set('kbId', params.kbId);
    if (params.fileId) qs.set('fileId', params.fileId);
    if (params.chunkIndex !== undefined && params.chunkIndex > 0) {
      qs.set('chunkIndex', String(params.chunkIndex));
    }
    return requestJson<KbCitationResolveResponse>(`/api/knowledge-bases/resolve-citation?${qs.toString()}`);
  },
  getKbEngine: () => requestJson<{ engine: KbEngineStatusDTO }>('/api/knowledge-bases/engine'),
  updateKbEngine: (body: UpdateKbEngineRequest) =>
    requestJson<{ engine: KbEngineStatusDTO }>('/api/knowledge-bases/engine', {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  testKbEngine: () =>
    requestJson<{ ok: boolean; latencyMs: number; message: string; engine: KbEngineStatusDTO }>(
      '/api/knowledge-bases/engine/test',
      { method: 'POST' }
    ),

  // v0.2.0: Personal Memories & v0.19 Preference Learning
  listMemories: () => requestJson<MemoriesResponse>('/api/memories'),
  createMemory: (content: string, opts?: { botId?: string | null; sourceSessionId?: string | null }) =>
    requestJson<{ memory: MemoryItemDTO; botNoteId?: string }>('/api/memories', {
      method: 'POST',
      body: JSON.stringify({
        content,
        ...(opts?.botId ? { botId: opts.botId } : {}),
        ...(opts?.sourceSessionId ? { sourceSessionId: opts.sourceSessionId } : {})
      })
    }),
  suggestMemoryPreference: (payload: {
    userText: string;
    assistantText: string;
    attachmentNames?: string[];
    botId?: string | null;
    botName?: string | null;
  }) =>
    requestJson<{ suggestion: PreferenceSuggestionDTO | null; memoryEnabled: boolean }>(
      '/api/memories/suggest-preference',
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    ),
  deleteMemory: (id: string) =>
    requestJson<{ ok: true }>(`/api/memories/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  clearAllMemories: () =>
    requestJson<{ ok: true; clearedCount: number }>('/api/memories', {
      method: 'DELETE'
    }),

  // v0.3.0: Multimodal Preview, Annotations & Snapshots
  getProjectFilePreview: (
    projectId: string,
    fileId: string,
    opts?: { sheet?: string | number; offset?: number; limit?: number }
  ) => {
    const qs = new URLSearchParams();
    if (opts?.sheet !== undefined && String(opts.sheet).trim() !== '') qs.set('sheet', String(opts.sheet));
    if (opts?.offset !== undefined && opts.offset > 0) qs.set('offset', String(opts.offset));
    if (opts?.limit !== undefined && opts.limit > 0) qs.set('limit', String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<ProjectFilePreviewResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/preview${suffix}`
    );
  },
  patchProjectXlsx: (projectId: string, fileId: string, body: XlsxPatchRequest) =>
    requestJson<XlsxPatchResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/xlsx-patch`,
      {
        method: 'POST',
        body: JSON.stringify(body)
      }
    ),
  editProjectPptx: (projectId: string, fileId: string, body: PptxDirectEditRequest) =>
    requestJson<PptxDirectEditResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/pptx-edit`,
      {
        method: 'POST',
        body: JSON.stringify(body)
      }
    ),
  getPptxSlides: (projectId: string, fileId: string) =>
    requestJson<PptxDeckPreviewResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/pptx-slides`
    ),
  getProjectFileRawUrl: (projectId: string, fileId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/raw`,
  getProjectMediaMeta: (projectId: string, fileId: string) =>
    requestJson<ProjectMediaMetaResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/media-meta`
    ),
  submitVideoReviewFeedback: (projectId: string, fileId: string, body: VideoReviewFeedbackRequest) =>
    requestJson<VideoReviewFeedbackResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/video-feedback`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  getMicrocourseThreeLibraries: (majorName?: string) =>
    requestJson<MicrocourseThreeLibrarySummaryDTO>(
      `/api/microcourse/three-libraries${majorName ? `?majorName=${encodeURIComponent(majorName)}` : ''}`
    ),
  listProjectAnnotations: (projectId: string) =>
    requestJson<{ annotations: FileAnnotationDTO[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/annotations`
    ),
  createFileAnnotation: (projectId: string, fileId: string, body: CreateFileAnnotationRequest) =>
    requestJson<{ annotation: FileAnnotationDTO }>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/annotations`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  updateFileAnnotation: (
    projectId: string,
    annotationId: string,
    body: { status?: 'open' | 'resolved'; comment?: string }
  ) =>
    requestJson<{ annotation: FileAnnotationDTO }>(
      `/api/projects/${encodeURIComponent(projectId)}/annotations/${encodeURIComponent(annotationId)}`,
      { method: 'PATCH', body: JSON.stringify(body) }
    ),
  deleteFileAnnotation: (projectId: string, annotationId: string) =>
    requestJson<{ ok: true }>(
      `/api/projects/${encodeURIComponent(projectId)}/annotations/${encodeURIComponent(annotationId)}`,
      { method: 'DELETE' }
    ),
  listProjectSnapshots: (projectId: string) =>
    requestJson<{ snapshots: FileSnapshotDTO[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/snapshots`
    ),
  rollbackProjectSnapshot: (projectId: string, snapshotId: string) =>
    requestJson<{ file: ProjectFileDTO; snapshot: FileSnapshotDTO }>(
      `/api/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapshotId)}/rollback`,
      { method: 'POST' }
    ),

  // v0.3.0: Independent Admin Governance
  getAdminOverview: () => requestJson<AdminOverviewResponse>('/api/admin/overview'),
  adminCreateUser: (body: AdminCreateUserRequest) =>
    requestJson<{ user: AdminUserDTO }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  adminUpdateUser: (id: string, body: AdminUpdateUserRequest) =>
    requestJson<{ user: AdminUserDTO }>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  adminDeleteUser: (id: string) =>
    requestJson<{ ok: true }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adminUpdateGovernance: (
    body: Partial<TenantGovernanceDTO> & { ssoClientSecret?: string }
  ) =>
    requestJson<{ governance: TenantGovernanceDTO }>('/api/admin/governance', {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  adminUpdateSharedKbAccess: (
    kbId: string,
    body: { accessMode: 'all' | 'restricted'; allowedUserIds: string[] }
  ) =>
    requestJson<{ sharedKb: AdminSharedKbDTO }>(
      `/api/admin/shared-kbs/${encodeURIComponent(kbId)}/access`,
      { method: 'PATCH', body: JSON.stringify(body) }
    ),

  // v0.3.0: Scheduled Tasks
  listScheduledTasks: () => requestJson<{ tasks: ScheduledTaskDTO[] }>('/api/scheduled-tasks'),
  createScheduledTask: (body: CreateScheduledTaskRequest) =>
    requestJson<{ task: ScheduledTaskDTO }>('/api/scheduled-tasks', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  updateScheduledTask: (id: string, body: UpdateScheduledTaskRequest) =>
    requestJson<{ task: ScheduledTaskDTO }>(`/api/scheduled-tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  deleteScheduledTask: (id: string) =>
    requestJson<{ ok: true }>(`/api/scheduled-tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  runScheduledTaskNow: (id: string) =>
    requestJson<{ run: ScheduledTaskRunDTO; task: ScheduledTaskDTO }>(
      `/api/scheduled-tasks/${encodeURIComponent(id)}/run`,
      { method: 'POST' }
    ),
  listScheduledTaskRuns: (id: string) =>
    requestJson<{ runs: ScheduledTaskRunDTO[] }>(
      `/api/scheduled-tasks/${encodeURIComponent(id)}/runs`
    ),

  // System storage
  getStorageInfo: () => requestJson<{ storage: StorageInfoDTO }>('/api/system/storage'),
  updateStoragePath: (payload: UpdateStoragePathRequest) =>
    requestJson<{ storage: StorageInfoDTO }>('/api/system/storage/path', {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  clearStorageCache: () =>
    requestJson<ClearCacheResponse>('/api/system/storage/clear-cache', {
      method: 'POST'
    }),

  // v0.4.0 Multi-Platform IM
  listImBots: () => requestJson<{ bots: ImBotDTO[] }>('/api/im/bots'),
  createImBot: (payload: CreateImBotRequest) =>
    requestJson<{ bot: ImBotDTO }>('/api/im/bots', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  updateImBot: (id: string, payload: UpdateImBotRequest) =>
    requestJson<{ bot: ImBotDTO }>(`/api/im/bots/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  deleteImBot: (id: string) =>
    requestJson<{ ok: true }>(`/api/im/bots/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  startImQr: (id: string) =>
    requestJson<{ qr: ImQrSessionDTO }>(`/api/im/bots/${encodeURIComponent(id)}/qr-start`, {
      method: 'POST'
    }),
  confirmImQr: (id: string) =>
    requestJson<{ bot: ImBotDTO }>(`/api/im/bots/${encodeURIComponent(id)}/qr-confirm`, {
      method: 'POST'
    }),
  testImBotPush: (id: string, prompt?: string) =>
    requestJson<ImTestPushResponse>(`/api/im/bots/${encodeURIComponent(id)}/test-push`, {
      method: 'POST',
      body: JSON.stringify(prompt ? { prompt } : {})
    }),
  listImBotLogs: (id: string) =>
    requestJson<{ logs: ImMessageLogDTO[] }>(`/api/im/bots/${encodeURIComponent(id)}/logs`),

  // v0.4.0 Pi Web Plugin Marketplace
  listPluginMarket: () => requestJson<{ plugins: WebPluginDTO[] }>('/api/plugins/market'),
  installPlugin: (id: string, payload?: InstallPluginRequest) =>
    requestJson<{ plugin: WebPluginDTO }>(`/api/plugins/${encodeURIComponent(id)}/install`, {
      method: 'POST',
      body: JSON.stringify(payload || {})
    }),
  updatePlugin: (id: string, payload: UpdatePluginRequest) =>
    requestJson<{ plugin: WebPluginDTO }>(`/api/plugins/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  uninstallPlugin: (id: string) =>
    requestJson<{ ok: true }>(`/api/plugins/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  testPlugin: (id: string) =>
    requestJson<{ ok: boolean; message: string }>(`/api/plugins/${encodeURIComponent(id)}/test`, {
      method: 'POST'
    }),

  // v0.4.0 Session Compact & Export + v0.5.0 Steer
  compactSession: (id: string) =>
    requestJson<CompactSessionResponse>(`/api/sessions/${encodeURIComponent(id)}/compact`, {
      method: 'POST'
    }),
  steerSession: (id: string, content: string) =>
    requestJson<SteerSessionResponse>(`/api/sessions/${encodeURIComponent(id)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ content })
    }),
  getSessionExportUrl: (id: string) => `/api/sessions/${encodeURIComponent(id)}/export`,

  // v0.5.0 Telo Bots, Teams & Live Runs
  listBots: () =>
    requestJson<{
      bots: BotDTO[];
      installedBots: BotDTO[];
      teams: BotTeamDTO[];
      toolCatalog: ToolCatalogItemDTO[];
      runs: AgentRunDTO[];
    }>('/api/bots'),
  listBotRuns: () => requestJson<{ runs: AgentRunDTO[] }>('/api/bots/runs'),
  listSpaceMembers: () =>
    requestJson<{
      members: Array<{ id: string; username: string; displayName: string; role: string; isSelf: boolean }>;
    }>('/api/bots/space-members'),
  createBot: (payload: CreateBotRequest) =>
    requestJson<{ bot: BotDTO }>('/api/bots', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  quickCreateBot: (prompt: string, avatarConfig?: BotAvatarConfig) =>
    requestJson<{ bot: BotDTO; draftSource?: 'model' | 'rule' }>('/api/bots/quick-create', {
      method: 'POST',
      body: JSON.stringify(avatarConfig ? { prompt, avatarConfig } : { prompt })
    }),
  updateBot: (id: string, payload: UpdateBotRequest) =>
    requestJson<{ bot: BotDTO }>(`/api/bots/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  resetBotDefaults: (id: string) =>
    requestJson<{ bot: BotDTO }>(`/api/bots/${encodeURIComponent(id)}/reset`, {
      method: 'POST'
    }),
  deleteBot: (id: string) =>
    requestJson<{ ok: true }>(`/api/bots/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  ensureBotWorkspace: (id: string) =>
    requestJson<{ workspace: { projectId: string; projectName: string; created: boolean } }>(
      `/api/bots/${encodeURIComponent(id)}/workspace`,
      { method: 'POST' }
    ),
  listBotNotes: (id: string) =>
    requestJson<{ notes: BotNoteDTO[] }>(`/api/bots/${encodeURIComponent(id)}/notes`),
  saveBotNote: (id: string, payload: { kind: BotNoteKind; content: string; sourceQuote?: string }) =>
    requestJson<{ note: BotNoteDTO; created: boolean }>(`/api/bots/${encodeURIComponent(id)}/notes`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  updateBotNote: (id: string, noteId: string, payload: UpdateBotNoteRequest) =>
    requestJson<{ note: BotNoteDTO }>(`/api/bots/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  deleteBotNote: (id: string, noteId: string) =>
    requestJson<{ ok: boolean }>(`/api/bots/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE'
    }),
  getBotActivity: (id: string) =>
    requestJson<BotActivityResponse>(`/api/bots/${encodeURIComponent(id)}/activity`),
  hideBotActivityItem: (id: string, runId: string) =>
    requestJson<{ ok: boolean }>(`/api/bots/${encodeURIComponent(id)}/activity/${encodeURIComponent(runId)}`, {
      method: 'DELETE'
    }),
  installBotTeam: (slug: string) =>
    requestJson<{ team: BotTeamDTO; installedNow: BotDTO[]; reused: BotDTO[] }>(
      `/api/bots/teams/${encodeURIComponent(slug)}/install`,
      { method: 'POST' }
    ),

  // v0.5.0 Messages Channels, Group Chats & Threads
  listChannels: () => requestJson<{ channels: ChatChannelDTO[] }>('/api/channels'),
  openBotDm: (botId: string) =>
    requestJson<{ channel: ChatChannelDTO }>(`/api/channels/dm/${encodeURIComponent(botId)}`, {
      method: 'POST'
    }),
  createChannel: (payload: CreateChannelRequest) =>
    requestJson<{ channel: ChatChannelDTO }>('/api/channels', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  updateChannel: (id: string, payload: UpdateChannelRequest) =>
    requestJson<{ channel: ChatChannelDTO }>(`/api/channels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  deleteChannel: (id: string) =>
    requestJson<{ ok: true }>(`/api/channels/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  listChannelMessages: (channelId: string, parentMessageId?: string | null) =>
    requestJson<{ channel: ChatChannelDTO; messages: ChannelMessageDTO[] }>(
      `/api/channels/${encodeURIComponent(channelId)}/messages${
        parentMessageId ? `?parentMessageId=${encodeURIComponent(parentMessageId)}` : ''
      }`
    ),
  steerChannel: (channelId: string, content: string) =>
    requestJson<SteerSessionResponse>(`/api/channels/${encodeURIComponent(channelId)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ content })
    }),
  abortChannel: (channelId: string) =>
    requestJson<{ ok: true }>(`/api/channels/${encodeURIComponent(channelId)}/abort`, {
      method: 'POST'
    }),
  listChannelSteps: (channelId: string) =>
    requestJson<{ steps: DelegationStepDTO[] }>(`/api/channels/${encodeURIComponent(channelId)}/steps`),
  retryChannelStep: (channelId: string, stepId: string, extraHint?: string) =>
    requestJson<RetryDelegationStepResponse>(
      `/api/channels/${encodeURIComponent(channelId)}/retry-step`,
      {
        method: 'POST',
        body: JSON.stringify({ stepId, ...(extraHint ? { extraHint } : {}) })
      }
    ),
  listActiveChannelRuns: () =>
    requestJson<{ runs: ActiveRunSummaryDTO[] }>('/api/channels/active-runs'),
  attachChannelStream: async (
    channelId: string,
    afterSeq: number,
    handlers: {
      onSeq?: (seq: number) => void;
      onUserMessage?: (msg: ChannelMessageDTO) => void;
      onMessagesReplaced?: (data: { removedIds: string[] }) => void;
      onBotStart?: (info: { botId: string; botName: string; avatarStyle: string; avatarText: string }) => void;
      onDelta?: (data: { text: string }) => void;
      onThinkingDelta?: (data: { text: string }) => void;
      onToolStart?: (data: { toolCallId: string; toolName: string; summary: string }) => void;
      onToolEnd?: (data: {
        toolCallId: string;
        toolName: string;
        status: 'done' | 'rejected' | 'error';
        resultPreview: string;
        citations?: KbToolCitationDTO[];
      }) => void;
      onDelegateStart?: (data: {
        stepId?: string;
        botId: string;
        targetBot?: string;
        botName: string;
        avatarStyle: string;
        task: string;
        taskTitle?: string;
        channelId?: string;
        channelName?: string;
      }) => void;
      onDelegateProgress?: (data: {
        botId?: string;
        botName?: string;
        channelId?: string;
        step: string;
      }) => void;
      onDelegateEnd?: (data: DelegateTraceItemDTO) => void;
      onClarityRequired?: (clarity: ClarityRequestDTO) => void;
      onClarityResolved?: (data: { clarityId: string; status: 'submitted' | 'skipped'; answers?: Record<string, string[]>; customNotes?: Record<string, string> }) => void;
      onApprovalRequired?: (approval: ToolApprovalDTO) => void;
      onApprovalResolved?: (data: { approvalId: string; decision: 'approved' | 'rejected' }) => void;
      onWikiNotice?: (data: { notices: WikiNoticeDTO[] }) => void;
      onProjectFilesChanged?: (data: { projectId: string }) => void;
      onWorkspaceUpdated?: (data: WorkspaceUpdatedEventDTO) => void;
      onBrowserUpdated?: (state: BrowserStateDTO) => void;
      onRunQueued?: (data: { runId: string; queuePosition: number; maxConcurrent: number; message: string }) => void;
      onRunStarted?: (data: { runId: string }) => void;
      onStreamIdle?: () => void;
      onBotDone?: (msg: ChannelMessageDTO) => void;
      onDone?: (data: { messages: ChannelMessageDTO[]; channel: ChatChannelDTO }) => void;
      onError?: (data: { message: string }) => void;
    },
    signal?: AbortSignal
  ): Promise<void> => {
    const qs = afterSeq > 0 ? `?afterSeq=${encodeURIComponent(String(afterSeq))}` : '';
    const url = `/api/channels/${encodeURIComponent(channelId)}/stream${qs}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      credentials: 'include',
      signal
    });
    if (!res.ok) {
      notifyUnauthorizedIfSessionEndpoint(url, res.status);
      throw await parseErrorResponse(res);
    }
    if (!res.body) return;

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const dispatch = (rawBlock: string) => {
      let eventName = 'message';
      let seqVal = 0;
      const dataLines: string[] = [];
      for (const line of rawBlock.split(/\r?\n/)) {
        if (line.startsWith('id:')) {
          const n = Number(line.slice(3).trim());
          if (Number.isFinite(n) && n > 0) seqVal = n;
        } else if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (seqVal > 0) handlers.onSeq?.(seqVal);
      if (!dataLines.length) return;
      let parsed: any;
      try {
        parsed = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }
      if (eventName === 'user_message') handlers.onUserMessage?.(parsed);
      else if (eventName === 'messages_replaced') handlers.onMessagesReplaced?.(parsed);
      else if (eventName === 'bot_start') handlers.onBotStart?.(parsed);
      else if (eventName === 'delta') handlers.onDelta?.(parsed);
      else if (eventName === 'thinking_delta') handlers.onThinkingDelta?.(parsed);
      else if (eventName === 'tool_start') handlers.onToolStart?.(parsed);
      else if (eventName === 'tool_end') handlers.onToolEnd?.(parsed);
      else if (eventName === 'delegate_start') handlers.onDelegateStart?.(parsed);
      else if (eventName === 'delegate_progress') handlers.onDelegateProgress?.(parsed);
      else if (eventName === 'delegate_end') handlers.onDelegateEnd?.(parsed);
      else if (eventName === 'clarity_required') handlers.onClarityRequired?.(parsed);
      else if (eventName === 'clarity_resolved') handlers.onClarityResolved?.(parsed);
      else if (eventName === 'approval_required') handlers.onApprovalRequired?.(parsed);
      else if (eventName === 'approval_resolved') handlers.onApprovalResolved?.(parsed);
      else if (eventName === 'wiki_notice') handlers.onWikiNotice?.(parsed);
      else if (eventName === 'project_files_changed') handlers.onProjectFilesChanged?.(parsed);
      else if (eventName === 'workspace_updated') handlers.onWorkspaceUpdated?.(parsed);
      else if (eventName === 'browser_updated') handlers.onBrowserUpdated?.(parsed);
      else if (eventName === 'run_queued') handlers.onRunQueued?.(parsed);
      else if (eventName === 'run_started') handlers.onRunStarted?.(parsed);
      else if (eventName === 'stream_idle') handlers.onStreamIdle?.();
      else if (eventName === 'bot_done') handlers.onBotDone?.(parsed);
      else if (eventName === 'done') handlers.onDone?.(parsed);
      else if (eventName === 'error') handlers.onError?.(parsed);
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let m = buffer.match(/\r?\n\r?\n/);
        while (m && m.index !== undefined) {
          const blk = buffer.slice(0, m.index);
          buffer = buffer.slice(m.index + m[0].length);
          if (blk.trim()) dispatch(blk);
          m = buffer.match(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) dispatch(buffer);
    } finally {
      reader.releaseLock();
    }
  },
  streamChannelMessage: async (
    channelId: string,
    payload: {
      content: string;
      parentMessageId?: string | null;
      replyToMessageId?: string | null;
      mentionBotIds?: string[];
      regenerate?: boolean;
    },
    handlers: {
      onUserMessage?: (msg: ChannelMessageDTO) => void;
      onMessagesReplaced?: (data: { removedIds: string[] }) => void;
      onBotStart?: (info: { botId: string; botName: string; avatarStyle: string; avatarText: string }) => void;
      onDelta?: (data: { text: string }) => void;
      onThinkingDelta?: (data: { text: string }) => void;
      onToolStart?: (data: { toolCallId: string; toolName: string; summary: string }) => void;
      onToolEnd?: (data: {
        toolCallId: string;
        toolName: string;
        status: 'done' | 'rejected' | 'error';
        resultPreview: string;
        citations?: KbToolCitationDTO[];
      }) => void;
      onDelegateStart?: (data: {
        stepId?: string;
        botId: string;
        targetBot?: string;
        botName: string;
        avatarStyle: string;
        task: string;
        taskTitle?: string;
        channelId?: string;
        channelName?: string;
      }) => void;
      onDelegateProgress?: (data: {
        botId: string;
        botName: string;
        channelId?: string;
        step: string;
      }) => void;
      onDelegateEnd?: (data: DelegateTraceItemDTO) => void;
      onClarityRequired?: (clarity: ClarityRequestDTO) => void;
      onClarityResolved?: (data: { clarityId: string; status: 'submitted' | 'skipped'; answers?: Record<string, string[]>; customNotes?: Record<string, string> }) => void;
      onApprovalRequired?: (approval: ToolApprovalDTO) => void;
      onApprovalResolved?: (data: { approvalId: string; decision: 'approved' | 'rejected' }) => void;
      onWikiNotice?: (data: { notices: WikiNoticeDTO[] }) => void;
      onProjectFilesChanged?: (data: { projectId: string }) => void;
      onWorkspaceUpdated?: (data: WorkspaceUpdatedEventDTO) => void;
      onBrowserUpdated?: (state: BrowserStateDTO) => void;
      onRunQueued?: (data: { runId: string; queuePosition: number; maxConcurrent: number; message: string }) => void;
      onRunStarted?: (data: { runId: string }) => void;
      onBotDone?: (msg: ChannelMessageDTO) => void;
      onDone?: (data: { messages: ChannelMessageDTO[]; channel: ChatChannelDTO }) => void;
      onError?: (data: { message: string }) => void;
    },
    signal?: AbortSignal
  ): Promise<void> => {
    const url = `/api/channels/${encodeURIComponent(channelId)}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream'
      },
      body: JSON.stringify(payload),
      credentials: 'include',
      signal
    });
    if (!res.ok) {
      notifyUnauthorizedIfSessionEndpoint(url, res.status);
      throw await parseErrorResponse(res);
    }
    if (!res.body) throw new ApiError('服务端未返回流式响应内容', res.status);

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const dispatch = (rawBlock: string) => {
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of rawBlock.split(/\r?\n/)) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (!dataLines.length) return;
      let parsed: any;
      try {
        parsed = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }
      if (eventName === 'user_message') handlers.onUserMessage?.(parsed);
      else if (eventName === 'messages_replaced') handlers.onMessagesReplaced?.(parsed);
      else if (eventName === 'bot_start') handlers.onBotStart?.(parsed);
      else if (eventName === 'delta') handlers.onDelta?.(parsed);
      else if (eventName === 'thinking_delta') handlers.onThinkingDelta?.(parsed);
      else if (eventName === 'tool_start') handlers.onToolStart?.(parsed);
      else if (eventName === 'tool_end') handlers.onToolEnd?.(parsed);
      else if (eventName === 'delegate_start') handlers.onDelegateStart?.(parsed);
      else if (eventName === 'delegate_progress') handlers.onDelegateProgress?.(parsed);
      else if (eventName === 'delegate_end') handlers.onDelegateEnd?.(parsed);
      else if (eventName === 'clarity_required') handlers.onClarityRequired?.(parsed);
      else if (eventName === 'clarity_resolved') handlers.onClarityResolved?.(parsed);
      else if (eventName === 'approval_required') handlers.onApprovalRequired?.(parsed);
      else if (eventName === 'approval_resolved') handlers.onApprovalResolved?.(parsed);
      else if (eventName === 'wiki_notice') handlers.onWikiNotice?.(parsed);
      else if (eventName === 'project_files_changed') handlers.onProjectFilesChanged?.(parsed);
      else if (eventName === 'workspace_updated') handlers.onWorkspaceUpdated?.(parsed);
      else if (eventName === 'browser_updated') handlers.onBrowserUpdated?.(parsed);
      else if (eventName === 'run_queued') handlers.onRunQueued?.(parsed);
      else if (eventName === 'run_started') handlers.onRunStarted?.(parsed);
      else if (eventName === 'bot_done') handlers.onBotDone?.(parsed);
      else if (eventName === 'done') handlers.onDone?.(parsed);
      else if (eventName === 'error') handlers.onError?.(parsed);
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let m = buffer.match(/\r?\n\r?\n/);
        while (m && m.index !== undefined) {
          const blk = buffer.slice(0, m.index);
          buffer = buffer.slice(m.index + m[0].length);
          if (blk.trim()) dispatch(blk);
          m = buffer.match(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) dispatch(buffer);
    } finally {
      reader.releaseLock();
    }
  },

  streamSessionMessage: async (
    sessionId: string,
    content: string,
    handlers: StreamEventHandlers,
    signal?: AbortSignal,
    options?: { regenerate?: boolean }
  ): Promise<void> => {
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream'
      },
      body: JSON.stringify(options?.regenerate ? { content: '', regenerate: true } : { content }),
      credentials: 'include',
      signal
    });

    if (!res.ok) {
      notifyUnauthorizedIfSessionEndpoint(url, res.status);
      throw await parseErrorResponse(res);
    }

    if (!res.body) {
      throw new ApiError('服务端未返回流式响应内容', res.status);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let separatorMatch = buffer.match(/\r?\n\r?\n/);
        while (separatorMatch && separatorMatch.index !== undefined) {
          const idx = separatorMatch.index;
          const sepLen = separatorMatch[0].length;
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + sepLen);
          if (block.trim()) {
            dispatchSseBlock(block, handlers);
          }
          separatorMatch = buffer.match(/\r?\n\r?\n/);
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        dispatchSseBlock(buffer, handlers);
      }
    } finally {
      reader.releaseLock();
    }
  },

  attachSessionStream: async (
    sessionId: string,
    afterSeq: number,
    handlers: StreamEventHandlers,
    signal?: AbortSignal
  ): Promise<void> => {
    const qs = afterSeq > 0 ? `?afterSeq=${encodeURIComponent(String(afterSeq))}` : '';
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/stream${qs}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      credentials: 'include',
      signal
    });
    if (!res.ok) {
      notifyUnauthorizedIfSessionEndpoint(url, res.status);
      throw await parseErrorResponse(res);
    }
    if (!res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.match(/\r?\n\r?\n/);
        while (sep && sep.index !== undefined) {
          const block = buffer.slice(0, sep.index);
          buffer = buffer.slice(sep.index + sep[0].length);
          if (block.trim()) dispatchSseBlock(block, handlers);
          sep = buffer.match(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) dispatchSseBlock(buffer, handlers);
    } finally {
      reader.releaseLock();
    }
  },

  // v0.6.0: Unified Library (Artifacts + Personal Wiki & Graph + Project Handoff + KB 3-Model Config)
  listLibraryArtifacts: (params?: { category?: string; sourceType?: string; projectId?: string; q?: string }) => {
    const qs = new URLSearchParams();
    if (params?.category && params.category !== 'all') qs.set('category', params.category);
    if (params?.sourceType && params.sourceType !== 'all') qs.set('sourceType', params.sourceType);
    if (params?.projectId) qs.set('projectId', params.projectId);
    if (params?.q) qs.set('q', params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<{ artifacts: LibraryArtifactDTO[] }>(`/api/library/artifacts${suffix}`);
  },
  revealLibraryArtifact: (fileId: string) =>
    requestJson<{
      ok: boolean;
      mode: 'desktop' | 'web';
      projectId: string;
      projectName: string;
      fileName: string;
      sourceType: string;
      sourceId: string | null;
      absPath?: string;
      folderPath: string;
    }>(`/api/library/artifacts/${encodeURIComponent(fileId)}/reveal`, { method: 'POST' }),

  getProjectHandoff: (projectId: string) =>
    requestJson<{ handoff: ProjectHandoffDTO }>(`/api/projects/${encodeURIComponent(projectId)}/handoff`),
  saveProjectHandoff: (projectId: string, content: string) =>
    requestJson<{ handoff: ProjectHandoffDTO }>(`/api/projects/${encodeURIComponent(projectId)}/handoff`, {
      method: 'PUT',
      body: JSON.stringify({ content })
    }),

  listWikiPages: (botId?: string) =>
    requestJson<{ pages: WikiPageDTO[]; pendingConflicts: WikiConflictDTO[] }>(
      botId ? `/api/wiki/pages?botId=${encodeURIComponent(botId)}` : '/api/wiki/pages'
    ),
  getWikiGraph: () => requestJson<{ graph: WikiGraphDTO }>('/api/wiki/graph'),
  listWikiConflicts: () => requestJson<{ conflicts: WikiConflictDTO[] }>('/api/wiki/conflicts'),
  getWikiPage: (id: string) => requestJson<WikiPageDetailResponse>(`/api/wiki/pages/${encodeURIComponent(id)}`),
  createWikiPage: (body: CreateWikiPageRequest) =>
    requestJson<{ page: WikiPageDTO }>('/api/wiki/pages', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  updateWikiPage: (id: string, body: UpdateWikiPageRequest) =>
    requestJson<{ page: WikiPageDTO }>(`/api/wiki/pages/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  deleteWikiPage: (id: string) =>
    requestJson<{ ok: true }>(`/api/wiki/pages/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  deleteWikiSource: (pageId: string, sourceId: string) =>
    requestJson<{ ok: true }>(
      `/api/wiki/pages/${encodeURIComponent(pageId)}/sources/${encodeURIComponent(sourceId)}`,
      { method: 'DELETE' }
    ),
  restoreWikiRevision: (pageId: string, revId: string) =>
    requestJson<{ page: WikiPageDTO }>(
      `/api/wiki/pages/${encodeURIComponent(pageId)}/revisions/${encodeURIComponent(revId)}/restore`,
      { method: 'POST' }
    ),
  getWikiExportUrl: (id: string) => `/api/wiki/pages/${encodeURIComponent(id)}/export`,
  resolveWikiConflict: (conflictId: string, body: ResolveWikiConflictRequest) =>
    requestJson<{ page: WikiPageDTO; conflict: WikiConflictDTO }>(
      `/api/wiki/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(body)
      }
    ),

  getKbModelsConfig: () => requestJson<KbModelsConfigResponse>('/api/knowledge-bases/models'),
  updateKbModelSlot: (body: UpdateKbModelSlotRequest) =>
    requestJson<KbModelsConfigResponse & { syncNote?: string | null }>('/api/knowledge-bases/models', {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  testKbModelSlot: (slot: KbModelSlot) =>
    requestJson<{ ok: boolean; latencyMs: number; message: string }>(
      `/api/knowledge-bases/models/${encodeURIComponent(slot)}/test`,
      { method: 'POST' }
    ),

  // v0.6.0: Clarity Interactive Clarification Resolve
  resolveClarity: (clarityId: string, body: ResolveClarityRequest) =>
    requestJson<{ clarity: ClarityRequestDTO }>(`/api/clarity/${encodeURIComponent(clarityId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify(body)
    }),

  // v0.6.0: IM QR-First Platform Binding
  listImPlatforms: () => requestJson<{ platforms: ImPlatformBindRowDTO[] }>('/api/im/platforms'),
  startImPlatformQr: (platform: ImPlatform) =>
    requestJson<ImQuickQrStartResponse>(`/api/im/platforms/${encodeURIComponent(platform)}/qr-start`, {
      method: 'POST'
    }),
  getImPlatformQrStatus: (platform: ImPlatform, ticket: string) =>
    requestJson<ImQuickQrStatusResponse>(
      `/api/im/platforms/${encodeURIComponent(platform)}/qr-status?ticket=${encodeURIComponent(ticket)}`
    ),
  confirmImPlatformQr: (platform: ImPlatform) =>
    requestJson<{ bot: ImBotDTO; platforms: ImPlatformBindRowDTO[] }>(
      `/api/im/platforms/${encodeURIComponent(platform)}/qr-confirm`,
      { method: 'POST' }
    ),
  unbindImPlatform: (platform: ImPlatform) =>
    requestJson<{ ok: true; platforms: ImPlatformBindRowDTO[] }>(
      `/api/im/platforms/${encodeURIComponent(platform)}/unbind`,
      { method: 'POST' }
    ),

  // v0.8.0 / v0.9.0: Embedded Sidebar Browser Engine & Native HTML Live Preview
  getProjectFileRawPreviewUrl: (projectId: string, fileId: string, nonce?: number | string) =>
    `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/raw-preview${
      nonce !== undefined && nonce !== '' ? `?v=${encodeURIComponent(String(nonce))}` : ''
    }`,
  browserGetState: () => requestJson<{ state: BrowserStateDTO }>('/api/browser/state'),
  browserOpen: (body: { url?: string; projectId?: string; fileId?: string }) =>
    requestJson<{ state: BrowserStateDTO }>('/api/browser/open', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  browserAction: (body: BrowserActionRequest) =>
    requestJson<{ state: BrowserStateDTO }>('/api/browser/action', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  browserRead: () => requestJson<BrowserReadPageResponse>('/api/browser/read'),

  // v0.10.0: Multi-Instance Real MCP Connectors Center
  listConnectors: () =>
    requestJson<{ presets: McpConnectorPresetDTO[]; connectors: McpConnectorDTO[] }>(
      '/api/connectors'
    ),
  createConnector: (body: CreateMcpConnectorRequest) =>
    requestJson<{ connector: McpConnectorDTO; test?: TestMcpConnectorResponse }>(
      '/api/connectors',
      {
        method: 'POST',
        body: JSON.stringify(body)
      }
    ),
  importConnectorsJson: (body: ImportMcpJsonRequest) =>
    requestJson<ImportMcpJsonResponse>('/api/connectors/import-json', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  updateConnector: (id: string, body: UpdateMcpConnectorRequest) =>
    requestJson<{ connector: McpConnectorDTO }>(`/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  deleteConnector: (id: string) =>
    requestJson<{ ok: true }>(`/api/connectors/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  testConnector: (id: string) =>
    requestJson<TestMcpConnectorResponse>(`/api/connectors/${encodeURIComponent(id)}/test`, {
      method: 'POST'
    }),

  // v0.11.2 + v0.17: Chat / Message Attachments (auto-synced to bound project or Bot default workspace)
  uploadChatAttachment: async (
    file: File,
    hints?: { projectId?: string | null; channelId?: string | null; sessionId?: string | null; botId?: string | null }
  ): Promise<{ attachment: ChatAttachmentDTO }> => {
    const form = new FormData();
    form.append('file', file);
    if (hints?.projectId) form.append('projectId', hints.projectId);
    if (hints?.channelId) form.append('channelId', hints.channelId);
    if (hints?.sessionId) form.append('sessionId', hints.sessionId);
    if (hints?.botId) form.append('botId', hints.botId);
    const url = '/api/attachments/upload';
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      body: form
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      notifyUnauthorizedIfSessionEndpoint(url, res.status);
      throw new ApiError((data as { error?: string }).error || '上传附件失败', res.status);
    }
    return data as { attachment: ChatAttachmentDTO };
  },
  getChatAttachmentPreview: (
    attachmentId: string,
    opts?: { sheet?: string | number; offset?: number; limit?: number }
  ) => {
    const qs = new URLSearchParams();
    if (opts?.sheet !== undefined && String(opts.sheet).trim() !== '') qs.set('sheet', String(opts.sheet));
    if (opts?.offset !== undefined && opts.offset > 0) qs.set('offset', String(opts.offset));
    if (opts?.limit !== undefined && opts.limit > 0) qs.set('limit', String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<ChatAttachmentPreviewResponse>(
      `/api/attachments/${encodeURIComponent(attachmentId)}/preview${suffix}`
    );
  },
  getChatAttachmentRawUrl: (attachmentId: string, download = false) =>
    `/api/attachments/${encodeURIComponent(attachmentId)}/raw${download ? '?download=1' : ''}`,

  // Chrome / Edge local browser extension bridge (desktop local mode)
  getBrowserExtensionStatus: () =>
    requestJson<{
      extension: {
        enabled: boolean;
        paired: boolean;
        connected: boolean;
        clientName: string | null;
        pairedAt: string | null;
        activeTabId: number | null;
        tabs: Array<{ tabId: number; url: string; title: string; authorizedAt: string }>;
        extensionDir: string;
        pendingCodeExpiresAt: string | null;
      };
    }>('/api/browser/extension/status'),
  createBrowserExtensionPairCode: () =>
    requestJson<{
      code: string;
      expiresAt: string;
      extension: {
        enabled: boolean;
        paired: boolean;
        connected: boolean;
        clientName: string | null;
        pairedAt: string | null;
        activeTabId: number | null;
        tabs: Array<{ tabId: number; url: string; title: string; authorizedAt: string }>;
        extensionDir: string;
        pendingCodeExpiresAt: string | null;
      };
    }>('/api/browser/extension/pair-code', { method: 'POST' }),
  selectBrowserExtensionTab: (tabId: number) =>
    requestJson<{ ok: true }>('/api/browser/extension/select-tab', {
      method: 'POST',
      body: JSON.stringify({ tabId })
    }),
  revokeBrowserExtensionPairing: () =>
    requestJson<{ ok: true }>('/api/browser/extension/revoke', { method: 'POST' }),

  // Telo-Campus v0.19: SSO exchange, Org, Quotas, Ledger, Resource Distribution, Audit & Open Tasks
  exchangeCampusSsoToken: (token: string) =>
    requestJson<{ ok: true; user: AuthMeResponse['user']; token: string }>('/api/auth/campus-sso/exchange', {
      method: 'POST',
      body: JSON.stringify({ token })
    }),
  getCampusAdminOverview: () =>
    requestJson<CampusAdminOverviewResponse>('/api/admin/campus/overview'),
  listCampusDepartments: () =>
    requestJson<{ departments: OrgDepartmentDTO[] }>('/api/admin/campus/org/departments'),
  upsertCampusDepartment: (body: { code: string; name: string; sortOrder?: number }) =>
    requestJson<{ department: OrgDepartmentDTO }>('/api/admin/campus/org/departments', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  deleteCampusDepartment: (id: string) =>
    requestJson<{ ok: true }>(`/api/admin/campus/org/departments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listCampusMajors: (deptId?: string) =>
    requestJson<{ majors: OrgMajorDTO[] }>(
      `/api/admin/campus/org/majors${deptId ? `?deptId=${encodeURIComponent(deptId)}` : ''}`
    ),
  upsertCampusMajor: (body: { deptId: string; code: string; name: string; degreeLevel?: string }) =>
    requestJson<{ major: OrgMajorDTO }>('/api/admin/campus/org/majors', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  deleteCampusMajor: (id: string) =>
    requestJson<{ ok: true }>(`/api/admin/campus/org/majors/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listCampusOrgMembers: () =>
    requestJson<{ members: OrgMemberDTO[] }>('/api/admin/campus/org/members'),
  upsertCampusOrgMember: (body: { userId: string; deptId?: string | null; majorId?: string | null; orgRole?: string }) =>
    requestJson<{ member: OrgMemberDTO }>('/api/admin/campus/org/members', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  deleteCampusOrgMember: (id: string) =>
    requestJson<{ ok: true }>(`/api/admin/campus/org/members/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listCampusQuotas: () =>
    requestJson<{ policies: TokenQuotaPolicyDTO[] }>('/api/admin/campus/quotas'),
  upsertCampusQuota: (body: UpsertTokenQuotaPolicyRequest) =>
    requestJson<{ policy: TokenQuotaPolicyDTO }>('/api/admin/campus/quotas', {
      method: 'PUT',
      body: JSON.stringify(body)
    }),
  deleteCampusQuota: (id: string) =>
    requestJson<{ ok: true }>(`/api/admin/campus/quotas/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listCampusLedger: (limit = 60) =>
    requestJson<{ ledger: TokenUsageLedgerItemDTO[] }>(`/api/admin/campus/ledger?limit=${limit}`),
  listCampusResourceGrants: (resourceType?: CampusResourceType) =>
    requestJson<{ grants: CampusResourceGrantDTO[] }>(
      `/api/admin/campus/resources/distribute${resourceType ? `?resourceType=${encodeURIComponent(resourceType)}` : ''}`
    ),
  upsertCampusResourceGrant: (body: UpsertCampusResourceGrantRequest) =>
    requestJson<{ grant: CampusResourceGrantDTO }>('/api/admin/campus/resources/distribute', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  deleteCampusResourceGrant: (id: string) =>
    requestJson<{ ok: true }>(`/api/admin/campus/resources/distribute/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),
  listCampusAuditLogs: (limit = 80) =>
    requestJson<{ audits: AiAuditLogDTO[] }>(`/api/admin/campus/audit?limit=${limit}`),
  listCampusTasks: (limit = 60) =>
    requestJson<{ tasks: CampusTaskDTO[] }>(`/api/admin/campus/tasks?limit=${limit}`),
  getCampusTask: (taskId: string) =>
    requestJson<{ task: CampusTaskDTO }>(`/api/v1/tasks/${encodeURIComponent(taskId)}`),
  cancelCampusTask: (taskId: string) =>
    requestJson<{ task: CampusTaskDTO }>(`/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' }),
  retryCampusTask: (taskId: string) =>
    requestJson<{ task: CampusTaskDTO }>(`/api/v1/tasks/${encodeURIComponent(taskId)}/retry`, { method: 'POST' }),

  // v0.20: Independent Harness Observability & Policy Controls
  getCampusHarnessMetrics: (days = 30) =>
    requestJson<HarnessObservabilityResponse>(`/api/admin/campus/harness-metrics?days=${days}`),
  getCampusHarnessPolicy: () =>
    requestJson<{ policy: HarnessPolicyDTO }>('/api/admin/campus/harness-policy'),
  updateCampusHarnessPolicy: (patch: Partial<HarnessPolicyDTO>) =>
    requestJson<{ policy: HarnessPolicyDTO }>('/api/admin/campus/harness-policy', {
      method: 'PUT',
      body: JSON.stringify(patch)
    }),

  // v0.21: Knowledge Base Folders, Wiki, Semantic Graph, Ontology Graph & Dual-Track Proposals
  listKbFolders: (kbId: string) =>
    requestJson<{ folders: KbFolderDTO[] }>(`/api/knowledge-bases/${encodeURIComponent(kbId)}/folders`),
  createKbFolder: (kbId: string, body: { name: string; parentPath?: string }) =>
    requestJson<{ folder: KbFolderDTO }>(`/api/knowledge-bases/${encodeURIComponent(kbId)}/folders`, {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  updateKbFileMeta: (kbId: string, fileId: string, body: { folderPath?: string; tags?: string[] }) =>
    requestJson<{ ok: true; folderPath: string; tags: string[] }>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/files/${encodeURIComponent(fileId)}/meta`,
      { method: 'PATCH', body: JSON.stringify(body) }
    ),
  listKbWikiPages: (kbId: string) =>
    requestJson<{ pages: KbWikiPageDTO[] }>(`/api/knowledge-bases/${encodeURIComponent(kbId)}/wiki/pages`),
  saveKbWikiPage: (
    kbId: string,
    body: {
      slug?: string;
      title: string;
      pageType?: KbWikiPageType;
      folder?: string;
      content: string;
      sourceFileIds?: string[];
    }
  ) =>
    requestJson<{ page: KbWikiPageDTO }>(`/api/knowledge-bases/${encodeURIComponent(kbId)}/wiki/pages`, {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  deleteKbWikiPage: (kbId: string, pageId: string) =>
    requestJson<{ ok: true }>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/wiki/pages/${encodeURIComponent(pageId)}`,
      { method: 'DELETE' }
    ),
  getKbSemanticGraph: (kbId: string) =>
    requestJson<KbSemanticGraphResponse>(`/api/knowledge-bases/${encodeURIComponent(kbId)}/semantic-graph`),
  getKbOntologyGraph: (kbId: string) =>
    requestJson<OntologyGraphResponse>(`/api/knowledge-bases/${encodeURIComponent(kbId)}/ontology-graph`),
  getKbOntologyWorkspace: (kbId: string, scope?: string) =>
    requestJson<import('../components/kb/ontologyWorkspaceTypes').OntologyWorkspaceResponse>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/ontology-workspace${
        scope ? `?scope=${encodeURIComponent(scope)}` : ''
      }`
    ),
  getKbOntologyConceptInstances: (kbId: string, conceptKey: string, scope: string) =>
    requestJson<import('../components/kb/ontologyWorkspaceTypes').ConceptInstancesPayload>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/ontology-workspace/instances/${encodeURIComponent(conceptKey)}?scope=${encodeURIComponent(scope)}`
    ),
  runKbOntologyAction: (kbId: string, action: 'validate' | 'simulate', body: Record<string, unknown>) =>
    requestJson<Record<string, unknown>>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/ontology-workspace/actions/${action}`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  saveKbOntologySemantic: (kbId: string, termId: string | null, body: Record<string, unknown>) =>
    requestJson<{ item: Record<string, unknown> }>(
      termId
        ? `/api/knowledge-bases/${encodeURIComponent(kbId)}/ontology-workspace/semantics/${encodeURIComponent(termId)}`
        : `/api/knowledge-bases/${encodeURIComponent(kbId)}/ontology-workspace/semantics`,
      { method: termId ? 'PUT' : 'POST', body: JSON.stringify(body) }
    ),
  getAdminOntologyGatewayStatus: () =>
    requestJson<{
      gateway: {
        mode: 'external-docker' | 'bundled-5majors';
        serviceUrl: string;
        hmacSigningEnabled: boolean;
        timeoutMs: number;
        bundledMajorsCount: number;
        lastReachable: boolean | null;
        lastError: string;
      };
    }>('/api/admin/campus/ontology/gateway-status'),
  triggerKbDocExtract: (kbId: string, body: { fileId?: string; title?: string; content?: string }) =>
    requestJson<{ autoAppliedEntities: number; stagedProposals: OntologyProposalDTO[] }>(
      `/api/knowledge-bases/${encodeURIComponent(kbId)}/ontology/extract-doc`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  listOntologyProposals: (opts?: { kbId?: string; status?: string }) => {
    const sp = new URLSearchParams();
    if (opts?.kbId) sp.set('kbId', opts.kbId);
    if (opts?.status) sp.set('status', opts.status);
    const qs = sp.toString();
    return requestJson<{ proposals: OntologyProposalDTO[] }>(
      `/api/admin/campus/ontology/proposals${qs ? `?${qs}` : ''}`
    );
  },
  decideOntologyProposal: (proposalId: string, action: 'approve' | 'reject' | 'rollback', reviewNote = '') =>
    requestJson<{ proposal: OntologyProposalDTO }>(
      `/api/admin/campus/ontology/proposals/${encodeURIComponent(proposalId)}/${action}`,
      { method: 'POST', body: JSON.stringify({ reviewNote }) }
    ),
  updateKbOntologyScope: (
    kbId: string,
    body: {
      visibility?: string;
      deptId?: string | null;
      majorId?: string | null;
      majorCode?: string;
      hasOntology?: boolean;
      readonlyBuiltin?: boolean;
    }
  ) =>
    requestJson<{ ok: true }>(
      `/api/admin/campus/knowledge-bases/${encodeURIComponent(kbId)}/ontology-scope`,
      { method: 'PATCH', body: JSON.stringify(body) }
    ),

  // v0.21: Monkey AI 4-Group Commercial Campus Admin APIs
  getCampusAnalytics: (days: 7 | 30 = 7) =>
    requestJson<AdminAnalyticsResponse>(`/api/admin/campus/analytics?days=${days}`),
  listCampusUsageRecords: (opts?: { status?: string; deptId?: string; q?: string; limit?: number }) => {
    const sp = new URLSearchParams();
    if (opts?.status) sp.set('status', opts.status);
    if (opts?.deptId) sp.set('deptId', opts.deptId);
    if (opts?.q) sp.set('q', opts.q);
    if (opts?.limit) sp.set('limit', String(opts.limit));
    const qs = sp.toString();
    return requestJson<{ allowAdminTranscriptInspection: boolean; records: AdminUsageRecordDTO[] }>(
      `/api/admin/campus/usage-records${qs ? `?${qs}` : ''}`
    );
  },
  getCampusGovernanceSettings: () =>
    requestJson<{ settings: CampusGovernanceSettingsDTO }>('/api/admin/campus/governance-settings'),
  updateCampusGovernanceSettings: (
    patch: Partial<Pick<CampusGovernanceSettingsDTO, 'rules' | 'security' | 'notices'>>
  ) =>
    requestJson<{ settings: CampusGovernanceSettingsDTO }>('/api/admin/campus/governance-settings', {
      method: 'PUT',
      body: JSON.stringify(patch)
    }),
  resetWeKnoraCircuit: () =>
    requestJson<{ ok: true }>('/api/admin/campus/weknora/reset-circuit', { method: 'POST' }),
  listCampusReviews: (status?: string) =>
    requestJson<{ pendingCount: number; items: CampusReviewItemDTO[] }>(
      `/api/admin/campus/reviews${status ? `?status=${encodeURIComponent(status)}` : ''}`
    ),
  decideCampusReview: (
    id: string,
    body: { kind?: string; decision: 'approve' | 'reject' | 'rollback'; reviewNote?: string }
  ) =>
    requestJson<{ ok: true }>(`/api/admin/campus/reviews/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  getCampusNoticeBanner: () =>
    requestJson<{ enabled: boolean; text: string; tone: 'info' | 'warn'; complianceNotice: string }>(
      '/api/campus/notice-banner'
    ),
  submitCampusFeedback: (body: {
    category: 'bug' | 'suggestion' | 'content' | 'permission';
    title: string;
    content: string;
    pageContext?: string;
  }) =>
    requestJson<{ feedback: CampusFeedbackDTO }>('/api/feedback', {
      method: 'POST',
      body: JSON.stringify(body)
    }),
  listCampusFeedback: (status?: string) =>
    requestJson<{ items: CampusFeedbackDTO[] }>(
      `/api/admin/campus/feedback${status ? `?status=${encodeURIComponent(status)}` : ''}`
    ),
  updateCampusFeedback: (id: string, body: { status?: string; adminReply?: string }) =>
    requestJson<{ ok: true }>(`/api/admin/campus/feedback/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  listAdminCampusBots: () =>
    requestJson<{
      bots: Array<{
        id: string;
        slug: string;
        name: string;
        short_title: string;
        role_type: string;
        visibility: string;
        dept_id: string | null;
        major_id: string | null;
        enabled: number;
        installed: number;
        is_builtin: number;
      }>;
    }>('/api/admin/campus/bots'),
  toggleAdminCampusBot: (id: string, body: { enabled?: boolean; installed?: boolean }) =>
    requestJson<{ ok: true }>(`/api/admin/campus/bots/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
  listAdminCampusConnectors: () =>
    requestJson<{
      connectors: Array<{
        id: string;
        name: string;
        preset_id: string;
        endpoint_url: string;
        auth_type: string;
        visibility: string;
        enabled: number;
        last_status: string;
        updated_at: string;
      }>;
    }>('/api/admin/campus/connectors')
};
