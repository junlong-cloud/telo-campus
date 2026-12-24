import React, { useEffect, useState } from 'react';
import type { CollabProgressStepDTO, DelegateTraceItemDTO, ToolEventDTO } from '@teachcub/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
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
      const raw = step ? `委派 ${runningDelegate.botName}：${step}` : `委派 ${runningDelegate.botName} 处理中`;
      return raw.length > 38 ? `${raw.slice(0, 37)}…` : raw;
    }
  }
  const runningTool = [...toolEvents]
    .reverse()
    .find((ev) => !isSteerToolEvent(ev) && ev.status === 'running');
  if (runningTool) {
    const summary = (runningTool.summary || runningTool.toolName || '').trim();
    if (summary) {
      return summary.length > 38 ? `${summary.slice(0, 37)}…` : summary;
    }
  }
  return null;
}

/**
 * Derives compact multi-bot / phased progress steps from live delegation traces
 * and/or task checklist tool events for the lightweight progress strip.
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
      const detail =
        d.status === 'running'
          ? d.currentStep || d.taskTitle || d.task
          : d.status === 'error'
            ? d.error || d.summary || '执行遇到异常'
            : d.compactSummary || d.taskTitle || d.summary;
      steps.push({
        id: d.stepId || d.runId || `del-${i}`,
        label: d.botName,
        detail: detail ? detail.slice(0, 60) : undefined,
        status,
        durationMs: d.durationMs,
        stepId: d.stepId,
        retryable: d.retryable
      });
    }
  }

  // Also inspect the latest manage_task_checklist output for staged progress items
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
      const label = m[2].trim().slice(0, 28);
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
      return checklistSteps.slice(0, 6);
    }
    // If delegates exist AND checklist has remaining pending phases, surface up to 2 pending phases cleanly
    if (checklistSteps.length > 0 && steps.length > 0) {
      const pendingPhases = checklistSteps.filter((c) => c.status === 'pending').slice(0, 2);
      for (const p of pendingPhases) {
        if (!steps.some((s) => s.label === p.label)) {
          steps.push(p);
        }
      }
    }
  }

  return steps;
}

export interface WorkingStatusBarProps {
  active: boolean;
  paused?: boolean;
  pausedReason?: 'clarity' | 'approval' | null;
  activeActionLabel?: string | null;
  steps?: CollabProgressStepDTO[];
  placement?: 'inline' | 'top';
  compact?: boolean;
  startedAt?: number;
}

const StepStatusIcon: React.FC<{ status: CollabProgressStepDTO['status'] }> = ({ status }) => {
  switch (status) {
    case 'done':
      return <CheckCircle2 size={12} className="telo-step-ico is-done" />;
    case 'running':
      return <Loader2 size={12} className="spin telo-step-ico is-running" />;
    case 'failed':
      return <AlertTriangle size={12} className="telo-step-ico is-failed" />;
    case 'pending':
    default:
      return <Circle size={11} className="telo-step-ico is-pending" />;
  }
};

export const WorkingStatusBar: React.FC<WorkingStatusBarProps> = ({
  active,
  paused = false,
  pausedReason = null,
  activeActionLabel = null,
  steps = [],
  placement = 'inline',
  compact = false,
  startedAt
}) => {
  const computeInitialElapsed = () =>
    startedAt && Number.isFinite(startedAt) ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
  const [elapsedSec, setElapsedSec] = useState(computeInitialElapsed);
  const [phraseIdx, setPhraseIdx] = useState(0);

  // Sync elapsed counter from startedAt (or reset to 0) whenever a run becomes active or switches
  useEffect(() => {
    if (!active) {
      setElapsedSec(0);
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

  // Rotate WorkBuddy-style lively phrases every 3.2s while actively working
  useEffect(() => {
    if (!active || paused) return;
    const id = window.setInterval(() => {
      setPhraseIdx((prev) => (prev + 1) % LIVELY_WORKING_PHRASES.length);
    }, 3200);
    return () => window.clearInterval(id);
  }, [active, paused]);

  const hasSteps = steps.length > 0;
  if (!active && !hasSteps) return null;

  const doneCount = steps.filter((s) => s.status === 'done').length;
  const failedCount = steps.filter((s) => s.status === 'failed').length;
  const progressPct = hasSteps ? Math.round((doneCount / steps.length) * 100) : 0;

  // Lightweight sticky top progress ribbon (only rendered when multi-bot or staged steps are active)
  if (placement === 'top') {
    if (!active || !hasSteps) return null;
    return (
      <div
        className="telo-collab-top-progress"
        role="status"
        aria-live="polite"
        data-testid="collab-top-progress-bar"
      >
        <div className="telo-collab-progress-row">
          <span className="telo-collab-progress-summary">
            协作进度 {doneCount}/{steps.length}
            {failedCount > 0 ? ` · ${failedCount} 项异常` : ''}
          </span>
          <div className="telo-collab-steps-track" aria-label="各阶段与子助手状态">
            {steps.map((step) => (
              <span
                key={step.id}
                className={`telo-collab-step-pill is-${step.status}`}
                title={step.detail ? `${step.label}：${step.detail}` : step.label}
              >
                <StepStatusIcon status={step.status} />
                <span className="telo-collab-step-label">{step.label}</span>
              </span>
            ))}
          </div>
          <span className="telo-working-timer">{formatWorkingElapsed(elapsedSec)}</span>
        </div>
        <div className="telo-collab-progress-rail" aria-hidden="true">
          <div
            className={`telo-collab-progress-fill ${failedCount > 0 ? 'has-error' : ''}`}
            style={{ width: `${Math.max(active && progressPct === 0 ? 12 : progressPct, 0)}%` }}
          />
        </div>
      </div>
    );
  }

  if (!active) return null;

  const pausedText =
    pausedReason === 'approval'
      ? '等你确认一下操作权限，放行我就接着干'
      : '等你点一下下方确认卡片，定完我就继续';

  const currentPhrase = paused ? pausedText : LIVELY_WORKING_PHRASES[phraseIdx] || LIVELY_WORKING_PHRASES[0];

  return (
    <div
      className={`telo-working-bar ${paused ? 'is-paused' : ''} ${compact ? 'is-compact' : ''} ${hasSteps ? 'has-steps' : ''}`}
      role="status"
      aria-live="polite"
      data-testid="working-status-bar"
    >
      <div className="telo-working-main-row">
        <div className="telo-working-left">
          {paused ? (
            <PauseCircle size={14} strokeWidth={2.2} className="telo-working-pause-ico" />
          ) : (
            <Loader2 size={14} strokeWidth={2.2} className="spin telo-working-spin" />
          )}
          <span key={paused ? 'paused' : phraseIdx} className="telo-working-phrase">
            {currentPhrase}
          </span>
          {!paused && activeActionLabel && (
            <span className="telo-working-action" title={activeActionLabel}>
              · {activeActionLabel}
            </span>
          )}
        </div>
        <span className="telo-working-timer" data-testid="working-status-timer">
          {paused ? `已暂停 · ${formatWorkingElapsed(elapsedSec)}` : formatWorkingElapsed(elapsedSec)}
        </span>
      </div>

      {hasSteps && (
        <div className="telo-working-steps-strip" data-testid="working-collab-steps">
          <div className="telo-collab-progress-row">
            <span className="telo-collab-progress-summary">
              {doneCount}/{steps.length}
            </span>
            <div className="telo-collab-steps-track">
              {steps.map((step) => (
                <span
                  key={step.id}
                  className={`telo-collab-step-pill is-${step.status}`}
                  title={step.detail ? `${step.label}：${step.detail}` : step.label}
                >
                  <StepStatusIcon status={step.status} />
                  <span className="telo-collab-step-label">{step.label}</span>
                </span>
              ))}
            </div>
          </div>
          <div className="telo-collab-progress-rail" aria-hidden="true">
            <div
              className={`telo-collab-progress-fill ${failedCount > 0 ? 'has-error' : ''}`}
              style={{ width: `${Math.max(progressPct === 0 ? 12 : progressPct, 0)}%` }}
            />
          </div>
        </div>
      )}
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
      className={`telo-steps-fold-bar ${expanded ? 'is-expanded' : ''} ${compact ? 'is-compact' : ''}`}
      onClick={onToggle}
      aria-expanded={expanded}
      data-testid="tool-steps-fold-toggle"
    >
      <span className="telo-steps-fold-left">
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>
          {expanded
            ? `收起前面 ${hiddenCount} 个执行步骤`
            : `已折叠前面 ${hiddenCount} 个执行步骤`}
        </span>
        {!expanded && hiddenErrorCount > 0 && (
          <span className="telo-steps-fold-err">含 {hiddenErrorCount} 项异常</span>
        )}
        {!expanded && hiddenErrorCount === 0 && (
          <span className="telo-steps-fold-ok">全部完成</span>
        )}
      </span>
      <span className="telo-steps-fold-right">
        {expanded ? '仅看最后 3 步' : `展开全部（共 ${totalCount} 步）`}
      </span>
    </button>
  );
};

export async function copyCleanMessageText(rawContent: string): Promise<boolean> {
  const { text } = parseMessageAttachments(rawContent || '');
  const clean = text.trim() || (rawContent || '').trim();
  if (!clean) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(clean);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = clean;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
