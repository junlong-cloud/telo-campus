import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AdminUserDTO,
  CampusAdminOverviewResponse,
  CampusResourceGrantDTO,
  CampusResourceType,
  CampusTaskDTO,
  HarnessObservabilityResponse,
  HarnessPolicyDTO,
  OrgDepartmentDTO,
  OrgMajorDTO,
  OrgMemberDTO,
  SkillDTO,
  TokenQuotaPeriod,
  TokenQuotaPolicyDTO,
  TokenQuotaScope,
  TokenUsageLedgerItemDTO
} from '@teachcub/shared';
import {
  Activity,
  AlertTriangle,
  Building2,
  Coins,
  Database,
  Download,
  Eye,
  FileText,
  Gauge,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Share2,
  Square,
  Trash2,
  X
} from 'lucide-react';
import { api, ApiError } from '../api/client';

interface CampusAdminConsoleProps {
  users: AdminUserDTO[];
  skills: SkillDTO[];
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

type CampusSubTab = 'overview' | 'org' | 'distribute' | 'quotas' | 'tasks' | 'harness';

const RESOURCE_TYPE_LABELS: Record<CampusResourceType, string> = {
  model: '模型服务',
  skill: '专业技能',
  bot: '数字助手',
  connector: '本体/MCP连接器',
  kb: '校级知识库'
};

const SCOPE_LABELS: Record<TokenQuotaScope, string> = {
  campus: '全校',
  dept: '院系',
  major: '专业',
  user: '个人'
};

const PERIOD_LABELS: Record<TokenQuotaPeriod, string> = {
  daily: '每日刷新',
  weekly: '每周刷新',
  monthly: '每月刷新'
};

const TASK_STATUS_LABELS: Record<string, { label: string; tone: string }> = {
  queued: { label: '排队中', tone: 'neutral' },
  thinking: { label: '推理中', tone: 'info' },
  tool_running: { label: '调用工具', tone: 'info' },
  waiting_clarification: { label: '待确认口径', tone: 'warn' },
  waiting_approval: { label: '待审批', tone: 'warn' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  timed_out: { label: '已超时', tone: 'err' },
  cancelled: { label: '已取消', tone: 'neutral' }
};

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function getLogEventTone(eventType: string): string {
  if (eventType === 'completed') return 'ok';
  if (eventType === 'failed' || eventType === 'timed_out' || eventType === 'callback_failed') return 'err';
  if (
    eventType === 'clarity_required' ||
    eventType === 'approval_required' ||
    eventType === 'waiting_clarification' ||
    eventType === 'waiting_approval'
  ) {
    return 'warn';
  }
  if (
    eventType === 'thinking' ||
    eventType === 'tool_start' ||
    eventType === 'delegate_progress' ||
    eventType === 'stage_confirmed' ||
    eventType === 'clarity_confirmed' ||
    eventType === 'approval_confirmed'
  ) {
    return 'info';
  }
  return 'neutral';
}

export const CampusAdminConsole: React.FC<CampusAdminConsoleProps> = ({ users, skills, onNotify }) => {
  const [subTab, setSubTab] = useState<CampusSubTab>('overview');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [overview, setOverview] = useState<CampusAdminOverviewResponse | null>(null);
  const [departments, setDepartments] = useState<OrgDepartmentDTO[]>([]);
  const [majors, setMajors] = useState<OrgMajorDTO[]>([]);
  const [members, setMembers] = useState<OrgMemberDTO[]>([]);
  const [policies, setPolicies] = useState<TokenQuotaPolicyDTO[]>([]);
  const [ledger, setLedger] = useState<TokenUsageLedgerItemDTO[]>([]);
  const [grants, setGrants] = useState<CampusResourceGrantDTO[]>([]);
  const [tasks, setTasks] = useState<CampusTaskDTO[]>([]);
  const [harnessMetrics, setHarnessMetrics] = useState<HarnessObservabilityResponse | null>(null);
  const [harnessPolicyForm, setHarnessPolicyForm] = useState<HarnessPolicyDTO>({
    prefixCacheOptimization: true,
    toolPruneEnabled: true,
    toolPruneKeepRecent: 4,
    toolPruneMaxChars: 420,
    contextCompactTriggerChars: 44000,
    maxTurnsDefault: 20
  });
  const [savingHarnessPolicy, setSavingHarnessPolicy] = useState(false);

  // Task detail drawer state
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedTaskDetail, setSelectedTaskDetail] = useState<CampusTaskDTO | null>(null);
  const [taskDetailLoading, setTaskDetailLoading] = useState(false);
  const [taskDetailError, setTaskDetailError] = useState<string | null>(null);
  const selectedTaskIdRef = useRef<string | null>(null);

  // Org forms
  const [deptCode, setDeptCode] = useState('');
  const [deptName, setDeptName] = useState('');
  const [majorDeptId, setMajorDeptId] = useState('');
  const [majorCode, setMajorCode] = useState('');
  const [majorName, setMajorName] = useState('');
  const [majorLevel, setMajorLevel] = useState('职业本科');
  const [memberUserId, setMemberUserId] = useState('');
  const [memberDeptId, setMemberDeptId] = useState('');
  const [memberMajorId, setMemberMajorId] = useState('');
  const [memberRole, setMemberRole] = useState('teacher');

  // Quota form
  const [qScope, setQScope] = useState<TokenQuotaScope>('campus');
  const [qScopeId, setQScopeId] = useState('all');
  const [qPeriod, setQPeriod] = useState<TokenQuotaPeriod>('monthly');
  const [qLimit, setQLimit] = useState('50000000');

  // Distribution form
  const [distType, setDistType] = useState<CampusResourceType>('skill');
  const [distResId, setDistResId] = useState('campus-bk-research');
  const [distResName, setDistResName] = useState('职业本科分步调研与附件生成');
  const [distScope, setDistScope] = useState<TokenQuotaScope>('campus');
  const [distScopeId, setDistScopeId] = useState('all');

  const loadSeqRef = useRef(0);

  const loadData = useCallback(async () => {
    const reqSeq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [ov, dRes, mRes, memRes, qRes, lRes, gRes, tRes, hRes] = await Promise.all([
        api.getCampusAdminOverview(),
        api.listCampusDepartments(),
        api.listCampusMajors(),
        api.listCampusOrgMembers(),
        api.listCampusQuotas(),
        api.listCampusLedger(40),
        api.listCampusResourceGrants(),
        api.listCampusTasks(50),
        api.getCampusHarnessMetrics(30).catch(() => null)
      ]);
      if (reqSeq !== loadSeqRef.current) return;
      setOverview(ov);
      setDepartments(dRes.departments);
      setMajors(mRes.majors);
      setMembers(memRes.members);
      setPolicies(qRes.policies);
      setLedger(lRes.ledger);
      setGrants(gRes.grants);
      setTasks(tRes.tasks);
      if (hRes) {
        setHarnessMetrics(hRes);
        setHarnessPolicyForm(hRes.policy);
      }
      setMajorDeptId((prev) =>
        prev && dRes.departments.some((d) => d.id === prev) ? prev : dRes.departments[0]?.id || ''
      );
      setMemberUserId((prev) =>
        prev && users.some((u) => u.id === prev) ? prev : users[0]?.id || ''
      );
    } catch (err) {
      if (reqSeq !== loadSeqRef.current) return;
      const msg = err instanceof ApiError ? err.message : '加载校级治理数据失败';
      setLoadError(msg);
      onNotify(msg, 'error');
    } finally {
      if (reqSeq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [onNotify, users]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    selectedTaskIdRef.current = selectedTaskId;
  }, [selectedTaskId]);

  const fetchTaskDetail = useCallback(async (taskId: string) => {
    setTaskDetailLoading(true);
    setTaskDetailError(null);
    try {
      const res = await api.getCampusTask(taskId);
      if (selectedTaskIdRef.current === taskId) {
        setSelectedTaskDetail(res.task);
      }
    } catch (err) {
      if (selectedTaskIdRef.current === taskId) {
        setTaskDetailError(err instanceof ApiError ? err.message : '加载任务详情与过程日志失败');
      }
    } finally {
      if (selectedTaskIdRef.current === taskId) {
        setTaskDetailLoading(false);
      }
    }
  }, []);

  const openTaskDetail = useCallback(
    (task: CampusTaskDTO) => {
      selectedTaskIdRef.current = task.taskId;
      setSelectedTaskId(task.taskId);
      setSelectedTaskDetail(task);
      void fetchTaskDetail(task.taskId);
    },
    [fetchTaskDetail]
  );

  const closeTaskDetail = useCallback(() => {
    selectedTaskIdRef.current = null;
    setSelectedTaskId(null);
    setSelectedTaskDetail(null);
    setTaskDetailError(null);
    setTaskDetailLoading(false);
  }, []);

  useEffect(() => {
    if (!selectedTaskId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeTaskDetail();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedTaskId, closeTaskDetail]);

  const handleCancelTask = useCallback(
    async (task: CampusTaskDTO) => {
      if (!window.confirm(`确认取消开放任务「${task.title}」？`)) return;
      try {
        const res = await api.cancelCampusTask(task.taskId);
        await loadData();
        if (selectedTaskIdRef.current === task.taskId) {
          setSelectedTaskDetail(res.task);
        }
        onNotify('已取消任务');
      } catch (err) {
        onNotify(err instanceof ApiError ? err.message : '取消任务失败', 'error');
      }
    },
    [loadData, onNotify]
  );

  const handleRetryTask = useCallback(
    async (task: CampusTaskDTO) => {
      try {
        const res = await api.retryCampusTask(task.taskId);
        await loadData();
        if (selectedTaskIdRef.current === task.taskId && res.task) {
          openTaskDetail(res.task);
        }
        onNotify('已重新提交任务');
      } catch (err) {
        onNotify(err instanceof ApiError ? err.message : '重新执行失败', 'error');
      }
    },
    [loadData, onNotify, openTaskDetail]
  );

  const maxTrendTokens = useMemo(
    () => Math.max(1, ...(overview?.dailyTrend || []).map((d) => d.tokens)),
    [overview]
  );

  const handleAddDept = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deptCode.trim() || !deptName.trim()) {
      onNotify('请填写院系代码和院系名称', 'error');
      return;
    }
    try {
      await api.upsertCampusDepartment({ code: deptCode.trim(), name: deptName.trim() });
      setDeptCode('');
      setDeptName('');
      await loadData();
      onNotify('已保存院系信息');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '保存院系失败', 'error');
    }
  };

  const handleAddMajor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!majorDeptId || !majorCode.trim() || !majorName.trim()) {
      onNotify('请先选择所属院系并填写专业代码与名称', 'error');
      return;
    }
    try {
      await api.upsertCampusMajor({
        deptId: majorDeptId,
        code: majorCode.trim(),
        name: majorName.trim(),
        degreeLevel: majorLevel
      });
      setMajorCode('');
      setMajorName('');
      await loadData();
      onNotify('已保存专业信息');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '保存专业失败', 'error');
    }
  };

  const handleBindMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memberUserId) {
      onNotify('请先选择要绑定归属的成员账号', 'error');
      return;
    }
    try {
      await api.upsertCampusOrgMember({
        userId: memberUserId,
        deptId: memberDeptId || null,
        majorId: memberMajorId || null,
        orgRole: memberRole
      });
      await loadData();
      onNotify('已更新成员院系与专业归属');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '更新成员归属失败', 'error');
    }
  };

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    const limitNum = Number(qLimit);
    if (!Number.isFinite(limitNum) || limitNum < 0) {
      onNotify('Token 上限必须为大于等于 0 的数字', 'error');
      return;
    }
    if (qScope !== 'campus' && !qScopeId) {
      onNotify('请先选择额度池归属对象（院系 / 专业 / 教师）', 'error');
      return;
    }
    try {
      await api.upsertCampusQuota({
        scopeType: qScope,
        scopeId: qScope === 'campus' ? 'all' : qScopeId,
        period: qPeriod,
        tokenLimit: limitNum,
        warnRatio: 0.8,
        enabled: true
      });
      await loadData();
      onNotify('已保存 Token 额度池策略');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '保存额度策略失败', 'error');
    }
  };

  const runAction = useCallback(
    async (fn: () => Promise<unknown>, okMsg: string, failMsg: string) => {
      try {
        await fn();
        await loadData();
        onNotify(okMsg);
      } catch (err) {
        onNotify(err instanceof ApiError ? err.message : failMsg, 'error');
      }
    },
    [loadData, onNotify]
  );

  const handleSaveDistribute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!distResId.trim() || !distResName.trim()) return;
    if (distScope !== 'campus' && !distScopeId) {
      onNotify(distScope === 'dept' ? '请先创建并选择目标院系' : '请先创建并选择目标专业', 'error');
      return;
    }
    try {
      await api.upsertCampusResourceGrant({
        resourceType: distType,
        resourceId: distResId.trim(),
        resourceName: distResName.trim(),
        scopeType: distScope,
        scopeId: distScope === 'campus' ? 'all' : distScopeId,
        enabled: true
      });
      await loadData();
      onNotify('已下发校级资产授权');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '下发资产授权失败', 'error');
    }
  };

  if (loading && !overview) {
    return (
      <div className="empty-panel">
        <Loader2 size={20} className="spin" color="var(--brand)" />
        <p className="empty-panel-desc">正在加载高校治理中心数据...</p>
      </div>
    );
  }

  if (!overview && loadError) {
    return (
      <div className="empty-panel">
        <p className="empty-panel-desc">{loadError}</p>
        <button type="button" className="btn primary sm" onClick={() => void loadData()}>
          <RefreshCw size={13} />
          重新加载
        </button>
      </div>
    );
  }

  return (
    <div className="admin-section">
      {/* Sub-navigation bar */}
      <div className="campus-subtabs">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`wb-kind-tab ${subTab === 'overview' ? 'active' : ''}`}
            onClick={() => setSubTab('overview')}
          >
            <Activity size={13} />
            <span>数据总览与审计</span>
          </button>
          <button
            type="button"
            className={`wb-kind-tab ${subTab === 'org' ? 'active' : ''}`}
            onClick={() => setSubTab('org')}
          >
            <Building2 size={13} />
            <span>院系与专业组织</span>
          </button>
          <button
            type="button"
            className={`wb-kind-tab ${subTab === 'distribute' ? 'active' : ''}`}
            onClick={() => setSubTab('distribute')}
          >
            <Share2 size={13} />
            <span>资产统一分发</span>
          </button>
          <button
            type="button"
            className={`wb-kind-tab ${subTab === 'quotas' ? 'active' : ''}`}
            onClick={() => setSubTab('quotas')}
          >
            <Coins size={13} />
            <span>额度池与消费账本</span>
          </button>
          <button
            type="button"
            className={`wb-kind-tab ${subTab === 'tasks' ? 'active' : ''}`}
            onClick={() => setSubTab('tasks')}
          >
            <Layers size={13} />
            <span>开放任务监控</span>
          </button>
          <button
            type="button"
            className={`wb-kind-tab ${subTab === 'harness' ? 'active' : ''}`}
            onClick={() => setSubTab('harness')}
          >
            <Gauge size={13} />
            <span>Harness 观测</span>
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="campus-db-pill" title="当前校级服务端数据库存储模式">
            <Database size={12} />
            <span>
              {overview?.dbDriver === 'mysql'
                ? overview.mysqlReady
                  ? overview.dbMode === 'mysql-primary'
                    ? 'MySQL 主库模式'
                    : 'MySQL 镜像模式'
                  : 'MySQL 待连通'
                : 'SQLite 本地开发模式'}
            </span>
          </span>
          <button type="button" className="icon-btn" onClick={() => void loadData()} title="刷新治理数据">
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {/* 1. Overview & AI Audit */}
      {subTab === 'overview' && overview && (
        <>
          <div className="admin-kpi-grid">
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">院系 / 专业覆盖</span>
              <strong className="admin-kpi-val">
                {overview.kpis.totalDepartments}
                <small> 院系 · {overview.kpis.totalMajors} 专业</small>
              </strong>
            </div>
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">开放任务总数 / 成功率</span>
              <strong className="admin-kpi-val">
                {overview.kpis.totalTasks}
                <small> · {overview.kpis.taskSuccessRate}%</small>
              </strong>
            </div>
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">近 30 天 Token 消耗</span>
              <strong className="admin-kpi-val">
                {fmtNum(overview.kpis.totalTokens30d)}
                <small> ≈ ¥{overview.kpis.estimatedCostCny30d.toFixed(2)}</small>
              </strong>
            </div>
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">活跃教师 / 额度预警</span>
              <strong className="admin-kpi-val">
                {overview.kpis.activeTeachers}
                <small> 人 · {overview.kpis.quotaAlertCount} 项预警</small>
              </strong>
            </div>
          </div>

          <div className="campus-two-col">
            <div className="campus-panel">
              <div className="campus-panel-title">近 7 日 Token 消耗与任务趋势</div>
              <div className="campus-bar-chart">
                {overview.dailyTrend.map((d) => {
                  const pct = Math.max(6, Math.round((d.tokens / maxTrendTokens) * 100));
                  return (
                    <div key={d.date} className="campus-bar-col" title={`${d.date}：${d.tasks} 次任务，${fmtNum(d.tokens)} Tokens`}>
                      <span className="campus-bar-val">{d.tasks > 0 ? `${d.tasks}次` : ''}</span>
                      <div className="campus-bar-track">
                        <div className="campus-bar-fill" style={{ height: `${pct}%` }} />
                      </div>
                      <span className="campus-bar-label">{d.date}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="campus-panel">
              <div className="campus-panel-title">院系 AI 算力与任务排行</div>
              {overview.deptRanking.length === 0 ? (
                <div className="campus-empty-hint">暂无院系数据，请先在「院系与专业组织」中添加院系或通过若依 SSO 自动同步。</div>
              ) : (
                <div className="kb-table-wrap">
                  <table className="kb-table">
                    <thead>
                      <tr>
                        <th>院系名称</th>
                        <th>成员数</th>
                        <th>任务数</th>
                        <th>近30天 Tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.deptRanking.map((r) => (
                        <tr key={r.deptId}>
                          <td>{r.deptName}</td>
                          <td>{r.activeUsers}</td>
                          <td>{r.taskCount}</td>
                          <td>{fmtNum(r.totalTokens)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          <div className="campus-panel">
            <div className="campus-panel-title">近期 AI 治理与任务审计流水</div>
            {overview.recentAudits.length === 0 ? (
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
                    {overview.recentAudits.slice(0, 12).map((a) => (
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
        </>
      )}

      {/* 2. Organization Hierarchy */}
      {subTab === 'org' && (
        <div className="campus-stack">
          <div className="campus-two-col">
            <div className="campus-panel">
              <div className="campus-panel-title">院系管理（共 {departments.length} 个）</div>
              <form className="campus-inline-form" onSubmit={handleAddDept}>
                <input
                  className="text-input"
                  placeholder="院系代码（如 D01）"
                  value={deptCode}
                  onChange={(e) => setDeptCode(e.target.value)}
                  required
                />
                <input
                  className="text-input"
                  placeholder="院系名称（如 服装与纺织学院）"
                  value={deptName}
                  onChange={(e) => setDeptName(e.target.value)}
                  required
                />
                <button type="submit" className="btn primary sm">
                  <Plus size={13} />
                  保存院系
                </button>
              </form>
              <div className="kb-table-wrap">
                <table className="kb-table">
                  <thead>
                    <tr>
                      <th>代码</th>
                      <th>院系名称</th>
                      <th>专业数</th>
                      <th>成员</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {departments.map((d) => (
                      <tr key={d.id}>
                        <td><code>{d.code}</code></td>
                        <td>{d.name}</td>
                        <td>{d.majorCount ?? 0}</td>
                        <td>{d.memberCount ?? 0}</td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="icon-btn"
                            title="删除院系"
                            onClick={() => {
                              if (!window.confirm(`确认删除院系「${d.name}」？`)) return;
                              void runAction(() => api.deleteCampusDepartment(d.id), '已删除院系', '删除院系失败');
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="campus-panel">
              <div className="campus-panel-title">专业教研室（共 {majors.length} 个）</div>
              <form className="campus-inline-form" onSubmit={handleAddMajor}>
                <select
                  className="text-input"
                  value={majorDeptId}
                  onChange={(e) => setMajorDeptId(e.target.value)}
                  required
                >
                  <option value="">选择所属院系</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
                <input
                  className="text-input"
                  placeholder="专业代码（如 280402）"
                  value={majorCode}
                  onChange={(e) => setMajorCode(e.target.value)}
                  required
                />
                <input
                  className="text-input"
                  placeholder="专业名称（如 服装工程技术）"
                  value={majorName}
                  onChange={(e) => setMajorName(e.target.value)}
                  required
                />
                <select className="text-input" value={majorLevel} onChange={(e) => setMajorLevel(e.target.value)}>
                  <option value="职业本科">职业本科</option>
                  <option value="高职专科">高职专科</option>
                  <option value="应用本科">应用本科</option>
                </select>
                <button type="submit" className="btn primary sm">
                  <Plus size={13} />
                  保存专业
                </button>
              </form>
              <div className="kb-table-wrap">
                <table className="kb-table">
                  <thead>
                    <tr>
                      <th>代码</th>
                      <th>专业名称</th>
                      <th>院系</th>
                      <th>层次</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {majors.map((m) => (
                      <tr key={m.id}>
                        <td><code>{m.code}</code></td>
                        <td>{m.name}</td>
                        <td>{m.deptName || m.deptId}</td>
                        <td>{m.degreeLevel}</td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="icon-btn"
                            title="删除专业"
                            onClick={() => {
                              if (!window.confirm(`确认删除专业「${m.name}」？`)) return;
                              void runAction(() => api.deleteCampusMajor(m.id), '已删除专业', '删除专业失败');
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <div className="campus-panel">
            <div className="campus-panel-title">教师归属与共享空间权限绑定</div>
            <form className="campus-inline-form" onSubmit={handleBindMember}>
              <select className="text-input" value={memberUserId} onChange={(e) => setMemberUserId(e.target.value)}>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName} ({u.username})
                  </option>
                ))}
              </select>
              <select
                className="text-input"
                value={memberDeptId}
                onChange={(e) => {
                  const nextDeptId = e.target.value;
                  setMemberDeptId(nextDeptId);
                  if (
                    nextDeptId &&
                    memberMajorId &&
                    !majors.some((m) => m.id === memberMajorId && m.deptId === nextDeptId)
                  ) {
                    setMemberMajorId('');
                  }
                }}
              >
                <option value="">不限院系</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
              <select className="text-input" value={memberMajorId} onChange={(e) => setMemberMajorId(e.target.value)}>
                <option value="">不限专业</option>
                {(memberDeptId ? majors.filter((m) => m.deptId === memberDeptId) : majors).map((m) => (
                  <option key={m.id} value={m.id}>{m.name} ({m.code})</option>
                ))}
              </select>
              <select className="text-input" value={memberRole} onChange={(e) => setMemberRole(e.target.value)}>
                <option value="teacher">普通教师</option>
                <option value="major_lead">专业带头人</option>
                <option value="dept_admin">院系管理员</option>
                <option value="campus_admin">校级管理员（需同步设为系统管理员方可进治理台）</option>
              </select>
              <button type="submit" className="btn primary sm">绑定归属</button>
            </form>
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>所属院系</th>
                    <th>所属专业</th>
                    <th>组织角色</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((mem) => (
                    <tr key={mem.id}>
                      <td>{mem.displayName || mem.username || mem.userId}</td>
                      <td>{mem.deptName || '—'}</td>
                      <td>{mem.majorName || '—'}</td>
                      <td><code>{mem.orgRole}</code></td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="icon-btn"
                          title="移除归属"
                          onClick={() => {
                            const label = mem.displayName || mem.username || mem.userId;
                            if (!window.confirm(`确认移除成员「${label}」的该条院系/专业归属？`)) return;
                            void runAction(() => api.deleteCampusOrgMember(mem.id), '已移除成员归属', '移除成员归属失败');
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 3. Unified Asset Distribution */}
      {subTab === 'distribute' && (
        <div className="campus-panel">
          <div className="campus-panel-title">资产统一分发（模型 / 技能 / 助手 / 本体连接器 / 知识库）</div>
          <p className="campus-panel-desc">
            参照校级平台集中治理模式，一次将校本技能包、产教融合本体连接器或模型额度下发给全校、指定院系或专业教研室。
          </p>
          <form className="campus-inline-form" onSubmit={handleSaveDistribute}>
            <select
              className="text-input"
              value={distType}
              onChange={(e) => {
                const nextType = e.target.value as CampusResourceType;
                setDistType(nextType);
                setDistResId('');
                setDistResName('');
              }}
            >
              {Object.entries(RESOURCE_TYPE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
            <input
              className="text-input"
              placeholder={
                distType === 'skill'
                  ? '资源标识：技能 slug（如 campus-bk-research）'
                  : distType === 'model'
                    ? '资源标识：模型名称（如 deepseek-flash）'
                    : distType === 'bot'
                      ? '资源标识：助手 slug（如 telo-bot 或自定义 slug）'
                      : distType === 'connector'
                        ? '资源标识：连接器 ID（如 conn_xxx）'
                        : '资源标识：知识库 ID（如 kb_xxx）'
              }
              value={distResId}
              list={distType === 'skill' ? 'campus-skill-suggestions' : undefined}
              onChange={(e) => {
                const val = e.target.value;
                setDistResId(val);
                if (distType === 'skill') {
                  const hit = skills.find((s) => s.slug === val);
                  if (hit) setDistResName(hit.label);
                }
              }}
              required
            />
            <datalist id="campus-skill-suggestions">
              {skills.slice(0, 30).map((s) => (
                <option key={s.slug} value={s.slug}>{s.label}</option>
              ))}
            </datalist>
            <input
              className="text-input"
              placeholder="显示名称"
              value={distResName}
              onChange={(e) => setDistResName(e.target.value)}
              required
            />
            <select
              className="text-input"
              value={distScope}
              onChange={(e) => {
                const next = e.target.value as TokenQuotaScope;
                setDistScope(next);
                setDistScopeId(
                  next === 'campus'
                    ? 'all'
                    : next === 'dept'
                      ? departments[0]?.id || ''
                      : majors[0]?.id || ''
                );
              }}
            >
              <option value="campus">全校共享</option>
              <option value="dept">指定院系</option>
              <option value="major">指定专业</option>
            </select>
            {distScope !== 'campus' && (
              <select className="text-input" value={distScopeId} onChange={(e) => setDistScopeId(e.target.value)}>
                {distScope === 'dept' ? (
                  departments.length === 0 ? (
                    <option value="">请先创建院系</option>
                  ) : (
                    departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)
                  )
                ) : majors.length === 0 ? (
                  <option value="">请先创建专业</option>
                ) : (
                  majors.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.code})</option>)
                )}
              </select>
            )}
            <button type="submit" className="btn primary sm">
              <Plus size={13} />
              下发授权
            </button>
          </form>

          <div className="kb-table-wrap">
            <table className="kb-table">
              <thead>
                <tr>
                  <th>资产类型</th>
                  <th>名称 / 标识</th>
                  <th>分发范围</th>
                  <th>更新人</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {grants.map((g) => (
                  <tr key={g.id}>
                    <td>{RESOURCE_TYPE_LABELS[g.resourceType]}</td>
                    <td>
                      <strong>{g.resourceName}</strong> <code style={{ fontSize: 11 }}>{g.resourceId}</code>
                    </td>
                    <td>{SCOPE_LABELS[g.scopeType]} · {g.scopeLabel || g.scopeId}</td>
                    <td>{g.updatedBy || '管理员'}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="icon-btn"
                        title="撤销分发"
                        onClick={() => {
                          if (!window.confirm(`确认撤销「${g.resourceName}」的分发授权？`)) return;
                          void runAction(
                            () => api.deleteCampusResourceGrant(g.id),
                            '已撤销资产分发',
                            '撤销资产分发失败'
                          );
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 4. Token Quota Pool & Consumption Ledger */}
      {subTab === 'quotas' && (
        <div className="campus-stack">
          <div className="campus-panel">
            <div className="campus-panel-title">共享 Token 额度池策略（周期自动刷新 · 超限自动拦截）</div>
            <form className="campus-inline-form" onSubmit={handleSaveQuota}>
              <select
                className="text-input"
                value={qScope}
                onChange={(e) => {
                  const next = e.target.value as TokenQuotaScope;
                  setQScope(next);
                  if (next === 'campus') setQScopeId('all');
                  else if (next === 'dept') setQScopeId(departments[0]?.id || '');
                  else if (next === 'major') setQScopeId(majors[0]?.id || '');
                  else setQScopeId(users[0]?.id || '');
                }}
              >
                <option value="campus">全校公共池</option>
                <option value="dept">院系额度池</option>
                <option value="major">专业额度池</option>
                <option value="user">教师个人额度</option>
              </select>
              {qScope !== 'campus' && (
                <select className="text-input" value={qScopeId} onChange={(e) => setQScopeId(e.target.value)}>
                  {qScope === 'dept' &&
                    (departments.length === 0 ? (
                      <option value="">请先创建院系</option>
                    ) : (
                      departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)
                    ))}
                  {qScope === 'major' &&
                    (majors.length === 0 ? (
                      <option value="">请先创建专业</option>
                    ) : (
                      majors.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)
                    ))}
                  {qScope === 'user' &&
                    (users.length === 0 ? (
                      <option value="">暂无可选教师</option>
                    ) : (
                      users.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)
                    ))}
                </select>
              )}
              <select className="text-input" value={qPeriod} onChange={(e) => setQPeriod(e.target.value as TokenQuotaPeriod)}>
                <option value="daily">每日刷新</option>
                <option value="weekly">每周刷新</option>
                <option value="monthly">每月刷新</option>
              </select>
              <input
                type="number"
                className="text-input"
                min={0}
                step={10000}
                value={qLimit}
                onChange={(e) => setQLimit(e.target.value)}
                placeholder="Token 上限"
                required
              />
              <button type="submit" className="btn primary sm">保存策略</button>
            </form>

            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>范围</th>
                    <th>周期</th>
                    <th>已用 / 上限</th>
                    <th>使用率</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {policies.map((p) => {
                    const ratio = p.tokenLimit > 0 ? Math.min(100, Math.round(((p.usedTokens || 0) / p.tokenLimit) * 100)) : 0;
                    return (
                      <tr key={p.id}>
                        <td>{SCOPE_LABELS[p.scopeType]} · {p.scopeLabel || p.scopeId}</td>
                        <td>{PERIOD_LABELS[p.period]}</td>
                        <td>{fmtNum(p.usedTokens || 0)} / {fmtNum(p.tokenLimit)}</td>
                        <td style={{ minWidth: 140 }}>
                          <div className="campus-progress-bar">
                            <div
                              className={`campus-progress-fill ${ratio >= 80 ? 'warn' : ''}`}
                              style={{ width: `${ratio}%` }}
                            />
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--ds-text-muted)' }}>{ratio}%</span>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="icon-btn"
                            title="删除策略"
                            onClick={() => {
                              if (!window.confirm('确认删除该 Token 额度策略？')) return;
                              void runAction(() => api.deleteCampusQuota(p.id), '已删除额度策略', '删除额度策略失败');
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="campus-panel">
            <div className="campus-panel-title">Token 消费明细账本（最近 {ledger.length} 笔）</div>
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>用户 / 院系</th>
                    <th>来源</th>
                    <th>模型</th>
                    <th>Tokens（入/出）</th>
                    <th>估算费用</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((item) => (
                    <tr key={item.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{item.createdAt.replace('T', ' ').slice(0, 16)}</td>
                      <td>{item.displayName || item.username || item.userId}{item.deptName ? ` · ${item.deptName}` : ''}</td>
                      <td><code>{item.source}</code></td>
                      <td><code>{item.model || '—'}</code></td>
                      <td>{fmtNum(item.totalTokens)} ({fmtNum(item.promptTokens)}/{fmtNum(item.completionTokens)})</td>
                      <td>¥{item.estimatedCostCny.toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 5. Open Tasks Monitor */}
      {subTab === 'tasks' && (
        <div className="campus-panel">
          <div className="campus-panel-title">开放 API 任务监控（/api/v1/tasks · 共 {tasks.length} 条）</div>
          <p className="campus-panel-desc">
            展示若依等校内业务系统提交的智能体任务状态、产物与 Token 消耗；点击任意任务行可展开详情抽屉排查过程日志、异常与回调状态。
          </p>
          {tasks.length === 0 ? (
            <div className="campus-empty-hint">暂无开放任务记录。外部系统向 POST /api/v1/tasks 提交任务后将实时呈现。</div>
          ) : (
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>任务标题</th>
                    <th>助手 / 技能</th>
                    <th>状态与阶段</th>
                    <th>Tokens / 耗时</th>
                    <th>产物</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((t) => {
                    const st = TASK_STATUS_LABELS[t.status] || { label: t.status, tone: 'neutral' };
                    const active = !['completed', 'failed', 'timed_out', 'cancelled'].includes(t.status);
                    const isSelected = selectedTaskId === t.taskId;
                    return (
                      <tr
                        key={t.taskId}
                        className={`campus-task-row ${isSelected ? 'active' : ''}`}
                        onClick={() => openTaskDetail(t)}
                      >
                        <td>
                          <div><strong>{t.title}</strong></div>
                          <div style={{ fontSize: 11, color: 'var(--ds-text-muted)' }}>
                            {t.taskId} · {t.createdAt.replace('T', ' ').slice(0, 16)}
                          </div>
                        </td>
                        <td>
                          <code>{t.botSlug}</code>
                          {t.skillSlug && <div style={{ fontSize: 11, color: 'var(--ds-text-muted)' }}>{t.skillSlug}</div>}
                        </td>
                        <td>
                          <span className={`campus-status-pill ${st.tone}`}>{st.label}</span>
                          <div style={{ fontSize: 11.5, color: 'var(--ds-text-muted)', marginTop: 2 }}>{t.currentPhase}</div>
                          {t.errorMessage && (
                            <div className="campus-task-inline-err" title={t.errorMessage}>
                              {t.errorMessage}
                            </div>
                          )}
                        </td>
                        <td>
                          {fmtNum(t.tokenStats.totalTokens)} · {(t.elapsedMs / 1000).toFixed(1)}s
                        </td>
                        <td>{t.artifacts.length} 份</td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button
                            type="button"
                            className="icon-btn"
                            title="查看详情与日志"
                            data-testid="campus-task-detail-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              openTaskDetail(t);
                            }}
                          >
                            <Eye size={13} />
                          </button>
                          {active ? (
                            <button
                              type="button"
                              className="icon-btn"
                              title="取消任务"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleCancelTask(t);
                              }}
                            >
                              <Square size={12} />
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="icon-btn"
                              title="重新执行"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleRetryTask(t);
                              }}
                            >
                              <RotateCcw size={13} />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {selectedTaskId && selectedTaskDetail && (() => {
            const detail = selectedTaskDetail;
            const st = TASK_STATUS_LABELS[detail.status] || { label: detail.status, tone: 'neutral' };
            const isActive = !['completed', 'failed', 'timed_out', 'cancelled'].includes(detail.status);
            const logs = detail.logs || [];
            const latestCallbackFail = [...logs].reverse().find((l) => l.eventType === 'callback_failed');
            return (
              <div
                className="campus-drawer-backdrop"
                onClick={(e) => {
                  if (e.target === e.currentTarget) closeTaskDetail();
                }}
              >
                <aside
                  className="campus-drawer"
                  role="dialog"
                  aria-label="开放任务详情"
                  data-testid="campus-task-detail-drawer"
                >
                  <div className="campus-drawer-header">
                    <div className="campus-drawer-title-wrap">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong className="campus-drawer-title">{detail.title}</strong>
                        <span className={`campus-status-pill ${st.tone}`}>{st.label}</span>
                      </div>
                      <div className="campus-drawer-sub">
                        <code>{detail.taskId}</code> · {detail.botSlug}
                        {detail.skillSlug ? ` / ${detail.skillSlug}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="icon-btn"
                        title="刷新任务详情"
                        onClick={() => void fetchTaskDetail(detail.taskId)}
                      >
                        <RefreshCw size={13} className={taskDetailLoading ? 'spin' : ''} />
                      </button>
                      {isActive ? (
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => void handleCancelTask(detail)}
                        >
                          <Square size={12} />
                          取消任务
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => void handleRetryTask(detail)}
                        >
                          <RotateCcw size={12} />
                          重新执行
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn"
                        title="关闭详情"
                        data-testid="campus-task-detail-close"
                        onClick={closeTaskDetail}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  </div>

                  <div className="campus-drawer-body">
                    <div className="campus-drawer-metrics">
                      <div className="campus-drawer-metric">
                        <span>当前阶段</span>
                        <strong>{detail.currentPhase || '—'}</strong>
                      </div>
                      <div className="campus-drawer-metric">
                        <span>模型与步数</span>
                        <strong>
                          {detail.modelUsed || detail.modelTier} · {detail.stepCount} 步
                        </strong>
                      </div>
                      <div className="campus-drawer-metric">
                        <span>Token 消耗</span>
                        <strong>
                          {fmtNum(detail.tokenStats.totalTokens)}
                          <small>
                            （入 {fmtNum(detail.tokenStats.promptTokens)} / 出 {fmtNum(detail.tokenStats.completionTokens)}）
                          </small>
                        </strong>
                      </div>
                      <div className="campus-drawer-metric">
                        <span>耗时与完成时间</span>
                        <strong>
                          {(detail.elapsedMs / 1000).toFixed(1)}s
                          {detail.finishedAt ? ` · ${detail.finishedAt.replace('T', ' ').slice(5, 16)}` : ''}
                        </strong>
                      </div>
                    </div>

                    {detail.errorMessage && (
                      <div className="campus-drawer-alert err" data-testid="campus-task-error-box">
                        <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                        <div>
                          <div className="campus-drawer-alert-title">任务异常信息</div>
                          <div className="campus-drawer-alert-body">{detail.errorMessage}</div>
                        </div>
                      </div>
                    )}

                    {latestCallbackFail && (
                      <div className="campus-drawer-alert warn" data-testid="campus-task-callback-warning">
                        <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                        <div>
                          <div className="campus-drawer-alert-title">Webhook 回调投递异常</div>
                          <div className="campus-drawer-alert-body">{latestCallbackFail.message}</div>
                        </div>
                      </div>
                    )}

                    {(detail.pendingClarification || detail.pendingApproval) && (
                      <div className="campus-drawer-alert warn">
                        <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                        <div>
                          <div className="campus-drawer-alert-title">
                            {detail.pendingClarification ? '等待业务方澄清确认' : '等待工具权限审批'}
                          </div>
                          <div className="campus-drawer-alert-body">
                            {detail.pendingClarification?.title || detail.pendingApproval?.summary || '请通过 POST /api/v1/tasks/:taskId/confirm 提交处理意见。'}
                          </div>
                        </div>
                      </div>
                    )}

                    {detail.resultSummary && (
                      <div className="campus-drawer-section">
                        <div className="campus-drawer-section-title">结果摘要</div>
                        <div className="campus-drawer-text-box">{detail.resultSummary}</div>
                      </div>
                    )}

                    <div className="campus-drawer-section" data-testid="campus-task-artifacts">
                      <div className="campus-drawer-section-title">产出文件（{detail.artifacts.length}）</div>
                      {detail.artifacts.length === 0 ? (
                        <div className="campus-drawer-empty">暂无产出文件</div>
                      ) : (
                        <div className="campus-artifact-list">
                          {detail.artifacts.map((art, idx) => (
                            <div key={`${art.fileId || art.name}-${idx}`} className="campus-artifact-item">
                              <div className="campus-artifact-info">
                                <FileText size={14} style={{ flexShrink: 0, color: 'var(--brand)' }} />
                                <span className="campus-artifact-name" title={art.name}>{art.name}</span>
                                <span className="campus-artifact-meta">{fmtBytes(art.sizeBytes)}</span>
                              </div>
                              {art.downloadUrl ? (
                                <a
                                  href={art.downloadUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="btn ghost sm"
                                >
                                  <Download size={12} />
                                  下载
                                </a>
                              ) : (
                                <span className="campus-artifact-meta">无下载链接</span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="campus-drawer-section" data-testid="campus-task-logs">
                      <div className="campus-drawer-section-title">过程日志时间线（{logs.length}）</div>
                      {taskDetailLoading && logs.length === 0 ? (
                        <div className="campus-drawer-empty">
                          <Loader2 size={14} className="spin" />
                          <span>正在加载执行日志...</span>
                        </div>
                      ) : taskDetailError ? (
                        <div className="campus-drawer-empty">
                          <span>{taskDetailError}</span>
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => void fetchTaskDetail(detail.taskId)}
                          >
                            重试加载
                          </button>
                        </div>
                      ) : logs.length === 0 ? (
                        <div className="campus-drawer-empty">暂无过程日志</div>
                      ) : (
                        <div className="campus-log-list">
                          {logs.map((log) => (
                            <div key={log.id} className="campus-log-item">
                              <div className="campus-log-meta">
                                <span className="campus-log-seq">#{log.seq}</span>
                                <span className={`campus-status-pill ${getLogEventTone(log.eventType)}`}>
                                  {log.eventType}
                                </span>
                                <span className="campus-log-time">
                                  {log.createdAt.replace('T', ' ').slice(5, 19)}
                                </span>
                              </div>
                              <div className="campus-log-msg">{log.message}</div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </aside>
              </div>
            );
          })()}
        </div>
      )}

      {/* 6. v0.20 Independent Harness Observability & Policy Control */}
      {subTab === 'harness' && (
        <div className="campus-stack" data-testid="campus-harness-panel">
          <div className="admin-kpi-grid">
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">前缀缓存命中率（近 30 天）</span>
              <strong className="admin-kpi-val">
                {harnessMetrics ? `${harnessMetrics.prefixCacheHitPct}%` : '--'}
                <small>
                  {' '}
                  缓存命中 {fmtNum(harnessMetrics?.cacheReadTokens ?? 0)} Tokens
                </small>
              </strong>
            </div>
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">Agent 运行总轮次 / 成功率</span>
              <strong className="admin-kpi-val">
                {harnessMetrics?.totalRuns ?? 0}
                <small> 次 · 成功率 {harnessMetrics?.successRatePct ?? 100}%</small>
              </strong>
            </div>
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">平均执行步数 / 耗时</span>
              <strong className="admin-kpi-val">
                {harnessMetrics?.avgStepsPerRun ?? 0}
                <small> 步 · {((harnessMetrics?.avgDurationMs ?? 0) / 1000).toFixed(1)}s</small>
              </strong>
            </div>
            <div className="admin-kpi-card">
              <span className="admin-kpi-label">上下文瘦身与防循环事件</span>
              <strong className="admin-kpi-val">
                {(harnessMetrics?.toolPruningEvents ?? 0) + (harnessMetrics?.compactionEvents ?? 0)}
                <small> 次瘦身 · {harnessMetrics?.loopBreakerEvents ?? 0} 次防死循环</small>
              </strong>
            </div>
          </div>

          <div className="campus-panel">
            <div className="campus-panel-title">Harness 运行策略热调优（DeepSeek-Flash / 通用模型）</div>
            <div className="harness-stat-strip">
              <span className="harness-stat-pill">
                旧工具结果裁剪：{harnessMetrics?.toolPruningEvents ?? 0} 次
              </span>
              <span className="harness-stat-pill">
                对话配对安全压缩：{harnessMetrics?.compactionEvents ?? 0} 次
              </span>
              <span className="harness-stat-pill">
                缓存写入：{fmtNum(harnessMetrics?.cacheWriteTokens ?? 0)} Tokens
              </span>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setSavingHarnessPolicy(true);
                try {
                  const res = await api.updateCampusHarnessPolicy(harnessPolicyForm);
                  setHarnessPolicyForm(res.policy);
                  const latest = await api.getCampusHarnessMetrics(30).catch(() => null);
                  if (latest) setHarnessMetrics(latest);
                  onNotify('Harness 运行策略已保存并生效');
                } catch (err) {
                  onNotify(err instanceof ApiError ? err.message : '保存 Harness 策略失败', 'error');
                } finally {
                  setSavingHarnessPolicy(false);
                }
              }}
            >
              <div className="harness-policy-grid">
                <label className="harness-toggle-row">
                  <input
                    type="checkbox"
                    checked={harnessPolicyForm.prefixCacheOptimization}
                    onChange={(e) =>
                      setHarnessPolicyForm((p) => ({ ...p, prefixCacheOptimization: e.target.checked }))
                    }
                  />
                  <span>启用前缀缓存稳定化（静态区/动态区分离）</span>
                </label>

                <label className="harness-toggle-row">
                  <input
                    type="checkbox"
                    checked={harnessPolicyForm.toolPruneEnabled}
                    onChange={(e) =>
                      setHarnessPolicyForm((p) => ({ ...p, toolPruneEnabled: e.target.checked }))
                    }
                  />
                  <span>启用旧工具冗长输出自动裁剪（DSH 策略）</span>
                </label>

                <div className="harness-policy-field">
                  <label htmlFor="hp-keep-recent">保留完整工具结果轮数</label>
                  <input
                    id="hp-keep-recent"
                    type="number"
                    min={1}
                    max={20}
                    className="text-input"
                    value={harnessPolicyForm.toolPruneKeepRecent}
                    onChange={(e) =>
                      setHarnessPolicyForm((p) => ({ ...p, toolPruneKeepRecent: Number(e.target.value) || 4 }))
                    }
                  />
                </div>

                <div className="harness-policy-field">
                  <label htmlFor="hp-max-chars">历史工具结果裁剪上限（字符）</label>
                  <input
                    id="hp-max-chars"
                    type="number"
                    min={120}
                    max={4000}
                    className="text-input"
                    value={harnessPolicyForm.toolPruneMaxChars}
                    onChange={(e) =>
                      setHarnessPolicyForm((p) => ({ ...p, toolPruneMaxChars: Number(e.target.value) || 420 }))
                    }
                  />
                </div>

                <div className="harness-policy-field">
                  <label htmlFor="hp-compact-chars">上下文自动压缩触发阈值（字符）</label>
                  <input
                    id="hp-compact-chars"
                    type="number"
                    min={12000}
                    max={200000}
                    className="text-input"
                    value={harnessPolicyForm.contextCompactTriggerChars}
                    onChange={(e) =>
                      setHarnessPolicyForm((p) => ({
                        ...p,
                        contextCompactTriggerChars: Number(e.target.value) || 44000
                      }))
                    }
                  />
                </div>

                <div className="harness-policy-field">
                  <label htmlFor="hp-max-turns">单轮任务默认最大工具步数</label>
                  <input
                    id="hp-max-turns"
                    type="number"
                    min={4}
                    max={60}
                    className="text-input"
                    value={harnessPolicyForm.maxTurnsDefault}
                    onChange={(e) =>
                      setHarnessPolicyForm((p) => ({ ...p, maxTurnsDefault: Number(e.target.value) || 20 }))
                    }
                  />
                </div>
              </div>

              <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end' }}>
                <button type="submit" className="btn primary sm" disabled={savingHarnessPolicy}>
                  <Save size={13} />
                  <span>{savingHarnessPolicy ? '保存中...' : '保存运行策略'}</span>
                </button>
              </div>
            </form>
          </div>

          <div className="campus-panel">
            <div className="campus-panel-title">分模型 Harness 效率对照（近 30 天）</div>
            {!harnessMetrics || harnessMetrics.byModel.length === 0 ? (
              <div className="campus-empty-hint">暂无模型运行观测样本，发起任务后将自动沉淀各模型缓存命中率与步数指标。</div>
            ) : (
              <div className="kb-table-wrap">
                <table className="kb-table">
                  <thead>
                    <tr>
                      <th>模型</th>
                      <th>运行次数</th>
                      <th>成功率</th>
                      <th>平均步数</th>
                      <th>平均耗时</th>
                      <th>输入 / 缓存命中</th>
                      <th>缓存命中率</th>
                    </tr>
                  </thead>
                  <tbody>
                    {harnessMetrics.byModel.map((m) => (
                      <tr key={m.model}>
                        <td><code>{m.model}</code></td>
                        <td>{m.runs}</td>
                        <td>{m.successRatePct}%</td>
                        <td>{m.avgSteps}</td>
                        <td>{(m.avgDurationMs / 1000).toFixed(1)}s</td>
                        <td>
                          {fmtNum(m.promptTokens)} / {fmtNum(m.cacheReadTokens)}
                        </td>
                        <td>
                          <span className={`campus-status-pill ${m.prefixCacheHitPct >= 40 ? 'ok' : 'info'}`}>
                            {m.prefixCacheHitPct}%
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
