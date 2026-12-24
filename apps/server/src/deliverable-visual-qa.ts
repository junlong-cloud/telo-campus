import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  auditPptxDeckLayout,
  buildZipArchive,
  parsePptxBuffer,
  readZipArchive
} from './pptx-studio.js';

const execFileAsync = promisify(execFile);

export type DeliverableFormat = 'docx' | 'pptx';
export type DeliverableQaSeverity = 'error' | 'warning' | 'info';

export interface DeliverableQaIssue {
  code: string;
  severity: DeliverableQaSeverity;
  page?: number;
  location?: string;
  message: string;
  suggestion: string;
  autoFixable?: boolean;
}

export interface RenderedPageQa {
  page: number;
  imagePath?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  blankSuspected?: boolean;
  notes?: string;
}

export interface VisualRenderQaResult {
  available: boolean;
  renderer: 'libreoffice' | 'wps' | null;
  rendererPath?: string | null;
  reason?: string;
  pagesRendered: number;
  renderedPages: RenderedPageQa[];
}

export interface DeliverableQaStats {
  format: DeliverableFormat;
  sizeBytes: number;
  pageOrSlideCount: number;
  paragraphCount: number;
  tableCount: number;
  imageCount: number;
  brokenImageCount: number;
  cjkCharCount: number;
  hasHeader: boolean;
  hasFooter: boolean;
  markdownResidueCount: number;
}

export interface DeliverableAutoRepairSummary {
  applied: boolean;
  actions: string[];
  fixedIssueCodes: string[];
}

export interface DeliverableQaReport {
  format: DeliverableFormat;
  fileName?: string;
  passed: boolean;
  score: number;
  errorCount: number;
  warningCount: number;
  summary: string;
  issues: DeliverableQaIssue[];
  suggestions: string[];
  stats: DeliverableQaStats;
  visualRender: VisualRenderQaResult;
  autoRepair?: DeliverableAutoRepairSummary;
}

export interface InspectDeliverableOptions {
  format?: DeliverableFormat;
  fileName?: string;
  enableVisualRender?: boolean;
  visualRenderTimeoutMs?: number;
  keepRenderedImagesDir?: string;
}

export interface AutoRepairResult {
  buffer: Buffer;
  repaired: boolean;
  actions: string[];
  fixedIssueCodes: string[];
}

const CJK_RE = /[\u4e00-\u9fff]/;
const CJK_GLOBAL_RE = /[\u4e00-\u9fff]/g;
const CJK_FONT_HINT_RE =
  /(yahei|simsun|simhei|kaiti|fangsong|pingfang|noto\s*(?:sans|serif)\s*(?:sc|tc|cjk)|source\s*han|heiti|songti|dengxian|microsoft\s*jhenghei|wenquanyi|思源|微软雅黑|宋体|黑体|楷体|仿宋|苹方|等线|华文)/i;

const DEFAULT_A4_CONTENT_TWIPS = 9026; // 11906 - 2 * 1440
const DEFAULT_SLIDE_CX = 12192000; // 16:9 13.333 in
const DEFAULT_SLIDE_CY = 6858000; // 16:9 7.5 in

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, n) => {
      const cp = Number(n);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : '';
    });
}

function escapeBasicXmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function resolveRelTargetPath(sourcePart: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, '/');
  if (cleanTarget.startsWith('/')) return cleanTarget.replace(/^\/+/, '');
  const dir = path.posix.dirname(sourcePart);
  return path.posix.normalize(dir === '.' ? cleanTarget : `${dir}/${cleanTarget}`).replace(/^\/+/, '');
}

interface ParsedRelEntry {
  id: string;
  type: string;
  target: string;
  targetMode?: string;
}

function parseRelsXml(xml: string): ParsedRelEntry[] {
  const out: ParsedRelEntry[] = [];
  const re = /<Relationship\b([^>]*?)\/?\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1] || '';
    const id = /\bId="([^"]*)"/i.exec(attrs)?.[1] || '';
    const type = /\bType="([^"]*)"/i.exec(attrs)?.[1] || '';
    const target = /\bTarget="([^"]*)"/i.exec(attrs)?.[1] || '';
    const targetMode = /\bTargetMode="([^"]*)"/i.exec(attrs)?.[1];
    if (id && target) {
      out.push({ id, type, target, targetMode });
    }
  }
  return out;
}

function isValidImageBuffer(buf: Buffer, ext: string): boolean {
  if (!buf || buf.length === 0) return false;
  const low = ext.toLowerCase().replace(/^\./, '');
  if (low === 'png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (low === 'jpg' || low === 'jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (low === 'gif') {
    const sig = buf.subarray(0, 6).toString('ascii');
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  if (low === 'bmp') {
    return buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d;
  }
  if (low === 'webp') {
    return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (low === 'svg') {
    return /<svg\b/i.test(buf.subarray(0, 512).toString('utf8'));
  }
  // EMF/WMF/TIFF or unknown image format: require at least minimal non-zero payload
  return buf.length >= 16;
}

interface MarkdownResidueHit {
  kind: string;
  snippet: string;
}

function detectMarkdownResidueInText(text: string): MarkdownResidueHit[] {
  const hits: MarkdownResidueHit[] = [];
  const trimmed = text.trim();
  if (!trimmed) return hits;

  const boldMatch = /\*\*[^*\n]{1,120}\*\*/.exec(trimmed);
  if (boldMatch) {
    hits.push({ kind: 'bold', snippet: boldMatch[0].slice(0, 48) });
  }
  const headingMatch = /(?:^|\n)\s*#{1,6}\s+\S/.exec(trimmed);
  if (headingMatch) {
    hits.push({ kind: 'heading', snippet: trimmed.slice(0, 48) });
  }
  const fenceMatch = /```[a-zA-Z0-9_-]*/.exec(trimmed);
  if (fenceMatch) {
    hits.push({ kind: 'code_fence', snippet: fenceMatch[0] });
  }
  const inlineCodeMatch = /`[^`\n]{1,80}`/.exec(trimmed);
  if (inlineCodeMatch) {
    hits.push({ kind: 'inline_code', snippet: inlineCodeMatch[0].slice(0, 48) });
  }
  const mdLinkMatch = /!?\[[^\]\n]{1,60}\]\((?:https?:\/\/|\/|\.\/)[^)\s]+\)/.exec(trimmed);
  if (mdLinkMatch) {
    hits.push({ kind: 'markdown_link', snippet: mdLinkMatch[0].slice(0, 60) });
  }
  const tableSepMatch = /\|?\s*:?-{3,}:?\s*\|\s*:?-{3,}:?\s*\|?/.exec(trimmed);
  if (tableSepMatch) {
    hits.push({ kind: 'markdown_table', snippet: tableSepMatch[0].slice(0, 48) });
  }
  return hits;
}

function stripMarkdownTokensFromPlainText(text: string): { text: string; changed: boolean } {
  let out = text;
  // Unwrap **bold**
  out = out.replace(/\*\*([^*\n]{1,200})\*\*/g, '$1');
  // Strip leading Markdown heading markers (### Title -> Title)
  out = out.replace(/^(\s*)#{1,6}\s+/gm, '$1');
  // Unwrap inline `code`
  out = out.replace(/`([^`\n]{1,120})`/g, '$1');
  // Strip fenced markers
  out = out.replace(/```[a-zA-Z0-9_-]*\s*/g, '');
  // Convert [label](url) -> label (url)
  out = out.replace(/\[([^\]\n]{1,80})\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');
  return { text: out, changed: out !== text };
}

function detectFormatFromZip(entries: Map<string, Buffer>, fileName?: string): DeliverableFormat {
  if (entries.has('word/document.xml')) return 'docx';
  if (entries.has('ppt/presentation.xml')) return 'pptx';
  if (fileName && /\.pptx$/i.test(fileName)) return 'pptx';
  return 'docx';
}

function extractDocxParagraphText(pXml: string): string {
  const parts: string[] = [];
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      parts.push(decodeBasicXmlEntities(m[1]));
    } else if (/w:tab/i.test(m[0])) {
      parts.push('\t');
    } else if (/w:br/i.test(m[0]) && !/w:type="page"/i.test(m[0])) {
      parts.push('\n');
    }
  }
  return parts.join('');
}

function inspectDocxEntries(
  entries: Map<string, Buffer>,
  sizeBytes: number
): { issues: DeliverableQaIssue[]; stats: DeliverableQaStats } {
  const issues: DeliverableQaIssue[] = [];
  const docBuf = entries.get('word/document.xml');
  const stats: DeliverableQaStats = {
    format: 'docx',
    sizeBytes,
    pageOrSlideCount: 1,
    paragraphCount: 0,
    tableCount: 0,
    imageCount: 0,
    brokenImageCount: 0,
    cjkCharCount: 0,
    hasHeader: false,
    hasFooter: false,
    markdownResidueCount: 0
  };

  if (!entries.has('[Content_Types].xml') || !docBuf) {
    issues.push({
      code: 'DOCX_INVALID_PACKAGE',
      severity: 'error',
      message: 'Word 文档缺少核心 OOXML 部件（[Content_Types].xml 或 word/document.xml）。',
      suggestion: '请使用标准 buildProDocxBuffer 重新生成 .docx 文件。'
    });
    return { issues, stats };
  }

  const docXml = docBuf.toString('utf8');
  const stylesXml = entries.get('word/styles.xml')?.toString('utf8') || '';
  const relsXml = entries.get('word/_rels/document.xml.rels')?.toString('utf8') || '';
  const rels = parseRelsXml(relsXml);
  const relById = new Map(rels.map((r) => [r.id, r]));

  // 1. Page geometry (printable width in twips)
  const pgSzMatch = /<w:pgSz\b[^>]*w:w="(\d+)"/i.exec(docXml);
  const pgMarMatch = /<w:pgMar\b([^>]*)\/>/i.exec(docXml);
  const pageWidthTwips = pgSzMatch ? Number(pgSzMatch[1]) : 11906;
  const marginLeft = pgMarMatch ? Number(/\bw:left="(\d+)"/i.exec(pgMarMatch[1] || '')?.[1] || 1440) : 1440;
  const marginRight = pgMarMatch ? Number(/\bw:right="(\d+)"/i.exec(pgMarMatch[1] || '')?.[1] || 1440) : 1440;
  const contentWidthTwips = Math.max(2000, pageWidthTwips - marginLeft - marginRight || DEFAULT_A4_CONTENT_TWIPS);

  // 2. Body block walk: paragraphs, page breaks, empty pages, Markdown residue, CJK fonts
  const bodyMatch = /<w:body>([\s\S]*)<\/w:body>/i.exec(docXml);
  const bodyXml = bodyMatch ? bodyMatch[1]! : docXml;

  // Estimate pages from explicit page breaks
  const pageBreakMatches = bodyXml.match(/<w:br\b[^>]*w:type="page"[^>]*\/?>|<w:lastRenderedPageBreak\b[^>]*\/?>/gi) || [];
  stats.pageOrSlideCount = Math.max(1, pageBreakMatches.length + 1);

  // Split by explicit page breaks to detect blank pages & trailing page breaks
  const pageSegments = bodyXml.split(/<w:br\b[^>]*w:type="page"[^>]*\/?>/i);
  if (pageSegments.length > 1) {
    for (let pi = 0; pi < pageSegments.length; pi += 1) {
      const seg = pageSegments[pi]!;
      const segWithoutSectPr = seg.replace(/<w:sectPr[\s\S]*?<\/w:sectPr>/gi, '');
      const hasTable = /<w:tbl\b/i.test(segWithoutSectPr);
      const hasDrawing = /<w:drawing\b|<w:pict\b|<a:blip\b/i.test(segWithoutSectPr);
      const segText = extractDocxParagraphText(segWithoutSectPr).trim();
      if (!hasTable && !hasDrawing && segText.length === 0) {
        const isTrailing = pi === pageSegments.length - 1;
        issues.push({
          code: isTrailing ? 'DOCX_TRAILING_BLANK_PAGE' : 'DOCX_BLANK_PAGE',
          severity: 'warning',
          page: pi + 1,
          location: isTrailing ? '文档末尾' : `第 ${pi + 1} 页`,
          message: isTrailing
            ? `文档末尾存在多余分页符，导致第 ${pi + 1} 页为空白页。`
            : `第 ${pi + 1} 页未检测到任何正文、表格或图片内容，疑似空白页。`,
          suggestion: isTrailing
            ? '移除文档末尾多余的 PageBreak 分页符。'
            : '合并连续分页符或补充该页内容，避免导出后出现空白页。',
          autoFixable: isTrailing
        });
      }
    }
  }

  // Paragraph analysis (outside tables + inside tables)
  const pMatches = bodyXml.match(/<w:p\b[\s\S]*?<\/w:p>/gi) || [];
  stats.paragraphCount = pMatches.length;

  let totalText = '';
  let consecutiveBlankParagraphs = 0;
  let maxConsecutiveBlanks = 0;
  let cjkRunsMissingEaFont = 0;
  let fallbackImagePlaceholders = 0;
  const stylesHasCjkFont = CJK_FONT_HINT_RE.test(stylesXml);

  for (let idx = 0; idx < pMatches.length; idx += 1) {
    const pXml = pMatches[idx]!;
    const text = extractDocxParagraphText(pXml);
    const trimmed = text.trim();
    const hasDrawing = /<w:drawing\b|<w:pict\b|<a:blip\b/i.test(pXml);
    const hasPageBreak = /<w:br\b[^>]*w:type="page"/i.test(pXml);
    const hasBorder = /<w:pBdr\b/i.test(pXml);

    if (!trimmed && !hasDrawing && !hasPageBreak && !hasBorder) {
      consecutiveBlankParagraphs += 1;
      if (consecutiveBlankParagraphs > maxConsecutiveBlanks) {
        maxConsecutiveBlanks = consecutiveBlankParagraphs;
      }
    } else {
      consecutiveBlankParagraphs = 0;
    }

    if (trimmed) {
      totalText += (totalText ? '\n' : '') + trimmed;

      // Detect unrendered image fallback placeholder from office-engine.ts
      if (/^\[附图：[^\]]+\]$/.test(trimmed)) {
        fallbackImagePlaceholders += 1;
      }

      // Skip Markdown check inside styled code block paragraphs (Consolas + shading)
      const isStyledCodeBlock = /w:ascii="Consolas"/i.test(pXml) && /w:fill="F5F7FA"/i.test(pXml);
      if (!isStyledCodeBlock) {
        const mdHits = detectMarkdownResidueInText(trimmed);
        if (mdHits.length > 0) {
          stats.markdownResidueCount += mdHits.length;
          if (stats.markdownResidueCount <= 5) {
            issues.push({
              code: 'DOCX_MARKDOWN_RESIDUE',
              severity: 'warning',
              location: `第 ${idx + 1} 段`,
              message: `正文残留未渲染的 Markdown 原文符号（${mdHits[0]!.kind}：「${mdHits[0]!.snippet}」）。`,
              suggestion: '将 **粗体**、### 标题、`代码` 等 Markdown 符号转为原生 Word 样式，或启用自动清洗。',
              autoFixable: true
            });
          }
        }
      }
    }

    // Check CJK font coverage per run
    const runMatches = pXml.match(/<w:r\b[\s\S]*?<\/w:r>/gi) || [];
    for (const rXml of runMatches) {
      const rText = extractDocxParagraphText(rXml);
      if (!CJK_RE.test(rText)) continue;
      const eaMatch = /<w:rFonts\b[^>]*w:eastAsia="([^"]+)"/i.exec(rXml);
      if (!eaMatch && !stylesHasCjkFont) {
        cjkRunsMissingEaFont += 1;
      } else if (eaMatch && !CJK_FONT_HINT_RE.test(eaMatch[1] || '')) {
        cjkRunsMissingEaFont += 1;
      }
    }
  }

  stats.cjkCharCount = (totalText.match(CJK_GLOBAL_RE) || []).length;

  if (totalText.length === 0 && !/<w:drawing\b|<w:tbl\b/i.test(bodyXml)) {
    issues.push({
      code: 'DOCX_EMPTY_DOCUMENT',
      severity: 'error',
      page: 1,
      location: '正文主体',
      message: 'Word 文档正文为空，无任何有效文字、表格或图片。',
      suggestion: '请检查输入 Markdown 内容是否为空并重新生成文档。'
    });
  } else if (totalText.length > 0 && totalText.length < 20 && !/<w:drawing\b|<w:tbl\b/i.test(bodyXml)) {
    issues.push({
      code: 'DOCX_ABNORMALLY_SHORT',
      severity: 'warning',
      page: 1,
      location: '正文主体',
      message: `Word 文档正文内容过短（仅 ${totalText.length} 字），疑似生成截断。`,
      suggestion: '核对正文内容是否完整，必要时补充完整章节后重新导出。'
    });
  }

  if (maxConsecutiveBlanks >= 5) {
    issues.push({
      code: 'DOCX_EXCESSIVE_BLANK_PARAGRAPHS',
      severity: 'warning',
      location: '段落间距',
      message: `检测到连续 ${maxConsecutiveBlanks} 个空段落，易造成大面积留白或异常分页。`,
      suggestion: '删除多余空行，改用段落间距（spacing before/after）控制版面呼吸感。',
      autoFixable: true
    });
  }

  if (cjkRunsMissingEaFont > 0) {
    issues.push({
      code: 'DOCX_MISSING_CJK_FONT',
      severity: 'warning',
      location: '字体设置',
      message: `检测到 ${cjkRunsMissingEaFont} 处中文文本未显式声明中文字体（w:eastAsia），在 Linux/LibreOffice 或无回退字体环境下可能乱码或版式漂移。`,
      suggestion: '为中文文本统一设置 eastAsia="Microsoft YaHei"（或思源黑体/宋体）字体声明。',
      autoFixable: true
    });
  }

  if (fallbackImagePlaceholders > 0) {
    issues.push({
      code: 'DOCX_UNRESOLVED_IMAGE_PLACEHOLDER',
      severity: 'warning',
      location: '文档附图',
      message: `发现 ${fallbackImagePlaceholders} 处图片未能嵌入而降级为「[附图：...]」占位文字。`,
      suggestion: '请核对项目目录中的图片文件名与路径，确保图片文件真实存在且为 PNG/JPG 格式后重新导出。'
    });
  }

  // 3. Table layout & column width overflow checks
  const tblMatches = bodyXml.match(/<w:tbl\b[\s\S]*?<\/w:tbl>/gi) || [];
  stats.tableCount = tblMatches.length;

  for (let ti = 0; ti < tblMatches.length; ti += 1) {
    const tblXml = tblMatches[ti]!;
    const gridCols = Array.from(tblXml.matchAll(/<w:gridCol\b[^>]*w:w="(\d+)"/gi)).map((m) => Number(m[1]));
    const gridSum = gridCols.reduce((a, b) => a + b, 0);
    const tblWMatch = /<w:tblW\b[^>]*w:w="(\d+)"[^>]*w:type="dxa"/i.exec(tblXml);
    const tblWidthDxa = tblWMatch ? Number(tblWMatch[1]) : gridSum;

    if (gridSum > contentWidthTwips + 120 || tblWidthDxa > contentWidthTwips + 120) {
      const actualW = Math.max(gridSum, tblWidthDxa);
      issues.push({
        code: 'DOCX_TABLE_WIDTH_OVERFLOW',
        severity: 'error',
        location: `第 ${ti + 1} 个表格`,
        message: `第 ${ti + 1} 个表格总宽 ${actualW} twips 超出页面可用版心宽度（${contentWidthTwips} twips），导出后将向右溢出裁切。`,
        suggestion: `将表格列宽等比压缩至 ${contentWidthTwips} twips 以内，或减少表格列数。`,
        autoFixable: true
      });
    }

    const narrowCols = gridCols.filter((w) => w > 0 && w < 450);
    if (narrowCols.length > 0 && gridCols.length >= 6) {
      issues.push({
        code: 'DOCX_TABLE_NARROW_COLUMNS',
        severity: 'warning',
        location: `第 ${ti + 1} 个表格`,
        message: `第 ${ti + 1} 个表格存在 ${narrowCols.length} 列过窄（< 450 twips，总计 ${gridCols.length} 列），中文易竖排折行。`,
        suggestion: '建议合并次要列、精简至 6 列以内或切换为横向页面。'
      });
    }

    const trMatches = tblXml.match(/<w:tr\b[\s\S]*?<\/w:tr>/gi) || [];
    if (trMatches.length <= 1) {
      issues.push({
        code: 'DOCX_TABLE_NO_DATA_ROWS',
        severity: 'warning',
        location: `第 ${ti + 1} 个表格`,
        message: `第 ${ti + 1} 个表格仅有表头或无数据行（共 ${trMatches.length} 行）。`,
        suggestion: '核对表格数据源是否遗漏行内容。'
      });
    } else {
      // Check row cell width overflow
      let maxRowDxa = 0;
      for (const trXml of trMatches) {
        const tcWidths = Array.from(trXml.matchAll(/<w:tcW\b[^>]*w:w="(\d+)"[^>]*w:type="dxa"/gi)).map((m) => Number(m[1]));
        const sum = tcWidths.reduce((a, b) => a + b, 0);
        if (sum > maxRowDxa) maxRowDxa = sum;
      }
      if (maxRowDxa > contentWidthTwips + 120 && !(gridSum > contentWidthTwips + 120 || tblWidthDxa > contentWidthTwips + 120)) {
        issues.push({
          code: 'DOCX_TABLE_WIDTH_OVERFLOW',
          severity: 'error',
          location: `第 ${ti + 1} 个表格`,
          message: `第 ${ti + 1} 个表格单元格累计宽度 ${maxRowDxa} twips 超出版心宽度（${contentWidthTwips} twips）。`,
          suggestion: `调整单元格宽度使每行累计宽度不超过 ${contentWidthTwips} twips。`,
          autoFixable: true
        });
      }
    }
  }

  // 4. Image integrity checks (rels + blip references + 0-byte / corrupt header)
  const imageRels = rels.filter((r) => /\/image$/i.test(r.type) && r.targetMode !== 'External');
  const blipIds = Array.from(docXml.matchAll(/<a:blip\b[^>]*r:embed="([^"]+)"/gi)).map((m) => m[1]!);
  const checkedRelIds = new Set<string>();

  for (const rId of blipIds) {
    checkedRelIds.add(rId);
    const rel = relById.get(rId);
    if (!rel) {
      stats.brokenImageCount += 1;
      issues.push({
        code: 'DOCX_BROKEN_IMAGE_REL',
        severity: 'error',
        location: `图片引用 ${rId}`,
        message: `文档正文引用了不存在的图片关系 ID「${rId}」，打开 Word 将显示红叉断图。`,
        suggestion: '重新嵌入该图片或移除无效的 DrawingML 节点。'
      });
    }
  }

  for (const rel of imageRels) {
    stats.imageCount += 1;
    const zipPath = resolveRelTargetPath('word/document.xml', rel.target);
    const mediaBuf = entries.get(zipPath);
    if (!mediaBuf) {
      stats.brokenImageCount += 1;
      issues.push({
        code: 'DOCX_MISSING_IMAGE_FILE',
        severity: 'error',
        location: zipPath,
        message: `图片关系「${rel.id}」指向的媒体文件「${zipPath}」在文档包中缺失（断链）。`,
        suggestion: '确认图片源文件可读并重新生成文档。'
      });
    } else if (mediaBuf.length === 0) {
      stats.brokenImageCount += 1;
      issues.push({
        code: 'DOCX_ZERO_BYTE_IMAGE',
        severity: 'error',
        location: zipPath,
        message: `嵌入的图片文件「${zipPath}」为 0 字节空文件，Word 无法渲染。`,
        suggestion: '替换为有效的 PNG/JPEG 图片后重新导出。'
      });
    } else if (!isValidImageBuffer(mediaBuf, path.posix.extname(zipPath))) {
      stats.brokenImageCount += 1;
      issues.push({
        code: 'DOCX_CORRUPT_IMAGE_DATA',
        severity: 'error',
        location: zipPath,
        message: `嵌入的图片文件「${zipPath}」（${mediaBuf.length} 字节）文件头损坏或格式不匹配。`,
        suggestion: '核对图片源文件内容是否为合法图片格式。'
      });
    }
  }

  // 5. Header & Footer checks
  const headerRefs = Array.from(docXml.matchAll(/<w:headerReference\b[^>]*r:id="([^"]+)"/gi)).map((m) => m[1]!);
  const footerRefs = Array.from(docXml.matchAll(/<w:footerReference\b[^>]*r:id="([^"]+)"/gi)).map((m) => m[1]!);
  for (const rId of headerRefs) {
    const rel = relById.get(rId);
    const targetPath = rel ? resolveRelTargetPath('word/document.xml', rel.target) : '';
    const hdrBuf = targetPath ? entries.get(targetPath) : undefined;
    if (hdrBuf) {
      const hdrText = extractDocxParagraphText(hdrBuf.toString('utf8')).trim();
      if (hdrText.length > 0 || /<w:drawing\b|<w:pict\b/i.test(hdrBuf.toString('utf8'))) {
        stats.hasHeader = true;
      }
    } else {
      issues.push({
        code: 'DOCX_BROKEN_HEADER_REF',
        severity: 'error',
        location: `页眉 ${rId}`,
        message: `页眉引用「${rId}」指向的 XML 部件缺失。`,
        suggestion: '重新生成文档页眉或修复模板关系表。'
      });
    }
  }
  for (const rId of footerRefs) {
    const rel = relById.get(rId);
    const targetPath = rel ? resolveRelTargetPath('word/document.xml', rel.target) : '';
    const ftrBuf = targetPath ? entries.get(targetPath) : undefined;
    if (ftrBuf) {
      const ftrXml = ftrBuf.toString('utf8');
      const ftrText = extractDocxParagraphText(ftrXml).trim();
      if (ftrText.length > 0 || /PAGE|NUMPAGES/i.test(ftrXml)) {
        stats.hasFooter = true;
      }
    } else {
      issues.push({
        code: 'DOCX_BROKEN_FOOTER_REF',
        severity: 'error',
        location: `页脚 ${rId}`,
        message: `页脚引用「${rId}」指向的 XML 部件缺失。`,
        suggestion: '重新生成文档页脚或修复模板关系表。'
      });
    }
  }
  if (!stats.hasFooter && (stats.pageOrSlideCount >= 2 || totalText.length >= 600)) {
    issues.push({
      code: 'DOCX_MISSING_FOOTER_PAGENUM',
      severity: 'info',
      location: '页眉页脚',
      message: '长文档缺少页脚或页码配置，打印或评审时不易定位页次。',
      suggestion: '建议开启默认页脚页码（第 X 页 / 共 Y 页）。'
    });
  }

  // 6. Abnormal truncation & template placeholder checks
  const placeholderMatch = /\{\{[^{}\n]{1,40}\}\}|\[待补充\]|\bTODO\b|\bTBD\b/.exec(totalText);
  if (placeholderMatch) {
    issues.push({
      code: 'DOCX_UNRESOLVED_PLACEHOLDER',
      severity: 'warning',
      location: '正文内容',
      message: `正文仍包含未替换的模板占位符或待办标记：「${placeholderMatch[0]}」。`,
      suggestion: '请补全占位内容后再正式交付。'
    });
  }
  const tailText = totalText.trim().slice(-80);
  if (tailText.length > 10 && /(?:（[^）]*|【[^】]*)$/.test(tailText)) {
    issues.push({
      code: 'DOCX_ABNORMAL_TRUNCATION',
      severity: 'warning',
      location: '文档结尾',
      message: '文档结尾存在未闭合的中文括号，疑似输出被异常截断。',
      suggestion: '核对末尾段落是否生成完整，必要时补全后重新导出。'
    });
  }

  return { issues, stats };
}

function inspectPptxEntries(
  entries: Map<string, Buffer>,
  buffer: Buffer
): { issues: DeliverableQaIssue[]; stats: DeliverableQaStats } {
  const issues: DeliverableQaIssue[] = [];
  const stats: DeliverableQaStats = {
    format: 'pptx',
    sizeBytes: buffer.length,
    pageOrSlideCount: 0,
    paragraphCount: 0,
    tableCount: 0,
    imageCount: 0,
    brokenImageCount: 0,
    cjkCharCount: 0,
    hasHeader: false,
    hasFooter: false,
    markdownResidueCount: 0
  };

  if (!entries.has('[Content_Types].xml') || !entries.has('ppt/presentation.xml')) {
    issues.push({
      code: 'PPTX_INVALID_PACKAGE',
      severity: 'error',
      message: 'PPTX 缺少核心 OOXML 部件（[Content_Types].xml 或 ppt/presentation.xml）。',
      suggestion: '请使用 buildPptxBuffer 重新生成标准 16:9 PPTX 文件。'
    });
    return { issues, stats };
  }

  const presXml = entries.get('ppt/presentation.xml')!.toString('utf8');
  const sldSzMatch = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(presXml);
  const slideCx = sldSzMatch ? Number(sldSzMatch[1]) : DEFAULT_SLIDE_CX;
  const slideCy = sldSzMatch ? Number(sldSzMatch[2]) : DEFAULT_SLIDE_CY;

  // Theme CJK font coverage (specifically check <a:ea typeface="...">, not <a:cs> or unrelated text)
  const themeEntryKey = Array.from(entries.keys()).find((k) => /^ppt\/theme\/theme\d*\.xml$/i.test(k));
  const themeXml = themeEntryKey ? entries.get(themeEntryKey)!.toString('utf8') : '';
  const themeEaTypefaces = Array.from(themeXml.matchAll(/<a:ea\b[^>]*typeface="([^"]+)"/gi)).map((m) => m[1] || '');
  const themeHasCjkFont = themeEaTypefaces.some((tf) => CJK_FONT_HINT_RE.test(tf));

  // Discover ordered slide files from presentation.xml + presentation.xml.rels
  const presRelsXml = entries.get('ppt/_rels/presentation.xml.rels')?.toString('utf8') || '';
  const presRelById = new Map(parseRelsXml(presRelsXml).map((r) => [r.id, r]));
  const orderedSlidePaths: string[] = [];
  for (const m of presXml.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/gi)) {
    const rel = presRelById.get(m[1]!);
    if (rel) {
      orderedSlidePaths.push(resolveRelTargetPath('ppt/presentation.xml', rel.target));
    }
  }
  if (orderedSlidePaths.length === 0) {
    // Fallback: sorted ppt/slides/slide*.xml
    for (const k of Array.from(entries.keys()).sort()) {
      if (/^ppt\/slides\/slide\d+\.xml$/i.test(k)) orderedSlidePaths.push(k);
    }
  }
  stats.pageOrSlideCount = orderedSlidePaths.length;

  if (orderedSlidePaths.length === 0) {
    issues.push({
      code: 'PPTX_EMPTY_DECK',
      severity: 'error',
      message: '演示文稿不含任何幻灯片页面。',
      suggestion: '请至少提供 1 页幻灯片内容后再导出。'
    });
    return { issues, stats };
  }

  let slidesWithFooter = 0;
  let cjkRunsMissingEaFont = 0;

  for (let si = 0; si < orderedSlidePaths.length; si += 1) {
    const slidePath = orderedSlidePaths[si]!;
    const page = si + 1;
    const slideBuf = entries.get(slidePath);
    if (!slideBuf) {
      issues.push({
        code: 'PPTX_MISSING_SLIDE_PART',
        severity: 'error',
        page,
        location: `第 ${page} 页`,
        message: `幻灯片索引引用的部件「${slidePath}」缺失。`,
        suggestion: '重新生成演示文稿以修复包结构。'
      });
      continue;
    }
    const slideXml = slideBuf.toString('utf8');
    const slideRelsPath = `${path.posix.dirname(slidePath)}/_rels/${path.posix.basename(slidePath)}.rels`;
    const slideRels = parseRelsXml(entries.get(slideRelsPath)?.toString('utf8') || '');
    const slideRelById = new Map(slideRels.map((r) => [r.id, r]));

    // Extract text runs
    const textRuns = Array.from(slideXml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/gi)).map((m) =>
      decodeBasicXmlEntities(m[1] || '')
    );
    const slideText = textRuns.join('\n').trim();
    const hasTable = /<a:tbl\b/i.test(slideXml);
    const hasPic = /<p:pic\b|<a:blip\b/i.test(slideXml);
    const hasChart = /<c:chart\b/i.test(slideXml);
    stats.paragraphCount += (slideXml.match(/<a:p\b/gi) || []).length;
    stats.cjkCharCount += (slideText.match(CJK_GLOBAL_RE) || []).length;

    // Blank slide check
    if (!slideText && !hasTable && !hasPic && !hasChart) {
      issues.push({
        code: 'PPTX_BLANK_SLIDE',
        severity: 'error',
        page,
        location: `第 ${page} 页`,
        message: `第 ${page} 页为空白幻灯片（无文字、表格、图表或图片）。`,
        suggestion: '删除该空白页或使用 edit_pptx_deck 补充核心内容。'
      });
    }

    // Footer / slide number check (for content slides > 1)
    if (
      page > 1 &&
      (new RegExp(`(?:^|\\s)${page}\\s*/\\s*${orderedSlidePaths.length}(?:$|\\s)`).test(slideText) ||
        /<p:ph\b[^>]*type="(?:sldNum|ftr)"/i.test(slideXml))
    ) {
      slidesWithFooter += 1;
    }

    // Markdown residue check
    const mdHits = detectMarkdownResidueInText(slideText);
    if (mdHits.length > 0) {
      stats.markdownResidueCount += mdHits.length;
      issues.push({
        code: 'PPTX_MARKDOWN_RESIDUE',
        severity: 'warning',
        page,
        location: `第 ${page} 页`,
        message: `第 ${page} 页文字残留未渲染的 Markdown 原文符号（${mdHits[0]!.kind}：「${mdHits[0]!.snippet}」）。`,
        suggestion: '清洗幻灯片文字中的 **、###、` 等 Markdown 标记，改用原生粗体/字号表达层次。',
        autoFixable: true
      });
    }

    // Placeholder / truncation check
    const phMatch = /\{\{[^{}\n]{1,40}\}\}|\[待补充\]|\bTODO\b|\bTBD\b/.exec(slideText);
    if (phMatch) {
      issues.push({
        code: 'PPTX_UNRESOLVED_PLACEHOLDER',
        severity: 'warning',
        page,
        location: `第 ${page} 页`,
        message: `第 ${page} 页包含未替换占位符「${phMatch[0]}」。`,
        suggestion: '通过 edit_pptx_deck 替换为正式业务数据。'
      });
    }

    // CJK font check in runs
    const runMatches = slideXml.match(/<a:r>[\s\S]*?<\/a:r>/gi) || [];
    for (const rXml of runMatches) {
      const t = /<a:t>([\s\S]*?)<\/a:t>/i.exec(rXml)?.[1] || '';
      if (!CJK_RE.test(t)) continue;
      const eaMatch = /<a:ea\b[^>]*typeface="([^"]+)"/i.exec(rXml);
      if (!eaMatch && !themeHasCjkFont) {
        cjkRunsMissingEaFont += 1;
      } else if (eaMatch && !CJK_FONT_HINT_RE.test(eaMatch[1] || '') && !themeHasCjkFont) {
        cjkRunsMissingEaFont += 1;
      }
    }

    // Shape bounds & text-box overflow check
    const spMatches = slideXml.match(/<p:sp\b[\s\S]*?<\/p:sp>/gi) || [];
    let slideOutOfBoundsCount = 0;
    for (const spXml of spMatches) {
      const offMatch = /<a:off\b[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"/i.exec(spXml);
      const extMatch = /<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(spXml);
      if (!offMatch || !extMatch) continue;
      const x = Number(offMatch[1]);
      const y = Number(offMatch[2]);
      const cx = Number(extMatch[1]);
      const cy = Number(extMatch[2]);
      const tolerance = 30000; // ~2.4pt tolerance
      if (x < -tolerance || y < -tolerance || x + cx > slideCx + tolerance || y + cy > slideCy + tolerance) {
        slideOutOfBoundsCount += 1;
      }

      // Rough text-box vertical overflow check for text shapes
      const spTexts = Array.from(spXml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/gi)).map((m) =>
        decodeBasicXmlEntities(m[1] || '')
      );
      const combined = spTexts.join('');
      if (combined.length >= 40 && cx > 200000 && cy > 150000) {
        const szMatch = /<a:rPr\b[^>]*sz="(\d+)"/i.exec(spXml);
        const fontPt = szMatch ? Number(szMatch[1]) / 100 : 14;
        const boxWidthPt = cx / 12700;
        const boxHeightPt = cy / 12700;
        const charsPerLine = Math.max(4, Math.floor((boxWidthPt - 12) / (fontPt * 0.92)));
        const paraCount = Math.max(1, (spXml.match(/<a:p\b/gi) || []).length);
        // Count CJK as 1.05 width, ASCII as 0.55 width
        let effChars = 0;
        for (const ch of combined) {
          effChars += (ch.codePointAt(0) || 0) > 0x2e7f ? 1.05 : 0.55;
        }
        const estimatedLines = Math.max(paraCount, Math.ceil(effChars / charsPerLine) + Math.floor(paraCount * 0.25));
        const estimatedHeightPt = estimatedLines * fontPt * 1.25;
        if (estimatedHeightPt > boxHeightPt * 1.38) {
          issues.push({
            code: 'PPTX_TEXT_OVERFLOW_RISK',
            severity: 'warning',
            page,
            location: `第 ${page} 页文本框`,
            message: `第 ${page} 页存在文本框高度溢出风险（约 ${combined.length} 字，估算高度 ${Math.round(estimatedHeightPt)}pt > 框高 ${Math.round(boxHeightPt)}pt）。`,
            suggestion: '精简单页要点文字、减小字号或拆分为两页，防止 PowerPoint/WPS 渲染时文字遮挡底栏。'
          });
          break;
        }
      }
    }
    if (slideOutOfBoundsCount > 0) {
      issues.push({
        code: 'PPTX_SHAPE_OUT_OF_BOUNDS',
        severity: 'error',
        page,
        location: `第 ${page} 页`,
        message: `第 ${page} 页有 ${slideOutOfBoundsCount} 个形状坐标超出 16:9 画布边界（${slideCx}×${slideCy} EMU）。`,
        suggestion: '收缩越界元素坐标与宽高至画布安全区内。',
        autoFixable: true
      });
    }

    // Table width overflow checks inside <p:graphicFrame>
    const gfMatches = slideXml.match(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/gi) || [];
    for (const gfXml of gfMatches) {
      if (!/<a:tbl\b/i.test(gfXml)) continue;
      stats.tableCount += 1;
      const gfExt = /<a:ext\b[^>]*cx="(\d+)"/i.exec(gfXml);
      const gfOff = /<a:off\b[^>]*x="(-?\d+)"/i.exec(gfXml);
      const frameCx = gfExt ? Number(gfExt[1]) : slideCx;
      const frameX = gfOff ? Number(gfOff[1]) : 0;
      const colWidths = Array.from(gfXml.matchAll(/<a:gridCol\b[^>]*w="(\d+)"/gi)).map((m) => Number(m[1]));
      const colSum = colWidths.reduce((a, b) => a + b, 0);
      if (colSum > frameCx + 50000 || frameX + colSum > slideCx + 50000) {
        issues.push({
          code: 'PPTX_TABLE_WIDTH_OVERFLOW',
          severity: 'error',
          page,
          location: `第 ${page} 页表格`,
          message: `第 ${page} 页表格列宽之和（${colSum} EMU）超出表格框架或画布宽度。`,
          suggestion: '减少表格列数或等比压缩 <a:gridCol> 列宽至画布安全区域内。',
          autoFixable: true
        });
      }
    }

    // Image link & 0-byte checks per slide
    const slideBlips = Array.from(slideXml.matchAll(/<a:blip\b[^>]*r:embed="([^"]+)"/gi)).map((m) => m[1]!);
    for (const rId of slideBlips) {
      const rel = slideRelById.get(rId);
      if (!rel) {
        stats.brokenImageCount += 1;
        issues.push({
          code: 'PPTX_BROKEN_IMAGE_REL',
          severity: 'error',
          page,
          location: `第 ${page} 页图片 ${rId}`,
          message: `第 ${page} 页引用了不存在的图片关系 ID「${rId}」。`,
          suggestion: '重新插入图片或移除失效图片节点。'
        });
      }
    }
    for (const rel of slideRels.filter((r) => /\/image$/i.test(r.type) && r.targetMode !== 'External')) {
      stats.imageCount += 1;
      const mediaPath = resolveRelTargetPath(slidePath, rel.target);
      const mediaBuf = entries.get(mediaPath);
      if (!mediaBuf) {
        stats.brokenImageCount += 1;
        issues.push({
          code: 'PPTX_MISSING_IMAGE_FILE',
          severity: 'error',
          page,
          location: `第 ${page} 页 ${mediaPath}`,
          message: `第 ${page} 页引用的图片文件「${mediaPath}」在 PPTX 包中不存在（断链）。`,
          suggestion: '检查媒体文件并重新打包演示文稿。'
        });
      } else if (mediaBuf.length === 0) {
        stats.brokenImageCount += 1;
        issues.push({
          code: 'PPTX_ZERO_BYTE_IMAGE',
          severity: 'error',
          page,
          location: `第 ${page} 页 ${mediaPath}`,
          message: `第 ${page} 页嵌入的图片「${mediaPath}」为 0 字节空文件。`,
          suggestion: '替换为非空有效图片后重新生成。'
        });
      } else if (!isValidImageBuffer(mediaBuf, path.posix.extname(mediaPath))) {
        stats.brokenImageCount += 1;
        issues.push({
          code: 'PPTX_CORRUPT_IMAGE_DATA',
          severity: 'error',
          page,
          location: `第 ${page} 页 ${mediaPath}`,
          message: `第 ${page} 页图片「${mediaPath}」文件头损坏或格式不匹配。`,
          suggestion: '检查图片源数据并重新嵌入。'
        });
      }
    }
  }

  stats.hasFooter = orderedSlidePaths.length <= 1 || slidesWithFooter > 0;
  stats.hasHeader = orderedSlidePaths.length > 0;

  if (cjkRunsMissingEaFont > 0) {
    issues.push({
      code: 'PPTX_MISSING_CJK_FONT',
      severity: 'warning',
      location: '主题与字体',
      message: `检测到 ${cjkRunsMissingEaFont} 处中文文本及主题缺少中文字体声明（<a:ea>），跨平台打开时易字体回退错位。`,
      suggestion: '在主题 fontScheme 与文字 run 中声明 Microsoft YaHei / 思源黑体。',
      autoFixable: true
    });
  }

  // Merge existing high-level deck layout density audit (bullets count, consecutive bullets, kpi/matrix limits)
  try {
    const parsed = parsePptxBuffer(buffer);
    const densityWarnings = auditPptxDeckLayout({
      title: parsed.title,
      theme: parsed.theme,
      slides: parsed.slides
    });
    for (const w of densityWarnings) {
      const pageNum = /^第\s*(\d+)\s*页/.exec(w)?.[1];
      issues.push({
        code: 'PPTX_LAYOUT_DENSITY',
        severity: 'warning',
        page: pageNum ? Number(pageNum) : undefined,
        location: pageNum ? `第 ${pageNum} 页` : '整体版式节奏',
        message: w,
        suggestion: '使用 edit_pptx_deck 精简单页要点或切换 kpi / two_column / chart / timeline 等可视化版式。'
      });
    }
  } catch {
    // Non-fatal if an external/synthetic malformed pptx fails parsePptxBuffer
  }

  return { issues, stats };
}

// ============================================================================
// Layer B: Optional LibreOffice / WPS Headless Visual Rendering Engine
// ============================================================================

export async function detectOfficeRenderer(): Promise<{
  available: boolean;
  renderer: 'libreoffice' | 'wps' | null;
  rendererPath: string | null;
}> {
  const explicit = String(process.env.TELO_OFFICE_RENDERER_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    return {
      available: true,
      renderer: /wps|et|wpp/i.test(explicit) ? 'wps' : 'libreoffice',
      rendererPath: explicit
    };
  }

  const candidates: Array<{ kind: 'libreoffice' | 'wps'; bin: string }> =
    process.platform === 'win32'
      ? [
          { kind: 'libreoffice', bin: 'C:\\Program Files\\LibreOffice\\program\\soffice.exe' },
          { kind: 'libreoffice', bin: 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe' },
          { kind: 'libreoffice', bin: 'soffice' },
          { kind: 'libreoffice', bin: 'libreoffice' }
        ]
      : [
          { kind: 'libreoffice', bin: 'soffice' },
          { kind: 'libreoffice', bin: 'libreoffice' },
          { kind: 'libreoffice', bin: '/Applications/LibreOffice.app/Contents/MacOS/soffice' }
        ];

  for (const c of candidates) {
    if (path.isAbsolute(c.bin)) {
      if (fs.existsSync(c.bin)) {
        return { available: true, renderer: c.kind, rendererPath: c.bin };
      }
      continue;
    }
    try {
      await execFileAsync(c.bin, ['--version'], { timeout: 3_000 });
      return { available: true, renderer: c.kind, rendererPath: c.bin };
    } catch {
      // Try next candidate
    }
  }

  return { available: false, renderer: null, rendererPath: null };
}

function readPngHeaderDims(buf: Buffer): { width: number; height: number } | null {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return null;
}

/**
 * Heuristic blank-page detector for rendered PNGs: a nearly uniform white page compresses
 * to an abnormally tiny PNG payload relative to pixel area (< 0.008 bytes/pixel).
 */
function isRenderedPngLikelyBlank(buf: Buffer, dims: { width: number; height: number } | null): boolean {
  if (!dims || dims.width <= 0 || dims.height <= 0) return false;
  const pixels = dims.width * dims.height;
  return buf.length / pixels < 0.006 && buf.length < 18_000;
}

async function runVisualRenderLayer(
  buffer: Buffer,
  format: DeliverableFormat,
  opts?: { timeoutMs?: number; keepDir?: string }
): Promise<{ visualRender: VisualRenderQaResult; issues: DeliverableQaIssue[] }> {
  const detected = await detectOfficeRenderer();
  if (!detected.available || !detected.rendererPath) {
    return {
      visualRender: {
        available: false,
        renderer: null,
        rendererPath: null,
        reason: '当前环境未检测到 LibreOffice / WPS 无头渲染引擎，已完成 Layer A 确定性结构与版式巡检。',
        pagesRendered: 0,
        renderedPages: []
      },
      issues: []
    };
  }

  const timeoutMs = Math.max(5_000, Math.min(120_000, opts?.timeoutMs ?? 30_000));
  const workDir = opts?.keepDir
    ? path.resolve(opts.keepDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'telo-vqa-'));
  fs.mkdirSync(workDir, { recursive: true });
  const inputPath = path.join(workDir, `deliverable.${format}`);
  const outDir = path.join(workDir, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const issues: DeliverableQaIssue[] = [];

  try {
    fs.writeFileSync(inputPath, buffer);
    await execFileAsync(
      detected.rendererPath,
      ['--headless', '--nologo', '--nofirststartwizard', '--convert-to', 'pdf', '--outdir', outDir, inputPath],
      { timeout: timeoutMs }
    );

    const pdfPath = path.join(outDir, 'deliverable.pdf');
    if (!fs.existsSync(pdfPath)) {
      issues.push({
        code: 'VISUAL_RENDER_FAILED',
        severity: 'warning',
        message: 'LibreOffice 渲染未输出 PDF 文件，请检查文档 XML 结构是否存在兼容异常。',
        suggestion: '尝试自动修复或重新生成该文档。'
      });
      return {
        visualRender: {
          available: true,
          renderer: detected.renderer,
          rendererPath: detected.rendererPath,
          reason: '渲染未产生 PDF 输出',
          pagesRendered: 0,
          renderedPages: []
        },
        issues
      };
    }

    // Try pdftoppm to rasterize each page to PNG
    const renderedPages: RenderedPageQa[] = [];
    let rasterized = false;
    try {
      const prefix = path.join(outDir, 'page');
      await execFileAsync('pdftoppm', ['-png', '-r', '110', pdfPath, prefix], { timeout: timeoutMs });
      const pngs = fs
        .readdirSync(outDir)
        .filter((f) => /^page-\d+\.png$/i.test(f))
        .sort((a, b) => Number(/\d+/.exec(a)?.[0] || 0) - Number(/\d+/.exec(b)?.[0] || 0));
      for (let i = 0; i < pngs.length; i += 1) {
        const p = path.join(outDir, pngs[i]!);
        const pngBuf = fs.readFileSync(p);
        const dims = readPngHeaderDims(pngBuf);
        const blankSuspected = isRenderedPngLikelyBlank(pngBuf, dims);
        if (blankSuspected) {
          issues.push({
            code: 'VISUAL_BLANK_RENDERED_PAGE',
            severity: 'warning',
            page: i + 1,
            location: `渲染预览第 ${i + 1} 页`,
            message: `渲染后第 ${i + 1} 页画面几乎全白（${pngBuf.length} 字节），疑似空白页或字体缺失导致不可见。`,
            suggestion: '检查该页是否有多余分页符、白色字叠加白底或缺失中文字体。'
          });
        }
        renderedPages.push({
          page: i + 1,
          imagePath: opts?.keepDir ? p : undefined,
          sizeBytes: pngBuf.length,
          width: dims?.width,
          height: dims?.height,
          blankSuspected,
          notes: blankSuspected ? '疑似空白页' : '渲染正常'
        });
      }
      rasterized = pngs.length > 0;
    } catch {
      // pdftoppm not installed: count pages from PDF directly via /Type /Page markers
      const pdfBytes = fs.readFileSync(pdfPath);
      const pdfStr = pdfBytes.toString('latin1');
      const pageCount = Math.max(1, (pdfStr.match(/\/Type\s*\/Page\b(?!s)/g) || []).length);
      for (let i = 1; i <= pageCount; i += 1) {
        renderedPages.push({
          page: i,
          notes: '已通过 LibreOffice 成功渲染为 PDF（缺少 pdftoppm 未栅格化 PNG）'
        });
      }
    }

    return {
      visualRender: {
        available: true,
        renderer: detected.renderer,
        rendererPath: detected.rendererPath,
        reason: rasterized ? undefined : '已生成 PDF，未检测到 pdftoppm 跳过逐页 PNG 像素检查',
        pagesRendered: renderedPages.length,
        renderedPages
      },
      issues
    };
  } catch (err) {
    return {
      visualRender: {
        available: true,
        renderer: detected.renderer,
        rendererPath: detected.rendererPath,
        reason: `无头渲染执行异常：${err instanceof Error ? err.message : String(err)}`,
        pagesRendered: 0,
        renderedPages: []
      },
      issues
    };
  } finally {
    if (!opts?.keepDir) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

// ============================================================================
// Safe Deterministic Auto-Repair (DOCX / PPTX)
// ============================================================================

export function autoRepairDocxBuffer(buffer: Buffer): AutoRepairResult {
  const entries = readZipArchive(buffer);
  const docBuf = entries.get('word/document.xml');
  if (!docBuf) {
    return { buffer, repaired: false, actions: [], fixedIssueCodes: [] };
  }

  let docXml = docBuf.toString('utf8');
  const actions: string[] = [];
  const fixedIssueCodes: string[] = [];

  // 1. Remove trailing blank page break right before </w:body> or <w:sectPr>
  const trailingPageBreakRe =
    /(<w:p\b[^>]*>(?:\s*<w:pPr[\s\S]*?<\/w:pPr>)?\s*<w:r\b[^>]*>\s*<w:br\b[^>]*w:type="page"[^>]*\/>\s*<\/w:r>\s*<\/w:p>)(\s*(?:<w:sectPr[\s\S]*?<\/w:sectPr>)?\s*<\/w:body>)/i;
  if (trailingPageBreakRe.test(docXml)) {
    docXml = docXml.replace(trailingPageBreakRe, '$2');
    actions.push('移除文档末尾多余的空白分页符');
    fixedIssueCodes.push('DOCX_TRAILING_BLANK_PAGE');
  }

  // 2. Clamp overflowing table column widths proportionally to printable content width
  const pgSzMatch = /<w:pgSz\b[^>]*w:w="(\d+)"/i.exec(docXml);
  const pgMarMatch = /<w:pgMar\b([^>]*)\/>/i.exec(docXml);
  const pageWidthTwips = pgSzMatch ? Number(pgSzMatch[1]) : 11906;
  const marginLeft = pgMarMatch ? Number(/\bw:left="(\d+)"/i.exec(pgMarMatch[1] || '')?.[1] || 1440) : 1440;
  const marginRight = pgMarMatch ? Number(/\bw:right="(\d+)"/i.exec(pgMarMatch[1] || '')?.[1] || 1440) : 1440;
  const contentWidthTwips = Math.max(2000, pageWidthTwips - marginLeft - marginRight || DEFAULT_A4_CONTENT_TWIPS);

  let tableClamped = false;
  docXml = docXml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/gi, (tblXml) => {
    const gridCols = Array.from(tblXml.matchAll(/<w:gridCol\b[^>]*w:w="(\d+)"/gi)).map((m) => Number(m[1]));
    const gridSum = gridCols.reduce((a, b) => a + b, 0);
    const tblWMatch = /<w:tblW\b[^>]*w:w="(\d+)"[^>]*w:type="dxa"/i.exec(tblXml);
    const tblW = tblWMatch ? Number(tblWMatch[1]) : gridSum;
    const maxW = Math.max(gridSum, tblW);
    if (maxW <= contentWidthTwips + 120) return tblXml;

    const scale = contentWidthTwips / maxW;
    tableClamped = true;
    let next = tblXml.replace(
      /(<w:tblW\b[^>]*w:w=")(\d+)("[^>]*w:type="dxa")/gi,
      `$1${contentWidthTwips}$3`
    );
    next = next.replace(/(<w:gridCol\b[^>]*w:w=")(\d+)(")/gi, (_m, p1, w, p3) => {
      const scaled = Math.max(360, Math.floor(Number(w) * scale));
      return `${p1}${scaled}${p3}`;
    });
    next = next.replace(/(<w:tcW\b[^>]*w:w=")(\d+)("[^>]*w:type="dxa")/gi, (_m, p1, w, p3) => {
      const scaled = Math.max(360, Math.floor(Number(w) * scale));
      return `${p1}${scaled}${p3}`;
    });
    return next;
  });
  if (tableClamped) {
    actions.push(`已将超宽表格等比收缩至页面版心宽度（${contentWidthTwips} twips）以内`);
    fixedIssueCodes.push('DOCX_TABLE_WIDTH_OVERFLOW');
  }

  // 3. Inject missing w:eastAsia="Microsoft YaHei" on CJK runs
  let cjkFontFixed = false;
  docXml = docXml.replace(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/gi, (rXml) => {
    const text = extractDocxParagraphText(rXml);
    if (!CJK_RE.test(text)) return rXml;
    const eaMatch = /<w:rFonts\b[^>]*w:eastAsia="([^"]+)"/i.exec(rXml);
    if (eaMatch && CJK_FONT_HINT_RE.test(eaMatch[1] || '')) return rXml;
    cjkFontFixed = true;
    if (/<w:rFonts\b[^>]*\/>/i.test(rXml)) {
      return rXml.replace(/<w:rFonts\b([^>]*)\/>/i, (_m, attrs: string) => {
        if (/w:eastAsia="/i.test(attrs)) {
          return `<w:rFonts${attrs.replace(/w:eastAsia="[^"]*"/i, 'w:eastAsia="Microsoft YaHei"')}/>`;
        }
        return `<w:rFonts${attrs} w:eastAsia="Microsoft YaHei"/>`;
      });
    }
    if (/<w:rPr>/i.test(rXml)) {
      return rXml.replace(/<w:rPr>/i, '<w:rPr><w:rFonts w:eastAsia="Microsoft YaHei" w:cs="Microsoft YaHei"/>');
    }
    return rXml.replace(/(<w:r\b[^>]*>)/i, '$1<w:rPr><w:rFonts w:eastAsia="Microsoft YaHei" w:cs="Microsoft YaHei"/></w:rPr>');
  });
  if (cjkFontFixed) {
    actions.push('为缺失东亚字体声明的中文段落补齐 Microsoft YaHei 字体');
    fixedIssueCodes.push('DOCX_MISSING_CJK_FONT');
  }

  // 4. Clean residual Markdown syntax inside non-code paragraphs
  let mdCleaned = false;
  docXml = docXml.replace(/<w:p\b[\s\S]*?<\/w:p>/gi, (pXml) => {
    const isCode = /w:ascii="Consolas"/i.test(pXml) && /w:fill="F5F7FA"/i.test(pXml);
    if (isCode) return pXml;
    return pXml.replace(/(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/gi, (_m, open, inner, close) => {
      const decoded = decodeBasicXmlEntities(inner);
      const stripped = stripMarkdownTokensFromPlainText(decoded);
      if (!stripped.changed) return _m;
      mdCleaned = true;
      return `${open}${escapeBasicXmlEntities(stripped.text)}${close}`;
    });
  });
  if (mdCleaned) {
    actions.push('自动清洗正文残留的 Markdown 原始符号（** / ### / `）');
    fixedIssueCodes.push('DOCX_MARKDOWN_RESIDUE');
  }

  if (actions.length === 0) {
    return { buffer, repaired: false, actions, fixedIssueCodes };
  }

  entries.set('word/document.xml', Buffer.from(docXml, 'utf8'));
  const rebuilt = buildZipArchive(
    Array.from(entries.entries()).map(([name, content]) => ({ name, content }))
  );
  return { buffer: rebuilt, repaired: true, actions, fixedIssueCodes };
}

export function autoRepairPptxBuffer(buffer: Buffer): AutoRepairResult {
  const entries = readZipArchive(buffer);
  const presBuf = entries.get('ppt/presentation.xml');
  if (!presBuf) {
    return { buffer, repaired: false, actions: [], fixedIssueCodes: [] };
  }

  const presXml = presBuf.toString('utf8');
  const sldSzMatch = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(presXml);
  const slideCx = sldSzMatch ? Number(sldSzMatch[1]) : DEFAULT_SLIDE_CX;
  const slideCy = sldSzMatch ? Number(sldSzMatch[2]) : DEFAULT_SLIDE_CY;

  const actions: string[] = [];
  const fixedIssueCodes: string[] = [];
  let mdCleaned = false;
  let boundsClamped = false;
  let tableClamped = false;
  let cjkFontFixed = false;

  for (const [entryName, data] of entries.entries()) {
    if (!/^ppt\/slides\/slide\d+\.xml$/i.test(entryName)) continue;
    let xml = data.toString('utf8');
    const orig = xml;

    // 1. Clean residual Markdown markers in <a:t>
    xml = xml.replace(/(<a:t>)([\s\S]*?)(<\/a:t>)/gi, (_m, open, inner, close) => {
      const decoded = decodeBasicXmlEntities(inner);
      const stripped = stripMarkdownTokensFromPlainText(decoded);
      if (!stripped.changed) return _m;
      mdCleaned = true;
      return `${open}${escapeBasicXmlEntities(stripped.text)}${close}`;
    });

    // 2. Clamp out-of-bounds shapes back inside slide canvas
    xml = xml.replace(/<p:sp\b[\s\S]*?<\/p:sp>/gi, (spXml) => {
      const offRe = /<a:off\b([^>]*)x="(-?\d+)"([^>]*)y="(-?\d+)"([^>]*)\/>/i;
      const extRe = /<a:ext\b([^>]*)cx="(\d+)"([^>]*)cy="(\d+)"([^>]*)\/>/i;
      const offM = offRe.exec(spXml);
      const extM = extRe.exec(spXml);
      if (!offM || !extM) return spXml;
      let x = Number(offM[2]);
      let y = Number(offM[4]);
      let cx = Number(extM[2]);
      let cy = Number(extM[4]);
      const tolerance = 30000;
      if (x >= -tolerance && y >= -tolerance && x + cx <= slideCx + tolerance && y + cy <= slideCy + tolerance) {
        return spXml;
      }
      const margin = 120000;
      const origVals = `${x},${y},${cx},${cy}`;
      if (x < 0) x = margin;
      if (y < 0) y = margin;
      if (cx > slideCx - margin * 2) cx = Math.max(200000, slideCx - margin * 2);
      if (cy > slideCy - margin * 2) cy = Math.max(150000, slideCy - margin * 2);
      if (x + cx > slideCx) {
        x = Math.max(margin, slideCx - cx - margin);
        if (x + cx > slideCx) cx = Math.max(200000, slideCx - x - margin);
      }
      if (y + cy > slideCy) {
        y = Math.max(margin, slideCy - cy - margin);
        if (y + cy > slideCy) cy = Math.max(150000, slideCy - y - margin);
      }
      if (`${x},${y},${cx},${cy}` === origVals) return spXml;
      boundsClamped = true;
      return spXml
        .replace(offRe, `<a:off$1x="${x}"$3y="${y}"$5/>`)
        .replace(extRe, `<a:ext$1cx="${cx}"$3cy="${cy}"$5/>`);
    });

    // 3. Clamp overflowing table gridCol widths
    xml = xml.replace(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/gi, (gfXml) => {
      if (!/<a:tbl\b/i.test(gfXml)) return gfXml;
      const gfExt = /<a:ext\b[^>]*cx="(\d+)"/i.exec(gfXml);
      const gfOff = /<a:off\b[^>]*x="(-?\d+)"/i.exec(gfXml);
      const frameX = gfOff ? Math.max(0, Number(gfOff[1])) : 0;
      const maxAllowCx = Math.min(gfExt ? Number(gfExt[1]) : slideCx, slideCx - frameX - 120000);
      const colWidths = Array.from(gfXml.matchAll(/<a:gridCol\b[^>]*w="(\d+)"/gi)).map((m) => Number(m[1]));
      const colSum = colWidths.reduce((a, b) => a + b, 0);
      if (colSum <= maxAllowCx + 20000 || colSum <= 0) return gfXml;
      const scale = maxAllowCx / colSum;
      tableClamped = true;
      return gfXml.replace(/(<a:gridCol\b[^>]*w=")(\d+)(")/gi, (_m, p1, w, p3) => {
        return `${p1}${Math.max(400000, Math.floor(Number(w) * scale))}${p3}`;
      });
    });

    // 4. Ensure <a:ea typeface="Microsoft YaHei"/> on CJK runs
    xml = xml.replace(/<a:r>[\s\S]*?<\/a:r>/gi, (rXml) => {
      const t = /<a:t>([\s\S]*?)<\/a:t>/i.exec(rXml)?.[1] || '';
      if (!CJK_RE.test(t)) return rXml;
      if (/<a:ea\b[^>]*typeface="[^"]*(?:YaHei|SimSun|SimHei|PingFang|Noto|Source Han|思源|微软雅黑)/i.test(rXml)) {
        return rXml;
      }
      cjkFontFixed = true;
      if (/<a:ea\b[^>]*\/>/i.test(rXml)) {
        return rXml.replace(/<a:ea\b[^>]*\/>/i, '<a:ea typeface="Microsoft YaHei"/>');
      }
      if (/<\/a:rPr>/i.test(rXml)) {
        return rXml.replace(/<\/a:rPr>/i, '<a:ea typeface="Microsoft YaHei"/></a:rPr>');
      }
      return rXml.replace(/<a:rPr([^>]*)\/>/i, '<a:rPr$1><a:ea typeface="Microsoft YaHei"/></a:rPr>');
    });

    if (xml !== orig) {
      entries.set(entryName, Buffer.from(xml, 'utf8'));
    }
  }

  if (mdCleaned) {
    actions.push('清洗幻灯片文字中残留的 Markdown 原始符号（** / ### / `）');
    fixedIssueCodes.push('PPTX_MARKDOWN_RESIDUE');
  }
  if (boundsClamped) {
    actions.push('将越界形状坐标与尺寸收缩回 16:9 画布安全区内');
    fixedIssueCodes.push('PPTX_SHAPE_OUT_OF_BOUNDS');
  }
  if (tableClamped) {
    actions.push('将超宽表格列宽等比缩放至画布与框架安全宽度内');
    fixedIssueCodes.push('PPTX_TABLE_WIDTH_OVERFLOW');
  }
  if (cjkFontFixed) {
    actions.push('为中文幻灯片文本补齐 Microsoft YaHei 东亚字体声明');
    fixedIssueCodes.push('PPTX_MISSING_CJK_FONT');
  }

  if (actions.length === 0) {
    return { buffer, repaired: false, actions, fixedIssueCodes };
  }

  const rebuilt = buildZipArchive(
    Array.from(entries.entries()).map(([name, content]) => ({ name, content }))
  );
  return { buffer: rebuilt, repaired: true, actions, fixedIssueCodes };
}

// ============================================================================
// Public Entrypoints: inspectDeliverableBuffer & inspectAndAutoRepairDeliverable
// ============================================================================

function computeScoreAndSummary(
  format: DeliverableFormat,
  issues: DeliverableQaIssue[],
  stats: DeliverableQaStats,
  visualRender: VisualRenderQaResult
): { passed: boolean; score: number; errorCount: number; warningCount: number; summary: string; suggestions: string[] } {
  let errorCount = 0;
  let warningCount = 0;
  let penalty = 0;
  const suggestionSet = new Set<string>();

  for (const issue of issues) {
    if (issue.severity === 'error') {
      errorCount += 1;
      penalty += 22;
    } else if (issue.severity === 'warning') {
      warningCount += 1;
      penalty += 7;
    } else {
      penalty += 2;
    }
    if (issue.suggestion) suggestionSet.add(issue.suggestion);
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  const passed = errorCount === 0;
  const formatLabel = format === 'docx' ? 'Word (.docx)' : 'PPT (.pptx)';
  const renderNote = visualRender.available
    ? `；视觉渲染已检查 ${visualRender.pagesRendered} 页（${visualRender.renderer}）`
    : '；已完成纯结构/版式确定性巡检';
  const summary =
    errorCount === 0 && warningCount === 0
      ? `${formatLabel} 交付质检通过（${score}/100 分，${stats.pageOrSlideCount} 页，0 阻塞错误，0 告警${renderNote}）。`
      : `${formatLabel} 交付质检${passed ? '基本通过但有优化项' : '存在阻塞问题'}（${score}/100 分，${errorCount} 项错误 / ${warningCount} 项告警${renderNote}）。`;

  return {
    passed,
    score,
    errorCount,
    warningCount,
    summary,
    suggestions: Array.from(suggestionSet)
  };
}

export async function inspectDeliverableBuffer(
  buffer: Buffer,
  opts?: InspectDeliverableOptions
): Promise<DeliverableQaReport> {
  const fallbackFormat: DeliverableFormat =
    opts?.format ?? (opts?.fileName && /\.pptx$/i.test(opts.fileName) ? 'pptx' : 'docx');
  let entries: Map<string, Buffer>;
  try {
    entries = readZipArchive(buffer);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const issues: DeliverableQaIssue[] = [
      {
        code: 'OFFICE_CORRUPT_ZIP',
        severity: 'error',
        message: `成品文件不是合法的 Office OOXML 压缩包：${msg}`,
        suggestion: '请重新生成该 Office 文件，切勿写入纯文本伪装为 .docx / .pptx。'
      }
    ];
    const stats: DeliverableQaStats = {
      format: fallbackFormat,
      sizeBytes: buffer.length,
      pageOrSlideCount: 0,
      paragraphCount: 0,
      tableCount: 0,
      imageCount: 0,
      brokenImageCount: 0,
      cjkCharCount: 0,
      hasHeader: false,
      hasFooter: false,
      markdownResidueCount: 0
    };
    const visualRender: VisualRenderQaResult = {
      available: false,
      renderer: null,
      reason: '文件结构已损坏，跳过视觉渲染',
      pagesRendered: 0,
      renderedPages: []
    };
    const scored = computeScoreAndSummary(fallbackFormat, issues, stats, visualRender);
    return {
      format: fallbackFormat,
      fileName: opts?.fileName,
      ...scored,
      issues,
      stats,
      visualRender
    };
  }

  const format = opts?.format ?? detectFormatFromZip(entries, opts?.fileName);
  const layerA =
    format === 'docx'
      ? inspectDocxEntries(entries, buffer.length)
      : inspectPptxEntries(entries, buffer);

  let visualRender: VisualRenderQaResult = {
    available: false,
    renderer: null,
    reason: '未启用视觉渲染层（仅执行零依赖 Layer A 结构与版式巡检）',
    pagesRendered: 0,
    renderedPages: []
  };
  const allIssues = [...layerA.issues];

  if (opts?.enableVisualRender !== false) {
    const layerB = await runVisualRenderLayer(buffer, format, {
      timeoutMs: opts?.visualRenderTimeoutMs,
      keepDir: opts?.keepRenderedImagesDir
    });
    visualRender = layerB.visualRender;
    allIssues.push(...layerB.issues);
  }

  const scored = computeScoreAndSummary(format, allIssues, layerA.stats, visualRender);
  return {
    format,
    fileName: opts?.fileName,
    ...scored,
    issues: allIssues,
    stats: layerA.stats,
    visualRender
  };
}

export async function inspectAndAutoRepairDeliverable(
  buffer: Buffer,
  opts?: InspectDeliverableOptions & { autoRepair?: boolean }
): Promise<{ buffer: Buffer; report: DeliverableQaReport }> {
  const initialReport = await inspectDeliverableBuffer(buffer, {
    ...opts,
    enableVisualRender: opts?.autoRepair ? false : opts?.enableVisualRender
  });

  const hasFixable = initialReport.issues.some((i) => i.autoFixable);
  if (!opts?.autoRepair || !hasFixable) {
    if (opts?.autoRepair && opts?.enableVisualRender !== false) {
      const fullReport = await inspectDeliverableBuffer(buffer, opts);
      return {
        buffer,
        report: {
          ...fullReport,
          autoRepair: { applied: false, actions: [], fixedIssueCodes: [] }
        }
      };
    }
    return {
      buffer,
      report: {
        ...initialReport,
        autoRepair: { applied: false, actions: [], fixedIssueCodes: [] }
      }
    };
  }

  const repaired =
    initialReport.format === 'docx'
      ? autoRepairDocxBuffer(buffer)
      : autoRepairPptxBuffer(buffer);

  const postReport = await inspectDeliverableBuffer(repaired.buffer, {
    ...opts,
    format: initialReport.format
  });

  return {
    buffer: repaired.buffer,
    report: {
      ...postReport,
      autoRepair: {
        applied: repaired.repaired,
        actions: repaired.actions,
        fixedIssueCodes: repaired.fixedIssueCodes
      }
    }
  };
}

export function formatDeliverableQaNotice(report: DeliverableQaReport): string {
  const lines: string[] = [];
  if (report.autoRepair?.applied && report.autoRepair.actions.length > 0) {
    lines.push(`【交付前自动修复】已自动修复 ${report.autoRepair.actions.length} 项版式问题：${report.autoRepair.actions.join('；')}`);
  }
  const notable = report.issues.filter((i) => i.severity === 'error' || i.severity === 'warning');
  if (notable.length > 0) {
    lines.push(`【交付质检报告（${report.score}/100 分，${report.errorCount} 错误 / ${report.warningCount} 告警）】`);
    for (const item of notable.slice(0, 8)) {
      const tag = item.severity === 'error' ? '错误' : '提醒';
      const loc = item.location ? `[${item.location}] ` : '';
      lines.push(`- [${tag}] ${loc}${item.message}（建议：${item.suggestion}）`);
    }
  }
  return lines.join('\n');
}

// Re-export zlib touchpoint only if needed internally
void zlib;
