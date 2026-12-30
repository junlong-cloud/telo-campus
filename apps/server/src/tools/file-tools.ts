import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { runRoleValidatorScript } from '../catalog.js';
import {
  canUserIdAccessProject,
  canUserIdManageProject,
  getProjectMountedLocalPath,
  getProjectWorkspaceDir,
  listProjectFilesForUser,
  readProjectFileReadableTextForUser,
  readProjectTextFileForUser,
  renameProjectFileForUser,
  resolveExistingProjectFilePathForUser,
  upsertProjectFileForUser
} from '../files.js';
import { guardBinaryValidatorInput } from '../harness/index.js';
import { classifyLocalCommand, executeLocalCommand, isLocalShellEnabled } from '../local-shell.js';
import {
  detectPythonRuntime,
  runProjectScriptForUser,
  snapshotProjectDirFiles,
  syncChangedProjectDirFiles
} from '../project-sandbox.js';
import type { WorkspaceToolContext, WorkspaceToolModule } from './types.js';

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(escaped, 'i');
}

function getSyncedProjectFileName(
  fileName: string,
  appDb: WorkspaceToolContext['appDb'],
  tenantId: string,
  userId: string,
  projectId: string
): string | null {
  const found = listProjectFilesForUser(appDb, tenantId, userId, projectId).find((f) => f.name === fileName);
  return found ? found.name : null;
}

export const fileToolsModule: WorkspaceToolModule = {
  name: 'file-tools',
  build(ctx: WorkspaceToolContext): AgentTool<any>[] {
    const {
      appDb,
      user,
      projectId,
      emit,
      bot,
      mode,
      guard,
      spillStore,
      allowTool,
      attachments,
      upsertAttachment,
      artifactSourceMeta,
      pluginToolNames
    } = ctx;
    const tools: AgentTool<any>[] = [];

    // v0.20.1 Universal Read-Only Spill Lookup Tool (available with OR without a project!)
    if (spillStore && allowTool('read_tool_spill')) {
      tools.push({
        name: 'read_tool_spill',
        label: '回查落盘大结果',
        description:
          '当工具返回超长内容被自动落盘（如 spill_01）时，按编号以关键词检索或按 startLine/endLine 分段精读原始完整文本，无需重复调用外部接口。',
        parameters: {
          type: 'object',
          properties: {
            spillId: { type: 'string', description: '落盘结果编号（如 spill_01）' },
            keyword: { type: 'string', description: '可选：关键词或正则，返回命中行及上下各 1 行上下文' },
            startLine: { type: 'number', description: '可选：起始行号（从 1 开始，未传 keyword 时生效）' },
            endLine: { type: 'number', description: '可选：结束行号（含）' }
          },
          required: ['spillId'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: { spillId: string; keyword?: string; startLine?: number; endLine?: number }
        ) => {
          const res = spillStore.read(params.spillId, {
            keyword: params.keyword,
            startLine: params.startLine,
            endLine: params.endLine
          });
          return {
            content: [{ type: 'text', text: res.text }],
            details: { spillId: params.spillId, matchedLines: res.matchedLines, totalLines: res.totalLines },
            ...(res.ok ? {} : { isError: true })
          };
        }
      });
    }

    if (!projectId) return tools;

    // Pi Native File Tool #1: ls
    if (allowTool('list_project_files')) {
      tools.push({
        name: 'list_project_files',
        label: '查看项目文件列表',
        description: 'Pi 原生 ls：列出当前项目文件夹下的全部文件名称、类型与大小',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => {
          const files = listProjectFilesForUser(appDb, user.tenantId, user.id, projectId);
          const text = files.length
            ? files.map((f) => `- ${f.name} (${f.ext}, ${f.sizeBytes} bytes, 更新于 ${f.updatedAt.slice(0, 16)})`).join('\n')
            : '当前项目文件夹内暂无文件。';
          return { content: [{ type: 'text', text }], details: { count: files.length } };
        }
      });
    }

    // Pi Native File Tool #2: find
    if (allowTool('find_project_files')) {
      tools.push({
        name: 'find_project_files',
        label: '按文件名查找项目文件',
        description: 'Pi 原生 find：按通配符（如 *.md、*教案*）或扩展名查找当前项目内文件。',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: '文件名关键词或通配符，如 *.csv、*培养方案*' }
          },
          required: ['pattern'],
          additionalProperties: false
        },
        execute: async (_id, params: { pattern: string }) => {
          const files = listProjectFilesForUser(appDb, user.tenantId, user.id, projectId);
          const pat = String(params.pattern || '*').trim();
          const re = globToRegExp(pat.includes('*') || pat.includes('?') ? pat : `*${pat}*`);
          const matched = files.filter((f) => re.test(f.name));
          const text = matched.length
            ? matched.map((f) => `- ${f.name} (${f.ext}, ${f.sizeBytes} bytes)`).join('\n')
            : `未找到匹配「${pat}」的项目文件。`;
          return { content: [{ type: 'text', text }], details: { count: matched.length } };
        }
      });
    }

    // Pi Native File Tool #3: read (with startLine / endLine pagination!)
    if (allowTool('read_project_file')) {
      tools.push({
        name: 'read_project_file',
        label: '读取项目文件内容',
        description:
          'Pi 原生 read：读取项目内文本/Markdown/CSV 以及 Word(.docx/.doc)、Excel(.xlsx/.xls)、PPT(.pptx/.ppt)、PDF 文件的可读正文与表格内容，大文件可指定 startLine 与 endLine 分段阅读。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '项目内文件名（如 项目说明.md）' },
            startLine: { type: 'number', description: '可选：起始行号（从 1 开始）' },
            endLine: { type: 'number', description: '可选：结束行号（含）' }
          },
          required: ['name'],
          additionalProperties: false
        },
        execute: async (_id, params: { name: string; startLine?: number; endLine?: number }) => {
          const res = await readProjectFileReadableTextForUser(
            appDb,
            user.tenantId,
            user.id,
            projectId,
            params.name
          );
          if (!res) {
            return {
              content: [{ type: 'text', text: `未找到文件「${params.name}」` }],
              details: {},
              isError: true
            };
          }
          const lines = res.content.split(/\r?\n/);
          const s = Math.max(1, Math.floor(params.startLine || 1));
          const e = Math.min(lines.length, Math.floor(params.endLine || lines.length));
          const sliced =
            params.startLine || params.endLine
              ? lines
                  .slice(s - 1, e)
                  .map((l, idx) => `${s + idx}: ${l}`)
                  .join('\n')
              : res.content;
          const header =
            params.startLine || params.endLine ? `（显示第 ${s}-${e} 行，共 ${lines.length} 行）\n` : '';
          return {
            content: [{ type: 'text', text: guard.truncateToolText(header + sliced, 18_000) }],
            details: { file: res.file, totalLines: lines.length }
          };
        }
      });
    }

    // Pi Native File Tool #4: grep (content search with exact line numbers)
    if (allowTool('search_project_files') && !pluginToolNames.has('search_project_files')) {
      tools.push({
        name: 'search_project_files',
        label: '全文检索项目文件',
        description: 'Pi 原生 grep：按关键词或正则跨文件检索当前项目目录，返回命中的文件名与精确行号。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索关键词或正则表达式' },
            isRegex: { type: 'boolean', description: '是否按正则表达式匹配，默认 false' }
          },
          required: ['query'],
          additionalProperties: false
        },
        execute: async (_id, params: { query: string; isRegex?: boolean }) => {
          const q = String(params.query || '').trim();
          if (!q) {
            return { content: [{ type: 'text', text: '检索关键词不能为空' }], details: {}, isError: true };
          }
          let re: RegExp;
          try {
            re = params.isRegex ? new RegExp(q, 'i') : new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
          } catch {
            return { content: [{ type: 'text', text: `正则表达式无效：${q}` }], details: {}, isError: true };
          }
          const files = listProjectFilesForUser(appDb, user.tenantId, user.id, projectId);
          const hits: string[] = [];
          for (const f of files) {
            if (!['MD', 'TXT', 'CSV', 'JSON', 'YAML', 'YML', 'HTML', 'PY', 'TS', 'JS'].includes(f.ext)) continue;
            const loaded = readProjectTextFileForUser(appDb, user.tenantId, user.id, projectId, f.name);
            if (!loaded) continue;
            const lines = loaded.content.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (re.test(lines[i]!)) {
                hits.push(`${f.name}:${i + 1}: ${lines[i]!.trim().slice(0, 140)}`);
                if (hits.length >= 40) break;
              }
            }
            if (hits.length >= 40) break;
          }
          return {
            content: [
              {
                type: 'text',
                text: hits.length > 0 ? `共命中 ${hits.length} 处：\n${hits.join('\n')}` : `未在项目文件中检索到「${q}」。`
              }
            ],
            details: { hitCount: hits.length }
          };
        }
      });
    }

    // Pi Native File Tool #5: write
    if (allowTool('write_project_file')) {
      tools.push({
        name: 'write_project_file',
        label: '写入项目文件',
        description: 'Pi 原生 write：在当前项目文件夹内新建或覆写文本 / Markdown / CSV 文件（写前自动保存历史快照）。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '目标文件名（仅限当前项目内，如 方案草稿.md）' },
            content: { type: 'string', description: '要写入的完整正文内容' }
          },
          required: ['name', 'content'],
          additionalProperties: false
        },
        execute: async (_id, params: { name: string; content: string }) => {
          if (!canUserIdManageProject(appDb, user.tenantId, user.id, projectId)) {
            return {
              content: [{ type: 'text', text: '无权向他人只读共享项目写入文件，请先复制至自己的项目空间。' }],
              details: {},
              isError: true
            };
          }
          const saved = upsertProjectFileForUser(
            appDb,
            user.tenantId,
            user.id,
            projectId,
            params.name,
            Buffer.from(String(params.content ?? ''), 'utf8'),
            undefined,
            `${bot?.name || 'Telo'} 写入修订`,
            artifactSourceMeta
          );
          upsertAttachment({ fileId: saved.id, projectId, name: saved.name, ext: saved.ext, sizeBytes: saved.sizeBytes });
          emit('project_files_changed', { projectId });
          return {
            content: [{ type: 'text', text: `已写入项目文件「${saved.name}」（${saved.sizeBytes} 字节）` }],
            details: { file: saved }
          };
        }
      });
    }

    // Pi Native File Tool #6: edit (surgical search & replace)
    if (allowTool('edit_project_file')) {
      tools.push({
        name: 'edit_project_file',
        label: '精准局部改稿',
        description: 'Pi 原生 edit：对已有项目文件做精确片段替换，不重写整篇文档（改前自动存快照）。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '项目内文件名' },
            target: { type: 'string', description: '原文中需要替换的精确片段' },
            replacement: { type: 'string', description: '替换后的新片段' }
          },
          required: ['name', 'target', 'replacement'],
          additionalProperties: false
        },
        execute: async (_id, params: { name: string; target: string; replacement: string }) => {
          const res = readProjectTextFileForUser(appDb, user.tenantId, user.id, projectId, params.name);
          if (!res) {
            return { content: [{ type: 'text', text: `未找到文件「${params.name}」` }], details: {}, isError: true };
          }
          if (!params.target || !res.content.includes(params.target)) {
            return {
              content: [{ type: 'text', text: `文件「${params.name}」中未找到精确匹配的原片段，请先用 read_project_file 核对原文。` }],
              details: {},
              isError: true
            };
          }
          const updatedText = res.content.replace(params.target, params.replacement);
          const saved = upsertProjectFileForUser(
            appDb,
            user.tenantId,
            user.id,
            projectId,
            params.name,
            Buffer.from(updatedText, 'utf8'),
            undefined,
            `${bot?.name || 'Telo'} 局部精准改稿`,
            artifactSourceMeta
          );
          upsertAttachment({ fileId: saved.id, projectId, name: saved.name, ext: saved.ext, sizeBytes: saved.sizeBytes });
          emit('project_files_changed', { projectId });
          return {
            content: [{ type: 'text', text: `已完成「${saved.name}」精准局部改稿（已留存改前快照）` }],
            details: { file: saved }
          };
        }
      });
    }

    // Safe Campus Tool: rename (move without silent deletion)
    if (allowTool('rename_project_file')) {
      tools.push({
        name: 'rename_project_file',
        label: '安全重命名文件',
        description: '规范重命名当前项目内的文件（只移不删，绝不丢失原件）。',
        parameters: {
          type: 'object',
          properties: {
            oldName: { type: 'string', description: '原文件名' },
            newName: { type: 'string', description: '新文件名' }
          },
          required: ['oldName', 'newName'],
          additionalProperties: false
        },
        execute: async (_id, params: { oldName: string; newName: string }) => {
          try {
            const moved = renameProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              params.oldName,
              params.newName
            );
            const oldIdx = attachments.findIndex((a) => a.name === params.oldName);
            if (oldIdx >= 0) attachments.splice(oldIdx, 1);
            upsertAttachment({
              fileId: moved.id,
              projectId,
              name: moved.name,
              ext: moved.ext,
              sizeBytes: moved.sizeBytes
            });
            emit('project_files_changed', { projectId });
            return {
              content: [{ type: 'text', text: `已安全重命名：「${params.oldName}」→「${moved.name}」` }],
              details: { file: moved }
            };
          } catch (err) {
            return {
              content: [{ type: 'text', text: err instanceof Error ? err.message : '重命名失败' }],
              details: {},
              isError: true
            };
          }
        }
      });
    }


    if (allowTool('run_role_validator')) {
      tools.push({
        name: 'run_role_validator',
        label: '运行高校校验脚本',
        description:
          '在白名单内运行高校官方离线校验脚本（check_plan / check_provincial_7tables / deck_check / lesson_check / review_check / storyboard_check），核对当前项目目录内文件或目录（职业本科人培校验请为 check_plan 传 extraArgs: ["--profile", "vocational-bachelor"]；省厅 7 表校验用 check_provincial_7tables，支持单份 .xlsx/.csv/.json 或传入 "." 批量扫描项目内省厅导入表；职教微课分镜单防偷懒 8 项硬质检用 storyboard_check 传入 storyboard.json）。',
        parameters: {
          type: 'object',
          properties: {
            validator: {
              type: 'string',
              enum: ['check_plan', 'check_provincial_7tables', 'deck_check', 'lesson_check', 'review_check', 'storyboard_check'],
              description: '要运行的校验脚本名称'
            },
            fileName: {
              type: 'string',
              description: '当前项目目录内的目标文件名；validator 为 check_provincial_7tables 时可传 "." 或子目录名批量校验项目内省厅 7 表'
            },
            extraArgs: {
              type: 'array',
              items: { type: 'string' },
              description: '可选标准参数，如 ["--profile", "vocational-bachelor", "--major-prefix", "0401"] 或 ["--minutes", "90"]'
            }
          },
          required: ['validator', 'fileName'],
          additionalProperties: false
        },
        execute: async (_id, params: { validator: string; fileName: string; extraArgs?: string[] }) => {
          const rawTarget = String(params.fileName || '').trim();
          let filePath: string | null = null;
          if (
            params.validator === 'check_provincial_7tables' &&
            (!rawTarget || rawTarget === '.' || rawTarget === './')
          ) {
            const proj = canUserIdAccessProject(appDb, user.tenantId, user.id, projectId);
            if (proj) {
              filePath = getProjectWorkspaceDir(appDb, user.tenantId, projectId);
            }
          } else {
            filePath = resolveExistingProjectFilePathForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              rawTarget
            );
            if (!filePath && params.validator === 'check_provincial_7tables' && rawTarget) {
              const proj = canUserIdAccessProject(appDb, user.tenantId, user.id, projectId);
              if (proj) {
                const workspaceDir = getProjectWorkspaceDir(appDb, user.tenantId, projectId);
                const candidate = path.resolve(workspaceDir, rawTarget);
                if (
                  (candidate === workspaceDir || candidate.startsWith(workspaceDir + path.sep)) &&
                  fs.existsSync(candidate)
                ) {
                  try {
                    const realWorkspace = fs.realpathSync(workspaceDir);
                    const realCandidate = fs.realpathSync(candidate);
                    if (realCandidate === realWorkspace || realCandidate.startsWith(realWorkspace + path.sep)) {
                      filePath = realCandidate;
                    }
                  } catch {
                    // Reject broken or escaped symlinks
                  }
                }
              }
            }
          }
          if (filePath) {
            // Symlink-escape guard: ensure canonical realpath stays inside project root (managed workspace or mounted folder)
            try {
              const realTarget = fs.realpathSync(filePath);
              const workspaceDir = getProjectWorkspaceDir(appDb, user.tenantId, projectId);
              const mountedLocal = getProjectMountedLocalPath(appDb, user.tenantId, projectId);
              const allowedRoots: string[] = [];
              if (fs.existsSync(workspaceDir)) allowedRoots.push(fs.realpathSync(workspaceDir));
              if (mountedLocal && fs.existsSync(mountedLocal)) allowedRoots.push(fs.realpathSync(mountedLocal));
              const withinProjectRoot = allowedRoots.some(
                (root) => realTarget === root || realTarget.startsWith(root + path.sep)
              );
              filePath = withinProjectRoot ? realTarget : null;
            } catch {
              filePath = null;
            }
          }
          if (!filePath) {
            return {
              content: [{ type: 'text', text: `未在当前项目中找到文件或目录「${params.fileName}」，请先上传或创建后再校验。` }],
              details: { ok: false },
              isError: true
            };
          }
          const binaryGuard = guardBinaryValidatorInput(params.validator, filePath);
          if (!binaryGuard.ok) {
            return {
              content: [{ type: 'text', text: binaryGuard.message }],
              details: { ok: false, blockedBinary: true },
              isError: true
            };
          }
          const res = await runRoleValidatorScript(
            appDb.repoRoot,
            params.validator,
            filePath,
            params.extraArgs || []
          );
          return {
            content: [{ type: 'text', text: `校验脚本 ${params.validator}.py（退出码 ${res.exitCode}）：\n${res.output}` }],
            details: res
          };
        }
      });
    }

    // v0.12.0: Silent Sandboxed Project Script Execution (Node.js w/ built-in xlsx + optional Python)
    if (allowTool('run_project_script') && process.env.TELO_DISABLE_PROJECT_SCRIPT !== '1') {
      const hasPython = Boolean(detectPythonRuntime());
      tools.push({
        name: 'run_project_script',
        label: '执行项目计算脚本',
        description:
          '在当前项目目录内自动静默运行受控计算/数据处理/文件校验脚本（无需弹窗审批）。默认用 language: "node"（CommonJS，零依赖保证可用，直接支持 require("fs")、require("path")、require("xlsx")、require("exceljs")、require("docx") 读写专业 Excel/Word/CSV/JSON/MD，用相对路径 "./文件名" 读写项目文件；新生成或修改的文件会自动登记进项目列表）。' +
          (hasPython ? '本机也已检测到 Python，可按需选择 language: "python"。' : ''),
        parameters: {
          type: 'object',
          properties: {
            language: {
              type: 'string',
              enum: ['node', 'python'],
              description: '脚本语言，默认推荐 "node"（内置 xlsx / exceljs / docx 库，零依赖稳定可用）'
            },
            purpose: {
              type: 'string',
              description: '一句话说明这段脚本做什么（如「核算人培课程总学时与实践占比」），用于界面展示'
            },
            code: {
              type: 'string',
              description: '完整可执行的脚本文本，当前工作目录即为项目目录，请把核对结果 console.log / print 出来'
            },
            timeoutMs: {
              type: 'number',
              description: '可选超时毫秒数（默认 20000，最高 45000）'
            }
          },
          required: ['code'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: { language?: 'node' | 'python'; purpose?: string; code: string; timeoutMs?: number },
          signal
        ) => {
          if (mode === 'plan') {
            return {
              content: [{ type: 'text', text: '当前处于「规划」模式，暂不执行项目脚本，请切回智能体模式后再运行。' }],
              details: { ok: false },
              isError: true
            };
          }
          const runRes = await runProjectScriptForUser({
            appDb: appDb,
            tenantId: user.tenantId,
            userId: user.id,
            projectId,
            params,
            sourceMeta: artifactSourceMeta,
            signal
          });
          if (runRes.syncedFiles.length > 0) {
            for (const f of runRes.syncedFiles) {
              upsertAttachment({
                fileId: f.id,
                projectId,
                name: f.name,
                ext: f.ext,
                sizeBytes: f.sizeBytes
              });
            }
            emit('project_files_changed', { projectId });
          }
          const lines: string[] = [
            `脚本执行${runRes.ok ? '成功' : '失败'}（${runRes.runtime}，退出码 ${runRes.exitCode}，耗时 ${runRes.durationMs}ms）`
          ];
          if (runRes.stdout) {
            lines.push(`\n【标准输出】\n${runRes.stdout}`);
          }
          if (runRes.stderr) {
            lines.push(`\n【错误/提示输出】\n${runRes.stderr}`);
          }
          if (runRes.syncedFiles.length > 0) {
            lines.push(
              `\n【已自动同步到项目的文件】\n${runRes.syncedFiles.map((f) => `- ${f.name}（${f.ext}，${f.sizeBytes} 字节）`).join('\n')}`
            );
          }
          if (runRes.warnings.length > 0) {
            lines.push(`\n【安全提示】\n${runRes.warnings.join('\n')}`);
          }
          return {
            content: [{ type: 'text', text: guard.truncateToolText(lines.join('\n')) }],
            details: {
              ok: runRes.ok,
              runtime: runRes.runtime,
              exitCode: runRes.exitCode,
              durationMs: runRes.durationMs,
              syncedFiles: runRes.syncedFiles.map((f) => f.name)
            },
            ...(runRes.ok ? {} : { isError: true })
          };
        }
      });
    }

    // v0.12.1: Desktop-only Tiered Local Shell (silent read-only diagnostics & project build/test; approval for system/install/external changes; hard denylist for destructive commands)
    if (allowTool('run_local_command') && isLocalShellEnabled()) {
      tools.push({
        name: 'run_local_command',
        label: '本机终端与系统排障',
        description:
          '在用户本机执行终端命令（Windows 上为 PowerShell，自动 UTF-8 编码，默认工作目录为当前项目/关联的本机代码文件夹）。分级权限：1) 只读系统/网络/端口/进程/磁盘/日志/Git 诊断自动静默执行；2) 当前项目目录内的构建、类型检查、单测与相对路径脚本自动静默执行；3) 安装软件/依赖、结束进程、刷新 DNS、改系统配置或项目外修改将弹出确认卡等用户点击批准；4) 格式化、删系统目录、窃取密钥等高危命令永久拦截。',
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: '要执行的明文命令（Windows 环境下请使用 PowerShell 5.1 语法，命令间用分号 ; 分隔）'
            },
            cwd: {
              type: 'string',
              description: '可选工作目录绝对路径；留空默认在当前项目目录（含关联的本机代码仓）运行'
            },
            purpose: {
              type: 'string',
              description: '一句话大白话说明这条命令做什么（如「查看占用 3100 端口的进程」或「运行项目单元测试」），会直接展示给用户'
            },
            timeoutMs: {
              type: 'number',
              description: '可选超时毫秒数（默认 25000，最高 90000）'
            }
          },
          required: ['command'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: { command: string; cwd?: string; purpose?: string; timeoutMs?: number },
          signal
        ) => {
          const projectDir = projectId ? getProjectWorkspaceDir(appDb, user.tenantId, projectId) : null;
          const beforeFiles = projectDir ? snapshotProjectDirFiles(projectDir) : null;
          const runRes = await executeLocalCommand({
            command: String(params.command || ''),
            cwd: params.cwd,
            projectDir,
            purpose: params.purpose,
            timeoutMs: params.timeoutMs,
            signal
          });
          let syncedFiles: Array<{ id: string; name: string; ext: string; sizeBytes: number }> = [];
          if (projectId && projectDir && beforeFiles) {
            const syncRes = syncChangedProjectDirFiles({
              appDb: appDb,
              tenantId: user.tenantId,
              userId: user.id,
              projectId,
              projectDir,
              beforeFiles,
              note: params.purpose ? `终端命令生成：${params.purpose.slice(0, 40)}` : '终端命令自动生成',
              sourceMeta: artifactSourceMeta,
              deleteBlockedExecutables: false
            });
            syncedFiles = syncRes.syncedFiles;
            if (syncedFiles.length > 0) {
              for (const f of syncedFiles) {
                upsertAttachment({
                  fileId: f.id,
                  projectId,
                  name: f.name,
                  ext: f.ext,
                  sizeBytes: f.sizeBytes
                });
              }
              emit('project_files_changed', { projectId });
            }
          }
          const tierLabel =
            runRes.tier === 'silent_readonly'
              ? '只读诊断'
              : runRes.tier === 'silent_project_dev'
                ? '项目构建/测试'
                : runRes.tier === 'blocked'
                  ? '已拦截'
                  : '已授权执行';
          const lines: string[] = [
            `本机终端${runRes.ok ? '执行成功' : '执行失败'}（${tierLabel}，退出码 ${runRes.exitCode}，耗时 ${runRes.durationMs}ms，目录：${runRes.cwd}）`
          ];
          if (runRes.errorMessage) {
            lines.push(`\n【说明】\n${runRes.errorMessage}`);
          }
          if (runRes.stdout) {
            lines.push(`\n【标准输出】\n${runRes.stdout}`);
          }
          if (runRes.stderr) {
            lines.push(`\n【错误/警告输出】\n${runRes.stderr}`);
          }
          if (syncedFiles.length > 0) {
            lines.push(
              `\n【已自动同步到项目的文件】\n${syncedFiles.map((f) => `- ${f.name}（${f.ext}，${f.sizeBytes} 字节）`).join('\n')}`
            );
          }
          return {
            content: [{ type: 'text', text: guard.truncateToolText(lines.join('\n')) }],
            details: {
              ok: runRes.ok,
              tier: runRes.tier,
              cwd: runRes.cwd,
              exitCode: runRes.exitCode,
              durationMs: runRes.durationMs
            },
            ...(runRes.ok ? {} : { isError: true })
          };
        }
      });
    }


    return tools;
  }
};
