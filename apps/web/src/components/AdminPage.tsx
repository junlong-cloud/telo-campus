import React, { useCallback, useEffect, useState } from 'react';
import type {
  AdminOverviewResponse,
  AdminSharedKbDTO,
  AdminUserDTO,
  CampusSsoProtocol,
  ExpertDTO,
  OrgDepartmentDTO,
  OrgMajorDTO,
  SkillDTO,
  UserDTO,
  UserRole
} from '@teachcub/shared';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  Building2,
  ClipboardCheck,
  Coins,
  Cpu,
  FileCheck,
  KeyRound,
  Link2,
  Loader2,
  MessageSquareHeart,
  PanelLeftOpen,
  RefreshCw,
  Scale,
  Shield,
  ShieldCheck,
  Sliders,
  Trash2,
  UserPlus,
  X
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import { ExpertAvatar, SkillLogo } from './ExpertAvatar';
import { CampusAdminConsole } from './CampusAdminConsole';
import { AdminAnalyticsPanel } from './admin/AdminAnalyticsPanel';
import { AdminUsageRecordsPanel } from './admin/AdminUsageRecordsPanel';
import { AdminResourceExtrasPanel } from './admin/AdminResourceExtrasPanel';
import { AdminSystemExtrasPanel } from './admin/AdminSystemExtrasPanel';

interface AdminPageProps {
  currentUser: UserDTO;
  sidebarCollapsed: boolean;
  embedMode?: boolean;
  onExpandSidebar: () => void;
  onBackToChat: () => void;
  onRefreshCatalogs: () => Promise<void>;
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

type AdminSection =
  | 'analytics'
  | 'usage-runs'
  | 'usage-ledger'
  | 'usage-audits'
  | 'res-models'
  | 'res-kb'
  | 'res-bots'
  | 'res-skills'
  | 'res-connectors'
  | 'res-rules'
  | 'sys-org'
  | 'sys-sso'
  | 'sys-reviews'
  | 'sys-security'
  | 'sys-notices'
  | 'sys-feedback';

const ROLE_LABELS: Record<UserRole, string> = {
  admin: '管理员',
  teacher: '教师',
  student: '学生'
};

interface NavGroupDef {
  id: string;
  label: string;
  items: Array<{
    id: AdminSection;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  }>;
}

export const AdminPage: React.FC<AdminPageProps> = ({
  currentUser,
  sidebarCollapsed,
  embedMode = false,
  onExpandSidebar,
  onBackToChat,
  onRefreshCatalogs,
  onNotify
}) => {
  const [section, setSection] = useState<AdminSection>('analytics');
  const [usageLiveTab, setUsageLiveTab] = useState<'records' | 'live'>('records');
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [allExperts, setAllExperts] = useState<ExpertDTO[]>([]);
  const [allSkills, setAllSkills] = useState<SkillDTO[]>([]);
  const [departments, setDepartments] = useState<OrgDepartmentDTO[]>([]);
  const [majors, setMajors] = useState<OrgMajorDTO[]>([]);
  const [pendingReviews, setPendingReviews] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // New user dialog
  const [createUserOpen, setCreateUserOpen] = useState(false);
  const [nuUsername, setNuUsername] = useState('');
  const [nuDisplayName, setNuDisplayName] = useState('');
  const [nuPassword, setNuPassword] = useState('');
  const [nuRole, setNuRole] = useState<UserRole>('teacher');
  const [savingUser, setSavingUser] = useState(false);

  // User expert scope drawer/modal
  const [scopeUser, setScopeUser] = useState<AdminUserDTO | null>(null);
  const [scopeRestricted, setScopeRestricted] = useState(false);
  const [scopeExpertIds, setScopeExpertIds] = useState<string[]>([]);
  const [savingScope, setSavingScope] = useState(false);

  // Governance form states (Models & SSO)
  const [defaultModel, setDefaultModel] = useState('deepseek-flash');
  const [dailyQuota, setDailyQuota] = useState(0);
  const [allowCustomProv, setAllowCustomProv] = useState(true);
  const [savingGov, setSavingGov] = useState(false);

  const [ssoEnabled, setSsoEnabled] = useState(false);
  const [ssoProtocol, setSsoProtocol] = useState<CampusSsoProtocol>('cas');
  const [ssoName, setSsoName] = useState('高校统一身份认证中心');
  const [ssoIssuer, setSsoIssuer] = useState('');
  const [ssoClientId, setSsoClientId] = useState('');
  const [ssoClientSecret, setSsoClientSecret] = useState('');
  const [ssoCallback, setSsoCallback] = useState('http://127.0.0.1:3100/api/auth/sso/callback');
  const [savingSso, setSavingSso] = useState(false);

  const refreshPendingReviews = useCallback(async () => {
    try {
      const res = await api.listCampusReviews('pending');
      setPendingReviews(res.pendingCount);
    } catch {
      // Non-blocking badge count
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, expRes, skRes, deptRes, majorRes, revRes] = await Promise.all([
        api.getAdminOverview(),
        api.listExperts(),
        api.listSkills(),
        api.listCampusDepartments().catch(() => ({ departments: [] as OrgDepartmentDTO[] })),
        api.listCampusMajors().catch(() => ({ majors: [] as OrgMajorDTO[] })),
        api.listCampusReviews('pending').catch(() => ({ pendingCount: 0, items: [] }))
      ]);
      setOverview(ov);
      setAllExperts(expRes.experts);
      setAllSkills(skRes.skills);
      setDepartments(deptRes.departments);
      setMajors(majorRes.majors);
      setPendingReviews(revRes.pendingCount);
      setDefaultModel(ov.governance.defaultModel);
      setDailyQuota(ov.governance.dailyMessageQuota);
      setAllowCustomProv(ov.governance.allowUserCustomProviders);
      setSsoEnabled(ov.governance.sso.enabled);
      setSsoProtocol(ov.governance.sso.protocol);
      setSsoName(ov.governance.sso.providerName);
      setSsoIssuer(ov.governance.sso.issuerUrl);
      setSsoClientId(ov.governance.sso.clientId);
      setSsoCallback(ov.governance.sso.callbackUrl);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载管理后台数据失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (currentUser.role !== 'admin') {
      setLoading(false);
      return;
    }
    void loadAll();
  }, [currentUser.role, loadAll]);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nuUsername.trim() || nuPassword.length < 6) return;
    setSavingUser(true);
    try {
      await api.adminCreateUser({
        username: nuUsername.trim(),
        displayName: nuDisplayName.trim() || nuUsername.trim(),
        password: nuPassword,
        role: nuRole
      });
      setCreateUserOpen(false);
      setNuUsername('');
      setNuDisplayName('');
      setNuPassword('');
      setNuRole('teacher');
      await loadAll();
      onNotify('已创建新账号');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '创建账号失败', 'error');
    } finally {
      setSavingUser(false);
    }
  };

  const handleRoleChange = async (u: AdminUserDTO, role: UserRole) => {
    try {
      await api.adminUpdateUser(u.id, { role });
      await loadAll();
      onNotify(`已将「${u.displayName}」角色调整为${ROLE_LABELS[role]}`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '调整角色失败', 'error');
    }
  };

  const handleToggleDisableUser = async (u: AdminUserDTO) => {
    try {
      await api.adminUpdateUser(u.id, { disabled: !u.disabled });
      await loadAll();
      onNotify(u.disabled ? `已恢复账号「${u.username}」` : `已停用账号「${u.username}」`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '更新账号状态失败', 'error');
    }
  };

  const handleDeleteUser = async (u: AdminUserDTO) => {
    try {
      await api.adminDeleteUser(u.id);
      await loadAll();
      onNotify(`已删除账号「${u.username}」`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '删除账号失败', 'error');
    }
  };

  const openExpertScopeModal = (u: AdminUserDTO) => {
    setScopeUser(u);
    if (u.allowedExpertIds === null) {
      setScopeRestricted(false);
      setScopeExpertIds(allExperts.map((e) => e.id));
    } else {
      setScopeRestricted(true);
      setScopeExpertIds(u.allowedExpertIds);
    }
  };

  const handleSaveExpertScope = async () => {
    if (!scopeUser) return;
    setSavingScope(true);
    try {
      await api.adminUpdateUser(scopeUser.id, {
        allowedExpertIds: scopeRestricted ? scopeExpertIds : null
      });
      setScopeUser(null);
      await loadAll();
      onNotify(`已更新「${scopeUser.displayName}」可用专家范围`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '保存专家授权失败', 'error');
    } finally {
      setSavingScope(false);
    }
  };

  const handleToggleGlobalExpert = async (expertId: string) => {
    if (!overview) return;
    const cur = new Set(overview.governance.disabledExpertIds);
    if (cur.has(expertId)) cur.delete(expertId);
    else cur.add(expertId);
    try {
      const { governance } = await api.adminUpdateGovernance({
        disabledExpertIds: Array.from(cur)
      });
      setOverview((prev) => (prev ? { ...prev, governance } : prev));
      await onRefreshCatalogs();
      onNotify(cur.has(expertId) ? '已对普通成员下架该专家' : '已对全体成员上架该专家');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '更新专家上架状态失败', 'error');
    }
  };

  const handleToggleGlobalSkill = async (skillId: string) => {
    if (!overview) return;
    const cur = new Set(overview.governance.disabledSkillIds);
    if (cur.has(skillId)) cur.delete(skillId);
    else cur.add(skillId);
    try {
      const { governance } = await api.adminUpdateGovernance({
        disabledSkillIds: Array.from(cur)
      });
      setOverview((prev) => (prev ? { ...prev, governance } : prev));
      onNotify(cur.has(skillId) ? '已对普通成员停用该能力' : '已恢复该能力');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '更新能力状态失败', 'error');
    }
  };

  const handleUpdateSharedKbAccess = async (
    kb: AdminSharedKbDTO,
    accessMode: 'all' | 'restricted',
    allowedUserIds: string[]
  ) => {
    try {
      const { sharedKb } = await api.adminUpdateSharedKbAccess(kb.id, {
        accessMode,
        allowedUserIds
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              sharedKbs: prev.sharedKbs.map((k) => (k.id === sharedKb.id ? sharedKb : k))
            }
          : prev
      );
      onNotify(`已更新共享知识库「${kb.name}」访问授权`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '更新知识库权限失败', 'error');
    }
  };

  const handleSaveModelPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGov(true);
    try {
      const { governance } = await api.adminUpdateGovernance({
        defaultModel: defaultModel.trim() || 'deepseek-flash',
        dailyMessageQuota: Math.max(0, Number(dailyQuota) || 0),
        allowUserCustomProviders: allowCustomProv
      });
      setOverview((prev) => (prev ? { ...prev, governance } : prev));
      onNotify('模型与配额策略已保存');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '保存策略失败', 'error');
    } finally {
      setSavingGov(false);
    }
  };

  const handleSaveSso = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSso(true);
    try {
      const { governance } = await api.adminUpdateGovernance({
        sso: {
          enabled: ssoEnabled,
          protocol: ssoProtocol,
          providerName: ssoName.trim() || '高校统一身份认证中心',
          issuerUrl: ssoIssuer.trim(),
          clientId: ssoClientId.trim(),
          hasClientSecret: overview?.governance.sso.hasClientSecret ?? false,
          clientSecretMasked: overview?.governance.sso.clientSecretMasked ?? '',
          callbackUrl: ssoCallback.trim()
        },
        ...(ssoClientSecret.trim() ? { ssoClientSecret: ssoClientSecret.trim() } : {})
      });
      setOverview((prev) => (prev ? { ...prev, governance } : prev));
      setSsoClientSecret('');
      onNotify('高校统一身份认证配置已保存');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '保存认证配置失败', 'error');
    } finally {
      setSavingSso(false);
    }
  };

  const navGroups: NavGroupDef[] = [
    {
      id: 'analytics',
      label: '数据分析',
      items: [{ id: 'analytics', label: '数据总览', icon: <BarChart3 size={15} /> }]
    },
    {
      id: 'usage',
      label: '使用记录',
      items: [
        { id: 'usage-runs', label: '任务与会话记录', icon: <Activity size={15} /> },
        { id: 'usage-ledger', label: 'Token 消费明细', icon: <Coins size={15} /> },
        { id: 'usage-audits', label: '操作审计日志', icon: <FileCheck size={15} /> }
      ]
    },
    {
      id: 'resources',
      label: '资源管理',
      items: [
        { id: 'res-models', label: '大模型', icon: <Cpu size={15} /> },
        { id: 'res-kb', label: '知识库', icon: <BookOpen size={15} /> },
        { id: 'res-bots', label: '数字员工', icon: <Bot size={15} /> },
        { id: 'res-skills', label: '技能', icon: <Sliders size={15} /> },
        { id: 'res-connectors', label: '连接器', icon: <Link2 size={15} /> },
        { id: 'res-rules', label: '规则', icon: <Scale size={15} /> }
      ]
    },
    {
      id: 'system',
      label: '系统设置',
      items: [
        { id: 'sys-org', label: '组织与权限', icon: <Building2 size={15} /> },
        { id: 'sys-sso', label: '身份认证', icon: <KeyRound size={15} /> },
        {
          id: 'sys-reviews',
          label: '审核中心',
          icon: <ClipboardCheck size={15} />,
          badge: pendingReviews > 0 ? pendingReviews : undefined
        },
        { id: 'sys-security', label: '安全设置', icon: <ShieldCheck size={15} /> },
        { id: 'sys-notices', label: '通知设置', icon: <Bell size={15} /> },
        { id: 'sys-feedback', label: '用户反馈', icon: <MessageSquareHeart size={15} /> }
      ]
    }
  ];

  if (currentUser.role !== 'admin') {
    return (
      <main className="main-pane">
        <div className="empty-home">
          <Shield size={28} color="var(--ds-warning)" />
          <h2>需要系统管理员权限</h2>
          <p>当前账号为普通成员角色，无法访问校级管理后台。</p>
          {!embedMode && (
            <button type="button" className="btn primary" onClick={onBackToChat}>
              返回工作台
            </button>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="main-pane" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <header className="conversation-topbar">
        <div className="topbar-left">
          {!embedMode && sidebarCollapsed && (
            <button
              type="button"
              className="icon-btn"
              title="展开侧边栏 (Ctrl+B)"
              onClick={onExpandSidebar}
            >
              <PanelLeftOpen size={16} />
            </button>
          )}
          <div className="topbar-breadcrumb">
            <Shield size={15} style={{ color: 'var(--brand)', flexShrink: 0 }} />
            <span className="crumb-title" style={{ cursor: 'default' }}>
              {embedMode ? 'Telo 校级智能体治理台' : '校级管理后台'}
            </span>
            <span className="badge brand">Telo-Campus</span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void loadAll()}
            disabled={loading}
            title="刷新后台数据"
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
          {!embedMode && (
            <button type="button" className="btn sm" onClick={onBackToChat}>
              <ArrowLeft size={14} />
              返回工作台
            </button>
          )}
        </div>
      </header>

      {loading && !overview ? (
        <div className="route-scroll">
          <div className="empty-panel">
            <Loader2 size={22} className="spin" color="var(--brand)" />
            <p className="empty-panel-desc">正在加载管理后台总览...</p>
          </div>
        </div>
      ) : error || !overview ? (
        <div className="route-scroll">
          <div className="empty-panel">
            <AlertCircle size={22} color="var(--ds-error)" />
            <div className="empty-panel-title">加载管理后台失败</div>
            <p className="empty-panel-desc">{error}</p>
            <button type="button" className="btn primary sm" onClick={() => void loadAll()}>
              重试
            </button>
          </div>
        </div>
      ) : (
        <div className="admin-4group-shell" data-testid="admin-4group-shell">
          <aside className="admin-4group-sidebar" aria-label="管理后台导航">
            {navGroups.map((group) => (
              <div key={group.id}>
                <div className="admin-4group-section-title">{group.label}</div>
                <div className="admin-4group-items">
                  {group.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`admin-nav-${item.id}`}
                      className={`admin-4group-item ${section === item.id ? 'active' : ''}`}
                      onClick={() => setSection(item.id)}
                    >
                      {item.icon}
                      <span>{item.label}</span>
                      {item.badge !== undefined && (
                        <span className="admin-4group-badge">{item.badge}</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </aside>

          <div className="admin-4group-content">
            {/* 1. 数据分析 */}
            {section === 'analytics' && <AdminAnalyticsPanel onNotify={onNotify} />}

            {/* 2. 使用记录 */}
            {section === 'usage-runs' && (
              <div className="admin-v21-stack">
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <div className="admin-v21-seg">
                    <button
                      type="button"
                      className={usageLiveTab === 'records' ? 'active' : ''}
                      onClick={() => setUsageLiveTab('records')}
                    >
                      历史会话与任务记录
                    </button>
                    <button
                      type="button"
                      className={usageLiveTab === 'live' ? 'active' : ''}
                      onClick={() => setUsageLiveTab('live')}
                    >
                      实时任务台监控
                    </button>
                  </div>
                </div>
                {usageLiveTab === 'records' ? (
                  <AdminUsageRecordsPanel
                    subView="runs"
                    departments={departments}
                    onNotify={onNotify}
                  />
                ) : (
                  <CampusAdminConsole
                    users={overview.users}
                    skills={allSkills}
                    forcedSubTab="tasks"
                    hideSubTabs
                    onNotify={onNotify}
                  />
                )}
              </div>
            )}

            {section === 'usage-ledger' && (
              <AdminUsageRecordsPanel
                subView="ledger"
                departments={departments}
                onNotify={onNotify}
              />
            )}

            {section === 'usage-audits' && (
              <AdminUsageRecordsPanel
                subView="audits"
                departments={departments}
                onNotify={onNotify}
              />
            )}

            {/* 3. 资源管理 */}
            {section === 'res-models' && (
              <div className="admin-v21-stack" data-testid="admin-res-models">
                <form className="admin-section" onSubmit={handleSaveModelPolicy}>
                  <div className="admin-v21-section-head">
                    <div>
                      <h2>大模型策略与配额池</h2>
                      <p className="admin-v21-sub">
                        统一管控全校推荐默认模型、个人模型接入权限及校/院/专业/个人四级 Token 配额池
                      </p>
                    </div>
                  </div>
                  <div className="settings-card">
                    <div className="form-grid-2">
                      <div>
                        <label className="field-label" htmlFor="adm-default-model">
                          空间推荐默认模型 ID
                        </label>
                        <input
                          id="adm-default-model"
                          className="field-input"
                          value={defaultModel}
                          onChange={(e) => setDefaultModel(e.target.value)}
                          placeholder="deepseek-flash"
                        />
                      </div>
                      <div>
                        <label className="field-label" htmlFor="adm-quota">
                          普通成员每日对话条数上限（0 表示不限制）
                        </label>
                        <input
                          id="adm-quota"
                          type="number"
                          min={0}
                          className="field-input"
                          value={dailyQuota}
                          onChange={(e) => setDailyQuota(Number(e.target.value))}
                        />
                      </div>
                    </div>

                    <div className="settings-row">
                      <div className="settings-row-info">
                        <div className="settings-row-label">允许普通成员添加自定义模型服务商</div>
                      </div>
                      <button
                        type="button"
                        className={`switch ${allowCustomProv ? 'on' : ''}`}
                        role="switch"
                        aria-checked={allowCustomProv}
                        onClick={() => setAllowCustomProv((v) => !v)}
                      />
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button type="submit" className="btn primary sm" disabled={savingGov}>
                        {savingGov && <Loader2 size={13} className="spin" />}
                        保存模型策略
                      </button>
                    </div>
                  </div>
                </form>

                <CampusAdminConsole
                  users={overview.users}
                  skills={allSkills}
                  forcedSubTab="quotas"
                  hideSubTabs
                  onNotify={onNotify}
                />
              </div>
            )}

            {section === 'res-kb' && (
              <div className="admin-v21-stack" data-testid="admin-res-kb">
                <AdminResourceExtrasPanel
                  mode="ontology-kb"
                  departments={departments}
                  majors={majors}
                  onNotify={onNotify}
                  onRefreshReviews={() => void refreshPendingReviews()}
                />

                <div className="admin-section">
                  <div className="admin-section-head">
                    <h3>共享知识库成员访问授权</h3>
                  </div>
                  {overview.sharedKbs.length === 0 ? (
                    <div className="empty-panel">
                      <BookOpen size={22} color="var(--brand)" />
                      <div className="empty-panel-title">暂无自定义共享知识库</div>
                      <p className="empty-panel-desc">
                        前往左侧「知识库」新建时选择「共享知识库」，即可在此统一配置成员访问权限。
                      </p>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      {overview.sharedKbs.map((kb) => (
                        <div key={kb.id} className="settings-card">
                          <div className="settings-card-head">
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <strong style={{ fontSize: 14.5 }}>{kb.name}</strong>
                                <span className="badge">{kb.fileCount} 个文件</span>
                                <span
                                  className={`badge ${kb.accessMode === 'all' ? 'success' : 'warning'}`}
                                >
                                  {kb.accessMode === 'all' ? '全体成员可见' : '指定成员可见'}
                                </span>
                              </div>
                              <div
                                style={{
                                  fontSize: 12.2,
                                  color: 'var(--ds-text-muted)',
                                  marginTop: 3
                                }}
                              >
                                {kb.description || '校本共享知识库'}
                              </div>
                            </div>
                            <div className="seg-control">
                              <button
                                type="button"
                                className={`seg-btn ${kb.accessMode === 'all' ? 'active' : ''}`}
                                onClick={() =>
                                  void handleUpdateSharedKbAccess(kb, 'all', kb.allowedUserIds)
                                }
                              >
                                全体成员
                              </button>
                              <button
                                type="button"
                                className={`seg-btn ${kb.accessMode === 'restricted' ? 'active' : ''}`}
                                onClick={() =>
                                  void handleUpdateSharedKbAccess(
                                    kb,
                                    'restricted',
                                    kb.allowedUserIds
                                  )
                                }
                              >
                                指定成员
                              </button>
                            </div>
                          </div>

                          {kb.accessMode === 'restricted' && (
                            <div className="admin-member-chips">
                              {overview.users
                                .filter((u) => u.role !== 'admin')
                                .map((u) => {
                                  const checked = kb.allowedUserIds.includes(u.id);
                                  return (
                                    <label
                                      key={u.id}
                                      className={`admin-member-chip ${checked ? 'selected' : ''}`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={() => {
                                          const next = checked
                                            ? kb.allowedUserIds.filter((x) => x !== u.id)
                                            : [...kb.allowedUserIds, u.id];
                                          void handleUpdateSharedKbAccess(kb, 'restricted', next);
                                        }}
                                      />
                                      <span>
                                        {u.displayName} (@{u.username})
                                      </span>
                                    </label>
                                  );
                                })}
                              {overview.users.filter((u) => u.role !== 'admin').length === 0 && (
                                <span style={{ fontSize: 12, color: 'var(--ds-text-faint)' }}>
                                  当前暂无普通教师或学生账号，请先在「系统设置 → 组织与权限」中新增成员。
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {section === 'res-bots' && (
              <div className="admin-v21-stack" data-testid="admin-res-bots">
                <AdminResourceExtrasPanel
                  mode="bots"
                  departments={departments}
                  majors={majors}
                  onNotify={onNotify}
                />
                <CampusAdminConsole
                  users={overview.users}
                  skills={allSkills}
                  forcedSubTab="distribute"
                  hideSubTabs
                  onNotify={onNotify}
                />
              </div>
            )}

            {section === 'res-skills' && (
              <div className="admin-v21-stack" data-testid="admin-res-skills">
                <div className="admin-v21-section-head">
                  <div>
                    <h2>技能与专业专家上下架管理</h2>
                    <p className="admin-v21-sub">控制全校成员可见的专家角色与技能目录启停状态</p>
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-card-title">高校专家·助手上架状态</div>
                  <div className="admin-toggle-grid">
                    {allExperts.map((exp) => {
                      const enabled = !overview.governance.disabledExpertIds.includes(exp.id);
                      return (
                        <div key={exp.id} className="admin-toggle-item">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                            <ExpertAvatar expertId={exp.id} size={34} />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 13, fontWeight: 580 }}>{exp.name}</div>
                              <div style={{ fontSize: 11.4, color: 'var(--ds-text-faint)' }}>
                                {exp.domain}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            className={`switch ${enabled ? 'on' : ''}`}
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`上下架 ${exp.name}`}
                            onClick={() => void handleToggleGlobalExpert(exp.id)}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-card-title">通用技能与扩展能力上架状态</div>
                  <div className="admin-toggle-grid">
                    {allSkills.map((sk) => {
                      const enabled = !overview.governance.disabledSkillIds.includes(sk.id);
                      return (
                        <div key={sk.id} className="admin-toggle-item">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                            <SkillLogo skill={sk} size={32} />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 13, fontWeight: 560 }}>{sk.label}</div>
                              <div style={{ fontSize: 11.2, color: 'var(--ds-text-faint)' }}>
                                {sk.name}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            className={`switch ${enabled ? 'on' : ''}`}
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`上下架 ${sk.label}`}
                            onClick={() => void handleToggleGlobalSkill(sk.id)}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {section === 'res-connectors' && (
              <AdminResourceExtrasPanel
                mode="connectors"
                departments={departments}
                majors={majors}
                onNotify={onNotify}
              />
            )}

            {section === 'res-rules' && (
              <AdminResourceExtrasPanel
                mode="rules"
                departments={departments}
                majors={majors}
                onNotify={onNotify}
              />
            )}

            {/* 4. 系统设置 */}
            {section === 'sys-org' && (
              <div className="admin-v21-stack" data-testid="admin-sys-org">
                <CampusAdminConsole
                  users={overview.users}
                  skills={allSkills}
                  forcedSubTab="org"
                  hideSubTabs
                  onNotify={onNotify}
                />

                <div className="admin-section">
                  <div className="admin-section-head">
                    <h3>成员账号与角色权限</h3>
                    <button
                      type="button"
                      className="btn primary sm"
                      onClick={() => setCreateUserOpen(true)}
                    >
                      <UserPlus size={14} />
                      新增成员账号
                    </button>
                  </div>

                  <div className="kb-table-wrap">
                    <table className="kb-table">
                      <thead>
                        <tr>
                          <th>姓名 / 用户名</th>
                          <th>角色</th>
                          <th>认证来源</th>
                          <th>可用专家</th>
                          <th>今日消息</th>
                          <th>状态</th>
                          <th style={{ textAlign: 'right' }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.users.map((u) => {
                          const isSelf = u.id === currentUser.id;
                          return (
                            <tr key={u.id}>
                              <td>
                                <div style={{ fontWeight: 580 }}>{u.displayName}</div>
                                <div style={{ fontSize: 11.5, color: 'var(--ds-text-faint)' }}>
                                  @{u.username}
                                  {isSelf ? '（当前账号）' : ''}
                                </div>
                              </td>
                              <td>
                                <select
                                  className="field-select"
                                  style={{
                                    height: 24,
                                    fontSize: 11.8,
                                    padding: '0 6px',
                                    width: 84,
                                    lineHeight: '22px'
                                  }}
                                  value={u.role}
                                  disabled={isSelf}
                                  onChange={(e) =>
                                    void handleRoleChange(u, e.target.value as UserRole)
                                  }
                                >
                                  <option value="admin">管理员</option>
                                  <option value="teacher">教师</option>
                                  <option value="student">学生</option>
                                </select>
                              </td>
                              <td>
                                <span className="mono-tag">
                                  {u.authSource === 'sso' ? '校园单点' : '独立账号'}
                                </span>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="btn xs"
                                  onClick={() => openExpertScopeModal(u)}
                                >
                                  {u.allowedExpertIds === null
                                    ? '全部可用'
                                    : `限 ${u.allowedExpertIds.length} 位专家`}
                                </button>
                              </td>
                              <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12.2 }}>
                                {u.dailyMessageCount}
                              </td>
                              <td>
                                {u.disabled ? (
                                  <span className="badge error">已停用</span>
                                ) : (
                                  <span className="badge success">正常</span>
                                )}
                              </td>
                              <td style={{ textAlign: 'right' }}>
                                <div style={{ display: 'inline-flex', gap: 6 }}>
                                  <button
                                    type="button"
                                    className="btn xs"
                                    disabled={isSelf}
                                    onClick={() => void handleToggleDisableUser(u)}
                                  >
                                    {u.disabled ? '恢复' : '停用'}
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    style={{ width: 26, height: 26 }}
                                    disabled={isSelf}
                                    title="删除账号"
                                    onClick={() => void handleDeleteUser(u)}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}

            {section === 'sys-sso' && (
              <form className="admin-v21-stack" data-testid="admin-sys-sso" onSubmit={handleSaveSso}>
                <div className="admin-v21-section-head">
                  <div>
                    <h2>高校统一身份认证接入（SSO）</h2>
                    <p className="admin-v21-sub">配置 CAS / OIDC / OAuth2 / 钉钉等校园统一身份认证通道</p>
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-row" style={{ borderTop: 'none', paddingTop: 0 }}>
                    <div className="settings-row-info">
                      <div className="settings-row-label">启用高校统一身份认证通道</div>
                    </div>
                    <button
                      type="button"
                      className={`switch ${ssoEnabled ? 'on' : ''}`}
                      role="switch"
                      aria-checked={ssoEnabled}
                      aria-label="启用高校统一身份认证"
                      onClick={() => setSsoEnabled((v) => !v)}
                    />
                  </div>

                  <div className="form-grid-2">
                    <div>
                      <label className="field-label" htmlFor="sso-proto">
                        认证协议类型
                      </label>
                      <select
                        id="sso-proto"
                        className="field-select"
                        value={ssoProtocol}
                        onChange={(e) => setSsoProtocol(e.target.value as CampusSsoProtocol)}
                      >
                        <option value="cas">CAS 3.0（高校最常用）</option>
                        <option value="oidc">OIDC / OpenID Connect</option>
                        <option value="oauth2">OAuth 2.0</option>
                        <option value="dingtalk">钉钉组织免登</option>
                      </select>
                    </div>
                    <div>
                      <label className="field-label" htmlFor="sso-name">
                        登录按钮显示名称
                      </label>
                      <input
                        id="sso-name"
                        className="field-input"
                        value={ssoName}
                        onChange={(e) => setSsoName(e.target.value)}
                        placeholder="例如：XX 大学统一身份认证"
                      />
                    </div>
                  </div>

                  <div className="form-grid-2">
                    <div>
                      <label className="field-label" htmlFor="sso-issuer">
                        学校认证中心地址（Issuer / CAS Base URL）
                      </label>
                      <input
                        id="sso-issuer"
                        className="field-input"
                        value={ssoIssuer}
                        onChange={(e) => setSsoIssuer(e.target.value)}
                        placeholder="https://authserver.university.edu.cn/authserver"
                      />
                    </div>
                    <div>
                      <label className="field-label" htmlFor="sso-cid">
                        应用标识（Client ID / Service ID）
                      </label>
                      <input
                        id="sso-cid"
                        className="field-input"
                        value={ssoClientId}
                        onChange={(e) => setSsoClientId(e.target.value)}
                        placeholder="telo-campus-web"
                      />
                    </div>
                  </div>

                  <div className="form-grid-2">
                    <div>
                      <label className="field-label" htmlFor="sso-secret">
                        应用密钥（Client Secret，加密存储）
                      </label>
                      <input
                        id="sso-secret"
                        type="password"
                        className="field-input"
                        value={ssoClientSecret}
                        onChange={(e) => setSsoClientSecret(e.target.value)}
                        placeholder={
                          overview.governance.sso.hasClientSecret
                            ? `已配置 (${overview.governance.sso.clientSecretMasked})，留空保持不变`
                            : '可选，按学校认证中心要求填写'
                        }
                      />
                    </div>
                    <div>
                      <label className="field-label" htmlFor="sso-cb">
                        回调地址（Callback URL）
                      </label>
                      <input
                        id="sso-cb"
                        className="field-input"
                        value={ssoCallback}
                        onChange={(e) => setSsoCallback(e.target.value)}
                      />
                    </div>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button type="submit" className="btn primary sm" disabled={savingSso}>
                      {savingSso && <Loader2 size={13} className="spin" />}
                      保存认证配置
                    </button>
                  </div>
                </div>
              </form>
            )}

            {section === 'sys-reviews' && (
              <AdminSystemExtrasPanel
                mode="reviews"
                onNotify={onNotify}
                onPendingReviewsChanged={setPendingReviews}
              />
            )}

            {section === 'sys-security' && (
              <AdminSystemExtrasPanel mode="security" onNotify={onNotify} />
            )}

            {section === 'sys-notices' && (
              <AdminSystemExtrasPanel mode="notices" onNotify={onNotify} />
            )}

            {section === 'sys-feedback' && (
              <AdminSystemExtrasPanel mode="feedback" onNotify={onNotify} />
            )}
          </div>
        </div>
      )}

      {/* Create User Modal */}
      {createUserOpen && (
        <div className="modal-backdrop" onMouseDown={() => setCreateUserOpen(false)}>
          <form
            className="dialog-box"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={handleCreateUser}
          >
            <div className="dialog-head">
              <h3>新增成员账号</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setCreateUserOpen(false)}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>
            <div className="dialog-body">
              <div>
                <label className="field-label" htmlFor="adm-nu-user">
                  登录用户名
                </label>
                <input
                  id="adm-nu-user"
                  className="field-input"
                  placeholder="例如：teacher_zhang"
                  value={nuUsername}
                  onChange={(e) => setNuUsername(e.target.value)}
                  autoFocus
                  required
                />
              </div>
              <div>
                <label className="field-label" htmlFor="adm-nu-name">
                  显示姓名
                </label>
                <input
                  id="adm-nu-name"
                  className="field-input"
                  placeholder="例如：张老师"
                  value={nuDisplayName}
                  onChange={(e) => setNuDisplayName(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="adm-nu-pass">
                  初始密码（至少 6 位）
                </label>
                <input
                  id="adm-nu-pass"
                  type="password"
                  className="field-input"
                  placeholder="设置初始登录密码"
                  value={nuPassword}
                  onChange={(e) => setNuPassword(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="field-label" htmlFor="adm-nu-role">
                  成员角色
                </label>
                <select
                  id="adm-nu-role"
                  className="field-select"
                  value={nuRole}
                  onChange={(e) => setNuRole(e.target.value as UserRole)}
                >
                  <option value="teacher">教师</option>
                  <option value="student">学生</option>
                  <option value="admin">管理员</option>
                </select>
              </div>
            </div>
            <div className="dialog-foot">
              <button type="button" className="btn" onClick={() => setCreateUserOpen(false)}>
                取消
              </button>
              <button
                type="submit"
                className="btn primary"
                disabled={savingUser || !nuUsername.trim() || nuPassword.length < 6}
              >
                {savingUser && <Loader2 size={13} className="spin" />}
                创建账号
              </button>
            </div>
          </form>
        </div>
      )}

      {/* User Expert Scope Modal */}
      {scopeUser && (
        <div className="modal-backdrop" onMouseDown={() => setScopeUser(null)}>
          <div
            className="dialog-box"
            style={{ maxWidth: 520 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="dialog-head">
              <h3>配置「{scopeUser.displayName}」可用专家</h3>
              <button type="button" className="icon-btn" onClick={() => setScopeUser(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="dialog-body">
              <div className="seg-control">
                <button
                  type="button"
                  className={`seg-btn ${!scopeRestricted ? 'active' : ''}`}
                  onClick={() => setScopeRestricted(false)}
                >
                  跟随全空间默认（全部可用）
                </button>
                <button
                  type="button"
                  className={`seg-btn ${scopeRestricted ? 'active' : ''}`}
                  onClick={() => setScopeRestricted(true)}
                >
                  仅限勾选的专家
                </button>
              </div>

              {scopeRestricted && (
                <div className="admin-member-chips" style={{ maxHeight: 260, overflowY: 'auto' }}>
                  {allExperts.map((exp) => {
                    const checked = scopeExpertIds.includes(exp.id);
                    return (
                      <label
                        key={exp.id}
                        className={`admin-member-chip ${checked ? 'selected' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setScopeExpertIds((prev) =>
                              checked ? prev.filter((id) => id !== exp.id) : [...prev, exp.id]
                            )
                          }
                        />
                        <span>{exp.name}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="dialog-foot">
              <button type="button" className="btn" onClick={() => setScopeUser(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={savingScope}
                onClick={() => void handleSaveExpertScope()}
              >
                {savingScope && <Loader2 size={13} className="spin" />}
                保存授权
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
};
