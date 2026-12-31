import type { ShotEffectiveDuration, SubtitleCue } from './audio-and-qa.js';
import {
  BASE_MOTION_BLOCKS,
  resolveShotBlockId,
  type BaseBlockId,
  type BoardStyle,
  type MicrocourseShot,
  type MicrocourseStoryboard,
  type ResolvedShotMedia
} from './types.js';

export const STAGE_RENDER_VERSION = 'v4.0.1';

function escHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface StageShotPayload {
  shotId: string;
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  plannedDurationSec: number;
  voiceDurationSec: number;
  stage: string;
  visualParadigm: string;
  boardStyle: BoardStyle;
  blockId: BaseBlockId;
  blockComponent: string;
  recipeId: string;
  screenText: string;
  narration: string;
  visualTransformation: string;
  focusRegion: string;
  mediaLayer: ResolvedShotMedia['layer'];
  mediaUrl: string;
  mediaFallbackReason: string;
  visualBeats: Array<{ atSec: number; triggerWord: string; action: string; detail: string }>;
  subtitles: SubtitleCue[];
  avatarMode: string;
  extractedNumbers: Array<{ value: number; unit: string; label: string; raw: string }>;
}

function extractMetricsFromShot(shot: MicrocourseShot): Array<{ value: number; unit: string; label: string; raw: string }> {
  const src = `${shot.screenText} ${shot.visualBeats.map((b) => b.detail).join(' ')} ${shot.narration}`;
  const out: Array<{ value: number; unit: string; label: string; raw: string }> = [];
  const seen = new Set<string>();
  const re = /([0-9]+(?:\.[0-9]+)?)\s*(%|kPa|MPa|mm|cm|m|V|A|kW|kWh|℃|°|Ω|Hz|s|秒|分钟|次|倍|级|组|项|条)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null && out.length < 4) {
    const raw = `${m[1]}${m[2]}`;
    if (seen.has(raw)) continue;
    seen.add(raw);
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    const prefix = src.slice(Math.max(0, m.index - 12), m.index).replace(/^.*[，。；：、\s]/, '').trim();
    out.push({
      value: val,
      unit: m[2],
      label: prefix.length >= 2 && prefix.length <= 10 ? prefix : `核心参数 ${out.length + 1}`,
      raw
    });
  }
  return out;
}

function inferBoardStyle(shot: MicrocourseShot): BoardStyle {
  if (shot.boardStyle && ['chalkboard', 'whiteboard', 'sketchnote', 'blueprint'].includes(shot.boardStyle)) {
    return shot.boardStyle;
  }
  if (shot.visualParadigm === 'V4') return 'blueprint';
  if (shot.visualParadigm === 'V2') return 'blueprint';
  return 'whiteboard';
}

export interface CustomSceneScriptEntry {
  file: string;
  code: string;
}

export function buildMicrocourseStageHtml(opts: {
  storyboard: MicrocourseStoryboard;
  shots: MicrocourseShot[];
  mediaMap: Record<string, ResolvedShotMedia>;
  subtitlesByShot: Record<string, SubtitleCue[]>;
  effectiveDurations?: Record<string, ShotEffectiveDuration>;
  customSceneScripts?: Record<string, CustomSceneScriptEntry>;
  width?: number;
  height?: number;
}): string {
  const { storyboard, shots, mediaMap, subtitlesByShot } = opts;
  const effectiveDurations = opts.effectiveDurations || {};
  const customSceneScripts = opts.customSceneScripts || {};
  const width = opts.width || 1920;
  const height = opts.height || 1080;

  let cursor = 0;
  const shotPayloads: StageShotPayload[] = shots.map((shot, idx) => {
    const plannedDur = Math.max(1, Number(shot.durationSec) || 6);
    const eff = effectiveDurations[shot.shotId];
    const dur = eff ? eff.effectiveSec : plannedDur;
    const voiceDur = eff ? eff.voiceSec : 0;
    const blockId = resolveShotBlockId(shot);
    const media = mediaMap[shot.shotId];
    const startSec = Number(cursor.toFixed(3));
    cursor += dur;
    const endSec = Number(cursor.toFixed(3));
    return {
      shotId: shot.shotId,
      index: idx,
      startSec,
      endSec,
      durationSec: dur,
      plannedDurationSec: plannedDur,
      voiceDurationSec: voiceDur,
      stage: shot.stage || '知识讲解',
      visualParadigm: shot.visualParadigm || 'V1',
      boardStyle: inferBoardStyle(shot),
      blockId,
      blockComponent: BASE_MOTION_BLOCKS[blockId].component,
      recipeId: shot.motionRecipe?.recipeId || '',
      screenText: shot.screenText || shot.stage,
      narration: shot.narration || '',
      visualTransformation: shot.visualTransformation || '',
      focusRegion: shot.teacherAsset?.focusRegion || '',
      mediaLayer: media?.layer || 'pure_code_schematic',
      mediaUrl: media?.webPath || '',
      mediaFallbackReason: media?.fallbackReason || '',
      visualBeats: (shot.visualBeats || []).map((b) => ({
        atSec: Math.max(0, Number(b.atSec) || 0),
        triggerWord: String(b.triggerWord || '').trim(),
        action: String(b.action || '').trim(),
        detail: String(b.detail || '').trim()
      })),
      subtitles: subtitlesByShot[shot.shotId] || [],
      avatarMode: shot.avatarMode || 'hidden',
      extractedNumbers: extractMetricsFromShot(shot)
    };
  });

  const stageNames = Array.from(new Set(shotPayloads.map((s) => s.stage))).slice(0, 4);
  const colors = {
    primary: storyboard.courseMeta.semanticColors?.primary || '#2553E8',
    alert: storyboard.courseMeta.semanticColors?.alert || '#DC2626',
    safe: storyboard.courseMeta.semanticColors?.safe || '#16A34A',
    amber: storyboard.courseMeta.semanticColors?.amber || '#D97706'
  };

  const payloadJson = JSON.stringify({
    width,
    height,
    totalDurationSec: Number(cursor.toFixed(3)),
    courseName: storyboard.courseMeta.courseName,
    unitName: storyboard.courseMeta.unitName || '',
    topic: storyboard.courseMeta.topic,
    mode: storyboard.courseMeta.mode,
    stageNames,
    colors,
    shots: shotPayloads
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<link rel="icon" href="data:," />
<title>${escHtml(storyboard.courseMeta.courseName)} · ${escHtml(storyboard.courseMeta.topic)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    font-family: "Noto Sans SC", "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  #root {
    position: relative;
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background: #F6F5F0;
    color: #141923;
  }
  /* 主题外观：V1/V3 暖纸棚拍风、V2 精密深灰工业风、V4 四套教学板书风 */
  #root.theme-light {
    background: #F6F5F0;
    color: #141923;
  }
  #root.theme-dark {
    background: radial-gradient(circle at 48% 36%, #182338 0%, #0C121E 100%);
    color: #F1F5F9;
  }
  #root.theme-chalkboard {
    background:
      linear-gradient(rgba(255,255,255,0.03) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255,255,255,0.03) 1px, transparent 1px),
      radial-gradient(circle at 50% 40%, #1F3930 0%, #13251F 100%);
    background-size: 36px 36px, 36px 36px, 100% 100%;
    color: #F7F3E7;
  }
  #root.theme-whiteboard {
    background:
      radial-gradient(#CBD5E1 1px, transparent 1px),
      #FAF9F5;
    background-size: 26px 26px;
    color: #141923;
  }
  #root.theme-sketchnote {
    background:
      linear-gradient(rgba(180, 145, 90, 0.08) 1px, transparent 1px),
      #FBF6EA;
    background-size: 100% 34px;
    color: #1E293B;
  }
  #root.theme-blueprint {
    background:
      linear-gradient(rgba(56, 189, 248, 0.10) 1px, transparent 1px),
      linear-gradient(90deg, rgba(56, 189, 248, 0.10) 1px, transparent 1px),
      linear-gradient(180deg, #0D1F3C 0%, #081529 100%);
    background-size: 32px 32px, 32px 32px, 100% 100%;
    color: #F1F5F9;
  }

  /* 顶部进度细线 */
  #topProgressTrack {
    position: absolute;
    left: 0; top: 0; width: 100%; height: 5px;
    background: rgba(148, 163, 184, 0.22);
    z-index: 40;
  }
  #topProgressFill {
    height: 100%;
    width: 0%;
    background: ${colors.primary};
  }

  /* 顶部信息条 y: 14..74 */
  #topChrome {
    position: absolute;
    left: 64px; right: 64px; top: 18px; height: 56px;
    display: flex; align-items: center; justify-content: space-between;
    z-index: 30;
  }
  .chrome-left { display: flex; align-items: center; gap: 12px; }
  .course-pill {
    padding: 8px 18px; border-radius: 999px; font-size: 16px; font-weight: 700;
    background: rgba(255,255,255,0.88); border: 1.5px solid #DFDDD4; color: #1E293B;
  }
  .is-dark .course-pill {
    background: rgba(15,23,42,0.72); border-color: rgba(148,163,184,0.28); color: #E2E8F0;
  }
  .stage-badge {
    padding: 8px 18px; border-radius: 999px; font-size: 16px; font-weight: 800;
    background: ${colors.primary}; color: #FFFFFF;
  }
  .chrome-right { display: flex; align-items: center; gap: 8px; }
  .nav-pill {
    padding: 7px 14px; border-radius: 999px; font-size: 14px; font-weight: 700;
    background: rgba(255,255,255,0.72); border: 1px solid #DDDAD0; color: #64748B;
  }
  .nav-pill.active {
    background: #141923; border-color: #141923; color: #FFFFFF;
  }
  .is-dark .nav-pill {
    background: rgba(15,23,42,0.58); border-color: rgba(148,163,184,0.24); color: #94A3B8;
  }
  .is-dark .nav-pill.active {
    background: #38BDF8; border-color: #38BDF8; color: #0B1526;
  }
  .shot-tag {
    padding: 7px 12px; border-radius: 10px; font-size: 13px; font-weight: 800;
    background: rgba(37,83,232,0.10); color: ${colors.primary};
    font-variant-numeric: tabular-nums;
  }
  .is-dark .shot-tag {
    background: rgba(56,189,248,0.16); color: #7DD3FC;
  }

  /* 主标题区 y: 84..150 */
  #headlineBar {
    position: absolute;
    left: 64px; right: 64px; top: 84px; height: 64px;
    display: flex; align-items: center; gap: 16px;
    z-index: 25;
  }
  .headline-accent {
    width: 6px; height: 38px; border-radius: 4px; background: ${colors.primary}; flex-shrink: 0;
  }
  .is-dark .headline-accent { background: #38BDF8; }
  #headlineText {
    font-size: 36px; font-weight: 800; letter-spacing: -0.015em; line-height: 1.2;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }

  /* 主画布安全工作区 y: 162..896 (height 734px, width 1792px) */
  #stageHost {
    position: absolute;
    left: 64px; top: 162px; width: 1792px; height: 734px;
    overflow: hidden;
    z-index: 20;
  }

  /* 通用卡片样式 */
  .s-card {
    background: #FFFFFF;
    border: 1.5px solid #E2E0D8;
    border-radius: 24px;
    padding: 26px 28px;
    box-shadow: 0 12px 32px rgba(20, 25, 35, 0.05);
    display: flex; flex-direction: column;
    overflow: hidden;
  }
  .is-dark .s-card {
    background: rgba(15, 23, 42, 0.78);
    border-color: rgba(148, 163, 184, 0.24);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.28);
  }
  .kicker {
    font-size: 14px; font-weight: 800; color: ${colors.primary}; letter-spacing: 0.03em; margin-bottom: 6px;
  }
  .is-dark .kicker { color: #7DD3FC; }
  .card-title { font-size: 23px; font-weight: 800; margin-bottom: 14px; line-height: 1.28; }
  .muted { color: #5B677B; }
  .is-dark .muted { color: #94A3B8; }

  .beat-list { display: flex; flex-direction: column; gap: 12px; flex: 1; justify-content: flex-start; }
  .beat-row {
    display: flex; align-items: flex-start; gap: 14px;
    padding: 15px 18px; border-radius: 16px;
    background: #F8FAFC; border: 1.5px solid #E2E8F0;
  }
  .is-dark .beat-row {
    background: rgba(30, 41, 59, 0.62); border-color: rgba(148, 163, 184, 0.22);
  }
  .beat-row.active {
    background: #EEF3FE; border-color: ${colors.primary};
    box-shadow: 0 6px 18px rgba(37, 83, 232, 0.12);
  }
  .is-dark .beat-row.active {
    background: rgba(56, 189, 248, 0.16); border-color: #38BDF8;
  }
  .beat-row.past { opacity: 0.50; }
  .beat-row.future { opacity: 0.16; }
  .beat-num {
    width: 30px; height: 30px; border-radius: 10px; flex-shrink: 0;
    display: flex; align-items: center; justify-content: center;
    font-size: 14px; font-weight: 800;
    background: ${colors.primary}; color: #FFFFFF;
  }
  .beat-row.past .beat-num { background: ${colors.safe}; }
  .is-dark .beat-num { background: #38BDF8; color: #0B1526; }
  .beat-kw { font-size: 15px; font-weight: 800; color: ${colors.primary}; margin-bottom: 3px; }
  .is-dark .beat-kw { color: #7DD3FC; }
  .beat-desc { font-size: 17px; font-weight: 600; line-height: 1.42; }

  .media-box {
    position: relative; width: 100%; flex: 1; min-height: 0;
    border-radius: 18px; overflow: hidden;
    background: #F1F5F9; border: 1.5px solid #DDE3EC;
    display: flex; align-items: center; justify-content: center;
  }
  .is-dark .media-box {
    background: #090F1B; border-color: rgba(148, 163, 184, 0.24);
  }
  .media-box img {
    width: 100%; height: 100%; object-fit: contain; display: block;
  }
  .media-source-tag {
    position: absolute; right: 14px; bottom: 12px;
    padding: 5px 12px; border-radius: 999px;
    font-size: 12px; font-weight: 700;
    background: rgba(15, 23, 42, 0.78); color: #E2E8F0;
  }

  /* 底部字幕安全带 y: 924..1048 (底边 14% 专属安全区) */
  #subtitleBand {
    position: absolute;
    left: 140px; right: 140px; bottom: 30px; height: 96px;
    display: flex; align-items: center; justify-content: center;
    z-index: 35;
    pointer-events: none;
  }
  #subtitlePill {
    max-width: 1520px;
    padding: 14px 34px;
    border-radius: 18px;
    background: rgba(14, 19, 31, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: #F8FAFC;
    font-size: 31px;
    font-weight: 700;
    line-height: 1.32;
    letter-spacing: 0.02em;
    text-align: center;
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
  }

  /* 全屏无边框电影模式（彻底拆除 PPT 顶栏、标题栏与黑药丸字幕，注入 video-direction 大D克制视觉规范） */
  #root.cinema-fullbleed {
    background: radial-gradient(ellipse at 36% 14%, #18212c 0%, #0b0e13 58%, #07090d 100%);
    color: #F4F2ED;
  }
  #root.cinema-fullbleed #topChrome,
  #root.cinema-fullbleed #headlineBar {
    display: none;
  }
  #root.cinema-fullbleed #topProgressTrack {
    top: auto;
    bottom: 0;
    height: 2px;
    background: rgba(255, 255, 255, 0.06);
    z-index: 50;
  }
  #root.cinema-fullbleed #topProgressFill {
    background: rgba(255, 146, 108, 0.82);
  }
  #root.cinema-fullbleed #stageHost {
    left: 0;
    top: 0;
    width: ${width}px;
    height: ${height}px;
  }
  #root.cinema-fullbleed #subtitleBand {
    left: 0;
    right: 0;
    bottom: 0;
    height: 142px;
    padding-bottom: 26px;
    align-items: flex-end;
    background: linear-gradient(to top, rgba(6, 8, 12, 0.86) 0%, rgba(6, 8, 12, 0.36) 56%, rgba(6, 8, 12, 0) 100%);
  }
  #root.cinema-fullbleed.cinema-sub-light #subtitleBand {
    background: linear-gradient(to top, rgba(244, 241, 234, 0.92) 0%, rgba(244, 241, 234, 0.44) 56%, rgba(244, 241, 234, 0) 100%);
  }
  #root.cinema-fullbleed #subtitlePill {
    background: transparent;
    border: none;
    box-shadow: none;
    padding: 0 140px;
    max-width: 1760px;
    font-size: 30px;
    font-weight: 500;
    letter-spacing: 0.055em;
    color: #F4F2ED;
    text-shadow: 0 2px 12px rgba(0, 0, 0, 0.92), 0 0 24px rgba(0, 0, 0, 0.65);
  }
  #root.cinema-fullbleed.cinema-sub-light #subtitlePill {
    color: #161A20;
    text-shadow: 0 1px 10px rgba(244, 241, 234, 0.95);
  }
  .c-serif {
    font-family: "Noto Serif SC", "Songti SC", "STSong", SimSun, serif;
  }
  .c-mono {
    font-family: "SFMono-Regular", "JetBrains Mono", Consolas, monospace;
    font-variant-numeric: tabular-nums;
  }
  .c-odo {
    display: inline-flex;
    align-items: flex-end;
    font-family: "SFMono-Regular", "JetBrains Mono", Consolas, monospace;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }
  .c-odo-win {
    display: inline-block;
    height: 1.12em;
    overflow: hidden;
    position: relative;
  }
  .c-odo-col {
    display: flex;
    flex-direction: column;
    align-items: center;
    will-change: transform;
  }
  .c-odo-col span {
    display: block;
    height: 1.12em;
    line-height: 1.12em;
  }
  .c-odo-static {
    display: inline-block;
    line-height: 1.12em;
  }
  #cinemaGrain {
    display: none;
  }
</style>
</head>
<body>
<div id="root" class="theme-light">
  <div id="topProgressTrack"><div id="topProgressFill"></div></div>
  <div id="topChrome">
    <div class="chrome-left">
      <div class="course-pill" id="coursePill" data-audit="box"></div>
      <div class="stage-badge" id="stageBadge" data-audit="box"></div>
    </div>
    <div class="chrome-right" id="navPills"></div>
  </div>
  <div id="headlineBar">
    <div class="headline-accent"></div>
    <div id="headlineText" data-audit="box"></div>
  </div>
  <div id="stageHost"></div>
  <div id="cinemaGrain"></div>
  <div id="subtitleBand">
    <div id="subtitlePill" data-audit="box"></div>
  </div>
</div>

<script>
const DATA = ${payloadJson};
const rootEl = document.getElementById('root');
const progressEl = document.getElementById('topProgressFill');
const coursePillEl = document.getElementById('coursePill');
const stageBadgeEl = document.getElementById('stageBadge');
const navPillsEl = document.getElementById('navPills');
const headlineEl = document.getElementById('headlineText');
const stageHostEl = document.getElementById('stageHost');
const subtitlePillEl = document.getElementById('subtitlePill');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const easeOutCubic = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
const easeInOut = (x) => {
  const t = clamp(x, 0, 1);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
};

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 清洗导演分镜动作描述，提炼纯粹面向学生的课堂展示文案：
 * 优先提取引号内核心知识标签「...」，剥离 "L3 图生视频起播 / 1.5px 琥珀引线 / 卡片弹入并打绿勾" 等导演机位术语。
 */
function toStudentCopy(detail, fallback) {
  const raw = String(detail || '').trim();
  if (!raw) return String(fallback || '');
  const quotes = [];
  const qRe = /「([^」]{2,42})」/g;
  let m;
  while ((m = qRe.exec(raw)) !== null) {
    quotes.push(m[1].trim());
  }
  const hasDirectorJargon = /L[123]\s*图生|起播|引线|卡片弹入|卡框|落定|落位|放大窗|压暗|打绿勾|打勾解锁|环转绿|手绘箭头|角标|留白区|胶囊定格|倒计时环/.test(raw);
  if (quotes.length > 0 && hasDirectorJargon) {
    return quotes.join(' · ');
  }
  const cleaned = raw
    .replace(/^(?:L[123]\s*图生视频起播|口诀\s*\d+\s*卡片弹入并打绿勾|口诀\s*\d+\s*卡片落位打勾|锁\s*\d+\s*打勾解锁|锁\s*\d+\s*显示|从[^，,]{2,14}拉\s*[0-9.]+px[^，,]{2,10}引线)[：:，,\s]*/g, '')
    .replace(/(?:卡内写|旁注|标签落定|同步弹出|落下注脚)\s*/g, '')
    .trim();
  return cleaned || quotes.join(' · ') || String(fallback || '');
}

function splitNarrationClauses(narration) {
  return String(narration || '')
    .split(/[。！？；!?;]+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 6);
}

function getActiveBeatIndex(shot, localSec) {
  const beats = shot.visualBeats || [];
  if (beats.length === 0) return -1;
  let active = 0;
  for (let i = 0; i < beats.length; i++) {
    if (localSec + 0.001 >= beats[i].atSec) active = i;
  }
  return active;
}

function beatStateClass(idx, activeIdx) {
  if (idx === activeIdx) return 'active';
  if (idx < activeIdx) return 'past';
  return 'future';
}

function isDarkTheme(shot) {
  if (shot.visualParadigm === 'V2') return true;
  if (shot.visualParadigm === 'V4') return shot.boardStyle === 'chalkboard' || shot.boardStyle === 'blueprint';
  if (shot.blockId === 'MB-11' || shot.blockId === 'MB-16') return true;
  return false;
}

function applyTheme(shot) {
  let cls = 'theme-light';
  if (shot.visualParadigm === 'V2' || shot.blockId === 'MB-11' || shot.blockId === 'MB-16') {
    cls = 'theme-dark is-dark';
  } else if (shot.visualParadigm === 'V4' || shot.blockId === 'MB-17') {
    const b = shot.boardStyle || 'blueprint';
    cls = 'theme-' + b + (b === 'chalkboard' || b === 'blueprint' ? ' is-dark' : '');
  } else {
    cls = 'theme-light';
  }
  rootEl.className = cls;
}

/**
 * 无定制场景文件时的极简网格底板（已彻底移除通用五边形假图）：
 * 生产出片应通过 scenes/<shotId>.js 按知识点绘制专属机理/电路/仪表/实拍标注画面。
 */
function renderPureCodeSchematicSvg(shot, localSec, activeBeat, accentColor, isDark) {
  const strokeMain = isDark ? '#7DD3FC' : '#1E3A8A';
  const strokeGrid = isDark ? 'rgba(148,163,184,0.12)' : 'rgba(148,163,184,0.22)';
  const textCol = isDark ? '#CBD5E1' : '#334155';
  const bgFill = isDark ? '#0B1324' : '#F8FAFC';
  const progress = clamp(localSec / Math.max(1, shot.durationSec), 0, 1);
  const scanX = 64 + progress * 672;
  const beats = shot.visualBeats.slice(0, 4);

  let gridLines = '';
  for (let x = 64; x <= 736; x += 48) {
    gridLines += '<line x1="' + x + '" y1="40" x2="' + x + '" y2="420" stroke="' + strokeGrid + '" stroke-width="1" />';
  }
  for (let y = 40; y <= 420; y += 48) {
    gridLines += '<line x1="64" y1="' + y + '" x2="736" y2="' + y + '" stroke="' + strokeGrid + '" stroke-width="1" />';
  }

  const focusLabel = shot.focusRegion ? ('定位区：' + shot.focusRegion.slice(0, 24)) : ('结构草图底板 · ' + shot.shotId);
  let stepNodes = '';
  beats.forEach((b, i) => {
    const cx = 140 + i * 175;
    const isAct = i === activeBeat;
    const col = isAct ? accentColor : i < activeBeat ? '#16A34A' : '#64748B';
    stepNodes +=
      '<g opacity="' + (i > activeBeat ? '0.32' : '1') + '">' +
      '<circle cx="' + cx + '" cy="230" r="' + (isAct ? 22 : 16) + '" fill="' + col + '" />' +
      '<text x="' + cx + '" y="236" text-anchor="middle" font-size="15" font-weight="800" fill="#FFFFFF">0' + (i + 1) + '</text>' +
      '<text x="' + cx + '" y="278" text-anchor="middle" font-size="14" font-weight="700" fill="' + textCol + '">' + esc((b.triggerWord || ('要点 ' + (i + 1))).slice(0, 8)) + '</text>' +
      '</g>';
    if (i < beats.length - 1) {
      stepNodes += '<line x1="' + (cx + 26) + '" y1="230" x2="' + (cx + 149) + '" y2="230" stroke="' + col + '" stroke-width="2.5" stroke-dasharray="6 5" opacity="0.55" />';
    }
  });

  return (
    '<svg viewBox="0 0 800 460" width="100%" height="100%" style="background:' + bgFill + ';">' +
    gridLines +
    '<line x1="' + scanX.toFixed(1) + '" y1="40" x2="' + scanX.toFixed(1) + '" y2="420" stroke="' + strokeMain + '" stroke-width="1.5" opacity="0.32" />' +
    stepNodes +
    '<text x="72" y="72" font-size="15" font-weight="800" fill="' + strokeMain + '">' + esc(focusLabel) + '</text>' +
    '<text x="72" y="404" font-size="12" font-weight="600" fill="' + textCol + '" opacity="0.72">建议为本镜编写 scenes/' + esc(shot.shotId) + '.js 定制专属知识点动画画面</text>' +
    '</svg>'
  );
}

function renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark, extraOverlayHtml) {
  const sourceBadge =
    shot.mediaLayer === 'L1_teacher_original'
      ? '教师原始实拍/图纸 · 无损置入'
      : shot.mediaLayer === 'L2_seedream_generated'
        ? '写实教学图 · 代码叠标注'
        : '专业工程线图（可替换教师实拍）';

  if (shot.mediaUrl && (shot.mediaLayer === 'L1_teacher_original' || shot.mediaLayer === 'L2_seedream_generated')) {
    return (
      '<div class="media-box">' +
      '<img src="' + esc(shot.mediaUrl) + '" alt="" />' +
      (extraOverlayHtml || '') +
      '<div class="media-source-tag">' + sourceBadge + '</div>' +
      '</div>'
    );
  }
  return (
    '<div class="media-box">' +
    renderPureCodeSchematicSvg(shot, localSec, activeBeat, DATA.colors.primary, isDark) +
    (extraOverlayHtml || '') +
    '<div class="media-source-tag">' + sourceBadge + '</div>' +
    '</div>'
  );
}

function renderBeatRowsHtml(shot, activeBeat) {
  return (
    '<div class="beat-list">' +
    shot.visualBeats
      .slice(0, 4)
      .map((b, i) => {
        const st = beatStateClass(i, activeBeat);
        return (
          '<div class="beat-row ' + st + '" data-audit="box">' +
          '<div class="beat-num">' + (i + 1) + '</div>' +
          '<div style="min-width:0;flex:1;">' +
          '<div class="beat-kw">' + esc(b.triggerWord || ('节拍 ' + (i + 1))) + '</div>' +
          '<div class="beat-desc">' + esc(toStudentCopy(b.detail, b.triggerWord)) + '</div>' +
          '</div>' +
          '</div>'
        );
      })
      .join('') +
    '</div>'
  );
}

/* ==================== 20 块铁打基础积木渲染实现 (MB-01 .. MB-20) ==================== */

function renderBlock(shot, localSec, activeBeat, isDark) {
  const progress = clamp(localSec / Math.max(1, shot.durationSec), 0, 1);
  const beats = shot.visualBeats;
  const b0 = beats[0] || { triggerWord: '核心要点', detail: shot.screenText };
  const b1 = beats[1] || { triggerWord: '结构变化', detail: shot.visualTransformation || shot.narration.slice(0, 40) };
  const b2 = beats[2] || { triggerWord: '规范准则', detail: '围绕岗位核心标准建立可验证判定依据' };

  switch (shot.blockId) {
    /* MB-01: 大字卡点与关键词切换 */
    case 'MB-01': {
      const hero = shot.extractedNumbers[0];
      const activeObj = beats[Math.max(0, activeBeat)] || b0;
      const enterP = easeOutCubic(clamp((localSec - (activeObj.atSec || 0)) / 0.45, 0, 1));
      const slideY = ((1 - enterP) * 24).toFixed(1);
      return (
        '<div style="display:grid;grid-template-columns:1.15fr 0.85fr;gap:28px;height:100%;">' +
        '<div class="s-card" data-audit="box" style="justify-content:center;padding:40px 44px;position:relative;">' +
        '<div class="kicker">核心命题 · ' + esc(shot.recipeId || 'MB-01') + '</div>' +
        '<div style="font-size:52px;font-weight:900;line-height:1.22;transform:translateY(' + slideY + 'px);margin:10px 0 22px;">' +
        esc(activeObj.triggerWord || shot.screenText) +
        '</div>' +
        '<div style="width:' + (180 + progress * 240).toFixed(0) + 'px;height:7px;border-radius:4px;background:' + DATA.colors.primary + ';margin-bottom:22px;"></div>' +
        '<div style="font-size:24px;line-height:1.5;font-weight:600;" class="muted">' + esc(toStudentCopy(activeObj.detail, activeObj.triggerWord)) + '</div>' +
        (hero
          ? '<div style="margin-top:28px;display:inline-flex;align-items:baseline;gap:12px;padding:14px 24px;border-radius:16px;background:rgba(37,83,232,0.10);align-self:flex-start;">' +
            '<span style="font-size:46px;font-weight:900;color:' + DATA.colors.primary + ';font-variant-numeric:tabular-nums;">' + esc(hero.raw) + '</span>' +
            '<span style="font-size:18px;font-weight:700;">' + esc(hero.label) + '</span></div>'
          : '') +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">分拍节律展开</div>' +
        '<div class="card-title">关键变化节点</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-02: 左右分屏与红绿正误对比 */
    case 'MB-02': {
      const rightReveal = easeOutCubic(clamp((progress - 0.18) / 0.35, 0, 1));
      return (
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:28px;height:100%;">' +
        '<div class="s-card" data-audit="box" style="border-color:#FCA5A5;background:' + (isDark ? 'rgba(69,10,10,0.45)' : '#FFF8F8') + ';">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">' +
        '<span style="padding:6px 16px;border-radius:999px;background:#DC2626;color:#FFF;font-size:15px;font-weight:800;">✕ 隐患态 / 常见误区</span>' +
        '<span style="font-size:14px;font-weight:700;color:#DC2626;">问题定位</span>' +
        '</div>' +
        '<div class="card-title">' + esc(b0.triggerWord || '典型失误状态') + '</div>' +
        renderVisualMediaOrSchematic(shot, localSec, Math.min(0, activeBeat), isDark,
          '<div style="position:absolute;left:16px;top:16px;padding:6px 14px;border-radius:10px;background:rgba(220,38,38,0.92);color:#FFF;font-size:14px;font-weight:800;">风险红线警报</div>') +
        '<div style="margin-top:14px;font-size:18px;font-weight:700;color:' + (isDark ? '#FCA5A5' : '#991B1B') + ';line-height:1.45;">' + esc(toStudentCopy(b0.detail, b0.triggerWord)) + '</div>' +
        '</div>' +
        '<div class="s-card" data-audit="box" style="border-color:#86EFAC;opacity:' + (0.28 + rightReveal * 0.72).toFixed(2) + ';background:' + (isDark ? 'rgba(5,46,22,0.45)' : '#F4FDF7') + ';">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">' +
        '<span style="padding:6px 16px;border-radius:999px;background:#16A34A;color:#FFF;font-size:15px;font-weight:800;">✓ 标准态 / 工程优解</span>' +
        '<span style="font-size:14px;font-weight:700;color:#16A34A;">规范达标</span>' +
        '</div>' +
        '<div class="card-title">' + esc(b1.triggerWord || '规范执行方案') + '</div>' +
        '<div style="flex:1;display:flex;flex-direction:column;gap:12px;">' +
        beats.slice(1, 4).map((b, i) => (
          '<div class="beat-row ' + beatStateClass(i + 1, activeBeat) + '">' +
          '<div class="beat-num" style="background:#16A34A;">✓</div>' +
          '<div><div class="beat-kw" style="color:#15803D;">' + esc(b.triggerWord || ('规范 ' + (i + 1))) + '</div>' +
          '<div class="beat-desc">' + esc(toStudentCopy(b.detail, b.triggerWord)) + '</div></div></div>'
        )).join('') +
        '</div>' +
        '<div style="margin-top:14px;padding:12px 16px;border-radius:12px;background:#16A34A;color:#FFF;font-size:16px;font-weight:800;">判定结论：' + esc(toStudentCopy(b2.detail, shot.screenText).slice(0, 44)) + '</div>' +
        '</div>' +
        '</div>'
      );
    }

    /* MB-03: 三栏方案/层次矩阵对比 */
    case 'MB-03': {
      const cols = [0, 1, 2].map((i) => beats[i] || { triggerWord: '维度 0' + (i + 1), detail: shot.screenText });
      return (
        '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:24px;height:100%;">' +
        cols.map((c, i) => {
          const isAct = i === Math.min(2, Math.max(0, activeBeat));
          const colAccent = i === 0 ? DATA.colors.primary : i === 1 ? DATA.colors.amber : DATA.colors.safe;
          const barW = Math.round((isAct ? 86 : i < activeBeat ? 74 : 28) * easeOutCubic(progress * 1.4));
          return (
            '<div class="s-card" data-audit="box" style="border-width:2px;border-color:' + (isAct ? colAccent : (isDark ? 'rgba(148,163,184,0.22)' : '#E2E0D8')) + ';opacity:' + (i > activeBeat ? '0.42' : '1') + ';">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">' +
            '<span style="font-size:14px;font-weight:900;color:' + colAccent + ';">方案 / 层级 0' + (i + 1) + '</span>' +
            '<span style="padding:4px 12px;border-radius:999px;font-size:13px;font-weight:800;background:' + colAccent + ';color:#FFF;">' + (isAct ? '当前聚焦' : i < activeBeat ? '已核对' : '待展开') + '</span>' +
            '</div>' +
            '<div style="font-size:28px;font-weight:900;margin-bottom:16px;line-height:1.25;">' + esc(c.triggerWord || ('维度 ' + (i + 1))) + '</div>' +
            '<div style="flex:1;font-size:19px;line-height:1.55;font-weight:600;" class="muted">' + esc(toStudentCopy(c.detail, c.triggerWord)) + '</div>' +
            '<div style="margin-top:20px;">' +
            '<div style="font-size:13px;font-weight:700;margin-bottom:8px;" class="muted">综合工效 / 规范适配度</div>' +
            '<div style="height:12px;border-radius:999px;background:rgba(148,163,184,0.22);overflow:hidden;">' +
            '<div style="height:100%;width:' + barW + '%;background:' + colAccent + ';border-radius:999px;"></div></div>' +
            '</div>' +
            '</div>'
          );
        }).join('') +
        '</div>'
      );
    }

    /* MB-04: 物理碰撞推走旧错法 */
    case 'MB-04': {
      const collideP = easeOutCubic(clamp((progress - 0.32) / 0.28, 0, 1));
      const oldShift = (-collideP * 28).toFixed(1);
      const oldOpacity = (1 - collideP * 0.52).toFixed(2);
      const newOpacity = (0.18 + collideP * 0.82).toFixed(2);
      return (
        '<div style="display:grid;grid-template-columns:0.86fr 1.14fr;gap:28px;height:100%;align-items:stretch;">' +
        '<div class="s-card" data-audit="box" style="border-color:#FCA5A5;opacity:' + oldOpacity + ';transform:translateX(' + oldShift + 'px);justify-content:center;">' +
        '<div style="display:inline-block;align-self:flex-start;padding:7px 16px;border-radius:999px;background:#DC2626;color:#FFF;font-size:15px;font-weight:800;margin-bottom:16px;">✕ 已淘汰旧误区</div>' +
        '<div style="font-size:32px;font-weight:900;text-decoration:' + (collideP > 0.5 ? 'line-through' : 'none') + ';margin-bottom:14px;">' + esc(b0.triggerWord || '错误旧经验') + '</div>' +
        '<div style="font-size:20px;line-height:1.55;" class="muted">' + esc(toStudentCopy(b0.detail, b0.triggerWord)) + '</div>' +
        '</div>' +
        '<div class="s-card" data-audit="box" style="border-width:2.5px;border-color:#16A34A;opacity:' + newOpacity + ';justify-content:center;">' +
        '<div style="display:inline-block;align-self:flex-start;padding:7px 18px;border-radius:999px;background:#16A34A;color:#FFF;font-size:15px;font-weight:800;margin-bottom:16px;">✓ 规范新解法 · 纠偏锁定</div>' +
        '<div style="font-size:36px;font-weight:900;margin-bottom:18px;color:' + (isDark ? '#86EFAC' : '#14532D') + ';">' + esc(b1.triggerWord || '标准工艺解法') + '</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-05: 动态天平与双目标权衡 */
    case 'MB-05': {
      const tiltDeg = (-11 * (1 - easeInOut(clamp(progress * 1.35, 0, 1)))).toFixed(2);
      const balanced = progress >= 0.65;
      return (
        '<div style="display:grid;grid-template-columns:1.15fr 0.85fr;gap:28px;height:100%;">' +
        '<div class="s-card" data-audit="box" style="align-items:center;justify-content:space-between;">' +
        '<div style="width:100%;display:flex;justify-content:space-between;align-items:center;">' +
        '<span class="kicker">双目标动态权衡天平</span>' +
        '<span style="padding:6px 16px;border-radius:999px;font-size:14px;font-weight:800;background:' + (balanced ? '#16A34A' : '#D97706') + ';color:#FFF;">' + (balanced ? '✓ 已达工效平衡点' : '⚖ 正在寻找最优平衡') + '</span>' +
        '</div>' +
        '<svg viewBox="0 0 760 440" width="100%" height="460">' +
        '<polygon points="380,275 340,385 420,385" fill="' + (isDark ? '#334155' : '#CBD5E1') + '" />' +
        '<rect x="270" y="385" width="220" height="18" rx="9" fill="' + (isDark ? '#475569' : '#94A3B8') + '" />' +
        '<g transform="rotate(' + tiltDeg + ' 380 250)">' +
        '<rect x="120" y="242" width="520" height="16" rx="8" fill="' + DATA.colors.primary + '" />' +
        '<circle cx="380" cy="250" r="14" fill="#FFFFFF" stroke="' + DATA.colors.primary + '" stroke-width="5" />' +
        '<rect x="112" y="152" width="176" height="74" rx="14" fill="#FEE2E2" stroke="#DC2626" stroke-width="2.5" />' +
        '<text x="200" y="186" text-anchor="middle" font-size="16" font-weight="800" fill="#991B1B">' + esc((b0.triggerWord || '约束指标 A').slice(0, 10)) + '</text>' +
        '<text x="200" y="210" text-anchor="middle" font-size="13" font-weight="700" fill="#B91C1C">偏高风险端</text>' +
        '<rect x="472" y="152" width="176" height="74" rx="14" fill="#DCFCE7" stroke="#16A34A" stroke-width="2.5" />' +
        '<text x="560" y="186" text-anchor="middle" font-size="16" font-weight="800" fill="#14532D">' + esc((b1.triggerWord || '目标指标 B').slice(0, 10)) + '</text>' +
        '<text x="560" y="210" text-anchor="middle" font-size="13" font-weight="700" fill="#15803D">最优达标端</text>' +
        '</g>' +
        '</svg>' +
        '<div style="width:100%;font-size:17px;font-weight:700;text-align:center;" class="muted">' + esc(shot.screenText) + '</div>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">权衡判据拆解</div><div class="card-title">关键平衡依据</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-06: 真图图纸无损标注与引线 */
    case 'MB-06': {
      return (
        '<div style="display:grid;grid-template-columns:1.25fr 0.75fr;gap:26px;height:100%;">' +
        '<div class="s-card" data-audit="box">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
        '<span class="kicker">精密标注主画布 · ' + esc(shot.recipeId || 'MB-06') + '</span>' +
        '<span style="font-size:14px;font-weight:700;" class="muted">' + esc(shot.focusRegion || '核心教学观测区') + '</span>' +
        '</div>' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark, '') +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">同步引线批注</div>' +
        '<div class="card-title">逐拍精读要点</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-07: 虚拟推镜与 2 倍局部放大镜（必附整体定位小图！） */
    case 'MB-07': {
      const zoomScale = (1 + 0.16 * easeInOut(progress)).toFixed(3);
      const locatorHtml =
        '<div style="position:absolute;left:16px;top:16px;width:196px;padding:10px 12px;border-radius:14px;background:rgba(15,23,42,0.88);border:1.5px solid #38BDF8;color:#F8FAFC;">' +
        '<div style="font-size:11px;font-weight:800;color:#7DD3FC;margin-bottom:6px;">整体定位缩略图 · 2.0×</div>' +
        '<svg viewBox="0 0 160 72" width="100%" height="58">' +
        '<rect x="6" y="6" width="148" height="60" rx="6" fill="#1E293B" stroke="#64748B" stroke-width="1.5" />' +
        '<path d="M34 56 L34 18 L80 12 L126 18 L126 56 Z" fill="rgba(56,189,248,0.18)" stroke="#94A3B8" stroke-width="1.6" />' +
        '<rect x="66" y="20" width="44" height="28" rx="4" fill="rgba(239,68,68,0.28)" stroke="#F87171" stroke-width="2" />' +
        '</svg>' +
        '<div style="font-size:11px;color:#CBD5E1;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + esc(shot.focusRegion || '红框即右侧放大区') + '</div>' +
        '</div>';
      return (
        '<div style="display:grid;grid-template-columns:1.25fr 0.75fr;gap:26px;height:100%;">' +
        '<div class="s-card" data-audit="box">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
        '<span class="kicker">局部 2× 推镜特写 · 含整体定位锚</span>' +
        '<span style="font-size:14px;font-weight:800;color:' + DATA.colors.primary + ';">MAG ' + zoomScale + '×</span>' +
        '</div>' +
        '<div style="flex:1;min-height:0;overflow:hidden;border-radius:18px;position:relative;">' +
        '<div style="width:100%;height:100%;transform:scale(' + zoomScale + ');transform-origin:56% 44%;">' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark, '') +
        '</div>' +
        locatorHtml +
        '</div>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">放大区精查结论</div>' +
        '<div class="card-title">关键微距特征</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-08: 周边虚化聚光局部特写 */
    case 'MB-08': {
      const spotX = Math.round(35 + progress * 28);
      const spotOverlay =
        '<div style="position:absolute;inset:0;pointer-events:none;background:radial-gradient(circle at ' + spotX + '% 46%, transparent 22%, rgba(9,13,22,0.62) 66%);"></div>' +
        '<div style="position:absolute;left:' + Math.max(12, spotX - 10) + '%;top:32%;width:20%;height:30%;border:2.5px solid #38BDF8;border-radius:14px;box-shadow:0 0 0 3px rgba(56,189,248,0.22);"></div>';
      return (
        '<div style="display:grid;grid-template-columns:1.25fr 0.75fr;gap:26px;height:100%;">' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">聚光诊断视口 · 周边压暗排干扰</div>' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark, spotOverlay) +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">聚焦诊断项</div><div class="card-title">聚光区实测判断</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-09: 真实软件界面光标操作演练 */
    case 'MB-09': {
      const curX = Math.round(18 + easeInOut(progress) * 58);
      const curY = Math.round(30 + Math.sin(progress * Math.PI * 2) * 18 + 14);
      const cursorOverlay =
        '<div style="position:absolute;left:' + curX + '%;top:' + curY + '%;pointer-events:none;">' +
        '<div style="width:36px;height:36px;border-radius:999px;border:3px solid #2553E8;background:rgba(37,83,232,0.18);transform:translate(-14px,-14px);"></div>' +
        '<div style="position:absolute;left:0;top:0;width:0;height:0;border-left:14px solid #141923;border-top:8px solid transparent;border-bottom:8px solid transparent;transform:rotate(-35deg);"></div>' +
        '</div>';
      return (
        '<div style="display:grid;grid-template-columns:1.28fr 0.72fr;gap:24px;height:100%;">' +
        '<div class="s-card" data-audit="box" style="padding:0;overflow:hidden;">' +
        '<div style="height:44px;background:#1E293B;color:#E2E8F0;display:flex;align-items:center;justify-content:space-between;padding:0 18px;font-size:14px;font-weight:700;">' +
        '<span>● ● ● &nbsp; 软件实操视口 · ' + esc(shot.focusRegion || '工作台操作演练') + '</span>' +
        '<span style="color:#38BDF8;">LIVE CURSOR TRACE</span></div>' +
        '<div style="flex:1;position:relative;padding:14px;display:flex;">' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark, cursorOverlay) +
        '</div>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">操作指令流</div><div class="card-title">分步点击与参数输入</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-10: 参数滑块与同源数学双曲线（0 像素误差红线！） */
    case 'MB-10': {
      const p = easeInOut(clamp(progress * 0.92 + 0.04, 0.04, 0.96));
      const calcScores = (t) => {
        const sA = clamp(28 + 69 * (1 - Math.exp(-t * 3.1)), 15, 98);
        const sB = clamp(96 - 58 * Math.pow(t, 2.35), 22, 98);
        return { sA, sB };
      };
      const ptsA = [];
      const ptsB = [];
      for (let i = 0; i <= 50; i++) {
        const t = i / 50;
        const { sA, sB } = calcScores(t);
        const x = 62 + t * 650;
        const yA = 390 - (sA / 100) * 320;
        const yB = 390 - (sB / 100) * 320;
        ptsA.push((i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + yA.toFixed(1));
        ptsB.push((i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + yB.toFixed(1));
      }
      const cur = calcScores(p);
      const cx = (62 + p * 650).toFixed(1);
      const cyA = (390 - (cur.sA / 100) * 320).toFixed(1);
      const cyB = (390 - (cur.sB / 100) * 320).toFixed(1);
      const paramDisplay = (p * 3.5).toFixed(1);
      const inZone = cur.sA >= 80 && cur.sB >= 80;

      return (
        '<div style="display:grid;grid-template-columns:0.92fr 1.08fr;gap:26px;height:100%;">' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">实时参数推演 · 同源数学驱动</div>' +
        '<div class="card-title">' + esc((b0.triggerWord || '核心参数因果联动').slice(0, 22)) + '</div>' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark, '') +
        '<div style="margin-top:14px;padding:14px 18px;border-radius:16px;background:' + (isDark ? 'rgba(30,41,59,0.72)' : '#F8FAFC') + ';border:1px solid ' + (isDark ? 'rgba(148,163,184,0.22)' : '#E2E8F0') + ';">' +
        '<div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px;">' +
        '<span style="font-size:15px;font-weight:700;">主控参数演进</span>' +
        '<span style="font-size:24px;font-weight:900;color:' + DATA.colors.primary + ';font-variant-numeric:tabular-nums;">' + Math.round(p * 100) + '%</span></div>' +
        '<div style="height:10px;border-radius:999px;background:rgba(148,163,184,0.28);position:relative;">' +
        '<div style="height:100%;width:' + (p * 100).toFixed(1) + '%;background:' + DATA.colors.primary + ';border-radius:999px;"></div></div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-top:12px;text-align:center;">' +
        '<div style="padding:8px;border-radius:10px;background:rgba(22,163,74,0.10);"><div style="font-size:12px;" class="muted">效能达标</div><div style="font-size:22px;font-weight:900;color:#16A34A;">' + Math.round(cur.sA) + '%</div></div>' +
        '<div style="padding:8px;border-radius:10px;background:rgba(37,83,232,0.10);"><div style="font-size:12px;" class="muted">稳态约束</div><div style="font-size:22px;font-weight:900;color:' + DATA.colors.primary + ';">' + Math.round(cur.sB) + '%</div></div>' +
        '<div style="padding:8px;border-radius:10px;background:' + (inZone ? 'rgba(22,163,74,0.15)' : 'rgba(217,119,6,0.14)') + ';"><div style="font-size:12px;" class="muted">状态判定</div><div style="font-size:18px;font-weight:900;color:' + (inZone ? '#16A34A' : '#D97706') + ';">' + (inZone ? '✓ 平衡带' : '调优中') + '</div></div>' +
        '</div></div>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">同源双曲线参数平衡演进（圆点 0 误差锁定）</div>' +
        '<div class="card-title">效能安全曲线 vs 稳态约束交叉平衡带</div>' +
        '<svg viewBox="0 0 760 440" width="100%" style="flex:1;">' +
        '<rect x="296" y="64" width="142" height="326" rx="10" fill="rgba(22,163,74,0.11)" stroke="#16A34A" stroke-dasharray="6 4" />' +
        '<text x="367" y="376" text-anchor="middle" font-size="13" font-weight="800" fill="#16A34A">推荐平衡区间</text>' +
        '<text x="72" y="42" font-size="14" font-weight="800" fill="#16A34A">● 动态效能/安全指数</text>' +
        '<text x="260" y="42" font-size="14" font-weight="800" fill="#2553E8">● 稳态约束/精度指数</text>' +
        '<line x1="62" y1="390" x2="718" y2="390" stroke="#64748B" stroke-width="2" />' +
        '<line x1="62" y1="64" x2="62" y2="390" stroke="#64748B" stroke-width="2" />' +
        '<path d="' + ptsA.join(' ') + '" fill="none" stroke="#16A34A" stroke-width="4.5" stroke-linecap="round" />' +
        '<path d="' + ptsB.join(' ') + '" fill="none" stroke="#2553E8" stroke-width="4.5" stroke-linecap="round" />' +
        '<line x1="' + cx + '" y1="64" x2="' + cx + '" y2="390" stroke="' + (isDark ? '#F8FAFC' : '#0F172A') + '" stroke-width="2" stroke-dasharray="5 5" />' +
        '<circle cx="' + cx + '" cy="' + cyA + '" r="9" fill="#16A34A" stroke="#FFFFFF" stroke-width="3" />' +
        '<circle cx="' + cx + '" cy="' + cyB + '" r="9" fill="#2553E8" stroke="#FFFFFF" stroke-width="3" />' +
        '<text x="390" y="426" text-anchor="middle" font-size="15" font-weight="700" fill="' + (isDark ? '#CBD5E1' : '#334155') + '">核心参数演进区间（与交互课件同源公式）</text>' +
        '</svg>' +
        '</div>' +
        '</div>'
      );
    }

    /* MB-11: 工业级 3D 解剖透视与热区 */
    case 'MB-11': {
      const scanY = Math.round(14 + progress * 72);
      const xrayOverlay =
        '<div style="position:absolute;left:0;right:0;top:' + scanY + '%;height:3px;background:linear-gradient(90deg,transparent,#38BDF8,transparent);box-shadow:0 0 12px #38BDF8;"></div>' +
        '<div style="position:absolute;left:16px;top:16px;padding:7px 14px;border-radius:10px;background:rgba(15,23,42,0.88);border:1px solid #38BDF8;color:#7DD3FC;font-size:13px;font-weight:800;">3D CUTAWAY · X-RAY TELEMETRY</div>';
      return (
        '<div style="display:grid;grid-template-columns:1.22fr 0.78fr;gap:26px;height:100%;">' +
        '<div class="s-card" data-audit="box">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
        '<span class="kicker">三维剖视与内部机理扫描 · ' + esc(shot.recipeId || 'MB-11') + '</span>' +
        '<span style="font-size:14px;font-weight:800;color:#38BDF8;">SCAN ' + Math.round(progress * 100) + '%</span>' +
        '</div>' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, true, xrayOverlay) +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">内部结构层热区读数</div>' +
        '<div class="card-title">分拍透视拆解</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-12: 中心枢纽与多节点关联回路 */
    case 'MB-12': {
      const nodes = beats.slice(0, 4);
      const pos = [
        { x: 170, y: 120 },
        { x: 630, y: 120 },
        { x: 170, y: 400 },
        { x: 630, y: 400 }
      ];
      const dashOff = (-localSec * 28).toFixed(1);
      return (
        '<div style="display:grid;grid-template-columns:1.18fr 0.82fr;gap:26px;height:100%;">' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">系统关联拓扑回路</div>' +
        '<svg viewBox="0 0 800 520" width="100%" style="flex:1;">' +
        nodes.map((n, i) => {
          const p = pos[i];
          const isAct = i === activeBeat;
          const col = isAct ? DATA.colors.primary : i < activeBeat ? DATA.colors.safe : '#94A3B8';
          return (
            '<line x1="400" y1="260" x2="' + p.x + '" y2="' + p.y + '" stroke="' + col + '" stroke-width="' + (isAct ? 4 : 2.5) + '" stroke-dasharray="9 6" stroke-dashoffset="' + dashOff + '" />' +
            '<rect x="' + (p.x - 130) + '" y="' + (p.y - 44) + '" width="260" height="88" rx="16" fill="' + (isDark ? '#1E293B' : '#FFFFFF') + '" stroke="' + col + '" stroke-width="' + (isAct ? 3 : 1.8) + '" />' +
            '<text x="' + p.x + '" y="' + (p.y - 8) + '" text-anchor="middle" font-size="16" font-weight="800" fill="' + col + '">0' + (i + 1) + ' · ' + esc((n.triggerWord || '节点').slice(0, 10)) + '</text>' +
            '<text x="' + p.x + '" y="' + (p.y + 18) + '" text-anchor="middle" font-size="13" font-weight="600" fill="' + (isDark ? '#CBD5E1' : '#475569') + '">' + esc(toStudentCopy(n.detail, n.triggerWord).slice(0, 16)) + '</text>'
          );
        }).join('') +
        '<circle cx="400" cy="260" r="76" fill="' + DATA.colors.primary + '" />' +
        '<text x="400" y="254" text-anchor="middle" font-size="18" font-weight="900" fill="#FFFFFF">核心枢纽</text>' +
        '<text x="400" y="278" text-anchor="middle" font-size="13" font-weight="700" fill="#DBEAFE">' + esc(shot.stage.slice(0, 8)) + '</text>' +
        '</svg>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">回路因果说明</div><div class="card-title">多节点联动逻辑</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-13: 滚动大数字、红线仪表与叙事图表 */
    case 'MB-13': {
      const nums = shot.extractedNumbers.length > 0
        ? shot.extractedNumbers
        : [
            { value: 92, unit: '%', label: '规范达标率', raw: '92%' },
            { value: 38, unit: '%', label: '隐患降幅', raw: '38%' },
            { value: 15, unit: 's', label: '标准节拍', raw: '15s' }
          ];
      const countP = easeOutCubic(clamp(progress * 1.4, 0, 1));
      return (
        '<div style="display:grid;grid-template-rows:220px 1fr;gap:22px;height:100%;">' +
        '<div style="display:grid;grid-template-columns:repeat(' + Math.min(3, nums.length) + ',1fr);gap:22px;">' +
        nums.slice(0, 3).map((m, i) => {
          const curVal = m.value % 1 === 0 ? Math.round(m.value * countP) : (m.value * countP).toFixed(1);
          const col = i === 0 ? DATA.colors.primary : i === 1 ? DATA.colors.alert : DATA.colors.safe;
          return (
            '<div class="s-card" data-audit="box" style="justify-content:center;align-items:center;text-align:center;">' +
            '<div style="font-size:15px;font-weight:800;" class="muted">' + esc(m.label) + '</div>' +
            '<div style="font-size:64px;font-weight:900;color:' + col + ';font-variant-numeric:tabular-nums;margin-top:6px;">' + curVal + '<span style="font-size:28px;margin-left:4px;">' + esc(m.unit) + '</span></div>' +
            '</div>'
          );
        }).join('') +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1.1fr 0.9fr;gap:22px;min-height:0;">' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">达标红线对比柱状图</div>' +
        '<div style="flex:1;display:flex;flex-direction:column;justify-content:center;gap:18px;position:relative;padding-right:16px;">' +
        beats.slice(0, 3).map((b, i) => {
          const targetPct = i === 0 ? 46 : i === 1 ? 74 : 92;
          const w = (targetPct * easeOutCubic(clamp((progress - i * 0.12) * 1.6, 0, 1))).toFixed(1);
          const barCol = targetPct >= 80 ? DATA.colors.safe : targetPct >= 65 ? DATA.colors.amber : DATA.colors.alert;
          return (
            '<div>' +
            '<div style="display:flex;justify-content:space-between;font-size:16px;font-weight:800;margin-bottom:6px;">' +
            '<span>' + esc(b.triggerWord || ('指标 ' + (i + 1))) + '</span>' +
            '<span style="color:' + barCol + ';">' + Math.round(Number(w)) + '%</span></div>' +
            '<div style="height:24px;border-radius:12px;background:rgba(148,163,184,0.20);overflow:hidden;">' +
            '<div style="height:100%;width:' + w + '%;background:' + barCol + ';border-radius:12px;"></div></div>' +
            '</div>'
          );
        }).join('') +
        '<div style="position:absolute;top:12px;bottom:12px;left:76%;border-left:2.5px dashed #DC2626;">' +
        '<span style="position:absolute;top:-6px;left:6px;font-size:12px;font-weight:800;color:#DC2626;white-space:nowrap;">行业合规红线 80%</span></div>' +
        '</div>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">数据背后工程结论</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>' +
        '</div>'
      );
    }

    /* MB-14: 多站点画布横移巡游 */
    case 'MB-14': {
      const stations = beats.slice(0, 4);
      const activeSt = Math.max(0, Math.min(stations.length - 1, activeBeat));
      const panPct = stations.length > 1 ? (activeSt / (stations.length - 1)) : 0;
      return (
        '<div style="display:flex;flex-direction:column;gap:20px;height:100%;">' +
        '<div class="s-card" data-audit="box" style="padding:18px 26px;flex-direction:row;align-items:center;justify-content:space-between;">' +
        '<span class="kicker" style="margin:0;">空间工位横移巡游 · STATION ' + (activeSt + 1) + ' / ' + stations.length + '</span>' +
        '<div style="width:520px;height:10px;border-radius:999px;background:rgba(148,163,184,0.25);overflow:hidden;">' +
        '<div style="height:100%;width:' + (15 + panPct * 85).toFixed(1) + '%;background:' + DATA.colors.primary + ';border-radius:999px;"></div></div>' +
        '</div>' +
        '<div style="flex:1;display:grid;grid-template-columns:repeat(' + Math.max(2, stations.length) + ',1fr);gap:20px;min-height:0;">' +
        stations.map((st, i) => {
          const isAct = i === activeSt;
          return (
            '<div class="s-card" data-audit="box" style="border-width:2px;border-color:' + (isAct ? DATA.colors.primary : (isDark ? 'rgba(148,163,184,0.22)' : '#E2E0D8')) + ';opacity:' + (i > activeSt ? '0.38' : i < activeSt ? '0.68' : '1') + ';">' +
            '<div style="font-size:13px;font-weight:900;color:' + (isAct ? DATA.colors.primary : '#64748B') + ';margin-bottom:10px;">工位 0' + (i + 1) + '</div>' +
            '<div style="font-size:24px;font-weight:900;margin-bottom:14px;">' + esc(st.triggerWord || ('站点 ' + (i + 1))) + '</div>' +
            '<div style="font-size:17px;line-height:1.55;flex:1;" class="muted">' + esc(toStudentCopy(st.detail, st.triggerWord)) + '</div>' +
            '<div style="margin-top:16px;padding:8px 12px;border-radius:10px;font-size:13px;font-weight:800;text-align:center;background:' + (isAct ? DATA.colors.primary : 'rgba(148,163,184,0.16)') + ';color:' + (isAct ? '#FFF' : 'inherit') + ';">' + (isAct ? '▶ 镜头巡检中' : i < activeSt ? '✓ 已通过' : '等待巡检') + '</div>' +
            '</div>'
          );
        }).join('') +
        '</div>' +
        '</div>'
      );
    }

    /* MB-15: 步骤轴与安全锁步进度 */
    case 'MB-15': {
      const steps = beats.slice(0, 4);
      const act = Math.max(0, Math.min(steps.length - 1, activeBeat));
      const smoothFill = clamp(progress * 100, 4, 100);
      const curStep = steps[act] || b0;
      const stepPct = Math.round(clamp((localSec - (curStep.atSec || 0)) / Math.max(1.5, ((steps[act + 1]?.atSec ?? shot.durationSec) - (curStep.atSec || 0))), 0.08, 1) * 100);
      const ringDash = 314;
      const ringOffset = (ringDash * (1 - stepPct / 100)).toFixed(1);
      const clauses = splitNarrationClauses(shot.narration);
      const subExplain = clauses[act] || clauses[0] || '';
      return (
        '<div style="display:flex;flex-direction:column;gap:24px;height:100%;">' +
        '<div class="s-card" data-audit="box" style="padding:28px 36px;">' +
        '<div style="position:relative;display:grid;grid-template-columns:repeat(' + Math.max(2, steps.length) + ',1fr);gap:18px;align-items:start;">' +
        '<div style="position:absolute;left:48px;right:48px;top:24px;height:6px;background:rgba(148,163,184,0.28);border-radius:4px;">' +
        '<div style="height:100%;width:' + smoothFill.toFixed(1) + '%;background:#16A34A;border-radius:4px;"></div></div>' +
        steps.map((st, i) => {
          const done = i < act;
          const isAct = i === act;
          const bg = done ? '#16A34A' : isAct ? DATA.colors.primary : '#94A3B8';
          return (
            '<div style="position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;text-align:center;">' +
            '<div style="width:52px;height:52px;border-radius:999px;background:' + bg + ';color:#FFF;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:900;border:4px solid ' + (isDark ? '#0F172A' : '#FFFFFF') + ';">' + (done ? '✓' : '0' + (i + 1)) + '</div>' +
            '<div style="margin-top:12px;font-size:18px;font-weight:800;">' + esc(st.triggerWord || ('步骤 ' + (i + 1))) + '</div>' +
            '</div>'
          );
        }).join('') +
        '</div>' +
        '</div>' +
        '<div style="flex:1;display:grid;grid-template-columns:1.08fr 0.92fr;gap:24px;min-height:0;">' +
        '<div class="s-card" data-audit="box" style="justify-content:space-between;border-color:' + DATA.colors.primary + ';border-width:2px;padding:30px 34px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
        '<div><div class="kicker">当前安全锁步 · STEP 0' + (act + 1) + ' / 0' + steps.length + '</div>' +
        '<div style="font-size:38px;font-weight:900;margin-top:4px;">' + esc(curStep.triggerWord || shot.screenText) + '</div></div>' +
        '<svg viewBox="0 0 120 120" width="112" height="112" style="flex-shrink:0;">' +
        '<circle cx="60" cy="60" r="50" fill="none" stroke="rgba(148,163,184,0.22)" stroke-width="10" />' +
        '<circle cx="60" cy="60" r="50" fill="none" stroke="' + (stepPct >= 92 ? '#16A34A' : DATA.colors.primary) + '" stroke-width="10" stroke-linecap="round" stroke-dasharray="' + ringDash + '" stroke-dashoffset="' + ringOffset + '" transform="rotate(-90 60 60)" />' +
        '<text x="60" y="66" text-anchor="middle" font-size="24" font-weight="900" fill="' + (isDark ? '#F8FAFC' : '#141923') + '">' + stepPct + '%</text>' +
        '</svg>' +
        '</div>' +
        '<div style="padding:20px 24px;border-radius:16px;background:' + (isDark ? 'rgba(30,41,59,0.75)' : '#F4F7FE') + ';border-left:5px solid ' + DATA.colors.primary + ';">' +
        '<div style="font-size:24px;font-weight:800;line-height:1.45;">' + esc(toStudentCopy(curStep.detail, curStep.triggerWord)) + '</div>' +
        (subExplain ? '<div style="margin-top:10px;font-size:17px;line-height:1.5;" class="muted">' + esc(subExplain) + '</div>' : '') +
        '</div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;font-size:15px;font-weight:800;color:#16A34A;">' +
        '<span>✓ 严守操作顺序，未完成前置锁步禁止跳步</span>' +
        '<span style="color:' + DATA.colors.primary + ';">总体进度 ' + Math.round(smoothFill) + '%</span></div>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">全流程安全锁清单</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>' +
        '</div>'
      );
    }

    /* MB-16: 代码/指令 3-5 行聚光追踪 */
    case 'MB-16': {
      const codeLines = beats.slice(0, 5).map((b, i) => ({
        no: String(i + 1).padStart(2, '0'),
        code: (b.triggerWord ? ('[' + b.triggerWord + '] ') : '') + toStudentCopy(b.detail, b.triggerWord)
      }));
      return (
        '<div style="display:grid;grid-template-columns:1.25fr 0.75fr;gap:24px;height:100%;">' +
        '<div class="s-card" data-audit="box" style="background:#0B1120;border-color:#1E293B;padding:0;overflow:hidden;">' +
        '<div style="height:46px;background:#111827;border-bottom:1px solid #1F2937;padding:0 20px;display:flex;align-items:center;justify-content:space-between;font-family:Consolas,monospace;font-size:14px;color:#94A3B8;">' +
        '<span>● ● ● &nbsp; step_trace.spec · 聚焦追踪模式</span><span style="color:#38BDF8;">LINE 0' + (Math.max(0, activeBeat) + 1) + '</span></div>' +
        '<div style="padding:26px 24px;display:flex;flex-direction:column;gap:14px;flex:1;justify-content:center;font-family:Consolas,monospace;">' +
        codeLines.map((ln, i) => {
          const isAct = i === Math.max(0, activeBeat);
          return (
            '<div style="display:flex;gap:16px;padding:16px 18px;border-radius:12px;border-left:4px solid ' + (isAct ? '#38BDF8' : 'transparent') + ';background:' + (isAct ? 'rgba(56,189,248,0.14)' : 'rgba(255,255,255,0.02)') + ';opacity:' + (isAct ? '1' : '0.36') + ';">' +
            '<span style="color:#64748B;font-weight:700;">' + ln.no + '</span>' +
            '<span style="color:#F1F5F9;font-size:18px;line-height:1.45;">' + esc(ln.code) + '</span>' +
            '</div>'
          );
        }).join('') +
        '</div>' +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">执行态实时解读</div><div class="card-title">当前高亮指令含义</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-17: 四风格手绘板书推导画布 (chalkboard/whiteboard/sketchnote/blueprint) */
    case 'MB-17': {
      const styleNames = {
        chalkboard: '黑板粉笔推导版',
        whiteboard: '白板清朗马克笔版',
        sketchnote: '视觉笔记手账推导版',
        blueprint: '工程蓝图硬参数速查板'
      };
      const boardLabel = styleNames[shot.boardStyle] || '教学板书推导';
      const underlinePct = Math.round(easeOutCubic(clamp(progress * 1.4, 0, 1)) * 100);
      return (
        '<div class="s-card" data-audit="box" style="height:100%;padding:32px 38px;border-width:2px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:16px;border-bottom:1.5px dashed rgba(148,163,184,0.45);margin-bottom:22px;">' +
        '<div><div class="kicker">' + boardLabel + ' · ' + esc(shot.recipeId || 'MB-17') + '</div>' +
        '<div style="font-size:30px;font-weight:900;">' + esc(shot.screenText) + '</div></div>' +
        '<div style="padding:8px 18px;border-radius:12px;border:1.5px solid ' + (isDark ? '#38BDF8' : DATA.colors.primary) + ';font-size:14px;font-weight:800;">公式 / 规则板书</div>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1.1fr 0.9fr;gap:28px;flex:1;min-height:0;">' +
        '<div style="display:flex;flex-direction:column;gap:16px;justify-content:center;">' +
        beats.slice(0, 4).map((b, i) => {
          const st = beatStateClass(i, activeBeat);
          const isAct = st === 'active';
          return (
            '<div class="beat-row ' + st + '" style="padding:18px 20px;">' +
            '<div class="beat-num">' + (i + 1) + '</div>' +
            '<div style="flex:1;">' +
            '<div class="beat-kw" style="font-size:18px;">' + esc(b.triggerWord || ('推导 ' + (i + 1))) + '</div>' +
            '<div class="beat-desc" style="font-size:19px;">' + esc(toStudentCopy(b.detail, b.triggerWord)) + '</div>' +
            (isAct ? '<div style="margin-top:8px;height:3px;width:' + underlinePct + '%;background:' + (isDark ? '#FDE047' : DATA.colors.amber) + ';border-radius:2px;"></div>' : '') +
            '</div></div>'
          );
        }).join('') +
        '</div>' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark, '') +
        '</div>' +
        '</div>'
      );
    }

    /* MB-18: 荧光笔扫亮与红圈批注 */
    case 'MB-18': {
      const sweepPct = Math.round(easeOutCubic(clamp(progress * 1.35, 0, 1)) * 100);
      return (
        '<div style="display:grid;grid-template-columns:1.15fr 0.85fr;gap:26px;height:100%;">' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">重点圈画批注台</div>' +
        renderVisualMediaOrSchematic(shot, localSec, activeBeat, isDark,
          '<svg viewBox="0 0 800 460" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;">' +
          '<ellipse cx="420" cy="220" rx="150" ry="74" fill="none" stroke="#DC2626" stroke-width="5" stroke-dasharray="900" stroke-dashoffset="' + Math.round(900 * (1 - sweepPct / 100)) + '" />' +
          '</svg>') +
        '</div>' +
        '<div class="s-card" data-audit="box">' +
        '<div class="kicker">荧光笔核心高亮</div>' +
        '<div style="padding:14px 18px;border-radius:14px;background:linear-gradient(90deg, rgba(250,204,21,0.36) ' + sweepPct + '%, transparent ' + sweepPct + '%);font-size:24px;font-weight:900;margin-bottom:16px;">' +
        esc(shot.screenText) + '</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>' +
        '</div>'
      );
    }

    /* MB-19: 打勾自查口诀、金句与思考题 */
    case 'MB-19': {
      const items = beats.slice(0, 3);
      const clauses = splitNarrationClauses(shot.narration);
      const bottomTakeaway = clauses[clauses.length - 1] || shot.screenText;
      const barPct = Math.round(clamp(progress * 100, 6, 100));
      return (
        '<div style="display:flex;flex-direction:column;gap:22px;height:100%;">' +
        '<div style="flex:1;display:grid;grid-template-columns:repeat(' + Math.max(1, items.length) + ',1fr);gap:24px;">' +
        items.map((it, i) => {
          const checked = i <= activeBeat;
          const isAct = i === activeBeat;
          const quoteCopy = toStudentCopy(it.detail, it.triggerWord);
          const support = clauses[i] || '';
          const fillW = checked ? (isAct ? Math.round(45 + clamp((localSec - it.atSec) / 4, 0, 1) * 55) : 100) : 14;
          return (
            '<div class="s-card" data-audit="box" style="border-width:2px;border-color:' + (checked ? '#16A34A' : (isDark ? 'rgba(148,163,184,0.22)' : '#E2E0D8')) + ';justify-content:space-between;padding:30px 30px;">' +
            '<div>' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:22px;">' +
            '<span style="padding:6px 14px;border-radius:999px;background:' + (checked ? 'rgba(22,163,74,0.12)' : 'rgba(148,163,184,0.16)') + ';font-size:15px;font-weight:900;color:' + (checked ? '#15803D' : '#64748B') + ';">核心口诀 0' + (i + 1) + '</span>' +
            '<span style="width:48px;height:48px;border-radius:999px;background:' + (checked ? '#16A34A' : '#CBD5E1') + ';color:#FFF;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:900;">✓</span>' +
            '</div>' +
            '<div style="font-size:32px;font-weight:900;margin-bottom:18px;line-height:1.28;">' + esc(it.triggerWord || ('要点 ' + (i + 1))) + '</div>' +
            '<div style="padding:18px 20px;border-radius:16px;background:' + (checked ? (isDark ? 'rgba(22,163,74,0.16)' : '#F0FDF4') : (isDark ? 'rgba(30,41,59,0.5)' : '#F8FAFC')) + ';border:1.5px solid ' + (checked ? '#86EFAC' : '#E2E8F0') + ';font-size:22px;font-weight:800;line-height:1.45;color:' + (checked ? (isDark ? '#BBF7D0' : '#14532D') : 'inherit') + ';">' + esc(quoteCopy) + '</div>' +
            (support && support !== quoteCopy ? '<div style="margin-top:16px;font-size:16px;line-height:1.55;" class="muted">' + esc(support) + '</div>' : '') +
            '</div>' +
            '<div>' +
            '<div style="height:8px;border-radius:999px;background:rgba(148,163,184,0.20);overflow:hidden;margin-bottom:10px;">' +
            '<div style="height:100%;width:' + fillW + '%;background:#16A34A;border-radius:999px;"></div></div>' +
            '<div style="font-size:14px;font-weight:800;color:' + (checked ? '#16A34A' : '#94A3B8') + ';">' + (checked ? '✓ 实训现场必检项 · 已锁定' : '待展开核对') + '</div>' +
            '</div>' +
            '</div>'
          );
        }).join('') +
        '</div>' +
        '<div class="s-card" data-audit="box" style="padding:20px 30px;flex-direction:row;align-items:center;justify-content:space-between;gap:20px;background:' + (isDark ? 'rgba(37,83,232,0.22)' : '#EEF3FE') + ';border-color:' + DATA.colors.primary + ';">' +
        '<div style="font-size:21px;font-weight:900;color:' + (isDark ? '#BFDBFE' : '#1E3A8A') + ';min-width:0;flex:1;">课堂速查收束：' + esc(bottomTakeaway) + '</div>' +
        '<span style="padding:8px 18px;border-radius:999px;background:' + DATA.colors.primary + ';color:#FFF;font-size:15px;font-weight:800;flex-shrink:0;">归档完成 ' + barPct + '%</span>' +
        '</div>' +
        '</div>'
      );
    }

    /* MB-20: 全局导览/章节片头片尾与真伴讲保留位 */
    case 'MB-20':
    default: {
      return (
        '<div class="s-card" data-audit="box" style="height:100%;justify-content:center;padding:44px 56px;">' +
        '<div class="kicker">' + esc(DATA.courseName) + ' · ' + esc(shot.stage) + '</div>' +
        '<div style="font-size:48px;font-weight:900;margin:10px 0 24px;line-height:1.2;">' + esc(shot.screenText) + '</div>' +
        renderBeatRowsHtml(shot, activeBeat) +
        '</div>'
      );
    }
  }
}

window.__SHOT_SCENES__ = Object.create(null);

function solveCubicBezier(p1x, p1y, p2x, p2y, x) {
  const cx = clamp(x, 0, 1);
  if (cx <= 0) return 0;
  if (cx >= 1) return 1;
  const sampleX = (u) => ((3 * p1x - 3 * p2x + 1) * u + (3 * p2x - 6 * p1x)) * u * u + 3 * p1x * u;
  const sampleDX = (u) => (3 * (3 * p1x - 3 * p2x + 1) * u + 2 * (3 * p2x - 6 * p1x)) * u + 3 * p1x;
  const sampleY = (u) => ((3 * p1y - 3 * p2y + 1) * u + (3 * p2y - 6 * p1y)) * u * u + 3 * p1y * u;
  let u = cx;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - cx;
    if (Math.abs(err) < 1e-5) break;
    const dx = sampleDX(u);
    if (Math.abs(dx) < 1e-6) break;
    u = clamp(u - err / dx, 0, 1);
  }
  return clamp(sampleY(u), 0, 1);
}

const SCENE_MATH = {
  clamp,
  lerp: (a, b, t) => a + (b - a) * clamp(t, 0, 1),
  easeOut: easeOutCubic,
  easeInOut,
  /** video-direction 大D经典慢起慢停：cubic-bezier(0.45, 0, 0.55, 1) */
  easeD: (t) => solveCubicBezier(0.45, 0, 0.55, 1, t),
  /** 干脆利落机械落位曲线 */
  easeExpoOut: (t) => {
    const x = clamp(t, 0, 1);
    return x >= 1 ? 1 : 1 - Math.pow(2, -10 * x);
  },
  bezier: solveCubicBezier,
  spring: (t) => {
    const x = clamp(t, 0, 1);
    if (x === 0 || x === 1) return x;
    return 1 - Math.pow(2, -9 * x) * Math.cos(x * Math.PI * 2.2);
  },
  seg: (t, startSec, endSec) => clamp((t - startSec) / Math.max(0.001, endSec - startSec), 0, 1),
  dash: (len, p) => Number((len * (1 - clamp(p, 0, 1))).toFixed(1)),
  counter: (from, to, p, decimals = 0) => (from + (to - from) * clamp(p, 0, 1)).toFixed(decimals),
  /** 数值求导：返回某确定性函数 fn(t) 在时刻 t 的瞬时速率（用于驱动 180° 快门动态模糊） */
  deriv: (fn, t, dt = 0.015) => (fn(t + dt) - fn(t - dt)) / (2 * dt),
  /** 按 180° 快门角度换算沿运动方向的模糊半径（像素）：静止时严格为 0 保持锐利 */
  blurStd: (velPxPerSec, shutterDeg = 180, fps = 30, maxStd = 22) => {
    const streak = Math.abs(velPxPerSec) * (shutterDeg / 360) / fps;
    if (streak < 1.2) return 0;
    return Number(clamp(streak * 0.36, 0, maxStd).toFixed(2));
  },
  /** 生成沿运动方向的 SVG 非对称高斯动态模糊滤镜定义 */
  blurFilterDef: (id, vxPxPerSec, vyPxPerSec, shutterDeg = 180, maxStd = 20) => {
    const bx = SCENE_MATH.blurStd(vxPxPerSec, shutterDeg, 30, maxStd);
    const by = SCENE_MATH.blurStd(vyPxPerSec, shutterDeg, 30, maxStd);
    if (bx <= 0.05 && by <= 0.05) return '';
    return '<filter id="' + esc(id) + '" x="-15%" y="-15%" width="130%" height="130%"><feGaussianBlur in="SourceGraphic" stdDeviation="' + bx + ' ' + by + '" /></filter>';
  },
  /**
   * video-direction 加油机式机械数字轮（等宽不抖、低位进位才带动高位、隐藏无效前导零、小数点与单位钉死基线）
   */
  odometer: (value, opts) => {
    const o = opts || {};
    const decimals = Math.max(0, Number(o.decimals) || 0);
    const minIntDigits = Math.max(1, Number(o.minIntDigits) || 1);
    const hideLeadingZeros = o.hideLeadingZeros !== false;
    const fontSize = Number(o.fontSize) || 96;
    const unitSize = Number(o.unitSize) || Math.round(fontSize * 0.50);
    const color = o.color || '#F4F2ED';
    const unitColor = o.unitColor || '#8E99A6';
    const unit = o.unit || '';
    const prefix = o.prefix || '';
    const velocity = Math.abs(Number(o.velocity) || 0);
    const glow = o.glow ? ('text-shadow:0 0 26px ' + o.glow + ';') : '';

    const scale = Math.pow(10, decimals);
    const safeVal = Math.max(0, Number(value) || 0);
    const scaled = safeVal * scale;
    const intFloor = Math.floor(scaled);
    const frac = scaled - intFloor; // [0, 1)

    const naturalIntDigits = Math.max(1, String(Math.floor(safeVal)).length);
    const shownIntDigits = hideLeadingZeros ? naturalIntDigits : Math.max(minIntDigits, naturalIntDigits);
    const totalDigits = shownIntDigits + decimals;

    const digitEls = [];
    for (let place = totalDigits - 1; place >= 0; place--) {
      if (decimals > 0 && place === decimals - 1) {
        digitEls.push('<span class="c-odo-static">.</span>');
      }
      const p10 = Math.pow(10, place);
      const digitVal = Math.floor(intFloor / p10) % 10;
      const lowerRemainder = (scaled % p10) / p10; // [0, 1)
      // 仅在运动中（velocity > 0.25）展示真实机械进位平滑滚动；停稳时立刻干脆锁定精确整数位，绝不半截露字
      let roll = 0;
      if (velocity > 0.25) {
        if (place === 0) {
          roll = frac;
        } else if (lowerRemainder > 0.82) {
          roll = solveCubicBezier(0.45, 0, 0.55, 1, (lowerRemainder - 0.82) / 0.18);
        }
      }
      const pos = digitVal + roll;
      const yEm = (-pos * 1.12).toFixed(4);
      digitEls.push(
        '<span class="c-odo-win">' +
        '<span class="c-odo-col" style="transform:translateY(' + yEm + 'em);">' +
        '<span>0</span><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span><span>9</span><span>0</span>' +
        '</span></span>'
      );
    }
    const unitPadBottom = Math.round(fontSize * 0.10);
    return (
      '<span class="c-odo" style="font-size:' + fontSize + 'px;font-weight:600;color:' + color + ';' + glow + '">' +
      (prefix ? '<span class="c-odo-static" style="margin-right:0.08em;">' + esc(prefix) + '</span>' : '') +
      digitEls.join('') +
      (unit ? '<span class="c-odo-static" style="font-size:' + unitSize + 'px;font-weight:500;color:' + unitColor + ';margin-left:0.20em;padding-bottom:' + unitPadBottom + 'px;line-height:1;">' + esc(unit) + '</span>' : '') +
      '</span>'
    );
  },
  /** 单一真源曲线采样器：曲线路径与跟踪圆点永远由同一数学函数计算，保证 0px 脱轨 */
  sampleCurve: (fn, xMin, xMax, px0, px1, py0, py1, yMin, yMax, steps = 60) => {
    const mapX = (xv) => px0 + ((clamp(xv, xMin, xMax) - xMin) / Math.max(1e-6, xMax - xMin)) * (px1 - px0);
    const mapY = (yv) => py1 - ((clamp(yv, yMin, yMax) - yMin) / Math.max(1e-6, yMax - yMin)) * (py1 - py0);
    const parts = [];
    for (let i = 0; i <= steps; i++) {
      const xv = xMin + (i / steps) * (xMax - xMin);
      const yv = fn(xv);
      parts.push((i === 0 ? 'M' : 'L') + mapX(xv).toFixed(1) + ',' + mapY(yv).toFixed(1));
    }
    return {
      d: parts.join(' '),
      mapX,
      mapY,
      pointAt: (xv) => {
        const yv = fn(xv);
        return { x: Number(mapX(xv).toFixed(1)), y: Number(mapY(yv).toFixed(1)), val: yv };
      }
    };
  }
};

function applyThemeOverride(themeName) {
  if (!themeName) return;
  const map = {
    light: 'theme-light',
    dark: 'theme-dark is-dark',
    chalkboard: 'theme-chalkboard is-dark',
    whiteboard: 'theme-whiteboard',
    sketchnote: 'theme-sketchnote',
    blueprint: 'theme-blueprint is-dark'
  };
  if (map[themeName]) rootEl.className = map[themeName];
}

window.__renderAt = function(globalSec) {
  const t = clamp(Number(globalSec) || 0, 0, Math.max(0.001, DATA.totalDurationSec - 0.001));
  let shot = DATA.shots[DATA.shots.length - 1];
  for (let i = 0; i < DATA.shots.length; i++) {
    if (t >= DATA.shots[i].startSec && t < DATA.shots[i].endSec) {
      shot = DATA.shots[i];
      break;
    }
  }
  const realLocalSec = clamp(t - shot.startSec, 0, shot.durationSec);
  // 先音后画时间映射：真实成片按 voiceDur + 0.42s 呼吸收紧，场景编排时间轴按进度等比映射到 plannedDurationSec，
  // 保证口播收尾的同时所有画面动作精准定格，既无截断也无尾部死静！
  const p = clamp(realLocalSec / Math.max(0.001, shot.durationSec), 0, 1);
  const voiceFinishRatio = shot.voiceDurationSec > 0
    ? clamp((shot.voiceDurationSec + 0.14) / Math.max(0.001, shot.durationSec), 0.75, 0.99)
    : 1;
  // 让编排动作在口播尾音落定处走到 100%，最后 ~0.4s 呼吸期保持完美定格
  const choreoP = clamp(p / voiceFinishRatio, 0, 1);
  const mappedT = choreoP * (shot.plannedDurationSec || shot.durationSec);
  const activeBeat = getActiveBeatIndex(shot, mappedT);
  const dark = isDarkTheme(shot);
  applyTheme(shot);

  progressEl.style.width = ((t / Math.max(0.1, DATA.totalDurationSec)) * 100).toFixed(2) + '%';
  coursePillEl.textContent = '《' + DATA.courseName + '》' + (DATA.unitName ? (' · ' + DATA.unitName) : '');
  stageBadgeEl.textContent = shot.stage;
  headlineEl.textContent = shot.screenText;
  headlineEl.style.fontSize = shot.screenText.length > 26 ? '30px' : '36px';

  const customFn = window.__SHOT_SCENES__ && typeof window.__SHOT_SCENES__[shot.shotId] === 'function'
    ? window.__SHOT_SCENES__[shot.shotId]
    : null;

  navPillsEl.innerHTML =
    DATA.stageNames
      .map((st) => '<div class="nav-pill' + (st === shot.stage ? ' active' : '') + '">' + esc(st) + '</div>')
      .join('') +
    '<div class="shot-tag">' + esc(shot.shotId) + (customFn ? ' · 定制场景' : (' · ' + esc(shot.blockId))) + '</div>';

  if (customFn) {
    const ctx = {
      t: mappedT,
      dur: shot.plannedDurationSec || shot.durationSec,
      p: choreoP,
      realT: realLocalSec,
      realDur: shot.durationSec,
      voiceDur: shot.voiceDurationSec || 0,
      plannedDur: shot.plannedDurationSec || shot.durationSec,
      globalT: t,
      globalP: clamp(t / Math.max(0.1, DATA.totalDurationSec), 0, 1),
      width: 1792,
      height: 734,
      fullWidth: DATA.width,
      fullHeight: DATA.height,
      shot,
      activeBeat,
      isDark: dark,
      colors: DATA.colors,
      media: {
        url: shot.mediaUrl || '',
        layer: shot.mediaLayer,
        isRealImage: Boolean(shot.mediaUrl && (shot.mediaLayer === 'L1_teacher_original' || shot.mediaLayer === 'L2_seedream_generated'))
      },
      math: SCENE_MATH,
      esc
    };
    const out = customFn(ctx);
    if (out && typeof out === 'object' && typeof out.html === 'string') {
      if (out.theme) applyThemeOverride(out.theme);
      if (out.fullBleed) {
        rootEl.classList.add('cinema-fullbleed');
        if (out.subtitleTheme === 'light') rootEl.classList.add('cinema-sub-light');
      }
      if (out.headline) headlineEl.textContent = out.headline;
      stageHostEl.innerHTML = out.html;
    } else {
      stageHostEl.innerHTML = String(out || '');
    }
  } else {
    stageHostEl.innerHTML = renderBlock(shot, mappedT, activeBeat, dark);
  }

  // 底部字幕安全带更新（严格锚定真实音频时间 realLocalSec）
  const cues = shot.subtitles || [];
  let subText = '';
  for (let i = 0; i < cues.length; i++) {
    if (realLocalSec >= cues[i].start && realLocalSec <= cues[i].end) {
      subText = cues[i].text;
      break;
    }
  }
  if (!subText && cues.length > 0) {
    subText = realLocalSec < cues[0].start ? cues[0].text : cues[cues.length - 1].text;
  }
  if (subText) {
    subtitlePillEl.style.display = 'inline-block';
    subtitlePillEl.textContent = subText;
  } else {
    subtitlePillEl.style.display = 'none';
  }

  return {
    shotId: shot.shotId,
    blockId: shot.blockId,
    localSec: Number(realLocalSec.toFixed(3)),
    activeBeat
  };
};

/**
 * 渲染前 DOM 框体防碰撞与出界自检：扫描所有 data-audit="box" 框体，
 * 拦截超出 1920×1080 画布或任意两个非父子框体发生实质重叠的版面缺陷。
 */
window.__auditBoxes = function() {
  const issues = [];
  const els = Array.from(document.querySelectorAll('[data-audit="box"]')).filter((el) => {
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  });

  const rects = els.map((el) => ({
    el,
    label: (el.id || el.className || el.tagName).toString().slice(0, 36),
    r: el.getBoundingClientRect()
  }));

  for (const item of rects) {
    const r = item.r;
    if (r.left < -2 || r.top < -2 || r.right > DATA.width + 2 || r.bottom > DATA.height + 2) {
      issues.push({
        kind: 'OUT_OF_BOUNDS',
        detail: item.label + ' [' + Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.right) + ',' + Math.round(r.bottom) + ']'
      });
    }
  }

  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ix = Math.max(0, Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left));
      const iy = Math.max(0, Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top));
      if (ix > 8 && iy > 8) {
        issues.push({
          kind: 'OVERLAP',
          detail: a.label + ' <-> ' + b.label + ' (' + Math.round(ix) + 'x' + Math.round(iy) + 'px)'
        });
      }
    }
  }
  return issues;
};

</script>
${Object.entries(customSceneScripts)
  .map(
    ([shotId, entry]) =>
      `<script data-custom-scene="${escHtml(shotId)}">\n// scene: ${entry.file.replace(/<\/script/gi, '<\\/script')}\n${entry.code.replace(/<\/script/gi, '<\\/script')}\n</script>`
  )
  .join('\n')}
<script>
window.__renderAt(0);
window.__MICROCOURSE_READY__ = true;
</script>
</body>
</html>`;
}
