import React from 'react';
import type { PreferenceSuggestionDTO } from '@teachcub/shared';
import { Check, Loader2, Sparkles, X } from 'lucide-react';

export interface PreferenceLearningBarProps {
  suggestion: PreferenceSuggestionDTO;
  saving?: boolean;
  saved?: boolean;
  onRemember: (suggestion: PreferenceSuggestionDTO) => Promise<void> | void;
  onDismiss: (suggestionId: string) => void;
}

export const PreferenceLearningBar: React.FC<PreferenceLearningBarProps> = ({
  suggestion,
  saving = false,
  saved = false,
  onRemember,
  onDismiss
}) => {
  return (
    <div
      className={`telo-pref-bar ${saved ? 'is-saved' : ''}`}
      role="status"
      aria-label="交付偏好学习建议"
      data-testid="preference-learning-bar"
    >
      <div className="telo-pref-bar-left">
        <Sparkles size={13} className="telo-pref-bar-ico" />
        <span className="telo-pref-bar-text" title={`记住偏好：${suggestion.content}`}>
          <strong>记住偏好：</strong>
          {suggestion.content}
        </span>
      </div>
      <div className="telo-pref-bar-actions">
        {saved ? (
          <span className="telo-pref-bar-saved">
            <Check size={12} />
            已记住
          </span>
        ) : (
          <>
            <button
              type="button"
              className="telo-pref-btn remember"
              disabled={saving}
              onClick={() => void onRemember(suggestion)}
            >
              {saving ? <Loader2 size={11.5} className="spin" /> : <Check size={11.5} />}
              <span>记住</span>
            </button>
            <button
              type="button"
              className="telo-pref-btn dismiss"
              disabled={saving}
              title="忽略这条建议"
              onClick={() => onDismiss(suggestion.id)}
            >
              <X size={11.5} />
              <span>忽略</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
};
