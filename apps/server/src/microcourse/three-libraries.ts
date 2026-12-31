import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  MicrocourseAestheticSampleDTO,
  MicrocourseReworkEntryDTO,
  MicrocourseStylePackDTO,
  MicrocourseThreeLibrarySummaryDTO,
  ProjectMediaMetaResponse,
  VideoReviewFeedbackRequest,
  VideoReviewFeedbackResponse,
  VideoShotSegmentDTO
} from '@teachcub/shared';
import type { AppDatabase } from '../db.js';
import { newId } from '../crypto.js';
import type { MicrocourseRenderReport, MicrocourseStoryboard } from './types.js';

const execFileAsync = promisify(execFile);

const CATEGORY_LABELS: Record<string, string> = {
  layout_overlap: '版面重叠/越界或元素遮挡',
  pacing_audio: '语速停顿、空白间隔或音画节奏不同步',
  visual_metaphor: '画面抽象、卡片感过重或示意对象不直观',
  formula_data: '公式曲线偏移、数值错误或单位不严谨',
  subtitle_copy: '字幕断句、术语笔误或文字过密',
  camera_motion: '镜头推拉横移、动态模糊或转场生硬',
  general: '综合画面与表达精修'
};

export function classifyReworkCategory(comment: string): string {
  const s = String(comment || '');
  if (/遮挡|重叠|压字|压线|越界|超出|贴边|挤|太小|看不清/.test(s)) return 'layout_overlap';
  if (/空白|静音|停顿|节奏|太快|太慢|音画|对不上|配音|音乐|声音|语速/.test(s)) return 'pacing_audio';
  if (/PPT|卡片|白框|假人|火柴|看不懂|太土|不真实|五边形|抽象|重做/.test(s)) return 'visual_metaphor';
  if (/曲线|脱轨|绿点|公式|数值|读数|前导零|单位|偏差|计算/.test(s)) return 'formula_data';
  if (/字幕|断词|错别字|字太多|文案|标题/.test(s)) return 'subtitle_copy';
  if (/推镜|横移|模糊|转场|切换|晃|卡顿|变形/.test(s)) return 'camera_motion';
  return 'general';
}

function loadProjectStoryboardAndReport(projectDir: string): {
  storyboard: MicrocourseStoryboard | null;
  report: MicrocourseRenderReport | null;
} {
  let report: MicrocourseRenderReport | null = null;
  const reportPath = path.join(projectDir, 'microcourse_render_report.json');
  if (fs.existsSync(reportPath)) {
    try {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as MicrocourseRenderReport;
    } catch {
      report = null;
    }
  }

  let storyboard: MicrocourseStoryboard | null = null;
  const candidates = ['storyboard.json', 'storyboard_cinema.json'];
  try {
    for (const f of fs.readdirSync(projectDir)) {
      if (/^storyboard.*\.json$/i.test(f) && !candidates.includes(f)) {
        candidates.push(f);
      }
    }
  } catch {
    // ignore
  }
  for (const name of candidates) {
    const p = path.join(projectDir, name);
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as MicrocourseStoryboard;
      if (parsed && Array.isArray(parsed.shots) && parsed.shots.length > 0) {
        storyboard = parsed;
        break;
      }
    } catch {
      // ignore invalid json
    }
  }
  return { storyboard, report };
}

function buildShotSegments(
  projectDir: string,
  fileName: string,
  totalDurationSec: number
): {
  shotSegments: VideoShotSegmentDTO[];
  courseName?: string;
  majorName?: string;
  topic?: string;
} {
  const { storyboard, report } = loadProjectStoryboardAndReport(projectDir);
  const courseName = storyboard?.courseMeta?.courseName || report?.courseName;
  const majorName = storyboard?.courseMeta?.majorName;
  const topic = storyboard?.courseMeta?.topic || report?.topic;

  const shotById = new Map(
    (storyboard?.shots || []).map((s) => [s.shotId, s])
  );

  // 优先使用与当前视频匹配的渲染报告真实有效时长
  const reportMatches =
    report &&
    Array.isArray(report.renderedShots) &&
    report.renderedShots.length > 0 &&
    (!report.outputs?.mp4FileName ||
      report.outputs.mp4FileName === fileName ||
      Math.abs((report.qa?.durationSec || 0) - totalDurationSec) < 1.5);

  if (reportMatches && report) {
    const segs: VideoShotSegmentDTO[] = [];
    let cursor = 0;
    for (const rs of report.renderedShots) {
      const dur = Math.max(0.5, Number(rs.durationSec) || 0);
      const sbShot = shotById.get(rs.shotId);
      const startSec = Number(cursor.toFixed(2));
      cursor += dur;
      segs.push({
        shotId: rs.shotId,
        startSec,
        endSec: Number(cursor.toFixed(2)),
        stage: sbShot?.stage,
        screenText: sbShot?.screenText,
        sceneFile: rs.sceneFile || sbShot?.sceneFile || `scenes/${rs.shotId}.js`
      });
    }
    return { shotSegments: segs, courseName, majorName, topic };
  }

  // 次优：若整个 storyboard 总时长与视频接近，则按 storyboard 映射
  if (storyboard && storyboard.shots.length > 0 && totalDurationSec > 0) {
    const plannedTotal = storyboard.shots.reduce((acc, s) => acc + Math.max(1, Number(s.durationSec) || 6), 0);
    if (plannedTotal > 0 && Math.abs(plannedTotal - totalDurationSec) / plannedTotal < 0.45) {
      const scale = totalDurationSec / plannedTotal;
      const segs: VideoShotSegmentDTO[] = [];
      let cursor = 0;
      for (const s of storyboard.shots) {
        const dur = Math.max(1, Number(s.durationSec) || 6) * scale;
        const startSec = Number(cursor.toFixed(2));
        cursor += dur;
        segs.push({
          shotId: s.shotId,
          startSec,
          endSec: Number(cursor.toFixed(2)),
          stage: s.stage,
          screenText: s.screenText,
          sceneFile: s.sceneFile || `scenes/${s.shotId}.js`
        });
      }
      return { shotSegments: segs, courseName, majorName, topic };
    }
  }

  return { shotSegments: [], courseName, majorName, topic };
}

/**
 * 快速提取音视频元数据（精确宽高比、时长）与 220 段归一化音频波形峰值（带磁盘缓存，~0.15s）。
 * 若服务器缺少 ffmpeg/ffprobe，平滑退回空 peaks 由前端兜底，绝不阻塞播放。
 */
export async function extractMediaMetaAndWaveform(opts: {
  absPath: string;
  projectDir: string;
  fileId: string;
  fileName: string;
  kind: 'video' | 'audio';
  barCount?: number;
}): Promise<ProjectMediaMetaResponse> {
  const { absPath, projectDir, fileId, fileName, kind } = opts;
  const barCount = Math.max(60, Math.min(320, opts.barCount || 220));
  const stat = fs.statSync(absPath);
  const cacheKey = crypto
    .createHash('sha1')
    .update(`${absPath}|${stat.size}|${stat.mtimeMs}|${barCount}`)
    .digest('hex')
    .slice(0, 16);

  const cacheDir = path.join(projectDir, '.microcourse-cache', 'waveforms');
  const cachePath = path.join(cacheDir, `${cacheKey}.json`);

  let durationSec = 0;
  let width = kind === 'video' ? 1920 : 0;
  let height = kind === 'video' ? 1080 : 0;
  let peaks: number[] = [];

  if (fs.existsSync(cachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
        durationSec: number;
        width: number;
        height: number;
        peaks: number[];
      };
      durationSec = cached.durationSec || 0;
      width = cached.width || width;
      height = cached.height || height;
      peaks = Array.isArray(cached.peaks) ? cached.peaks : [];
    } catch {
      // fall through and recompute
    }
  }

  if (durationSec <= 0 || peaks.length === 0) {
    // 1. ffprobe 获取精确时长与自然视频分辨率
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', absPath],
        { timeout: 12000, windowsHide: true }
      );
      const parsed = JSON.parse(String(stdout || '{}')) as {
        format?: { duration?: string };
        streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string }>;
      };
      const vStream = (parsed.streams || []).find((s) => s.codec_type === 'video');
      const aStream = (parsed.streams || []).find((s) => s.codec_type === 'audio');
      durationSec =
        Number(parsed.format?.duration || 0) ||
        Number(vStream?.duration || 0) ||
        Number(aStream?.duration || 0) ||
        0;
      if (vStream?.width && vStream?.height) {
        width = Number(vStream.width);
        height = Number(vStream.height);
      }
    } catch {
      // ffprobe unavailable; client <video> loadedmetadata still supplies exact dimensions & duration
    }

    // 2. ffmpeg 提取 4kHz 单声道 PCM 计算 220 根 RMS 波形峰值
    try {
      const { stdout } = await execFileAsync(
        'ffmpeg',
        ['-v', 'error', '-i', absPath, '-vn', '-ac', '1', '-ar', '4000', '-f', 's16le', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 20000, windowsHide: true }
      );
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
      const sampleCount = Math.floor(buf.length / 2);
      if (sampleCount > 0) {
        if (durationSec <= 0) {
          durationSec = Number((sampleCount / 4000).toFixed(2));
        }
        const rawPeaks: number[] = [];
        const stride = Math.max(1, Math.floor(sampleCount / barCount));
        let maxRms = 1e-6;
        for (let b = 0; b < barCount; b += 1) {
          const start = Math.floor((b * sampleCount) / barCount);
          const end = Math.min(sampleCount, start + stride);
          let sumSq = 0;
          let cnt = 0;
          for (let i = start; i < end; i += 1) {
            const v = buf.readInt16LE(i * 2) / 32768;
            sumSq += v * v;
            cnt += 1;
          }
          const rms = cnt > 0 ? Math.sqrt(sumSq / cnt) : 0;
          if (rms > maxRms) maxRms = rms;
          rawPeaks.push(rms);
        }
        peaks = rawPeaks.map((v) => {
          // 柔和压缩动态范围让语音起伏更清晰易读
          const norm = Math.pow(Math.min(1, v / maxRms), 0.72);
          return Number(Math.max(0.05, Math.min(1, norm)).toFixed(3));
        });
      }
    } catch {
      peaks = [];
    }

    if (durationSec > 0 || peaks.length > 0) {
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(cachePath, JSON.stringify({ durationSec, width, height, peaks }), 'utf8');
      } catch {
        // ignore cache write failure
      }
    }
  }

  const aspectRatio = width > 0 && height > 0 ? Number((width / height).toFixed(6)) : 16 / 9;
  const { shotSegments, courseName, majorName, topic } = buildShotSegments(projectDir, fileName, durationSec);

  return {
    fileId,
    fileName,
    kind,
    durationSec: Number(durationSec.toFixed(3)),
    width,
    height,
    aspectRatio,
    peaks,
    shotSegments,
    courseName,
    majorName,
    topic
  };
}

function saveFrameDataUrlToProject(
  projectDir: string,
  frameDataUrl: string | undefined,
  prefix: string
): string | undefined {
  const raw = String(frameDataUrl || '').trim();
  const m = raw.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i);
  if (!m) return undefined;
  const ext = m[1]!.toLowerCase() === 'png' ? 'png' : m[1]!.toLowerCase() === 'webp' ? 'webp' : 'jpg';
  const buf = Buffer.from(m[2]!, 'base64');
  if (buf.length === 0 || buf.length > 900 * 1024) return undefined;

  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 48) || 'frame';
  const relDir = path.posix.join('.microcourse-review', 'frames');
  const absDir = path.resolve(projectDir, '.microcourse-review', 'frames');
  const realRoot = path.resolve(projectDir);
  if (!absDir.startsWith(realRoot + path.sep)) return undefined;
  fs.mkdirSync(absDir, { recursive: true });

  const fileName = `${safePrefix}_${Date.now().toString(36)}.${ext}`;
  const absFile = path.resolve(absDir, fileName);
  if (!absFile.startsWith(absDir + path.sep)) return undefined;
  fs.writeFileSync(absFile, buf);
  return `${relDir}/${fileName}`;
}

export function getMicrocourseThreeLibrarySummary(
  appDb: AppDatabase,
  tenantId: string,
  majorName?: string
): MicrocourseThreeLibrarySummaryDTO {
  const cleanMajor = String(majorName || '').trim();

  // 1. 专业风格包（优先匹配本专业，回退最近已批准包）
  const packRow = (cleanMajor
    ? appDb.db
        .prepare(
          `SELECT * FROM microcourse_style_packs
           WHERE tenant_id = ? AND (major_name = ? OR course_name = ?)
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(tenantId, cleanMajor, cleanMajor)
    : appDb.db
        .prepare(
          `SELECT * FROM microcourse_style_packs
           WHERE tenant_id = ?
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(tenantId)) as Record<string, any> | undefined;

  let stylePack: MicrocourseStylePackDTO | null = null;
  if (packRow) {
    let semanticColors: Record<string, string> = {};
    try {
      semanticColors = JSON.parse(String(packRow.semantic_colors_json || '{}')) as Record<string, string>;
    } catch {
      semanticColors = {};
    }
    stylePack = {
      id: String(packRow.id),
      majorName: String(packRow.major_name || ''),
      courseName: String(packRow.course_name || ''),
      title: String(packRow.title || ''),
      visualTheme: String(packRow.visual_theme || 'cinema-fullbleed-dark'),
      semanticColors,
      voice: String(packRow.voice || 'zh-CN-YunxiNeural'),
      fps: Number(packRow.fps || 30),
      fullBleed: Number(packRow.full_bleed ?? 1) === 1,
      sampleFrameRelPath: packRow.sample_frame_rel_path || undefined,
      sourceProjectId: packRow.source_project_id || undefined,
      updatedAt: String(packRow.updated_at)
    };
  }

  // 2. 正反审美图库（近期最多 12 条）
  const sampleRows = (cleanMajor
    ? appDb.db
        .prepare(
          `SELECT * FROM microcourse_aesthetic_samples
           WHERE tenant_id = ? AND (major_name = ? OR major_name = '')
           ORDER BY created_at DESC LIMIT 12`
        )
        .all(tenantId, cleanMajor)
    : appDb.db
        .prepare(
          `SELECT * FROM microcourse_aesthetic_samples
           WHERE tenant_id = ?
           ORDER BY created_at DESC LIMIT 12`
        )
        .all(tenantId)) as Array<Record<string, any>>;

  const aestheticSamples: MicrocourseAestheticSampleDTO[] = sampleRows.map((r) => ({
    id: String(r.id),
    projectId: String(r.project_id),
    majorName: String(r.major_name || ''),
    courseName: String(r.course_name || ''),
    fileName: String(r.file_name),
    shotId: r.shot_id || undefined,
    startSec: typeof r.start_sec === 'number' ? r.start_sec : undefined,
    endSec: typeof r.end_sec === 'number' ? r.end_sec : undefined,
    polarity: r.polarity === 'positive' ? 'positive' : 'negative',
    comment: String(r.comment || ''),
    frameRelPath: r.frame_rel_path || undefined,
    createdAt: String(r.created_at)
  }));

  // 3. 返工流水账与防规则膨胀提纯（仅将跨项目 >=2 次或全租户 >=3 次反复踩坑的类别升格为 3 条以内提醒）
  const reworkRows = appDb.db
    .prepare(
      `SELECT * FROM microcourse_rework_ledger
       WHERE tenant_id = ?
       ORDER BY created_at DESC LIMIT 30`
    )
    .all(tenantId) as Array<Record<string, any>>;

  const recentReworks: MicrocourseReworkEntryDTO[] = reworkRows.map((r) => ({
    id: String(r.id),
    projectId: String(r.project_id),
    majorName: String(r.major_name || ''),
    courseName: String(r.course_name || ''),
    fileName: String(r.file_name),
    shotId: r.shot_id || undefined,
    startSec: typeof r.start_sec === 'number' ? r.start_sec : undefined,
    endSec: typeof r.end_sec === 'number' ? r.end_sec : undefined,
    category: String(r.category || 'general'),
    comment: String(r.comment || ''),
    resolved: Number(r.resolved || 0) === 1,
    createdAt: String(r.created_at)
  }));

  const aggRows = appDb.db
    .prepare(
      `SELECT category, COUNT(*) AS cnt, COUNT(DISTINCT project_id) AS proj_cnt
       FROM microcourse_rework_ledger
       WHERE tenant_id = ?
       GROUP BY category
       HAVING COUNT(DISTINCT project_id) >= 2 OR COUNT(*) >= 3
       ORDER BY proj_cnt DESC, cnt DESC
       LIMIT 3`
    )
    .all(tenantId) as Array<{ category: string; cnt: number; proj_cnt: number }>;

  const recurringWarnings = aggRows.map((a) => {
    const label = CATEGORY_LABELS[a.category] || a.category;
    return `高频返工提醒（${a.proj_cnt} 个项目累计 ${a.cnt} 次）：重点自检「${label}」`;
  });

  return {
    majorName: cleanMajor || undefined,
    stylePack,
    aestheticSamples,
    recentReworks,
    recurringWarnings
  };
}

/**
 * 隐形三库写入入口：
 * - kind='revision_comment'：教师在音轨选段提修改意见时自动写入「反面审美样本 + 返工流水账 + 暂停帧落盘」
 * - kind='approve_style'：教师点击「满意定稿」时自动写入「正面审美样本 + 专业风格包」
 */
export function recordMicrocourseVideoFeedback(opts: {
  appDb: AppDatabase;
  tenantId: string;
  userId: string;
  projectId: string;
  projectDir: string;
  fileName: string;
  body: VideoReviewFeedbackRequest;
}): VideoReviewFeedbackResponse {
  const { appDb, tenantId, userId, projectId, projectDir, fileName, body } = opts;
  const now = new Date().toISOString();
  const { storyboard, report } = loadProjectStoryboardAndReport(projectDir);
  const majorName = String(storyboard?.courseMeta?.majorName || '').trim();
  const courseName = String(storyboard?.courseMeta?.courseName || report?.courseName || '').trim();
  const shotId = String(body.shotId || '').trim();
  const startSec = typeof body.startSec === 'number' && Number.isFinite(body.startSec) ? Number(body.startSec.toFixed(2)) : null;
  const endSec = typeof body.endSec === 'number' && Number.isFinite(body.endSec) ? Number(body.endSec.toFixed(2)) : null;
  const comment = String(body.comment || '').trim();

  const framePrefix = `${body.kind === 'approve_style' ? 'pos' : 'neg'}_${shotId || 'clip'}_${startSec ?? 0}`;
  const frameRelPath = saveFrameDataUrlToProject(projectDir, body.frameDataUrl, framePrefix);

  if (body.kind === 'approve_style') {
    const aestheticSampleId = newId('maes');
    appDb.db
      .prepare(
        `INSERT INTO microcourse_aesthetic_samples
         (id, tenant_id, user_id, project_id, major_name, course_name, file_name, shot_id, start_sec, end_sec, polarity, comment, frame_rel_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'positive', ?, ?, ?)`
      )
      .run(
        aestheticSampleId,
        tenantId,
        userId,
        projectId,
        majorName,
        courseName,
        fileName,
        shotId,
        startSec,
        endSec,
        comment || '教师满意定稿（设为本专业视觉标杆）',
        frameRelPath || '',
        now
      );

    const keyMajor = majorName || courseName || '通用专业';
    const existingPack = appDb.db
      .prepare(
        `SELECT id FROM microcourse_style_packs WHERE tenant_id = ? AND major_name = ? LIMIT 1`
      )
      .get(tenantId, keyMajor) as { id: string } | undefined;

    const visualTheme = storyboard?.courseMeta?.visualTheme || 'cinema-fullbleed-dark';
    const semanticColorsJson = JSON.stringify(
      storyboard?.courseMeta?.semanticColors || {
        primary: '#FF926C',
        alert: '#FF5252',
        safe: '#34D399',
        amber: '#F59E0B',
        surface: '#0B0E13'
      }
    );
    const title = `${keyMajor} · 已核准微课风格包`;
    let stylePackId: string;
    if (existingPack) {
      stylePackId = existingPack.id;
      appDb.db
        .prepare(
          `UPDATE microcourse_style_packs
           SET course_name = ?, title = ?, visual_theme = ?, semantic_colors_json = ?, full_bleed = 1,
               sample_frame_rel_path = COALESCE(NULLIF(?, ''), sample_frame_rel_path),
               source_project_id = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(courseName, title, visualTheme, semanticColorsJson, frameRelPath || '', projectId, now, stylePackId);
    } else {
      stylePackId = newId('mspk');
      appDb.db
        .prepare(
          `INSERT INTO microcourse_style_packs
           (id, tenant_id, user_id, major_name, course_name, title, visual_theme, semantic_colors_json, voice, fps, full_bleed, sample_frame_rel_path, source_project_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'zh-CN-YunxiNeural', 30, 1, ?, ?, ?)`
        )
        .run(stylePackId, tenantId, userId, keyMajor, courseName, title, visualTheme, semanticColorsJson, frameRelPath || '', projectId, now);
    }

    return { ok: true, frameRelPath, aestheticSampleId, stylePackId };
  }

  // revision_comment -> 反面审美样本 + 返工流水账
  const category = classifyReworkCategory(comment);
  const aestheticSampleId = newId('maes');
  const reworkId = newId('mrwk');

  appDb.db
    .prepare(
      `INSERT INTO microcourse_aesthetic_samples
       (id, tenant_id, user_id, project_id, major_name, course_name, file_name, shot_id, start_sec, end_sec, polarity, comment, frame_rel_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'negative', ?, ?, ?)`
    )
    .run(
      aestheticSampleId,
      tenantId,
      userId,
      projectId,
      majorName,
      courseName,
      fileName,
      shotId,
      startSec,
      endSec,
      comment || '需要调整此段画面或节奏',
      frameRelPath || '',
      now
    );

  appDb.db
    .prepare(
      `INSERT INTO microcourse_rework_ledger
       (id, tenant_id, user_id, project_id, major_name, course_name, file_name, shot_id, start_sec, end_sec, category, comment, resolved, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    )
    .run(
      reworkId,
      tenantId,
      userId,
      projectId,
      majorName,
      courseName,
      fileName,
      shotId,
      startSec,
      endSec,
      category,
      comment || '需要调整此段画面或节奏',
      now
    );

  const summary = getMicrocourseThreeLibrarySummary(appDb, tenantId, majorName || undefined);
  return {
    ok: true,
    frameRelPath,
    reworkId,
    aestheticSampleId,
    category,
    recurringWarnings: summary.recurringWarnings
  };
}

export function resolveReworkEntriesAfterRender(
  appDb: AppDatabase,
  tenantId: string,
  projectId: string,
  renderedShotIds: string[]
): number {
  if (!renderedShotIds.length) return 0;
  const placeholders = renderedShotIds.map(() => '?').join(', ');
  const info = appDb.db
    .prepare(
      `UPDATE microcourse_rework_ledger
       SET resolved = 1
       WHERE tenant_id = ? AND project_id = ? AND resolved = 0 AND (shot_id = '' OR shot_id IN (${placeholders}))`
    )
    .run(tenantId, projectId, ...renderedShotIds);
  return Number(info.changes || 0);
}
