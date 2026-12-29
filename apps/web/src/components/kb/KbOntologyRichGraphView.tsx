import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Check,
  ExternalLink,
  Maximize2,
  Network,
  Plus,
  Search,
  SlidersHorizontal,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type {
  BenchmarkPlanItem,
  ConceptInstancesPayload,
  OntologySemanticItem,
  OntologyWorkspaceSnapshot,
  TriColorNode
} from './ontologyWorkspaceTypes';

interface KbOntologyRichGraphViewProps {
  snapshot: OntologyWorkspaceSnapshot;
  canEditSemantics: boolean;
  onSaveSemantic: (termId: string | null, payload: Record<string, unknown>) => Promise<void>;
  onFetchConceptInstances: (conceptKey: string) => Promise<ConceptInstancesPayload | null>;
  onJumpToWiki: (slug: string) => void;
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

// Telo Theme 3 Harmonized Tri-Color Palette
const TRI_STYLE: Record<
  TriColorNode['kind'],
  { fill: string; stroke: string; text: string; badge: string; label: string; dotCls: string }
> = {
  concept: {
    fill: '#cdeab9',
    stroke: '#5d9e44',
    text: '#1d4612',
    badge: 'is-concept',
    label: '本体概念',
    dotCls: 'is-green'
  },
  property: {
    fill: '#c2dff5',
    stroke: '#4d8ec4',
    text: '#16436b',
    badge: 'is-prop',
    label: '规范参数',
    dotCls: 'is-blue'
  },
  instance: {
    fill: '#f6d96b',
    stroke: '#c98e16',
    text: '#634105',
    badge: 'is-inst',
    label: '业务实例',
    dotCls: 'is-gold'
  }
};

export const KbOntologyRichGraphView: React.FC<KbOntologyRichGraphViewProps> = ({
  snapshot,
  canEditSemantics,
  onSaveSemantic,
  onFetchConceptInstances,
  onJumpToWiki,
  onNotify
}) => {
  // Authorized roles can toggle between Graph & Semantic Rule Config inside Ontology tab
  const [subView, setSubView] = useState<'graph' | 'semantics'>('graph');
  const [triFilters, setTriFilters] = useState<{ concept: boolean; property: boolean; instance: boolean }>({
    concept: true,
    property: true,
    instance: true
  });
  const [triPos, setTriPos] = useState<Record<string, { x: number; y: number }>>({});
  const [selectedTriId, setSelectedTriId] = useState<string | null>(null);
  const [triFocusOnly, setTriFocusOnly] = useState(false);

  // Drill-down mode state
  const [drillState, setDrillState] = useState<{
    conceptKey: string;
    subMode: 'table' | 'bench_matrix' | '7elem';
    data: ConceptInstancesPayload | null;
  } | null>(null);
  const [benchmarkModal, setBenchmarkModal] = useState<BenchmarkPlanItem | null>(null);

  // Semantic Rule Config Table state (visible ONLY when canEditSemantics === true)
  const [semQuery, setSemQuery] = useState('');
  const [semCat, setSemCat] = useState('全部');
  const [semStatus, setSemStatus] = useState('全部');
  const [selectedTermId, setSelectedTermId] = useState<string | null>(null);
  const [isCreatingSem, setIsCreatingSem] = useState(false);
  const [fCat, setFCat] = useState('权威术语');
  const [fName, setFName] = useState('');
  const [fDef, setFDef] = useState('');
  const [fRule, setFRule] = useState('');
  const [fSyn, setFSyn] = useState('');
  const [fConcept, setFConcept] = useState('培养规范');
  const [fSrc, setFSrc] = useState('专业负责人审定');
  const [fNote, setFNote] = useState('');
  const [savingSem, setSavingSem] = useState(false);

  // Pan & zoom for Tri-Color canvas
  const triStageRef = useRef<HTMLDivElement>(null);
  const [triTf, setTriTf] = useState({ x: 30, y: 20, k: 0.92 });
  const dragRef = useRef<{
    mode: 'none' | 'pan' | 'node';
    nodeId: string | null;
    sx: number;
    sy: number;
    startX: number;
    startY: number;
    moved: boolean;
  }>({ mode: 'none', nodeId: null, sx: 0, sy: 0, startX: 0, startY: 0, moved: false });

  // Guard: non-privileged users never enter semantics config
  useEffect(() => {
    if (!canEditSemantics && subView === 'semantics') {
      setSubView('graph');
    }
  }, [canEditSemantics, subView]);

  // Reset positions & selection when switching major scope
  useEffect(() => {
    const pos: Record<string, { x: number; y: number }> = {};
    for (const n of snapshot.tri_color_graph?.nodes || []) {
      pos[n.id] = { x: n.x, y: n.y };
    }
    setTriPos(pos);
    const defaultNode =
      (snapshot.tri_color_graph?.nodes || []).find((n) => n.drill_7elem) ||
      snapshot.tri_color_graph?.nodes?.[0] ||
      null;
    setSelectedTriId(defaultNode?.id || null);
    setTriFocusOnly(false);
    setDrillState(null);
    setSelectedTermId(snapshot.semantics?.[0]?.term_id || null);
    setIsCreatingSem(false);
  }, [snapshot.scope, snapshot.tri_color_graph, snapshot.semantics]);

  const selectedTerm = useMemo<OntologySemanticItem | null>(() => {
    if (isCreatingSem) return null;
    return (snapshot.semantics || []).find((s) => s.term_id === selectedTermId) || null;
  }, [isCreatingSem, selectedTermId, snapshot.semantics]);

  useEffect(() => {
    if (isCreatingSem) {
      setFCat('权威术语');
      setFName('');
      setFDef('');
      setFRule('');
      setFSyn('');
      setFConcept(snapshot.concept_skeleton?.nodes?.[0]?.key || '培养规范');
      setFSrc('专业负责人审定');
      setFNote('');
    } else if (selectedTerm) {
      setFCat(selectedTerm.category || '权威术语');
      setFName(selectedTerm.term_name || '');
      setFDef(selectedTerm.standard_definition || '');
      setFRule(selectedTerm.formula_or_rule || '');
      setFSyn((selectedTerm.synonyms || []).join('、'));
      setFConcept(selectedTerm.related_concept || '培养规范');
      setFSrc(selectedTerm.authority_source || '');
      setFNote(selectedTerm.reviewer_note || '');
    }
  }, [isCreatingSem, selectedTerm, snapshot.concept_skeleton]);

  const triFitView = useCallback(() => {
    const wrap = triStageRef.current;
    const nodes = (snapshot.tri_color_graph?.nodes || []).filter((n) => triFilters[n.kind]);
    if (!wrap || nodes.length === 0) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      const p = triPos[n.id] || { x: n.x, y: n.y };
      minX = Math.min(minX, p.x - n.r - 18);
      maxX = Math.max(maxX, p.x + n.r + 18);
      minY = Math.min(minY, p.y - n.r - 18);
      maxY = Math.max(maxY, p.y + n.r + 18);
    }
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const vw = wrap.clientWidth || 920;
    const vh = wrap.clientHeight || 580;
    const k = Math.max(0.32, Math.min(1.14, Math.min((vw - 24) / w, (vh - 70) / h)));
    setTriTf({
      k,
      x: (vw - w * k) / 2 - minX * k,
      y: (vh - h * k) / 2 - minY * k + 6
    });
  }, [snapshot.tri_color_graph, triFilters, triPos]);

  useEffect(() => {
    if (subView === 'graph' && !drillState && Object.keys(triPos).length > 0) {
      const t = window.setTimeout(triFitView, 35);
      return () => window.clearTimeout(t);
    }
  }, [subView, drillState, snapshot.scope, triFitView, Object.keys(triPos).length]);

  const openDrill = useCallback(
    async (conceptKey: string, forcedSub?: string) => {
      let data: ConceptInstancesPayload | null = snapshot.instances_by_concept?.[conceptKey] || null;
      if (!data) {
        data = await onFetchConceptInstances(conceptKey);
      }
      if (!data) {
        onNotify(`暂无「${conceptKey}」的明细数据`, 'error');
        return;
      }
      const subMode: 'table' | 'bench_matrix' | '7elem' =
        forcedSub === '7elem'
          ? '7elem'
          : forcedSub === 'bench_matrix'
            ? 'bench_matrix'
            : forcedSub === 'table'
              ? 'table'
              : data.has_benchmark_matrix
                ? 'bench_matrix'
                : 'table';
      setDrillState({ conceptKey, subMode, data });
    },
    [snapshot.instances_by_concept, onFetchConceptInstances, onNotify]
  );

  const handleSaveSemantic = async (status: '已审定' | '待审定') => {
    if (!canEditSemantics || !fName.trim()) return;
    setSavingSem(true);
    try {
      await onSaveSemantic(isCreatingSem ? null : selectedTermId, {
        scope: snapshot.scope,
        category: fCat,
        term_name: fName.trim(),
        standard_definition: fDef.trim(),
        formula_or_rule: fRule.trim(),
        synonyms: fSyn
          .split(/[、,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
        related_concept: fConcept,
        authority_source: fSrc.trim(),
        reviewer_note: fNote.trim(),
        review_status: status
      });
      setIsCreatingSem(false);
    } finally {
      setSavingSem(false);
    }
  };

  const visTriNodes = useMemo(
    () => (snapshot.tri_color_graph?.nodes || []).filter((n) => triFilters[n.kind]),
    [snapshot.tri_color_graph, triFilters]
  );

  const visTriEdges = useMemo(() => {
    const idSet = new Set(visTriNodes.map((n) => n.id));
    return (snapshot.tri_color_graph?.edges || []).filter((e) => idSet.has(e.source) && idSet.has(e.target));
  }, [snapshot.tri_color_graph, visTriNodes]);

  const triHlSet = useMemo(() => {
    const set = new Set<string>();
    if (!selectedTriId) return set;
    set.add(selectedTriId);
    for (const e of visTriEdges) {
      if (e.source === selectedTriId) set.add(e.target);
      if (e.target === selectedTriId) set.add(e.source);
    }
    return set;
  }, [selectedTriId, visTriEdges]);

  const triNodeMap = useMemo(
    () => new Map((snapshot.tri_color_graph?.nodes || []).map((n) => [n.id, n])),
    [snapshot.tri_color_graph]
  );

  const selectedTriNode = useMemo(
    () => (snapshot.tri_color_graph?.nodes || []).find((n) => n.id === selectedTriId) || null,
    [snapshot.tri_color_graph, selectedTriId]
  );

  const selectedConceptMeta = useMemo(() => {
    const key = selectedTriNode?.concept_key;
    return (snapshot.concept_skeleton?.nodes || []).find((n) => n.key === key) || null;
  }, [selectedTriNode, snapshot.concept_skeleton]);

  const filteredSemantics = useMemo(() => {
    const ql = semQuery.trim().toLowerCase();
    return (snapshot.semantics || []).filter((s) => {
      if (semCat !== '全部' && s.category !== semCat) return false;
      if (semStatus !== '全部' && s.review_status !== semStatus) return false;
      if (ql) {
        const hay = `${s.term_name} ${s.standard_definition} ${s.formula_or_rule || ''} ${(s.synonyms || []).join(' ')} ${s.related_concept}`.toLowerCase();
        if (!hay.includes(ql)) return false;
      }
      return true;
    });
  }, [snapshot.semantics, semQuery, semCat, semStatus]);

  const reviewedCount = (snapshot.semantics || []).filter((s) => s.review_status === '已审定').length;
  const flagshipCourse = snapshot.active_major?.flagship_course || '示范核心课';

  // ---- Instance Drill-Down Mode ----
  if (drillState) {
    const { conceptKey, subMode: dSub, data } = drillState;
    const bm = data?.benchmark_matrix || snapshot.benchmark_plans;
    const sevenRows = snapshot.two_layer_graph?.layer2_course_7elem?.rows || [];

    return (
      <div className="kb-drill-shell" data-testid="kb-ontology-drill">
        <div className="kb-drill-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button type="button" className="btn sm" onClick={() => setDrillState(null)}>
              <ArrowLeft size={13} /> 返回本体图谱
            </button>
            <h3>
              {conceptKey} · {snapshot.active_major?.major_name}明细
            </h3>
            <span className="badge">共 {data?.count ?? 0} 条</span>
          </div>

          <div className="kb-rich-pills">
            {(data?.has_two_layer_drill || data?.has_7elem_table) && (
              <>
                <button
                  type="button"
                  className={`kb-rich-pill ${dSub === 'table' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: 'table' } : s))}
                >
                  课程清单
                </button>
                <button
                  type="button"
                  className={`kb-rich-pill ${dSub === '7elem' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: '7elem' } : s))}
                >
                  《{flagshipCourse}》七要素明细
                </button>
              </>
            )}
            {data?.has_benchmark_matrix && (
              <>
                <button
                  type="button"
                  className={`kb-rich-pill ${dSub === 'bench_matrix' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: 'bench_matrix' } : s))}
                >
                  标杆院校对标（{bm?.collected_count || 0} 校）
                </button>
                <button
                  type="button"
                  className={`kb-rich-pill ${dSub === 'table' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: 'table' } : s))}
                >
                  全部院校清册（{data.count} 校）
                </button>
              </>
            )}
          </div>
        </div>

        {data?.note && <p className="kb-rich-muted" style={{ margin: '0 0 10px' }}>{data.note}</p>}

        {dSub === 'bench_matrix' && bm ? (
          <div className="telo-lib-table-wrap">
            <table className="telo-lib-table">
              <thead>
                <tr>
                  <th>院校与标杆类别</th>
                  <th>对应专业与年级</th>
                  <th>总学分 / 学时</th>
                  <th>实践占比</th>
                  <th>选修占比</th>
                  <th>核心课程与改革亮点</th>
                  <th>原件详阅</th>
                </tr>
              </thead>
              <tbody>
                <tr className="kb-baseline-row">
                  <td>
                    <strong>{bm.school_baseline.school_name}</strong>
                    <div style={{ marginTop: 4 }}><span className="campus-status-pill ok">本校真源</span></div>
                  </td>
                  <td>{bm.school_baseline.program_name}</td>
                  <td><strong>{bm.school_baseline.total_credits} / {bm.school_baseline.total_hours}</strong></td>
                  <td><span className="campus-status-pill ok">{bm.school_baseline.practice_ratio}</span></td>
                  <td>{bm.school_baseline.elective_ratio}</td>
                  <td>共 {bm.school_baseline.course_count} 门课（17 门公基锁定、{bm.school_baseline.core_courses?.length || 0} 门核心课）</td>
                  <td><span className="badge brand">基准真源</span></td>
                </tr>
                {bm.plans.map((p) => (
                  <tr key={p.plan_id}>
                    <td>
                      <strong>{p.school_name}</strong>（{p.province}）
                      <div style={{ marginTop: 4 }}>
                        <span className={`campus-status-pill ${p.tier === '同层职业本科标杆' ? 'ok' : 'warn'}`}>{p.tier}</span>
                      </div>
                    </td>
                    <td>
                      {p.program_name}
                      <div className="kb-rich-muted" style={{ fontSize: 11 }}>{p.grade_year} · {p.source_completeness}</div>
                    </td>
                    <td>
                      <strong>{p.total_credits}</strong>
                      <div className="kb-rich-muted" style={{ fontSize: 11 }}>{p.total_hours}</div>
                    </td>
                    <td><strong>{p.practice_ratio}</strong></td>
                    <td>{p.elective_ratio}</td>
                    <td className="is-wrap-cell" style={{ maxWidth: 320 }}>
                      <div style={{ fontSize: 12 }}>
                        <strong>核心课：</strong>
                        {p.core_courses.slice(0, 5).join('、')}
                        {p.core_courses.length > 5 ? ` 等 ${p.core_courses.length} 门` : ''}
                      </div>
                      <div className="kb-rich-muted" style={{ fontSize: 11.5, marginTop: 3 }}>
                        {p.takeaway_for_shanke.slice(0, 74)}…
                      </div>
                    </td>
                    <td>
                      <button type="button" className="btn xs primary" onClick={() => setBenchmarkModal(p)}>
                        看对标详情
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : dSub === '7elem' ? (
          <div className="telo-lib-table-wrap">
            <table className="telo-lib-table">
              <thead>
                <tr>
                  <th>核心工作项目</th>
                  <th>课程典型任务</th>
                  <th>标准工作流程</th>
                  <th>课程核心职业能力</th>
                  <th>技能点</th>
                  <th>知识点</th>
                  <th>素养点</th>
                </tr>
              </thead>
              <tbody>
                {sevenRows.map((r, idx) => (
                  <tr key={idx}>
                    <td><strong>{r.proj_name}</strong></td>
                    <td><strong>{r.task_name}</strong></td>
                    <td><ul className="kb-compact-ul">{r.workflow_steps.map((s, i) => <li key={i}>{s}</li>)}</ul></td>
                    <td>{r.core_capability}</td>
                    <td><ul className="kb-compact-ul">{r.skills.map((s, i) => <li key={i}>{s}</li>)}</ul></td>
                    <td><ul className="kb-compact-ul">{r.knowledges.map((s, i) => <li key={i}>{s}</li>)}</ul></td>
                    <td><ul className="kb-compact-ul">{r.literacies.map((s, i) => <li key={i}>{s}</li>)}</ul></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="telo-lib-table-wrap">
            <table className="telo-lib-table">
              <thead>
                <tr>{(data?.columns || []).map((c) => <th key={c}>{c}</th>)}</tr>
              </thead>
              <tbody>
                {(data?.rows || []).map((row, idx) => (
                  <tr key={idx}>
                    {(data?.columns || []).map((c) => {
                      const val = row[c];
                      if (c === '公开人培状态' && row._plan_id) {
                        const foundPlan = bm?.plans?.find((p) => p.plan_id === row._plan_id);
                        return (
                          <td key={c}>
                            <button type="button" className="btn xs" onClick={() => foundPlan && setBenchmarkModal(foundPlan)}>
                              已采 · 看对标详情
                            </button>
                          </td>
                        );
                      }
                      return <td key={c}>{val !== undefined && val !== null ? String(val) : '—'}</td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {benchmarkModal && (
          <div className="modal-backdrop" onClick={() => setBenchmarkModal(null)}>
            <div className="dialog-box" style={{ maxWidth: 740, maxHeight: '84vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
              <div className="dialog-head">
                <h3>{benchmarkModal.school_name} · {benchmarkModal.program_name}</h3>
                <button type="button" className="icon-btn" onClick={() => setBenchmarkModal(null)}><X size={16} /></button>
              </div>
              <div className="dialog-body">
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className="badge brand">{benchmarkModal.tier} · {benchmarkModal.province}</span>
                  <span className="badge">{benchmarkModal.grade_year}</span>
                </div>
                <div className="kb-sim-grid-4">
                  <div className="kb-mini-stat"><span>总学分 / 学时</span><strong>{benchmarkModal.total_credits} / {benchmarkModal.total_hours}</strong></div>
                  <div className="kb-mini-stat"><span>实践占比</span><strong>{benchmarkModal.practice_ratio}</strong></div>
                  <div className="kb-mini-stat"><span>公共基础占比</span><strong>{benchmarkModal.public_ratio || '—'}</strong></div>
                  <div className="kb-mini-stat"><span>选修占比</span><strong>{benchmarkModal.elective_ratio}</strong></div>
                </div>
                <div className="kb-rich-source-box"><strong>直接借鉴要点：</strong>{benchmarkModal.takeaway_for_shanke}</div>
                {benchmarkModal.highlights && <div className="kb-rich-source-box"><strong>培养模式与特色：</strong>{benchmarkModal.highlights}</div>}
                <div className="kb-rich-source-box"><strong>专业核心课程（{benchmarkModal.core_courses.length} 门）：</strong>{benchmarkModal.core_courses.join('、')}</div>
                {benchmarkModal.source_url && (
                  <a className="btn sm primary" href={benchmarkModal.source_url} target="_blank" rel="noopener noreferrer" style={{ alignSelf: 'flex-start', textDecoration: 'none' }}>
                    <ExternalLink size={12} /> 访问高校官网出处
                  </a>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const inspectorEdgesIn = selectedTriNode ? visTriEdges.filter((e) => e.target === selectedTriNode.id) : [];
  const inspectorEdgesOut = selectedTriNode ? visTriEdges.filter((e) => e.source === selectedTriNode.id) : [];

  return (
    <div className="kb-ont-rich-shell" data-testid="kb-ontology-graph">
      {/* Subtle Permission-Gated Sub-View Bar: ONLY visible to Admins / Major Leads who can configure Agent semantics */}
      {canEditSemantics && (
        <div className="kb-ont-perm-bar" data-testid="kb-ontology-perm-bar">
          <div className="admin-v21-seg">
            <button
              type="button"
              className={subView === 'graph' ? 'active' : ''}
              onClick={() => setSubView('graph')}
            >
              <Network size={12} /> 本体图谱
            </button>
            <button
              type="button"
              data-testid="kb-ontology-semantics-tab"
              className={subView === 'semantics' ? 'active' : ''}
              onClick={() => setSubView('semantics')}
            >
              <SlidersHorizontal size={12} /> 语义口径配置（{reviewedCount}/{snapshot.semantics?.length || 0}）
            </button>
          </div>
          <span className="kb-rich-stat-text">
            {subView === 'semantics'
              ? '已审定的业务术语、计算公式与同义词会自动注入 Agent 上下文并供本体查询工具实时调用'
              : '点击画布右上角色标筛选类型，点击空白处取消高亮'}
          </span>
        </div>
      )}

      {subView === 'semantics' && canEditSemantics ? (
        /* ---------- Commercial Semantic Rule Config Table (Authorized Roles Only) ---------- */
        <div className="kb-sem-cfg-shell" data-testid="kb-semantic-config">
          <div className="kb-rich-toolbar">
            <div className="kb-rich-toolbar-left">
              <div className="admin-search-input" style={{ width: 240 }}>
                <Search size={14} />
                <input
                  placeholder="搜索术语、计算公式或同义词…"
                  value={semQuery}
                  onChange={(e) => setSemQuery(e.target.value)}
                />
              </div>
              <div className="kb-rich-pills">
                {['全部', '权威术语', '计算口径', '培养规范'].map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`kb-rich-pill ${semCat === c ? 'active' : ''}`}
                    onClick={() => setSemCat(c)}
                  >
                    {c}
                  </button>
                ))}
              </div>
            </div>

            <div className="kb-rich-toolbar-right">
              <select
                className="select-input is-compact"
                value={semStatus}
                onChange={(e) => setSemStatus(e.target.value)}
                aria-label="按审定状态筛选"
              >
                <option value="全部">全部状态</option>
                <option value="已审定">已审定（Agent 生效）</option>
                <option value="待审定">待审定</option>
              </select>
              <button
                type="button"
                className="btn xs primary"
                onClick={() => setIsCreatingSem(true)}
              >
                <Plus size={12} /> 新增口径
              </button>
            </div>
          </div>

          <div className="kb-rich-split">
            <div className="kb-rich-main">
              <div className="telo-lib-table-wrap">
                <table className="telo-lib-table">
                  <thead>
                    <tr>
                      <th style={{ width: '24%' }}>规范名称</th>
                      <th style={{ width: '13%' }}>分类</th>
                      <th>计算公式 / 约束规则</th>
                      <th style={{ width: '15%' }}>关联概念</th>
                      <th style={{ width: '12%' }}>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSemantics.length === 0 ? (
                      <tr>
                        <td colSpan={5} style={{ textAlign: 'center', color: 'var(--ds-text-muted)', padding: 24 }}>
                          暂无匹配的语义口径配置
                        </td>
                      </tr>
                    ) : (
                      filteredSemantics.map((item) => {
                        const active = !isCreatingSem && selectedTermId === item.term_id;
                        return (
                          <tr
                            key={item.term_id}
                            className={active ? 'kb-baseline-row' : undefined}
                            style={{ cursor: 'pointer' }}
                            onClick={() => {
                              setIsCreatingSem(false);
                              setSelectedTermId(item.term_id);
                            }}
                          >
                            <td>
                              <strong>{item.term_name}</strong>
                              {item.synonyms && item.synonyms.length > 0 && (
                                <div className="kb-rich-muted" style={{ fontSize: 11, marginTop: 2 }}>
                                  同义词：{item.synonyms.slice(0, 3).join('、')}
                                </div>
                              )}
                            </td>
                            <td><span className="badge">{item.category}</span></td>
                            <td className="is-wrap-cell" style={{ fontSize: 12.2, color: 'var(--ds-text-secondary)' }}>
                              {item.formula_or_rule || item.standard_definition}
                            </td>
                            <td><span className="badge">{item.related_concept}</span></td>
                            <td>
                              <span className={`campus-status-pill ${item.review_status === '已审定' ? 'ok' : 'warn'}`}>
                                {item.review_status}
                              </span>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <aside className="kb-rich-inspector">
              <div className="kb-rich-inspector-head">
                <h3>{isCreatingSem ? '新增 Agent 语义口径' : selectedTerm ? `编辑口径 · ${selectedTerm.term_name}` : '语义口径配置'}</h3>
              </div>

              {!isCreatingSem && !selectedTerm ? (
                <p className="kb-rich-muted">点击左侧表格任一词条，查看或审定 Agent 执行口径与公式。</p>
              ) : (
                <div className="kb-rich-form">
                  <div className="admin-form-field">
                    <label>分类</label>
                    <select className="field-select" value={fCat} onChange={(e) => setFCat(e.target.value)}>
                      <option value="权威术语">权威术语</option>
                      <option value="计算口径">计算口径</option>
                      <option value="培养规范">培养规范</option>
                    </select>
                  </div>
                  <div className="admin-form-field">
                    <label>规范中文名称</label>
                    <input className="text-input" value={fName} onChange={(e) => setFName(e.target.value)} />
                  </div>
                  <div className="admin-form-field">
                    <label>业务定义</label>
                    <textarea className="text-input" rows={3} value={fDef} onChange={(e) => setFDef(e.target.value)} />
                  </div>
                  <div className="admin-form-field">
                    <label>计算公式 / 硬约束口径（供 Agent 核算遵照）</label>
                    <textarea className="text-input" rows={3} value={fRule} onChange={(e) => setFRule(e.target.value)} />
                  </div>
                  <div className="admin-form-field">
                    <label>同义词（顿号或逗号分隔）</label>
                    <input className="text-input" value={fSyn} onChange={(e) => setFSyn(e.target.value)} />
                  </div>
                  <div className="admin-form-field">
                    <label>关联本体概念</label>
                    <select className="field-select" value={fConcept} onChange={(e) => setFConcept(e.target.value)}>
                      {(snapshot.concept_skeleton?.nodes || []).map((n) => (
                        <option key={n.key} value={n.key}>{n.key}</option>
                      ))}
                    </select>
                  </div>
                  <div className="admin-form-field">
                    <label>审定备注</label>
                    <input className="text-input" value={fNote} placeholder="记录本次口径修订说明（可选）" onChange={(e) => setFNote(e.target.value)} />
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn sm primary"
                      style={{ flex: 1 }}
                      disabled={savingSem || !fName.trim()}
                      onClick={() => void handleSaveSemantic('已审定')}
                    >
                      <Check size={13} /> 保存并生效
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={savingSem || !fName.trim()}
                      onClick={() => void handleSaveSemantic('待审定')}
                    >
                      存为待审
                    </button>
                  </div>
                </div>
              )}
            </aside>
          </div>
        </div>
      ) : (
        /* ---------- Clean Tri-Color Ontology Graph + Minimalist 3-Block Node Inspector ---------- */
        <div className="kb-rich-split">
          <div className="kb-rich-main">
            <div
              ref={triStageRef}
              className="kb-rich-stage kb-ont-stage-tall"
              onMouseDown={(e) => {
                if ((e.target as HTMLElement).closest('.kb-graph-node-hit, .kb-float-legend, .kb-float-zoom')) return;
                dragRef.current = {
                  mode: 'pan',
                  nodeId: null,
                  sx: e.clientX - triTf.x,
                  sy: e.clientY - triTf.y,
                  startX: e.clientX,
                  startY: e.clientY,
                  moved: false
                };
              }}
              onMouseMove={(e) => {
                if (dragRef.current.mode === 'node' && dragRef.current.nodeId) {
                  const nid = dragRef.current.nodeId;
                  const dx = (e.clientX - dragRef.current.sx) / triTf.k;
                  const dy = (e.clientY - dragRef.current.sy) / triTf.k;
                  if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragRef.current.moved = true;
                  dragRef.current.sx = e.clientX;
                  dragRef.current.sy = e.clientY;
                  setTriPos((prev) => ({
                    ...prev,
                    [nid]: { x: (prev[nid]?.x ?? 0) + dx, y: (prev[nid]?.y ?? 0) + dy }
                  }));
                } else if (dragRef.current.mode === 'pan') {
                  if (Math.hypot(e.clientX - dragRef.current.startX, e.clientY - dragRef.current.startY) > 4) {
                    dragRef.current.moved = true;
                  }
                  setTriTf((cur) => ({
                    ...cur,
                    x: e.clientX - dragRef.current.sx,
                    y: e.clientY - dragRef.current.sy
                  }));
                }
              }}
              onMouseUp={() => {
                if (dragRef.current.mode === 'pan' && !dragRef.current.moved && triFocusOnly) {
                  setTriFocusOnly(false);
                }
                dragRef.current.mode = 'none';
                dragRef.current.nodeId = null;
              }}
              onMouseLeave={() => {
                dragRef.current.mode = 'none';
                dragRef.current.nodeId = null;
              }}
              onWheel={(e) => {
                e.preventDefault();
                const f = e.deltaY < 0 ? 1.12 : 0.89;
                const rect = triStageRef.current?.getBoundingClientRect();
                if (!rect) return;
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;
                setTriTf((cur) => {
                  const nk = Math.max(0.35, Math.min(2.0, cur.k * f));
                  return {
                    k: nk,
                    x: mx - (mx - cur.x) * (nk / cur.k),
                    y: my - (my - cur.y) * (nk / cur.k)
                  };
                });
              }}
            >
              <svg className="kb-rich-svg">
                <defs>
                  <filter id="telo-tri-shadow" x="-20%" y="-20%" width="140%" height="140%">
                    <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="#1c1917" floodOpacity="0.11" />
                  </filter>
                  <marker id="telo-tri-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="#9c9488" />
                  </marker>
                  <marker id="telo-tri-arr-hl" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="#c9851c" />
                  </marker>
                </defs>
                <g transform={`translate(${triTf.x},${triTf.y}) scale(${triTf.k})`}>
                  {visTriEdges.map((e, idx) => {
                    const a = triNodeMap.get(e.source);
                    const b = triNodeMap.get(e.target);
                    if (!a || !b) return null;
                    const p1 = triPos[a.id] || { x: a.x, y: a.y };
                    const p2 = triPos[b.id] || { x: b.x, y: b.y };
                    const dx = p2.x - p1.x;
                    const dy = p2.y - p1.y;
                    const dist = Math.hypot(dx, dy) || 1;
                    const sx = p1.x + (dx / dist) * (a.r + 2);
                    const sy = p1.y + (dy / dist) * (a.r + 2);
                    const ex = p2.x - (dx / dist) * (b.r + 5);
                    const ey = p2.y - (dy / dist) * (b.r + 5);
                    const isHl = Boolean(selectedTriId && (e.source === selectedTriId || e.target === selectedTriId));
                    const dim = triFocusOnly && Boolean(selectedTriId) && !isHl;
                    const mx = (sx + ex) / 2;
                    const my = (sy + ey) / 2;
                    const lw = e.label.length * 10 + 10;

                    return (
                      <g key={`${e.source}-${e.target}-${idx}`} opacity={dim ? 0.25 : 0.92}>
                        <line
                          x1={sx}
                          y1={sy}
                          x2={ex}
                          y2={ey}
                          stroke={isHl ? '#c9851c' : 'var(--graph-edge-color, #aba296)'}
                          strokeWidth={isHl ? 2.2 : 1.25}
                          markerEnd={isHl ? 'url(#telo-tri-arr-hl)' : 'url(#telo-tri-arr)'}
                        />
                        <rect
                          x={mx - lw / 2}
                          y={my - 8}
                          width={lw}
                          height={15}
                          rx={4}
                          fill={isHl ? '#fef4d1' : 'var(--graph-lbl-bg, rgba(250,248,244,0.92))'}
                        />
                        <text
                          x={mx}
                          y={my + 3.5}
                          textAnchor="middle"
                          fontSize={isHl ? 10.5 : 9.5}
                          fontWeight={isHl ? 700 : 500}
                          fill={isHl ? '#8c5806' : 'var(--graph-edge-label, #5e564c)'}
                        >
                          {e.label}
                        </text>
                      </g>
                    );
                  })}

                  {visTriNodes.map((n) => {
                    const p = triPos[n.id] || { x: n.x, y: n.y };
                    const st = TRI_STYLE[n.kind];
                    const isSel = n.id === selectedTriId;
                    const isRel = triHlSet.has(n.id);
                    const dim = triFocusOnly && Boolean(selectedTriId) && !isRel;
                    const lines = n.label.split('\n');
                    const hasIcon = n.kind === 'property' || n.kind === 'instance';
                    const baseY = hasIcon ? (lines.length === 1 ? -4 : -9) : lines.length === 1 ? 4 : -3;

                    return (
                      <g
                        key={n.id}
                        transform={`translate(${p.x},${p.y})`}
                        className="kb-graph-node-hit"
                        style={{ cursor: 'pointer', opacity: dim ? 0.42 : 1 }}
                        onMouseDown={(ev) => {
                          ev.stopPropagation();
                          dragRef.current = {
                            mode: 'node',
                            nodeId: n.id,
                            sx: ev.clientX,
                            sy: ev.clientY,
                            startX: ev.clientX,
                            startY: ev.clientY,
                            moved: false
                          };
                        }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (dragRef.current.moved) return;
                          setSelectedTriId(n.id);
                          setTriFocusOnly(true);
                        }}
                      >
                        {isSel && <circle r={n.r + 6} fill="none" stroke="#c9851c" strokeWidth={2.8} />}
                        <circle
                          r={n.r}
                          fill={st.fill}
                          stroke={isSel ? '#c9851c' : st.stroke}
                          strokeWidth={isSel ? 2.4 : 1.6}
                          filter="url(#telo-tri-shadow)"
                        />
                        {lines.map((ln, idx) => (
                          <text
                            key={idx}
                            x={0}
                            y={baseY + idx * 13}
                            textAnchor="middle"
                            fontSize={n.kind === 'concept' ? 12 : 10.5}
                            fontWeight={n.kind === 'concept' || isSel ? 700 : 600}
                            fill={st.text}
                          >
                            {ln}
                          </text>
                        ))}
                        {n.kind === 'property' && (
                          <text x={0} y={n.r - 8} textAnchor="middle" fontSize={11} fontWeight={700} fill="#1d5d96">↔</text>
                        )}
                        {n.kind === 'instance' && (
                          <text x={0} y={n.r - 8} textAnchor="middle" fontSize={10} fill="#8c5806">◆</text>
                        )}
                      </g>
                    );
                  })}
                </g>
              </svg>

              <div className="kb-float-zoom">
                <button type="button" className="btn xs" onClick={() => setTriTf((c) => ({ ...c, k: Math.min(2.0, c.k * 1.18) }))} title="放大">
                  <ZoomIn size={13} />
                </button>
                <button type="button" className="btn xs" onClick={() => setTriTf((c) => ({ ...c, k: Math.max(0.35, c.k * 0.84) }))} title="缩小">
                  <ZoomOut size={13} />
                </button>
                <button type="button" className="btn xs" onClick={triFitView}>
                  <Maximize2 size={12} /> 居中适配
                </button>
              </div>

              {/* Clickable Legend Filter Pills (replaces bulky top checkboxes) */}
              <div className="kb-float-legend">
                {(['concept', 'property', 'instance'] as const).map((kind) => {
                  const st = TRI_STYLE[kind];
                  const active = triFilters[kind];
                  return (
                    <button
                      key={kind}
                      type="button"
                      className={`kb-legend-toggle ${active ? '' : 'is-off'}`}
                      onClick={() => setTriFilters((f) => ({ ...f, [kind]: !f[kind] }))}
                      title={`点击${active ? '隐藏' : '显示'}${st.label}`}
                    >
                      <i className={`kb-dot-tri ${st.dotCls}`} />
                      <span>{st.label}</span>
                    </button>
                  );
                })}
                <span style={{ opacity: 0.65 }}>· 滚轮缩放 / 拖拽节点 / 点空白取消高亮</span>
              </div>
            </div>
          </div>

          {/* Minimalist 3-Block Inspector Drawer (Description + Relations + Data/Source) */}
          <aside className="kb-rich-inspector" data-testid="kb-graph-node-drawer">
            {selectedTriNode ? (
              <>
                <div className="kb-rich-tags">
                  <span className={`kb-tri-pill ${TRI_STYLE[selectedTriNode.kind].badge}`}>
                    {TRI_STYLE[selectedTriNode.kind].label}
                  </span>
                  {selectedConceptMeta && (
                    <span className="badge">
                      {selectedConceptMeta.domain} · {selectedConceptMeta.key}
                    </span>
                  )}
                </div>

                <div>
                  <h3 className="kb-rich-title">
                    {selectedTriNode.label.replace(/\n(?=[0-9(])/g, ' ').replace(/\n/g, '')}
                  </h3>
                  <p className="kb-rich-desc">{selectedTriNode.desc}</p>
                </div>

                {/* Block 2: Related Nodes */}
                <div className="kb-rich-sec">
                  <div className="kb-rich-sec-title">
                    关联节点（{inspectorEdgesIn.length + inspectorEdgesOut.length}）
                  </div>
                  <div className="kb-chip-wrap">
                    {inspectorEdgesIn.map((e, i) => {
                      const src = triNodeMap.get(e.source);
                      return (
                        <button
                          key={`in-${i}`}
                          type="button"
                          className="kb-node-chip"
                          onClick={() => {
                            setSelectedTriId(e.source);
                            setTriFocusOnly(true);
                          }}
                        >
                          {src?.label.replace(/\n/g, '')} —{e.label}→
                        </button>
                      );
                    })}
                    {inspectorEdgesOut.map((e, i) => {
                      const dst = triNodeMap.get(e.target);
                      return (
                        <button
                          key={`out-${i}`}
                          type="button"
                          className="kb-node-chip"
                          onClick={() => {
                            setSelectedTriId(e.target);
                            setTriFocusOnly(true);
                          }}
                        >
                          —{e.label}→ {dst?.label.replace(/\n/g, '')}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Block 3: Underlying Records & Wiki/Semantic Trace */}
                <div className="kb-rich-sec">
                  <div className="kb-rich-sec-title">明细与溯源</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                    {selectedConceptMeta && (
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={() => void openDrill(selectedConceptMeta.key)}
                      >
                        查看「{selectedConceptMeta.key}」明细数据（{selectedConceptMeta.instance_count}）
                      </button>
                    )}
                    {selectedTriNode.drill_7elem && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => void openDrill('专业课程', '7elem')}
                      >
                        查看课程七要素明细
                      </button>
                    )}
                    {selectedTriNode.wiki_slug && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => onJumpToWiki(selectedTriNode.wiki_slug!)}
                      >
                        <BookOpen size={13} /> 阅读关联专题 Wiki
                      </button>
                    )}
                    {canEditSemantics && selectedTriNode.sem_id && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setSelectedTermId(selectedTriNode.sem_id!);
                          setIsCreatingSem(false);
                          setSubView('semantics');
                        }}
                      >
                        <SlidersHorizontal size={13} /> 配置此节点语义口径
                      </button>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <p className="kb-rich-muted">
                点击左侧任意节点，查看节点定义、上下游关联关系与对应明细数据。
              </p>
            )}
          </aside>
        </div>
      )}
    </div>
  );
};
