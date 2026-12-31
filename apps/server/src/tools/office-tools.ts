import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { XlsxCellPatchItem } from '@teachcub/shared';
import {
  formatDeliverableQaNotice,
  inspectAndAutoRepairDeliverable,
  inspectDeliverableBuffer,
  type DeliverableQaReport
} from '../deliverable-visual-qa.js';
import {
  canUserIdManageProject,
  getProjectWorkspaceDir,
  listProjectFilesForUser,
  readProjectFileBufferByNameForUser,
  upsertProjectFileForUser
} from '../files.js';
import {
  buildProDocxWithQa,
  buildProXlsxBuffer,
  patchDocxSectionBuffer,
  patchXlsxCellsBuffer,
  type ProXlsxSheetInput
} from '../office-engine.js';
import { parseOfficialCollegeData } from '../official-college-parser.js';
import {
  auditPptxDeckLayout,
  buildPptxBuffer,
  editPptxBuffer,
  formatPptxOutlineText,
  getPptxPalette,
  normalizePptxTheme,
  parsePptxBuffer,
  type PptxEditOperation
} from '../pptx-studio.js';
import {
  assembleSurveyReport,
  auditSurveyReportMachineGate,
  buildNextVersionTag,
  buildSchoolSupplementChecklist,
  formatMachineAuditMarkdown,
  mergeMainBodyPartsWithRenumberedFootnotes,
  parseTabularBuffer,
  reconcileMarkdownChartReferences,
  refillSurveyDataFromTables,
  runBundledSurveyChartRenderer,
  upsertReportVersionLedger,
  type FieldPhotoItem
} from '../survey-report-assembler.js';
import type { WorkspaceToolContext, WorkspaceToolModule } from './types.js';

export const officeToolsModule: WorkspaceToolModule = {
  name: 'office-tools',
  build(ctx: WorkspaceToolContext): AgentTool<any>[] {
    const {
      appDb,
      user,
      projectId,
      emit,
      bot,
      guard,
      allowTool,
      upsertAttachment,
      artifactSourceMeta
    } = ctx;
    if (!projectId) return [];
    const tools: AgentTool<any>[] = [];

    // Safe Campus Tool: Professional OpenXML Office Document Export (.docx via docx / .xlsx via exceljs)
    if (allowTool('export_office_document')) {
      tools.push({
        name: 'export_office_document',
        label: '导出 Word / Excel 成品',
        description:
          '生成专业级 .docx 或 .xlsx 成品到当前项目：docx 支持封面、目录、页眉页脚、自适应列宽真 Word 表格、本地插图与「基于项目内已有 .docx 模板套版保留红头/页眉」；xlsx 支持多 Sheet、真实 Excel 公式（单元格以 "=" 开头如 "=SUM(C2:C10)"）、自动列宽、汇总行加粗与异常值标红。',
        parameters: {
          type: 'object',
          properties: {
            format: { type: 'string', enum: ['docx', 'xlsx'], description: '导出格式：docx 或 xlsx' },
            fileName: { type: 'string', description: '目标文件名（如 人才培养方案.docx 或 学时统计.xlsx）' },
            title: { type: 'string', description: '文档大标题或默认工作表名' },
            subtitle: { type: 'string', description: 'docx 可选副标题（如 2025级 · 三年制专科）' },
            organization: { type: 'string', description: 'docx 可选落款单位/学院名称' },
            docNumber: { type: 'string', description: 'docx 可选文号/编号' },
            date: { type: 'string', description: 'docx 可选日期' },
            includeCover: { type: 'boolean', description: 'docx 是否生成独立封面页（正式方案/标书建议 true）' },
            includeToc: { type: 'boolean', description: 'docx 是否生成目录提纲页（长文档默认自动开启）' },
            templateFileName: {
              type: 'string',
              description: 'docx 可选套版模板文件名（须为项目内已有 .docx，原样保留红头/页眉页脚/样式，替换 {{CONTENT}}/{{正文}} 或追加正文）'
            },
            sourceFileName: {
              type: 'string',
              description: 'docx 可选：直接读取项目内已有 Markdown 文件作为正文导出（零 Token 重抄，优先级高于 content，特别适合长篇调研报告与方案直出 Word）'
            },
            content: { type: 'string', description: 'docx 正文（支持 Markdown 标题、页底脚注 [^n]、加粗、列表、引用、代码块、管道表格与项目内本地图片；若已提供 sourceFileName 可省略）' },
            headers: { type: 'array', items: { type: 'string' }, description: '单表 xlsx 表头列名数组' },
            rows: {
              type: 'array',
              items: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
              description: '单表 xlsx 二维数据行（单元格字符串以 "=" 开头将写入真实 Excel 公式）'
            },
            sheets: {
              type: 'array',
              description: '多 Sheet xlsx 工作表数组（提供后优先于单表 headers/rows）',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: '工作表名称' },
                  headers: { type: 'array', items: { type: 'string' } },
                  rows: {
                    type: 'array',
                    items: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } }
                  },
                  footnote: { type: 'string', description: '可选表尾说明文字' }
                },
                required: ['name', 'headers', 'rows']
              }
            },
            styleProfile: {
              type: 'string',
              enum: ['modern', 'campus-official'],
              description: '可选 Word 排版风格：modern（默认现代报告风）或 campus-official（高校公文审批体例：校徽封面、GB/T 9704 仿宋/黑体/楷体、零黄色框、净三级目录）'
            }
          },
          required: ['format', 'fileName'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            format: 'docx' | 'xlsx';
            fileName: string;
            title?: string;
            subtitle?: string;
            organization?: string;
            docNumber?: string;
            date?: string;
            includeCover?: boolean;
            includeToc?: boolean;
            styleProfile?: 'modern' | 'campus-official';
            templateFileName?: string;
            sourceFileName?: string;
            content?: string;
            headers?: string[];
            rows?: Array<Array<string | number>>;
            sheets?: ProXlsxSheetInput[];
          }
        ) => {
          try {
            const isXlsx = params.format === 'xlsx';
            const safeFile = params.fileName.toLowerCase().endsWith(isXlsx ? '.xlsx' : '.docx')
              ? params.fileName
              : `${params.fileName}.${isXlsx ? 'xlsx' : 'docx'}`;

            let templateNotice = '';
            let qaReport: DeliverableQaReport | undefined;
            let buf: Buffer;
            if (isXlsx) {
              const sheetList: ProXlsxSheetInput[] =
                Array.isArray(params.sheets) && params.sheets.length > 0
                  ? params.sheets
                  : [
                      {
                        name: params.title || '统计汇总',
                        headers: params.headers && params.headers.length > 0 ? params.headers : ['项目', '数值'],
                        rows: params.rows || []
                      }
                    ];
              buf = await buildProXlsxBuffer({
                title: params.title || safeFile.replace(/\.xlsx$/i, ''),
                sheets: sheetList
              });
            } else {
              let templateBuffer: Buffer | undefined;
              if (params.templateFileName && params.templateFileName.trim()) {
                const tplName = params.templateFileName.trim();
                const foundTpl = readProjectFileBufferByNameForUser(
                  appDb,
                  user.tenantId,
                  user.id,
                  projectId,
                  tplName
                );
                if (!foundTpl) {
                  return {
                    content: [{ type: 'text', text: `未在当前项目中找到 Word 模板「${tplName}」，请先用 list_project_files 核对模板文件名。` }],
                    details: {},
                    isError: true
                  };
                }
                templateBuffer = foundTpl.buffer;
                templateNotice = `（已套用模板「${foundTpl.file.name}」并保留原红头与页眉页脚）`;
              }
              let markdownBody = params.content || '';
              if (params.sourceFileName && params.sourceFileName.trim()) {
                const srcName = params.sourceFileName.trim();
                const foundSrc = readProjectFileBufferByNameForUser(
                  appDb,
                  user.tenantId,
                  user.id,
                  projectId,
                  srcName
                );
                if (!foundSrc) {
                  return {
                    content: [{ type: 'text', text: `未在当前项目中找到 Markdown 源文件「${srcName}」，请先用 list_project_files 核对文件名。` }],
                    details: {},
                    isError: true
                  };
                }
                markdownBody = foundSrc.buffer.toString('utf8');
              }
              const projectDir = projectId ? getProjectWorkspaceDir(appDb, user.tenantId, projectId) : undefined;
              const rawTitle = params.title || safeFile.replace(/\.docx$/i, '');
              const isCampusSurveyDoc =
                params.styleProfile === 'campus-official' ||
                (params.styleProfile !== 'modern' &&
                  /职业本科专业人才需求调研报告-/.test(`${safeFile} ${params.sourceFileName || ''}`));
              const majorMatch = rawTitle.match(/[-—–]([\u4e00-\u9fa5]{2,16})专业/) || safeFile.match(/[-—–]([\u4e00-\u9fa5]{2,16})专业/);
              const officialCoverLines =
                isCampusSurveyDoc && majorMatch?.[1]
                  ? [`${majorMatch[1]}四年制`, '职业教育本科专业调研报告']
                  : undefined;
              const built = await buildProDocxWithQa({
                title: rawTitle,
                coverTitleLines: officialCoverLines,
                markdownBody,
                subtitle: isCampusSurveyDoc ? undefined : params.subtitle,
                organization: params.organization || (isCampusSurveyDoc ? '山东科技职业大学' : undefined),
                docNumber: params.docNumber,
                date: params.date || (isCampusSurveyDoc ? `${new Date().getFullYear()}年${new Date().getMonth() + 1}月` : undefined),
                includeCover: params.includeCover,
                includeToc: params.includeToc,
                styleProfile: isCampusSurveyDoc ? 'campus-official' : 'modern',
                repoRoot: appDb.repoRoot,
                projectDir: projectDir || undefined,
                templateBuffer,
                fileName: safeFile,
                autoRepair: !templateBuffer,
                enableVisualRender: false
              });
              buf = built.buffer;
              qaReport = built.qaReport;
            }

            const saved = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile,
              buf,
              undefined,
              `${bot?.name || 'Telo'} 导出成品文档`,
              artifactSourceMeta
            );
            upsertAttachment({ fileId: saved.id, projectId, name: saved.name, ext: saved.ext, sizeBytes: saved.sizeBytes });
            emit('project_files_changed', { projectId });
            const qaNotice = qaReport ? formatDeliverableQaNotice(qaReport) : '';
            return {
              content: [
                {
                  type: 'text',
                  text: `已导出专业成品文件「${saved.name}」${templateNotice}（${saved.sizeBytes} 字节），点击下方附件卡片或右上角项目文件按钮即可预览与下载。${qaNotice ? `\n\n${qaNotice}` : ''}`
                }
              ],
              details: { file: saved, ...(qaReport ? { qaReport } : {}) }
            };
          } catch (err) {
            return {
              content: [{ type: 'text', text: err instanceof Error ? `导出成品文档失败：${err.message}` : '导出成品文档失败' }],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    // V7 Campus Survey Report Deterministic Assembler + Bundled Chart Renderer + Stage 1.5 Empirical Refill Tool
    if (projectId && allowTool('assemble_survey_report')) {
      tools.push({
        name: 'assemble_survey_report',
        label: '调研终稿确定性拼装、一键出图与问卷回填',
        description:
          '职业本科/高职专业调研专用确定性引擎：① mode="render_charts"：按项目内图表 JSON 一键生成高清 PNG 数据图；② mode="assemble"：支持传入单个 mainBodyFileName 或按 5 块分章顺序传入 mainBodyPartFiles（如 ["正文_01_背景与基本情况.md","正文_02_行业调研分析.md","正文_03_企业调研分析.md","正文_04_院校调研分析.md","正文_05_调研结论与培养路径.md"]），程序自动无损合并正文、从 B2/A3 无损直插完整表3-2-1/表3-3-1/表3-3-2、运行第一层机审硬表、直拼附件 1–14 与页底脚注并导出公文体 .docx；③ mode="audit"（只读，审核助手专用）：0 秒运行第一层程序机审硬表并输出逐项判定表；④ mode="refill_survey"：阶段 1.5 解析回收问卷自动实算替换【待学校补充】、出实证图并刷新 .docx。',
        parameters: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              enum: ['assemble', 'audit', 'refill_survey', 'render_charts'],
              description: '执行模式：render_charts（一键出图）、assemble（5块分章合并+3核心表直插+机审+导Word）、audit（只读运行第一层程序机审硬表，审核助手可用）或 refill_survey（阶段1.5问卷回填+实证图+刷新Word）'
            },
            chartsSpecFileName: {
              type: 'string',
              description: 'render_charts / assemble 模式可选：项目内图表数据配置 JSON 文件名（如 survey_charts_spec.json，支持 9 种通用图表及 survey_empirical_charts.json）'
            },
            autoRenderCharts: {
              type: 'boolean',
              description: 'refill_survey 模式可选：是否自动调用内置图表脚本将 4 组实证图数据渲染为 PNG（默认 true）'
            },
            mainBodyPartFiles: {
              type: 'array',
              items: { type: 'string' },
              description:
                'assemble 模式推荐：按顺序传入 5 块分章正文文件列表（["正文_01_背景与基本情况.md", "正文_02_行业调研分析.md", "正文_03_企业调研分析.md", "正文_04_院校调研分析.md", "正文_05_调研结论与培养路径.md"]），程序自动无损合并为 报告正文_1至4部分.md 并从 B2/A3 无损直插表3-2-1/表3-3-1/表3-3-2'
            },
            mainBodyFileName: {
              type: 'string',
              description: 'assemble 模式：项目内仅含第一至四部分正文的 Markdown 文件名（如 报告正文_1至4部分.md）'
            },
            mainBodyMd: {
              type: 'string',
              description: 'assemble 模式可选：若未先落盘文件，也可直接传入第一至四部分正文 Markdown'
            },
            evidenceSourcesFileName: {
              type: 'string',
              description: 'assemble 模式可选：证据账本文件名（默认 evidence_sources.json）'
            },
            majorCode: { type: 'string', description: 'assemble 模式：专业代码（如 280402）' },
            majorName: { type: 'string', description: 'assemble 模式：专业名称（如 服装工程技术）' },
            educationLevel: { type: 'string', description: 'assemble 模式可选：办学层次（默认 职业本科）' },
            studyYears: { type: 'number', description: 'assemble 模式可选：学制年限（默认 4）' },
            degree: { type: 'string', description: 'assemble 模式可选：授予学位（如 工学学士）' },
            serviceProvince: { type: 'string', description: 'assemble 模式可选：服务省份（如 山东省）' },
            serviceCity: { type: 'string', description: 'assemble 模式可选：服务地市（如 潍坊市）' },
            organization: { type: 'string', description: '可选：封面落款单位（如 服装工程技术专业建设调研组）' },
            date: { type: 'string', description: '可选：封面日期（如 2026年12月）' },
            cohort: { type: 'string', description: '可选：面向年级（如 2027级），用于生成规范文件名「职业本科专业人才需求调研报告-<专业>专业（四年制）-<年级><版本号>」' },
            version: { type: 'string', description: '可选：报告版本号（如 V1.0 / V1.1 / V2.0；不传时按 report_versions.json 自动递增）' },
            stageLabel: { type: 'string', description: '可选：阶段版本说明（如 公开调研底稿 / 校本台账补齐稿 / 问卷实证版 / 专家论证终版）' },
            dataCutoffDate: { type: 'string', description: '可选：本轮数据截止日期（YYYY-MM-DD，默认当天），写入封面与 report_versions.json 版本台账' },
            changeSummary: { type: 'string', description: '可选：本轮增量修订摘要（如 更新 C1 实训室台账 / 回填三套问卷实证数据）' },
            outputMdFileName: {
              type: 'string',
              description: '输出完整 Markdown 文件名（默认 职业本科专业人才需求调研报告-<专业名>专业（四年制）-<年级><版本号>.md）'
            },
            exportDocxFileName: {
              type: 'string',
              description: '可选：若提供则同步导出规范 .docx（含封面、带页码目录、原生当页底部脚注、图表与 14 附件）'
            },
            reportFileName: {
              type: 'string',
              description: 'refill_survey 模式：待回填的已有调研报告 .md 文件名'
            },
            enterpriseSurveyFile: {
              type: 'string',
              description: 'refill_survey 模式可选：项目内回收的企业调研问卷明细文件（.xlsx / .csv / .json）'
            },
            enterpriseIssuedCount: { type: 'number', description: 'refill_survey 模式可选：企业问卷发放总份数' },
            collegeSurveyFile: {
              type: 'string',
              description: 'refill_survey 模式可选：项目内回收的同类院校问卷明细文件（.xlsx / .csv / .json）'
            },
            collegeIssuedCount: { type: 'number', description: 'refill_survey 模式可选：院校问卷发放总份数' },
            graduateSurveyFile: {
              type: 'string',
              description: 'refill_survey 模式可选：项目内回收的毕业生跟踪问卷明细文件（.xlsx / .csv / .json）'
            },
            graduateIssuedCount: { type: 'number', description: 'refill_survey 模式可选：毕业生问卷发放总份数' },
            fieldPhotos: {
              type: 'array',
              description:
                'assemble 或 refill_survey 模式可选：老师上传至项目目录的实地调研与专家论证现场照片列表（JPG/PNG），程序将自动更新附件 14 归档表并将照片直接嵌入 Word',
              items: {
                type: 'object',
                properties: {
                  fileName: { type: 'string', description: '项目内照片文件名（如 photo_01_lutai.jpg）' },
                  caption: { type: 'string', description: '照片图注说明（如 赴鲁泰纺织智能车间实地调研）' },
                  category: {
                    type: 'string',
                    description: '归档类别（如 龙头企业实地走访 / 企业技术专家访谈 / 同类院校考察交流 / 行业协会与专家论证会）'
                  },
                  shotDateLocation: { type: 'string', description: '拍摄时间与地点（如 2027年3月10日 · 淄博）' }
                },
                required: ['fileName']
              }
            }
          },
          required: ['mode'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            mode: 'assemble' | 'audit' | 'refill_survey' | 'render_charts';
            chartsSpecFileName?: string;
            autoRenderCharts?: boolean;
            mainBodyPartFiles?: string[];
            mainBodyFileName?: string;
            mainBodyMd?: string;
            evidenceSourcesFileName?: string;
            majorCode?: string;
            majorName?: string;
            educationLevel?: string;
            studyYears?: number;
            degree?: string;
            serviceProvince?: string;
            serviceCity?: string;
            organization?: string;
            date?: string;
            cohort?: string;
            version?: string;
            stageLabel?: string;
            dataCutoffDate?: string;
            changeSummary?: string;
            outputMdFileName?: string;
            exportDocxFileName?: string;
            reportFileName?: string;
            enterpriseSurveyFile?: string;
            enterpriseIssuedCount?: number;
            collegeSurveyFile?: string;
            collegeIssuedCount?: number;
            graduateSurveyFile?: string;
            graduateIssuedCount?: number;
            fieldPhotos?: FieldPhotoItem[];
          }
        ) => {
          try {
            const projectDir = getProjectWorkspaceDir(appDb, user.tenantId, projectId) || undefined;
            const renderAndRegisterCharts = async (specFileName: string) => {
              if (!projectDir) {
                return { ok: false, rendered: [], notice: '项目目录未初始化，跳过出图。' };
              }
              const specFound = readProjectFileBufferByNameForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                specFileName.trim()
              );
              if (!specFound) {
                return { ok: false, rendered: [], notice: `未在项目中找到图表配置文件「${specFileName}」。` };
              }
              const absSpecPath = path.join(projectDir, specFound.file.name);
              if (!fs.existsSync(absSpecPath)) {
                fs.writeFileSync(absSpecPath, specFound.buffer);
              }
              const res = await runBundledSurveyChartRenderer({
                repoRoot: appDb.repoRoot,
                specJsonPath: absSpecPath,
                outputDir: projectDir
              });
              if (!res.ok) {
                return { ok: false, rendered: [], notice: `图表自动渲染未完成（${res.error || '未知原因'}）` };
              }
              for (const item of res.rendered) {
                const absPng = path.join(projectDir, item.fileName);
                if (!fs.existsSync(absPng)) continue;
                const pngBuf = fs.readFileSync(absPng);
                const savedPng = upsertProjectFileForUser(
                  appDb,
                  user.tenantId,
                  user.id,
                  projectId,
                  item.fileName,
                  pngBuf,
                  undefined,
                  `${bot?.name || 'Telo'} 内置技能脚本生成调研图表`,
                  artifactSourceMeta
                );
                upsertAttachment({
                  fileId: savedPng.id,
                  projectId,
                  name: savedPng.name,
                  ext: savedPng.ext,
                  sizeBytes: savedPng.sizeBytes
                });
              }
              return {
                ok: true,
                rendered: res.rendered,
                notice: `已调用技能内置图表脚本自动生成 ${res.rendered.length} 张高清 PNG 图表（${res.rendered.map((r) => r.fileName).join('、')}）。`
              };
            };

            if (params.mode === 'audit') {
              const targetAuditFile = (
                params.reportFileName ||
                params.mainBodyFileName ||
                params.outputMdFileName ||
                ''
              ).trim();
              if (!targetAuditFile) {
                return {
                  content: [{ type: 'text', text: 'audit 模式必须提供 reportFileName（或 mainBodyFileName）指向待核验的调研报告 .md 文件。' }],
                  details: {},
                  isError: true
                };
              }
              const found = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, targetAuditFile);
              if (!found) {
                return {
                  content: [{ type: 'text', text: `未在项目中找到待核验文件「${targetAuditFile}」。` }],
                  details: {},
                  isError: true
                };
              }
              const audit = auditSurveyReportMachineGate(found.buffer.toString('utf8'));
              return {
                content: [
                  {
                    type: 'text',
                    text: `已对「${found.file.name}」执行第一层确定性程序机审硬核验：\n\n${formatMachineAuditMarkdown(audit)}\n\n提示：请将上述机审硬表结果纳入《红队审校意见书.md》第一部分，再逐项完成第二层「5 维 12 项评委核验表」。`
                  }
                ],
                details: { fileName: found.file.name, machineAudit: audit }
              };
            }

            if (bot?.slug === 'reviewer') {
              return {
                content: [{ type: 'text', text: '审核助手为只读核验角色，仅允许调用 assemble_survey_report(mode="audit")，不可直接拼装或覆写成稿。' }],
                details: { blockedByRole: true },
                isError: true
              };
            }

            if (params.mode === 'render_charts') {
              const specName = (params.chartsSpecFileName || 'survey_charts_spec.json').trim();
              const chartOutcome = await renderAndRegisterCharts(specName);
              emit('project_files_changed', { projectId });
              return {
                content: [{ type: 'text', text: chartOutcome.notice }],
                details: { rendered: chartOutcome.rendered, ok: chartOutcome.ok },
                isError: !chartOutcome.ok
              };
            }

            if (params.mode === 'assemble') {
              let chartsLine = '';
              const renderedChartNames: string[] = [];
              const explicitSpec = params.chartsSpecFileName?.trim() || '';
              const autoDetectedSpec =
                !explicitSpec &&
                readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, 'survey_charts_spec.json')
                  ? 'survey_charts_spec.json'
                  : '';
              const effectiveSpecName = explicitSpec || autoDetectedSpec;
              if (effectiveSpecName) {
                const chartOutcome = await renderAndRegisterCharts(effectiveSpecName);
                chartsLine = `\n- 配套图表渲染：${chartOutcome.notice}`;
                for (const item of chartOutcome.rendered) {
                  renderedChartNames.push(item.fileName);
                }
              }
              let mainBody = params.mainBodyMd || '';
              const partFileNames = Array.isArray(params.mainBodyPartFiles)
                ? params.mainBodyPartFiles.map((s) => String(s || '').trim()).filter(Boolean)
                : [];
              if (partFileNames.length > 0) {
                const chunks: string[] = [];
                const missingParts: string[] = [];
                for (const pfName of partFileNames) {
                  const foundPart = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, pfName);
                  if (!foundPart) {
                    missingParts.push(pfName);
                  } else {
                    chunks.push(foundPart.buffer.toString('utf8').trim());
                  }
                }
                if (missingParts.length > 0) {
                  return {
                    content: [{ type: 'text', text: `以下分段正文文件未在项目中找到：${missingParts.join('、')}，请先完成落盘后重试。` }],
                    details: {},
                    isError: true
                  };
                }
                const mergedParts = mergeMainBodyPartsWithRenumberedFootnotes(chunks);
                mainBody = mergedParts.merged;
                const mergedMainName = (params.mainBodyFileName || '报告正文_1至4部分.md').trim();
                upsertProjectFileForUser(
                  appDb,
                  user.tenantId,
                  user.id,
                  projectId,
                  mergedMainName,
                  Buffer.from(`${mainBody}\n`, 'utf8'),
                  undefined,
                  `确定性合并 ${partFileNames.length} 段正文（${partFileNames.join(' + ')}；全局重排脚注 ${mergedParts.totalFootnotes} 条）`,
                  artifactSourceMeta
                );
              } else if (params.mainBodyFileName && params.mainBodyFileName.trim()) {
                const foundMain = readProjectFileBufferByNameForUser(
                  appDb,
                  user.tenantId,
                  user.id,
                  projectId,
                  params.mainBodyFileName.trim()
                );
                if (!foundMain) {
                  return {
                    content: [{ type: 'text', text: `未在项目中找到正文文件「${params.mainBodyFileName}」，请先落盘正文 1–4 部分 .md 后重试。` }],
                    details: {},
                    isError: true
                  };
                }
                mainBody = foundMain.buffer.toString('utf8');
              }
              if (!mainBody.trim()) {
                return {
                  content: [{ type: 'text', text: 'assemble 模式必须提供 mainBodyPartFiles、mainBodyFileName 或 mainBodyMd（第一至四部分正文）。' }],
                  details: {},
                  isError: true
                };
              }

              // Load evidence_sources.json & all markdown batch attachments from project directory
              const evFileName = (params.evidenceSourcesFileName || 'evidence_sources.json').trim();
              const evFound = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, evFileName);
              const evidenceRaw = evFound ? evFound.buffer.toString('utf8') : undefined;

              const allProjectFiles = listProjectFilesForUser(appDb, user.tenantId, user.id, projectId);
              const existingPngNames = allProjectFiles
                .filter((pf) => /\.png$/i.test(pf.name))
                .map((pf) => pf.name);
              const allAvailablePngs = Array.from(new Set([...renderedChartNames, ...existingPngNames]));
              if (allAvailablePngs.length > 0) {
                mainBody = reconcileMarkdownChartReferences(mainBody, allAvailablePngs);
              }
              const excludedMdNames = new Set<string>(
                [
                  params.mainBodyFileName?.trim(),
                  params.outputMdFileName?.trim(),
                  '报告正文_1至4部分.md',
                  ...partFileNames
                ].filter(Boolean) as string[]
              );
              const attachmentFiles: Record<string, string> = {};
              for (const pf of allProjectFiles) {
                if (!/\.md$/i.test(pf.name)) continue;
                if (excludedMdNames.has(pf.name)) continue;
                if (/^正文_\d+/i.test(pf.name) || /红队审校意见书|红队返修复核|调研报告.*V\d+\.\d+\.md$|^_backup|_bak_|^_tmp_|^tmp_|^核验记录_|_内部留存/i.test(pf.name)) continue;
                const readBuf = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, pf.name);
                if (readBuf) {
                  attachmentFiles[pf.name] = readBuf.buffer.toString('utf8');
                }
              }

              const majorName = (params.majorName || '目标专业').trim();
              const majorCode = (params.majorCode || '').trim();
              const level = (params.educationLevel || '职业本科').trim();
              const todayIsoDate = new Date().toISOString().slice(0, 10);
              const existingLedgerBuf = readProjectFileBufferByNameForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                'report_versions.json'
              );
              const existingLedgerRaw = existingLedgerBuf ? existingLedgerBuf.buffer.toString('utf8') : null;
              let existingEntries: Array<{ version: string }> = [];
              if (existingLedgerRaw) {
                try {
                  const parsed = JSON.parse(existingLedgerRaw) as { entries?: Array<{ version: string }> };
                  if (Array.isArray(parsed?.entries)) existingEntries = parsed.entries;
                } catch {
                  existingEntries = [];
                }
              }
              const versionTag = (params.version || buildNextVersionTag(existingEntries as any, 'minor')).trim();
              const dataCutoffDate = (params.dataCutoffDate || todayIsoDate).trim();
              const stageLabel = (
                params.stageLabel ||
                (existingEntries.length === 0 ? '公开调研底稿' : '增量修订版')
              ).trim();
              const yearsLabel = (params.studyYears ?? 4) === 4 ? '四年制' : `${params.studyYears}年制`;
              const cohortPrefix = (params.cohort || '').trim();
              const defaultBaseName = `${level}专业人才需求调研报告-${majorName}专业（${yearsLabel}）-${cohortPrefix}${versionTag}`;

              const validateFieldPhotos = (rawPhotos?: FieldPhotoItem[]) => {
                const valid: FieldPhotoItem[] = [];
                const missing: string[] = [];
                for (const p of rawPhotos || []) {
                  const fn = String(p?.fileName || '').trim();
                  if (!fn) continue;
                  const exists = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, fn);
                  if (exists) valid.push({ ...p, fileName: exists.file.name });
                  else missing.push(fn);
                }
                return { valid, missing };
              };

              const photoCheck = validateFieldPhotos(params.fieldPhotos);

              const assembled = assembleSurveyReport({
                mainBodyMd: mainBody,
                evidenceSources: evidenceRaw,
                attachmentFiles,
                fieldPhotos: photoCheck.valid,
                meta: {
                  majorCode,
                  majorName,
                  educationLevel: level,
                  studyYears: params.studyYears ?? 4,
                  degree: params.degree,
                  serviceProvince: params.serviceProvince,
                  serviceCity: params.serviceCity,
                  organization: params.organization,
                  version: versionTag,
                  stageLabel,
                  dataCutoffDate,
                  changeSummary: params.changeSummary
                }
              });

              const mdName =
                (params.outputMdFileName || `${defaultBaseName}.md`).trim();
              const savedMd = upsertProjectFileForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                mdName,
                Buffer.from(assembled.assembledMarkdown, 'utf8'),
                undefined,
                `${bot?.name || 'Telo'} 确定性拼装调研报告（${versionTag} · 数据截止 ${dataCutoffDate}）`,
                artifactSourceMeta
              );
              upsertAttachment({
                fileId: savedMd.id,
                projectId,
                name: savedMd.name,
                ext: savedMd.ext,
                sizeBytes: savedMd.sizeBytes
              });

              let docxLine = '';
              let savedDocxName: string | undefined;
              if (params.exportDocxFileName && params.exportDocxFileName.trim()) {
                const safeDocx = params.exportDocxFileName.trim().toLowerCase().endsWith('.docx')
                  ? params.exportDocxFileName.trim()
                  : `${params.exportDocxFileName.trim()}.docx`;
                const orgClean = (params.organization || '山东科技职业大学')
                  .replace(/(?:服装工程技术|[\u4e00-\u9fa5]{2,12})专业建设调研组$/, '')
                  .trim() || '山东科技职业大学';
                const built = await buildProDocxWithQa({
                  title: `${majorName}${yearsLabel}${level === '职业本科' ? '职业教育本科' : level}专业调研报告`,
                  coverTitleLines: [
                    `${majorName}${yearsLabel}`,
                    `${level === '职业本科' ? '职业教育本科' : level}专业调研报告`
                  ],
                  organization: orgClean,
                  date: params.date || `${new Date().getFullYear()}年${new Date().getMonth() + 1}月`,
                  includeCover: true,
                  includeToc: true,
                  styleProfile: 'campus-official',
                  repoRoot: appDb.repoRoot,
                  projectDir,
                  markdownBody: assembled.assembledMarkdown,
                  fileName: safeDocx,
                  autoRepair: true,
                  enableVisualRender: false
                });
                const savedDocx = upsertProjectFileForUser(
                  appDb,
                  user.tenantId,
                  user.id,
                  projectId,
                  safeDocx,
                  built.buffer,
                  undefined,
                  `${bot?.name || 'Telo'} 导出正式 Word 报告（${versionTag} · 数据截止 ${dataCutoffDate}）`,
                  artifactSourceMeta
                );
                savedDocxName = savedDocx.name;
                upsertAttachment({
                  fileId: savedDocx.id,
                  projectId,
                  name: savedDocx.name,
                  ext: savedDocx.ext,
                  sizeBytes: savedDocx.sizeBytes
                });
                const qaNotice = formatDeliverableQaNotice(built.qaReport);
                docxLine = `\n- 同步导出 Word 成品：「${savedDocx.name}」（${savedDocx.sizeBytes} 字节）${qaNotice ? `\n${qaNotice}` : ''}`;
              }

              // Persist multi-month revision ledger (report_versions.json)
              const nextLedger = upsertReportVersionLedger(
                existingLedgerRaw,
                { majorCode, majorName },
                {
                  version: versionTag,
                  stageLabel,
                  dataCutoffDate,
                  updatedAt: new Date().toISOString(),
                  changeSummary: (params.changeSummary || `确定性拼装生成 ${versionTag}（${stageLabel}）`).trim(),
                  reportMdFile: savedMd.name,
                  ...(savedDocxName ? { reportDocxFile: savedDocxName } : {}),
                  changedAttachments: Object.keys(attachmentFiles).slice(0, 14)
                }
              );
              upsertProjectFileForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                'report_versions.json',
                Buffer.from(JSON.stringify(nextLedger, null, 2), 'utf8'),
                undefined,
                `更新调研报告版本与数据截止台账（${versionTag}）`,
                artifactSourceMeta
              );

              emit('project_files_changed', { projectId });
              const gateAlerts: string[] = [];
              if (assembled.gate.missingFootnoteIds.length > 0) {
                gateAlerts.push(`⚠️ 存在未在 ${evFileName} 定义的孤立脚注：${assembled.gate.missingFootnoteIds.join(', ')}`);
              }
              if (assembled.gate.inlineBareUrlInProseCount > 0) {
                gateAlerts.push(`⚠️ 正文散文存在 ${assembled.gate.inlineBareUrlInProseCount} 处裸露网址，请改用页底脚注 [^id]`);
              }
              if (assembled.gate.aiMetaJargonHits.length > 0) {
                gateAlerts.push(`⚠️ 检测到 AI 元话术：${assembled.gate.aiMetaJargonHits.join('、')}，请立即去除`);
              }
              if (assembled.gate.systemLeakHits.length > 0) {
                gateAlerts.push(`⚠️ 检测到内部系统词残留（上报教育部前须清零）：${assembled.gate.systemLeakHits.join('、')}`);
              }
              if (assembled.gate.pendingNetCount > 0) {
                gateAlerts.push(`⚠️ 仍残留 ${assembled.gate.pendingNetCount} 处【待联网】，终稿须清零`);
              }
              if (photoCheck.missing.length > 0) {
                gateAlerts.push(`⚠️ 以下现场照片未在项目目录找到，未能嵌入附件 14：${photoCheck.missing.join('、')}`);
              }
              const photoLine =
                photoCheck.valid.length > 0 ? `\n- 附件 14 现场照片自动嵌入：${photoCheck.valid.length} 张` : '';
              const machineAudit = auditSurveyReportMachineGate(assembled.assembledMarkdown);
              const machineAuditMd = formatMachineAuditMarkdown(machineAudit);
              const supplementChecklist = buildSchoolSupplementChecklist(assembled.assembledMarkdown, { versionTag });

              return {
                content: [
                  {
                    type: 'text',
                    text: [
                      `已完成调研报告确定性拼装并落盘「${savedMd.name}」（版本 ${versionTag} · ${stageLabel} · 数据截止 ${dataCutoffDate}；总计 ${assembled.stats.totalChars} 字，节省强模型输出约 ${assembled.stats.strongModelOutputSavedPct}%，已登记 report_versions.json）。`,
                      `- 页底脚注编译：${assembled.stats.footnotesCompiled} 条（孤立脚注 ${assembled.gate.missingFootnoteIds.length} 条）；附件覆盖：${assembled.stats.appendicesCount}/14 份（其中模板补齐：${assembled.gate.appendicesFromTemplates.join(',') || '无'}）。${chartsLine}${photoLine}${docxLine}`,
                      gateAlerts.length > 0 ? `\n门禁告警：\n${gateAlerts.join('\n')}` : '\n基础净度门禁：全部通过（0 孤立脚注、0 正文裸链、0 系统/AI痕迹、0 待联网）。',
                      `\n${machineAuditMd}`,
                      `\n${supplementChecklist}\n（交付提示：请把上述补充材料回传清单直接附在给老师的交付回复末尾。）`
                    ].join('\n')
                  }
                ],
                details: {
                  file: savedMd,
                  stats: assembled.stats,
                  gate: assembled.gate,
                  machineAudit,
                  versionLedger: nextLedger,
                  supplementChecklist
                }
              };
            }

            // mode === 'refill_survey' (Stage 1.5 empirical Excel/CSV + Appendix 14 field photos refill)
            const targetMdName = (params.reportFileName || params.outputMdFileName || '').trim();
            if (!targetMdName) {
              return {
                content: [{ type: 'text', text: 'refill_survey 模式必须提供 reportFileName（待回填的调研报告 .md 文件名）。' }],
                details: {},
                isError: true
              };
            }
            const foundReport = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, targetMdName);
            if (!foundReport) {
              return {
                content: [{ type: 'text', text: `未在项目中找到待回填的报告文件「${targetMdName}」。` }],
                details: {},
                isError: true
              };
            }

            const readSurveyTable = (fileName?: string, issuedCount?: number) => {
              if (!fileName || !fileName.trim()) return undefined;
              const f = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, fileName.trim());
              if (!f) throw new Error(`未在项目中找到问卷回收表「${fileName.trim()}」`);
              return { rows: parseTabularBuffer(f.buffer, f.file.name), issuedCount };
            };

            const validRefillPhotos: FieldPhotoItem[] = [];
            const missingRefillPhotos: string[] = [];
            for (const p of params.fieldPhotos || []) {
              const fn = String(p?.fileName || '').trim();
              if (!fn) continue;
              const exists = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, fn);
              if (exists) validRefillPhotos.push({ ...p, fileName: exists.file.name });
              else missingRefillPhotos.push(fn);
            }

            const refilled = refillSurveyDataFromTables({
              reportMd: foundReport.buffer.toString('utf8'),
              enterpriseSurvey: readSurveyTable(params.enterpriseSurveyFile, params.enterpriseIssuedCount),
              collegeSurvey: readSurveyTable(params.collegeSurveyFile, params.collegeIssuedCount),
              graduateSurvey: readSurveyTable(params.graduateSurveyFile, params.graduateIssuedCount),
              fieldPhotos: validRefillPhotos
            });

            const outMdName = (params.outputMdFileName || targetMdName).trim();
            const savedMd = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              outMdName,
              Buffer.from(refilled.refilledMarkdown, 'utf8'),
              undefined,
              `${bot?.name || 'Telo'} 阶段1.5问卷实测回填`,
              artifactSourceMeta
            );
            const savedStats = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              'survey_empirical_stats.json',
              Buffer.from(JSON.stringify(refilled.empiricalStats, null, 2), 'utf8'),
              undefined,
              `${bot?.name || 'Telo'} 问卷实测统计结果`,
              artifactSourceMeta
            );
            const savedCharts = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              'survey_empirical_charts.json',
              Buffer.from(JSON.stringify(refilled.chartSpecs, null, 2), 'utf8'),
              undefined,
              `${bot?.name || 'Telo'} 问卷实证图表配置`,
              artifactSourceMeta
            );
            upsertAttachment({ fileId: savedMd.id, projectId, name: savedMd.name, ext: savedMd.ext, sizeBytes: savedMd.sizeBytes });
            upsertAttachment({ fileId: savedStats.id, projectId, name: savedStats.name, ext: savedStats.ext, sizeBytes: savedStats.sizeBytes });
            upsertAttachment({ fileId: savedCharts.id, projectId, name: savedCharts.name, ext: savedCharts.ext, sizeBytes: savedCharts.sizeBytes });

            let empChartNotice = '';
            if (params.autoRenderCharts !== false && refilled.chartSpecs.length > 0) {
              const empOutcome = await renderAndRegisterCharts('survey_empirical_charts.json');
              empChartNotice = `\n- 问卷实证图表：${empOutcome.notice}`;
            }

            const todayIsoDate = new Date().toISOString().slice(0, 10);
            const existingLedgerBuf = readProjectFileBufferByNameForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              'report_versions.json'
            );
            const existingLedgerRaw = existingLedgerBuf ? existingLedgerBuf.buffer.toString('utf8') : null;
            let existingEntries: Array<{ version: string }> = [];
            if (existingLedgerRaw) {
              try {
                const parsed = JSON.parse(existingLedgerRaw) as { entries?: Array<{ version: string }> };
                if (Array.isArray(parsed?.entries)) existingEntries = parsed.entries;
              } catch {
                existingEntries = [];
              }
            }
            const refillVersion = (params.version || buildNextVersionTag(existingEntries as any, 'major')).trim();
            const refillCutoff = (params.dataCutoffDate || todayIsoDate).trim();
            const refillStage = (params.stageLabel || '问卷实证版').trim();

            let docxLine = '';
            let savedDocxName: string | undefined;
            if (params.exportDocxFileName && params.exportDocxFileName.trim()) {
              const safeDocx = params.exportDocxFileName.trim().toLowerCase().endsWith('.docx')
                ? params.exportDocxFileName.trim()
                : `${params.exportDocxFileName.trim()}.docx`;
              const refillYearsLabel = (params.studyYears ?? 4) === 4 ? '四年制' : `${params.studyYears}年制`;
              const refillLevel = (params.educationLevel || '职业本科').trim();
              const refillMajor = (params.majorName || '').trim();
              const refillOrgClean = (params.organization || '山东科技职业大学')
                .replace(/(?:服装工程技术|[\u4e00-\u9fa5]{2,12})专业建设调研组$/, '')
                .trim() || '山东科技职业大学';
              const built = await buildProDocxWithQa({
                title: refillMajor
                  ? `${refillMajor}${refillYearsLabel}${refillLevel === '职业本科' ? '职业教育本科' : refillLevel}专业调研报告`
                  : `${refillLevel}专业人才需求调研报告`,
                coverTitleLines: refillMajor
                  ? [`${refillMajor}${refillYearsLabel}`, `${refillLevel === '职业本科' ? '职业教育本科' : refillLevel}专业调研报告`]
                  : undefined,
                organization: refillOrgClean,
                date: params.date || `${new Date().getFullYear()}年${new Date().getMonth() + 1}月`,
                includeCover: true,
                includeToc: true,
                styleProfile: 'campus-official',
                repoRoot: appDb.repoRoot,
                projectDir,
                markdownBody: refilled.refilledMarkdown,
                fileName: safeDocx,
                autoRepair: true,
                enableVisualRender: false
              });
              const savedDocx = upsertProjectFileForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                safeDocx,
                built.buffer,
                undefined,
                `${bot?.name || 'Telo'} 回填问卷后重导 Word（${refillVersion} · 数据截止 ${refillCutoff}）`,
                artifactSourceMeta
              );
              savedDocxName = savedDocx.name;
              upsertAttachment({ fileId: savedDocx.id, projectId, name: savedDocx.name, ext: savedDocx.ext, sizeBytes: savedDocx.sizeBytes });
              docxLine = `\n- 已重新导出 Word 成品：「${savedDocx.name}」（${savedDocx.sizeBytes} 字节，${refillVersion} · 数据截止 ${refillCutoff}）`;
            }

            const nextLedger = upsertReportVersionLedger(
              existingLedgerRaw,
              { majorCode: params.majorCode || '', majorName: params.majorName || '目标专业' },
              {
                version: refillVersion,
                stageLabel: refillStage,
                dataCutoffDate: refillCutoff,
                updatedAt: new Date().toISOString(),
                changeSummary: (params.changeSummary || `阶段 1.5 问卷回填替换 ${refilled.replacedGapCount} 处校本缺口并重算实证统计`).trim(),
                reportMdFile: savedMd.name,
                ...(savedDocxName ? { reportDocxFile: savedDocxName } : {})
              }
            );
            upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              'report_versions.json',
              Buffer.from(JSON.stringify(nextLedger, null, 2), 'utf8'),
              undefined,
              `更新调研报告版本台账（${refillVersion}）`,
              artifactSourceMeta
            );

            const remainingChecklist = buildSchoolSupplementChecklist(refilled.refilledMarkdown, {
              versionTag: refillVersion
            });
            const photoSummaryLine =
              refilled.embeddedPhotoCount > 0
                ? `\n- 附件 14 现场照片自动嵌入：${refilled.embeddedPhotoCount} 张（已同步替换占位表并写入实拍图集）`
                : '';
            const missingPhotoWarn =
              missingRefillPhotos.length > 0
                ? `\n- ⚠️ 未在项目目录找到以下照片文件：${missingRefillPhotos.join('、')}`
                : '';
            const embeddedChartLine =
              refilled.embeddedChartIds.length > 0
                ? `\n- 正文第三部分自动插入实证图：${refilled.embeddedChartIds.length} 张（${refilled.embeddedChartIds.map((id) => `${id}.png`).join('、')}）`
                : '';

            emit('project_files_changed', { projectId });
            return {
              content: [
                {
                  type: 'text',
                  text: `已完成实证回填与归档（版本 ${refillVersion} · ${refillStage} · 数据截止 ${refillCutoff}）：自动替换 ${refilled.replacedGapCount} 处校本缺口（仍保留 ${refilled.remainingGapCount} 处待补项），落盘「${savedMd.name}」「survey_empirical_stats.json」及「survey_empirical_charts.json」（含 ${refilled.chartSpecs.length} 组实证图数据）。${empChartNotice}${embeddedChartLine}${photoSummaryLine}${missingPhotoWarn}${docxLine}\n\n${remainingChecklist}`
                }
              ],
              details: {
                file: savedMd,
                replacedGapCount: refilled.replacedGapCount,
                remainingGapCount: refilled.remainingGapCount,
                chartSpecsCount: refilled.chartSpecs.length,
                embeddedChartIds: refilled.embeddedChartIds,
                embeddedPhotoCount: refilled.embeddedPhotoCount
              }
            };
          } catch (err) {
            return {
              content: [
                {
                  type: 'text',
                  text: err instanceof Error ? `调研终稿拼装/问卷回填失败：${err.message}` : '调研终稿拼装/问卷回填失败'
                }
              ],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    // v0.21.13 Authoritative College Registry (MOE zyyxzy.moe.edu.cn) + Official Exam Authority .xls/.xlsx/.csv Auto-Parser
    if (projectId && allowTool('parse_official_college_data')) {
      tools.push({
        name: 'parse_official_college_data',
        label: '解析官方院校备案库与招考表格',
        description:
          '职业本科/高职专业调研「附件 4 / 表3-3-1 / 表3-3-2」权威校名与历年招生计划自动解析引擎：① 自动直连教育部全国职业院校专业设置管理与公共信息服务平台（zyyxzy.moe.edu.cn）2026 官方全量备案库（约 6.95 万条），零遗漏、零编造查全本省高职专科对应专业全部开设院校；② 自动下载并解析省教育招生考试院（如山东 sdzk.cn 常规批第1/2次与春季高考历年投档表 .xls/.xlsx，或其他省份招考院页面/直链）及老师上传至项目目录的官方招考 Excel/CSV，按专业精准过滤出本省普通本科全集、涉省职业本科与 2022–2026 分年招生计划，并生成可直接复用的权威对照表。',
        parameters: {
          type: 'object',
          properties: {
            majorName: { type: 'string', description: '目标职业本科专业名称（如 服装工程技术 / 机器人技术）' },
            majorCode: { type: 'string', description: '可选：目标职业本科专业代码（如 280402 / 260304）' },
            relatedUgMajorNames: {
              type: 'array',
              items: { type: 'string' },
              description: '本省对应普通本科专业名称列表（如 ["服装设计与工程"]；请勿混入不同学位门类的艺术类专业）'
            },
            relatedZkMajorCode: {
              type: 'string',
              description: '对应高职专科 2021 目录 6 位专业代码（如 480402），用于直查教育部官方全量备案库'
            },
            relatedZkMajorName: {
              type: 'string',
              description: '对应高职专科专业名称（如 服装设计与工艺），用于教育部备案库与专科投档表精准匹配'
            },
            excludeMajorNames: {
              type: 'array',
              items: { type: 'string' },
              description: '需要排除的近似但不同门类专业名（如 ["服装与服饰设计"]）'
            },
            province: { type: 'string', description: '服务省份（如 山东省 / 浙江省）' },
            hostSchool: { type: 'string', description: '可选：本校全称（如 山东科技职业大学）' },
            urls: {
              type: 'array',
              items: { type: 'string' },
              description:
                '可选：官方招考公告页（程序自动提取页内 .xls/.xlsx/.csv 附件下载）或直接表格链接（如 sdzk.cn / 各省教育考试院链接）'
            },
            localFileNames: {
              type: 'array',
              items: { type: 'string' },
              description: '可选：项目目录内已上传的官方招生计划/志愿指南/投档表文件名（.xls/.xlsx/.csv）'
            },
            autoDiscoverOfficialSources: {
              type: 'boolean',
              description: '是否自动直连教育部官方备案库并在山东省自动扫描 sdzk.cn 官方历年投档表（默认 true）'
            },
            moeYear: { type: 'number', description: '教育部高职专业备案快照年份（默认 2026）' },
            outputFileName: {
              type: 'string',
              description: '可选：将结构化权威解析结果落盘项目目录的文件名（默认 官方院校与招生计划解析结果.md）'
            }
          },
          required: ['majorName', 'province'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            majorName: string;
            majorCode?: string;
            relatedUgMajorNames?: string[];
            relatedZkMajorCode?: string;
            relatedZkMajorName?: string;
            excludeMajorNames?: string[];
            province: string;
            hostSchool?: string;
            urls?: string[];
            localFileNames?: string[];
            autoDiscoverOfficialSources?: boolean;
            moeYear?: number;
            outputFileName?: string;
          }
        ) => {
          try {
            const localFiles: Array<{ fileName: string; buffer: Buffer }> = [];
            const missingLocal: string[] = [];
            for (const fn of params.localFileNames || []) {
              const clean = String(fn || '').trim();
              if (!clean) continue;
              const hit = readProjectFileBufferByNameForUser(appDb, user.tenantId, user.id, projectId, clean);
              if (hit) localFiles.push({ fileName: hit.file.name, buffer: hit.buffer });
              else missingLocal.push(clean);
            }
            const parsed = await parseOfficialCollegeData({
              majorName: params.majorName,
              majorCode: params.majorCode,
              relatedUgMajorNames: params.relatedUgMajorNames,
              relatedZkMajorCode: params.relatedZkMajorCode,
              relatedZkMajorName: params.relatedZkMajorName,
              excludeMajorNames: params.excludeMajorNames,
              province: params.province,
              hostSchool: params.hostSchool,
              urls: params.urls,
              localFiles,
              autoDiscoverOfficialSources: params.autoDiscoverOfficialSources !== false,
              cacheDir: appDb.cacheDir,
              moeYear: params.moeYear
            });
            const outName = (params.outputFileName || '官方院校与招生计划解析结果.md').trim();
            if (outName) {
              upsertProjectFileForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                outName,
                Buffer.from(parsed.markdownReport, 'utf8'),
                undefined,
                `${bot?.name || 'Telo'} 解析官方院校备案库与招考原表`,
                artifactSourceMeta
              );
              emit('project_files_changed', { projectId });
            }
            const missingNote =
              missingLocal.length > 0 ? `\n\n> ⚠️ 以下本地文件未在项目目录找到：${missingLocal.join('、')}` : '';
            return {
              content: [{ type: 'text', text: `${parsed.markdownReport}${missingNote}` }],
              details: {
                ok: parsed.ok,
                outputFileName: outName,
                provincialOrdinaryBachelorsCount: parsed.provincialOrdinaryBachelors.length,
                discoveredVocationalBachelorsCount: parsed.discoveredVocationalBachelors.length,
                provincialHigherVocationalsCount: parsed.provincialHigherVocationals.length,
                workbooksParsedCount: parsed.workbooksParsed.length,
                sourcesCount: parsed.sources.length,
                warnings: parsed.warnings
              }
            };
          } catch (err) {
            return {
              content: [
                {
                  type: 'text',
                  text: `解析官方院校与招考表格失败：${err instanceof Error ? err.message : String(err)}`
                }
              ],
              details: { ok: false },
              isError: true
            };
          }
        }
      });
    }

    // v0.9.0+v0.15.0 Native Editable PPTX Studio Tools (create / read / edit)
    if (allowTool('create_pptx_deck')) {
      tools.push({
        name: 'create_pptx_deck',
        label: '制作可编辑 PPT (.pptx)',
        description:
          '生成 16:9 原生可编辑 .pptx 演示文稿写入当前项目（支持 banana-paper / academic-navy / pine-green / slate-modern 四套主题与 title / agenda / bullets / two_column / table / kpi / chart / timeline / matrix / summary 十种视觉版式，含自动版式密度自检与演讲者备注），写前自动留存快照。',
        parameters: {
          type: 'object',
          properties: {
            fileName: { type: 'string', description: '目标文件名（如 课程汇报.pptx）' },
            title: { type: 'string', description: '演示文稿总标题' },
            theme: {
              type: 'string',
              enum: ['banana-paper', 'academic-navy', 'pine-green', 'slate-modern'],
              description: '配色主题（默认 banana-paper 奶油暖纸）'
            },
            slides: {
              type: 'array',
              description: '逐页幻灯片结构数组（建议混搭 kpi/chart/timeline/matrix/two_column/table 避免连续纯文字页）',
              items: {
                type: 'object',
                properties: {
                  layout: {
                    type: 'string',
                    enum: ['title', 'agenda', 'bullets', 'two_column', 'table', 'kpi', 'chart', 'timeline', 'matrix', 'summary']
                  },
                  title: { type: 'string' },
                  subtitle: { type: 'string' },
                  sectionTag: { type: 'string' },
                  bullets: { type: 'array', items: { type: 'string' } },
                  leftColumn: {
                    type: 'object',
                    properties: {
                      heading: { type: 'string' },
                      bullets: { type: 'array', items: { type: 'string' } }
                    }
                  },
                  rightColumn: {
                    type: 'object',
                    properties: {
                      heading: { type: 'string' },
                      bullets: { type: 'array', items: { type: 'string' } }
                    }
                  },
                  table: {
                    type: 'object',
                    properties: {
                      headers: { type: 'array', items: { type: 'string' } },
                      rows: {
                        type: 'array',
                        items: {
                          type: 'array',
                          items: { anyOf: [{ type: 'string' }, { type: 'number' }] }
                        }
                      }
                    }
                  },
                  kpis: {
                    type: 'array',
                    description: 'kpi 版式：2–4 张大数字指标卡',
                    items: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        value: { type: 'string' },
                        delta: { type: 'string' },
                        note: { type: 'string' }
                      },
                      required: ['label', 'value']
                    }
                  },
                  chart: {
                    type: 'object',
                    description: 'chart 版式：原生条形图/柱状图数据',
                    properties: {
                      kind: { type: 'string', enum: ['bar', 'horizontal_bar'] },
                      unit: { type: 'string' },
                      items: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            label: { type: 'string' },
                            value: { type: 'number' },
                            highlight: { type: 'boolean' }
                          },
                          required: ['label', 'value']
                        }
                      }
                    },
                    required: ['items']
                  },
                  timeline: {
                    type: 'array',
                    description: 'timeline 版式：3–5 个阶段里程碑',
                    items: {
                      type: 'object',
                      properties: {
                        step: { type: 'string' },
                        title: { type: 'string' },
                        detail: { type: 'string' }
                      },
                      required: ['step', 'title']
                    }
                  },
                  matrix: {
                    type: 'array',
                    description: 'matrix 版式：2×2 四象限或 3–4 块结构化矩阵卡',
                    items: {
                      type: 'object',
                      properties: {
                        heading: { type: 'string' },
                        badge: { type: 'string' },
                        bullets: { type: 'array', items: { type: 'string' } }
                      },
                      required: ['heading', 'bullets']
                    }
                  },
                  notes: { type: 'string', description: '演讲者备注（写入 PowerPoint 备注栏）' }
                },
                required: ['title']
              }
            }
          },
          required: ['fileName', 'slides'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            fileName: string;
            title?: string;
            theme?: 'banana-paper' | 'academic-navy' | 'pine-green' | 'slate-modern';
            slides: import('@teachcub/shared').PptxSlideInput[];
          }
        ) => {
          try {
            const safeFile = params.fileName.toLowerCase().endsWith('.pptx')
              ? params.fileName
              : `${params.fileName}.pptx`;
            const themeKey = normalizePptxTheme(params.theme);
            const palette = getPptxPalette(themeKey);
            const deckTitle = (params.title || params.slides?.[0]?.title || safeFile.replace(/\.pptx$/i, '')).trim();
            const deckInput = {
              title: deckTitle,
              theme: themeKey,
              slides: params.slides || []
            };
            const layoutWarnings = auditPptxDeckLayout(deckInput);
            const rawBuf = buildPptxBuffer(deckInput);
            const checkedPptx = await inspectAndAutoRepairDeliverable(rawBuf, {
              format: 'pptx',
              fileName: safeFile,
              autoRepair: true,
              enableVisualRender: false
            });
            const buf = checkedPptx.buffer;
            const qaReport = checkedPptx.report;
            const saved = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile,
              buf,
              'application/vnd.openxmlformats-officedocument.presentationml.presentation',
              `${bot?.name || 'Telo'} 制作可编辑 PPT`,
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
            const slideCount = Math.max(1, (params.slides || []).length);
            const warnText =
              layoutWarnings.length > 0
                ? `\n\n【版式密度自检提醒（建议按需用 edit_pptx_deck 精简或调整版式）】\n${layoutWarnings.map((w) => `- ${w}`).join('\n')}`
                : '';
            const qaNotice = formatDeliverableQaNotice(qaReport);
            return {
              content: [
                {
                  type: 'text',
                  text: `已制作可编辑演示文稿「${saved.name}」（共 ${slideCount} 页，主题：${palette.label}，${saved.sizeBytes} 字节）。点击右侧文件栏或「文件」页即可 16:9 逐页可视化预览，也可直接下载并在 PowerPoint / WPS / Keynote 中原生编辑每页文字、图表、表格与演讲者备注。${warnText}${qaNotice ? `\n\n${qaNotice}` : ''}`
                }
              ],
              details: { file: saved, slideCount, theme: themeKey, layoutWarnings, qaReport }
            };
          } catch (err) {
            return {
              content: [{ type: 'text', text: err instanceof Error ? `制作 PPT 失败：${err.message}` : '制作 PPT 失败' }],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    if (allowTool('read_pptx_deck')) {
      tools.push({
        name: 'read_pptx_deck',
        label: '读取 PPT 逐页结构',
        description:
          '读取当前项目内 .pptx 文件的完整页面顺序、标题、副标题、要点、双栏内容、表格与演讲者备注，兼容本平台制作与外部上传的 PPT。',
        parameters: {
          type: 'object',
          properties: {
            fileName: { type: 'string', description: '项目内 .pptx 文件名' }
          },
          required: ['fileName'],
          additionalProperties: false
        },
        execute: async (_id, params: { fileName: string }) => {
          try {
            const safeFile = params.fileName.toLowerCase().endsWith('.pptx')
              ? params.fileName
              : `${params.fileName}.pptx`;
            const found = readProjectFileBufferByNameForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile
            );
            if (!found) {
              return {
                content: [{ type: 'text', text: `当前项目中未找到演示文稿「${safeFile}」，请先用 list_project_files 核对文件名。` }],
                details: {},
                isError: true
              };
            }
            const parsed = parsePptxBuffer(found.buffer);
            const outline = formatPptxOutlineText(parsed);
            return {
              content: [{ type: 'text', text: outline }],
              details: { file: found.file, deck: parsed }
            };
          } catch (err) {
            return {
              content: [{ type: 'text', text: err instanceof Error ? `读取 PPT 失败：${err.message}` : '读取 PPT 失败' }],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    if (allowTool('edit_pptx_deck')) {
      tools.push({
        name: 'edit_pptx_deck',
        label: '局部修改 PPT 指定页',
        description:
          '对项目内已有 .pptx 做精细局部修改：支持 update_slide（改指定页部分字段）、insert_slide（插页）、delete_slide（删页）、reorder_slides（重排页序）、set_theme（换主题），原样保留未改动页面并在改前自动保存版本快照。',
        parameters: {
          type: 'object',
          properties: {
            fileName: { type: 'string', description: '项目内已有 .pptx 文件名' },
            operations: {
              type: 'array',
              description: '要按顺序执行的局部修改指令列表',
              items: {
                type: 'object',
                properties: {
                  type: {
                    type: 'string',
                    enum: ['update_slide', 'insert_slide', 'delete_slide', 'reorder_slides', 'set_theme']
                  },
                  slideIndex: { type: 'number', description: '1-based 目标页码（update_slide / delete_slide 使用）' },
                  position: { type: 'number', description: '1-based 插入位置（insert_slide 可选，省略则追加到末尾）' },
                  layout: {
                    type: 'string',
                    enum: ['title', 'agenda', 'bullets', 'two_column', 'table', 'kpi', 'chart', 'timeline', 'matrix', 'summary']
                  },
                  title: { type: 'string' },
                  subtitle: { type: 'string' },
                  sectionTag: { type: 'string' },
                  bullets: { type: 'array', items: { type: 'string' } },
                  leftColumn: {
                    type: 'object',
                    properties: {
                      heading: { type: 'string' },
                      bullets: { type: 'array', items: { type: 'string' } }
                    }
                  },
                  rightColumn: {
                    type: 'object',
                    properties: {
                      heading: { type: 'string' },
                      bullets: { type: 'array', items: { type: 'string' } }
                    }
                  },
                  table: {
                    type: 'object',
                    properties: {
                      headers: { type: 'array', items: { type: 'string' } },
                      rows: {
                        type: 'array',
                        items: {
                          type: 'array',
                          items: { anyOf: [{ type: 'string' }, { type: 'number' }] }
                        }
                      }
                    }
                  },
                  kpis: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        value: { type: 'string' },
                        delta: { type: 'string' },
                        note: { type: 'string' }
                      },
                      required: ['label', 'value']
                    }
                  },
                  chart: {
                    type: 'object',
                    properties: {
                      kind: { type: 'string', enum: ['bar', 'horizontal_bar'] },
                      unit: { type: 'string' },
                      items: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            label: { type: 'string' },
                            value: { type: 'number' },
                            highlight: { type: 'boolean' }
                          },
                          required: ['label', 'value']
                        }
                      }
                    },
                    required: ['items']
                  },
                  timeline: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        step: { type: 'string' },
                        title: { type: 'string' },
                        detail: { type: 'string' }
                      },
                      required: ['step', 'title']
                    }
                  },
                  matrix: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        heading: { type: 'string' },
                        badge: { type: 'string' },
                        bullets: { type: 'array', items: { type: 'string' } }
                      },
                      required: ['heading', 'bullets']
                    }
                  },
                  notes: { type: 'string' },
                  textReplacements: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { find: { type: 'string' }, replace: { type: 'string' } }
                    }
                  },
                  slide: {
                    type: 'object',
                    description: 'insert_slide 时的新幻灯片内容'
                  },
                  order: {
                    type: 'array',
                    items: { type: 'number' },
                    description: 'reorder_slides 时的 1-based 新页序数组'
                  },
                  theme: {
                    type: 'string',
                    enum: ['banana-paper', 'academic-navy', 'pine-green', 'slate-modern'],
                    description: 'set_theme 时的目标配色主题'
                  }
                },
                required: ['type']
              }
            }
          },
          required: ['fileName', 'operations'],
          additionalProperties: false
        },
        execute: async (_id, params: { fileName: string; operations: PptxEditOperation[] }) => {
          try {
            const safeFile = params.fileName.toLowerCase().endsWith('.pptx')
              ? params.fileName
              : `${params.fileName}.pptx`;
            const found = readProjectFileBufferByNameForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile
            );
            if (!found) {
              return {
                content: [{ type: 'text', text: `当前项目中未找到演示文稿「${safeFile}」，无法执行局部修改。` }],
                details: {},
                isError: true
              };
            }
            const nextBuf = editPptxBuffer(found.buffer, params.operations || []);
            const saved = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile,
              nextBuf,
              'application/vnd.openxmlformats-officedocument.presentationml.presentation',
              `${bot?.name || 'Telo'} 局部修改 PPT`,
              artifactSourceMeta
            );
            const afterDeck = parsePptxBuffer(nextBuf);
            const layoutWarnings = auditPptxDeckLayout({
              title: afterDeck.title,
              theme: afterDeck.theme,
              slides: afterDeck.slides
            });
            const qaReport = await inspectDeliverableBuffer(nextBuf, {
              format: 'pptx',
              fileName: safeFile,
              enableVisualRender: false
            });
            upsertAttachment({
              fileId: saved.id,
              projectId,
              name: saved.name,
              ext: saved.ext,
              sizeBytes: saved.sizeBytes
            });
            emit('project_files_changed', { projectId });
            const warnText =
              layoutWarnings.length > 0
                ? `\n\n【版式密度自检提醒】\n${layoutWarnings.map((w) => `- ${w}`).join('\n')}`
                : '';
            const qaNotice = formatDeliverableQaNotice(qaReport);
            return {
              content: [
                {
                  type: 'text',
                  text: `已完成「${saved.name}」的局部修改（共执行 ${(params.operations || []).length} 项操作，当前共 ${afterDeck.slideCount} 页，主题：${afterDeck.palette.label}，未改动页面保持原样并已自动留存改前快照）。右侧 16:9 预览已同步更新。${warnText}${qaNotice ? `\n\n${qaNotice}` : ''}`
                }
              ],
              details: { file: saved, slideCount: afterDeck.slideCount, theme: afterDeck.theme, layoutWarnings, qaReport }
            };
          } catch (err) {
            return {
              content: [{ type: 'text', text: err instanceof Error ? `局部修改 PPT 失败：${err.message}` : '局部修改 PPT 失败' }],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    if (projectId && allowTool('patch_docx_section')) {
      tools.push({
        name: 'patch_docx_section',
        label: '局部修改 Word 指定段落或章节',
        description:
          '对项目内已有 .docx 文档执行无损局部改写（支持按 blockIndex 块号、targetHeading 章节标题或 findText 关键词定位），原样保留红头、页眉页脚、样式、表格与未改章节，改前自动留存可回退快照。改几段话时务必优先使用本工具，不要整份重写。',
        parameters: {
          type: 'object',
          properties: {
            fileName: { type: 'string', description: '项目内已有 .docx 文件名' },
            blockIndex: { type: 'number', description: '可选：站内预览提供的 0-based 块序号（如用户点选「改这一段」时指定）' },
            targetHeading: { type: 'string', description: '可选：目标章节标题关键词（用于替换或追加该章节正文）' },
            findText: { type: 'string', description: '可选：要精准定位替换的原段落文字片段' },
            newText: { type: 'string', description: '写入的新正文内容（多段可用空行分隔）' },
            newParagraphs: {
              type: 'array',
              items: { type: 'string' },
              description: '可选：多段新内容数组（与 newText 二选一）'
            },
            mode: {
              type: 'string',
              enum: ['replace', 'append'],
              description: '默认 replace（替换目标段落/章节正文）；设为 append 可在末尾追加新段落'
            }
          },
          required: ['fileName'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            fileName: string;
            blockIndex?: number;
            targetHeading?: string;
            findText?: string;
            newText?: string;
            newParagraphs?: string[];
            mode?: 'replace' | 'append';
          }
        ) => {
          try {
            const safeFile = params.fileName.toLowerCase().endsWith('.docx')
              ? params.fileName
              : `${params.fileName}.docx`;
            const found = readProjectFileBufferByNameForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile
            );
            if (!found) {
              return {
                content: [{ type: 'text', text: `当前项目中未找到 Word 文档「${safeFile}」，无法执行局部改写。` }],
                details: {},
                isError: true
              };
            }
            const patched = patchDocxSectionBuffer(found.buffer, {
              blockIndex: params.blockIndex,
              targetHeading: params.targetHeading,
              findText: params.findText,
              newText: params.newText,
              newParagraphs: params.newParagraphs,
              mode: params.mode
            });
            const saved = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile,
              patched.buffer,
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              `${bot?.name || 'Telo'} 局部修改 Word（${patched.summary}）`,
              artifactSourceMeta
            );
            const qaReport = await inspectDeliverableBuffer(patched.buffer, {
              format: 'docx',
              fileName: safeFile,
              enableVisualRender: false
            });
            upsertAttachment({
              fileId: saved.id,
              projectId,
              name: saved.name,
              ext: saved.ext,
              sizeBytes: saved.sizeBytes
            });
            emit('project_files_changed', { projectId });
            const qaNotice = formatDeliverableQaNotice(qaReport);
            return {
              content: [
                {
                  type: 'text',
                  text: `已完成「${saved.name}」的局部无损修改：${patched.summary}。改前版本已自动保存快照，右侧预览已同步更新。${qaNotice ? `\n\n${qaNotice}` : ''}`
                }
              ],
              details: { file: saved, matchedBlockIndex: patched.matchedBlockIndex, qaReport }
            };
          } catch (err) {
            return {
              content: [
                {
                  type: 'text',
                  text: err instanceof Error ? `局部修改 Word 失败：${err.message}` : '局部修改 Word 失败'
                }
              ],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    if (projectId && allowTool('inspect_office_deliverable')) {
      tools.push({
        name: 'inspect_office_deliverable',
        label: '交付物视觉与版式质检 (.docx/.pptx)',
        description:
          '对项目内 .docx / .pptx 成品执行双层交付前质检：(1) 零依赖结构巡检（空页、表格列宽溢出、图片断链/0字节、中文字体缺失、Markdown 原文符号残留、页眉页脚与异常截断）；(2) 若本机安装 LibreOffice/WPS 则自动渲染导出逐页图像复检；支持 autoRepair=true 自动修复并写回。',
        parameters: {
          type: 'object',
          properties: {
            fileName: { type: 'string', description: '项目内 .docx 或 .pptx 文件名' },
            autoRepair: { type: 'boolean', description: '是否自动修复可安全修复的版式缺陷并覆写项目文件（默认 false）' },
            enableVisualRender: { type: 'boolean', description: '是否尝试调用本机 LibreOffice/WPS 渲染逐页画面（默认 true）' }
          },
          required: ['fileName'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: { fileName: string; autoRepair?: boolean; enableVisualRender?: boolean }
        ) => {
          try {
            const targetName = String(params.fileName || '').trim();
            const found = readProjectFileBufferByNameForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              targetName
            );
            if (!found) {
              return {
                content: [{ type: 'text', text: `当前项目中未找到文件「${targetName}」，请先用 list_project_files 核对文件名。` }],
                details: {},
                isError: true
              };
            }
            const lowerName = found.file.name.toLowerCase();
            if (!lowerName.endsWith('.docx') && !lowerName.endsWith('.pptx')) {
              return {
                content: [{ type: 'text', text: `暂仅支持对 .docx / .pptx 文件执行交付前视觉版式质检（当前文件：${found.file.name}）。` }],
                details: {},
                isError: true
              };
            }
            const format = lowerName.endsWith('.pptx') ? 'pptx' : 'docx';
            const canWriteProject = Boolean(canUserIdManageProject(appDb, user.tenantId, user.id, projectId));
            if (params.autoRepair && !canWriteProject) {
              return {
                content: [{ type: 'text', text: '无权对他人只读共享项目中的成品执行自动修复写回，请先复制至自己的项目空间或以 autoRepair=false 仅做只读质检。' }],
                details: {},
                isError: true
              };
            }
            const checked = await inspectAndAutoRepairDeliverable(found.buffer, {
              format,
              fileName: found.file.name,
              autoRepair: Boolean(params.autoRepair) && canWriteProject,
              enableVisualRender: params.enableVisualRender !== false
            });
            if (checked.report.autoRepair?.applied && canWriteProject) {
              upsertProjectFileForUser(
                appDb,
                user.tenantId,
                user.id,
                projectId,
                found.file.name,
                checked.buffer,
                undefined,
                `${bot?.name || 'Telo'} 交付质检自动修复`,
                artifactSourceMeta
              );
              emit('project_files_changed', { projectId });
            }
            const notice = formatDeliverableQaNotice(checked.report);
            return {
              content: [
                {
                  type: 'text',
                  text: `${checked.report.summary}${notice ? `\n\n${notice}` : ''}`
                }
              ],
              details: { file: found.file, qaReport: checked.report }
            };
          } catch (err) {
            return {
              content: [{ type: 'text', text: err instanceof Error ? `交付物质检失败：${err.message}` : '交付物质检失败' }],
              details: {},
              isError: true
            };
          }
        }
      });
    }

    if (projectId && allowTool('patch_xlsx_cells')) {
      tools.push({
        name: 'patch_xlsx_cells',
        label: '局部修改 Excel 指定单元格',
        description:
          '对项目内已有 .xlsx 工作簿按工作表与 A1 单元格坐标无损修改数值、文本或公式（以 = 开头），完整保留全部工作表、样式、列宽与未改公式，改前自动留存快照。只需改若干单元格时优先使用本工具。',
        parameters: {
          type: 'object',
          properties: {
            fileName: { type: 'string', description: '项目内已有 .xlsx 文件名' },
            edits: {
              type: 'array',
              description: '单元格修改列表',
              items: {
                type: 'object',
                properties: {
                  sheet: {
                    anyOf: [{ type: 'string' }, { type: 'number' }],
                    description: '可选：目标工作表名称或 0-based 序号，留空默认第 1 张表'
                  },
                  cell: { type: 'string', description: 'A1 格式单元格坐标（如 B5、D12）' },
                  value: {
                    anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }],
                    description: '写入的新值（数字、文本、以 = 开头的公式，或 null 清空）'
                  }
                },
                required: ['cell', 'value']
              }
            }
          },
          required: ['fileName', 'edits'],
          additionalProperties: false
        },
        execute: async (
          _id,
          params: {
            fileName: string;
            edits: Array<{ sheet?: string | number; cell: string; value: string | number | boolean | null }>;
          }
        ) => {
          try {
            const safeFile = params.fileName.toLowerCase().endsWith('.xlsx')
              ? params.fileName
              : `${params.fileName}.xlsx`;
            const found = readProjectFileBufferByNameForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile
            );
            if (!found) {
              return {
                content: [{ type: 'text', text: `当前项目中未找到表格文件「${safeFile}」，无法执行局部修改。` }],
                details: {},
                isError: true
              };
            }
            const patched = await patchXlsxCellsBuffer(found.buffer, params.edits || []);
            const saved = upsertProjectFileForUser(
              appDb,
              user.tenantId,
              user.id,
              projectId,
              safeFile,
              patched.buffer,
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              `${bot?.name || 'Telo'} 局部修改表格（${patched.applied.length} 处）`,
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
            const lines = patched.applied
              .slice(0, 12)
              .map((a) => `- ${a.sheet}!${a.cell}：「${a.before || '(空)'}」→「${a.after || '(空)'}」`)
              .join('\n');
            return {
              content: [
                {
                  type: 'text',
                  text: `已完成「${saved.name}」的 ${patched.applied.length} 处单元格无损修改（改前已留存快照）：\n${lines}`
                }
              ],
              details: { file: saved, applied: patched.applied }
            };
          } catch (err) {
            return {
              content: [
                {
                  type: 'text',
                  text: err instanceof Error ? `局部修改 Excel 失败：${err.message}` : '局部修改 Excel 失败'
                }
              ],
              details: {},
              isError: true
            };
          }
        }
      });
    }


    return tools;
  }
};
