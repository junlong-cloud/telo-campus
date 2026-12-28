import React, { useCallback, useEffect, useState } from 'react';
import type {
  CampusFeedbackDTO,
  CampusGovernanceSettingsDTO,
  CampusReviewItemDTO
} from '@teachcub/shared';
import {
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  MessageSquareHeart,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  X
} from 'lucide-react';
import { api, ApiError } from '../../api/client';

interface AdminSystemExtrasProps {
  mode: 'reviews' | 'security' | 'notices' | 'feedback';
  onNotify: (msg: string, type?: 'info' | 'error') => void;
  onPendingReviewsChanged?: (count: number) => void;
}

const FEEDBACK_STATUS_LABELS: Record<CampusFeedbackDTO['status'], string> = {
  open: '待处理',
  in_progress: '跟进中',
  resolved: '已解决',
  closed: '已关闭'
};

const FEEDBACK_CAT_LABELS: Record<CampusFeedbackDTO['category'], string> = {
  bug: '功能报错',
  suggestion: '产品建议',
  content: '内容/口径纠偏',
  permission: '权限申请'
};

export const AdminSystemExtrasPanel: React.FC<AdminSystemExtrasProps> = ({
  mode,
  onNotify,
  onPendingReviewsChanged
}) => {
  const [loading, setLoading] = useState(true);
  const [reviews, setReviews] = useState<CampusReviewItemDTO[]>([]);
  const [govSettings, setGovSettings] = useState<CampusGovernanceSettingsDTO | null>(null);
  const [sensitiveText, setSensitiveText] = useState('');
  const [serviceStatusOpen, setServiceStatusOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedbacks, setFeedbacks] = useState<CampusFeedbackDTO[]>([]);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === 'reviews') {
        const res = await api.listCampusReviews();
        setReviews(res.items);
        onPendingReviewsChanged?.(res.pendingCount);
      } else if (mode === 'security' || mode === 'notices') {
        const res = await api.getCampusGovernanceSettings();
        setGovSettings(res.settings);
        setSensitiveText(res.settings.security.sensitiveWords.join('\n'));
      } else if (mode === 'feedback') {
        const res = await api.listCampusFeedback();
        setFeedbacks(res.items);
      }
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '加载系统设置失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [mode, onNotify, onPendingReviewsChanged]);

  useEffect(() => {
    void load();
  }, [load]);

  if (mode === 'reviews') {
    const pendingCount = reviews.filter((r) => r.status === 'pending').length;
    return (
      <div className="admin-v21-stack" data-testid="admin-reviews-panel">
        <div className="admin-v21-section-head">
          <div>
            <h2>审核中心</h2>
            <p className="admin-v21-sub">
              集中处理专业本体库冲突变更提案与共享资源上架申请（当前待审 {pendingCount} 项）
            </p>
          </div>
          <button type="button" className="icon-btn sm" onClick={() => void load()}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>

        <div className="campus-panel">
          {loading && reviews.length === 0 ? (
            <div className="telo-loading-row">
              <Loader2 size={15} className="spin" />
              <span>正在加载审核待办…</span>
            </div>
          ) : reviews.length === 0 ? (
            <div className="campus-empty-hint">暂无待审核事项。</div>
          ) : (
            <div className="admin-review-cards">
              {reviews.map((item) => (
                <div key={item.id} className="admin-review-card">
                  <div className="admin-review-card-top">
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span className={`campus-status-pill ${item.status === 'pending' ? 'warn' : item.status === 'approved' ? 'ok' : 'neutral'}`}>
                        {item.status === 'pending' ? '待审核' : item.status === 'approved' ? '已批准' : item.status === 'rolled_back' ? '已回滚' : '已驳回'}
                      </span>
                      <span className="badge">
                        {item.kind === 'ontology_proposal' ? '本体冲突变更' : '共享资源上架'}
                      </span>
                      <strong>{item.targetName}</strong>
                      {item.kbName && <span className="badge muted">{item.kbName}</span>}
                    </div>
                    <span style={{ fontSize: 11.5, color: 'var(--ds-text-muted)' }}>
                      提交：{item.submittedBy} · {item.createdAt.replace('T', ' ').slice(0, 16)}
                    </span>
                  </div>
                  <p className="admin-review-diff">{item.summary}</p>
                  {item.reason && item.reason !== item.summary && (
                    <p className="admin-review-reason">{item.reason}</p>
                  )}
                  <div className="admin-review-actions">
                    {item.status === 'pending' && (
                      <>
                        <button
                          type="button"
                          className="btn xs primary"
                          onClick={async () => {
                            try {
                              await api.decideCampusReview(item.id, { kind: item.kind, decision: 'approve' });
                              onNotify(`已批准「${item.targetName}」`);
                              await load();
                            } catch (err) {
                              onNotify(err instanceof ApiError ? err.message : '批准失败', 'error');
                            }
                          }}
                        >
                          <Check size={12} /> 批准生效
                        </button>
                        <button
                          type="button"
                          className="btn xs"
                          onClick={async () => {
                            try {
                              await api.decideCampusReview(item.id, { kind: item.kind, decision: 'reject' });
                              onNotify(`已驳回「${item.targetName}」`);
                              await load();
                            } catch (err) {
                              onNotify(err instanceof ApiError ? err.message : '驳回失败', 'error');
                            }
                          }}
                        >
                          <X size={12} /> 驳回
                        </button>
                      </>
                    )}
                    {item.status === 'approved' && item.kind === 'ontology_proposal' && (
                      <button
                        type="button"
                        className="btn xs"
                        onClick={async () => {
                          try {
                            await api.decideCampusReview(item.id, { kind: item.kind, decision: 'rollback' });
                            onNotify(`已回滚「${item.targetName}」至变更前版本`);
                            await load();
                          } catch (err) {
                            onNotify(err instanceof ApiError ? err.message : '回滚失败', 'error');
                          }
                        }}
                      >
                        <RotateCcw size={12} /> 回滚版本
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'security' && govSettings) {
    return (
      <div className="admin-v21-stack" data-testid="admin-security-panel">
        <div className="admin-v21-section-head">
          <div>
            <h2>安全设置</h2>
            <p className="admin-v21-sub">配置敏感词防护、使用记录对话正文审计开关、嵌入白名单与专业本体隔离策略</p>
          </div>
        </div>

        <form
          className="campus-panel admin-v21-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              const words = sensitiveText
                .split(/[\n,，]+/)
                .map((s) => s.trim())
                .filter(Boolean);
              const res = await api.updateCampusGovernanceSettings({
                security: { ...govSettings.security, sensitiveWords: words }
              });
              setGovSettings(res.settings);
              onNotify('安全策略已保存');
            } catch (err) {
              onNotify(err instanceof ApiError ? err.message : '保存安全策略失败', 'error');
            } finally {
              setSaving(false);
            }
          }}
        >
          <label className="admin-v21-check-row">
            <input
              type="checkbox"
              checked={govSettings.security.allowAdminTranscriptInspection}
              onChange={(e) =>
                setGovSettings((s) =>
                  s
                    ? {
                        ...s,
                        security: {
                          ...s.security,
                          allowAdminTranscriptInspection: e.target.checked
                        }
                      }
                    : s
                )
              }
            />
            <div>
              <strong>允许校级超管在「使用记录」中抽检任务/对话正文</strong>
              <div className="admin-v21-sub">
                关闭时仅展示元信息与工具轨迹（推荐日常关闭以保护师生隐私；个人记忆在任何模式下均严格隔离）
              </div>
            </div>
          </label>

          <label className="admin-v21-check-row">
            <input
              type="checkbox"
              checked={govSettings.security.enforceMajorOntologyIsolation}
              onChange={(e) =>
                setGovSettings((s) =>
                  s
                    ? {
                        ...s,
                        security: {
                          ...s.security,
                          enforceMajorOntologyIsolation: e.target.checked
                        }
                      }
                    : s
                )
              }
            />
            <div>
              <strong>强制执行专业本体知识库权限隔离</strong>
              <div className="admin-v21-sub">
                普通教师仅可见全校公共底座与本专业本体库，院系领导见本院系，校领导与管理员见全校
              </div>
            </div>
          </label>

          <div className="admin-form-field">
            <label>敏感词拦截清单（每行或逗号分隔）</label>
            <textarea
              className="text-input"
              rows={3}
              value={sensitiveText}
              onChange={(e) => setSensitiveText(e.target.value)}
            />
          </div>

          <div className="admin-form-field">
            <label>允许 iframe 嵌入来源白名单（frame-ancestors，如若依教务门户）</label>
            <input
              className="text-input"
              placeholder="例如：https://portal.campus.edu.cn"
              value={govSettings.security.frameAncestors}
              onChange={(e) =>
                setGovSettings((s) =>
                  s ? { ...s, security: { ...s.security, frameAncestors: e.target.value } } : s
                )
              }
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="btn sm primary" disabled={saving}>
              <Save size={13} />
              <span>{saving ? '保存中…' : '保存安全设置'}</span>
            </button>
          </div>
        </form>

        {/* Quiet collapsed Service Health Light for Info-Center Ops ONLY */}
        <div className="campus-panel">
          <button
            type="button"
            className="admin-ops-collapse-btn"
            onClick={() => setServiceStatusOpen((v) => !v)}
          >
            {serviceStatusOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <ShieldCheck size={14} />
            <span>底层服务运行状态（信息中心运维参考）</span>
            <span className="campus-status-pill ok" style={{ marginLeft: 'auto' }}>
              {govSettings.serviceStatus.dbHealthy ? '运行正常' : '需排查'}
            </span>
          </button>
          {serviceStatusOpen && (
            <div className="admin-ops-lights">
              <div className="admin-ops-light-item">
                <span>数据存储引擎</span>
                <span className={`campus-status-pill ${govSettings.serviceStatus.dbHealthy ? 'ok' : 'err'}`}>
                  {govSettings.serviceStatus.dbDriver === 'mysql' ? 'MySQL 主库已连通' : 'SQLite 本地模式'}
                </span>
              </div>
              <div className="admin-ops-light-item">
                <span>知识库检索引擎</span>
                <span className="campus-status-pill ok">
                  {govSettings.serviceStatus.weknoraMode === 'weknora' ? 'WeKnora 已对接' : '内建检索就绪'}
                </span>
              </div>
              <div className="admin-ops-light-item">
                <span>专业本体服务</span>
                <span className="campus-status-pill ok">内置多租户本体引擎就绪</span>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'notices' && govSettings) {
    return (
      <div className="admin-v21-stack" data-testid="admin-notices-panel">
        <div className="admin-v21-section-head">
          <div>
            <h2>通知设置</h2>
            <p className="admin-v21-sub">配置全校工作台顶部公告横幅与院系额度超限预警阈值</p>
          </div>
        </div>

        <form
          className="campus-panel admin-v21-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              const res = await api.updateCampusGovernanceSettings({ notices: govSettings.notices });
              setGovSettings(res.settings);
              onNotify('通知配置已保存并生效');
            } catch (err) {
              onNotify(err instanceof ApiError ? err.message : '保存通知设置失败', 'error');
            } finally {
              setSaving(false);
            }
          }}
        >
          <label className="admin-v21-check-row">
            <input
              type="checkbox"
              checked={govSettings.notices.bannerEnabled}
              onChange={(e) =>
                setGovSettings((s) =>
                  s ? { ...s, notices: { ...s.notices, bannerEnabled: e.target.checked } } : s
                )
              }
            />
            <div>
              <strong>
                <Bell size={13} style={{ marginRight: 4, verticalAlign: -2 }} />
                开启全校工作台顶部公告横幅
              </strong>
              <div className="admin-v21-sub">开启后全校师生登录工作台顶部将看到此提示（可手动关闭）</div>
            </div>
          </label>

          <div className="admin-form-field">
            <label>公告横幅内容</label>
            <input
              className="text-input"
              placeholder="例如：2027 级职业本科专业调研与人培修订已开放，请各专业在「消息」专家团中分批推进。"
              value={govSettings.notices.bannerText}
              onChange={(e) =>
                setGovSettings((s) =>
                  s ? { ...s, notices: { ...s.notices, bannerText: e.target.value } } : s
                )
              }
            />
          </div>

          <div className="campus-two-col">
            <div className="admin-form-field">
              <label>横幅提醒样式</label>
              <select
                className="select-input"
                value={govSettings.notices.bannerTone}
                onChange={(e) =>
                  setGovSettings((s) =>
                    s
                      ? {
                          ...s,
                          notices: {
                            ...s.notices,
                            bannerTone: e.target.value === 'warn' ? 'warn' : 'info'
                          }
                        }
                      : s
                  )
                }
              >
                <option value="info">常规提示（暖纸色）</option>
                <option value="warn">重要提醒（暖琥珀）</option>
              </select>
            </div>
            <div className="admin-form-field">
              <label>院系额度超限预警阈值（%）</label>
              <input
                type="number"
                min={50}
                max={100}
                className="text-input"
                value={govSettings.notices.quotaAlertThresholdPct}
                onChange={(e) =>
                  setGovSettings((s) =>
                    s
                      ? {
                          ...s,
                          notices: {
                            ...s.notices,
                            quotaAlertThresholdPct: Number(e.target.value) || 80
                          }
                        }
                      : s
                  )
                }
              />
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="btn sm primary" disabled={saving}>
              <Save size={13} />
              <span>{saving ? '保存中…' : '保存通知设置'}</span>
            </button>
          </div>
        </form>
      </div>
    );
  }

  // mode === 'feedback'
  return (
    <div className="admin-v21-stack" data-testid="admin-feedback-panel">
      <div className="admin-v21-section-head">
        <div>
          <h2>用户反馈</h2>
          <p className="admin-v21-sub">受理全校师生通过工作台提交的使用问题、口径纠偏与功能建议</p>
        </div>
        <button type="button" className="icon-btn sm" onClick={() => void load()}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} />
        </button>
      </div>

      <div className="campus-panel">
        {feedbacks.length === 0 ? (
          <div className="campus-empty-hint">
            <MessageSquareHeart size={20} style={{ opacity: 0.45, marginBottom: 6 }} />
            <div>暂未收到师生反馈，老师可随时点击左侧栏底部「反馈」按钮提交。</div>
          </div>
        ) : (
          <div className="admin-review-cards">
            {feedbacks.map((fb) => (
              <div key={fb.id} className="admin-review-card">
                <div className="admin-review-card-top">
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span className={`campus-status-pill ${fb.status === 'open' ? 'warn' : fb.status === 'resolved' ? 'ok' : 'info'}`}>
                      {FEEDBACK_STATUS_LABELS[fb.status]}
                    </span>
                    <span className="badge">{FEEDBACK_CAT_LABELS[fb.category]}</span>
                    <strong>{fb.title}</strong>
                  </div>
                  <span style={{ fontSize: 11.5, color: 'var(--ds-text-muted)' }}>
                    {fb.userName}（{fb.deptName}）· {fb.createdAt.replace('T', ' ').slice(0, 16)}
                  </span>
                </div>
                <p className="admin-review-diff">{fb.content}</p>
                <div className="admin-fb-reply-row">
                  <input
                    className="text-input"
                    placeholder="填写处理回复或说明…"
                    value={replyDrafts[fb.id] ?? fb.adminReply}
                    onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [fb.id]: e.target.value }))}
                  />
                  <select
                    className="select-input"
                    style={{ maxWidth: 115 }}
                    value={fb.status}
                    onChange={async (e) => {
                      await api.updateCampusFeedback(fb.id, {
                        status: e.target.value,
                        adminReply: replyDrafts[fb.id] ?? fb.adminReply
                      });
                      onNotify('已更新反馈处理状态');
                      await load();
                    }}
                  >
                    <option value="open">待处理</option>
                    <option value="in_progress">跟进中</option>
                    <option value="resolved">已解决</option>
                    <option value="closed">已关闭</option>
                  </select>
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={async () => {
                      await api.updateCampusFeedback(fb.id, {
                        status: fb.status === 'open' ? 'resolved' : fb.status,
                        adminReply: replyDrafts[fb.id] ?? fb.adminReply
                      });
                      onNotify('已回复并更新反馈状态');
                      await load();
                    }}
                  >
                    保存回复
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
