import fs from 'node:fs';
import path from 'node:path';
import {
  AlignmentType,
  Bookmark,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  FootnoteReferenceRun,
  Header,
  HeadingLevel,
  ImageRun,
  InternalHyperlink,
  LeaderType,
  LineRuleType,
  Packer,
  PageBreak,
  PageNumber,
  PageReference,
  Paragraph,
  ShadingType,
  Tab,
  TabStopPosition,
  TabStopType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType
} from 'docx';
import ExcelJS from 'exceljs';
import type { XlsxCellPatchItem } from '@teachcub/shared';
import { buildZipArchive, readZipArchive } from './pptx-studio.js';
import { splitDocxBodyBlocksWithRanges } from './doc-extract.js';

// ============================================================================
// Professional Office Engines (Word .docx via `docx` + Excel .xlsx via `exceljs`)
// ============================================================================

const DOC_FONT_EA = 'Microsoft YaHei';
const DOC_FONT_ASCII = 'Calibri';
const DOC_COLOR_PRIMARY = '1B365D';
const DOC_COLOR_ACCENT = 'D99B10';
const DOC_COLOR_TEXT = '1F2328';
const DOC_COLOR_MUTED = '5F6B7A';
const DOC_COLOR_BORDER = 'D4DCE8';
const DOC_COLOR_TH_FILL = 'EDF2F7';
const DOC_COLOR_ZEBRA = 'FAFBFD';
const DOC_COLOR_TOTAL_FILL = 'F4EFE2';
const DOC_COLOR_QUOTE_FILL = 'FAF8F2';
const DOC_COLOR_CODE_FILL = 'F5F7FA';
const DOC_COLOR_GAP_TEXT = 'B45309';
const DOC_COLOR_GAP_FILL = 'FEF3C7';
const DOC_COLOR_BK_HIGHLIGHT = 'EFF6FF';
const DOC_CONTENT_WIDTH_TWIPS = 9026; // A4 (11906) - 2 * 1440 (1 inch margins)
const OFFICIAL_CONTENT_WIDTH_TWIPS = 8844; // GB/T 9704: A4 (11906) - 2 * 1531 (2.7 cm left/right margins)
const OFFICIAL_COLOR_BLACK = '000000';
const OFFICIAL_COLOR_BORDER = '4B5563';
const OFFICIAL_COLOR_TH_FILL = 'F2F4F7';

export type DocxStyleProfile = 'modern' | 'campus-official';

export interface ProDocxOptions {
  title: string;
  markdownBody: string;
  subtitle?: string;
  organization?: string;
  docNumber?: string;
  date?: string;
  includeCover?: boolean;
  includeToc?: boolean;
  headerText?: string;
  projectDir?: string;
  templateBuffer?: Buffer;
  styleProfile?: DocxStyleProfile;
  coverTitleLines?: string[];
  coverLogoPath?: string;
  repoRoot?: string;
}

export interface ProXlsxSheetInput {
  name: string;
  headers: string[];
  rows: Array<Array<string | number | null | undefined>>;
  footnote?: string;
}

export interface ProXlsxOptions {
  sheets: ProXlsxSheetInput[];
  title?: string;
}

function makeFont(font = DOC_FONT_EA, asciiFont?: string) {
  if (font === 'Consolas') {
    return { ascii: 'Consolas', hAnsi: 'Consolas', eastAsia: DOC_FONT_EA, cs: DOC_FONT_EA };
  }
  const ascii = asciiFont || (font === DOC_FONT_EA ? DOC_FONT_ASCII : 'Times New Roman');
  return {
    ascii,
    hAnsi: ascii,
    eastAsia: font,
    cs: font
  };
}

export function formatChineseOfficialDate(raw?: string): string {
  const s = String(raw || '').trim();
  const digits = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const toCnYear = (y: string) =>
    y
      .split('')
      .map((ch) => digits[Number(ch)] ?? ch)
      .join('');
  const toCnMonth = (mNum: number) => {
    const months = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
    return months[mNum] || String(mNum);
  };
  if (/^[二一〇零两\u4e00-\u9fa5]{4}年[一二三四五六七八九十]{1,2}月/.test(s)) {
    return s;
  }
  const ym = /(\d{4})\s*[-/.年]\s*(\d{1,2})/.exec(s);
  if (ym) {
    return `${toCnYear(ym[1]!)}年${toCnMonth(Number(ym[2]))}月`;
  }
  const now = new Date();
  return `${toCnYear(String(now.getFullYear()))}年${toCnMonth(now.getMonth() + 1)}月`;
}

function resolveCoverLogoImage(opts: ProDocxOptions): { buffer: Buffer; type: 'png' | 'jpg'; width: number; height: number } | null {
  const candidates: string[] = [];
  if (opts.coverLogoPath && opts.coverLogoPath.trim()) {
    candidates.push(opts.coverLogoPath.trim());
  }
  const roots = [opts.repoRoot, process.env.TEACHCUB_REPO_ROOT, process.cwd(), path.resolve(process.cwd(), '..', '..')].filter(
    (x): x is string => Boolean(x && x.trim())
  );
  for (const r of roots) {
    candidates.push(path.join(r, 'assets', 'branding', 'shanke-logo.png'));
  }
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const ext = path.extname(cand).toLowerCase().replace(/^\./, '');
        const imgType = ext === 'jpg' || ext === 'jpeg' ? 'jpg' : ext === 'png' ? 'png' : null;
        if (!imgType) continue;
        const buffer = fs.readFileSync(cand);
        const dims = readImageDimensions(buffer, ext) || { width: 303, height: 72 };
        const targetW = 240;
        const scale = targetW / Math.max(1, dims.width);
        return {
          buffer,
          type: imgType,
          width: Math.round(dims.width * scale),
          height: Math.round(dims.height * scale)
        };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function visualTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) || 0;
    width += cp > 0x2e7f ? 2 : 1;
  }
  return width;
}

function cleanText(raw: string): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    // Keep checkbox □ bound to its option label so □ never orphans at line end
    .replace(/□\s+/g, '□\u00A0');
}

interface FootnoteRegistry {
  definitions: Map<string, string>;
  entries: Array<{ id: number; key: string; text: string }>;
  unresolvedKeys: string[];
  resolve(key: string): number | null;
}

function extractMarkdownFootnotes(rawMarkdown: string): {
  cleanedBody: string;
  definitions: Map<string, string>;
} {
  const lines = cleanText(rawMarkdown).replace(/\r\n/g, '\n').split('\n');
  const definitions = new Map<string, string>();
  const keptLines: string[] = [];
  let inCode = false;
  let activeDefKey: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCode = !inCode;
      activeDefKey = null;
      keptLines.push(line);
      continue;
    }
    if (inCode) {
      keptLines.push(line);
      continue;
    }
    const defMatch = /^\[\^([^\s\]]+)\]:\s*(.*)$/.exec(trimmed);
    if (defMatch) {
      const key = defMatch[1]!.trim();
      const body = defMatch[2]!.trim();
      definitions.set(key, body);
      activeDefKey = key;
      continue;
    }
    if (activeDefKey && /^(?: {2,}|\t)\S/.test(line)) {
      const prev = definitions.get(activeDefKey) || '';
      definitions.set(activeDefKey, prev ? `${prev} ${trimmed}` : trimmed);
      continue;
    }
    activeDefKey = null;
    keptLines.push(line);
  }

  return { cleanedBody: keptLines.join('\n'), definitions };
}

function createFootnoteRegistry(definitions: Map<string, string>): FootnoteRegistry {
  let nextId = 1;
  const entries: Array<{ id: number; key: string; text: string }> = [];
  const unresolvedKeys: string[] = [];
  return {
    definitions,
    entries,
    unresolvedKeys,
    resolve(key: string): number | null {
      const text = definitions.get(key);
      if (text === undefined) {
        unresolvedKeys.push(key);
        return null;
      }
      const id = nextId++;
      entries.push({ id, key, text });
      return id;
    }
  };
}

function parseInlineRuns(
  rawText: string,
  base: {
    size?: number;
    color?: string;
    bold?: boolean;
    italics?: boolean;
    subtleLinks?: boolean;
    showUrlInFootnote?: boolean;
    fontFamily?: string;
    footnoteRegistry?: FootnoteRegistry;
    depth?: number;
  } = {}
): Array<TextRun | ExternalHyperlink | FootnoteReferenceRun> {
  const fullText = cleanText(rawText);
  const segments = fullText.split(/<br\s*\/?>/gi);
  const runs: Array<TextRun | ExternalHyperlink | FootnoteReferenceRun> = [];
  const size = base.size ?? 21; // 10.5pt
  const color = base.color ?? DOC_COLOR_TEXT;
  const fontObj = makeFont(base.fontFamily || DOC_FONT_EA);
  const depth = base.depth ?? 0;

  // Match Markdown footnotes [^id], bold-wrapped/plain 【待...】 gap tags, **bold** (allowing single * or `code` inside), *italic* (without eating trailing role markers like 工程师*、规划师*), `code`, [label](url), or bare http(s):// URLs
  const tokenRe =
    /(\[\^[^\s\]]+\]|(?:\*\*)?【待[^】]{2,140}】(?:\*\*)?|\*\*(?:(?!\*\*).)+\*\*|(?<![\u4e00-\u9fa5A-Za-z0-9）)》】])\*[^*\n\s](?:[^*\n]*[^*\n\s])?\*|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"'，。；、）】\]]+)/g;

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    if (segIdx > 0) {
      runs.push(new TextRun({ break: 1 }));
    }
    const text = segments[segIdx] || '';
    if (!text) continue;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    tokenRe.lastIndex = 0;

    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        runs.push(
          new TextRun({
            text: text.slice(lastIndex, match.index),
            size,
            color,
            bold: base.bold,
            italics: base.italics,
            font: fontObj
          })
        );
      }
      const token = match[0];
      const strippedGap = token.replace(/^\*\*|\*\*$/g, '');
      if (token.startsWith('[^') && token.endsWith(']')) {
        const key = token.slice(2, -1).trim();
        const fnId = base.footnoteRegistry ? base.footnoteRegistry.resolve(key) : null;
        if (fnId !== null) {
          // Separate adjacent superscript footnote numbers (e.g. ¹⁴,¹⁵) with Word Joiners so they never fuse or split across lines
          if (runs.length > 0 && runs[runs.length - 1] instanceof FootnoteReferenceRun) {
            runs.push(
              new TextRun({
                text: '\u2060,\u2060',
                superScript: true,
                size: Math.max(16, size - 2),
                color,
                font: fontObj
              })
            );
          }
          runs.push(new FootnoteReferenceRun(fnId));
        } else {
          runs.push(
            new TextRun({
              text: token,
              size,
              color,
              bold: base.bold,
              italics: base.italics,
              font: fontObj
            })
          );
        }
      } else if (strippedGap.startsWith('【待') && strippedGap.endsWith('】')) {
        runs.push(
          new TextRun({
            text: strippedGap,
            size,
            color: DOC_COLOR_GAP_TEXT,
            bold: true,
            font: fontObj,
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: DOC_COLOR_GAP_FILL }
          })
        );
      } else if (token.startsWith('**') && token.endsWith('**')) {
        const inner = token.slice(2, -2);
        if (depth < 2 && /(`[^`]+`|\[\^[^\s\]]+\]|【待[^】]{2,140}】|\[[^\]]+\]\(https?:\/\/)/.test(inner)) {
          runs.push(
            ...parseInlineRuns(inner, {
              ...base,
              bold: true,
              depth: depth + 1
            })
          );
        } else {
          runs.push(
            new TextRun({
              text: inner,
              size,
              color,
              bold: true,
              italics: base.italics,
              font: fontObj
            })
          );
        }
      } else if (token.startsWith('*') && token.endsWith('*')) {
        runs.push(
          new TextRun({
            text: token.slice(1, -1),
            size,
            color,
            bold: base.bold,
            italics: true,
            font: fontObj
          })
        );
      } else if (token.startsWith('`') && token.endsWith('`')) {
        runs.push(
          new TextRun({
            text: token.slice(1, -1),
            size: Math.max(18, size - 2),
            color: DOC_COLOR_PRIMARY,
            bold: base.bold,
            font: makeFont('Consolas'),
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: DOC_COLOR_CODE_FILL }
          })
        );
      } else if (token.startsWith('[')) {
        const mLink = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token);
        if (mLink) {
          const label = mLink[1]!;
          const url = mLink[2]!;
          runs.push(
            new ExternalHyperlink({
              link: url,
              children: [
                new TextRun({
                  text: label,
                  size,
                  color: base.subtleLinks ? '2C4A7C' : '1D4ED8',
                  bold: base.bold,
                  underline: base.subtleLinks ? undefined : {},
                  font: fontObj
                })
              ]
            })
          );
          // In footnotes, also display the clickable URL visibly when the label is an agency/title rather than the URL itself
          if (base.showUrlInFootnote && !/^https?:\/\//i.test(label) && !text.includes(url, match.index + token.length)) {
            runs.push(new TextRun({ text: '（', size, color, font: fontObj }));
            runs.push(
              new ExternalHyperlink({
                link: url,
                children: [
                  new TextRun({
                    text: url,
                    size: Math.max(16, size - 1),
                    color: '1D4ED8',
                    underline: {},
                    font: makeFont('Consolas')
                  })
                ]
              })
            );
            runs.push(new TextRun({ text: '）', size, color, font: fontObj }));
          }
        } else {
          runs.push(new TextRun({ text: token, size, color, bold: base.bold, font: fontObj }));
        }
      } else if (/^https?:\/\//i.test(token)) {
        const cleanUrl = token.replace(/[.,;:!?。，；：！？]+$/, '');
        const trailing = token.slice(cleanUrl.length);
        runs.push(
          new ExternalHyperlink({
            link: cleanUrl,
            children: [
              new TextRun({
                text: cleanUrl,
                size: Math.max(17, size - 2),
                color: base.subtleLinks ? '2C4A7C' : '1D4ED8',
                underline: base.subtleLinks ? undefined : {},
                font: makeFont('Consolas')
              })
            ]
          })
        );
        if (trailing) {
          runs.push(new TextRun({ text: trailing, size, color, bold: base.bold, font: fontObj }));
        }
      }
      lastIndex = match.index + token.length;
    }

    if (lastIndex < text.length) {
      runs.push(
        new TextRun({
          text: text.slice(lastIndex),
          size,
          color,
          bold: base.bold,
          italics: base.italics,
          font: fontObj
        })
      );
    }
  }

  if (runs.length === 0) {
    runs.push(
      new TextRun({
        text: '',
        size,
        color,
        bold: base.bold,
        italics: base.italics,
        font: makeFont()
      })
    );
  }
  return runs;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{1,}:?$/.test(c.trim()));
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let buf = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function parseTableAlignments(sepLine: string, colCount: number): Array<(typeof AlignmentType)[keyof typeof AlignmentType] | null> {
  const cells = splitTableRow(sepLine);
  return Array.from({ length: colCount }, (_, i) => {
    const raw = (cells[i] || '').trim();
    if (raw.startsWith(':') && raw.endsWith(':')) return AlignmentType.CENTER;
    if (raw.endsWith(':')) return AlignmentType.RIGHT;
    if (raw.startsWith(':')) return AlignmentType.LEFT;
    return null;
  });
}

function isNumericCellText(text: string): boolean {
  const t = text.replace(/\[\^[^\s\]]+\]/g, '').replace(/\*\*/g, '').replace(/`/g, '').trim();
  if (!t) return false;
  // Never treat OSTA occupation codes (e.g. 6-31-07-03) or 6-digit major codes as right-aligned quantities
  if (/^\d-\d{2}-\d{2}-\d{2}/.test(t) || /^\d{6}$/.test(t)) return false;
  return /^(?:[≥≤>=<+-]\s*)?\d[\d,]*(?:\.\d+)?(?:\s*(?:%|学时|学分|周|个月|年|元|万元|人|门|项|㎡|台|套|台\/套|台（套）|工位|室|间|人\/班|元\/生))?$/.test(
    t
  );
}

function readImageDimensions(buf: Buffer, ext: string): { width: number; height: number } | null {
  try {
    if (ext === 'png' && buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (ext === 'gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (ext === 'bmp' && buf.length >= 26) {
      return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)) };
    }
    if ((ext === 'jpg' || ext === 'jpeg') && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 8 < buf.length) {
        if (buf[offset] !== 0xff) break;
        const marker = buf[offset + 1]!;
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
        }
        const segLen = buf.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }
  } catch {
    // ignore malformed image headers
  }
  return null;
}

function resolveProjectImage(
  rawSrc: string,
  projectDir?: string
): { buffer: Buffer; type: 'png' | 'jpg' | 'gif' | 'bmp'; width: number; height: number } | null {
  if (!projectDir) return null;
  const cleaned = rawSrc.trim().replace(/^<|>$/g, '');
  if (!cleaned || /^https?:\/\//i.test(cleaned) || /^data:/i.test(cleaned)) return null;
  const root = path.resolve(projectDir);
  const resolved = path.resolve(root, cleaned);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;

  const rawExt = path.extname(resolved).toLowerCase().replace(/^\./, '');
  const imgType: 'png' | 'jpg' | 'gif' | 'bmp' | null =
    rawExt === 'png'
      ? 'png'
      : rawExt === 'jpg' || rawExt === 'jpeg'
        ? 'jpg'
        : rawExt === 'gif'
          ? 'gif'
          : rawExt === 'bmp'
            ? 'bmp'
            : null;
  if (!imgType) return null;

  const buffer = fs.readFileSync(resolved);
  if (buffer.length === 0 || buffer.length > 8 * 1024 * 1024) return null;
  const dims = readImageDimensions(buffer, rawExt) || { width: 480, height: 300 };
  const maxW = 520;
  const maxH = 380;
  const scale = Math.min(1, maxW / Math.max(1, dims.width), maxH / Math.max(1, dims.height));
  return {
    buffer,
    type: imgType,
    width: Math.max(48, Math.round(dims.width * scale)),
    height: Math.max(36, Math.round(dims.height * scale))
  };
}

function buildStyledDocxTable(
  headers: string[],
  rows: string[][],
  explicitAligns: Array<(typeof AlignmentType)[keyof typeof AlignmentType] | null>,
  footnoteRegistry?: FootnoteRegistry,
  styleProfile: DocxStyleProfile = 'modern'
): Table {
  const isOfficial = styleProfile === 'campus-official';
  const contentWidthTwips = isOfficial ? OFFICIAL_CONTENT_WIDTH_TWIPS : DOC_CONTENT_WIDTH_TWIPS;
  const colCount = Math.max(1, headers.length, ...rows.map((r) => r.length));
  const paddedHeaders = Array.from({ length: colCount }, (_, i) => headers[i] ?? '');
  const paddedRows = rows.map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? ''));

  // Compute proportional column widths in twips using per-<br>-line visual width & protecting engineering code/metadata columns
  const lineMaxWidth = (cell: string) => {
    const stripped = (cell || '').replace(/\[\^[^\s\]]+\]/g, '').replace(/\*\*|`/g, '');
    const parts = stripped.split(/<br\s*\/?>/gi);
    return Math.max(2, ...parts.map((p) => visualTextWidth(p.trim())));
  };
  const colWeights = Array.from({ length: colCount }, (_, ci) => {
    const headerPlain = (paddedHeaders[ci] || '').replace(/\*\*|`/g, '').replace(/<br\s*\/?>/gi, ' ').trim();
    let maxW = Math.max(4, lineMaxWidth(paddedHeaders[ci] || ''));
    let sumW = 0;
    const sampleRows = paddedRows.slice(0, 60);
    for (const r of sampleRows) {
      const w = lineMaxWidth(r[ci] || '');
      if (w > maxW) maxW = w;
      sumW += w;
    }
    const avgW = sampleRows.length > 0 ? sumW / sampleRows.length : maxW;
    const blended = Math.round(maxW * 0.65 + avgW * 0.35);
    if (/^(?:序号|层级)$/.test(headerPlain) && maxW <= 8) {
      return Math.min(7, Math.max(5, blended));
    }
    if (/^编号$/.test(headerPlain) && maxW <= 8) {
      return Math.min(8, Math.max(6, blended));
    }
    if (/(?:编号|编码|代码|文号|等级|域名|出处|网址)/.test(headerPlain)) {
      return Math.min(42, Math.max(15, blended));
    }
    return Math.min(68, Math.max(7, blended));
  });
  const totalWeight = colWeights.reduce((a, b) => a + b, 0) || colCount;
  const colFloors = Array.from({ length: colCount }, (_, ci) => {
    const headerPlain = (paddedHeaders[ci] || '').replace(/\*\*|`/g, '').replace(/<br\s*\/?>/gi, ' ').trim();
    if (/^(?:序号|层级)$/.test(headerPlain)) return 560;
    if (/(?:缺口编号|照片编号|编号)/.test(headerPlain) && colCount <= 7) return 1280;
    if (/(?:学校名称|院校名称)/.test(headerPlain) && colCount <= 6) return 1450;
    if (/(?:网址|链接)/.test(headerPlain) && colCount <= 7) return 1850;
    if (/(?:专业.*代码|代码|编码|域名|出处)/.test(headerPlain) && colCount <= 7) return 1450;
    if (/(?:等级|文号)/.test(headerPlain) && colCount <= 7) return 1020;
    return Math.min(840, Math.floor(contentWidthTwips / colCount));
  });
  const rawWidths = colWeights.map((w, ci) =>
    Math.max(colFloors[ci]!, Math.floor((w / totalWeight) * contentWidthTwips))
  );
  const rawSum = rawWidths.reduce((a, b) => a + b, 0);
  const colWidths = rawWidths.map((w, ci) =>
    Math.max(Math.min(colFloors[ci]!, 1500), Math.floor((w / rawSum) * contentWidthTwips))
  );
  const diff = contentWidthTwips - colWidths.reduce((a, b) => a + b, 0);
  if (colWidths.length > 0 && diff !== 0) {
    let maxIdx = 0;
    for (let i = 1; i < colWidths.length; i++) {
      if (colWidths[i]! > colWidths[maxIdx]!) maxIdx = i;
    }
    colWidths[maxIdx] = Math.max(600, colWidths[maxIdx]! + diff);
  }

  const hasOtherEduTierHeader = paddedHeaders.some((h) => /(?:高职专科|应用型本科|普通.*本科)/.test(h || ''));
  const bkFocusColIndices = new Set<number>();
  if (hasOtherEduTierHeader) {
    paddedHeaders.forEach((h, ci) => {
      if (/职业本科/.test(h || '')) bkFocusColIndices.add(ci);
    });
  }

  const colIsNumeric = Array.from({ length: colCount }, (_, ci) => {
    if (explicitAligns[ci]) return false;
    const nonEmpty = paddedRows.map((r) => r[ci] || '').filter((v) => v.trim().length > 0);
    if (nonEmpty.length === 0) return false;
    const numCount = nonEmpty.filter(isNumericCellText).length;
    return numCount / nonEmpty.length >= 0.7;
  });
  const colIsUrl = Array.from({ length: colCount }, (_, ci) => {
    const nonEmpty = paddedRows.map((r) => r[ci] || '').filter((v) => v.trim().length > 0);
    if (nonEmpty.length === 0) return false;
    const urlCount = nonEmpty.filter((v) => /https?:\/\//i.test(v)).length;
    return urlCount / nonEmpty.length >= 0.5;
  });

  const cellMargins = { top: 80, bottom: 80, left: 105, right: 105 };
  const fontSize = colCount >= 7 ? 17 : colCount >= 5 ? 19 : 21;
  const tblFont = isOfficial ? '宋体' : DOC_FONT_EA;
  const hdrBorderColor = isOfficial ? OFFICIAL_COLOR_BORDER : DOC_COLOR_PRIMARY;
  const gridBorderColor = isOfficial ? '8C959F' : DOC_COLOR_BORDER;
  const hdrFill = isOfficial ? OFFICIAL_COLOR_TH_FILL : DOC_COLOR_TH_FILL;
  const hdrTextColor = isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_PRIMARY;
  const bodyTextColor = isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_TEXT;

  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: paddedHeaders.map((h, ci) => {
      const align = explicitAligns[ci] ?? (isOfficial ? AlignmentType.CENTER : colIsNumeric[ci] ? AlignmentType.RIGHT : AlignmentType.LEFT);
      return new TableCell({
        width: { size: colWidths[ci]!, type: WidthType.DXA },
        verticalAlign: VerticalAlign.CENTER,
        margins: cellMargins,
        shading: { type: ShadingType.CLEAR, color: 'auto', fill: hdrFill },
        borders: {
          top: { style: BorderStyle.SINGLE, size: 8, color: hdrBorderColor },
          bottom: { style: BorderStyle.SINGLE, size: 6, color: hdrBorderColor },
          left: { style: BorderStyle.SINGLE, size: 4, color: gridBorderColor },
          right: { style: BorderStyle.SINGLE, size: 4, color: gridBorderColor }
        },
        children: [
          new Paragraph({
            alignment: align,
            keepNext: true,
            spacing: { before: 20, after: 20, line: 260 },
            children: parseInlineRuns(h, { size: fontSize, color: hdrTextColor, bold: true, fontFamily: tblFont, footnoteRegistry })
          })
        ]
      });
    })
  });

  const bodyRows = paddedRows.map((row, ri) => {
    const firstCell = (row[0] || '').replace(/\*\*/g, '').trim();
    const isTotalRow = /^(合计|总计|小计|汇总|总学时|总学分)/.test(firstCell);
    const isBkFocusRow =
      !isTotalRow &&
      bkFocusColIndices.size === 0 &&
      (row.some((c) => /职业本科[^，。；]{0,12}\*|\*（职业本科）/.test(c || '')) ||
        (row.some((c) => /^职业本科(?:（[^）]{1,16}）)?\*?$/.test((c || '').replace(/\*\*/g, '').trim())) &&
          !row.some((c) => /高职专科/.test(c || ''))));
    const rowBaseFill = isOfficial
      ? isTotalRow
        ? 'F3F4F6'
        : isBkFocusRow
          ? 'F5F8FC'
          : 'FFFFFF'
      : isTotalRow
        ? DOC_COLOR_TOTAL_FILL
        : isBkFocusRow
          ? DOC_COLOR_BK_HIGHLIGHT
          : ri % 2 === 1
            ? DOC_COLOR_ZEBRA
            : 'FFFFFF';
    const isLast = ri === paddedRows.length - 1;

    return new TableRow({
      cantSplit: true,
      children: row.map((cellText, ci) => {
        const align =
          explicitAligns[ci] ?? (colIsNumeric[ci] || isNumericCellText(cellText) ? AlignmentType.RIGHT : AlignmentType.LEFT);
        const cellFill = !isTotalRow && bkFocusColIndices.has(ci) ? (isOfficial ? 'F5F8FC' : DOC_COLOR_BK_HIGHLIGHT) : rowBaseFill;
        return new TableCell({
          width: { size: colWidths[ci]!, type: WidthType.DXA },
          verticalAlign: VerticalAlign.CENTER,
          margins: cellMargins,
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: cellFill },
          borders: {
            top: isTotalRow
              ? { style: BorderStyle.SINGLE, size: 6, color: hdrBorderColor }
              : { style: BorderStyle.SINGLE, size: 4, color: gridBorderColor },
            bottom: isLast
              ? { style: BorderStyle.SINGLE, size: 8, color: hdrBorderColor }
              : { style: BorderStyle.SINGLE, size: 4, color: gridBorderColor },
            left: { style: BorderStyle.SINGLE, size: 4, color: gridBorderColor },
            right: { style: BorderStyle.SINGLE, size: 4, color: gridBorderColor }
          },
          children: [
            new Paragraph({
              alignment: align,
              spacing: { before: 15, after: 15, line: 260 },
              children: parseInlineRuns(cellText, {
                size: colIsUrl[ci] ? Math.max(15, fontSize - 2) : fontSize,
                color: isTotalRow ? hdrTextColor : bodyTextColor,
                bold: isTotalRow,
                fontFamily: tblFont,
                footnoteRegistry
              })
            })
          ]
        });
      })
    });
  });

  return new Table({
    layout: TableLayoutType.FIXED,
    width: { size: contentWidthTwips, type: WidthType.DXA },
    columnWidths: colWidths,
    rows: [headerRow, ...bodyRows]
  });
}

function shouldIncludeInOutline(
  level: number,
  cleanHeadingText: string,
  inAppendix: boolean,
  isOfficial = false
): boolean {
  if (level > 3) return false;
  if (!inAppendix) return true;
  if (level === 1) return !isOfficial;
  return level === 2 && /^(?:附\s*[录件]\s*\d+)/.test(cleanHeadingText);
}

function extractOutlineHeadings(
  markdownBody: string,
  isOfficial = false
): Array<{ level: number; text: string; bookmarkId: string }> {
  const out: Array<{ level: number; text: string; bookmarkId: string }> = [];
  let inCode = false;
  let inAppendix = false;
  let seq = 0;
  for (const raw of markdownBody.replace(/\r\n/g, '\n').split('\n')) {
    if (raw.trim().startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = /^(#{1,3})\s+(.+)$/.exec(raw.trim());
    if (m) {
      const level = m[1]!.length;
      const text = m[2]!.replace(/\[\^[^\s\]]+\]/g, '').replace(/\*\*/g, '').replace(/`/g, '').trim();
      if (level === 1 && /^附\s*[录件]/.test(text)) {
        inAppendix = true;
      }
      if (!shouldIncludeInOutline(level, text, inAppendix, isOfficial)) continue;
      seq += 1;
      out.push({
        level,
        text,
        bookmarkId: `toc_sec_${seq}`
      });
    }
  }
  return out;
}

function parseMarkdownToDocxChildren(
  markdownBody: string,
  opts: {
    projectDir?: string;
    allowImages: boolean;
    formalChineseIndent?: boolean;
    styleProfile?: DocxStyleProfile;
    footnoteRegistry?: FootnoteRegistry;
    emitHeadingBookmarks?: boolean;
  }
): Array<Paragraph | Table> {
  const isOfficial = opts.styleProfile === 'campus-official';
  const bodyFont = isOfficial ? '仿宋_GB2312' : DOC_FONT_EA;
  const bodySize = isOfficial ? 32 : 21; // GB/T 9704 三号 16pt vs modern 10.5pt
  const bodyColor = isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_TEXT;
  const officialLineSpacing = { before: 0, after: 0, line: 560, lineRule: LineRuleType.AT_LEAST };
  const lines = cleanText(markdownBody).replace(/\r\n/g, '\n').split('\n');
  const children: Array<Paragraph | Table> = [];
  let i = 0;
  let seenFirstMajorPart = false;
  let justEmittedAppendixBanner = false;
  let inAppendixSection = false;
  let tocHeadingSeq = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      children.push(
        new Paragraph({
          spacing: { before: 80, after: 120, line: 260 },
          indent: { left: 180, right: 180 },
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: DOC_COLOR_CODE_FILL },
          border: {
            top: { style: BorderStyle.SINGLE, size: 4, color: DOC_COLOR_BORDER },
            bottom: { style: BorderStyle.SINGLE, size: 4, color: DOC_COLOR_BORDER },
            left: { style: BorderStyle.SINGLE, size: 12, color: DOC_COLOR_PRIMARY },
            right: { style: BorderStyle.SINGLE, size: 4, color: DOC_COLOR_BORDER }
          },
          children: codeLines.flatMap((cl, idx) => {
            const r = new TextRun({
              text: cl || ' ',
              size: 18,
              color: DOC_COLOR_TEXT,
              font: makeFont('Consolas')
            });
            return idx === 0 ? [r] : [new TextRun({ break: 1 }), r];
          })
        })
      );
      continue;
    }

    // Horizontal rule
    if (/^([-*_]){3,}$/.test(trimmed)) {
      children.push(
        new Paragraph({
          spacing: { before: 120, after: 120 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: DOC_COLOR_BORDER } },
          children: []
        })
      );
      i++;
      continue;
    }

    // GFM Pipe Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = splitTableRow(trimmed);
      const aligns = parseTableAlignments(lines[i + 1]!, headers.length);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i]!.trim();
        if (!rowLine || !rowLine.includes('|')) break;
        rows.push(splitTableRow(rowLine));
        i++;
      }
      children.push(buildStyledDocxTable(headers, rows, aligns, opts.footnoteRegistry, opts.styleProfile || 'modern'));
      if (!isOfficial) {
        children.push(new Paragraph({ spacing: { before: 0, after: 100 }, children: [] }));
      }
      continue;
    }

    // Markdown image: ![alt](path) (supports footnote markers like [^1] inside alt caption,
    // and deduplicates an immediately following explicit "图 3-1 ..." caption line while preserving its footnotes)
    const imgMatch = /^!\[((?:[^\[\]]|\[\^[^\s\]]+\])*)\]\(([^)]+)\)$/.exec(trimmed);
    if (imgMatch) {
      const alt = (imgMatch[1] || '').trim();
      const src = (imgMatch[2] || '').trim();
      const resolvedImg = opts.allowImages ? resolveProjectImage(src, opts.projectDir) : null;

      // Peek ahead past blank lines for an explicit figure caption line (e.g. "图 3-1 标题[^1][^2]" or "**图 3-1 ...**")
      let nextIdx = i + 1;
      while (nextIdx < lines.length && !lines[nextIdx]!.trim()) nextIdx++;
      let explicitCaption: string | null = null;
      if (nextIdx < lines.length) {
        const nextRaw = lines[nextIdx]!.trim();
        const unwrapped = nextRaw
          .replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1')
          .replace(/^_{1,2}(.+?)_{1,2}$/, '$1')
          .trim();
        const looksLikeFigCaption =
          /^(?:图\s*[\dA-Za-z一二三四五六七八九十][\dA-Za-z一二三四五六七八九十\-.—–]*|图[:：])\s*\S+/.test(unwrapped) &&
          unwrapped.length <= 160 &&
          !unwrapped.includes('。') &&
          !unwrapped.startsWith('#') &&
          !unwrapped.startsWith('|');
        if (looksLikeFigCaption) {
          explicitCaption = unwrapped;
        }
      }

      if (resolvedImg) {
        const effectiveCaption = explicitCaption
          ? explicitCaption
          : alt
            ? /^(?:图\s*[\dA-Za-z一二三四五六七八九十]|图[:：])/.test(alt)
              ? alt
              : `图：${alt}`
            : '';
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            keepNext: Boolean(effectiveCaption),
            spacing: { before: 120, after: effectiveCaption ? 40 : 120 },
            children: [
              new ImageRun({
                data: resolvedImg.buffer,
                type: resolvedImg.type,
                transformation: { width: resolvedImg.width, height: resolvedImg.height }
              })
            ]
          })
        );
        if (effectiveCaption) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 40, after: 160, line: 280 },
              children: parseInlineRuns(effectiveCaption, {
                size: isOfficial ? 21 : 18,
                color: isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_MUTED,
                bold: isOfficial,
                fontFamily: isOfficial ? '宋体' : DOC_FONT_EA,
                footnoteRegistry: opts.footnoteRegistry
              })
            })
          );
        }
      } else {
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 80, after: 100 },
            children: [
              new TextRun({
                text: `[附图：${explicitCaption || alt || src}]`,
                size: 19,
                color: DOC_COLOR_MUTED,
                italics: true,
                font: makeFont()
              })
            ]
          })
        );
      }
      i = explicitCaption ? nextIdx + 1 : i + 1;
      continue;
    }

    // Headings (support H1-H6 so deep headings never leak raw ### Markdown into Word)
    const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const headingText = hMatch[2]!.trim();
      const levelEnum =
        level === 1
          ? HeadingLevel.HEADING_1
          : level === 2
            ? HeadingLevel.HEADING_2
            : level === 3
              ? HeadingLevel.HEADING_3
              : level === 4
                ? HeadingLevel.HEADING_4
                : level === 5
                  ? HeadingLevel.HEADING_5
                  : HeadingLevel.HEADING_6;
      const isMajorPart = level === 1 && /^(?:第[一二三四五六七八九十]+部分|附\s*[录件])/.test(headingText);
      const isAppendixBanner = level === 1 && /^附\s*[录件]/.test(headingText);
      const isAppendixStart = level === 2 && /^附\s*[录件]\s*\d+/.test(headingText);
      const shouldPageBreakBefore =
        (isMajorPart && seenFirstMajorPart) ||
        (isAppendixStart && seenFirstMajorPart && (!justEmittedAppendixBanner || isOfficial));
      if (isMajorPart) seenFirstMajorPart = true;
      if (isAppendixBanner) inAppendixSection = true;
      justEmittedAppendixBanner = isAppendixBanner;

      // In campus-official mode, skip the artificial "# 附件 全套支撑文件..." banner page so Part 4 flows directly to page-break -> "附件 1：..."
      if (isOfficial && isAppendixBanner) {
        i++;
        continue;
      }

      let hSize = level === 1 ? 30 : level === 2 ? 26 : level === 3 ? 23 : 21;
      let hColor = level <= 2 ? DOC_COLOR_PRIMARY : DOC_COLOR_TEXT;
      let hBold = true;
      let hFont = DOC_FONT_EA;
      let hAlign: (typeof AlignmentType)[keyof typeof AlignmentType] | undefined = undefined;
      let hIndent: { firstLine?: number } | undefined = undefined;
      let hSpacing: any = { before: level === 1 ? 260 : level === 2 ? 200 : 140, after: level <= 2 ? 120 : 80, line: 280 };
      let hBorder: any =
        level === 1 ? { bottom: { style: BorderStyle.SINGLE, size: 6, color: DOC_COLOR_BORDER } } : undefined;

      if (isOfficial) {
        hColor = OFFICIAL_COLOR_BLACK;
        hBorder = undefined;
        if (level === 1) {
          // 第一部分 调研背景及目标: 华文中宋 15pt 加粗居中
          hFont = '华文中宋';
          hSize = 30;
          hBold = true;
          hAlign = AlignmentType.CENTER;
          hSpacing = { before: 120, after: 200, line: 560, lineRule: LineRuleType.AT_LEAST };
        } else if (level === 2) {
          // 一、调研背景 / 附件 1：...: 黑体 三号 16pt 首行缩进2字
          hFont = '黑体';
          hSize = 32;
          hBold = false;
          hIndent = isAppendixStart ? undefined : { firstLine: 640 };
          hSpacing = { before: 160, after: 80, line: 560, lineRule: LineRuleType.AT_LEAST };
        } else if (level === 3) {
          // （一）国家战略和区域经济发展要求: 楷体_GB2312 三号 加粗 首行缩进2字
          hFont = '楷体_GB2312';
          hSize = 32;
          hBold = true;
          hIndent = { firstLine: 640 };
          hSpacing = { before: 100, after: 40, line: 560, lineRule: LineRuleType.AT_LEAST };
        } else {
          // 1.国家战略要求: 仿宋_GB2312 三号 加粗 首行缩进2字
          hFont = '仿宋_GB2312';
          hSize = 32;
          hBold = true;
          hIndent = { firstLine: 640 };
          hSpacing = { before: 60, after: 20, line: 560, lineRule: LineRuleType.AT_LEAST };
        }
      }

      const headingRuns = parseInlineRuns(headingText, {
        size: hSize,
        color: hColor,
        bold: hBold,
        italics: false,
        fontFamily: hFont,
        footnoteRegistry: opts.footnoteRegistry
      });
      const cleanHeadingForOutline = headingText.replace(/\[\^[^\s\]]+\]/g, '').replace(/\*\*/g, '').replace(/`/g, '').trim();
      let paraChildren: Array<TextRun | ExternalHyperlink | FootnoteReferenceRun | Bookmark> = headingRuns;
      if (opts.emitHeadingBookmarks && shouldIncludeInOutline(level, cleanHeadingForOutline, inAppendixSection, isOfficial)) {
        tocHeadingSeq += 1;
        paraChildren = [
          new Bookmark({
            id: `toc_sec_${tocHeadingSeq}`,
            children: headingRuns
          })
        ];
      }
      children.push(
        new Paragraph({
          heading: levelEnum,
          alignment: hAlign,
          keepNext: true,
          pageBreakBefore: shouldPageBreakBefore,
          indent: hIndent,
          spacing: hSpacing,
          border: hBorder,
          children: paraChildren
        })
      );
      i++;
      continue;
    }

    justEmittedAppendixBanner = false;

    // Blockquote (merge consecutive > lines; in campus-official mode NEVER draw yellow/gold boxes)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      if (isOfficial) {
        const joined = quoteLines.join(' ').trim();
        if (joined && !/^(?:数据来源|来源|注[:：]\s*数据来源)[:：]/.test(joined)) {
          children.push(
            new Paragraph({
              spacing: officialLineSpacing,
              indent: { firstLine: 640 },
              children: parseInlineRuns(joined, {
                size: bodySize,
                color: bodyColor,
                fontFamily: bodyFont,
                footnoteRegistry: opts.footnoteRegistry
              })
            })
          );
        }
      } else {
        children.push(
          new Paragraph({
            spacing: { before: 90, after: 110, line: 300 },
            indent: { left: 220, right: 160 },
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: DOC_COLOR_QUOTE_FILL },
            border: {
              left: { style: BorderStyle.SINGLE, size: 18, color: DOC_COLOR_ACCENT }
            },
            children: quoteLines.flatMap((ql, idx) => {
              const runs = parseInlineRuns(ql, { size: 20, color: DOC_COLOR_MUTED, footnoteRegistry: opts.footnoteRegistry });
              return idx === 0 ? runs : [new TextRun({ break: 1 }), ...runs];
            })
          })
        );
      }
      continue;
    }

    // Unordered list item
    const ulMatch = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (ulMatch) {
      const depth = Math.min(2, Math.floor((ulMatch[1]?.length || 0) / 2));
      const bulletChar = depth === 0 ? '• ' : depth === 1 ? '◦ ' : '▪ ';
      children.push(
        new Paragraph({
          spacing: isOfficial ? officialLineSpacing : { before: 40, after: 65, line: 310 },
          indent: isOfficial ? { firstLine: 640 } : { left: 360 + depth * 280, hanging: 200 },
          children: [
            ...(isOfficial
              ? []
              : [
                  new TextRun({
                    text: bulletChar,
                    size: 21,
                    color: DOC_COLOR_ACCENT,
                    bold: true,
                    font: makeFont()
                  })
                ]),
            ...parseInlineRuns(ulMatch[2]!.trim(), {
              size: bodySize,
              color: bodyColor,
              fontFamily: bodyFont,
              footnoteRegistry: opts.footnoteRegistry
            })
          ]
        })
      );
      i++;
      continue;
    }

    // Ordered list item
    const olMatch = /^(\s*)(\d+)[.)]\s+(.+)$/.exec(line);
    if (olMatch) {
      const depth = Math.min(2, Math.floor((olMatch[1]?.length || 0) / 2));
      children.push(
        new Paragraph({
          spacing: isOfficial ? officialLineSpacing : { before: 40, after: 65, line: 310 },
          indent: isOfficial ? { firstLine: 640 } : { left: 400 + depth * 280, hanging: 260 },
          children: [
            new TextRun({
              text: isOfficial ? `${olMatch[2]}.` : `${olMatch[2]}. `,
              size: bodySize,
              color: isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_PRIMARY,
              bold: !isOfficial,
              font: makeFont(bodyFont)
            }),
            ...parseInlineRuns(olMatch[3]!.trim(), {
              size: bodySize,
              color: bodyColor,
              fontFamily: bodyFont,
              footnoteRegistry: opts.footnoteRegistry
            })
          ]
        })
      );
      i++;
      continue;
    }

    // Table caption (e.g. "表3-2-1 ...", "表A1-1 ..." or "**表3-2-1 ...**") bound cleanly to following table via keepNext
    const plainCaption = trimmed.replace(/^\*\*|\*\*$/g, '').trim();
    if (/^表\s*[A-Za-z0-9一二三四五六七八九十]+[-－—.A-Za-z0-9]*\s+\S+/.test(plainCaption) && plainCaption.length <= 90) {
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          keepNext: true,
          spacing: { before: 140, after: 60, line: 280 },
          children: parseInlineRuns(plainCaption, {
            size: isOfficial ? 21 : 20,
            color: isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_PRIMARY,
            bold: true,
            fontFamily: isOfficial ? '黑体' : DOC_FONT_EA,
            footnoteRegistry: opts.footnoteRegistry
          })
        })
      );
      i++;
      continue;
    }

    // Standalone Figure caption (e.g. "图3-1-1 ...", "图A1-1 ...")
    if (/^图\s*[A-Za-z0-9一二三四五六七八九十]+[-－—.A-Za-z0-9]*\s+\S+/.test(plainCaption) && plainCaption.length <= 90) {
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 40, after: 140, line: 280 },
          children: parseInlineRuns(plainCaption, {
            size: isOfficial ? 21 : 18,
            color: isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_MUTED,
            bold: isOfficial,
            fontFamily: isOfficial ? '宋体' : DOC_FONT_EA,
            footnoteRegistry: opts.footnoteRegistry
          })
        })
      );
      i++;
      continue;
    }

    // Normal paragraph (in campus-official mode, apply exact 2-char 640-twip first-line indent including bold-lead paragraphs!)
    const applyIndent = isOfficial
      ? !/^(?:备注[:：]|注[:：]|□|☐)/.test(trimmed)
      : Boolean(opts.formalChineseIndent) &&
        trimmed.length >= 42 &&
        !/^(?:备注|注[:：]|说明[:：]|来源[:：]|数据来源[:：]|□|☐|①|②|③|④|\*\*[^*]+[:：])/.test(trimmed);
    children.push(
      new Paragraph({
        spacing: isOfficial ? officialLineSpacing : { before: 40, after: 110, line: 324 },
        indent: applyIndent ? { firstLine: isOfficial ? 640 : 420 } : undefined,
        children: parseInlineRuns(trimmed, {
          size: bodySize,
          color: bodyColor,
          fontFamily: bodyFont,
          footnoteRegistry: opts.footnoteRegistry
        })
      })
    );
    i++;
  }

  return children;
}

function escapeXmlText(raw: string): string {
  return cleanText(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function replaceTemplatePlaceholdersInXml(xml: string, map: Record<string, string>): string {
  // Replace placeholders both in contiguous runs and split across <w:r> runs within a <w:p>
  let out = xml;
  for (const [key, val] of Object.entries(map)) {
    if (!val) continue;
    const escaped = escapeXmlText(val);
    out = out.split(key).join(escaped);
  }
  out = out.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (pXml) => {
    const plain = Array.from(pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g))
      .map((m) => m[1] || '')
      .join('');
    let matchedKey: string | null = null;
    for (const key of Object.keys(map)) {
      if (map[key] && plain.includes(key)) {
        matchedKey = key;
        break;
      }
    }
    if (!matchedKey) return pXml;
    let nextPlain = plain;
    for (const [key, val] of Object.entries(map)) {
      if (val) nextPlain = nextPlain.split(key).join(escapeXmlText(val));
    }
    // Put replaced text into the first <w:t> and clear subsequent <w:t> runs in this paragraph
    let first = true;
    return pXml.replace(/<w:t(\b[^>]*)>[\s\S]*?<\/w:t>/g, (_m, attrs: string) => {
      if (first) {
        first = false;
        const spaceAttr = /xml:space=/.test(attrs) ? attrs : `${attrs} xml:space="preserve"`;
        return `<w:t${spaceAttr}>${nextPlain}</w:t>`;
      }
      return '<w:t></w:t>';
    });
  });
  return out;
}

function injectIntoDocxTemplate(
  templateBuffer: Buffer,
  generatedBodyDocxBuffer: Buffer,
  opts: ProDocxOptions
): Buffer {
  const tplEntries = readZipArchive(templateBuffer);
  const tplDocXmlBuf = tplEntries.get('word/document.xml');
  if (!tplDocXmlBuf) {
    throw new Error('所选模板不是有效的 .docx 文件（缺少 word/document.xml）');
  }

  const genEntries = readZipArchive(generatedBodyDocxBuffer);
  const genDocXml = genEntries.get('word/document.xml')?.toString('utf8') || '';
  const genBodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(genDocXml);
  if (!genBodyMatch) {
    return generatedBodyDocxBuffer;
  }
  // Strip trailing <w:sectPr> from generated body so template's page setup/headers/footers win
  const injectedXml = genBodyMatch[1]!.replace(/<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>\s*$/, '').trim();

  let tplDocXml = tplDocXmlBuf.toString('utf8');
  tplDocXml = replaceTemplatePlaceholdersInXml(tplDocXml, {
    '{{TITLE}}': opts.title || '',
    '{{标题}}': opts.title || '',
    '{{SUBTITLE}}': opts.subtitle || '',
    '{{副标题}}': opts.subtitle || '',
    '{{ORG}}': opts.organization || '',
    '{{单位}}': opts.organization || '',
    '{{DATE}}': opts.date || '',
    '{{日期}}': opts.date || '',
    '{{DOC_NO}}': opts.docNumber || '',
    '{{文号}}': opts.docNumber || ''
  });

  // Find body placeholder paragraph ({{CONTENT}}, {{正文}}, {{BODY}}, 【正文】) even if Word split runs
  let replacedBodyPlaceholder = false;
  tplDocXml = tplDocXml.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (pXml) => {
    if (replacedBodyPlaceholder) return pXml;
    const plain = Array.from(pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g))
      .map((m) => m[1] || '')
      .join('')
      .trim();
    if (/^(\{\{\s*(?:CONTENT|BODY|正文)\s*\}\}|【正文】)$/.test(plain)) {
      replacedBodyPlaceholder = true;
      return injectedXml;
    }
    return pXml;
  });

  if (!replacedBodyPlaceholder) {
    // Append generated body right before the final <w:sectPr> (preserving template redhead/header content)
    const lastSectIdx = tplDocXml.lastIndexOf('<w:sectPr');
    if (lastSectIdx !== -1) {
      tplDocXml = `${tplDocXml.slice(0, lastSectIdx)}${injectedXml}${tplDocXml.slice(lastSectIdx)}`;
    } else {
      tplDocXml = tplDocXml.replace(/<\/w:body>/, `${injectedXml}</w:body>`);
    }
  }

  tplEntries.set('word/document.xml', Buffer.from(tplDocXml, 'utf8'));
  return buildZipArchive(Array.from(tplEntries.entries()).map(([name, content]) => ({ name, content })));
}

export async function buildProDocxBuffer(opts: ProDocxOptions): Promise<Buffer> {
  const title = cleanText(opts.title || '未命名文档').trim() || '未命名文档';
  const rawMarkdownBody = cleanText(opts.markdownBody || '');
  const styleProfile: DocxStyleProfile = opts.styleProfile || 'modern';
  const isOfficial = styleProfile === 'campus-official';
  const useTemplate = Boolean(opts.templateBuffer && opts.templateBuffer.length > 0);
  const extractedFootnotes = extractMarkdownFootnotes(rawMarkdownBody);
  const markdownBody = extractedFootnotes.cleanedBody;
  const footnoteRegistry = !useTemplate ? createFootnoteRegistry(extractedFootnotes.definitions) : undefined;
  const outlineHeadings = !useTemplate ? extractOutlineHeadings(markdownBody, isOfficial) : [];
  const shouldEmitToc =
    !useTemplate &&
    (opts.includeToc === true ||
      (opts.includeToc !== false && outlineHeadings.filter((h) => h.level === 1).length >= 4 && markdownBody.length >= 900));
  const bodyBlocks = parseMarkdownToDocxChildren(markdownBody, {
    projectDir: opts.projectDir,
    allowImages: !useTemplate,
    formalChineseIndent: Boolean(opts.includeCover),
    styleProfile,
    footnoteRegistry,
    emitHeadingBookmarks: shouldEmitToc && outlineHeadings.length > 0
  });
  const hasBodyBlocks = bodyBlocks.length > 0;
  const children: Array<Paragraph | Table> = [];

  if (!useTemplate) {
    if (opts.includeCover) {
      if (isOfficial) {
        // Teacher Zhai / Chinese University Official Cover: top-left logo, clean centered 2-line 华文中宋 26pt bold title, bottom 黑体 18pt org + Chinese date
        const logo = resolveCoverLogoImage(opts);
        if (logo) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.LEFT,
              spacing: { before: 0, after: 0 },
              children: [
                new ImageRun({
                  data: logo.buffer,
                  type: logo.type,
                  transformation: { width: logo.width, height: logo.height }
                })
              ]
            })
          );
        }
        const coverLines =
          opts.coverTitleLines && opts.coverTitleLines.length > 0
            ? opts.coverTitleLines
            : [title];
        coverLines.forEach((lineText, idx) => {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: {
                before: idx === 0 ? (logo ? 2900 : 3400) : 140,
                after: idx === coverLines.length - 1 ? 200 : 0,
                line: 600,
                lineRule: LineRuleType.AT_LEAST
              },
              children: [
                new TextRun({
                  text: cleanText(lineText),
                  size: 52, // 26pt (初号/小初公文封面大标题)
                  bold: true,
                  color: OFFICIAL_COLOR_BLACK,
                  font: makeFont('华文中宋')
                })
              ]
            })
          );
        });
        const orgLabel = cleanText(opts.organization || '山东科技职业大学').trim();
        const dateLabel = formatChineseOfficialDate(opts.date);
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 3400, after: 100, line: 520, lineRule: LineRuleType.AT_LEAST },
            children: [
              new TextRun({
                text: orgLabel,
                size: 36, // 18pt 黑体加粗
                bold: true,
                color: OFFICIAL_COLOR_BLACK,
                font: makeFont('黑体')
              })
            ]
          })
        );
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 60, after: 0, line: 520, lineRule: LineRuleType.AT_LEAST },
            children: [
              new TextRun({
                text: dateLabel,
                size: 36,
                bold: true,
                color: OFFICIAL_COLOR_BLACK,
                font: makeFont('黑体')
              })
            ]
          })
        );
        if (hasBodyBlocks) {
          children.push(new Paragraph({ children: [new PageBreak()] }));
        }
      } else {
        if (opts.docNumber) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.RIGHT,
              spacing: { before: 0, after: 600 },
              children: [
                new TextRun({ text: cleanText(opts.docNumber), size: 20, color: DOC_COLOR_MUTED, font: makeFont() })
              ]
            })
          );
        } else {
          children.push(new Paragraph({ spacing: { before: 1200, after: 400 }, children: [] }));
        }
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 400, after: 220 },
            border: {
              top: { style: BorderStyle.SINGLE, size: 18, color: DOC_COLOR_ACCENT },
              bottom: { style: BorderStyle.SINGLE, size: 6, color: DOC_COLOR_PRIMARY }
            },
            children: [
              new TextRun({
                text: title,
                size: 48,
                bold: true,
                color: DOC_COLOR_PRIMARY,
                font: makeFont()
              })
            ]
          })
        );
        if (opts.subtitle) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 160, after: 240 },
              children: [
                new TextRun({
                  text: cleanText(opts.subtitle),
                  size: 28,
                  color: DOC_COLOR_MUTED,
                  font: makeFont()
                })
              ]
            })
          );
        }
        children.push(new Paragraph({ spacing: { before: 2400, after: 200 }, children: [] }));
        if (opts.organization) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 80, after: 80 },
              children: [
                new TextRun({
                  text: cleanText(opts.organization),
                  size: 24,
                  bold: true,
                  color: DOC_COLOR_TEXT,
                  font: makeFont()
                })
              ]
            })
          );
        }
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 40, after: 120 },
            children: [
              new TextRun({
                text: cleanText(opts.date || new Date().toISOString().slice(0, 10)),
                size: 22,
                color: DOC_COLOR_MUTED,
                font: makeFont()
              })
            ]
          })
        );
        if (hasBodyBlocks) {
          children.push(new Paragraph({ children: [new PageBreak()] }));
        }
      }
    } else {
      // Clean inline document banner header
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 40, after: opts.subtitle ? 80 : 200 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: DOC_COLOR_PRIMARY } },
          children: [
            new TextRun({
              text: title,
              size: 36,
              bold: true,
              color: DOC_COLOR_PRIMARY,
              font: makeFont()
            })
          ]
        })
      );
      if (opts.subtitle || opts.organization || opts.date || opts.docNumber) {
        const metaParts = [opts.subtitle, opts.organization, opts.docNumber, opts.date]
          .map((s) => (s || '').trim())
          .filter(Boolean);
        if (metaParts.length > 0) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 60, after: 220 },
              children: [
                new TextRun({
                  text: metaParts.join('  ｜  '),
                  size: 19,
                  color: DOC_COLOR_MUTED,
                  font: makeFont()
                })
              ]
            })
          );
        }
      }
    }

    // Auto outline directory (TOC) with clickable bookmarks, dotted tab leaders & dynamic Word PAGEREF page numbers
    if (shouldEmitToc && outlineHeadings.length > 0) {
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 80, after: 220 },
          children: [
            new TextRun({
              text: '目  录',
              size: isOfficial ? 30 : 32,
              bold: !isOfficial,
              color: isOfficial ? OFFICIAL_COLOR_BLACK : DOC_COLOR_PRIMARY,
              font: makeFont(isOfficial ? '华文中宋' : DOC_FONT_EA)
            })
          ]
        })
      );
      for (const h of outlineHeadings.slice(0, 96)) {
        const prefix = isOfficial ? '' : h.level === 1 ? '▪ ' : h.level === 2 ? '· ' : '  ◦ ';
        const leftIndent = h.level === 1 ? 0 : h.level === 2 ? 320 : 620;
        const fSize = isOfficial ? (h.level === 1 ? 24 : 22) : h.level === 1 ? 21 : h.level === 2 ? 19 : 18;
        const textColor = isOfficial
          ? OFFICIAL_COLOR_BLACK
          : h.level === 1
            ? DOC_COLOR_PRIMARY
            : h.level === 2
              ? DOC_COLOR_TEXT
              : DOC_COLOR_MUTED;
        const tocFont = isOfficial ? '宋体' : DOC_FONT_EA;
        children.push(
          new Paragraph({
            spacing: { before: h.level === 1 ? 80 : 30, after: 36, line: 340 },
            indent: { left: leftIndent },
            tabStops: [
              {
                type: TabStopType.RIGHT,
                position: TabStopPosition.MAX,
                leader: LeaderType.DOT
              }
            ],
            children: [
              new InternalHyperlink({
                anchor: h.bookmarkId,
                children: [
                  new TextRun({
                    text: `${prefix}${h.text}`,
                    size: fSize,
                    bold: h.level === 1,
                    color: textColor,
                    font: makeFont(tocFont)
                  })
                ]
              }),
              new TextRun({ children: [new Tab()], size: fSize, color: textColor, font: makeFont(tocFont) }),
              new PageReference(h.bookmarkId)
            ]
          })
        );
      }
      if (hasBodyBlocks) {
        children.push(new Paragraph({ children: [new PageBreak()] }));
      }
    }
  }

  // Body blocks
  children.push(...bodyBlocks);

  const headerLabel = cleanText(opts.headerText || title);
  const footnotesMap: Record<number, { children: Paragraph[] }> = {};
  if (footnoteRegistry && footnoteRegistry.entries.length > 0) {
    const fnFont = isOfficial ? '宋体' : DOC_FONT_EA;
    const fnColor = isOfficial ? '333333' : DOC_COLOR_MUTED;
    for (const entry of footnoteRegistry.entries) {
      footnotesMap[entry.id] = {
        children: [
          new Paragraph({
            spacing: { before: 20, after: 40, line: 240 },
            children: [
              new TextRun({ text: ' ', size: 18, color: fnColor, font: makeFont(fnFont) }),
              ...parseInlineRuns(entry.text, { size: 18, color: fnColor, fontFamily: fnFont, showUrlInFootnote: true })
            ]
          })
        ]
      };
    }
  }
  const doc = new Document({
    creator: 'Telo',
    title,
    description: opts.subtitle || title,
    features: shouldEmitToc ? { updateFields: true } : undefined,
    footnotes: Object.keys(footnotesMap).length > 0 ? footnotesMap : undefined,
    styles: {
      paragraphStyles: [
        { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', run: { italics: false } },
        { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', run: { italics: false } },
        { id: 'Heading3', name: 'Heading 3', basedOn: 'Normal', next: 'Normal', run: { italics: false } },
        { id: 'Heading4', name: 'Heading 4', basedOn: 'Normal', next: 'Normal', run: { italics: false } },
        { id: 'Heading5', name: 'Heading 5', basedOn: 'Normal', next: 'Normal', run: { italics: false } },
        { id: 'Heading6', name: 'Heading 6', basedOn: 'Normal', next: 'Normal', run: { italics: false } }
      ]
    },
    sections: [
      {
        properties: {
          titlePage: !useTemplate && Boolean(opts.includeCover),
          page: {
            size: { width: 11906, height: 16838 },
            margin: isOfficial
              ? { top: 2041, right: 1531, bottom: 2041, left: 1531, header: 851, footer: 680 }
              : { top: 1440, right: 1440, bottom: 1440, left: 1440 }
          }
        },
        headers: useTemplate
          ? undefined
          : isOfficial
            ? {
                ...(opts.includeCover ? { first: new Header({ children: [new Paragraph({ children: [] })] }) } : {}),
                default: new Header({ children: [new Paragraph({ children: [] })] })
              }
            : {
                ...(opts.includeCover
                  ? { first: new Header({ children: [new Paragraph({ children: [] })] }) }
                  : {}),
                default: new Header({
                  children: [
                    new Paragraph({
                      alignment: AlignmentType.RIGHT,
                      border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: DOC_COLOR_BORDER } },
                      children: [
                        new TextRun({
                          text: headerLabel,
                          size: 17,
                          color: DOC_COLOR_MUTED,
                          font: makeFont()
                        })
                      ]
                    })
                  ]
                })
              },
        footers: useTemplate
          ? undefined
          : isOfficial
            ? {
                ...(opts.includeCover ? { first: new Footer({ children: [new Paragraph({ children: [] })] }) } : {}),
                default: new Footer({
                  children: [
                    new Paragraph({
                      alignment: AlignmentType.CENTER,
                      children: [
                        new TextRun({
                          children: [PageNumber.CURRENT],
                          size: 18,
                          color: OFFICIAL_COLOR_BLACK,
                          font: makeFont('宋体')
                        })
                      ]
                    })
                  ]
                })
              }
            : {
                ...(opts.includeCover
                  ? { first: new Footer({ children: [new Paragraph({ children: [] })] }) }
                  : {}),
                default: new Footer({
                  children: [
                    new Paragraph({
                      alignment: AlignmentType.CENTER,
                      children: [
                        new TextRun({ text: '第 ', size: 17, color: DOC_COLOR_MUTED, font: makeFont() }),
                        new TextRun({ children: [PageNumber.CURRENT], size: 17, color: DOC_COLOR_MUTED, font: makeFont() }),
                        new TextRun({ text: ' 页 / 共 ', size: 17, color: DOC_COLOR_MUTED, font: makeFont() }),
                        new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 17, color: DOC_COLOR_MUTED, font: makeFont() }),
                        new TextRun({ text: ' 页', size: 17, color: DOC_COLOR_MUTED, font: makeFont() })
                      ]
                    })
                  ]
                })
              },
        children: children.length > 0 ? children : [new Paragraph({ children: [new TextRun({ text: '' })] })]
      }
    ]
  });

  const generatedBuf = await Packer.toBuffer(doc);
  if (useTemplate && opts.templateBuffer) {
    return injectIntoDocxTemplate(opts.templateBuffer, generatedBuf, opts);
  }
  return generatedBuf;
}

export async function buildProDocxWithQa(
  opts: ProDocxOptions & { autoRepair?: boolean; enableVisualRender?: boolean; fileName?: string }
): Promise<{ buffer: Buffer; qaReport: import('./deliverable-visual-qa.js').DeliverableQaReport }> {
  const rawBuf = await buildProDocxBuffer(opts);
  const { inspectAndAutoRepairDeliverable } = await import('./deliverable-visual-qa.js');
  const checked = await inspectAndAutoRepairDeliverable(rawBuf, {
    format: 'docx',
    fileName: opts.fileName,
    autoRepair: opts.autoRepair !== false,
    enableVisualRender: opts.enableVisualRender ?? false
  });
  return { buffer: checked.buffer, qaReport: checked.report };
}

// ============================================================================
// Professional Excel (.xlsx) Builder via `exceljs`
// ============================================================================

function sanitizeSheetName(raw: string, used: Set<string>, index: number): string {
  const base =
    cleanText(raw || `Sheet${index + 1}`)
      .replace(/[\\/*?:[\]]/g, '_')
      .trim()
      .slice(0, 28) || `Sheet${index + 1}`;
  let name = base;
  let seq = 2;
  while (used.has(name.toLowerCase())) {
    name = `${base.slice(0, 25)}_${seq++}`;
  }
  used.add(name.toLowerCase());
  return name;
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (const ch of letters.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1; // 0-based
}

function evalSimpleNumericFormula(
  formulaBody: string,
  grid: Array<Array<number | null>>
): number | undefined {
  const f = formulaBody.trim();

  const readCell = (colStr: string, rowStr: string): number | null => {
    const ci = colLettersToIndex(colStr);
    const ri = Number(rowStr) - 2; // row 1 is headers; grid[0] is Excel row 2
    if (ri < 0 || ri >= grid.length || ci < 0) return null;
    const val = grid[ri]?.[ci];
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  };

  const readRange = (c1: string, r1: string, c2: string, r2: string): number[] => {
    const colStart = Math.min(colLettersToIndex(c1), colLettersToIndex(c2));
    const colEnd = Math.max(colLettersToIndex(c1), colLettersToIndex(c2));
    const rowStart = Math.min(Number(r1), Number(r2)) - 2;
    const rowEnd = Math.max(Number(r1), Number(r2)) - 2;
    const nums: number[] = [];
    for (let r = Math.max(0, rowStart); r <= Math.min(grid.length - 1, rowEnd); r++) {
      for (let c = Math.max(0, colStart); c <= colEnd; c++) {
        const v = grid[r]?.[c];
        if (typeof v === 'number' && Number.isFinite(v)) nums.push(v);
      }
    }
    return nums;
  };

  // ROUND(inner, digits)
  const roundMatch = /^ROUND\((.+),\s*(\d+)\)$/i.exec(f);
  if (roundMatch) {
    const inner = evalSimpleNumericFormula(roundMatch[1]!, grid);
    if (inner === undefined) return undefined;
    const d = Math.min(6, Number(roundMatch[2]));
    const p = 10 ** d;
    return Math.round(inner * p) / p;
  }

  // SUM / AVERAGE / COUNT / MIN / MAX on single range
  const aggMatch = /^(SUM|AVERAGE|COUNT|MIN|MAX)\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/i.exec(f);
  if (aggMatch) {
    const fn = aggMatch[1]!.toUpperCase();
    const nums = readRange(aggMatch[2]!, aggMatch[3]!, aggMatch[4]!, aggMatch[5]!);
    if (fn === 'COUNT') return nums.length;
    if (nums.length === 0) return 0;
    if (fn === 'SUM') return Math.round(nums.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
    if (fn === 'AVERAGE') return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 1e6) / 1e6;
    if (fn === 'MIN') return Math.min(...nums);
    if (fn === 'MAX') return Math.max(...nums);
  }

  // Simple cell arithmetic: A2+B2, C2/C10, C2/C10*100, etc. (only safe digits, ops, parens, cell refs)
  if (/^[A-Z0-9+\-*/().\s]+$/i.test(f) && /[A-Z]+\d+/i.test(f)) {
    let failed = false;
    const substituted = f.replace(/\b([A-Z]+)(\d+)\b/gi, (_m, c: string, r: string) => {
      const val = readCell(c, r);
      if (val === null) {
        failed = true;
        return '0';
      }
      return String(val);
    });
    if (!failed && /^[0-9+\-*/().\s]+$/.test(substituted)) {
      try {
        const res = Function(`"use strict"; return (${substituted});`)() as unknown;
        if (typeof res === 'number' && Number.isFinite(res)) {
          return Math.round(res * 1e6) / 1e6;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export async function buildProXlsxBuffer(opts: ProXlsxOptions): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Telo';
  workbook.created = new Date();
  workbook.modified = new Date();

  const rawSheets =
    Array.isArray(opts.sheets) && opts.sheets.length > 0
      ? opts.sheets
      : [{ name: opts.title || '统计汇总', headers: ['项目', '数值'], rows: [] }];

  const usedNames = new Set<string>();
  const thinBorder: Partial<ExcelJS.Border> = { style: 'thin', color: { argb: 'FFD4DCE8' } };
  const primaryBorder: Partial<ExcelJS.Border> = { style: 'medium', color: { argb: 'FF1B365D' } };

  for (let sIdx = 0; sIdx < rawSheets.length; sIdx++) {
    const sheetSpec = rawSheets[sIdx]!;
    const safeName = sanitizeSheetName(sheetSpec.name, usedNames, sIdx);
    const headers =
      Array.isArray(sheetSpec.headers) && sheetSpec.headers.length > 0
        ? sheetSpec.headers.map((h) => cleanText(String(h ?? '')))
        : ['项目', '数值'];
    const rows = Array.isArray(sheetSpec.rows) ? sheetSpec.rows : [];
    const colCount = Math.max(headers.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)));
    const paddedHeaders = Array.from({ length: colCount }, (_, i) => headers[i] || `列${i + 1}`);

    const ws = workbook.addWorksheet(safeName, {
      views: [{ state: 'frozen', ySplit: 1 }]
    });

    // Track numeric grid for safe formula pre-evaluation
    const numericGrid: Array<Array<number | null>> = [];
    const maxColWidths = paddedHeaders.map((h) => Math.max(10, Math.min(42, visualTextWidth(h) + 4)));

    // Header row
    const headerRow = ws.addRow(paddedHeaders);
    headerRow.height = 26;
    headerRow.eachCell((cell) => {
      cell.font = { name: DOC_FONT_EA, size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1B365D' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: primaryBorder, bottom: primaryBorder, left: thinBorder, right: thinBorder };
    });

    // Data rows
    for (let ri = 0; ri < rows.length; ri++) {
      const rawRow = Array.isArray(rows[ri]) ? rows[ri]! : [];
      const rowNums: Array<number | null> = Array.from({ length: colCount }, () => null);
      numericGrid.push(rowNums);

      const firstText = cleanText(String(rawRow[0] ?? '')).trim();
      const isTotalRow = /^(合计|总计|小计|汇总|总学时|总学分)/.test(firstText);

      const excelValues: Array<ExcelJS.CellValue> = [];
      const cellMeta: Array<{ isNum: boolean; isPct: boolean; tone: 'none' | 'danger' | 'warn' }> = [];

      for (let ci = 0; ci < colCount; ci++) {
        const rawVal = rawRow[ci];
        let isNum = false;
        let isPct = false;
        let tone: 'none' | 'danger' | 'warn' = 'none';

        if (rawVal === null || rawVal === undefined || rawVal === '') {
          excelValues.push('');
        } else if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
          excelValues.push(rawVal);
          rowNums[ci] = rawVal;
          isNum = true;
          maxColWidths[ci] = Math.max(maxColWidths[ci]!, Math.min(42, String(rawVal).length + 4));
        } else {
          const str = cleanText(String(rawVal)).trim();
          if (str.startsWith('=') && str.length > 1) {
            const formulaBody = str.slice(1).trim();
            const cached = evalSimpleNumericFormula(formulaBody, numericGrid);
            excelValues.push(cached !== undefined ? { formula: formulaBody, result: cached } : { formula: formulaBody });
            if (cached !== undefined) rowNums[ci] = cached;
            isNum = true;
            maxColWidths[ci] = Math.max(maxColWidths[ci]!, 13);
          } else if (/^[+-]?\d+(?:\.\d+)?%$/.test(str)) {
            const num = Number(str.slice(0, -1)) / 100;
            if (Number.isFinite(num)) {
              excelValues.push(num);
              rowNums[ci] = num;
              isNum = true;
              isPct = true;
            } else {
              excelValues.push(str);
            }
            maxColWidths[ci] = Math.max(maxColWidths[ci]!, 11);
          } else if (/^[+-]?\d+(?:\.\d+)?$/.test(str) && !(str.length > 1 && str.startsWith('0') && !str.startsWith('0.'))) {
            const num = Number(str);
            if (Number.isFinite(num) && Math.abs(num) < 1e15) {
              excelValues.push(num);
              rowNums[ci] = num;
              isNum = true;
            } else {
              excelValues.push(str);
            }
            maxColWidths[ci] = Math.max(maxColWidths[ci]!, Math.min(42, str.length + 4));
          } else {
            excelValues.push(str);
            if (/异常|超标|缺口|不通过|高风险|不足|冲突|超限|预警|废标/.test(str)) {
              tone = 'danger';
            } else if (/待确认|中风险|需核对|偏高|偏低|待补充/.test(str)) {
              tone = 'warn';
            }
            maxColWidths[ci] = Math.max(maxColWidths[ci]!, Math.min(44, visualTextWidth(str) + 4));
          }
        }
        cellMeta.push({ isNum, isPct, tone });
      }

      const rowObj = ws.addRow(excelValues);
      rowObj.height = 22;

      rowObj.eachCell({ includeEmpty: true }, (cell, colNum) => {
        const meta = cellMeta[colNum - 1] || { isNum: false, isPct: false, tone: 'none' };
        const bgArgb =
          meta.tone === 'danger'
            ? 'FFFDE8E8'
            : meta.tone === 'warn'
              ? 'FFFEF3C7'
              : isTotalRow
                ? 'FFF4EFE2'
                : ri % 2 === 1
                  ? 'FFF8FAFC'
                  : 'FFFFFFFF';
        const fgArgb =
          meta.tone === 'danger'
            ? 'FFB91C1C'
            : meta.tone === 'warn'
              ? 'FF92400E'
              : isTotalRow
                ? 'FF1B365D'
                : 'FF1F2328';

        cell.font = {
          name: DOC_FONT_EA,
          size: 10,
          bold: isTotalRow || meta.tone === 'danger',
          color: { argb: fgArgb }
        };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
        cell.alignment = {
          vertical: 'middle',
          horizontal: meta.isNum ? 'right' : 'left',
          wrapText: true
        };
        if (meta.isPct) {
          cell.numFmt = '0.0%';
        } else if (meta.isNum && typeof cell.value === 'number' && !Number.isInteger(cell.value)) {
          cell.numFmt = '#,##0.00';
        }
        cell.border = {
          top: isTotalRow ? primaryBorder : thinBorder,
          bottom: ri === rows.length - 1 ? primaryBorder : thinBorder,
          left: thinBorder,
          right: thinBorder
        };
      });
    }

    // Optional footnote below table
    if (sheetSpec.footnote && sheetSpec.footnote.trim()) {
      const noteRow = ws.addRow([cleanText(sheetSpec.footnote.trim())]);
      noteRow.height = 20;
      if (colCount > 1) {
        ws.mergeCells(noteRow.number, 1, noteRow.number, colCount);
      }
      const noteCell = noteRow.getCell(1);
      noteCell.font = { name: DOC_FONT_EA, size: 9, italic: true, color: { argb: 'FF5F6B7A' } };
      noteCell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    }

    // Apply CJK-aware column widths
    for (let ci = 0; ci < colCount; ci++) {
      ws.getColumn(ci + 1).width = Math.max(10, Math.min(44, maxColWidths[ci] || 14));
    }

    // Enable autoFilter on header row when data exists
    if (rows.length > 0 && colCount >= 1) {
      ws.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: 1, column: colCount }
      };
    }
  }

  const arrBuf = await workbook.xlsx.writeBuffer();
  return Buffer.isBuffer(arrBuf) ? arrBuf : Buffer.from(arrBuf);
}

// ============================================================================
// Lossless Office Local Patching (ExcelJS cell patch + DOCX XML section patch)
// ============================================================================

function formatExcelCellValue(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') {
    if ('formula' in val && val.formula) {
      const res = 'result' in val && val.result !== undefined ? String(val.result) : '';
      return res ? `${res} (=${val.formula})` : `=${val.formula}`;
    }
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((t) => t.text || '').join('');
    }
    if ('text' in val && typeof val.text === 'string') return val.text;
    if (val instanceof Date) return val.toISOString().slice(0, 10);
  }
  return String(val);
}

function parseColLettersToNumber(col: string): number {
  let num = 0;
  for (let i = 0; i < col.length; i++) {
    num = num * 26 + (col.charCodeAt(i) - 64);
  }
  return num;
}

function parseCellCoord(ref: string): { col: number; row: number } | null {
  const m = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,5})$/i.exec(ref.trim());
  if (!m) return null;
  return { col: parseColLettersToNumber(m[1]!.toUpperCase()), row: Number(m[2]) };
}

function getNumericCellValue(ws: ExcelJS.Worksheet, col: number, row: number): number | null {
  const raw = ws.getCell(row, col).value;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === 'object' && 'result' in raw) {
    const res = (raw as { result?: unknown }).result;
    if (typeof res === 'number' && Number.isFinite(res)) return res;
    if (typeof res === 'string' && /^-?\d+(?:\.\d+)?$/.test(res.trim())) return Number(res.trim());
  }
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function collectFormulaRangeValues(ws: ExcelJS.Worksheet, expr: string): number[] {
  const values: number[] = [];
  for (const part of expr.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token.includes(':')) {
      const [startRef, endRef] = token.split(':');
      const s = parseCellCoord(startRef || '');
      const e = parseCellCoord(endRef || '');
      if (!s || !e) continue;
      const rMin = Math.min(s.row, e.row);
      const rMax = Math.max(s.row, e.row);
      const cMin = Math.min(s.col, e.col);
      const cMax = Math.max(s.col, e.col);
      for (let r = rMin; r <= rMax; r++) {
        for (let c = cMin; c <= cMax; c++) {
          const n = getNumericCellValue(ws, c, r);
          if (n !== null) values.push(n);
        }
      }
    } else if (/^-?\d+(?:\.\d+)?$/.test(token)) {
      values.push(Number(token));
    } else {
      const coord = parseCellCoord(token);
      if (coord) {
        const n = getNumericCellValue(ws, coord.col, coord.row);
        if (n !== null) values.push(n);
      }
    }
  }
  return values;
}

function evaluateBasicWorksheetFormula(ws: ExcelJS.Worksheet, formulaRaw: string): number | null {
  const f = formulaRaw.replace(/^=/, '').trim();
  const fnMatch = /^(SUM|AVERAGE|AVG|COUNT|MIN|MAX)\(([^()]+)\)$/i.exec(f);
  if (fnMatch) {
    const fn = fnMatch[1]!.toUpperCase();
    const nums = collectFormulaRangeValues(ws, fnMatch[2]!);
    if (fn === 'COUNT') return nums.length;
    if (nums.length === 0) return 0;
    if (fn === 'SUM') return Number(nums.reduce((a, b) => a + b, 0).toFixed(6));
    if (fn === 'AVERAGE' || fn === 'AVG') return Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(6));
    if (fn === 'MIN') return Math.min(...nums);
    if (fn === 'MAX') return Math.max(...nums);
  }
  // Simple arithmetic expression with cell refs & numbers: e.g. B2+B3, (B2-C2)/B2
  if (/^[A-Z0-9$+\-*/().\s]+$/i.test(f) && !/[A-Z]{4,}/i.test(f)) {
    let ok = true;
    const replaced = f.replace(/\$?[A-Z]{1,3}\$?[1-9]\d{0,5}/gi, (tok) => {
      const coord = parseCellCoord(tok);
      if (!coord) {
        ok = false;
        return '0';
      }
      const n = getNumericCellValue(ws, coord.col, coord.row);
      return String(n ?? 0);
    });
    if (ok && /^[\d.+\-*/()\s]+$/.test(replaced)) {
      try {
        const val = Function(`"use strict"; return (${replaced});`)();
        if (typeof val === 'number' && Number.isFinite(val)) {
          return Number(val.toFixed(6));
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function recalculateWorksheetCachedFormulas(ws: ExcelJS.Worksheet): void {
  // Run 2 passes so dependent summary formulas (e.g. grand total summing subtotals) stay up to date
  for (let pass = 0; pass < 2; pass++) {
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        const val = cell.value;
        if (val && typeof val === 'object' && 'formula' in val && typeof val.formula === 'string') {
          const computed = evaluateBasicWorksheetFormula(ws, val.formula);
          if (computed !== null) {
            cell.value = { ...val, formula: val.formula, result: computed };
          }
        }
      });
    });
  }
}

export async function patchXlsxCellsBuffer(
  buffer: Buffer,
  edits: XlsxCellPatchItem[]
): Promise<{
  buffer: Buffer;
  applied: Array<{ sheet: string; cell: string; before: string; after: string }>;
}> {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error('请至少提供一条单元格修改项');
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  if (workbook.worksheets.length === 0) {
    throw new Error('该 Excel 文件不包含任何工作表');
  }

  const applied: Array<{ sheet: string; cell: string; before: string; after: string }> = [];
  const touchedSheets = new Set<ExcelJS.Worksheet>();
  for (const edit of edits) {
    const cellRef = String(edit.cell || '').trim().toUpperCase();
    if (!/^[A-Z]{1,3}[1-9]\d{0,5}$/.test(cellRef)) {
      throw new Error(`无效的单元格坐标：${edit.cell}（请使用如 B5、C12 的 A1 格式）`);
    }
    let ws: ExcelJS.Worksheet | undefined;
    if (typeof edit.sheet === 'number' && Number.isFinite(edit.sheet)) {
      ws = workbook.worksheets[Math.trunc(edit.sheet)];
    } else if (typeof edit.sheet === 'string' && edit.sheet.trim()) {
      const targetName = edit.sheet.trim();
      ws = workbook.getWorksheet(targetName);
      if (!ws && /^\d+$/.test(targetName)) {
        ws = workbook.worksheets[Number(targetName)];
      }
    } else {
      ws = workbook.worksheets[0];
    }
    if (!ws) {
      throw new Error(`未找到目标工作表：${String(edit.sheet ?? '(默认首表)')}`);
    }

    const cell = ws.getCell(cellRef);
    const before = formatExcelCellValue(cell.value);
    const rawVal = edit.value;
    if (rawVal === null || rawVal === undefined || rawVal === '') {
      cell.value = null;
    } else if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim();
      if (trimmed.startsWith('=') && trimmed.length > 1) {
        const computed = evaluateBasicWorksheetFormula(ws, trimmed.slice(1));
        cell.value = computed !== null ? { formula: trimmed.slice(1), result: computed } : { formula: trimmed.slice(1) };
      } else if (/^-?\d+(?:\.\d+)?$/.test(trimmed) && trimmed.length <= 15 && !/^0\d+/.test(trimmed)) {
        cell.value = Number(trimmed);
      } else {
        cell.value = rawVal;
      }
    } else if (typeof rawVal === 'number' || typeof rawVal === 'boolean') {
      cell.value = rawVal;
    } else {
      cell.value = String(rawVal);
    }

    touchedSheets.add(ws);
    applied.push({
      sheet: ws.name,
      cell: cellRef,
      before,
      after: formatExcelCellValue(cell.value)
    });
  }

  for (const ws of touchedSheets) {
    recalculateWorksheetCachedFormulas(ws);
  }

  const out = await workbook.xlsx.writeBuffer();
  return {
    buffer: Buffer.isBuffer(out) ? out : Buffer.from(out),
    applied
  };
}

function buildPatchedWordParagraphXml(templatePXml: string, nextText: string): string {
  const openTagMatch = /^<w:p(?:\s[^>]*)?>/.exec(templatePXml);
  const openTag = openTagMatch ? openTagMatch[0] : '<w:p>';
  const pPrMatch = /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/.exec(templatePXml);
  const pPr = pPrMatch ? pPrMatch[0] : '';
  const rPrMatch = /<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/.exec(templatePXml);
  const rPr = rPrMatch ? rPrMatch[0] : '';

  const lines = nextText.replace(/\r\n/g, '\n').split('\n');
  const runPieces = lines.map((line, idx) => {
    const escaped = escapeXmlText(line);
    const br = idx > 0 ? '<w:br/>' : '';
    return `${br}<w:t xml:space="preserve">${escaped}</w:t>`;
  });
  return `${openTag}${pPr}<w:r>${rPr}${runPieces.join('')}</w:r></w:p>`;
}

function extractPlainParagraphTextForPatch(pXml: string): string {
  const parts: string[] = [];
  for (const m of pXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
    if (m[1]) {
      parts.push(
        m[1]
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
      );
    }
  }
  return parts.join('').trim();
}

export interface PatchDocxSectionOptions {
  blockIndex?: number;
  targetHeading?: string;
  findText?: string;
  newText?: string;
  newParagraphs?: string[];
  mode?: 'replace' | 'append';
}

export function patchDocxSectionBuffer(
  buffer: Buffer,
  opts: PatchDocxSectionOptions
): { buffer: Buffer; matchedBlockIndex: number; summary: string } {
  const entries = readZipArchive(buffer);
  const docEntry = entries.get('word/document.xml');
  if (!docEntry) {
    throw new Error('无效的 .docx 文件：缺少 word/document.xml');
  }
  const fullXml = docEntry.toString('utf8');
  const bodyOpenMatch = /<w:body[^>]*>/.exec(fullXml);
  const bodyCloseIdx = fullXml.lastIndexOf('</w:body>');
  if (!bodyOpenMatch || bodyCloseIdx < 0) {
    throw new Error('无效的 .docx 文件：未找到文档正文区域');
  }

  const bodyStartOffset = bodyOpenMatch.index + bodyOpenMatch[0].length;
  const bodyXml = fullXml.slice(bodyStartOffset, bodyCloseIdx);
  const blocks = splitDocxBodyBlocksWithRanges(bodyXml);
  if (blocks.length === 0) {
    throw new Error('该 Word 文档正文为空，无法定位修改段落');
  }

  const normalizedParas =
    Array.isArray(opts.newParagraphs) && opts.newParagraphs.length > 0
      ? opts.newParagraphs.map((s) => String(s)).filter((s) => s.trim().length > 0)
      : typeof opts.newText === 'string' && opts.newText.trim().length > 0
        ? opts.newText
            .replace(/\r\n/g, '\n')
            .split(/\n{2,}/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

  if (normalizedParas.length === 0) {
    throw new Error('请提供要写入的新段落内容（newText 或 newParagraphs）');
  }

  const mode = opts.mode === 'append' ? 'append' : 'replace';
  let replaceStart = -1;
  let replaceEnd = -1;
  let replacementXml = '';
  let matchedIdx = -1;
  let summary = '';

  if (typeof opts.blockIndex === 'number' && Number.isFinite(opts.blockIndex)) {
    const idx = Math.trunc(opts.blockIndex);
    const blk = blocks[idx];
    if (!blk || blk.kind !== 'p') {
      throw new Error(`块序号 ${idx} 不可作为段落局部改写（不存在或为表格块）`);
    }
    matchedIdx = idx;
    if (mode === 'append') {
      replaceStart = blk.end;
      replaceEnd = blk.end;
      replacementXml = normalizedParas.map((p) => buildPatchedWordParagraphXml(blk.xml, p)).join('');
      summary = `已在第 ${idx + 1} 块后追加 ${normalizedParas.length} 段正文`;
    } else {
      replaceStart = blk.start;
      replaceEnd = blk.end;
      replacementXml = normalizedParas.map((p) => buildPatchedWordParagraphXml(blk.xml, p)).join('');
      summary = `已局部替换第 ${idx + 1} 块段落（保留原段落样式与其余章节）`;
    }
  } else if (typeof opts.findText === 'string' && opts.findText.trim()) {
    const needle = opts.findText.trim();
    const idx = blocks.findIndex(
      (b) => b.kind === 'p' && extractPlainParagraphTextForPatch(b.xml).includes(needle)
    );
    if (idx < 0) {
      throw new Error(`未在文档段落中找到目标文字：「${needle.slice(0, 40)}」`);
    }
    const blk = blocks[idx]!;
    matchedIdx = idx;
    if (mode === 'append') {
      replaceStart = blk.end;
      replaceEnd = blk.end;
      replacementXml = normalizedParas.map((p) => buildPatchedWordParagraphXml(blk.xml, p)).join('');
      summary = `已在匹配段落后追加 ${normalizedParas.length} 段内容`;
    } else {
      const origText = extractPlainParagraphTextForPatch(blk.xml);
      if (normalizedParas.length === 1 && origText.includes(needle)) {
        const patchedText = origText.replace(needle, normalizedParas[0]!);
        replaceStart = blk.start;
        replaceEnd = blk.end;
        replacementXml = buildPatchedWordParagraphXml(blk.xml, patchedText);
      } else {
        replaceStart = blk.start;
        replaceEnd = blk.end;
        replacementXml = normalizedParas.map((p) => buildPatchedWordParagraphXml(blk.xml, p)).join('');
      }
      summary = `已精准改写包含「${needle.slice(0, 24)}」的段落`;
    }
  } else if (typeof opts.targetHeading === 'string' && opts.targetHeading.trim()) {
    const headingNeedle = opts.targetHeading.trim();
    const isHeadingBlock = (b: { kind: 'p' | 'tbl'; xml: string }): boolean => {
      if (b.kind !== 'p') return false;
      return /<w:pStyle\b[^>]*w:val="[^"]*(?:Heading|标题|Title)/i.test(b.xml) || /<w:outlineLvl\b/.test(b.xml);
    };
    let hIdx = blocks.findIndex(
      (b) => b.kind === 'p' && isHeadingBlock(b) && extractPlainParagraphTextForPatch(b.xml).includes(headingNeedle)
    );
    if (hIdx < 0) {
      hIdx = blocks.findIndex(
        (b) => b.kind === 'p' && extractPlainParagraphTextForPatch(b.xml).includes(headingNeedle)
      );
    }
    if (hIdx < 0) {
      throw new Error(`未在文档中找到目标章节标题：「${headingNeedle.slice(0, 40)}」`);
    }
    matchedIdx = hIdx;
    let endBlockIdx = hIdx + 1;
    while (endBlockIdx < blocks.length && !isHeadingBlock(blocks[endBlockIdx]!)) {
      endBlockIdx += 1;
    }
    const sampleBodyP =
      blocks.slice(hIdx + 1, endBlockIdx).find((b) => b.kind === 'p')?.xml ||
      '<w:p><w:r><w:t></w:t></w:r></w:p>';

    if (mode === 'append' || endBlockIdx === hIdx + 1) {
      const anchorEnd = endBlockIdx > hIdx + 1 ? blocks[endBlockIdx - 1]!.end : blocks[hIdx]!.end;
      replaceStart = anchorEnd;
      replaceEnd = anchorEnd;
      replacementXml = normalizedParas.map((p) => buildPatchedWordParagraphXml(sampleBodyP, p)).join('');
      summary = `已在章节「${headingNeedle}」内追加 ${normalizedParas.length} 段正文`;
    } else {
      const sectionBlocks = blocks.slice(hIdx + 1, endBlockIdx);
      const firstTableOffset = sectionBlocks.findIndex((b) => b.kind === 'tbl');
      const replaceEndIdx = firstTableOffset >= 0 ? hIdx + 1 + firstTableOffset : endBlockIdx;
      if (replaceEndIdx === hIdx + 1) {
        replaceStart = blocks[hIdx]!.end;
        replaceEnd = blocks[hIdx]!.end;
      } else {
        replaceStart = blocks[hIdx + 1]!.start;
        replaceEnd = blocks[replaceEndIdx - 1]!.end;
      }
      replacementXml = normalizedParas.map((p) => buildPatchedWordParagraphXml(sampleBodyP, p)).join('');
      summary = `已局部更新章节「${headingNeedle}」的 ${normalizedParas.length} 段正文（其余章节与表格保持原样）`;
    }
  } else {
    throw new Error('请至少提供 blockIndex、targetHeading 或 findText 之一以定位修改位置');
  }

  const nextBodyXml = bodyXml.slice(0, replaceStart) + replacementXml + bodyXml.slice(replaceEnd);
  const nextFullXml = fullXml.slice(0, bodyStartOffset) + nextBodyXml + fullXml.slice(bodyCloseIdx);

  const zipOut: Array<{ name: string; content: Buffer }> = [];
  for (const [name, content] of entries.entries()) {
    zipOut.push({
      name,
      content: name === 'word/document.xml' ? Buffer.from(nextFullXml, 'utf8') : content
    });
  }
  return {
    buffer: buildZipArchive(zipOut),
    matchedBlockIndex: matchedIdx,
    summary
  };
}
