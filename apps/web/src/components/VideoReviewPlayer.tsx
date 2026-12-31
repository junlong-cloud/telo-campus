import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FileAnnotationDTO,
  ProjectMediaMetaResponse,
  VideoShotSegmentDTO
} from '@teachcub/shared';
import {
  Download,
  ExternalLink,
  MessageSquare,
  Pause,
  Play,
  Scissors,
  Square,
  Trash2,
  X
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import {
  formatVideoTime,
  isRangeComment,
  type PendingVideoCommentItem
} from '../utils/videoComments';

interface VideoReviewPlayerProps {
  projectId: string;
  fileId: string;
  fileName: string;
  rawUrl: string;
  compact?: boolean;
  hideDownload?: boolean;
  hideToolbar?: boolean;
  reviewOpen?: boolean;
  onReviewOpenChange?: (open: boolean) => void;
  annotations?: FileAnnotationDTO[];
  onAnnotationCreated?: (annotation: FileAnnotationDTO) => void;
  onDeleteAnnotation?: (annotation: FileAnnotationDTO) => void;
  onAddVideoComment?: (item: PendingVideoCommentItem) => void;
  onOpenNative?: () => void;
  onToast?: (msg: string, isError?: boolean) => void;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5];

function buildFallbackWaveform(count = 160): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const v = 0.22 + 0.56 * Math.abs(Math.sin(i * 0.37) * Math.cos(i * 0.13));
    out.push(Number(v.toFixed(3)));
  }
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function findShotForTime(segments: VideoShotSegmentDTO[], sec: number): VideoShotSegmentDTO | undefined {
  if (!segments.length) return undefined;
  return (
    segments.find((s) => sec >= s.startSec - 0.05 && sec <= s.endSec + 0.05) ||
    segments[segments.length - 1]
  );
}

export const VideoReviewPlayer: React.FC<VideoReviewPlayerProps> = ({
  projectId,
  fileId,
  fileName,
  rawUrl,
  compact = false,
  hideDownload = false,
  hideToolbar = false,
  reviewOpen: controlledReviewOpen,
  onReviewOpenChange,
  annotations = [],
  onAnnotationCreated,
  onDeleteAnnotation,
  onAddVideoComment,
  onOpenNative,
  onToast
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const videoFrameRef = useRef<HTMLDivElement | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement | null>(null);

  const [meta, setMeta] = useState<ProjectMediaMetaResponse | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [duration, setDuration] = useState<number>(0);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);

  // 点击「选段评论」图标后展开音轨选段评论模式（支持外部受控且严格幂等，绝不因闭包误关）
  const [internalReviewOpen, setInternalReviewOpen] = useState<boolean>(false);
  const reviewOpen = controlledReviewOpen !== undefined ? controlledReviewOpen : internalReviewOpen;
  const setReviewOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const target = typeof next === 'function' ? next(reviewOpen) : next;
      if (controlledReviewOpen !== undefined) {
        onReviewOpenChange?.(target);
      } else {
        setInternalReviewOpen(target);
      }
    },
    [controlledReviewOpen, onReviewOpenChange, reviewOpen]
  );

  // 关闭选段模式时顺手收起评论输入弹窗与框选态
  useEffect(() => {
    if (!reviewOpen) {
      setComposerOpen(false);
      setBoxSelectMode(false);
    }
  }, [reviewOpen]);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [loopSelection, setLoopSelection] = useState<boolean>(false);

  // 音轨拖拽状态（新建选段 / 拖动左把手 / 拖动右把手）
  const dragStateRef = useRef<{
    mode: 'new' | 'left' | 'right';
    anchorSec: number;
    startClientX: number;
    moved: boolean;
  } | null>(null);

  // 浮动评论输入弹窗
  const [composerOpen, setComposerOpen] = useState<boolean>(false);
  const [commentDraft, setCommentDraft] = useState<string>('');
  const [capturedFrameUrl, setCapturedFrameUrl] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // 可选画面空间框选（在暂停帧上精准圈出修改位置）
  const [boxSelectMode, setBoxSelectMode] = useState<boolean>(false);
  const [regionBox, setRegionBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [drawingBox, setDrawingBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  const videoAnnotations = useMemo(
    () =>
      annotations.filter(
        (a) => a.fileId === fileId && a.mode === 'video_time' && typeof a.anchor.startSec === 'number'
      ),
    [annotations, fileId]
  );

  // 切换文件时重置并拉取后端波形与分镜区间
  useEffect(() => {
    setMeta(null);
    setNaturalSize(null);
    setDuration(0);
    setCurrentTime(0);
    setIsPlaying(false);
    setSelection(null);
    setLoopSelection(false);
    setComposerOpen(false);
    setCommentDraft('');
    setCapturedFrameUrl(null);
    setBoxSelectMode(false);
    setRegionBox(null);
    setDrawingBox(null);

    if (!projectId || !fileId) return;
    let cancelled = false;
    void api
      .getProjectMediaMeta(projectId, fileId)
      .then((res) => {
        if (cancelled) return;
        setMeta(res);
        if (res.durationSec > 0) setDuration((prev) => (prev > 0 ? prev : res.durationSec));
        if (res.width > 0 && res.height > 0) {
          setNaturalSize((prev) => prev || { w: res.width, h: res.height });
        }
      })
      .catch(() => {
        // 忽略波形提取失败，视频播放与默认波形依然正常可用
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, fileId]);

  const peaks = useMemo(() => {
    if (meta && meta.peaks && meta.peaks.length >= 20) return meta.peaks;
    return buildFallbackWaveform(160);
  }, [meta]);

  const effectiveDuration = Math.max(0.1, duration || meta?.durationSec || 0.1);

  const seekTo = useCallback(
    (sec: number) => {
      const target = clamp(sec, 0, effectiveDuration);
      setCurrentTime(target);
      const vid = videoRef.current;
      if (vid && Number.isFinite(target)) {
        try {
          vid.currentTime = target;
        } catch {
          // ignore before metadata
        }
      }
    },
    [effectiveDuration]
  );

  const togglePlay = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      if (selection && (vid.currentTime < selection.start || vid.currentTime >= selection.end - 0.04)) {
        vid.currentTime = selection.start;
      }
      void vid.play().catch(() => {});
    } else {
      vid.pause();
    }
  }, [selection]);

  const cycleSpeed = () => {
    const idx = SPEED_OPTIONS.indexOf(playbackRate);
    const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length]!;
    setPlaybackRate(next);
    if (videoRef.current) videoRef.current.playbackRate = next;
  };

  // 选段循环播放监听
  const handleTimeUpdate = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const t = vid.currentTime;
    if (loopSelection && selection && selection.end - selection.start >= 0.2) {
      if (t >= selection.end - 0.03) {
        vid.currentTime = selection.start;
        setCurrentTime(selection.start);
        return;
      }
    }
    setCurrentTime(t);
  };

  // 从当前暂停的 <video> 精确截取一帧 JPEG（保持原比例、限制尺寸<=640px、体积小）
  const captureCurrentFrame = useCallback((): string | null => {
    const vid = videoRef.current;
    if (!vid || !vid.videoWidth || !vid.videoHeight) return null;
    try {
      const maxW = 640;
      const scale = Math.min(1, maxW / vid.videoWidth);
      const cw = Math.max(16, Math.round(vid.videoWidth * scale));
      const ch = Math.max(16, Math.round(vid.videoHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(vid, 0, 0, cw, ch);
      return canvas.toDataURL('image/jpeg', 0.82);
    } catch {
      return null;
    }
  }, []);

  const openCommentPopover = useCallback(() => {
    const vid = videoRef.current;
    if (vid && !vid.paused) vid.pause();
    setReviewOpen(true);
    setCapturedFrameUrl(captureCurrentFrame());
    setComposerOpen(true);
    requestAnimationFrame(() => commentInputRef.current?.focus());
  }, [captureCurrentFrame, setReviewOpen]);

  // 波形轨道坐标换算（秒）
  const clientXToSec = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el) return 0;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      return Number((ratio * effectiveDuration).toFixed(2));
    },
    [effectiveDuration]
  );

  // 波形鼠标按下：单击定位时间点，按住拖动即选段
  const handleTrackMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // 点击已有评论钉子或浮动评论按钮时不抢事件
    const targetEl = e.target as HTMLElement;
    if (targetEl.closest('.vrp-pin-btn') || targetEl.closest('.vrp-sel-float-btn')) return;

    e.preventDefault();
    const sec = clientXToSec(e.clientX);
    const vid = videoRef.current;
    if (vid && !vid.paused) vid.pause();

    if (targetEl.closest('.vrp-handle-left') && selection) {
      dragStateRef.current = { mode: 'left', anchorSec: selection.end, startClientX: e.clientX, moved: true };
      return;
    }
    if (targetEl.closest('.vrp-handle-right') && selection) {
      dragStateRef.current = { mode: 'right', anchorSec: selection.start, startClientX: e.clientX, moved: true };
      return;
    }

    dragStateRef.current = { mode: 'new', anchorSec: sec, startClientX: e.clientX, moved: false };
    seekTo(sec);
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const st = dragStateRef.current;
      if (!st) return;
      const curSec = clientXToSec(e.clientX);
      if (st.mode === 'new') {
        if (!st.moved && Math.abs(e.clientX - st.startClientX) >= 5) {
          st.moved = true;
        }
        if (st.moved) {
          const lo = Math.min(st.anchorSec, curSec);
          const hi = Math.max(st.anchorSec, curSec);
          setSelection({ start: lo, end: hi });
          seekTo(lo);
        }
      } else if (st.mode === 'left') {
        const lo = Math.min(st.anchorSec - 0.15, curSec);
        setSelection({ start: Math.max(0, lo), end: st.anchorSec });
        seekTo(Math.max(0, lo));
      } else if (st.mode === 'right') {
        const hi = Math.max(st.anchorSec + 0.15, curSec);
        setSelection({ start: st.anchorSec, end: Math.min(effectiveDuration, hi) });
      }
    };

    const onUp = (e: MouseEvent) => {
      const st = dragStateRef.current;
      if (!st) return;
      dragStateRef.current = null;
      if (st.mode === 'new' && !st.moved) {
        const sec = clientXToSec(e.clientX);
        setSelection(null);
        setLoopSelection(false);
        seekTo(sec);
      } else if (st.mode === 'new' && st.moved) {
        const curSec = clientXToSec(e.clientX);
        const lo = Math.min(st.anchorSec, curSec);
        const hi = Math.max(st.anchorSec, curSec);
        if (hi - lo < 0.15) {
          setSelection(null);
          seekTo(lo);
        } else {
          setSelection({ start: lo, end: hi });
          seekTo(lo);
        }
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [clientXToSec, effectiveDuration, seekTo]);

  // 暂停画面空间框选（精准对应 <video> 自身原始比例矩形）
  const getNormalizedVideoPoint = (e: React.MouseEvent): { x: number; y: number } | null => {
    const el = videoFrameRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Number(clamp((e.clientX - rect.left) / rect.width, 0, 1).toFixed(4)),
      y: Number(clamp((e.clientY - rect.top) / rect.height, 0, 1).toFixed(4))
    };
  };

  const handleVideoMouseDown = (e: React.MouseEvent) => {
    if (!boxSelectMode) return;
    e.preventDefault();
    const pt = getNormalizedVideoPoint(e);
    if (!pt) return;
    setDrawingBox({ x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y });
  };

  const handleVideoMouseMove = (e: React.MouseEvent) => {
    if (!boxSelectMode || !drawingBox) return;
    const pt = getNormalizedVideoPoint(e);
    if (!pt) return;
    setDrawingBox((prev) => (prev ? { ...prev, x1: pt.x, y1: pt.y } : null));
  };

  const handleVideoMouseUp = () => {
    if (!boxSelectMode || !drawingBox) return;
    const x = Math.min(drawingBox.x0, drawingBox.x1);
    const y = Math.min(drawingBox.y0, drawingBox.y1);
    const w = Math.abs(drawingBox.x1 - drawingBox.x0);
    const h = Math.abs(drawingBox.y1 - drawingBox.y0);
    setDrawingBox(null);
    if (w >= 0.02 && h >= 0.02) {
      setRegionBox({
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        w: Number(w.toFixed(4)),
        h: Number(h.toFixed(4))
      });
      setBoxSelectMode(false);
      if (!composerOpen) openCommentPopover();
    }
  };

  const handleSubmitComment = async () => {
    const text = commentDraft.trim();
    if (!text || submitting) return;
    setSubmitting(true);

    const startSec = Number((selection ? selection.start : currentTime).toFixed(2));
    const endSec =
      selection && selection.end - selection.start >= 0.15
        ? Number(selection.end.toFixed(2))
        : undefined;
    const matchedShot = findShotForTime(meta?.shotSegments || [], startSec);
    const frameDataUrl = capturedFrameUrl || captureCurrentFrame() || undefined;

    let frameRelPath: string | undefined;
    let savedAnnotationId: string | undefined;

    try {
      // 1. 隐形沉淀三库（反面审美样本 + 返工流水账 + 暂停帧落盘）
      if (projectId && fileId) {
        const fb = await api
          .submitVideoReviewFeedback(projectId, fileId, {
            kind: 'revision_comment',
            startSec,
            endSec,
            shotId: matchedShot?.shotId,
            comment: text,
            frameDataUrl,
            regionBox: regionBox || undefined
          })
          .catch(() => null);
        frameRelPath = fb?.frameRelPath;

        // 2. 持久化到项目文件批注表（音轨上永久留钉子）
        const created = await api
          .createFileAnnotation(projectId, fileId, {
            mode: 'video_time',
            anchor: {
              startSec,
              ...(endSec !== undefined ? { endSec } : {}),
              ...(matchedShot?.shotId ? { shotId: matchedShot.shotId } : {}),
              ...(frameRelPath ? { frameRelPath } : {}),
              ...(regionBox ? regionBox : {})
            },
            comment: text
          })
          .catch(() => null);
        if (created?.annotation) {
          savedAnnotationId = created.annotation.id;
          onAnnotationCreated?.(created.annotation);
        }
      }

      // 3. 推入聊天输入框上方的视频评论待发栏（类似 Mira 对话框评论胶囊）
      const item: PendingVideoCommentItem = {
        id: savedAnnotationId || `vc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        annotationId: savedAnnotationId,
        projectId,
        fileId,
        fileName,
        startSec,
        endSec,
        shotId: matchedShot?.shotId,
        sceneFile: matchedShot?.sceneFile,
        comment: text,
        frameRelPath,
        framePreviewUrl: frameDataUrl,
        regionBox: regionBox || undefined,
        durationSec: effectiveDuration,
        videoWidth: naturalSize?.w || meta?.width,
        videoHeight: naturalSize?.h || meta?.height
      };
      onAddVideoComment?.(item);

      setComposerOpen(false);
      setCommentDraft('');
      setRegionBox(null);
      setBoxSelectMode(false);
      onToast?.('已将视频评论加入对话框，可直接发送让助手修改');
    } catch (err) {
      onToast?.(err instanceof ApiError ? err.message : '提交视频评论失败', true);
    } finally {
      setSubmitting(false);
    }
  };

  // 时间轴刻度生成（每 5 秒或 10 秒一个大刻度）
  const rulerTicks = useMemo(() => {
    const step = effectiveDuration <= 30 ? 5 : effectiveDuration <= 90 ? 5 : effectiveDuration <= 240 ? 15 : 30;
    const ticks: number[] = [];
    for (let s = 0; s <= effectiveDuration - 0.5; s += step) {
      ticks.push(s);
    }
    return ticks;
  }, [effectiveDuration]);

  const playheadPct = clamp((currentTime / effectiveDuration) * 100, 0, 100);
  const selLeftPct = selection ? clamp((selection.start / effectiveDuration) * 100, 0, 100) : 0;
  const selWidthPct = selection
    ? clamp(((selection.end - selection.start) / effectiveDuration) * 100, 0.4, 100 - selLeftPct)
    : 0;
  const hasRange = Boolean(selection && selection.end - selection.start >= 0.15);

  const commentTargetLabel = hasRange && selection
    ? `${formatVideoTime(selection.start)}–${formatVideoTime(selection.end)} · ${(selection.end - selection.start).toFixed(1)} 秒`
    : `${formatVideoTime(currentTime)} · 时间点`;

  return (
    <div className={`ufp-root vrp-root ${compact ? 'is-compact' : ''}`} data-testid="video-review-player">
      {/* 仅在未被父级工具栏接管时显示内建副工具条 */}
      {!hideToolbar && (
        <div className="ufp-subbar vrp-toolbar">
          <div className="ufp-subbar-left">
            <span className="vrp-meta-pill">
              {naturalSize ? `${naturalSize.w}×${naturalSize.h}` : '视频'}
              {duration > 0 ? ` · ${formatVideoTime(duration)}` : ''}
            </span>
          </div>
          <div className="ufp-subbar-right">
            <button
              type="button"
              className={`icon-btn vrp-icon-toggle ${reviewOpen ? 'is-active' : ''}`}
              data-testid="video-segment-review-toggle"
              data-tooltip="选段评论"
              title="选段评论"
              aria-label="选段评论"
              aria-pressed={reviewOpen}
              onClick={() => setReviewOpen((v) => !v)}
            >
              <Scissors size={13} />
              {videoAnnotations.length > 0 && (
                <span className="vrp-count-dot" aria-hidden="true">
                  {videoAnnotations.length}
                </span>
              )}
            </button>

            {onOpenNative && (
              <button
                type="button"
                className="icon-btn vrp-icon-btn"
                onClick={onOpenNative}
                title="本机打开"
                aria-label="本机打开"
              >
                <ExternalLink size={13} />
              </button>
            )}
            {!hideDownload && (
              <a
                href={`${rawUrl}?download=1`}
                download={fileName}
                className="icon-btn vrp-icon-btn"
                title="下载视频"
                aria-label="下载视频"
              >
                <Download size={13} />
              </a>
            )}
          </div>
        </div>
      )}

      {/* 主视频舞台：严格锁定原始视频自然宽高比，绝不拉伸变形 */}
      <div className="vrp-stage">
        <div
          ref={videoFrameRef}
          className={`vrp-video-frame ${boxSelectMode ? 'is-box-selecting' : ''}`}
          onMouseDown={handleVideoMouseDown}
          onMouseMove={handleVideoMouseMove}
          onMouseUp={handleVideoMouseUp}
        >
          <video
            ref={videoRef}
            src={rawUrl}
            className="vrp-video-el"
            data-testid="video-review-element"
            playsInline
            preload="metadata"
            controls={!reviewOpen}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (v.videoWidth > 0 && v.videoHeight > 0) {
                setNaturalSize({ w: v.videoWidth, h: v.videoHeight });
              }
              if (Number.isFinite(v.duration) && v.duration > 0) {
                setDuration(v.duration);
              }
              v.playbackRate = playbackRate;
            }}
            onTimeUpdate={handleTimeUpdate}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={() => setIsPlaying(false)}
            onClick={() => {
              if (reviewOpen && !boxSelectMode) togglePlay();
            }}
          />

          {/* 画面空间框选实时预览与已选区域 */}
          {drawingBox && (
            <div
              className="vrp-box-overlay is-draft"
              style={{
                left: `${Math.min(drawingBox.x0, drawingBox.x1) * 100}%`,
                top: `${Math.min(drawingBox.y0, drawingBox.y1) * 100}%`,
                width: `${Math.abs(drawingBox.x1 - drawingBox.x0) * 100}%`,
                height: `${Math.abs(drawingBox.y1 - drawingBox.y0) * 100}%`
              }}
            />
          )}
          {regionBox && !drawingBox && (
            <div
              className="vrp-box-overlay"
              style={{
                left: `${regionBox.x * 100}%`,
                top: `${regionBox.y * 100}%`,
                width: `${regionBox.w * 100}%`,
                height: `${regionBox.h * 100}%`
              }}
            >
              <button
                type="button"
                className="vrp-box-clear"
                onClick={(ev) => {
                  ev.stopPropagation();
                  setRegionBox(null);
                }}
                title="取消画面框选"
              >
                <X size={10} />
              </button>
            </div>
          )}
          {boxSelectMode && (
            <div className="vrp-box-hint">在暂停画面上按住拖拽框出需修改的位置</div>
          )}
        </div>
      </div>

      {/* 点击「选段评论」后展开的音轨时间轴与选段评论区 */}
      {reviewOpen && (
        <div className="vrp-review-dock" data-testid="video-waveform-dock">
          {/* 时间刻度行 */}
          <div className="vrp-ruler">
            {rulerTicks.map((sec) => (
              <span
                key={sec}
                className="vrp-ruler-tick"
                style={{ left: `${clamp((sec / effectiveDuration) * 100, 0, 95)}%` }}
              >
                {formatVideoTime(sec, false)}
              </span>
            ))}
          </div>

          {/* 音频波形轨道：单击定位时间点，鼠标按住拖动即选段 */}
          <div
            ref={trackRef}
            className="vrp-waveform-track"
            data-testid="video-waveform-track"
            onMouseDown={handleTrackMouseDown}
            title="单击定位时间点，按住鼠标左右拖动选段"
          >
            {/* 波形柱 */}
            <div className="vrp-waveform-bars" aria-hidden="true">
              {peaks.map((pk, idx) => (
                <span
                  key={idx}
                  className="vrp-wave-bar"
                  style={{ height: `${Math.max(10, Math.round(pk * 84))}%` }}
                />
              ))}
            </div>

            {/* 已保存的评论标记（时间点钉子 / 选段色带） */}
            {videoAnnotations.map((ann, idx) => {
              const s = ann.anchor.startSec ?? 0;
              const e = ann.anchor.endSec;
              const left = clamp((s / effectiveDuration) * 100, 0, 99);
              const isRng = typeof e === 'number' && e - s >= 0.15;
              const w = isRng ? clamp(((e! - s) / effectiveDuration) * 100, 0.8, 100 - left) : 0;
              return (
                <React.Fragment key={ann.id}>
                  {isRng && (
                    <div
                      className={`vrp-saved-band ${ann.status === 'resolved' ? 'is-resolved' : ''}`}
                      style={{ left: `${left}%`, width: `${w}%` }}
                    />
                  )}
                  <button
                    type="button"
                    className={`vrp-pin-btn ${ann.status === 'resolved' ? 'is-resolved' : ''}`}
                    style={{ left: `${left}%` }}
                    title={`C${idx + 1} (${formatVideoTime(s)}): ${ann.comment}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      seekTo(s);
                      if (isRng && typeof e === 'number') {
                        setSelection({ start: s, end: e });
                      } else {
                        setSelection(null);
                      }
                    }}
                  >
                    <MessageSquare size={10} />
                  </button>
                </React.Fragment>
              );
            })}

            {/* 当前鼠标拖选区间 + 左右可拖动微调把手 + 悬浮「评论」按钮 */}
            {hasRange && selection && (
              <div
                className="vrp-selection-band"
                data-testid="video-selection-band"
                style={{ left: `${selLeftPct}%`, width: `${selWidthPct}%` }}
              >
                <div className="vrp-handle vrp-handle-left" title="拖动调整起点" />
                <div className="vrp-handle vrp-handle-right" title="拖动调整终点" />
                <button
                  type="button"
                  className="vrp-sel-float-btn"
                  data-testid="video-selection-comment-btn"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    openCommentPopover();
                  }}
                >
                  <MessageSquare size={12} />
                  <span>评论</span>
                </button>
              </div>
            )}

            {/* 当前播放头竖线 */}
            <div className="vrp-playhead" style={{ left: `${playheadPct}%` }} />
          </div>

          {/* 播放控制与操作条 */}
          <div className="vrp-controls-row">
            <div className="vrp-controls-left">
              <button
                type="button"
                className="vrp-play-circle"
                onClick={togglePlay}
                aria-label={isPlaying ? '暂停' : '播放'}
                title={isPlaying ? '暂停' : '播放'}
              >
                {isPlaying ? <Pause size={14} /> : <Play size={14} style={{ marginLeft: 2 }} />}
              </button>
              <span className="vrp-time-readout">
                <strong>{formatVideoTime(currentTime)}</strong> / {formatVideoTime(effectiveDuration)}
              </span>
            </div>

            <div className="vrp-controls-right">
              {hasRange && (
                <label className="vrp-loop-toggle" title="仅在选定片段内循环播放（单击音轨空白处可取消选段）">
                  <input
                    type="checkbox"
                    checked={loopSelection}
                    onChange={(e) => setLoopSelection(e.target.checked)}
                  />
                  <span className="vrp-switch-track" />
                  <span>循环这段</span>
                </label>
              )}

              <button
                type="button"
                className="btn xs vrp-speed-btn"
                onClick={cycleSpeed}
                title="点击切换播放倍速"
              >
                {playbackRate}×
              </button>

              <button
                type="button"
                className="btn xs vrp-comment-trigger"
                data-testid="video-open-comment-btn"
                onClick={openCommentPopover}
              >
                <MessageSquare size={12} />
                <span>评论</span>
              </button>
            </div>
          </div>

          {/* 选段/时间点浮动评论框（带自动截取的暂停帧缩略图与可选画面框选） */}
          {composerOpen && (
            <div className="vrp-popover" data-testid="video-comment-popover">
              <div className="vrp-popover-head">
                <div className="vrp-popover-anchor">
                  <span className="vrp-popover-bar" />
                  <span className="vrp-popover-time">{commentTargetLabel}</span>
                </div>
                <button
                  type="button"
                  className={`btn xs vrp-box-toggle ${boxSelectMode || regionBox ? 'is-active' : ''}`}
                  onClick={() => {
                    const vid = videoRef.current;
                    if (vid && !vid.paused) vid.pause();
                    setBoxSelectMode((v) => !v);
                  }}
                  title="可选：在暂停的视频画面上拖拽框出具体位置"
                >
                  <Square size={11} />
                  <span>{regionBox ? '已框选画面' : boxSelectMode ? '请在画面拖框' : '框选画面'}</span>
                </button>
              </div>

              {capturedFrameUrl && (
                <div className="vrp-popover-frame-row">
                  <img src={capturedFrameUrl} alt="当前暂停帧" className="vrp-popover-thumb" />
                  <span className="vrp-popover-frame-tip">
                    已自动抓取当前画面帧供助手对照修改
                    {regionBox
                      ? `（框选 ${Math.round(regionBox.x * 100)}%,${Math.round(regionBox.y * 100)}%）`
                      : ''}
                  </span>
                </div>
              )}

              <textarea
                ref={commentInputRef}
                className="vrp-popover-textarea"
                data-testid="video-comment-textarea"
                rows={3}
                placeholder="写评论…（例如：这一段推镜太快 / 把此处数值改大一点）"
                value={commentDraft}
                onChange={(e) => setCommentDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleSubmitComment();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setComposerOpen(false);
                    setBoxSelectMode(false);
                  }
                }}
              />

              <div className="vrp-popover-foot">
                <span className="vrp-popover-fname" title={fileName}>
                  {fileName}
                </span>
                <div className="vrp-popover-btns">
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => {
                      setComposerOpen(false);
                      setBoxSelectMode(false);
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="vrp-submit-btn"
                    data-testid="video-comment-submit-btn"
                    disabled={!commentDraft.trim() || submitting}
                    onClick={() => void handleSubmitComment()}
                  >
                    <span>加入对话</span>
                    <kbd>Ctrl ↵</kbd>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 已有视频时间轴评论快速跳转条 */}
          {videoAnnotations.length > 0 && !composerOpen && (
            <div className="vrp-saved-list">
              {videoAnnotations.map((ann, idx) => {
                const s = ann.anchor.startSec ?? 0;
                const e = ann.anchor.endSec;
                const label = isRangeComment({ startSec: s, endSec: e })
                  ? `${formatVideoTime(s)}–${formatVideoTime(e!)}`
                  : formatVideoTime(s);
                return (
                  <div key={ann.id} className={`vrp-saved-item ${ann.status === 'resolved' ? 'is-resolved' : ''}`}>
                    <button
                      type="button"
                      className="vrp-saved-jump"
                      onClick={() => {
                        seekTo(s);
                        if (isRangeComment({ startSec: s, endSec: e })) {
                          setSelection({ start: s, end: e! });
                        } else {
                          setSelection(null);
                        }
                      }}
                    >
                      <span className="vrp-saved-code">C{idx + 1}</span>
                      <span className="vrp-saved-time">{label}</span>
                      <span className="vrp-saved-text">{ann.comment}</span>
                    </button>
                    {onDeleteAnnotation && (
                      <button
                        type="button"
                        className="vrp-ghost-mini"
                        title="删除该条视频评论"
                        onClick={() => onDeleteAnnotation(ann)}
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
