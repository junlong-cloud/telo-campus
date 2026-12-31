export interface PendingVideoCommentItem {
  id: string;
  annotationId?: string;
  projectId: string;
  fileId: string;
  fileName: string;
  startSec: number;
  endSec?: number;
  shotId?: string;
  sceneFile?: string;
  comment: string;
  frameRelPath?: string;
  framePreviewUrl?: string;
  regionBox?: { x: number; y: number; w: number; h: number };
  durationSec?: number;
  videoWidth?: number;
  videoHeight?: number;
}

export function formatVideoTime(sec: number, showTenths = true): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  if (showTenths) {
    const whole = Math.floor(rem);
    const tenths = Math.floor((rem - whole) * 10 + 1e-6);
    if (tenths >= 10) {
      return `${mins}:${String(whole + 1).padStart(2, '0')}.0`;
    }
    return `${mins}:${String(whole).padStart(2, '0')}.${tenths}`;
  }
  return `${mins}:${String(Math.floor(rem)).padStart(2, '0')}`;
}

export function isRangeComment(item: { startSec: number; endSec?: number }): boolean {
  return typeof item.endSec === 'number' && Number.isFinite(item.endSec) && item.endSec - item.startSec >= 0.15;
}

export function formatVideoCommentAnchorLabel(item: {
  startSec: number;
  endSec?: number;
  shotId?: string;
}): string {
  const rangePart = isRangeComment(item)
    ? `${formatVideoTime(item.startSec)}–${formatVideoTime(item.endSec!)} · ${(item.endSec! - item.startSec).toFixed(1)} 秒`
    : `${formatVideoTime(item.startSec)} · 时间点`;
  return item.shotId ? `${rangePart} · ${item.shotId}` : rangePart;
}

/**
 * 将视频选段评论列表编译为高精度的单镜局部修改指令：
 * - 精准标注时间点/时间段、自动匹配镜头 ID、暂停帧图片路径与可选画框坐标
 * - 要求 Agent 仅改涉及镜头的 scenes/<shotId>.js 并调用 render_microcourse(shotIds=[...]) 复用缓存秒级重渲
 */
export function compileVideoCommentsPrompt(
  items: PendingVideoCommentItem[],
  extraUserNote?: string
): string {
  if (!items.length) return (extraUserNote || '').trim();

  const byFile = new Map<string, PendingVideoCommentItem[]>();
  for (const item of items) {
    const list = byFile.get(item.fileName) || [];
    list.push(item);
    byFile.set(item.fileName, list);
  }

  const lines: string[] = [];
  const cleanNote = (extraUserNote || '').trim();
  if (cleanNote) {
    lines.push(cleanNote, '');
  }

  const shotIds = Array.from(new Set(items.map((x) => x.shotId).filter(Boolean) as string[]));
  lines.push(
    `请按以下 ${items.length} 条视频审片评论做局部修改（只改评论涉及的镜头或时间段，保持其余镜头原样并复用分段缓存）：`
  );

  let idx = 1;
  for (const [fileName, list] of byFile.entries()) {
    const first = list[0]!;
    const metaParts: string[] = [];
    if (first.durationSec && first.durationSec > 0) metaParts.push(`时长 ${formatVideoTime(first.durationSec)}`);
    if (first.videoWidth && first.videoHeight) metaParts.push(`分辨率 ${first.videoWidth}×${first.videoHeight}`);
    lines.push(`\n【视频文件：${fileName}${metaParts.length ? `（${metaParts.join('，')}）` : ''}】`);

    for (const item of list) {
      const tag = `C${idx++}`;
      const anchorStr = formatVideoCommentAnchorLabel(item);
      const extras: string[] = [];
      if (item.sceneFile) extras.push(`对应场景文件：${item.sceneFile}`);
      if (item.regionBox) {
        const b = item.regionBox;
        extras.push(
          `画面框选区域：x=${Math.round(b.x * 100)}%, y=${Math.round(b.y * 100)}%, w=${Math.round(b.w * 100)}%, h=${Math.round(b.h * 100)}%`
        );
      }
      if (item.frameRelPath) extras.push(`暂停帧参考图：${item.frameRelPath}`);
      lines.push(`[${tag}] ${anchorStr}`);
      lines.push(`修改意见：${item.comment}`);
      if (extras.length > 0) {
        lines.push(`定位信息：${extras.join('；')}`);
      }
    }
  }

  lines.push('');
  if (shotIds.length > 0) {
    lines.push(
      `执行要求：仅修改涉及镜头（${shotIds.join('、')}）对应的场景代码，调用 render_microcourse 复用未改动镜头缓存重渲成片，并目检修改后的关键帧确认无遮挡、无变形后交付。`
    );
  } else {
    lines.push(
      '执行要求：先定位评论对应镜头场景文件，仅修改涉及片段并调用 render_microcourse 复用分段缓存重渲，核验关键帧无遮挡后汇报改动点。'
    );
  }
  return lines.join('\n');
}
