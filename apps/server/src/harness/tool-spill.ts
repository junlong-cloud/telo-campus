import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ============================================================================
// v0.20.1: Oversized Tool Output Instant Spill-to-Disk & On-Demand Lookup Store
// Keeps multi-step message history strictly append-only (preserving KV prefix
// cache) while ensuring zero data loss for large KB, web, table, or sub-bot results.
// ============================================================================

export const DEFAULT_TOOL_SPILL_THRESHOLD_CHARS = 6_000;
export const SKILL_REFERENCE_SPILL_THRESHOLD_CHARS = 32_000;
export const PROJECT_READ_SPILL_THRESHOLD_CHARS = 18_000;
export const DEFAULT_TOOL_SPILL_PREVIEW_CHARS = 520;
export const DEFAULT_TOOL_SPILL_READ_MAX_CHARS = 4_500;
const SPILL_ID_RE = /^spill_\d{2,4}$/;
const SPILL_STUB_PREFIX = '[Harness 大结果已落盘';
const SKILL_DOC_TOOLS = new Set(['load_skill_guide', 'read_skill_reference']);
const LOCAL_DOC_READ_TOOLS = new Set([
  'read_project_file',
  'read_knowledge_base_file',
  'parse_official_college_data'
]);

export interface ToolSpillMeta {
  spillId: string;
  toolName: string;
  totalChars: number;
  totalLines: number;
  filePath: string;
  createdAt: string;
}

export interface ToolSpillResult {
  spillId: string;
  filePath: string;
  totalChars: number;
  totalLines: number;
  stubText: string;
}

export interface ReadToolSpillResult {
  ok: boolean;
  text: string;
  matchedLines?: number;
  totalLines?: number;
}

function sanitizeSessionKey(sessionId: string): string {
  const clean = String(sessionId || 'default')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 64);
  return clean || 'default';
}

export function shouldSpillToolOutput(
  toolName: string,
  text: string,
  thresholdChars?: number
): boolean {
  const effectiveThreshold =
    typeof thresholdChars === 'number'
      ? thresholdChars
      : SKILL_DOC_TOOLS.has(toolName)
        ? SKILL_REFERENCE_SPILL_THRESHOLD_CHARS
        : LOCAL_DOC_READ_TOOLS.has(toolName)
          ? PROJECT_READ_SPILL_THRESHOLD_CHARS
          : DEFAULT_TOOL_SPILL_THRESHOLD_CHARS;
  if (!text || text.length <= Math.max(1_200, effectiveThreshold)) return false;
  if (toolName === 'read_tool_spill') return false;
  if (text.startsWith(SPILL_STUB_PREFIX)) return false;
  return true;
}

/**
 * Per-session spill store persisting oversized tool outputs to `<dataDir>/tool-spills/<sessionKey>/`.
 * Deterministic sequential IDs (`spill_01`, `spill_02`, ...) keep stub text concise and cache-friendly.
 */
export class SessionToolSpillStore {
  private readonly dir: string;
  private readonly items = new Map<string, ToolSpillMeta>();
  private readonly dedupResults = new Map<string, ToolSpillResult>();
  private seq = 0;

  constructor(dataDir: string, sessionId: string) {
    const rootDir = path.join(dataDir, 'tool-spills');
    this.dir = path.join(rootDir, sanitizeSessionKey(sessionId));
    // Rehydrate existing spill files if the same session resumes across turns
    if (fs.existsSync(this.dir)) {
      try {
        const files = fs.readdirSync(this.dir).filter((f) => /^spill_\d{2,4}\.txt$/.test(f));
        for (const file of files) {
          const id = file.replace(/\.txt$/, '');
          const num = Number(id.replace('spill_', '')) || 0;
          if (num > this.seq) this.seq = num;
          const abs = path.join(this.dir, file);
          const stat = fs.statSync(abs);
          const content = fs.readFileSync(abs, 'utf8');
          const lineCount = content.split(/\r?\n/).length;
          this.items.set(id, {
            spillId: id,
            toolName: 'restored',
            totalChars: content.length,
            totalLines: lineCount,
            filePath: abs,
            createdAt: stat.mtime.toISOString()
          });
        }
      } catch {
        // Best-effort rehydrate
      }
    }
  }

  public spill(
    toolName: string,
    rawText: string,
    previewMaxChars = DEFAULT_TOOL_SPILL_PREVIEW_CHARS,
    dedupKey?: string
  ): ToolSpillResult {
    const cleanDedupKey = dedupKey ? String(dedupKey).trim() : '';
    const contentHash = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 16);
    const cacheKey = cleanDedupKey ? `${toolName}:id:${cleanDedupKey}` : `${toolName}:sha:${contentHash}`;
    const existing = this.dedupResults.get(cacheKey);
    if (existing && fs.existsSync(existing.filePath)) {
      return existing;
    }

    fs.mkdirSync(this.dir, { recursive: true });
    this.seq += 1;
    const spillId = `spill_${String(this.seq).padStart(2, '0')}`;
    const filePath = path.join(this.dir, `${spillId}.txt`);
    fs.writeFileSync(filePath, rawText, 'utf8');

    const lines = rawText.split(/\r?\n/);
    const totalLines = lines.length;
    const totalChars = rawText.length;

    const meta: ToolSpillMeta = {
      spillId,
      toolName,
      totalChars,
      totalLines,
      filePath,
      createdAt: new Date().toISOString()
    };
    this.items.set(spillId, meta);

    const headLines = lines
      .map((l, idx) => ({ idx: idx + 1, text: l.trim() }))
      .filter((x) => x.text.length > 0)
      .slice(0, 5)
      .map((x) => `L${x.idx}: ${x.text.slice(0, 110)}`)
      .join('\n');
    const preview = headLines.slice(0, Math.max(200, previewMaxChars));

    const stubText = [
      `${SPILL_STUB_PREFIX} · 编号 ${spillId} · 工具 ${toolName} · 共 ${totalChars.toLocaleString()} 字 / ${totalLines} 行]`,
      `开头预览：\n${preview}${headLines.length > preview.length ? '…' : ''}`,
      `按需回查方式：调用 read_tool_spill({ spillId: "${spillId}", keyword: "关键词" }) 按词检索，或传 startLine/endLine 分段精读，无需重新调用原外部接口。`
    ].join('\n');

    const outcome: ToolSpillResult = { spillId, filePath, totalChars, totalLines, stubText };
    this.dedupResults.set(cacheKey, outcome);
    if (cleanDedupKey) {
      this.dedupResults.set(`${toolName}:sha:${contentHash}`, outcome);
    }
    return outcome;
  }

  public list(): ToolSpillMeta[] {
    return Array.from(this.items.values());
  }

  public read(
    spillId: string,
    opts?: { keyword?: string; startLine?: number; endLine?: number; maxChars?: number }
  ): ReadToolSpillResult {
    const cleanId = String(spillId || '').trim();
    if (!SPILL_ID_RE.test(cleanId)) {
      return { ok: false, text: `无效的大结果编号「${cleanId}」（示例：spill_01）。` };
    }
    const filePath = path.join(this.dir, `${cleanId}.txt`);
    if (!fs.existsSync(filePath)) {
      const avail = this.list().map((m) => m.spillId);
      return {
        ok: false,
        text: `未找到编号为「${cleanId}」的落盘结果。${avail.length > 0 ? `当前会话可查编号：${avail.join(', ')}` : '当前会话暂无大结果落盘记录。'}`
      };
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const maxChars = Math.max(800, Math.min(12_000, Math.floor(opts?.maxChars ?? DEFAULT_TOOL_SPILL_READ_MAX_CHARS)));
    const keyword = String(opts?.keyword || '').trim();

    if (keyword) {
      let matcher: (line: string) => boolean;
      try {
        const re = new RegExp(keyword, 'i');
        matcher = (l) => re.test(l);
      } catch {
        const low = keyword.toLowerCase();
        matcher = (l) => l.toLowerCase().includes(low);
      }

      const hitLineIndices = new Set<number>();
      let directHits = 0;
      for (let i = 0; i < lines.length; i += 1) {
        if (matcher(lines[i]!)) {
          directHits += 1;
          if (i > 0) hitLineIndices.add(i - 1);
          hitLineIndices.add(i);
          if (i + 1 < lines.length) hitLineIndices.add(i + 1);
        }
      }
      if (directHits === 0) {
        return {
          ok: true,
          matchedLines: 0,
          totalLines: lines.length,
          text: `在 ${cleanId}（共 ${lines.length} 行）中未检索到「${keyword}」。可换更短关键词，或直接用 startLine/endLine 分段阅读。`
        };
      }

      const sorted = Array.from(hitLineIndices).sort((a, b) => a - b);
      const outLines: string[] = [];
      let usedChars = 0;
      let prev = -2;
      let truncated = false;
      for (const idx of sorted) {
        if (prev >= 0 && idx > prev + 1) {
          outLines.push('---');
        }
        const row = `${idx + 1}: ${lines[idx]}`;
        if (usedChars + row.length + 1 > maxChars) {
          truncated = true;
          break;
        }
        outLines.push(row);
        usedChars += row.length + 1;
        prev = idx;
      }

      const header = `【${cleanId} 关键词「${keyword}」命中 ${directHits} 行（共 ${lines.length} 行）】`;
      const footer = truncated ? `\n…（已按 ${maxChars} 字截断，可细化关键词或传 startLine/endLine 查看后续段落）` : '';
      return {
        ok: true,
        matchedLines: directHits,
        totalLines: lines.length,
        text: `${header}\n${outLines.join('\n')}${footer}`
      };
    }

    const startLine = Math.max(1, Math.floor(opts?.startLine || 1));
    const requestedEnd = opts?.endLine ? Math.floor(opts.endLine) : startLine + 119;
    const endLine = Math.min(lines.length, Math.max(startLine, requestedEnd));
    const sliceLines: string[] = [];
    let usedChars = 0;
    let actualEnd = startLine - 1;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      const row = `${ln}: ${lines[ln - 1]}`;
      if (usedChars + row.length + 1 > maxChars && sliceLines.length > 0) break;
      sliceLines.push(row);
      usedChars += row.length + 1;
      actualEnd = ln;
    }

    const header = `【${cleanId} 第 ${startLine}-${actualEnd} 行（共 ${lines.length} 行 / ${raw.length.toLocaleString()} 字）】`;
    const footer =
      actualEnd < lines.length
        ? `\n（后续还有 ${lines.length - actualEnd} 行，可传 startLine: ${actualEnd + 1} 继续分段阅读）`
        : '';
    return {
      ok: true,
      totalLines: lines.length,
      text: `${header}\n${sliceLines.join('\n')}${footer}`
    };
  }
}

/**
 * Best-effort cleanup of spill folders older than `maxAgeMs` (default 24h).
 */
export function cleanupOldToolSpills(dataDir: string, maxAgeMs = 24 * 60 * 60 * 1000): number {
  const rootDir = path.join(dataDir, 'tool-spills');
  if (!fs.existsSync(rootDir)) return 0;
  let removed = 0;
  const cutoff = Date.now() - maxAgeMs;
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const abs = path.join(rootDir, entry.name);
      try {
        const stat = fs.statSync(abs);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(abs, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // Ignore single folder errors
      }
    }
  } catch {
    // Ignore root scan errors
  }
  return removed;
}
