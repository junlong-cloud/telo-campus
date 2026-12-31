import React, { useState } from 'react';
import { MessageSquare, X } from 'lucide-react';
import {
  formatVideoCommentAnchorLabel,
  type PendingVideoCommentItem
} from '../utils/videoComments';

interface VideoCommentsTrayProps {
  items: PendingVideoCommentItem[];
  onRemoveItem: (id: string) => void;
  onClearAll: () => void;
  onClickItem?: (item: PendingVideoCommentItem) => void;
}

export const VideoCommentsTray: React.FC<VideoCommentsTrayProps> = ({
  items,
  onRemoveItem,
  onClearAll,
  onClickItem
}) => {
  const [collapsed, setCollapsed] = useState(false);
  if (!items || items.length === 0) return null;

  const uniqueFiles = Array.from(new Set(items.map((x) => x.fileName)));
  const headerTitle =
    uniqueFiles.length === 1
      ? `${uniqueFiles[0]} · ${items.length} 条评论`
      : `${uniqueFiles.length} 个视频 · 共 ${items.length} 条评论`;

  return (
    <div className="vct-card" role="region" aria-label="待发送的视频选段评论" data-testid="video-comments-tray">
      <div className="vct-head">
        <div className="vct-head-left" title={headerTitle}>
          <MessageSquare size={14} className="vct-head-ico" />
          <span className="vct-head-title">{headerTitle}</span>
        </div>
        <div className="vct-head-actions">
          <button
            type="button"
            className="vct-toggle-btn"
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? '展开' : '收起'}
          </button>
          <button
            type="button"
            className="vct-icon-x"
            onClick={onClearAll}
            title="清空全部待发送视频评论"
            aria-label="清空全部待发送视频评论"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="vct-list">
          {items.map((item, idx) => (
            <div key={item.id} className="vct-row">
              <button
                type="button"
                className="vct-row-main"
                onClick={() => onClickItem?.(item)}
                title="点击定位到对应视频片段"
              >
                <span className="vct-code">C{idx + 1}</span>
                <span className="vct-anchor">「{formatVideoCommentAnchorLabel(item)}」</span>
                <span className="vct-text">{item.comment}</span>
                {item.regionBox && <span className="vct-box-pill">含框选</span>}
              </button>
              <button
                type="button"
                className="vct-icon-x"
                onClick={() => onRemoveItem(item.id)}
                title="移除此条评论"
                aria-label={`移除评论 C${idx + 1}`}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
