import React, { useCallback, useEffect, useState } from 'react';
import type {
  CampusGovernanceSettingsDTO,
  KnowledgeBaseDTO,
  OntologyProposalDTO,
  OrgDepartmentDTO,
  OrgMajorDTO
} from '@teachcub/shared';
import {
  Check,
  Database,
  Link2,
  Loader2,
  Network,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  X
} from 'lucide-react';
import { api, ApiError } from '../../api/client';

interface AdminResourceExtrasProps {
  mode: 'ontology-kb' | 'bots' | 'connectors' | 'rules';
  departments: OrgDepartmentDTO[];
  majors: OrgMajorDTO[];
  onNotify: (msg: string, type?: 'info' | 'error') => void;
  onRefreshReviews?: () => void;
}

export const AdminResourceExtrasPanel: React.FC<AdminResourceExtrasProps> = ({
  mode,
  departments,
  majors,
  onNotify,
  onRefreshReviews
}) => {
  const [loading, setLoading] = useState(true);
  const [kbs, setKbs] = useState<KnowledgeBaseDTO[]>([]);
  const [proposals, setProposals] = useState<OntologyProposalDTO[]>([]);
  const [bots, setBots] = useState<
    Array<{
      id: string;
      slug: string;
      name: string;
      short_title: string;
      role_type: string;
      visibility: string;
      enabled: number;
      installed: number;
      is_builtin: number;
    }>
  >([]);
  const [connectors, setConnectors] = useState<
    Array<{
      id: string;
      name: string;
      preset_id: string;
      endpoint_url: string;
      auth_type: string;
      visibility: string;
      enabled: number;
      last_status: string;
      updated_at: string;
    }>
  >([]);
  const [govSettings, setGovSettings] = useState<CampusGovernanceSettingsDTO | null>(null);
  const [savingRules, setSavingRules] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === 'ontology-kb') {
        const [kbRes, propRes] = await Promise.all([
          api.listKnowledgeBases(),
          api.listOntologyProposals()
        ]);
        setKbs(kbRes.knowledgeBases);
        setProposals(propRes.proposals);
      } else if (mode === 'bots') {
        const res = await api.listAdminCampusBots();
        setBots(res.bots);
      } else if (mode === 'connectors') {
        const [connRes, govRes] = await Promise.all([
          api.listAdminCampusConnectors(),
          api.getCampusGovernanceSettings()
        ]);
        setConnectors(connRes.connectors);
        setGovSettings(govRes.settings);
      } else if (mode === 'rules') {
        const govRes = await api.getCampusGovernanceSettings();
        setGovSettings(govRes.settings);
      }
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '加载资源管理数据失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [mode, onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleProposalAction = async (
    proposalId: string,
    action: 'approve' | 'reject' | 'rollback'
  ) => {
    try {
      await api.decideOntologyProposal(proposalId, action);
      onNotify(
        action === 'approve'
          ? '已批准该本体变更并写入正式图谱'
          : action === 'reject'
            ? '已驳回该本体变更提案'
            : '已执行版本回滚'
      );
      await load();
      onRefreshReviews?.();
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '处理本体提案失败', 'error');
    }
  };

  if (loading && mode === 'rules' && !govSettings) {
    return (
      <div className="telo-loading-row">
        <Loader2 size={15} className="spin" />
        <span>正在加载规则配置…</span>
      </div>
    );
  }

  if (mode === 'ontology-kb') {
    const ontologyKbs = kbs.filter((k) => k.hasOntology);
    const pendingProposals = proposals.filter((p) => p.status === 'pending');

    return (
      <div className="admin-v21-stack" data-testid="admin-ontology-kb-panel">
        <div className="campus-panel">
          <div className="campus-panel-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>
              <Network size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
              内置本体知识库与专业权限绑定（共 {ontologyKbs.length} 个）
            </span>
            <button type="button" className="icon-btn sm" onClick={() => void load()} title="刷新">
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
            </button>
          </div>
          <p className="admin-v21-sub" style={{ marginBottom: 10 }}>
            内置本体库对普通师生前台只读；专业本体库严格按所属专业/院系权限隔离，校领导与管理员可看全校。
          </p>
          <div className="kb-table-wrap">
            <table className="kb-table">
              <thead>
                <tr>
                  <th>本体库名称</th>
                  <th>可见范围</th>
                  <th>绑定院系 / 专业</th>
                  <th>文档 / 实体</th>
                  <th>待审变更</th>
                </tr>
              </thead>
              <tbody>
                {ontologyKbs.map((kb) => (
                  <tr key={kb.id}>
                    <td>
                      <strong>{kb.name}</strong>
                      <div style={{ fontSize: 11.5, color: 'var(--ds-text-muted)' }}>
                        {kb.readonlyBuiltin ? '内置只读' : '可维护'} · {kb.majorCode || '全校通用'}
                      </div>
                    </td>
                    <td>
                      <select
                        className="select-input is-compact"
                        style={{ minWidth: 122 }}
                        value={kb.visibility || 'campus_shared'}
                        onChange={async (e) => {
                          try {
                            await api.updateKbOntologyScope(kb.id, { visibility: e.target.value });
                            onNotify('已更新本体库可见范围');
                            await load();
                          } catch (err) {
                            onNotify(err instanceof ApiError ? err.message : '更新失败', 'error');
                          }
                        }}
                      >
                        <option value="campus_shared">全校可见</option>
                        <option value="dept_shared">院系内可见</option>
                        <option value="major_shared">仅本专业可见</option>
                      </select>
                    </td>
                    <td>
                      <div className="admin-kb-scope-stack">
                        <select
                          className="select-input is-compact"
                          style={{ width: 162 }}
                          value={kb.deptId || ''}
                          onChange={async (e) => {
                            await api.updateKbOntologyScope(kb.id, { deptId: e.target.value || null });
                            onNotify('已更新绑定院系');
                            await load();
                          }}
                        >
                          <option value="">不限院系</option>
                          {departments.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.name}
                            </option>
                          ))}
                        </select>
                        <select
                          className="select-input is-compact"
                          style={{ width: 162 }}
                          value={kb.majorId || ''}
                          onChange={async (e) => {
                            await api.updateKbOntologyScope(kb.id, { majorId: e.target.value || null });
                            onNotify('已更新绑定专业');
                            await load();
                          }}
                        >
                          <option value="">不限专业</option>
                          {majors.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.code} {m.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </td>
                    <td>
                      {kb.fileCount} 文档 / {kb.ontologyEntityCount ?? 0} 实体
                    </td>
                    <td>
                      {(kb.pendingProposalCount ?? 0) > 0 ? (
                        <span className="campus-status-pill warn">{kb.pendingProposalCount} 条待审</span>
                      ) : (
                        <span className="campus-status-pill ok">无冲突</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="campus-panel">
          <div className="campus-panel-title">
            本体冲突变更待审列表（待审 {pendingProposals.length} / 全部 {proposals.length}）
          </div>
          {proposals.length === 0 ? (
            <div className="campus-empty-hint">当前暂无本体冲突变更提案。</div>
          ) : (
            <div className="admin-review-cards">
              {proposals.map((p) => (
                <div key={p.id} className="admin-review-card">
                  <div className="admin-review-card-top">
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span className={`campus-status-pill ${p.status === 'pending' ? 'warn' : p.status === 'approved' ? 'ok' : 'neutral'}`}>
                        {p.status === 'pending' ? '待审核' : p.status === 'approved' ? '已入图' : p.status === 'rolled_back' ? '已回滚' : '已驳回'}
                      </span>
                      <strong>{p.targetName}</strong>
                      <span className="badge muted">{p.kbName || p.kbId}</span>
                    </div>
                    <span style={{ fontSize: 11.5, color: 'var(--ds-text-muted)' }}>
                      来源：{p.submittedBy} · {p.createdAt.replace('T', ' ').slice(0, 16)}
                    </span>
                  </div>
                  <p className="admin-review-diff">{p.diffSummary}</p>
                  <p className="admin-review-reason">{p.reason}</p>
                  <div className="admin-review-actions">
                    {p.status === 'pending' && (
                      <>
                        <button
                          type="button"
                          className="btn xs primary"
                          onClick={() => void handleProposalAction(p.id, 'approve')}
                        >
                          <Check size={12} /> 批准入图
                        </button>
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => void handleProposalAction(p.id, 'reject')}
                        >
                          <X size={12} /> 驳回
                        </button>
                      </>
                    )}
                    {p.status === 'approved' && (
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() => void handleProposalAction(p.id, 'rollback')}
                      >
                        <RotateCcw size={12} /> 版本回滚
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

  if (mode === 'bots') {
    return (
      <div className="admin-v21-stack" data-testid="admin-bots-panel">
        <div className="admin-v21-section-head">
          <div>
            <h2>数字员工管理</h2>
            <p className="admin-v21-sub">统一上下架全校内置与自建数字员工，并与院系/专业资产分发联动生效</p>
          </div>
          <button type="button" className="icon-btn sm" onClick={() => void load()}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>
        <div className="campus-panel">
          <div className="kb-table-wrap">
            <table className="kb-table">
              <thead>
                <tr>
                  <th>数字员工</th>
                  <th>角色定位</th>
                  <th>类型</th>
                  <th>状态</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {bots.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong>{' '}
                      <code style={{ fontSize: 11 }}>{b.slug}</code>
                      <div style={{ fontSize: 11.5, color: 'var(--ds-text-muted)' }}>{b.short_title}</div>
                    </td>
                    <td>{b.role_type === 'coordinator' ? '空间总管' : '专职助手'}</td>
                    <td><span className="badge">{b.is_builtin ? '校级内置' : '自定义'}</span></td>
                    <td>
                      <span className={`campus-status-pill ${b.enabled ? 'ok' : 'neutral'}`}>
                        {b.enabled ? '已上架' : '已下架'}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="btn xs"
                        onClick={async () => {
                          try {
                            await api.toggleAdminCampusBot(b.id, { enabled: !b.enabled });
                            onNotify(`已${b.enabled ? '下架' : '上架'}「${b.name}」`);
                            await load();
                          } catch (err) {
                            onNotify(err instanceof ApiError ? err.message : '切换失败', 'error');
                          }
                        }}
                      >
                        {b.enabled ? '下架' : '上架'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'connectors') {
    return (
      <div className="admin-v21-stack" data-testid="admin-connectors-panel">
        <div className="admin-v21-section-head">
          <div>
            <h2>连接器与双 MCP 底座托管</h2>
            <p className="admin-v21-sub">统一托管 WeKnora 知识检索、内置/外部本体 MCP、联网搜索与教务产教连接器</p>
          </div>
          <button type="button" className="icon-btn sm" onClick={() => void load()}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>

        <div className="campus-two-col">
          <div className="campus-panel">
            <div className="campus-panel-title">
              <Database size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
              MCP 1 · WeKnora 原文与语义检索连接
            </div>
            <p className="admin-v21-sub" style={{ marginBottom: 10 }}>
              当前模式：
              <strong>
                {govSettings?.serviceStatus.weknoraMode === 'weknora'
                  ? '已接入外部 WeKnora 引擎'
                  : '本地知识库引擎（可在设置 → 检索模型接入 WeKnora）'}
              </strong>
            </p>
            <button
              type="button"
              className="btn xs"
              onClick={async () => {
                try {
                  await api.resetWeKnoraCircuit();
                  onNotify('已手动复位 WeKnora 检索熔断器');
                } catch (err) {
                  onNotify(err instanceof ApiError ? err.message : '复位失败', 'error');
                }
              }}
            >
              <RefreshCw size={12} /> 复位 WeKnora 熔断状态
            </button>
          </div>

          <div className="campus-panel">
            <div className="campus-panel-title">
              <Network size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
              MCP 2 · 独立本体 Docker 代理网关 & 只读协议端点
            </div>
            <p className="admin-v21-sub" style={{ marginBottom: 8 }}>
              标准 HTTP MCP 端点：<code>/api/mcp/ontology</code>（自动按当前用户专业与角色强制隔离）
            </p>
            <div style={{ fontSize: 12, color: 'var(--ds-text-muted)', lineHeight: 1.6 }}>
              独立本体 Docker 地址：
              <strong>
                {govSettings?.serviceStatus.externalOntologyUrl
                  ? `${govSettings.serviceStatus.externalOntologyUrl}（已配置 HMAC 签名透传）`
                  : '未配置 TELO_ONTOLOGY_SERVICE_URL（当前由首批 5 专业快照兜底运行）'}
              </strong>
            </div>
          </div>
        </div>

        <div className="campus-panel">
          <div className="campus-panel-title">
            <Link2 size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
            已配置外部连接器（共 {connectors.length} 个）
          </div>
          {connectors.length === 0 ? (
            <div className="campus-empty-hint">
              暂未添加额外外部 MCP 连接器。如需接入博查联网搜索或独立外部本体中台，可在个人/校级连接器面板新增并设为全校共享。
            </div>
          ) : (
            <div className="kb-table-wrap">
              <table className="kb-table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>端点地址</th>
                    <th>范围</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {connectors.map((c) => (
                    <tr key={c.id}>
                      <td><strong>{c.name}</strong></td>
                      <td><code style={{ fontSize: 11.5 }}>{c.endpoint_url}</code></td>
                      <td>{c.visibility}</td>
                      <td>
                        <span className={`campus-status-pill ${c.enabled ? 'ok' : 'neutral'}`}>
                          {c.enabled ? c.last_status || '已启用' : '已停用'}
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
    );
  }

  // mode === 'rules'
  return (
    <div className="admin-v21-stack" data-testid="admin-rules-panel">
      <div className="admin-v21-section-head">
        <div>
          <h2>校级规则与工作规范</h2>
          <p className="admin-v21-sub">统一配置全校默认 AI 工作规范、合规提示语与外部系统回调白名单</p>
        </div>
      </div>
      {govSettings && (
        <form
          className="campus-panel admin-v21-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setSavingRules(true);
            try {
              const res = await api.updateCampusGovernanceSettings({ rules: govSettings.rules });
              setGovSettings(res.settings);
              onNotify('校级规则已保存并生效');
            } catch (err) {
              onNotify(err instanceof ApiError ? err.message : '保存规则失败', 'error');
            } finally {
              setSavingRules(false);
            }
          }}
        >
          <div className="admin-form-field">
            <label>校级默认 AI 工作指令</label>
            <textarea
              className="text-input"
              rows={4}
              value={govSettings.rules.defaultGlobalInstructions}
              onChange={(e) =>
                setGovSettings((s) =>
                  s ? { ...s, rules: { ...s.rules, defaultGlobalInstructions: e.target.value } } : s
                )
              }
            />
          </div>
          <div className="admin-form-field">
            <label>前台工作台合规提醒文案</label>
            <input
              className="text-input"
              value={govSettings.rules.complianceNotice}
              onChange={(e) =>
                setGovSettings((s) =>
                  s ? { ...s, rules: { ...s.rules, complianceNotice: e.target.value } } : s
                )
              }
            />
          </div>
          <div className="admin-form-field">
            <label>
              <Shield size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
              Webhook 回调允许域名白名单（逗号分隔）
            </label>
            <input
              className="text-input"
              placeholder="例如：ruoyi.campus.edu.cn, oa.campus.edu.cn"
              value={govSettings.rules.callbackAllowlist}
              onChange={(e) =>
                setGovSettings((s) =>
                  s ? { ...s, rules: { ...s.rules, callbackAllowlist: e.target.value } } : s
                )
              }
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="btn sm primary" disabled={savingRules}>
              <Save size={13} />
              <span>{savingRules ? '保存中…' : '保存校级规则'}</span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
