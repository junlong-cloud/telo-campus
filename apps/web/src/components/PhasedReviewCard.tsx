import React from 'react';
import type { ChannelAttachmentDTO, PhasedReviewInfoDTO } from '@teachcub/shared';
import { ArrowRight, CheckCircle2, ClipboardCheck, Edit3, Eye, Loader2 } from 'lucide-react';
import { FileTypeIcon, getNormalizedExt, isImageExt } from './FileTypeIcon';

export interface PhasedReviewCardProps {
  review: PhasedReviewInfoDTO;
  fallbackProjectId?: string | null;
  alreadyConfirmed?: boolean;
  busy?: boolean;
  onPreviewFile: (att: ChannelAttachmentDTO, fallbackProjectId?: string | null) => void;
  onConfirmNext: (confirmPrompt: string) => void;
  onReviseCurrent: (revisePrefill: string) => void;
}

export const PhasedReviewCard: React.FC<PhasedReviewCardProps> = ({
  review,
  fallbackProjectId,
  alreadyConfirmed = false,
  busy = false,
  onPreviewFile,
  onConfirmNext,
  onReviseCurrent
}) => {
  return (
    <section
      className={`telo-phased-review-card ${alreadyConfirmed ? 'is-confirmed' : ''}`}
      aria-label={review.stageTitle}
      data-testid="phased-review-card"
    >
      <div className="telo-phased-review-head">
        <div className="telo-phased-review-title-wrap">
          <span className="telo-phased-review-ico">
            {alreadyConfirmed ? <CheckCircle2 size={14} /> : <ClipboardCheck size={14} />}
          </span>
          <strong className="telo-phased-review-title">{review.stageTitle}</strong>
        </div>
        <span className={`telo-phased-review-badge ${alreadyConfirmed ? 'is-done' : ''}`}>
          {alreadyConfirmed ? '已确认推进' : '等待审定'}
        </span>
      </div>

      {review.files.length > 0 && (
        <div className="telo-phased-review-files" aria-label="本批新产出文件">
          {review.files.map((att, idx) => {
            const key = att.fileId || `${att.name}-${idx}`;
            const pid = att.projectId || fallbackProjectId || undefined;
            const extNorm = getNormalizedExt(att.name, att.ext);
            const rawUrl =
              pid && att.fileId && isImageExt(extNorm)
                ? `/api/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(att.fileId)}/raw`
                : undefined;
            return (
              <button
                key={key}
                type="button"
                className="telo-phased-file-pill"
                title={`点击预览「${att.name}」`}
                onClick={() => onPreviewFile(att, fallbackProjectId)}
              >
                <FileTypeIcon name={att.name} ext={att.ext} size={18} previewUrl={rawUrl} />
                <span className="telo-phased-file-name">{att.name}</span>
                <Eye size={12} className="telo-phased-file-eye" />
              </button>
            );
          })}
        </div>
      )}

      {review.keyPoints.length > 0 && (
        <ul className="telo-phased-review-points" aria-label="本批核实要点">
          {review.keyPoints.map((pt, idx) => (
            <li key={idx} className="telo-phased-review-point">
              <span className="telo-phased-point-dot" aria-hidden="true" />
              <span>{pt}</span>
            </li>
          ))}
        </ul>
      )}

      {!alreadyConfirmed && (
        <div className="telo-phased-review-foot">
          <button
            type="button"
            className="btn sm primary telo-phased-btn-confirm"
            disabled={busy}
            onClick={() => onConfirmNext(review.confirmPrompt)}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <ArrowRight size={13} />}
            <span>
              {review.batchNumber !== null && review.batchNumber >= 1 && review.batchNumber < 3
                ? `A. 确认，继续完成第 ${review.batchNumber + 1} 批调研`
                : `A. ${review.confirmLabel}`}
            </span>
          </button>
          <button
            type="button"
            className="btn sm ghost telo-phased-btn-revise"
            disabled={busy}
            onClick={() => onReviseCurrent(review.revisePrefill)}
          >
            <Edit3 size={13} />
            <span>
              {review.batchNumber !== null
                ? `B. 反馈第 ${review.batchNumber} 批附件问题`
                : 'B. 反馈本批附件问题'}
            </span>
          </button>
        </div>
      )}
    </section>
  );
};
