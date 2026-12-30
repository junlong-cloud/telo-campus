import React, { useEffect, useRef, useState } from 'react';
import type { CollabProgressStepDTO, DelegateTraceItemDTO, ToolEventDTO } from '@teachcub/shared';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  MoreHorizontal,
  PauseCircle
} from 'lucide-react';
import { isSteerToolEvent } from './PromptQueueBar';
import { parseMessageAttachments } from '../utils/attachments';

const LIVELY_WORKING_PHRASES: readonly string[] = [
  '脑筋高速运转中，马上给你端上来…',
  '正在翻材料理头绪，好饭不怕晚…',
  '别急，正在把细节和数字掰扯清楚…',
  '一步步稳扎稳打推进中，喝口水等我一下…',
  '正在逐项核对，绝不糊弄交差…',
  '正在打磨结构和排版，快出锅啦…',
  '正在做最后一遍复查，马上就好…'
];

export function formatWorkingElapsed(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function getActiveWorkingActionLabel(
  toolEvents: ToolEventDTO[],
  delegates?: DelegateTraceItemDTO[]
): string | null {
  if (delegates && delegates.length > 0) {
    const runningDelegate = [...delegates].reverse().find((d) => d.status === 'running');
    if (runningDelegate) {
      const step = (runningDelegate.currentStep || '').trim();
      const raw = step ? `${runningDelegate.botName} · ${step}` : `${runningDelegate.botName} 处理中`;
      return raw.length > 36 ? `${raw.slice(0, 35)}…` : raw;
    }
  }
  const runningTool = [...toolEvents]
    .reverse()
    .find((ev) => !isSteerToolEvent(ev) && ev.status === 'running');
  if (runningTool) {
    const summary = (runningTool.summary || runningTool.toolName || '').trim();
    if (summary) {
      return summary.length > 36 ? `${summary.slice(0, 35)}…` : summary;
    }
  }
  return null;
}

/**
 * Derives compact multi-bot / phased progress steps from live delegation traces
 * and/or task checklist tool events for the composer-docked progress bar & popover.
 */
export function buildCollabProgressSteps(
  toolEvents: ToolEventDTO[],
  delegates?: DelegateTraceItemDTO[]
): CollabProgressStepDTO[] {
  const steps: CollabProgressStepDTO[] = [];

  if (delegates && delegates.length > 0) {
    for (let i = 0; i < delegates.length; i += 1) {
      const d = delegates[i]!;
      const status: CollabProgressStepDTO['status'] =
        d.status === 'done' ? 'done' : d.status === 'error' ? 'failed' : 'running';
      const titlePart = (d.taskTitle || '').trim();
      const label =
        titlePart && titlePart !== d.botName
          ? `${d.botName} · ${titlePart}`.slice(0, 48)
          : d.botName;
      const detail =
        d.status === 'running'
          ? d.currentStep || d.task
          : d.status === 'error'
            ? d.error || d.summary || '执行遇到异常'
            : d.compactSummary || d.summary;
      steps.push({
        id: d.stepId || d.runId || `del-${i}`,
        label,
        detail: detail && detail.trim() !== titlePart ? detail.trim().slice(0, 72) : undefined,
        status,
        durationMs: d.durationMs,
        stepId: d.stepId,
        retryable: d.retryable
      });
    }
  }

  // Inspect the latest manage_task_checklist output for staged progress items
  const latestChecklist = [...(toolEvents || [])]
    .reverse()
    .find((ev) => ev.toolName === 'manage_task_checklist' && ev.resultPreview);
  if (latestChecklist && latestChecklist.resultPreview) {
    const checklistSteps: CollabProgressStepDTO[] = [];
    const lines = latestChecklist.resultPreview.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!.trim();
      const m = /^(?:[-*•]\s*)?\[(x|X|✓|✔|~|>|!|\s)\]\s+(.+)$/.exec(line);
      if (!m || !m[2]) continue;
      const mark = m[1]!;
      const label = m[2].trim().slice(0, 48);
      const status: CollabProgressStepDTO['status'] =
        mark === 'x' || mark === 'X' || mark === '✓' || mark === '✔'
          ? 'done'
          : mark === '~' || mark === '>'
            ? 'running'
            : mark === '!'
              ? 'failed'
              : 'pending';
      checklistSteps.push({
        id: `chk-${idx}`,
        label,
        status
      });
    }
    if (checklistSteps.length > 0 && steps.length === 0) {
      return checklistSteps.slice(0, 12);
    }
    if (checklistSteps.length > 0 && steps.length > 0) {
      const pendingPhases = checklistSteps.filter((c) => c.status === 'pending').slice(0, 4);
      for (const p of pendingPhases) {
        if (!steps.some((s) => s.label === p.label)) {
          steps.push(p);
        }
      }
    }
  }

  return steps.slice(0, 12);
}

export interface WorkingStatusBarProps {
  active: boolean;
  paused?: boolean;
  pausedReason?: 'clarity' | 'approval' | null;
  activeActionLabel?: string | null;
  steps?: CollabProgressStepDTO[];
  compact?: boolean;
  startedAt?: number;
}

const ProgressRingIcon: React.FC<{
  done: number;
  total: number;
  paused?: boolean;
  hasError?: boolean;
}> = ({ done, total, paused, hasError }) => {
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const ratio = total > 0 ? Math.min(1, Math.max(done === 0 ? 0.14 : done / total, 0)) : 0.14;
  const dashOffset = circumference * (1 - ratio);
  const stateCls = hasError ? 'is-failed' : paused ? 'is-paused' : 'is-active';
  return (
    <svg
      className={`telo-progress-ring ${stateCls}`}
      width="15"
      height="15"
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <circle className="telo-progress-ring-track" cx="8" cy="8" r={radius} fill="none" strokeWidth="2" />
      <circle
        className="telo-progress-ring-arc"
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
};

export const WorkingStatusBar: React.FC<WorkingStatusBarProps> = ({
  active,
  paused = false,
  pausedReason = null,
  activeActionLabel = null,
  steps = [],
  compact = false,
  startedAt
}) => {
  const computeInitialElapsed = () =>
    startedAt && Number.isFinite(startedAt) ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
  const [elapsedSec, setElapsedSec] = useState(computeInitialElapsed);
  const [phraseIdx, setPhraseIdx] = useState(0);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Sync elapsed counter from startedAt (or reset to 0) whenever a run becomes active or switches
  useEffect(() => {
    if (!active) {
      setElapsedSec(0);
      setPopoverOpen(false);
      return;
    }
    setElapsedSec(
      startedAt && Number.isFinite(startedAt) ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0
    );
    setPhraseIdx(0);
  }, [active, startedAt]);

  // Live 1-second timer (pauses cleanly when waiting for user confirmation/approval)
  useEffect(() => {
    if (!active || paused) return;
    const id = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [active, paused]);

  // Rotate lively phrases every 3.2s while actively working without a specific tool action
  useEffect(() => {
    if (!active || paused) return;
    const id = window.setInterval(() => {
      setPhraseIdx((prev) => (prev + 1) % LIVELY_WORKING_PHRASES.length);
    }, 3200);
    return () => window.clearInterval(id);
  }, [active, paused]);

  // Close checklist popover on outside click or Escape
  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopoverOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  if (!active) return null;

  const hasSteps = steps.length > 0;
  const doneCount = steps.filter((s) => s.status === 'done').length;
  const failedCount = steps.filter((s) => s.status === 'failed').length;

  const focusStep =
    steps.find((s) => s.status === 'running') ||
    steps.find((s) => s.status === 'failed') ||
    steps.find((s) => s.status === 'pending') ||
    steps[steps.length - 1] ||
    null;

  const pausedText =
    pausedReason === 'approval'
      ? '等你确认操作权限，放行我就接着干'
      : '等你点一下确认卡片，定完我就继续';

  const statusText = paused
    ? pausedText
    : activeActionLabel || LIVELY_WORKING_PHRASES[phraseIdx] || LIVELY_WORKING_PHRASES[0];

  const popoverBadge = failedCount > 0
    ? { label: `${failedCount} 项异常`, cls: 'is-failed' }
    : paused
      ? { label: '待确认', cls: 'is-paused' }
      : doneCount >= steps.length && steps.length > 0
        ? { label: '已完成', cls: 'is-done' }
        : { label: '进行中', cls: 'is-running' };

  return (
    <div
      ref={rootRef}
      className={`telo-working-dock ${paused ? 'is-paused' : ''} ${compact ? 'is-compact' : ''} ${hasSteps ? 'has-steps' : ''}`}
      role="status"
      aria-live="polite"
      data-testid="working-status-bar"
    >
      {/* Upward Floating Checklist Popover (Mira-inspired, clean & without pin) */}
      {hasSteps && popoverOpen && (
        <div
          className="telo-working-popover"
          role="dialog"
          aria-label="当前任务进度清单"
          data-testid="working-progress-popover"
        >
          <div className="telo-working-popover-head">
            <span className="telo-working-popover-title">
              {doneCount}/{steps.length} 项任务已完成
            </span>
            <span className={`telo-working-popover-badge ${popoverBadge.cls}`}>
              {popoverBadge.label}
            </span>
          </div>
          <ul className="telo-working-popover-list">
            {steps.map((step) => (
              <li key={step.id} className={`telo-working-popover-item is-${step.status}`}>
                <span className="telo-working-popover-mark" aria-hidden="true">
                  {step.status === 'done' ? (
                    <Check size={13} strokeWidth={2.2} />
                  ) : step.status === 'running' ? (
                    <span className="telo-working-live-dot" />
                  ) : step.status === 'failed' ? (
                    <AlertTriangle size={13} />
                  ) : (
                    <Circle size={11} strokeWidth={1.8} />
                  )}
                </span>
                <div className="telo-working-popover-body">
                  <div className="telo-working-popover-label">{step.label}</div>
                  {step.detail && (
                    <div className="telo-working-popover-detail">{step.detail}</div>
                  )}
                </div>
                {typeof step.durationMs === 'number' && step.durationMs > 0 && step.status === 'done' && (
                  <span className="telo-working-popover-dur">
                    {step.durationMs < 1000
                      ? `${step.durationMs}ms`
                      : `${(step.durationMs / 1000).toFixed(1)}s`}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Single-Line Docked Status Bar directly above Composer */}
      <div className="telo-working-dock-line">
        <div className="telo-working-dock-activity">
          {paused ? (
            <PauseCircle size={13} strokeWidth={2.1} className="telo-working-pause-ico" />
          ) : (
            <Loader2 size={13} strokeWidth={2.2} className="spin telo-working-spin" />
          )}
          <span key={paused ? 'paused' : activeActionLabel ? 'act' : phraseIdx} className="telo-working-dock-text" title={statusText}>
            {statusText}
          </span>
          <span className="telo-working-dock-timer" data-testid="working-status-timer">
            {paused ? `已暂停 · ${formatWorkingElapsed(elapsedSec)}` : formatWorkingElapsed(elapsedSec)}
          </span>
        </div>

        {hasSteps && (
          <>
            <span className="telo-working-dock-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className={`telo-working-progress-trigger ${popoverOpen ? 'is-open' : ''}`}
              aria-expanded={popoverOpen}
              aria-label={`查看任务清单：已完成 ${doneCount}/${steps.length}`}
              data-testid="working-collab-steps"
              onClick={() => setPopoverOpen((v) => !v)}
            >
              <ProgressRingIcon
                done={doneCount}
                total={steps.length}
                paused={paused}
                hasError={failedCount > 0}
              />
              <span className="telo-working-progress-frac">
                {doneCount}/{steps.length}
              </span>
              {focusStep && (
                <>
                  <span className="telo-working-progress-dot" aria-hidden="true">·</span>
                  <span className="telo-working-progress-focus" title={focusStep.label}>
                    {focusStep.label}
                  </span>
                </>
              )}
              <MoreHorizontal size={13} className="telo-working-progress-more" />
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export interface SplitVisibleToolEventsResult {
  visibleEvents: ToolEventDTO[];
  totalRegular: number;
  hiddenCount: number;
  hiddenErrorCount: number;
}

export function splitVisibleToolEvents(
  events: ToolEventDTO[],
  expanded: boolean,
  keepLast = 3
): SplitVisibleToolEventsResult {
  const regular = events.filter((ev) => !isSteerToolEvent(ev));
  if (regular.length <= keepLast) {
    return {
      visibleEvents: events,
      totalRegular: regular.length,
      hiddenCount: 0,
      hiddenErrorCount: 0
    };
  }
  const hiddenRegular = regular.slice(0, regular.length - keepLast);
  const hiddenIds = new Set(hiddenRegular.map((ev) => ev.toolCallId));
  const hiddenErrorCount = hiddenRegular.filter(
    (ev) => ev.status === 'error' || ev.status === 'rejected'
  ).length;
  return {
    visibleEvents: expanded ? events : events.filter((ev) => !hiddenIds.has(ev.toolCallId)),
    totalRegular: regular.length,
    hiddenCount: hiddenRegular.length,
    hiddenErrorCount
  };
}

export interface ToolStepsCollapseBarProps {
  totalCount: number;
  hiddenCount: number;
  hiddenErrorCount: number;
  expanded: boolean;
  onToggle: () => void;
  compact?: boolean;
}

export const ToolStepsCollapseBar: React.FC<ToolStepsCollapseBarProps> = ({
  totalCount,
  hiddenCount,
  hiddenErrorCount,
  expanded,
  onToggle,
  compact = false
}) => {
  if (hiddenCount <= 0) return null;
  return (
    <button
      type="button"
      className={`telo-steps-fold-bar ${expanded ? 'is-open' : ''} ${compact ? 'is-compact' : ''} ${hiddenErrorCount > 0 ? 'has-error' : ''}`}
      onClick={onToggle}
      aria-expanded={expanded}
    >
      <span className="telo-steps-fold-left">
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>
          {expanded
            ? `收起较早的 ${hiddenCount} 步调用（共 ${totalCount} 步）`
            : `已折叠较早的 ${hiddenCount} 步调用 · 仅看最近几步（共 ${totalCount} 步）`}
        </span>
      </span>
      {!expanded && hiddenErrorCount > 0 && (
        <span className="telo-steps-fold-err">含 {hiddenErrorCount} 处异常</span>
      )}
    </button>
  );
};

/**
 * Cleanly copies a message's text content (stripping internal [ATTACHMENT::...] markers)
 * with reliable fallback for restricted clipboard contexts.
 */
export async function copyCleanMessageText(rawContent: string): Promise<boolean> {
  const clean = parseMessageAttachments(rawContent || '').text.trim() || (rawContent || '').trim();
  if (!clean) return false;
  try {
    await navigator.clipboard.writeText(clean);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = clean;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}
