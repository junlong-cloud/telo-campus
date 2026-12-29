import React from 'react';
import type { ChannelAttachmentDTO, PhasedReviewInfoDTO } from '@teachcub/shared';
import { ArrowRight, CheckCircle2, ClipboardCheck, Edit3, Loader2 } from 'lucide-react';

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
  alreadyConfirmed = false,
  busy = false,
  onConfirmNext,
  onReviseCurrent
}) => {
  return (
    <section
      className={`telo-phased-review-card telo-phased-review-bar ${alreadyConfirmed ? 'is-confirmed' : ''}`}
      aria-label={review.stageTitle}
      data-testid="phased-review-card"
    >
      <div className="telo-phased-review-head">
        <div className="telo-phased-review-title-wrap">
          <span className="telo-phased-review-ico">
            {alreadyConfirmed ? <CheckCircle2 size={14} /> : <ClipboardCheck size={14} />}
          </span>
          <strong className="telo-phased-review-title">{review.stageTitle}</strong>
          <span className={`telo-phased-review-badge ${alreadyConfirmed ? 'is-done' : ''}`}>
            {alreadyConfirmed ? '已确认推进' : '等待审定'}
          </span>
        </div>

        {!alreadyConfirmed && (
          <div className="telo-phased-review-actions">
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
      </div>
    </section>
  );
};
