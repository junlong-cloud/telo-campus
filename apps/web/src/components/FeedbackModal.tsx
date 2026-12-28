import React, { useState } from 'react';
import { MessageSquarePlus, Send, X } from 'lucide-react';
import { api, ApiError } from '../api/client';

interface FeedbackModalProps {
  open: boolean;
  pageContext: string;
  onClose: () => void;
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

export const FeedbackModal: React.FC<FeedbackModalProps> = ({
  open,
  pageContext,
  onClose,
  onNotify
}) => {
  const [category, setCategory] = useState<'bug' | 'suggestion' | 'content' | 'permission'>('suggestion');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !content.trim()) return;
    setSubmitting(true);
    try {
      await api.submitCampusFeedback({
        category,
        title: title.trim(),
        content: content.trim(),
        pageContext
      });
      setTitle('');
      setContent('');
      onClose();
      onNotify('感谢反馈！已提交至校级管理后台「用户反馈」受理。');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '提交反馈失败', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="提交问题与建议" onClick={onClose}>
      <form
        className="task-tpl-modal"
        data-testid="feedback-modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="task-tpl-modal-head">
          <div>
            <span className="task-tpl-modal-skill">
              <MessageSquarePlus size={12} />
              <span>师生反馈通道</span>
            </span>
            <h3>提交问题或优化建议</h3>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="admin-form-field">
          <label>反馈类型</label>
          <select
            className="select-input"
            value={category}
            onChange={(e) => setCategory(e.target.value as typeof category)}
          >
            <option value="suggestion">产品优化建议</option>
            <option value="bug">功能异常报错</option>
            <option value="content">知识库 / 本体口径纠偏</option>
            <option value="permission">专业权限或额度申请</option>
          </select>
        </div>

        <div className="admin-form-field">
          <label>简短标题 *</label>
          <input
            className="text-input"
            placeholder="例如：希望补充智能制造专业本体库"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
        </div>

        <div className="admin-form-field">
          <label>详细说明 *</label>
          <textarea
            className="text-input"
            rows={4}
            placeholder="请描述遇到的问题、期望改进点或涉及的专业/课程名称…"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            required
          />
        </div>

        <div className="task-tpl-modal-foot">
          <button type="button" className="btn ghost sm" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn primary sm" disabled={submitting}>
            <Send size={13} />
            <span>{submitting ? '提交中…' : '提交反馈'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
