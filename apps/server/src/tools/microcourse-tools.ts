import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  getProjectWorkspaceDir,
  resolveExistingProjectFilePathForUser,
  upsertProjectFileForUser
} from '../files.js';
import {
  extractSectionBoundLessonMedia,
  getMicrocourseThreeLibrarySummary,
  renderMicrocourse,
  resolveReworkEntriesAfterRender
} from '../microcourse/index.js';
import type { WorkspaceToolContext, WorkspaceToolModule } from './types.js';

export const microcourseToolsModule: WorkspaceToolModule = {
  name: 'microcourse-tools',
  build(ctx: WorkspaceToolContext): AgentTool<any>[] {
    const {
      appDb,
      user,
      projectId,
      emit,
      guard,
      allowTool,
      upsertAttachment,
      artifactSourceMeta
    } = ctx;
    if (!projectId) return [];
    const tools: AgentTool<any>[] = [];

    if (allowTool('extract_lesson_media')) {
      tools.push({
        name: 'extract_lesson_media',
        label: '教案/课件按小节精准拆图',
        description:
          '从项目内教师上传的 .docx 教案或 .pptx 课件中，按知识点/小节标题精准提取该小节下真实内嵌图片（写入 assets/teacher/ 与 lesson_media_manifest.json）。严守防张冠李戴红线：若目标小节下无图则如实提示缺图，绝不跨小节借图冒充。',
        parameters: {
          type: 'object',
          properties: {
            sourceFileName: {
              type: 'string',
              description: '项目内教师上传的源教案或课件文件名（.docx 或 .pptx）'
            },
            sectionQuery: {
              type: 'string',
              description: '可选：要精准匹配的小节标题或知识点关键词（如「项目四 任务一 后背宽」），多个关键词用空格分隔'
            },
            maxImages: {
              type: 'number',
              description: '最多提取图片张数（默认 16，上限 40）'
            }
          },
          required: ['sourceFileName'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: { sourceFileName: string; sectionQuery?: string; maxImages?: number }
        ) => {
          const sourcePath = resolveExistingProjectFilePathForUser(
            appDb,
            user.tenantId,
            user.id,
            projectId,
            params.sourceFileName
          );
          if (!sourcePath) {
            return {
              content: [{ type: 'text', text: `未在当前项目中找到教案/课件文件「${params.sourceFileName}」。` }],
              details: { ok: false },
              isError: true
            };
          }
          const projectDir = getProjectWorkspaceDir(appDb, user.tenantId, projectId);
          const result = extractSectionBoundLessonMedia({
            sourceFilePath: sourcePath,
            outputDir: projectDir,
            sectionQuery: params.sectionQuery,
            maxImages: params.maxImages
          });

          if (result.manifestFileName) {
            const manifestAbs = path.join(projectDir, result.manifestFileName);
            if (fs.existsSync(manifestAbs)) {
              const saved = upsertProjectFileForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                result.manifestFileName,
                fs.readFileSync(manifestAbs),
                'application/json',
                '教案按小节拆图清单',
                artifactSourceMeta
              );
              upsertAttachment({
                fileId: saved.id,
                projectId,
                name: saved.name,
                ext: saved.ext,
                sizeBytes: saved.sizeBytes
              });
              emit('project_files_changed', { projectId });
            }
          }

          const lines: string[] = [
            `源文件：${result.sourceFile}（共检出内嵌位图 ${result.totalEmbeddedImages} 张，命中目标小节 ${result.matchedCount} 张）`
          ];
          if (result.missingNotice) {
            lines.push(`⚠️ ${result.missingNotice}`);
          }
          if (result.extracted.length > 0) {
            lines.push(
              '已提取真实素材（仅限用于其所属小节对应镜头）：',
              ...result.extracted.map(
                (a) => `- [${a.index}] ${a.relativePath}（所属：${a.sectionTitle}｜上下文：${a.contextSnippet.slice(0, 60)}）`
              )
            );
          }

          return {
            content: [{ type: 'text', text: guard.truncateToolText(lines.join('\n')) }],
            details: result,
            ...(result.ok ? {} : { isError: true })
          };
        }
      });
    }

    if (allowTool('render_microcourse')) {
      tools.push({
        name: 'render_microcourse',
        label: '渲染 AI 动画微课成片与交互课件',
        description:
          '将已过 8 项防偷懒质检的 storyboard.json 与项目内按知识点定制的 scenes/<shotId>.js 专属画面代码确定性渲染为 1080p BT.709 动画微课 MP4 成片，同步交付无配乐干轨 WAV、2×2 关键帧质检拼图与同源交互动态课件 HTML。默认开启 requireCustomScenes=true 严防退化为通用 PPT 卡片；支持传入 shotIds 做局部试看或截图标注单镜返工（未改动镜头自动复用分段缓存）。',
        parameters: {
          type: 'object',
          properties: {
            storyboardFileName: {
              type: 'string',
              description: '项目内分镜单文件名（默认 storyboard.json）'
            },
            outputMp4Name: {
              type: 'string',
              description: '可选：输出成片 MP4 文件名（如 服装人体工效学_动态松量_动画微课.mp4）'
            },
            shotIds: {
              type: 'array',
              items: { type: 'string' },
              description: '可选：仅渲染指定镜头列表（如 ["S01","S04","S08"] 用于快速精剪试看或单镜返工）'
            },
            realisticBoost: {
              type: 'boolean',
              description: '可选：是否开启写实生图/动作高光增配开关（默认跟随全局开启；未配火山 Ark 密钥或关闭时自动无缝降级为纯代码工程线图）'
            },
            fps: {
              type: 'number',
              description: '可选帧率（默认 30，快速试看可设为 24）'
            },
            voice: {
              type: 'string',
              description: '可选配音音色（默认 zh-CN-YunxiNeural，可选 zh-CN-XiaoxiaoNeural）'
            },
            generateInteractiveCompanion: {
              type: 'boolean',
              description: '是否同步生成同源课堂交互动态课件 .html（默认 true，当分镜开启 interactiveCompanion 时自动生成）'
            },
            requireCustomScenes: {
              type: 'boolean',
              description: '是否强制要求每个待渲染镜头都已编写专属 scenes/<shotId>.js 画面代码（默认 true，严防退化为死模板 PPT；仅快速草稿结构试排时可传 false）'
            }
          },
          required: [],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            storyboardFileName?: string;
            outputMp4Name?: string;
            shotIds?: string[];
            realisticBoost?: boolean;
            fps?: number;
            voice?: string;
            generateInteractiveCompanion?: boolean;
            requireCustomScenes?: boolean;
          }
        ) => {
          const sbName = (params.storyboardFileName || 'storyboard.json').trim();
          const sbPath = resolveExistingProjectFilePathForUser(
            appDb,
            user.tenantId,
            user.id,
            projectId,
            sbName
          );
          if (!sbPath) {
            return {
              content: [{ type: 'text', text: `未在当前项目中找到分镜单「${sbName}」，请先生成并通过 storyboard_check 质检。` }],
              details: { ok: false },
              isError: true
            };
          }

          const projectDir = getProjectWorkspaceDir(appDb, user.tenantId, projectId);
          const report = await renderMicrocourse({
            repoRoot: appDb.repoRoot,
            projectDir,
            storyboardFileName: path.relative(projectDir, sbPath),
            outputMp4Name: params.outputMp4Name,
            shotIds: params.shotIds,
            realisticBoost: params.realisticBoost,
            fps: params.fps,
            voice: params.voice,
            generateInteractiveCompanion: params.generateInteractiveCompanion,
            requireCustomScenes: params.requireCustomScenes ?? true
          });

          // 将生成的所有成品同步登记进项目文件表与会话附件，方便教师直接预览与下载
          const registerOutput = (fileName: string | undefined, mimeType: string, reason: string) => {
            if (!fileName) return;
            const abs = path.join(projectDir, fileName);
            if (!fs.existsSync(abs)) return;
            const saved = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              fileName,
              fs.readFileSync(abs),
              mimeType,
              reason,
              artifactSourceMeta
            );
            upsertAttachment({
              fileId: saved.id,
              projectId,
              name: saved.name,
              ext: saved.ext,
              sizeBytes: saved.sizeBytes
            });
          };

          if (report.outputs.mp4FileName) {
            registerOutput(report.outputs.mp4FileName, 'video/mp4', 'AI 动画微课成片渲染');
            registerOutput(report.outputs.dryAudioFileName, 'audio/wav', '微课无配乐干轨音频');
            registerOutput(report.outputs.interactiveCompanionFileName, 'text/html', '同源交互动态课件');
            for (const sheet of report.outputs.qaSheetFileNames || []) {
              registerOutput(sheet, 'image/png', '微课关键帧抽检拼图');
            }
            registerOutput(report.outputs.renderReportFileName, 'application/json', '微课渲染质检报告');
            emit('project_files_changed', { projectId });
          }

          if (!report.ok) {
            const errLines = [
              `微课渲染未通过：${report.error || '请检查分镜质检或 DOM 防碰撞告警'}`,
              report.storyboardGate && !report.storyboardGate.passed
                ? `8 项门禁结果：${report.storyboardGate.passedGates}/${report.storyboardGate.totalGates}；需返工镜头：${
                    report.storyboardGate.reworkShotIds.map((x) => x.shotId).join('、') || '见下方详情'
                  }`
                : '',
              report.qa.domOverlapIssues.length > 0
                ? `DOM 框体遮挡/出界（${report.qa.domOverlapIssues.length} 处）：${report.qa.domOverlapIssues
                    .slice(0, 5)
                    .map((x) => `${x.shotId}@${x.atSec}s ${x.kind} ${x.detail}`)
                    .join('；')}`
                : '',
              report.storyboardGate?.rawOutput ? report.storyboardGate.rawOutput.slice(0, 1200) : ''
            ].filter(Boolean);
            return {
              content: [{ type: 'text', text: guard.truncateToolText(errLines.join('\n')) }],
              details: report,
              isError: true
            };
          }

          const mb = ((report.outputs.mp4SizeBytes || 0) / (1024 * 1024)).toFixed(2);
          const cacheHits = report.renderedShots.filter((s) => s.cacheHit).length;
          const resolvedReworks = resolveReworkEntriesAfterRender(
            appDb,
            user.tenantId,
            projectId,
            report.renderedShots.map((s) => s.shotId)
          );
          const threeLib = getMicrocourseThreeLibrarySummary(appDb, user.tenantId);
          const summaryLines = [
            `✅ AI 动画微课渲染与质检全部通过：${report.outputs.mp4FileName}（${mb} MB，${(report.qa.durationSec || 0).toFixed(1)}s，BT.709=${report.qa.bt709Verified ? '已校验' : '未确认'}）`,
            `- 镜头覆盖：${report.renderedShots.length} 镜（分段缓存命中 ${cacheHits} 镜${resolvedReworks > 0 ? `，自动销账 ${resolvedReworks} 条历史返工` : ''}）`,
            `- 音画与版面质检：DOM 遮挡 0 处、控制台报错 ${report.qa.consoleErrors.length} 条、12fps 像素黑屏 ${report.qa.mp4PixelQa?.blackFrameCount ?? 0} 帧`,
            `- 配套交付：干轨音频「${report.outputs.dryAudioFileName}」` +
              (report.outputs.interactiveCompanionFileName
                ? `、交互动态课件「${report.outputs.interactiveCompanionFileName}」`
                : '') +
              (report.outputs.qaSheetFileNames.length > 0
                ? `、关键帧抽检拼图 ${report.outputs.qaSheetFileNames.length} 张`
                : ''),
            threeLib.recurringWarnings.length > 0
              ? `- 跨项目审片防复发提醒：${threeLib.recurringWarnings.slice(0, 2).join('；')}`
              : '',
            report.warnings.length > 0 ? `- 提醒：${report.warnings.slice(0, 3).join('；')}` : ''
          ].filter(Boolean);

          return {
            content: [{ type: 'text', text: guard.truncateToolText(summaryLines.join('\n')) }],
            details: report
          };
        }
      });
    }

    return tools;
  }
};
