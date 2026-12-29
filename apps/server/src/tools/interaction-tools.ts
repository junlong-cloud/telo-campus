import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  deriveDelegationTaskTitle,
  type BotDTO,
  type ClarityQuestionDTO,
  type ClarityRequestDTO,
  type DelegateTraceItemDTO,
  type MessageDTO,
  type ResolveClarityRequest,
  type ThinkingLevel
} from '@teachcub/shared';
import { assessDelegationQuality } from '../bot-intelligence.js';
import { getBotByIdOrSlug, listBotsForUser, mirrorBotRowById } from '../bots.js';
import {
  checkTokenQuotaForUser,
  isCampusResourceAuthorizedForUser,
  recordAiAuditLog,
  recordTokenUsageLedger,
  releaseTokenQuotaReservation,
  reserveTokenQuotaForUser,
  settleTokenQuotaReservation
} from '../campus-org.js';
import { newId } from '../crypto.js';
import { listProjectFilesForUser } from '../files.js';
import {
  buildCompactDelegationDigest,
  resolveDelegationModelId,
  type DelegationModelTier
} from '../harness/index.js';
import {
  getPartialTokenStatsFromError,
  MAX_SAME_BOT_DELEGATIONS_PER_TURN,
  MAX_TOTAL_DELEGATIONS_PER_TURN
} from '../pi-runtime.js';
import { upsertProjectContextEntries } from '../project-context.js';
import {
  ensureBotDmChannel,
  finishDelegationStep,
  recordDelegationStepStart,
  resolveDelegationScopeFromSessionKey
} from '../telo-chief-tools.js';
import type { WorkspaceToolContext, WorkspaceToolModule } from './types.js';

export const interactionToolsModule: WorkspaceToolModule = {
  name: 'interaction-tools',
  build(ctx: WorkspaceToolContext): AgentTool<any>[] {
    const {
      appDb,
      pendingClarities,
      runSessionTurn,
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
      getAssistantTextLength,
      parentGetAssistantTextLength,
      onClarityResolvedTextNote,
      onDelegatedClarityResolved,
      allowTool,
      upsertAttachment,
      artifactSourceMeta,
      turnConfirmedClarities,
      runSerializedDelegate,
      runParallelDelegate
    } = ctx;
    const tools: AgentTool<any>[] = [];

    // Interactive Clarity Card Tool (available to coordinator AND delegated specialists in interactive channels;
    // safely omitted in non-interactive IM / scheduled runs so external channels never hang waiting for a UI click)
    const isInteractiveRoot = rootSourceType !== 'im' && rootSourceType !== 'scheduled';
    if (delegateDepth <= 1 && isInteractiveRoot) {
      tools.push({
        name: 'ask_clarification',
        label: '向用户发起结构化澄清',
        description:
          delegateDepth > 0
            ? '当你在执行委派任务时发现关键前提缺失（且任务简报里尚未给出）需要用户拍板时，可弹出结构化澄清卡片：该卡片会直接呈现在 Telo Bot 与用户的对话中，用户确认后你会自动继续执行。'
            : '当任务存在关键前提缺失或多种路线取舍时，在聊天流里弹出可点选的结构化澄清卡片（支持单选、多选、推荐项与自定义补充输入），等待用户确认后继续执行。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '澄清卡片标题（简短清晰）' },
            subtitle: { type: 'string', description: '可选一句补充说明' },
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  question: { type: 'string' },
                  multiSelect: { type: 'boolean' },
                  allowCustom: { type: 'boolean' },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        value: { type: 'string' },
                        label: { type: 'string' },
                        description: { type: 'string' },
                        recommended: { type: 'boolean' }
                      },
                      required: ['value', 'label']
                    }
                  }
                },
                required: ['id', 'question', 'options']
              }
            }
          },
          required: ['title', 'questions'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: { title: string; subtitle?: string; questions: ClarityQuestionDTO[] },
          signal
        ) => {
          const clarityId = newId('clr');
          const now = new Date().toISOString();
          const normQuestions: ClarityQuestionDTO[] = (Array.isArray(params.questions) ? params.questions : []).map(
            (q, idx) => ({
              id: q.id || `q_${idx + 1}`,
              question: String(q.question || ''),
              multiSelect: Boolean(q.multiSelect),
              allowCustom: q.allowCustom !== false,
              options: Array.isArray(q.options) ? q.options : []
            })
          );
          const claritySrcType: 'messages' | 'chat' = rootSourceType === 'channel' ? 'messages' : 'chat';
          const claritySrcId = sessionId.replace(/^chn:/, '');
          const requestedByBotName = delegateDepth > 0 && bot ? bot.name : undefined;
          appDb.db
            .prepare(
              `INSERT INTO clarity_requests (id, tenant_id, user_id, source_type, source_id, title, subtitle, questions_json, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
            )
            .run(
              clarityId,
              user.tenantId,
              user.id,
              claritySrcType,
              claritySrcId,
              String(params.title || '请确认以下关键前提'),
              String(params.subtitle || ''),
              JSON.stringify(normQuestions),
              now
            );

          const anchorOffset = parentGetAssistantTextLength
            ? parentGetAssistantTextLength()
            : getAssistantTextLength
              ? getAssistantTextLength()
              : undefined;
          const clarityDto: ClarityRequestDTO = {
            id: clarityId,
            sourceType: claritySrcType,
            sourceId: claritySrcId,
            title: String(params.title || '请确认以下关键前提'),
            subtitle: params.subtitle || undefined,
            requestedByBotName,
            questions: normQuestions,
            status: 'pending',
            anchorOffset,
            createdAt: now
          };
          emit('clarity_required', clarityDto);

          const result = await guard.runPaused(
            () =>
              new Promise<ResolveClarityRequest>((resolve) => {
                const finish = (res: ResolveClarityRequest) => {
                  pendingClarities.delete(clarityId);
                  emit('clarity_resolved', {
                    clarityId,
                    status: res.skipped ? 'skipped' : 'submitted',
                    answers: res.answers || {},
                    customNotes: res.customNotes || {}
                  });
                  resolve(res);
                };
                pendingClarities.set(clarityId, { clarity: clarityDto, resolve: finish });
                const abortClarity = () => {
                  if (pendingClarities.has(clarityId)) {
                    appDb.db
                      .prepare(
                        `UPDATE clarity_requests SET status = 'skipped', resolved_at = ?
                         WHERE id = ? AND status = 'pending'`
                      )
                      .run(new Date().toISOString(), clarityId);
                    finish({ skipped: true });
                  }
                };
                if (signal) {
                  if (signal.aborted) {
                    abortClarity();
                    return;
                  }
                  signal.addEventListener('abort', abortClarity, { once: true });
                }
              })
          );

          const botPrefix = requestedByBotName ? `${requestedByBotName} · ` : '';
          if (result.skipped) {
            const skipNote = `\n\n> **已跳过澄清（${botPrefix}${clarityDto.title}）** · 按推荐默认口径继续执行\n\n`;
            if (onDelegatedClarityResolved) {
              onDelegatedClarityResolved(skipNote, {
                title: clarityDto.title,
                compactSummary: '按推荐默认口径继续执行',
                skipped: true
              });
            } else {
              onClarityResolvedTextNote?.(skipNote);
            }
            return {
              content: [{ type: 'text', text: '用户选择跳过澄清，请按你的推荐默认方案直接推进并标明前提假设。' }],
              details: { clarityId, skipped: true }
            };
          }

          const resolvePickedLabels = (q: (typeof normQuestions)[number]) =>
            (result.answers?.[q.id] || []).map((val) => q.options.find((o) => o.value === val)?.label || val);
          const lines = normQuestions.map((q) => {
            const picked = resolvePickedLabels(q).join('、');
            const note = (result.customNotes?.[q.id] || '').trim();
            const merged = [picked, note ? `补充：${note}` : ''].filter(Boolean).join('；');
            return `- ${q.question} → ${merged || '采用推荐项'}`;
          });
          const compactSummary = normQuestions
            .map((q) => {
              const picked = resolvePickedLabels(q).join('、');
              const note = (result.customNotes?.[q.id] || '').trim().replace(/\s+/g, ' ');
              return [picked, note].filter(Boolean).join('；') || '采用推荐项';
            })
            .join(' ｜ ')
            .replace(/\r?\n+/g, ' ');
          const cleanTitle = clarityDto.title.replace(/\r?\n+/g, ' ');
          const confirmNote = `\n\n> **已确认口径（${botPrefix}${cleanTitle}）**：${compactSummary}\n\n`;
          if (onDelegatedClarityResolved) {
            onDelegatedClarityResolved(confirmNote, {
              title: cleanTitle,
              compactSummary,
              skipped: false
            });
          } else {
            // Reset coordinator stage active timeout & extend turn headroom after human confirmation checkpoint
            guard.resetPhaseBudget(`clarity_${cleanTitle.slice(0, 24) || 'confirmed'}`);
            turnConfirmedClarities.push({
              botName: bot?.name || 'Telo Bot',
              title: cleanTitle,
              summary: compactSummary
            });
            if (projectId) {
              try {
                upsertProjectContextEntries(appDb, user.tenantId, user.id, projectId, {
                  section: 'decisions',
                  entries: [`${cleanTitle}：${compactSummary}`],
                  updaterName: bot?.name || 'Telo Bot',
                  sourceType: artifactSourceMeta.sourceType,
                  sourceId: artifactSourceMeta.sourceId,
                  sourceTitle: artifactSourceMeta.sourceTitle
                });
                emit('project_files_changed', { projectId, fileName: 'project-context.md' });
              } catch {
                // non-fatal best-effort sync
              }
            }
            onClarityResolvedTextNote?.(confirmNote);
          }
          return {
            content: [{ type: 'text', text: `用户已完成澄清确认：\n${lines.join('\n')}` }],
            details: { clarityId, answers: result.answers, customNotes: result.customNotes }
          };
        }
      });
    }

    // Structured Task Checklist Tool
    if (allowTool('manage_task_checklist')) {
      tools.push({
        name: 'manage_task_checklist',
        label: '更新任务进度清单',
        description: '规划或更新多步骤任务的当前进度项，便于长任务稳定推进不遗漏。',
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  step: { type: 'string' },
                  status: { type: 'string', enum: ['pending', 'doing', 'done'] }
                },
                required: ['step', 'status']
              }
            }
          },
          required: ['items'],
          additionalProperties: false
        },
        execute: async (_id, params: { items: Array<{ step: string; status: string }> }) => {
          const list = Array.isArray(params.items) ? params.items : [];
          const formatted = list
            .map((it, i) => `${i + 1}. [${it.status === 'done' ? 'x' : it.status === 'doing' ? '-' : ' '}] ${it.step}`)
            .join('\n');
          return {
            content: [{ type: 'text', text: `已更新任务进度清单：\n${formatted}` }],
            details: { items: list }
          };
        }
      });
    }

    // Controlled Multi-Bot Delegation Tool (Coordinator / Authorized Bots only, depth <= 1)
    // v0.11.4: Dynamically queries DB on every call (so bots created/enabled in the same turn are immediately delegatable),
    // auto-enables uninstalled built-in specialists for coordinator, writes visible dispatch + execution records into the
    // specialist DM or expert group channel, and relays specialist clarifications/approvals back to Telo Bot!
    if (allowTool('delegate_to_bot') && bot) {
      const initialCandidates = listBotsForUser(appDb, user).filter(
        (b) => b.id !== bot.id && b.roleType !== 'coordinator'
      );
      const canDelegateAny = bot.allowedDelegateBotIds.includes('*');
      const initialAllowed = canDelegateAny
        ? initialCandidates
        : initialCandidates.filter(
            (b) => bot.allowedDelegateBotIds.includes(b.id) || bot.allowedDelegateBotIds.includes(b.slug)
          );

      if (canDelegateAny || initialAllowed.length > 0) {
        const delegateCountByBotId = new Map<string, number>();
        const deliveredByBotId = new Map<string, { files: string[]; exts: Set<string>; summary: string }>();
        let totalDelegationsUsed = 0;
        tools.push({
          name: 'delegate_to_bot',
          label: '委派专职助手执行',
          description: `将子任务委派给指定专职助手独立执行并收回完整结果（同时在该助手私聊或指定专家群内留下完整协作记录；未安装的内置专家会自动启用；同轮新建的助手也可直接委派）。可选助手：${initialAllowed
            .map((t) => `${t.slug}(${t.name}${t.installed && t.enabled ? '' : '·自动启用'})`)
            .join('、')}`,
          parameters: {
            type: 'object',
            properties: {
              targetBot: {
                type: 'string',
                description: '目标助手的 slug、ID 或名称（如 teaching-expert / 教研专家 / reviewer / 新建助手名）'
              },
              task: {
                type: 'string',
                description: '交给该助手的清晰任务说明、已确认的用户口径、背景上下文与期望交付物'
              },
              doneMeans: {
                type: 'string',
                description:
                  '可选但强烈推荐：一句话写清本次任务的验收完成标准（如「产出 课程学分表.xlsx 且脚本核平总学分=145、实践占比>=50%」），系统会在专家完工后按此自动核验并在缺项时自动打回补修'
              },
              channelId: {
                type: 'string',
                description:
                  '可选：若已通过 create_team_group 组建了专家协作群，传入该群 ID 可让多位专家在同一群内接力执行并共享前序专家产出；留空则自动写入该专职助手私聊会话'
              },
              parallel: {
                type: 'boolean',
                description:
                  '可选：默认对无共享群依赖的多个独立子任务自动并行扇出加速；仅在后一项必须等待前一项产出或同一群内顺序接力时设为 false 按序串行'
              },
              compactReturn: {
                type: 'boolean',
                description:
                  '可选：默认在产出文件或长文(>1200字)时自动压缩为高密度摘要回传总管（全文仍保存在专家会话与项目文件中），防止总管上下文膨胀；仅在总管必须逐字引用全文时设为 false'
              },
              modelTier: {
                type: 'string',
                enum: ['default', 'fast', 'strong'],
                description:
                  '可选：按任务复杂度分级选模。fast 优先用快捷轻量模型做资料收集/分批初稿；strong 用主强模型做终稿综合/严审；默认 default 遵循目标专家自身配置'
              }
            },
            required: ['targetBot', 'task'],
            additionalProperties: false
          },
          execute: async (
            _id,
            params: {
              targetBot: string;
              task: string;
              doneMeans?: string;
              channelId?: string;
              parallel?: boolean;
              compactReturn?: boolean;
              modelTier?: DelegationModelTier;
            },
            signal
          ) => {
            const shouldRunParallel =
              params.parallel === true || (params.parallel !== false && !params.channelId);
            return guard.runDelegationPaused(() =>
              (shouldRunParallel ? runParallelDelegate : runSerializedDelegate)(async () => {
                if (signal?.aborted) {
                  return {
                    content: [{ type: 'text', text: '本次任务已被取消，未继续派发后续助手。' }],
                    details: { aborted: true },
                    isError: true
                  };
                }
                const targetKey = String(params.targetBot || '').trim();
            const latestBots = listBotsForUser(appDb, user).filter(
              (b) => b.id !== bot.id && b.roleType !== 'coordinator'
            );
            const authorizedPool = canDelegateAny
              ? latestBots
              : latestBots.filter(
                  (b) => bot.allowedDelegateBotIds.includes(b.id) || bot.allowedDelegateBotIds.includes(b.slug)
                );

            const matchInPool = (pool: BotDTO[]): BotDTO | undefined => {
              const low = targetKey.toLowerCase();
              return (
                pool.find(
                  (t) =>
                    t.id === targetKey ||
                    t.slug.toLowerCase() === low ||
                    t.name.toLowerCase() === low
                ) || pool.find((t) => t.name.includes(targetKey) || targetKey.includes(t.name))
              );
            };

            const activePool = authorizedPool.filter((b) => b.installed && b.enabled);
            let target = matchInPool(activePool);
            let autoEnabled = false;
            if (!target && canDelegateAny && user.role === 'admin') {
              const inactiveHit = matchInPool(authorizedPool);
              if (inactiveHit) {
                const nowIso = new Date().toISOString();
                appDb.db
                  .prepare('UPDATE bots SET installed = 1, enabled = 1, updated_at = ? WHERE id = ? AND tenant_id = ?')
                  .run(nowIso, inactiveHit.id, user.tenantId);
                mirrorBotRowById(appDb, inactiveHit.id);
                target = getBotByIdOrSlug(appDb, user.tenantId, inactiveHit.id) || {
                  ...inactiveHit,
                  installed: true,
                  enabled: true
                };
                autoEnabled = true;
              }
            }

            if (!target) {
              return {
                content: [
                  {
                    type: 'text',
                    text: `未找到获授权的助手「${targetKey}」。当前可委派助手：${authorizedPool
                      .map((t) => `${t.name}(${t.slug})`)
                      .join('、')}`
                  }
                ],
                details: {},
                isError: true
              };
            }

            const hasCompletedDelegation = delegateTraces.some((t) => t.status === 'done');
            if (hasCompletedDelegation && totalDelegationsUsed >= MAX_TOTAL_DELEGATIONS_PER_TURN) {
              guard.recordEvent('delegation_budget_reached');
              const deliveredList = attachments.length
                ? `已落盘成品：${attachments.map((a) => a.name).join('、')}。`
                : '';
              return {
                content: [
                  {
                    type: 'text',
                    text: `【本轮委派总预算已达上限（${MAX_TOTAL_DELEGATIONS_PER_TURN} 次）】${deliveredList}请立刻基于前序专家已完成的结果与落盘文件向用户整合汇报交付，写清已完成内容与待继续项，不要再派发新助手。`
                  }
                ],
                details: {
                  fuseTriggered: true,
                  reason: 'total_delegation_budget',
                  limit: MAX_TOTAL_DELEGATIONS_PER_TURN
                }
              };
            }
            if (hasCompletedDelegation && guard.getDelegationWallMs() >= guard.config.delegationWallBudgetMs) {
              guard.recordEvent('delegation_wall_budget_reached');
              const deliveredList = attachments.length
                ? `已落盘成品：${attachments.map((a) => a.name).join('、')}。`
                : '';
              return {
                content: [
                  {
                    type: 'text',
                    text: `【多助手协同耗时已达安全收敛点（${Math.round(guard.getDelegationWallMs() / 1000)}s）】${deliveredList}为避免长任务超时中断，请立刻汇总现有专家成果与成品清单向用户交付，并注明可分步续做的后续项，不要再发起新的委派。`
                  }
                ],
                details: {
                  fuseTriggered: true,
                  reason: 'delegation_wall_budget',
                  elapsedMs: guard.getDelegationWallMs()
                }
              };
            }

            const sameBotUsed = delegateCountByBotId.get(target.id) || 0;
            if (sameBotUsed >= MAX_SAME_BOT_DELEGATIONS_PER_TURN) {
              return {
                content: [
                  {
                    type: 'text',
                    text: `单轮委派「${target.name}」已达上限（${MAX_SAME_BOT_DELEGATIONS_PER_TURN} 次）。请直接基于已有产物整合交付，或向用户说明剩余待确认项，不要继续重复派发同一助手。`
                  }
                ],
                details: {
                  fuseTriggered: true,
                  targetBot: target.slug,
                  limit: MAX_SAME_BOT_DELEGATIONS_PER_TURN
                },
                isError: true
              };
            }
            const prevDelivered = deliveredByBotId.get(target.id);
            if (prevDelivered && prevDelivered.files.length > 0) {
              const rawReqText = `${String(params.task || '')} ${String(params.doneMeans || '')}`;
              const reqText = rawReqText.toLowerCase();
              const requestedOfficeExts = Array.from(
                new Set(
                  (reqText.match(/\.(docx|xlsx|pptx|pdf)\b/g) || []).map((e) => e.slice(1))
                )
              );
              const missingRequestedExt = requestedOfficeExts.some((ext) => !prevDelivered.exts.has(ext));
              // Allow sequential delegation to the same specialist when explicitly targeting a distinct new filename (e.g. A3-*.md after A2-*.md)
              const prevFileLowerSet = new Set(prevDelivered.files.map((f) => f.toLowerCase()));
              const explicitRequestedFiles = Array.from(
                new Set(
                  (
                    rawReqText.match(
                      /[\w\u4e00-\u9fa5-]+(?:\.[\w\u4e00-\u9fa5-]+)*\.(?:md|json|csv|docx|xlsx|pptx|pdf|html)\b/gi
                    ) || []
                  ).map((f) => f.toLowerCase())
                )
              );
              const requestsDistinctNewFile = explicitRequestedFiles.some((f) => !prevFileLowerSet.has(f));
              if (!missingRequestedExt && !requestsDistinctNewFile) {
                return {
                  content: [
                    {
                      type: 'text',
                      text: `【已复用本轮既有成品 · 无需重复派发】「${target.name}」本轮已完成执行并落盘文件：${prevDelivered.files.join('、')}（系统先前已完成自动验收）。请立刻基于上述既有文件与前置结论向用户整合汇报交付，不要重复派发同一助手。`
                    }
                  ],
                  details: {
                    fuseTriggered: true,
                    reason: 'already_delivered',
                    targetBot: target.slug,
                    deliveredFiles: prevDelivered.files
                  }
                };
              }
            }
            delegateCountByBotId.set(target.id, sameBotUsed + 1);
            totalDelegationsUsed += 1;

            const targetProjectId = projectId || target.defaultProjectId || null;
            const targetKbIds = Array.from(new Set([...selectedKbIds, ...target.kbIds]));
            const resolvedModelTier: DelegationModelTier =
              params.modelTier === 'fast' || params.modelTier === 'strong' ? params.modelTier : 'default';
            const targetModel = resolveDelegationModelId(
              appDb,
              user,
              target.model,
              fallbackModelId,
              resolvedModelTier
            );
            const targetThinking: ThinkingLevel =
              target.thinkingLevel && target.thinkingLevel !== 'default' ? target.thinkingLevel : fallbackThinking;

            // Resolve or ensure the visible target channel:
            // 1) Explicit channelId param if provided;
            // 2) If invoked from inside a GROUP chat (e.g. 职业本科专业调研与人培编审团), keep delegation
            //    strictly scoped inside that parent group — NEVER spawn 5 uninvited specialist DM channels
            //    into the left sidebar!
            // 3) Otherwise (e.g. from Telo Bot 1-on-1 DM), use or ensure the specialist's DM channel.
            let targetChannelId = '';
            let targetChannelName = target.name;
            let targetChannelKind: 'dm' | 'group' = 'dm';
            let targetGroupSummary = '';
            const requestedChannelId = String(params.channelId || '').trim();
            const parentGroupMatch =
              !requestedChannelId && sourceType === 'channel'
                ? /^chn:([^:]+):/.exec(sessionId)
                : null;
            const lookupChannelId = requestedChannelId || (parentGroupMatch ? parentGroupMatch[1] : '');
            if (lookupChannelId) {
              const chRow = appDb.db
                .prepare(
                  `SELECT id, kind, name, member_bot_ids_json, project_id, group_summary
                   FROM chat_channels
                   WHERE id = ? AND tenant_id = ? AND user_id = ?
                   LIMIT 1`
                )
                .get(lookupChannelId, user.tenantId, user.id) as
                | {
                    id: string;
                    kind: string;
                    name: string;
                    member_bot_ids_json: string;
                    project_id: string | null;
                    group_summary: string;
                  }
                | undefined;
              // Only inherit parent channel automatically when the parent is a GROUP channel
              if (chRow && (Boolean(requestedChannelId) || chRow.kind === 'group')) {
                targetChannelId = chRow.id;
                targetChannelName = chRow.name;
                targetChannelKind = chRow.kind === 'group' ? 'group' : 'dm';
                targetGroupSummary = chRow.group_summary || '';
                let memberIds: string[] = [];
                try {
                  const parsed = JSON.parse(chRow.member_bot_ids_json || '[]');
                  if (Array.isArray(parsed)) memberIds = parsed.map(String);
                } catch {
                  memberIds = [];
                }
                const needsMemberAdd = targetChannelKind === 'group' && !memberIds.includes(target.id);
                const needsCoordinatorAdd =
                  targetChannelKind === 'group' && bot.roleType === 'coordinator' && !memberIds.includes(bot.id);
                const needsProjectBind = !chRow.project_id && Boolean(targetProjectId);
                if (needsMemberAdd || needsCoordinatorAdd || needsProjectBind) {
                  let nextMembers = [...memberIds];
                  if (needsCoordinatorAdd) nextMembers = [bot.id, ...nextMembers];
                  if (needsMemberAdd && !nextMembers.includes(target.id)) nextMembers.push(target.id);
                  const nextProj = chRow.project_id || targetProjectId || null;
                  appDb.db
                    .prepare(
                      'UPDATE chat_channels SET member_bot_ids_json = ?, project_id = ?, updated_at = ? WHERE id = ?'
                    )
                    .run(JSON.stringify(nextMembers), nextProj, new Date().toISOString(), chRow.id);
                }
              }
            }
            if (!targetChannelId) {
              const dm = ensureBotDmChannel(appDb, user, target, targetProjectId);
              targetChannelId = dm.channelId;
              targetChannelName = dm.channelName;
              targetChannelKind = 'dm';
            }

            // Build compact Structured Handoff Packet from prior group turns BEFORE logging the new dispatch
            let priorChannelContext = '';
            if (targetChannelKind === 'group' && targetChannelId) {
              const prevRows = appDb.db
                .prepare(
                  `SELECT sender_type, sender_name, content, attachments_json
                   FROM channel_messages
                   WHERE channel_id = ? AND parent_message_id IS NULL AND sender_type IN ('user', 'bot')
                   ORDER BY created_at DESC
                   LIMIT 6`
                )
                .all(targetChannelId) as Array<{
                sender_type: string;
                sender_name: string;
                content: string;
                attachments_json?: string;
              }>;
              if (prevRows.length > 0) {
                prevRows.reverse();
                const handoffItems = prevRows.map((r) => {
                  let attNames: string[] = [];
                  try {
                    const parsed = JSON.parse(r.attachments_json || '[]') as Array<{ name?: string }>;
                    if (Array.isArray(parsed)) attNames = parsed.map((a) => String(a?.name || '')).filter(Boolean);
                  } catch {
                    attNames = [];
                  }
                  const attLine = attNames.length > 0 ? `\n产出文件：${attNames.join('、')}` : '';
                  const summaryBody = String(r.content || '').trim().slice(0, 1200);
                  return `### [${r.sender_name}]${attLine}\n${summaryBody}`;
                });
                priorChannelContext = `## 结构化协作交接包（专家群「${targetChannelName}」上游产出，请直接衔接推进）\n\n${handoffItems.join('\n\n')}`;
              }
            }

            // Provide live project file roster to delegated specialist so Expert #2 sees exact files produced by Expert #1
            let liveProjectFilesContext = '';
            if (targetProjectId) {
              const latestFiles = listProjectFilesForUser(appDb, user.tenantId, user.id, targetProjectId);
              if (latestFiles.length > 0) {
                liveProjectFilesContext =
                  `## 当前项目目录已有文件（共 ${latestFiles.length} 份，可直接用 read_project_file 或 run_project_script 读取衔接）\n` +
                  latestFiles
                    .slice(0, 30)
                    .map((f) => `- ${f.name}（${f.ext}，${f.sizeBytes} 字节，更新于 ${f.updatedAt.slice(0, 16)}）`)
                    .join('\n');
              }
            }

            // Enforce campus Token quota pool atomically before launching delegated subrun
            const subQuota = reserveTokenQuotaForUser(appDb, user, {
              deptId: user.deptId ?? null,
              majorId: user.majorId ?? null,
              source: 'delegate_subrun'
            });
            if (!subQuota.allowed) {
              const blockedMsg =
                subQuota.reason || '当前 Token 额度池已用尽，请联系管理员扩容或等待下周期自动刷新。';
              recordAiAuditLog(appDb, {
                tenantId: user.tenantId,
                userId: user.id,
                deptId: user.deptId ?? null,
                majorId: user.majorId ?? null,
                actorName: user.displayName,
                action: 'quota_blocked',
                targetType: 'delegate_subrun',
                targetId: target.id,
                status: 'blocked',
                summary: `子委派 ${target.name}（${target.slug}）配额超限拦截：${blockedMsg}`
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: `无法委派给 ${target.name}（${target.slug}）：${blockedMsg}`
                  }
                ],
                details: {
                  quotaBlocked: true,
                  botId: target.id,
                  targetBot: target.slug,
                  violatedScope: subQuota.violatedScope,
                  usedTokens: subQuota.usedTokens,
                  limitTokens: subQuota.limitTokens
                },
                isError: true
              };
            }
            let pendingSubReservationId = subQuota.reservationId;

            try {
            // Avoid duplicate echo only if somehow dispatching inside the exact same active channel
            const isSameParentChannel =
              sourceType === 'channel' && Boolean(targetChannelId) && sessionId.startsWith(`chn:${targetChannelId}:`);
            const taskText = String(params.task || '').trim();
            if (targetChannelId && !isSameParentChannel) {
              const dispatchNow = new Date().toISOString();
              appDb.db
                .prepare(
                  `INSERT INTO channel_messages (
                    id, tenant_id, user_id, channel_id, parent_message_id,
                    sender_type, sender_name, sender_bot_id, sender_avatar_style, sender_avatar_text,
                    content, created_at
                  ) VALUES (?, ?, ?, ?, NULL, 'bot', ?, ?, ?, ?, ?, ?)`
                )
                .run(
                  newId('cmsg'),
                  user.tenantId,
                  user.id,
                  targetChannelId,
                  bot.name,
                  bot.id,
                  bot.avatarStyle,
                  bot.avatarText,
                  `【任务派发 · @${target.name}】\n${taskText}`,
                  dispatchNow
                );
              const dispatchPreview = `${bot.name} 派活给 ${target.name}：${taskText
                .replace(/[#>*`\s]+/g, ' ')
                .trim()
                .slice(0, 44)}`;
              appDb.db
                .prepare(
                  'UPDATE chat_channels SET last_message_preview = ?, last_message_at = ?, updated_at = ? WHERE id = ?'
                )
                .run(dispatchPreview, dispatchNow, dispatchNow, targetChannelId);
            }
            emit('workspace_updated', {
              scopes: autoEnabled ? ['bots', 'channels'] : ['channels'],
              action: 'delegate_dispatched',
              botId: target.id,
              channelId: targetChannelId
            });

            const subStart = Date.now();
            const subSessionId = newId('sub');
            const stepId = newId('dstep');
            const taskTitle = deriveDelegationTaskTitle(taskText, target.name);
            const scopeInfo = resolveDelegationScopeFromSessionKey(rootSourceType, sessionId);
            const doneMeansText = String(params.doneMeans || '').trim();
            recordDelegationStepStart(appDb, {
              stepId,
              tenantId: user.tenantId,
              userId: user.id,
              scopeType: scopeInfo.scopeType,
              scopeId: scopeInfo.scopeId,
              parentRunId,
              targetBot: target.slug,
              targetBotId: target.id,
              targetBotName: target.name,
              avatarStyle: target.avatarStyle,
              taskPrompt: taskText,
              taskTitle,
              doneMeans: doneMeansText,
              projectId: targetProjectId,
              targetChannelId: targetChannelId || null,
              targetChannelName: targetChannelName || null,
              modelTier: resolvedModelTier,
              compactReturn: params.compactReturn
            });
            emit('delegate_start', {
              stepId,
              botId: target.id,
              targetBot: target.slug,
              botName: target.name,
              avatarStyle: target.avatarStyle,
              task: taskText.slice(0, 140),
              taskTitle,
              channelId: targetChannelId,
              channelName: targetChannelName
            });

            const subContextParts: string[] = [
              `## 委派任务上下文\n你正在执行由空间总管「${bot.name}」代用户派发的任务${
                targetChannelKind === 'group' ? `（协作群「${targetChannelName}」）` : ''
              }。请聚焦本岗位专业执行，产出完整可直接交付的成果与项目文件。` +
                (isInteractiveRoot
                  ? '\n如果遇到简报中未明确、且会直接影响成品方向的关键专业前提，可调用 ask_clarification 发起结构化确认（卡片会自动呈现在 Telo Bot 对话中，用户确认后你会立刻继续推进）；若简报已给出明确前提则直接执行，不要重复发问。'
                  : '\n当前处于非交互式外部消息/定时通道，如信息不完整请基于合理默认假设直接推进并在文中标明【待补充】。')
            ];
            if (doneMeansText) {
              subContextParts.push(`## 总管验收标准（done-means，完工前必须逐项自检满足）\n${doneMeansText}`);
            }
            if (liveProjectFilesContext) {
              subContextParts.push(liveProjectFilesContext);
            }
            if (turnAttachmentContext) {
              subContextParts.push(turnAttachmentContext);
            }
            if (priorChannelContext) {
              subContextParts.push(priorChannelContext);
            }
            if (turnConfirmedClarities.length > 0) {
              const clarityLines = turnConfirmedClarities
                .map((c) => `- 【${c.botName} 已向用户确认 · ${c.title}】：${c.summary}`)
                .join('\n');
              subContextParts.push(
                `## 本轮用户已确认口径（严禁再次弹窗向用户重复询问相同或已覆盖问题）\n${clarityLines}`
              );
            }

            let subTokensBooked = false;
            try {
              const subOutcome = await runSessionTurn({
                user,
                sessionId: subSessionId,
                projectId: targetProjectId,
                selectedExpertId: null,
                selectedKbIds: targetKbIds,
                mode,
                permission: isInteractiveRoot ? permission : permission === 'ask' ? 'accept-edits' : permission,
                modelId: targetModel,
                thinkingLevel: targetThinking,
                history: [],
                userContent: taskText,
                emit: (evName, evData) => {
                  if (
                    evName === 'project_files_changed' ||
                    evName === 'workspace_updated' ||
                    evName === 'browser_updated' ||
                    evName === 'clarity_required' ||
                    evName === 'clarity_resolved' ||
                    evName === 'approval_required' ||
                    evName === 'approval_resolved'
                  ) {
                    emit(evName, evData);
                  }
                  if (evName === 'tool_start') {
                    const stepLabel = String((evData as { summary?: string })?.summary || '执行工具中…');
                    emit('delegate_progress', {
                      botId: target!.id,
                      botName: target!.name,
                      channelId: targetChannelId,
                      step: stepLabel
                    });
                  } else if (evName === 'clarity_required') {
                    emit('delegate_progress', {
                      botId: target!.id,
                      botName: target!.name,
                      channelId: targetChannelId,
                      step: '等待你在下方澄清卡片中确认…'
                    });
                  } else if (evName === 'clarity_resolved') {
                    emit('delegate_progress', {
                      botId: target!.id,
                      botName: target!.name,
                      channelId: targetChannelId,
                      step: '已收到确认，继续执行中…'
                    });
                  } else if (evName === 'approval_required') {
                    emit('delegate_progress', {
                      botId: target!.id,
                      botName: target!.name,
                      channelId: targetChannelId,
                      step: '等待你确认操作权限…'
                    });
                  } else if (evName === 'approval_resolved') {
                    emit('delegate_progress', {
                      botId: target!.id,
                      botName: target!.name,
                      channelId: targetChannelId,
                      step: '已收到权限确认，继续执行中…'
                    });
                  }
                },
                bot: target,
                sourceType: 'delegate',
                rootSourceType,
                channelId: targetChannelId || null,
                sourceTitle: `${bot.name} → ${target.name}`,
                extraContextBlock: subContextParts.join('\n\n'),
                delegateDepth: delegateDepth + 1,
                parentSessionId: sessionId,
                parentSignal: signal,
                parentGetAssistantTextLength: getAssistantTextLength,
                onBeforeFinalizeRework: (snapshot) => {
                  const escapedName = target!.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                  const previewClean = snapshot.content
                    .replace(new RegExp(`^(?:(?:\\[${escapedName}\\]|【${escapedName}】)[：:\\s]*)+`), '')
                    .trimStart();
                  const subToolErrors = snapshot.toolEvents.filter((t) => t.status === 'error').length;
                  const wasUserRejected = snapshot.toolEvents.some((t) => t.status === 'rejected');
                  if (signal?.aborted || wasUserRejected) return null;
                  const qaCheck = assessDelegationQuality({
                    targetBot: target!,
                    taskText,
                    doneMeans: doneMeansText,
                    replyContent: previewClean,
                    attachments: snapshot.attachments,
                    validatorReport: snapshot.validatorReport,
                    toolErrorCount: subToolErrors,
                    toolEvents: snapshot.toolEvents
                  });
                  if (qaCheck.passed) return null;
                  guard.recordEvent(`auto_rework:${target!.slug}`);
                  emit('delegate_progress', {
                    botId: target!.id,
                    botName: target!.name,
                    channelId: targetChannelId,
                    step: `自动验收发现 ${qaCheck.issues.length} 处缺项，正在复用上下文直接补修…`
                  });
                  return {
                    reworkPrompt: qaCheck.reworkPrompt,
                    eventTag: `auto_rework:${target!.slug}`,
                    progressStep: `补修中：${qaCheck.issues[0] || '补齐缺项交付物'}`
                  };
                },
                onDelegatedClarityResolved: (note, meta) => {
                  if (!meta.skipped) {
                    guard.resetPhaseBudget('clarity_confirmed');
                    turnConfirmedClarities.push({
                      botName: target!.name,
                      title: meta.title,
                      summary: meta.compactSummary
                    });
                    if (targetProjectId) {
                      try {
                        upsertProjectContextEntries(appDb, user.tenantId, user.id, targetProjectId, {
                          section: 'premises',
                          entries: [`${meta.title}：${meta.compactSummary}`],
                          updaterName: target!.name,
                          sourceType: artifactSourceMeta.sourceType,
                          sourceId: artifactSourceMeta.sourceId,
                          sourceTitle: artifactSourceMeta.sourceTitle
                        });
                        emit('project_files_changed', { projectId: targetProjectId, fileName: 'project-context.md' });
                      } catch {
                        // non-fatal best-effort sync
                      }
                    }
                  }
                  onClarityResolvedTextNote?.(note);
                  if (targetChannelId && !isSameParentChannel) {
                    const noteAt = new Date().toISOString();
                    appDb.db
                      .prepare(
                        `INSERT INTO channel_messages (
                          id, tenant_id, user_id, channel_id, parent_message_id,
                          sender_type, sender_name, sender_bot_id, sender_avatar_style, sender_avatar_text,
                          content, created_at
                        ) VALUES (?, ?, ?, ?, NULL, 'system', '系统', NULL, 'bot-blue', '确', ?, ?)`
                      )
                      .run(
                        newId('cmsg'),
                        user.tenantId,
                        user.id,
                        targetChannelId,
                        meta.skipped
                          ? `用户在 ${bot.name} 对话中跳过了「${meta.title}」确认，由 ${target!.name} 按默认方案继续推进。`
                          : `用户在 ${bot.name} 对话中已确认「${meta.title}」：${meta.compactSummary}`,
                        noteAt
                      );
                  }
                }
              });

              const finalSubOutcome = subOutcome;
              const subPromptTokens = Math.max(0, Math.floor(Number(finalSubOutcome.tokenStats?.promptTokens || 0)));
              const subCompletionTokens = Math.max(0, Math.floor(Number(finalSubOutcome.tokenStats?.completionTokens || 0)));
              if (subPromptTokens + subCompletionTokens > 0) {
                settleTokenQuotaReservation(appDb, pendingSubReservationId, {
                  tenantId: user.tenantId,
                  userId: user.id,
                  deptId: user.deptId ?? null,
                  majorId: user.majorId ?? null,
                  runId: finalSubOutcome.runId || null,
                  source: 'delegate_subrun',
                  model: finalSubOutcome.model || targetModel,
                  promptTokens: subPromptTokens,
                  completionTokens: subCompletionTokens
                });
                pendingSubReservationId = undefined;
                subTokensBooked = true;
              }
              if (finalSubOutcome.errorCode || finalSubOutcome.errorMessage) {
                throw new Error(finalSubOutcome.errorMessage || `委派执行未完成（${finalSubOutcome.errorCode}）`);
              }
              const reworkCount = finalSubOutcome.reworkCount || 0;
              const cleanSubContent = finalSubOutcome.content
                .replace(
                  new RegExp(`^(?:(?:\\[${target.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]|【${target.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}】)[：:\\s]*)+`),
                  ''
                )
                .trimStart();

              const durationMs = Date.now() - subStart;

              // Persist specialist's real execution message & deliverables into its DM / expert group channel
              if (targetChannelId && !isSameParentChannel) {
                const replyNow = new Date().toISOString();
                appDb.db
                  .prepare(
                    `INSERT INTO channel_messages (
                      id, tenant_id, user_id, channel_id, parent_message_id,
                      sender_type, sender_name, sender_bot_id, sender_avatar_style, sender_avatar_text,
                      content, thinking, model, duration_ms, tool_events_json,
                      delegate_traces_json, attachments_json, token_stats_json, wiki_notices_json, run_id, task_session_id, created_at
                    ) VALUES (?, ?, ?, ?, NULL, 'bot', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, '[]', ?, NULL, ?)`
                  )
                  .run(
                    newId('cmsg'),
                    user.tenantId,
                    user.id,
                    targetChannelId,
                    target.name,
                    target.id,
                    target.avatarStyle,
                    target.avatarText,
                    cleanSubContent || '',
                    finalSubOutcome.thinking || '',
                    finalSubOutcome.model || '',
                    durationMs,
                    JSON.stringify(finalSubOutcome.toolEvents),
                    JSON.stringify(finalSubOutcome.attachments),
                    JSON.stringify(finalSubOutcome.tokenStats),
                    finalSubOutcome.runId,
                    replyNow
                  );
                const replyPreview = `${target.name}：${cleanSubContent
                  .replace(/[#>*`\s]+/g, ' ')
                  .trim()
                  .slice(0, 48)}`;
                const nextGroupSummary =
                  targetChannelKind === 'group'
                    ? `${targetGroupSummary ? `${targetGroupSummary.slice(-600)}\n` : ''}- [${target.name}] ${cleanSubContent
                        .replace(/\s+/g, ' ')
                        .trim()
                        .slice(0, 140)}${
                        finalSubOutcome.attachments.length > 0
                          ? `（产出：${finalSubOutcome.attachments.map((a) => a.name).join('、')}）`
                          : ''
                      }`
                    : targetGroupSummary;
                appDb.db
                  .prepare(
                    `UPDATE chat_channels
                     SET last_message_preview = ?, last_message_at = ?, group_summary = ?, updated_at = ?
                     WHERE id = ?`
                  )
                  .run(replyPreview, replyNow, nextGroupSummary, replyNow, targetChannelId);
                emit('workspace_updated', {
                  scopes: ['channels'],
                  action: 'delegate_completed',
                  botId: target.id,
                  channelId: targetChannelId
                });
              }

              const compactSummary = cleanSubContent
                .replace(/\*\*(.+?)\*\*/g, '$1')
                .replace(/`([^`]+)`/g, '$1')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 180);

              finishDelegationStep(appDb, stepId, {
                status: 'completed',
                durationMs,
                compactSummary,
                attachments: finalSubOutcome.attachments,
                retryable: false
              });

              const trace: DelegateTraceItemDTO = {
                runId: finalSubOutcome.runId,
                stepId,
                botId: target.id,
                targetBot: target.slug,
                botName: target.name,
                avatarStyle: target.avatarStyle,
                task: taskText.slice(0, 140),
                taskTitle,
                status: 'done',
                durationMs,
                summary: compactSummary,
                compactSummary,
                retryable: false,
                retryCount: 0,
                validatorStatus: reworkCount > 0
                  ? 'repaired'
                  : finalSubOutcome.validatorReport
                    ? finalSubOutcome.validatorReport.includes('通过')
                      ? 'passed'
                      : 'warn'
                    : 'none',
                ...(reworkCount > 0 ? { reworkCount } : {}),
                channelId: targetChannelId || undefined,
                channelName: targetChannelName || undefined
              };
              delegateTraces.push(trace);
              for (const att of finalSubOutcome.attachments) {
                upsertAttachment(att);
              }
              if (finalSubOutcome.attachments.length > 0) {
                const prevEntry = deliveredByBotId.get(target.id);
                const mergedFiles = Array.from(
                  new Set([...(prevEntry?.files || []), ...finalSubOutcome.attachments.map((a) => a.name)])
                );
                const mergedExts = new Set<string>(prevEntry?.exts || []);
                for (const fname of mergedFiles) {
                  const extM = fname.toLowerCase().match(/\.([a-z0-9]+)$/);
                  if (extM) mergedExts.add(extM[1]!);
                }
                deliveredByBotId.set(target.id, {
                  files: mergedFiles,
                  exts: mergedExts,
                  summary: trace.summary
                });
              }
              emit('delegate_end', trace);
              guard.recordEvent(`已委派：${target.name}${reworkCount > 0 ? '（自动补修通过）' : ''}`);

              const digest = buildCompactDelegationDigest({
                botName: target.name,
                content: cleanSubContent,
                attachments: finalSubOutcome.attachments,
                validatorReport: finalSubOutcome.validatorReport,
                reworkCount,
                channelId: targetChannelId || undefined,
                channelName: targetChannelName || undefined,
                channelKind: targetChannelKind,
                durationMs,
                modelUsed: finalSubOutcome.model || targetModel,
                modelTier: resolvedModelTier,
                compact: params.compactReturn
              });
              return {
                content: [{ type: 'text', text: digest.text }],
                details: {
                  trace,
                  channelId: targetChannelId,
                  channelName: targetChannelName,
                  reworkCount,
                  modelUsed: finalSubOutcome.model || targetModel,
                  modelTier: resolvedModelTier,
                  compactReturned: digest.compacted
                }
              };
            } catch (err) {
              if (!subTokensBooked) {
                const partial = getPartialTokenStatsFromError(err);
                if (partial && partial.promptTokens + partial.completionTokens > 0) {
                  settleTokenQuotaReservation(appDb, pendingSubReservationId, {
                    tenantId: user.tenantId,
                    userId: user.id,
                    deptId: user.deptId ?? null,
                    majorId: user.majorId ?? null,
                    runId: partial.runId || null,
                    source: 'delegate_subrun',
                    model: partial.model || targetModel,
                    promptTokens: partial.promptTokens,
                    completionTokens: partial.completionTokens
                  });
                  pendingSubReservationId = undefined;
                  subTokensBooked = true;
                }
              }
              const durationMs = Date.now() - subStart;
              const errMsg = err instanceof Error ? err.message : String(err);
              if (targetChannelId && !isSameParentChannel) {
                const errNow = new Date().toISOString();
                appDb.db
                  .prepare(
                    `INSERT INTO channel_messages (
                      id, tenant_id, user_id, channel_id, parent_message_id,
                      sender_type, sender_name, sender_bot_id, sender_avatar_style, sender_avatar_text,
                      content, created_at
                    ) VALUES (?, ?, ?, ?, NULL, 'system', '系统', NULL, 'bot-blue', '警', ?, ?)`
                  )
                  .run(
                    newId('cmsg'),
                    user.tenantId,
                    user.id,
                    targetChannelId,
                    `${target.name} 执行本次委派任务时遇到异常：${errMsg}`,
                    errNow
                  );
                appDb.db
                  .prepare(
                    'UPDATE chat_channels SET last_message_preview = ?, last_message_at = ?, updated_at = ? WHERE id = ?'
                  )
                  .run(`${target.name} 执行遇到异常`, errNow, errNow, targetChannelId);
                emit('workspace_updated', { scopes: ['channels'], action: 'delegate_failed', channelId: targetChannelId });
              }
              finishDelegationStep(appDb, stepId, {
                status: 'failed',
                durationMs,
                error: errMsg,
                retryable: true
              });
              const trace: DelegateTraceItemDTO = {
                runId: newId('run'),
                stepId,
                botId: target.id,
                targetBot: target.slug,
                botName: target.name,
                avatarStyle: target.avatarStyle,
                task: taskText.slice(0, 140),
                taskTitle,
                status: 'error',
                durationMs,
                summary: errMsg,
                error: errMsg,
                retryable: true,
                retryCount: 0,
                channelId: targetChannelId || undefined,
                channelName: targetChannelName || undefined
              };
              delegateTraces.push(trace);
              emit('delegate_end', trace);
              return {
                content: [{ type: 'text', text: `委派给 ${target.name} 执行失败（步骤 ID: ${stepId}，支持在界面点击「仅重试这一步」单独重跑）：${errMsg}` }],
                details: { trace, stepId, retryable: true, channelId: targetChannelId },
                isError: true
              };
            }
            } finally {
              if (pendingSubReservationId) {
                releaseTokenQuotaReservation(appDb, pendingSubReservationId);
                pendingSubReservationId = undefined;
              }
            }
              })
            );
          }
        });
      }
    }


    return tools;
  }
};
