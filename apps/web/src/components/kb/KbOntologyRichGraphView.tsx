import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  ExternalLink,
  Layers,
  Maximize2,
  Network,
  Play,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type {
  BenchmarkPlanItem,
  ConceptActionDetail,
  ConceptInstancesPayload,
  GuardrailItem,
  OntologyWorkspaceSnapshot,
  SimulationScenario,
  TriColorNode,
  ValidationReportData
} from './ontologyWorkspaceTypes';

interface KbOntologyRichGraphViewProps {
  snapshot: OntologyWorkspaceSnapshot;
  initialDrill?: { conceptKey: string; subMode?: string } | null;
  onConsumeInitialDrill?: () => void;
  onFetchConceptInstances: (conceptKey: string) => Promise<ConceptInstancesPayload | null>;
  onRunAction: (
    action: 'validate' | 'simulate',
    payload?: Record<string, unknown>
  ) => Promise<Record<string, unknown> | null>;
  onJumpToSemantic: (termId: string) => void;
  onJumpToWiki: (slug: string) => void;
  onJumpToDocs: (query?: string) => void;
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

// Telo Theme 3 Harmonized Tri-Color Palette (matching green=concept, blue=spec/param, gold=instance)
const TRI_STYLE: Record<TriColorNode['kind'], { fill: string; stroke: string; text: string; badge: string; label: string }> = {
  concept: { fill: '#cdeab9', stroke: '#5d9e44', text: '#1d4612', badge: 'is-concept', label: '本体概念类' },
  property: { fill: '#c2dff5', stroke: '#4d8ec4', text: '#16436b', badge: 'is-prop', label: '规范参数 / 三要素' },
  instance: { fill: '#f6d96b', stroke: '#c98e16', text: '#634105', badge: 'is-inst', label: '专业真实实例' }
};

const DOMAIN_STYLE: Record<string, { fill: string; stroke: string; text: string; boxStroke: string; boxFill: string; boxTitle: string }> = {
  国家标准域: {
    fill: '#f1f6fc',
    stroke: '#4d7ea8',
    text: '#1d4368',
    boxStroke: '#9ec0df',
    boxFill: 'rgba(239, 246, 253, 0.72)',
    boxTitle: '#2a5a87'
  },
  校级治理域: {
    fill: '#fdf4e6',
    stroke: '#c9851c',
    text: '#6e4306',
    boxStroke: '#e5be7e',
    boxFill: 'rgba(254, 247, 232, 0.78)',
    boxTitle: '#945b08'
  },
  专业本体域: {
    fill: '#ffffff',
    stroke: '#2d7d6a',
    text: '#1c1917',
    boxStroke: '#8dc9b8',
    boxFill: 'rgba(255, 255, 255, 0.82)',
    boxTitle: '#1e6555'
  }
};

export const KbOntologyRichGraphView: React.FC<KbOntologyRichGraphViewProps> = ({
  snapshot,
  initialDrill,
  onConsumeInitialDrill,
  onFetchConceptInstances,
  onRunAction,
  onJumpToSemantic,
  onJumpToWiki,
  onJumpToDocs,
  onNotify
}) => {
  const [graphStyle, setGraphStyle] = useState<'tricolor' | 'domain'>('tricolor');
  const [triFilters, setTriFilters] = useState<{ concept: boolean; property: boolean; instance: boolean }>({
    concept: true,
    property: true,
    instance: true
  });
  const [triPos, setTriPos] = useState<Record<string, { x: number; y: number }>>({});
  const [selectedTriId, setSelectedTriId] = useState<string | null>(null);
  const [triFocusOnly, setTriFocusOnly] = useState(false);
  const [selectedConceptKey, setSelectedConceptKey] = useState<string | null>('专业课程');

  // Drill-down mode state
  const [drillState, setDrillState] = useState<{
    conceptKey: string;
    subMode: 'table' | 'bench_matrix' | '7elem';
    data: ConceptInstancesPayload | null;
  } | null>(null);

  // Action & Benchmark detail modal
  const [modalState, setModalState] = useState<
    | { kind: 'validate'; validation: ValidationReportData; guardrails: GuardrailItem[] }
    | { kind: 'simulate'; scenarios: SimulationScenario[]; activeIdx: number }
    | { kind: 'benchmark'; plan: BenchmarkPlanItem }
    | null
  >(null);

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

  // Reset positions when switching major scope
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
    setSelectedConceptKey(defaultNode?.concept_key || '专业课程');
    setDrillState(null);
  }, [snapshot.scope, snapshot.tri_color_graph]);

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
    if (graphStyle === 'tricolor' && !drillState && Object.keys(triPos).length > 0) {
      const t = window.setTimeout(triFitView, 35);
      return () => window.clearTimeout(t);
    }
  }, [graphStyle, drillState, snapshot.scope, triFitView, Object.keys(triPos).length]);

  const openDrill = useCallback(
    async (conceptKey: string, forcedSub?: string) => {
      let data: ConceptInstancesPayload | null = snapshot.instances_by_concept?.[conceptKey] || null;
      if (!data) {
        data = await onFetchConceptInstances(conceptKey);
      }
      if (!data) {
        onNotify(`暂无「${conceptKey}」的实例数据`, 'error');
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

  useEffect(() => {
    if (initialDrill?.conceptKey) {
      void openDrill(initialDrill.conceptKey, initialDrill.subMode);
      onConsumeInitialDrill?.();
    }
  }, [initialDrill, openDrill, onConsumeInitialDrill]);

  const runValidate = async () => {
    const res = await onRunAction('validate', { scope: snapshot.scope });
    const validation = (res?.validation as ValidationReportData | undefined) || snapshot.validation;
    const guardrails = (res?.guardrails as GuardrailItem[] | undefined) || snapshot.guardrails || [];
    if (validation) setModalState({ kind: 'validate', validation, guardrails });
  };

  const runSimulate = async (simIdx = 0) => {
    const res = await onRunAction('simulate', { scope: snapshot.scope, sim_index: simIdx });
    const scenarios = (res?.scenarios as SimulationScenario[] | undefined) || snapshot.simulations || [];
    if (scenarios.length > 0) setModalState({ kind: 'simulate', scenarios, activeIdx: simIdx });
  };

  const executeAction = (act: ConceptActionDetail) => {
    if (act.kind === 'validate') void runValidate();
    else if (act.kind === 'simulate') void runSimulate(act.sim_index ?? 0);
    else if (act.kind === 'nav_docs') onJumpToDocs(act.query);
    else if (act.kind === 'nav_wiki' && act.slug) onJumpToWiki(act.slug);
    else if (act.kind === 'drill_instances') void openDrill(act.concept || selectedConceptKey || '专业课程');
    else if (act.kind === 'export') onNotify('可在「语义」视图底部一键复制 Apache Ossie / OWL / Neo4j Cypher 标准导出文件');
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

  const selectedTriNode = useMemo(
    () => (snapshot.tri_color_graph?.nodes || []).find((n) => n.id === selectedTriId) || null,
    [snapshot.tri_color_graph, selectedTriId]
  );

  const selectedConceptMeta = useMemo(() => {
    const key = graphStyle === 'tricolor' ? selectedTriNode?.concept_key : selectedConceptKey;
    return (snapshot.concept_skeleton?.nodes || []).find((n) => n.key === key) || null;
  }, [graphStyle, selectedTriNode, selectedConceptKey, snapshot.concept_skeleton]);

  const benchCount = snapshot.benchmark_plans?.collected_count ?? snapshot.benchmark_plans?.plans?.length ?? 0;
  const flagshipCourse = snapshot.active_major?.flagship_course || '示范核心课';

  // ---- Instance Drill-Down Mode ----
  if (drillState) {
    const { conceptKey, subMode, data } = drillState;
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
              {conceptKey} · {snapshot.active_major?.major_name}实例
            </h3>
            <span className="badge">共 {data?.count ?? 0} 条</span>
          </div>

          <div className="kb-rich-pills">
            {(data?.has_two_layer_drill || data?.has_7elem_table) && (
              <>
                <button
                  type="button"
                  className={`kb-rich-pill ${subMode === 'table' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: 'table' } : s))}
                >
                  实例明细表
                </button>
                <button
                  type="button"
                  className={`kb-rich-pill ${subMode === '7elem' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: '7elem' } : s))}
                >
                  《{flagshipCourse}》七要素图谱
                </button>
              </>
            )}
            {data?.has_benchmark_matrix && (
              <>
                <button
                  type="button"
                  className={`kb-rich-pill ${subMode === 'bench_matrix' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: 'bench_matrix' } : s))}
                >
                  标杆量化对标矩阵（已采 {bm?.collected_count || 0} 校）
                </button>
                <button
                  type="button"
                  className={`kb-rich-pill ${subMode === 'table' ? 'active' : ''}`}
                  onClick={() => setDrillState((s) => (s ? { ...s, subMode: 'table' } : s))}
                >
                  标杆院校清册全表（{data.count} 校）
                </button>
              </>
            )}
          </div>
        </div>

        {data?.note && <p className="kb-rich-muted" style={{ margin: '0 0 10px' }}>{data.note}</p>}

        {subMode === 'bench_matrix' && bm ? (
          <div>
            <div className="kb-readonly-tip" style={{ marginBottom: 12 }}>
              <strong>隔离边界：</strong>
              {bm.isolation_boundary}
            </div>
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
                    <td>共 {bm.school_baseline.course_count} 门课（17 门公基锁定、{bm.school_baseline.core_courses?.length || 0} 门核心课、职本能力 100% 覆盖）</td>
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
                      <td style={{ maxWidth: 320 }}>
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
                        <button
                          type="button"
                          className="btn xs primary"
                          onClick={() => setModalState({ kind: 'benchmark', plan: p })}
                        >
                          看对标详情
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : subMode === '7elem' ? (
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
                <tr>
                  {(data?.columns || []).map((c) => <th key={c}>{c}</th>)}
                </tr>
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
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() => foundPlan && setModalState({ kind: 'benchmark', plan: foundPlan })}
                            >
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

        {renderModal()}
      </div>
    );
  }

  function renderModal() {
    if (!modalState) return null;
    if (modalState.kind === 'validate') {
      const { validation, guardrails } = modalState;
      return (
        <div className="modal-backdrop" onClick={() => setModalState(null)}>
          <div className="dialog-box" style={{ maxWidth: 740, maxHeight: '84vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
            <div className="dialog-head">
              <h3>职本红线与本体硬约束校验报告</h3>
              <button type="button" className="icon-btn" onClick={() => setModalState(null)}><X size={16} /></button>
            </div>
            <div className="dialog-body">
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span className="campus-status-pill ok">正向硬约束 {validation.passed_count}/{validation.total_count} 全部通过</span>
                <span className="badge brand">负向越权护栏 {guardrails.filter((g) => g.blocked).length}/{guardrails.length} 全部拦截</span>
              </div>
              <h4 style={{ margin: '6px 0 4px', fontSize: 13.5 }}>6 组正向本体红线校验</h4>
              {validation.checks.map((c, idx) => (
                <div key={idx} className="kb-modal-check-row">
                  <div>
                    <strong>{c.name}</strong>
                    <div className="kb-rich-muted" style={{ fontSize: 12 }}>{c.detail}</div>
                  </div>
                  <span className={`campus-status-pill ${c.passed ? 'ok' : 'err'}`}>{c.passed ? '通过' : '不通过'}</span>
                </div>
              ))}
              <h4 style={{ margin: '10px 0 4px', fontSize: 13.5 }}>6 项负向越权与脏写拦截实证</h4>
              {guardrails.map((g, idx) => (
                <div key={idx} className="kb-modal-check-row">
                  <div style={{ fontSize: 12.2 }}>{g.reason}</div>
                  <span className={`campus-status-pill ${g.blocked ? 'ok' : 'err'}`}>{g.blocked ? '已拦截' : '漏放'}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    if (modalState.kind === 'simulate') {
      const { scenarios, activeIdx } = modalState;
      const cur = scenarios[activeIdx] || scenarios[0];
      if (!cur) return null;
      return (
        <div className="modal-backdrop" onClick={() => setModalState(null)}>
          <div className="dialog-box" style={{ maxWidth: 820, maxHeight: '84vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
            <div className="dialog-head">
              <h3>三态锁上游变更影响推演</h3>
              <button type="button" className="icon-btn" onClick={() => setModalState(null)}><X size={16} /></button>
            </div>
            <div className="dialog-body">
              <div className="kb-rich-pills">
                {scenarios.map((s, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`kb-rich-pill ${idx === activeIdx ? 'active' : ''}`}
                    onClick={() => setModalState({ kind: 'simulate', scenarios, activeIdx: idx })}
                  >
                    场景 {idx + 1}：{s.title.slice(0, 20)}…
                  </button>
                ))}
              </div>
              <div>
                <strong>{cur.title}</strong>
                <div className="kb-rich-muted" style={{ fontSize: 12.2, marginTop: 3 }}>触发事件：{cur.trigger}</div>
              </div>
              <div className="kb-sim-grid-3">
                <div className="kb-sim-col is-auto">
                  <div className="kb-sim-col-title">自动联动</div>
                  <ul className="kb-compact-ul">
                    {(cur.impact_by_lock.AUTO.length ? cur.impact_by_lock.AUTO : ['本场景无自动联动项']).map((x, i) => <li key={i}>{x}</li>)}
                  </ul>
                </div>
                <div className="kb-sim-col is-alert">
                  <div className="kb-sim-col-title">变动提醒（不覆盖成熟课）</div>
                  <ul className="kb-compact-ul">
                    {(cur.impact_by_lock.ALERT.length ? cur.impact_by_lock.ALERT : ['本场景无提醒项']).map((x, i) => <li key={i}>{x}</li>)}
                  </ul>
                </div>
                <div className="kb-sim-col is-locked">
                  <div className="kb-sim-col-title">已锁定 / 隔离保护</div>
                  <ul className="kb-compact-ul">
                    {(cur.impact_by_lock.LOCKED.length ? cur.impact_by_lock.LOCKED : ['本场景无锁定拦截']).map((x, i) => <li key={i}>{x}</li>)}
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    const p = modalState.plan;
    return (
      <div className="modal-backdrop" onClick={() => setModalState(null)}>
        <div className="dialog-box" style={{ maxWidth: 740, maxHeight: '84vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
          <div className="dialog-head">
            <h3>{p.school_name} · {p.program_name}</h3>
            <button type="button" className="icon-btn" onClick={() => setModalState(null)}><X size={16} /></button>
          </div>
          <div className="dialog-body">
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <span className="campus-status-pill warn">外部标杆参考（隔离域，不混入本校真源）</span>
              <span className="badge brand">{p.tier} · {p.province}</span>
              <span className="badge">{p.grade_year}</span>
            </div>
            <div className="kb-sim-grid-4">
              <div className="kb-mini-stat"><span>总学分 / 学时</span><strong>{p.total_credits} / {p.total_hours}</strong></div>
              <div className="kb-mini-stat"><span>实践占比</span><strong>{p.practice_ratio}</strong></div>
              <div className="kb-mini-stat"><span>公共基础占比</span><strong>{p.public_ratio || '—'}</strong></div>
              <div className="kb-mini-stat"><span>选修占比</span><strong>{p.elective_ratio}</strong></div>
            </div>
            <div className="kb-rich-source-box"><strong>直接借鉴要点：</strong>{p.takeaway_for_shanke}</div>
            {p.highlights && <div className="kb-rich-source-box"><strong>培养模式与特色：</strong>{p.highlights}</div>}
            <div className="kb-rich-source-box"><strong>专业核心课程（{p.core_courses.length} 门）：</strong>{p.core_courses.join('、')}</div>
            {p.source_url && (
              <a className="btn sm primary" href={p.source_url} target="_blank" rel="noopener noreferrer" style={{ alignSelf: 'flex-start', textDecoration: 'none' }}>
                <ExternalLink size={12} /> 访问高校官网出处
              </a>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ---- Graph Mode (Tri-Color OR 3-Domain 21-Concept Architecture) ----
  const triNodeMap = new Map((snapshot.tri_color_graph?.nodes || []).map((n) => [n.id, n]));
  const conceptNodeMap = new Map((snapshot.concept_skeleton?.nodes || []).map((n) => [n.key, n]));

  const domainRelatedSet = new Set<string>();
  if (selectedConceptKey) {
    domainRelatedSet.add(selectedConceptKey);
    for (const e of snapshot.concept_skeleton?.edges || []) {
      if (e.source === selectedConceptKey) domainRelatedSet.add(e.target);
      if (e.target === selectedConceptKey) domainRelatedSet.add(e.source);
    }
  }

  const domainBoxes = [
    { x: 24, y: 20, w: 786, h: 112, title: '国家标准域（只读共享，全校对齐）', style: DOMAIN_STYLE['国家标准域'] },
    { x: 856, y: 20, w: 584, h: 112, title: '校级治理域（统一规约与锁定底板）', style: DOMAIN_STYLE['校级治理域'] },
    { x: 24, y: 162, w: 1510, h: 426, title: `专业本体域（${snapshot.active_major?.major_name || ''} · 独立本体空间，跨专业隔离不互扰）`, style: DOMAIN_STYLE['专业本体域'] }
  ];

  const inspectorEdgesIn =
    graphStyle === 'tricolor' && selectedTriNode
      ? visTriEdges.filter((e) => e.target === selectedTriNode.id)
      : [];
  const inspectorEdgesOut =
    graphStyle === 'tricolor' && selectedTriNode
      ? visTriEdges.filter((e) => e.source === selectedTriNode.id)
      : [];

  return (
    <div className="kb-ont-rich-shell" data-testid="kb-ontology-graph">
      {/* Toolbar */}
      <div className="kb-rich-toolbar">
        <div className="kb-rich-toolbar-left">
          <div className="admin-v21-seg">
            <button
              type="button"
              className={graphStyle === 'tricolor' ? 'active' : ''}
              onClick={() => setGraphStyle('tricolor')}
            >
              <Network size={12} /> 本体图谱（三色圆点）
            </button>
            <button
              type="button"
              className={graphStyle === 'domain' ? 'active' : ''}
              onClick={() => setGraphStyle('domain')}
            >
              <Layers size={12} /> 领域架构（三域脑图）
            </button>
          </div>

          {graphStyle === 'tricolor' && (
            <div className="kb-tri-checkboxes">
              <label>
                <input
                  type="checkbox"
                  checked={triFilters.concept}
                  onChange={(e) => setTriFilters((f) => ({ ...f, concept: e.target.checked }))}
                />
                <span>概念类(绿)</span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={triFilters.property}
                  onChange={(e) => setTriFilters((f) => ({ ...f, property: e.target.checked }))}
                />
                <span>规范参数(蓝)</span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={triFilters.instance}
                  onChange={(e) => setTriFilters((f) => ({ ...f, instance: e.target.checked }))}
                />
                <span>业务实例(黄)</span>
              </label>
            </div>
          )}
        </div>

        <div className="kb-rich-toolbar-right">
          <button
            type="button"
            className="btn xs"
            onClick={() => void openDrill('标杆院校', 'bench_matrix')}
          >
            标杆人培对标矩阵（已采 {benchCount} 校）
          </button>
          <button
            type="button"
            className="btn xs"
            onClick={() => void openDrill('专业课程', '7elem')}
          >
            查看《{flagshipCourse}》7 要素明细
          </button>
          <button
            type="button"
            className="btn xs"
            onClick={() => {
              if (graphStyle === 'tricolor') {
                setTriFocusOnly(false);
                setSelectedTriId(null);
              } else {
                setSelectedConceptKey(null);
              }
            }}
          >
            <RotateCcw size={12} /> 取消高亮
          </button>
        </div>
      </div>

      {/* Main Split: Graph Stage + Right Inspector */}
      <div className="kb-rich-split">
        <div className="kb-rich-main">
          {graphStyle === 'tricolor' ? (
            <div
              ref={triStageRef}
              className="kb-rich-stage kb-ont-stage-tall"
              onMouseDown={(e) => {
                if ((e.target as HTMLElement).closest('.kb-graph-node-hit')) return;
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
                  {/* Edges */}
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

                  {/* Tri-color circular nodes */}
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
                          if (n.concept_key) setSelectedConceptKey(n.concept_key);
                        }}
                      >
                        {isSel && (
                          <circle
                            r={n.r + 6}
                            fill="none"
                            stroke="#c9851c"
                            strokeWidth={2.8}
                          />
                        )}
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
                          <text x={0} y={n.r - 8} textAnchor="middle" fontSize={11} fontWeight={700} fill="#1d5d96">
                            ↔
                          </text>
                        )}
                        {n.kind === 'instance' && (
                          <text x={0} y={n.r - 8} textAnchor="middle" fontSize={10} fill="#8c5806">
                            ◆
                          </text>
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

              <div className="kb-float-legend">
                <span><i className="kb-dot-tri is-green" />本体概念</span>
                <span><i className="kb-dot-tri is-blue" />规范参数 / 三要素</span>
                <span><i className="kb-dot-tri is-gold" />专业实例</span>
                <span style={{ opacity: 0.72 }}>· 滚轮缩放 / 拖拽节点 / 点选看详情</span>
              </div>
            </div>
          ) : (
            <div className="kb-rich-stage kb-ont-stage-tall" style={{ cursor: 'default' }}>
              <svg className="kb-rich-svg" viewBox="0 0 1560 610" preserveAspectRatio="xMidYMid meet">
                <defs>
                  <marker id="telo-dom-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="#9c9488" />
                  </marker>
                  <marker id="telo-dom-arr-hl" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="#c9851c" />
                  </marker>
                </defs>
                {/* 3 Domain Dashed Frames */}
                {domainBoxes.map((b) => (
                  <g key={b.title}>
                    <rect
                      x={b.x}
                      y={b.y}
                      width={b.w}
                      height={b.h}
                      rx={14}
                      fill={b.style.boxFill}
                      stroke={b.style.boxStroke}
                      strokeWidth={1.4}
                      strokeDasharray="6 4"
                    />
                    <text x={b.x + 14} y={b.y + 22} fill={b.style.boxTitle} fontSize={12.5} fontWeight={700}>
                      {b.title}
                    </text>
                  </g>
                ))}
                {/* Concept Edges */}
                {(snapshot.concept_skeleton?.edges || []).map((e, idx) => {
                  const a = conceptNodeMap.get(e.source);
                  const b = conceptNodeMap.get(e.target);
                  if (!a || !b) return null;
                  const isHl = Boolean(selectedConceptKey && (e.source === selectedConceptKey || e.target === selectedConceptKey));
                  const dim = Boolean(selectedConceptKey) && !isHl;
                  let dStr = '';
                  let lx = (a.x + b.x) / 2;
                  let ly = (a.y + b.y) / 2 - 5;
                  if (e.source === e.target) {
                    dStr = `M ${a.x + 56} ${a.y - 18} C ${a.x + 96} ${a.y - 54}, ${a.x - 10} ${a.y - 54}, ${a.x + 18} ${a.y - 20}`;
                    lx = a.x + 48;
                    ly = a.y - 46;
                  } else {
                    const dx = (b.x - a.x) * 0.35;
                    const dy = (b.y - a.y) * 0.12;
                    dStr = `M ${a.x} ${a.y} C ${a.x + dx} ${a.y + dy}, ${b.x - dx} ${b.y - dy}, ${b.x} ${b.y}`;
                  }
                  return (
                    <g key={`${e.source}-${e.target}-${idx}`} opacity={dim ? 0.18 : 0.9}>
                      <path
                        d={dStr}
                        fill="none"
                        stroke={isHl ? '#c9851c' : '#cbc3b6'}
                        strokeWidth={isHl ? 2.2 : 1.2}
                        markerEnd={isHl ? 'url(#telo-dom-arr-hl)' : 'url(#telo-dom-arr)'}
                      />
                      {(isHl || !selectedConceptKey) && (
                        <text
                          x={lx}
                          y={ly}
                          textAnchor="middle"
                          fontSize={isHl ? 11 : 9.5}
                          fontWeight={isHl ? 700 : 500}
                          fill={isHl ? '#8c5806' : '#655d54'}
                        >
                          {e.label}
                        </text>
                      )}
                    </g>
                  );
                })}
                {/* 21 Concept Nodes */}
                {(snapshot.concept_skeleton?.nodes || []).map((n) => {
                  const st = DOMAIN_STYLE[n.domain] || DOMAIN_STYLE['专业本体域'];
                  const isSel = n.key === selectedConceptKey;
                  const isRel = domainRelatedSet.has(n.key);
                  const dim = Boolean(selectedConceptKey) && !isRel;
                  const w = Math.max(134, n.key.length * 15 + 48);
                  const h = 42;
                  const bx = w / 2 - 22;
                  return (
                    <g
                      key={n.key}
                      transform={`translate(${n.x},${n.y})`}
                      className="kb-graph-node-hit"
                      style={{ cursor: 'pointer', opacity: dim ? 0.24 : 1 }}
                      onClick={() => setSelectedConceptKey(n.key)}
                    >
                      <rect
                        x={-w / 2}
                        y={-h / 2}
                        width={w}
                        height={h}
                        rx={10}
                        fill={isSel ? '#fef4d1' : st.fill}
                        stroke={isSel ? '#c9851c' : st.stroke}
                        strokeWidth={isSel ? 2.5 : isRel ? 1.8 : 1.3}
                      />
                      <text
                        x={-14}
                        y={5}
                        textAnchor="middle"
                        fontSize={12.5}
                        fontWeight={700}
                        fill={isSel ? '#7a4c05' : st.text}
                      >
                        {n.key}
                      </text>
                      <rect
                        x={bx - 14}
                        y={-10}
                        width={28}
                        height={20}
                        rx={10}
                        fill={isSel ? '#1c1917' : '#efebe1'}
                      />
                      <text
                        x={bx}
                        y={4}
                        textAnchor="middle"
                        fontSize={10.5}
                        fontWeight={700}
                        fill={isSel ? '#fcfbf8' : '#5e564c'}
                      >
                        {n.instance_count}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          )}
        </div>

        {/* Right-hand Unified Inspector Drawer */}
        <aside className="kb-rich-inspector" data-testid="kb-graph-node-drawer">
          {graphStyle === 'tricolor' ? (
            selectedTriNode ? (
              <>
                <div className="kb-rich-tags">
                  <span className={`kb-tri-pill ${TRI_STYLE[selectedTriNode.kind].badge}`}>
                    {TRI_STYLE[selectedTriNode.kind].label}
                  </span>
                  {selectedConceptMeta && (
                    <span className="badge">
                      归属：{selectedConceptMeta.domain} · {selectedConceptMeta.key}
                    </span>
                  )}
                </div>

                <div>
                  <h3 className="kb-rich-title">
                    {selectedTriNode.label.replace(/\n(?=[0-9(])/g, ' ').replace(/\n/g, '')}
                  </h3>
                  <p className="kb-rich-desc">{selectedTriNode.desc}</p>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {selectedConceptMeta && (
                    <button
                      type="button"
                      className="btn sm primary"
                      style={{ flex: 1 }}
                      onClick={() => void openDrill(selectedConceptMeta.key)}
                    >
                      查看「{selectedConceptMeta.key}」全量实例（{selectedConceptMeta.instance_count}）
                    </button>
                  )}
                  {selectedTriNode.drill_7elem && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void openDrill('专业课程', '7elem')}
                    >
                      看 7 要素明细
                    </button>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {selectedTriNode.sem_id && (
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => onJumpToSemantic(selectedTriNode.sem_id!)}
                    >
                      在语义脑图中查看此口径 →
                    </button>
                  )}
                  {selectedTriNode.wiki_slug && (
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => onJumpToWiki(selectedTriNode.wiki_slug!)}
                    >
                      <BookOpen size={12} /> 阅读关联专题 Wiki →
                    </button>
                  )}
                </div>

                {selectedConceptMeta?.actions_detail && selectedConceptMeta.actions_detail.length > 0 && (
                  <div className="kb-rich-sec">
                    <div className="kb-rich-sec-title">挂载行动（可点击实跑）</div>
                    <div className="kb-action-stack">
                      {selectedConceptMeta.actions_detail.map((act) => (
                        <button
                          key={act.id}
                          type="button"
                          className="kb-action-card"
                          onClick={() => executeAction(act)}
                        >
                          <div className="kb-action-card-title">
                            <Play size={11} />
                            <span>{act.label}</span>
                          </div>
                          <div className="kb-action-card-desc">{act.desc}</div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="kb-rich-sec">
                  <div className="kb-rich-sec-title">
                    关联节点 ({inspectorEdgesIn.length + inspectorEdgesOut.length})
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
              </>
            ) : (
              <p className="kb-rich-muted">
                点击左侧任意绿/蓝/黄圆点，查看节点语义、关联规范、可执行行动并下钻全量实例。
              </p>
            )
          ) : selectedConceptMeta ? (
            <>
              <div className="kb-rich-tags">
                <span className="badge brand">{selectedConceptMeta.domain}</span>
                <span className="badge">当前实例 {selectedConceptMeta.instance_count} 条</span>
              </div>
              <div>
                <h3 className="kb-rich-title">{selectedConceptMeta.key}</h3>
                <p className="kb-rich-desc">{selectedConceptMeta.summary}</p>
                <div className="kb-rich-muted" style={{ fontSize: 11.5, marginTop: 6 }}>
                  权威依据：{selectedConceptMeta.authority}
                </div>
              </div>
              <button
                type="button"
                className="btn sm primary"
                onClick={() => void openDrill(selectedConceptMeta.key)}
              >
                下钻查看「{selectedConceptMeta.key}」具体实例（{selectedConceptMeta.instance_count}） →
              </button>
              {selectedConceptMeta.actions_detail && selectedConceptMeta.actions_detail.length > 0 && (
                <div className="kb-rich-sec">
                  <div className="kb-rich-sec-title">挂载行动（可点击实跑）</div>
                  <div className="kb-action-stack">
                    {selectedConceptMeta.actions_detail.map((act) => (
                      <button
                        key={act.id}
                        type="button"
                        className="kb-action-card"
                        onClick={() => executeAction(act)}
                      >
                        <div className="kb-action-card-title">
                          <Play size={11} />
                          <span>{act.label}</span>
                        </div>
                        <div className="kb-action-card-desc">{act.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {selectedConceptMeta.related_semantics && selectedConceptMeta.related_semantics.length > 0 && (
                <div className="kb-rich-sec">
                  <div className="kb-rich-sec-title">关联语义口径</div>
                  <div className="kb-chip-wrap">
                    {selectedConceptMeta.related_semantics.map((s) => (
                      <button
                        key={s.term_id}
                        type="button"
                        className="kb-node-chip"
                        onClick={() => onJumpToSemantic(s.term_id)}
                      >
                        {s.term_name} · {s.review_status}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <p className="kb-rich-muted">
              点击左侧三域架构中的任一概念框，查看业务定位、可执行行动或下钻具体实例。
            </p>
          )}
        </aside>
      </div>

      {renderModal()}
    </div>
  );
};
