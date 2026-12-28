import React, { useCallback, useEffect, useState } from 'react';
import type { AdminAnalyticsResponse } from '@teachcub/shared';
import {
  Activity,
  BarChart3,
  Loader2,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Users,
  Zap
} from 'lucide-react';
import { api, ApiError } from '../../api/client';

interface AdminAnalyticsPanelProps {
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

export const AdminAnalyticsPanel: React.FC<AdminAnalyticsPanelProps> = ({ onNotify }) => {
  const [days, setDays] = useState<7 | 30>(7);
  const [data, setData] = useState<AdminAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (win: 7 | 30) => {
      setLoading(true);
      try {
        const res = await api.getCampusAnalytics(win);
        setData(res);
      } catch (err) {
        onNotify(err instanceof ApiError ? err.message : '加载数据分析失败', 'error');
      } finally {
        setLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    void load(days);
  }, [days, load]);

  if (loading && !data) {
    return (
      <div className="empty-panel">
        <Loader2 size={20} className="spin" color="var(--brand)" />
        <p className="empty-panel-desc">正在汇总校级数据分析指标…</p>
      </div>
    );
  }

  if (!data) return null;

  const maxTokens = Math.max(1, ...data.dailyTrend.map((d) => d.tokens));
  const maxSessions = Math.max(1, ...data.dailyTrend.map((d) => d.sessions + d.tasks));

  return (
    <div className="admin-v21-stack" data-testid="admin-analytics-panel">
      <div className="admin-v21-section-head">
        <div>
          <h2>数据分析总览</h2>
          <p className="admin-v21-sub">实时掌握全校 Token 消耗、会话活跃规模、院系排行与资源使用分布</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="admin-v21-seg">
            <button
              type="button"
              className={days === 7 ? 'active' : ''}
              onClick={() => setDays(7)}
            >
              近 7 天
            </button>
            <button
              type="button"
              className={days === 30 ? 'active' : ''}
              onClick={() => setDays(30)}
            >
              近 30 天
            </button>
          </div>
          <button
            type="button"
            className="icon-btn sm"
            title="刷新数据"
            onClick={() => void load(days)}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {/* Top 4 Core KPI Cards (matching exact requested commercial metrics) */}
      <div className="admin-kpi-grid">
        <div className="admin-kpi-card">
          <span className="admin-kpi-label">
            <Zap size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
            Token 消耗量（近 {data.windowDays} 天）
          </span>
          <strong className="admin-kpi-val">
            {fmtNum(data.kpis.totalTokens)}
            <small> Tokens</small>
          </strong>
        </div>
        <div className="admin-kpi-card">
          <span className="admin-kpi-label">
            <MessageSquare size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
            会话总量
          </span>
          <strong className="admin-kpi-val">
            {data.kpis.totalSessions.toLocaleString()}
            <small> 个会话 · {data.kpis.totalTasks} 开放任务</small>
          </strong>
        </div>
        <div className="admin-kpi-card">
          <span className="admin-kpi-label">
            <Sparkles size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
            新建会话（当日）
          </span>
          <strong className="admin-kpi-val">
            {data.kpis.todayNewSessions.toLocaleString()}
            <small> 今日新增</small>
          </strong>
        </div>
        <div className="admin-kpi-card">
          <span className="admin-kpi-label">
            <Activity size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
            活跃会话（近 7 日）
          </span>
          <strong className="admin-kpi-val">
            {data.kpis.activeSessions.toLocaleString()}
            <small> · 实时运行 {data.kpis.runningNowCount}</small>
          </strong>
        </div>
      </div>

      {/* Daily Trend Chart (Clean Telo Warm Paper Bar + Line Visual) */}
      <div className="campus-panel">
        <div className="campus-panel-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>近 {data.windowDays} 天 Token 消耗与会话活跃趋势</span>
          <span style={{ fontSize: 11.5, fontWeight: 400, color: 'var(--ds-text-muted)' }}>
            橙色柱：Token 用量 ｜ 深色点线：会话与任务数
          </span>
        </div>
        <div className="admin-trend-chart">
          {data.dailyTrend.map((d) => {
            const tokPct = Math.max(4, Math.round((d.tokens / maxTokens) * 100));
            const sessTotal = d.sessions + d.tasks;
            const sessPct = Math.max(4, Math.round((sessTotal / maxSessions) * 100));
            return (
              <div
                key={d.date}
                className="admin-trend-col"
                title={`${d.date} · Token: ${d.tokens.toLocaleString()} · 会话: ${d.sessions} · 任务: ${d.tasks}`}
              >
                <div className="admin-trend-bars">
                  <div className="admin-trend-bar-tok" style={{ height: `${tokPct}%` }} />
                  <div className="admin-trend-bar-sess" style={{ height: `${sessPct}%` }} />
                </div>
                <span className="admin-trend-label">{d.date}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Two-Column: Department Ranking + Member Activity Ranking */}
      <div className="campus-two-col">
        <div className="campus-panel">
          <div className="campus-panel-title">
            <BarChart3 size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
            院系活跃与消耗排行
          </div>
          {data.deptRanking.length === 0 ? (
            <div className="campus-empty-hint">暂未配置院系或暂无用量记录。</div>
          ) : (
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>院系</th>
                    <th>活跃人数</th>
                    <th>会话/任务</th>
                    <th style={{ textAlign: 'right' }}>Token 消耗</th>
                  </tr>
                </thead>
                <tbody>
                  {data.deptRanking.map((r) => (
                    <tr key={r.deptId}>
                      <td>{r.deptName}</td>
                      <td>{r.activeUsers}</td>
                      <td>{r.sessions + r.tasks}</td>
                      <td style={{ textAlign: 'right' }}>{fmtNum(r.totalTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="campus-panel">
          <div className="campus-panel-title">
            <Users size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
            成员使用排行（Top 15）
          </div>
          {data.memberRanking.length === 0 ? (
            <div className="campus-empty-hint">暂无成员使用数据。</div>
          ) : (
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>所属院系</th>
                    <th>会话 / 运行</th>
                    <th style={{ textAlign: 'right' }}>Token 消耗</th>
                  </tr>
                </thead>
                <tbody>
                  {data.memberRanking.map((m) => (
                    <tr key={m.userId}>
                      <td>{m.displayName}</td>
                      <td>{m.deptName}</td>
                      <td>
                        {m.sessions} / {m.runs}
                      </td>
                      <td style={{ textAlign: 'right' }}>{fmtNum(m.totalTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Resource Distribution + Live Running */}
      <div className="campus-two-col">
        <div className="campus-panel">
          <div className="campus-panel-title">模型与资源使用分布</div>
          <div className="admin-dist-badges">
            <span className="badge brand">内置本体库 {data.resourceDistribution.kbCount.officialOntology}</span>
            <span className="badge">共享知识库 {data.resourceDistribution.kbCount.shared}</span>
            <span className="badge muted">个人知识库 {data.resourceDistribution.kbCount.personal}</span>
          </div>
          {data.resourceDistribution.byModel.length > 0 && (
            <div className="kb-table-wrap" style={{ marginTop: 10 }}>
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>调用次数</th>
                    <th>成功率</th>
                    <th style={{ textAlign: 'right' }}>Token</th>
                  </tr>
                </thead>
                <tbody>
                  {data.resourceDistribution.byModel.map((m) => (
                    <tr key={m.model}>
                      <td><code>{m.model}</code></td>
                      <td>{m.runCount}</td>
                      <td>{m.successRate}%</td>
                      <td style={{ textAlign: 'right' }}>{fmtNum(m.totalTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data.resourceDistribution.topSkills.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: 'var(--ds-text-secondary)' }}>
                高频技能调用
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {data.resourceDistribution.topSkills.map((sk) => (
                  <span key={sk.skillSlug} className="badge">
                    {sk.skillSlug} · {sk.runs}次 ({sk.successRate}%)
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="campus-panel">
          <div className="campus-panel-title">实时运行态（当前在跑：{data.liveRunning.length}）</div>
          {data.liveRunning.length === 0 ? (
            <div className="campus-empty-hint">当前无正在执行的后台任务或长对话，系统运行平稳。</div>
          ) : (
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>类型</th>
                    <th>任务标题</th>
                    <th>发起人</th>
                    <th>模型</th>
                  </tr>
                </thead>
                <tbody>
                  {data.liveRunning.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <span className="campus-status-pill info">
                          {item.kind === 'campus_task' ? '开放任务' : '工作台'}
                        </span>
                      </td>
                      <td>{item.title}</td>
                      <td>{item.actorName}</td>
                      <td><code>{item.model || '-'}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
