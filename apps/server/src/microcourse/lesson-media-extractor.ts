import fs from 'node:fs';
import path from 'node:path';
import { readZipArchive } from '../pptx-studio.js';
import type { ExtractedLessonAsset, LessonMediaExtractionResult } from './types.js';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

function decodeXmlEntities(raw: string): string {
  return String(raw || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTagTexts(xmlFragment: string, tagName: string): string {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'g');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xmlFragment)) !== null) {
    const t = decodeXmlEntities(m[1] || '');
    if (t) out.push(t);
  }
  return out.join('').trim();
}

function parseRelsMap(relsXml: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /<Relationship\b([^>]+?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(relsXml)) !== null) {
    const attrs = m[1] || '';
    const id = attrs.match(/\bId="([^"]+)"/)?.[1];
    const target = attrs.match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target) map.set(id, target);
  }
  return map;
}

function isHeadingCandidate(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 68) return false;
  return /^(?:项目[一二三四五六七八九十\d]+|任务[一二三四五六七八九十\d]+|模块[一二三四五六七八九十\d]+|第[一二三四五六七八九十\d]+[章节讲部分]|[一二三四五六七八九十]+、|\d+[.、]\s*\S)/.test(
    s
  );
}

function tokenizeQuery(query: string): string[] {
  return String(query || '')
    .trim()
    .split(/[\s,，、;；/|]+/)
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x.length >= 2);
}

interface RawMediaHit {
  zipPath: string;
  sectionTitle: string;
  contextSnippet: string;
}

function scanDocxSectionMedia(entries: Map<string, Buffer>): RawMediaHit[] {
  const docXml = entries.get('word/document.xml')?.toString('utf8') || '';
  const relsXml = entries.get('word/_rels/document.xml.rels')?.toString('utf8') || '';
  if (!docXml || !relsXml) return [];

  const rels = parseRelsMap(relsXml);
  const hits: RawMediaHit[] = [];
  const paraRe = /<w:p\b[\s\S]*?<\/w:p>/g;
  let m: RegExpExecArray | null;
  let currentProject = '';
  let currentSubSection = '';
  const recentTexts: string[] = [];

  while ((m = paraRe.exec(docXml)) !== null) {
    const pXml = m[0];
    const text = extractTagTexts(pXml, 'w:t');
    if (text) {
      if (/^(?:项目|模块|第[一二三四五六七八九十\d]+[章讲])[一二三四五六七八九十\d\s]/.test(text) && text.length <= 68) {
        currentProject = text;
        currentSubSection = '';
      } else if (isHeadingCandidate(text)) {
        currentSubSection = text;
      }
      recentTexts.push(text);
      if (recentTexts.length > 4) recentTexts.shift();
    }

    const blipRe = /r:embed="([^"]+)"/g;
    let bm: RegExpExecArray | null;
    while ((bm = blipRe.exec(pXml)) !== null) {
      const target = rels.get(bm[1]);
      if (!target || target.startsWith('http')) continue;
      const cleanRel = target.replace(/^\.\.\//, '').replace(/^\/+/, '');
      const zipPath = cleanRel.startsWith('word/') ? cleanRel : `word/${cleanRel}`;
      const ext = path.extname(zipPath).toLowerCase();
      if (!IMAGE_MIME_BY_EXT[ext]) continue;
      const sectionTitle = [currentProject, currentSubSection].filter(Boolean).join(' / ') || '正文未命名小节';
      hits.push({
        zipPath,
        sectionTitle,
        contextSnippet: recentTexts.slice(-3).join(' ｜ ').slice(0, 180)
      });
    }
  }
  return hits;
}

function scanPptxSlideMedia(entries: Map<string, Buffer>): RawMediaHit[] {
  const slidePaths = Array.from(entries.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
      return na - nb;
    });

  const hits: RawMediaHit[] = [];
  for (const slidePath of slidePaths) {
    const slideNum = slidePath.match(/slide(\d+)\.xml/i)?.[1] || '?';
    const slideXml = entries.get(slidePath)?.toString('utf8') || '';
    const relPath = `ppt/slides/_rels/slide${slideNum}.xml.rels`;
    const rels = parseRelsMap(entries.get(relPath)?.toString('utf8') || '');
    const allTexts = extractTagTexts(slideXml, 'a:t');
    const firstLine = allTexts.slice(0, 48) || `第 ${slideNum} 页`;

    const blipRe = /r:embed="([^"]+)"/g;
    let bm: RegExpExecArray | null;
    while ((bm = blipRe.exec(slideXml)) !== null) {
      const target = rels.get(bm[1]);
      if (!target || target.startsWith('http')) continue;
      const normalized = target.replace(/^\.\.\//, 'ppt/').replace(/^\/+/, '');
      const zipPath = normalized.startsWith('ppt/') ? normalized : `ppt/slides/${normalized}`;
      const ext = path.extname(zipPath).toLowerCase();
      if (!IMAGE_MIME_BY_EXT[ext]) continue;
      hits.push({
        zipPath,
        sectionTitle: `第 ${slideNum} 页 · ${firstLine}`,
        contextSnippet: allTexts.slice(0, 180)
      });
    }
  }
  return hits;
}

/**
 * 从教师上传的 .docx 教案或 .pptx 课件中按所属小节精准提取真实原图，
 * 严守「严禁跨小节挪图冒充」红线：若目标小节下无图则明确返回 missingNotice。
 */
export function extractSectionBoundLessonMedia(opts: {
  sourceFilePath: string;
  outputDir: string;
  sectionQuery?: string;
  maxImages?: number;
}): LessonMediaExtractionResult {
  const { sourceFilePath, outputDir, sectionQuery } = opts;
  const maxImages = Math.max(1, Math.min(40, opts.maxImages ?? 16));
  const baseName = path.basename(sourceFilePath);
  const ext = path.extname(sourceFilePath).toLowerCase();
  const warnings: string[] = [];

  if (!fs.existsSync(sourceFilePath)) {
    return {
      ok: false,
      sourceFile: baseName,
      sectionQuery,
      totalEmbeddedImages: 0,
      matchedCount: 0,
      extracted: [],
      missingNotice: `未找到源教案/课件文件「${baseName}」`,
      warnings
    };
  }
  if (ext !== '.docx' && ext !== '.pptx') {
    return {
      ok: false,
      sourceFile: baseName,
      sectionQuery,
      totalEmbeddedImages: 0,
      matchedCount: 0,
      extracted: [],
      missingNotice: `仅支持从 .docx 或 .pptx 自动按小节拆图，当前格式为 ${ext || '未知'}`,
      warnings
    };
  }

  const buf = fs.readFileSync(sourceFilePath);
  const entries = readZipArchive(buf);
  const allHits = ext === '.docx' ? scanDocxSectionMedia(entries) : scanPptxSlideMedia(entries);

  const tokens = tokenizeQuery(sectionQuery || '');
  const matched = tokens.length
    ? allHits.filter((h) => {
        const hay = `${h.sectionTitle} ${h.contextSnippet}`.toLowerCase();
        return tokens.some((tk) => hay.includes(tk));
      })
    : allHits;

  if (matched.length === 0) {
    return {
      ok: true,
      sourceFile: baseName,
      sectionQuery,
      totalEmbeddedImages: allHits.length,
      matchedCount: 0,
      extracted: [],
      missingNotice: sectionQuery
        ? `源文档「${baseName}」共含 ${allHits.length} 张内嵌图，但在「${sectionQuery}」对应小节下未检出匹配原图。按防张冠李戴铁律，禁止跨小节借图，请教师补传该知识点实拍图或开启 L2 写实生图增配。`
        : `源文档「${baseName}」未检出可提取的位图素材（.png/.jpg/.webp/.gif）。`,
      warnings
    };
  }

  const teacherAssetDir = path.join(outputDir, 'assets', 'teacher');
  fs.mkdirSync(teacherAssetDir, { recursive: true });

  const seenZipPaths = new Set<string>();
  const extracted: ExtractedLessonAsset[] = [];
  const safeStem = path
    .basename(baseName, ext)
    .replace(/[^\u4e00-\u9fffA-Za-z0-9_-]+/g, '_')
    .slice(0, 22);

  for (const hit of matched) {
    if (extracted.length >= maxImages) break;
    if (seenZipPaths.has(hit.zipPath)) continue;
    const imgBuf = entries.get(hit.zipPath);
    if (!imgBuf || imgBuf.length < 512) continue;
    seenZipPaths.add(hit.zipPath);

    const imgExt = path.extname(hit.zipPath).toLowerCase() || '.png';
    const seq = String(extracted.length + 1).padStart(2, '0');
    const outName = `${safeStem}_sec${seq}_${path.basename(hit.zipPath)}`;
    const outAbs = path.join(teacherAssetDir, outName);
    fs.writeFileSync(outAbs, imgBuf);

    extracted.push({
      index: extracted.length + 1,
      fileName: outName,
      relativePath: `assets/teacher/${outName}`,
      sourceDoc: baseName,
      sectionTitle: hit.sectionTitle,
      contextSnippet: hit.contextSnippet,
      mimeType: IMAGE_MIME_BY_EXT[imgExt] || 'image/png',
      sizeBytes: imgBuf.length
    });
  }

  const manifestFileName = 'lesson_media_manifest.json';
  fs.writeFileSync(
    path.join(outputDir, manifestFileName),
    JSON.stringify(
      {
        sourceFile: baseName,
        sectionQuery: sectionQuery || null,
        totalEmbeddedImages: allHits.length,
        extractedCount: extracted.length,
        strictSectionBindingRule: '仅允许将下方图片绑定到其所属 sectionTitle / contextSnippet 对应的分镜镜头，严禁跨小节冒充。',
        assets: extracted
      },
      null,
      2
    ),
    'utf8'
  );

  return {
    ok: true,
    sourceFile: baseName,
    sectionQuery,
    totalEmbeddedImages: allHits.length,
    matchedCount: extracted.length,
    extracted,
    manifestFileName,
    warnings
  };
}
