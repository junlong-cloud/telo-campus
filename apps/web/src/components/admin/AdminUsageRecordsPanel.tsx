import React, { useCallback, useEffect, useState } from 'react';
import type {
  AdminUsageRecordDTO,
  AiAuditLogDTO,
  OrgDepartmentDTO,
  TokenUsageLedgerItemDTO
} from '@teachcub/shared';
import {
  Download,
  Loader2,
  Lock,
  RefreshCw,
  Search
} from 'lucide-react';
import { api, ApiError } from '../../api/client';

export type UsageSubView = 'runs' | 'ledger' | 'audits';

interface AdminUsageRecordsPanelProps {
  subView: UsageSubView;
  departments: OrgDepartmentDTO[];
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

export const AdminUsageRecordsPanel: React.FC<AdminUsageRecordsPanelProps> = ({
  subView,
  departments,
  onNotify
}) => {
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [deptFilter, setDeptFilter] = useState('');
  const [allowTranscript, setAllowTranscript] = useState(false);
  const [records, setRecords] = useState<AdminUsageRecordDTO[]>([]);
  const [ledger, setLedger] = useState<TokenUsageLedgerItemDTO[]>([]);
  const [audits, setAudits] = useState<AiAuditLogDTO[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (subView === 'runs') {
        const res = await api.listCampusUsageRecords({
          deptId: deptFilter || undefined,
          q: q.trim() || undefined,
          limit: 80
        });
        setAllowTranscript(res.allowAdminTranscriptInspection);
        setRecords(res.records);
      } else if (subView === 'ledger') {
        const res = await api.listCampusLedger(120);
        setLedger(res.ledger);
      } else {
        const res = await api.listCampusAuditLogs(120);
        setAudits(res.audits);
      }
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '加载使用记录失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [deptFilter, onNotify, q, subView]);

  useEffect(() => {
    void load();
  }, [load]);

  const exportUrl = `/api/admin/campus/ledger/export.csv${
    deptFilter ? `?deptId=${encodeURIComponent(deptFilter)}` : ''
  }`;

  return (
    <div className="admin-v21-stack" data-testid={`admin-usage-${subView}`}>
      <div className="admin-v21-section-head">
        <div>
          <h2>
            {subView === 'runs'
              ? '任务与会话记录'
              : subView === 'ledger'
                ? 'Token 消费明细与对账'
                : '操作审计日志'}
          </h2>
          <p className="admin-v21-sub">
            {subView === 'runs'
              ? '统一追踪全校工作台对话运行与开放接口任务（个人私密记忆始终绝对隔离）'
              : subView === 'ledger'
                ? '按成员与院系查看 Token 消耗账本，支持导出 Excel/CSV 对账表'
                : '完整留存角色权限变更、资产分发、本体变更审核与治理配置操作记录'}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {subView === 'ledger' && (
            <a href={exportUrl} className="btn sm primary" download="telo-campus-token-ledger.csv">
              <Download size={13} />
              <span>导出对账表 (CSV)</span>
            </a>
          )}
          <button type="button" className="icon-btn sm" onClick={() => void load()} title="刷新">
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {subView === 'runs' && (
        <>
          <div className="admin-filter-bar">
            <div className="admin-search-input">
              <Search size={13} />
              <input
                placeholder="搜索任务标题、成员、模型或助手…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
            <select
              className="select-input"
              style={{ maxWidth: 200 }}
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
            >
              <option value="">全部院系</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <span className="badge muted" title="可在「系统设置 → 安全设置」切换">
              <Lock size={11} style={{ marginRight: 4 }} />
              {allowTranscript ? '已开启对话正文抽检' : '隐私保护模式：仅显示元信息与工具轨迹'}
            </span>
          </div>

          <div className="campus-panel">
            {loading && records.length === 0 ? (
              <div className="telo-loading-row">
                <Loader2 size={15} className="spin" />
                <span>正在加载使用记录…</span>
              </div>
            ) : records.length === 0 ? (
              <div className="campus-empty-hint">暂无符合条件的运行与任务记录。</div>
            ) : (
              <div className="kb-table-wrap">
                <table className="kb-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>来源</th>
                      <th>成员 / 院系</th>
                      <th>任务/会话标题</th>
                      <th>助手 / 模型</th>
                      <th>过程轨迹</th>
                      <th>状态</th>
                      <th style={{ textAlign: 'right' }}>Token</th>
                    </tr>
                  </thead>
                  <tbody>
                    {records.map((r) => (
                      <tr key={`${r.kind}-${r.id}`}>
                        <td style={{ whiteSpace: 'nowrap' }}>{r.createdAt.replace('T', ' ').slice(5, 16)}</td>
                        <td><span className="badge muted">{r.sourceType}</span></td>
                        <td>
                          <div>{r.actorName}</div>
                          <div style={{ fontSize: 11, color: 'var(--ds-text-muted)' }}>{r.deptName}</div>
                        </td>
                        <td>
                          <div>{r.title}</div>
                          {r.transcriptPreview && (
                            <div style={{ fontSize: 11.5, color: 'var(--ds-text-muted)', marginTop: 2 }}>
                              正文抽检：{r.transcriptPreview}
                            </div>
                          )}
                        </td>
                        <td>
                          <div>{r.botName}</div>
                          <code style={{ fontSize: 11 }}>{r.model || '-'}</code>
                        </td>
                        <td>{r.toolSummary}</td>
                        <td>
                          <span
                            className={`campus-status-pill ${
                              r.status === 'done' || r.status === 'completed'
                                ? 'ok'
                                : r.status === 'failed' || r.status === 'error'
                                  ? 'err'
                                  : 'info'
                            }`}
                          >
                            {r.status}
                          </span>
                        </td>
                        <td style={{ textAlign: 'right' }}>{r.totalTokens.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {subView === 'ledger' && (
        <div className="campus-panel">
          {ledger.length === 0 ? (
            <div className="campus-empty-hint">暂无 Token 消费流水记录。</div>
          ) : (
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>成员</th>
                    <th>院系</th>
                    <th>入口</th>
                    <th>模型</th>
                    <th style={{ textAlign: 'right' }}>输入</th>
                    <th style={{ textAlign: 'right' }}>输出</th>
                    <th style={{ textAlign: 'right' }}>总计 Tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((l) => (
                    <tr key={l.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{l.createdAt.replace('T', ' ').slice(5, 16)}</td>
                      <td>{l.displayName || l.username || l.userId}</td>
                      <td>{l.deptName || '未分配'}</td>
                      <td><code>{l.source}</code></td>
                      <td><code>{l.model || '-'}</code></td>
                      <td style={{ textAlign: 'right' }}>{l.promptTokens.toLocaleString()}</td>
                      <td style={{ textAlign: 'right' }}>{l.completionTokens.toLocaleString()}</td>
                      <td style={{ textAlign: 'right', fontWeight: 600 }}>{l.totalTokens.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {subView === 'audits' && (
        <div className="campus-panel">
          {audits.length === 0 ? (
            <div className="campus-empty-hint">暂无审计流水记录。</div>
          ) : (
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>操作人</th>
                    <th>动作</th>
                    <th>状态</th>
                    <th>摘要说明</th>
                  </tr>
                </thead>
                <tbody>
                  {audits.map((a) => (
                    <tr key={a.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{a.createdAt.replace('T', ' ').slice(0, 16)}</td>
                      <td>{a.actorName || a.userId}</td>
                      <td><code>{a.action}</code></td>
                      <td>
                        <span className={`campus-status-pill ${a.status === 'ok' ? 'ok' : 'warn'}`}>
                          {a.status}
                        </span>
                      </td>
                      <td>{a.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
