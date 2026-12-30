import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { KbToolCitationDTO } from '@teachcub/shared';
import { getTenantGovernance } from '../admin.js';
import { isSkillAllowedForBot, upsertBotNoteForUser } from '../bot-intelligence.js';
import { getSkillDetailForUser, listSkillsForUser, readSkillReferenceForUser } from '../catalog.js';
import {
  formatExpandedKbHitsForPrompt,
  listAccessibleKbIdsForUser,
  readKbFileSectionForUser,
  searchKnowledgeBasesForUser
} from '../kb.js';
import {
  executeAgentCampusOntologyQuery,
  listAuthorizedOntologyKbIds
} from '../ontology/index.js';
import { upsertProjectContextEntries, type ProjectContextSectionKey } from '../project-context.js';
import type { WorkspaceToolContext, WorkspaceToolModule } from './types.js';

export const knowledgeToolsModule: WorkspaceToolModule = {
  name: 'knowledge-tools',
  build(ctx: WorkspaceToolContext): AgentTool<any>[] {
    const {
      appDb,
      user,
      projectId,
      selectedKbIds,
      emit,
      bot,
      mode,
      guard,
      allowTool,
      artifactSourceMeta,
      onBotNoteSaved,
      onSkillUsed
    } = ctx;
    const tools: AgentTool<any>[] = [];

    // Shared Project Context Card Tool (project-context.md) — available to all Bots in a project workspace
    if (projectId && mode !== 'plan') {
      tools.push({
        name: 'update_project_context',
        label: '更新项目口径卡',
        description:
          '将本项目已确认口径、核心数字与红线、基线文件索引或关键拍板写入共享 `project-context.md`，所有进入该项目的助手自动共享，避免跨助手口径打架。',
        parameters: {
          type: 'object',
          properties: {
            section: {
              type: 'string',
              enum: ['premises', 'numbers', 'baselines', 'decisions'],
              description:
                '分组：premises=已确认口径，numbers=核心数字与红线，baselines=基线文件索引，decisions=关键拍板记录'
            },
            entries: {
              type: 'array',
              items: { type: 'string' },
              description: '要追加或更新的简明条目列表（每条 1 句话，写清事实或数字）'
            },
            replace: {
              type: 'boolean',
              description: '可选：true 时替换该分组全部旧条目，默认 false 增量合并去重'
            }
          },
          required: ['section', 'entries'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: { section: ProjectContextSectionKey; entries: string[]; replace?: boolean }
        ) => {
          const updated = upsertProjectContextEntries(appDb, user.tenantId, user.id, projectId, {
            section: params.section,
            entries: params.entries,
            replace: Boolean(params.replace),
            updaterName: bot?.name || user.displayName || user.username,
            sourceType: artifactSourceMeta.sourceType,
            sourceId: artifactSourceMeta.sourceId,
            sourceTitle: artifactSourceMeta.sourceTitle
          });
          emit('project_files_changed', { projectId, fileName: updated.file.name });
          return {
            content: [
              {
                type: 'text',
                text: `已更新项目共享口径卡（${updated.file.name}），本轮新增 ${updated.addedCount} 条，同项目其他助手将自动共享。`
              }
            ],
            details: { fileId: updated.file.id, fileName: updated.file.name, addedCount: updated.addedCount }
          };
        }
      });
    }

    // Per-Bot persistent notes tool (rules / lessons / confirmed background)
    if (bot && allowTool('save_bot_note')) {
      tools.push({
        name: 'save_bot_note',
        label: '记录岗位备忘',
        description:
          '将用户立下的工作规矩（kind: "rule"）、本轮踩坑教训（kind: "lesson"）或已确认长期业务背景（kind: "background"，如省份/学校/学分口径）写入本助手专属岗位备忘，后续每次开工自动带入且不再重复追问。',
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['rule', 'lesson', 'background'],
              description: '备忘类型：rule（工作规矩）/ lesson（踩坑教训）/ background（已确认长期背景）'
            },
            content: {
              type: 'string',
              description: '精炼、具体、下次可直接执行的单条内容（如「查省市政策细则前必须先问清省份、年份与学段」）'
            },
            sourceQuote: {
              type: 'string',
              description: '可选：用户原话摘录，用于溯源核对'
            }
          },
          required: ['kind', 'content'],
          additionalProperties: false
        },
        execute: async (_id, params: { kind: 'rule' | 'lesson' | 'background'; content: string; sourceQuote?: string }) => {
          try {
            const saved = upsertBotNoteForUser(appDb, user.tenantId, user.id, bot.id, {
              kind: params.kind,
              content: params.content,
              sourceQuote: params.sourceQuote
            });
            onBotNoteSaved?.();
            emit('workspace_updated', {
              scopes: ['bots'],
              action: 'bot_note_saved',
              botId: bot.id,
              noteId: saved.note.id
            });
            const kindLabel =
              saved.note.kind === 'rule' ? '工作规矩' : saved.note.kind === 'lesson' ? '踩坑教训' : '长期背景';
            return {
              content: [
                {
                  type: 'text',
                  text: `已将这条${kindLabel}写入「${bot.name}」的岗位备忘：${saved.note.content}（后续开工自动生效）`
                }
              ],
              details: { note: saved.note, created: saved.created }
            };
          } catch (err) {
            return {
              content: [{ type: 'text', text: err instanceof Error ? err.message : '保存岗位备忘失败' }],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    const accessibleKbIds =
      selectedKbIds.length > 0 ? selectedKbIds : listAccessibleKbIdsForUser(appDb, user.tenantId, user.id);

    if (accessibleKbIds.length > 0 && allowTool('search_knowledge_base')) {
      const scopedMode = selectedKbIds.length > 0;
      tools.push({
        name: 'search_knowledge_base',
        label: '检索知识库',
        description: scopedMode
          ? '仅在当前已勾选且有权限的知识库中检索相关段落，返回带来源出处的原文摘录（命中片段过短时会自动衔接邻段；需看完整长章节请配合 read_knowledge_base_file）。'
          : '在当前用户有权限访问的知识库中检索相关原文段落，返回带来源出处的摘录（需看完整长章节请配合 read_knowledge_base_file）。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索关键词或问题' }
          },
          required: ['query'],
          additionalProperties: false
        },
        execute: async (_id, params: { query: string }) => {
          const hits = await searchKnowledgeBasesForUser(
            appDb,
            user.tenantId,
            user.id,
            accessibleKbIds,
            String(params.query || ''),
            6
          );
          if (hits.length === 0) {
            const listing = readKbFileSectionForUser(appDb, user.tenantId, user.id, accessibleKbIds, {});
            const fileListText =
              listing.availableFiles && listing.availableFiles.length > 0
                ? `\n当前可用知识库文档（可直接调用 read_knowledge_base_file 按文档名精读）：\n${listing.availableFiles
                    .slice(0, 12)
                    .map((f) => `- ${f.kbName} / ${f.fileName}（共 ${f.chunkCount} 段）`)
                    .join('\n')}`
                : '';
            return {
              content: [{ type: 'text', text: `在知识库中未检索到直接相关的原文片段（原文没有提及）。${fileListText}` }],
              details: { hits: [], citations: [] }
            };
          }
          const formatted = formatExpandedKbHitsForPrompt(appDb, user.tenantId, hits, {
            expandNeighbors: true,
            maxPerBlockChars: 1750
          });
          const citations: KbToolCitationDTO[] = hits.map((h) => ({
            kbId: h.kbId,
            kbName: h.kbName,
            fileId: h.fileId,
            fileName: h.fileName,
            chunkIndex: h.chunkIndex,
            snippet: h.snippet.slice(0, 220)
          }));
          return {
            content: [{ type: 'text', text: guard.truncateToolText(formatted) }],
            details: { hits, citations }
          };
        }
      });
    }

    if (
      accessibleKbIds.length > 0 &&
      (allowTool('read_knowledge_base_file') || allowTool('search_knowledge_base'))
    ) {
      tools.push({
        name: 'read_knowledge_base_file',
        label: '精读知识库原文',
        description:
          '连续读取知识库中某份文档的指定段落范围或指定章节关键词周边完整内容（自动去重拼接，避免长列表/培养规格/制度条文被截断）。如不确定精确文件名，可先省略 fileName 获取可用文档列表。',
        parameters: {
          type: 'object',
          properties: {
            fileName: { type: 'string', description: '知识库文档名（支持模糊或不含扩展名匹配）' },
            fileId: { type: 'string', description: '可选，文档 ID' },
            query: {
              type: 'string',
              description: '可选，文档内章节标题或关键词（如「培养规格」「课程设置」），自动定位并连续读取该章节完整内容'
            },
            startChunk: { type: 'number', description: '可选，起始片段号（从 1 开始）' },
            endChunk: { type: 'number', description: '可选，结束片段号（单次最多连续读 20 段）' }
          },
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            fileName?: string;
            fileId?: string;
            query?: string;
            startChunk?: number;
            endChunk?: number;
          }
        ) => {
          const readRes = readKbFileSectionForUser(appDb, user.tenantId, user.id, accessibleKbIds, {
            fileName: params.fileName,
            fileId: params.fileId,
            query: params.query,
            startChunk: params.startChunk,
            endChunk: params.endChunk,
            maxChars: 8800
          });
          if (!readRes.found) {
            const avail =
              readRes.availableFiles && readRes.availableFiles.length > 0
                ? `\n当前可用知识库文档：\n${readRes.availableFiles
                    .slice(0, 20)
                    .map((f) => `- ${f.kbName} / ${f.fileName}（共 ${f.chunkCount} 段，fileId: ${f.fileId}）`)
                    .join('\n')}`
                : '';
            return {
              content: [{ type: 'text', text: `${readRes.reason || '未找到目标知识库文档'}${avail}` }],
              details: { found: false, citations: [] }
            };
          }
          const rangeLabel =
            readRes.startChunk === readRes.endChunk
              ? `#片段${readRes.startChunk}`
              : `#片段${readRes.startChunk}-${readRes.endChunk}`;
          const moreHint = readRes.hasMore
            ? `\n\n（后续还有内容，如需继续阅读请传 startChunk=${readRes.nextStartChunk}）`
            : '\n\n（已读至该文档末尾）';
          const text = `[出处：${readRes.kbName} / ${readRes.fileName} ${rangeLabel}]（连续精读第 ${readRes.startChunk}-${readRes.endChunk} 段 / 共 ${readRes.totalChunks} 段）\n${readRes.content}${moreHint}`;
          const citations: KbToolCitationDTO[] =
            readRes.kbId && readRes.fileId && readRes.fileName
              ? [
                  {
                    kbId: readRes.kbId,
                    kbName: readRes.kbName || '知识库',
                    fileId: readRes.fileId,
                    fileName: readRes.fileName,
                    chunkIndex: readRes.startChunk || 1,
                    snippet: readRes.snippet
                  }
                ]
              : [];
          return {
            content: [{ type: 'text', text: guard.truncateToolText(text, 18_000) }],
            details: {
              found: true,
              fileId: readRes.fileId,
              fileName: readRes.fileName,
              startChunk: readRes.startChunk,
              endChunk: readRes.endChunk,
              totalChunks: readRes.totalChunks,
              citations
            }
          };
        }
      });
    }

    // Progressive Skill Loading Tool
    // Built-in Read-Only Campus Ontology & Semantic Layer Query Tool (permission-scoped + Docker gateway aware)
    if (
      (allowTool('query_campus_ontology') || allowTool('search_knowledge_base')) &&
      listAuthorizedOntologyKbIds(appDb, user).length > 0
    ) {
      tools.push({
        name: 'query_campus_ontology',
        label: '查询专业本体与口径',
        description:
          '按当前用户专业权限查询山科职本专业本体知识库：获取已审定业务术语与计算公式（action="semantics"）、实体与业务关系网（action="entities"）、具体概念全量实例表如全部专业课程/标杆院校/国家职业（action="instances"，配 conceptKey）或专业总览（action="overview"）。严禁越权查询未授权专业。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['overview', 'semantics', 'entities', 'instances'],
              description: '查询模式：overview=专业总览，semantics=语义术语与计算口径，entities=本体对象关系，instances=某概念全量明细表'
            },
            query: { type: 'string', description: '可选，按关键词筛选术语、实体或实例' },
            conceptKey: {
              type: 'string',
              description: '仅 action="instances" 时使用，如「专业课程」「标杆院校」「国家职业」「职业岗位」「培养规范」「公共基础课程」'
            },
            majorCode: { type: 'string', description: '可选，指定专业代码（如 280402），须在当前用户授权范围内' },
            limit: { type: 'number', description: '可选，返回最大条数（1-30）' }
          },
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            action?: 'overview' | 'semantics' | 'entities' | 'instances';
            query?: string;
            conceptKey?: string;
            majorCode?: string;
            limit?: number;
          }
        ) => {
          const text = await executeAgentCampusOntologyQuery(appDb, user, params || {});
          return {
            content: [{ type: 'text', text: guard.truncateToolText(text) }],
            details: { action: params?.action || 'overview', conceptKey: params?.conceptKey || null }
          };
        }
      });
    }

    if (allowTool('load_skill_guide')) {
      tools.push({
        name: 'load_skill_guide',
        label: '读取技能作业规程',
        description: '按需读取某项已启用技能的完整作业规程与质量红线（SKILL.md）。',
        parameters: {
          type: 'object',
          properties: {
            skillId: { type: 'string', description: '技能标识（如 docx、humanizer-chinese、grill-me）' }
          },
          required: ['skillId'],
          additionalProperties: false
        },
        execute: async (_id, params: { skillId: string }) => {
          const detail = getSkillDetailForUser(appDb, user.tenantId, user.id, String(params.skillId || ''));
          const govDisabled =
            user.role === 'admin'
              ? null
              : new Set(getTenantGovernance(appDb, user.tenantId).disabledSkillIds);
          if (!detail || !detail.skill.enabled || (govDisabled && govDisabled.has(detail.skill.id))) {
            return {
              content: [{ type: 'text', text: `未找到或已停用技能规范：${params.skillId}` }],
              details: {},
              isError: true
            };
          }
          if (bot && !isSkillAllowedForBot(bot, detail.skill.slug)) {
            return {
              content: [
                {
                  type: 'text',
                  text: `当前助手已禁用未选技能「${detail.skill.label} (${detail.skill.slug})」，仅可使用其「技能」栏中已勾选的技能。`
                }
              ],
              details: { blockedByPolicy: true, skillId: detail.skill.id },
              isError: true
            };
          }
          const refsNote =
            detail.references && detail.references.length > 0
              ? `\n\n---\n可用配套参考模板（按需调用 \`read_skill_reference(skillId="${detail.skill.slug}", refPath="...")\` 读取）：\n${detail.references.map((r) => `- ${r}`).join('\n')}`
              : '';
          onSkillUsed?.(detail.skill.slug, 'tool_load');
          return {
            content: [{ type: 'text', text: guard.truncateToolText(`${detail.skillMd}${refsNote}`, 32_000) }],
            details: { skillId: detail.skill.id, references: detail.references || [] }
          };
        }
      });

      // Layer 3 Progressive Disclosure: On-demand Skill Reference Reader
      tools.push({
        name: 'read_skill_reference',
        label: '读取技能参考模板',
        description:
          '按需读取某项已启用技能 references/ 目录下的具体参考模板、范例或细则文档（仅在执行到对应步骤需要时读取）。',
        parameters: {
          type: 'object',
          properties: {
            skillId: { type: 'string', description: '技能标识（如 talent-plan、official-writing、humanizer-chinese）' },
            refPath: { type: 'string', description: '参考资料相对路径（如 培养方案编制.md、templates/公文成稿模板.md、模式清单.md）' }
          },
          required: ['skillId', 'refPath'],
          additionalProperties: false
        },
        execute: async (_id, params: { skillId: string; refPath: string }) => {
          const readRes = readSkillReferenceForUser(
            appDb,
            user.tenantId,
            user.id,
            String(params.skillId || ''),
            String(params.refPath || '')
          );
          const govDisabled =
            user.role === 'admin'
              ? null
              : new Set(getTenantGovernance(appDb, user.tenantId).disabledSkillIds);
          if (
            !readRes.ok ||
            !readRes.skill.enabled ||
            (govDisabled && govDisabled.has(readRes.skill.id))
          ) {
            return {
              content: [{ type: 'text', text: !readRes.ok ? readRes.error : `该技能已停用：${params.skillId}` }],
              details: { availableReferences: !readRes.ok ? readRes.availableReferences || [] : [] },
              isError: true
            };
          }
          if (bot && !isSkillAllowedForBot(bot, readRes.skill.slug)) {
            return {
              content: [
                {
                  type: 'text',
                  text: `当前助手已禁用未选技能「${readRes.skill.label} (${readRes.skill.slug})」，不可读取其参考模板。`
                }
              ],
              details: { blockedByPolicy: true, skillId: readRes.skill.id },
              isError: true
            };
          }
          onSkillUsed?.(readRes.skill.slug, 'ref_read');
          return {
            content: [{ type: 'text', text: guard.truncateToolText(readRes.content, 32_000) }],
            details: { skillId: readRes.skill.id, refPath: readRes.refPath }
          };
        }
      });
    }

    // Isolated Chat Attachment Reader Tool (lets AI read full text of large context attachments)
    tools.push({
      name: 'read_chat_attachment',
      label: '读取对话附件全文',
      description:
        '按 attachmentId 读取用户在对话中上传的较长附件正文（支持 offset 分段读取，不影响右侧产出文件列表）。',
      parameters: {
        type: 'object',
        properties: {
          attachmentId: { type: 'string', description: '用户消息中标注的 attachmentId（例如 att_xxx）' },
          offset: { type: 'number', description: '起始字符偏移量，默认 0' },
          limit: { type: 'number', description: '单次读取字符数上限，默认 12000，最大 24000' }
        },
        required: ['attachmentId']
      } as any,
      execute: async (_id, params: { attachmentId: string; offset?: number; limit?: number }) => {
        const row = appDb.db
          .prepare(
            'SELECT id, name, ext, size_bytes, extracted_text FROM chat_attachments WHERE id = ? AND tenant_id = ? AND user_id = ?'
          )
          .get(String(params.attachmentId || ''), user.tenantId, user.id) as
          | { id: string; name: string; ext: string; size_bytes: number; extracted_text: string }
          | undefined;
        if (!row) {
          return {
            content: [{ type: 'text', text: `未找到该对话附件：${params.attachmentId}` }],
            details: {},
            isError: true
          };
        }
        const text = row.extracted_text || '';
        const offset = Math.max(0, Math.floor(Number(params.offset || 0)));
        const limit = Math.min(24000, Math.max(500, Math.floor(Number(params.limit || 12000))));
        const slice = text.slice(offset, offset + limit);
        const header = `附件「${row.name}」（共 ${text.length} 字，当前 ${offset}–${offset + slice.length}）：\n\n`;
        return {
          content: [{ type: 'text', text: guard.truncateToolText(header + (slice || '（无更多内容）'), 26_000) }],
          details: { attachmentId: row.id, totalLength: text.length }
        };
      }
    });


    return tools;
  }
};
