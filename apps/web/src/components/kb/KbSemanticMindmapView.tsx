import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  List,
  Maximize2,
  Network,
  Plus,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type {
  OntologySemanticItem,
  OntologyWorkspaceSnapshot,
  SemanticTreeNode
} from './ontologyWorkspaceTypes';

interface KbSemanticMindmapViewProps {
  snapshot: OntologyWorkspaceSnapshot;
  canEdit: boolean;
  initialTermId?: string | null;
  onSaveSemantic: (termId: string | null, payload: Record<string, unknown>) => Promise<void>;
  onJumpToOntologyDrill: (conceptKey: string, subMode?: string) => void;
  onJumpToWiki: (slug: string) => void;
  onRunValidate: () => void;
  onRunSimulate: (simIdx?: number) => void;
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

interface LayoutNode extends SemanticTreeNode {
  _style: { color: string; bg: string; text: string };
  _termId: string | null;
  _totalKids: number;
  _expanded: boolean;
  _visKids: LayoutNode[];
  _x: number;
  _y: number;
  _w: number;
  _h: number;
}

const DOMAIN_PALETTE: Record<string, { color: string; bg: string; text: string }> = {
  '#2563eb': { color: '#4d7ea8', bg: '#eef5fb', text: '#1d466b' },
  '#0f766e': { color: '#2b7a68', bg: '#ecf7f4', text: '#164d41' },
  '#d97706': { color: '#b46f12', bg: '#fdf4e3', text: '#704305' },
  '#7c3aed': { color: '#7d5aa6', bg: '#f4effa', text: '#4a2e6d' },
  '#e11d48': { color: '#b5545c', bg: '#fbeff0', text: '#6e262d' }
};

function mapTeloStyle(node: SemanticTreeNode, fallback?: { color: string; bg: string; text: string }) {
  if (node.level === 2 && node.color) {
    return (
      DOMAIN_PALETTE[node.color.toLowerCase()] || {
        color: '#b46f12',
        bg: '#fdf4e3',
        text: '#5a3808'
      }
    );
  }
  return fallback || { color: '#6b6459', bg: '#f4f1ea', text: '#1f1c18' };
}

function clipText(s: string | undefined, max: number): string {
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export const KbSemanticMindmapView: React.FC<KbSemanticMindmapViewProps> = ({
  snapshot,
  canEdit,
  initialTermId,
  onSaveSemantic,
  onJumpToOntologyDrill,
  onJumpToWiki,
  onRunValidate,
  onRunSimulate,
  onNotify
}) => {
  const [viewMode, setViewMode] = useState<'mindmap' | 'list'>('mindmap');
  const [catFilter, setCatFilter] = useState<string>('全部');
  const [statusFilter, setStatusFilter] = useState<string>('全部');
  const [depthPreset, setDepthPreset] = useState<'3' | 'focus' | '4' | '5'>('focus');
  const [selectedTermId, setSelectedTermId] = useState<string | null>(
    () => initialTermId || snapshot.semantics?.[0]?.term_id || null
  );
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set(['sem_root']));
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFmt, setExportFmt] = useState<'ossie' | 'turtle' | 'rdf_xml' | 'cypher'>('ossie');

  // Pan & zoom state
  const stageRef = useRef<HTMLDivElement>(null);
  const [tf, setTf] = useState({ x: 24, y: 24, k: 0.92 });
  const dragRef = useRef<{ active: boolean; sx: number; sy: number }>({ active: false, sx: 0, sy: 0 });

  // Editor form state
  const [fCat, setFCat] = useState('权威术语');
  const [fName, setFName] = useState('');
  const [fDef, setFDef] = useState('');
  const [fRule, setFRule] = useState('');
  const [fSyn, setFSyn] = useState('');
  const [fConcept, setFConcept] = useState('培养规范');
  const [fSrc, setFSrc] = useState('专业负责人补充审定');
  const [fNote, setFNote] = useState('');
  const [saving, setSaving] = useState(false);

  const expandTermFull = useCallback(
    (termId: string | null, baseSet?: Set<string>) => {
      const next = new Set(baseSet || ['sem_root']);
      next.add('sem_root');
      const root = snapshot.semantic_tree?.tree;
      if (!root) return next;
      if (!termId) {
        if (root.children?.[0]) next.add(root.children[0].id);
        return next;
      }
      for (const dom of root.children || []) {
        for (const t of dom.children || []) {
          if (t.term_id === termId || t.id === termId) {
            next.add(dom.id);
            next.add(t.id);
            for (const c4 of t.children || []) {
              if ((c4.children || []).length > 0) next.add(c4.id);
            }
          }
        }
      }
      return next;
    },
    [snapshot.semantic_tree]
  );

  useEffect(() => {
    const firstId = initialTermId || snapshot.semantics?.[0]?.term_id || null;
    setSelectedTermId(firstId);
    setIsCreatingNew(false);
    setDepthPreset('focus');
    setExpandedIds(expandTermFull(firstId));
  }, [snapshot.scope, initialTermId, expandTermFull, snapshot.semantics]);

  const filteredSemantics = useMemo(() => {
    return (snapshot.semantics || []).filter((item) => {
      if (catFilter !== '全部' && item.category !== catFilter) return false;
      if (statusFilter !== '全部' && item.review_status !== statusFilter) return false;
      return true;
    });
  }, [snapshot.semantics, catFilter, statusFilter]);

  const selectedTerm = useMemo<OntologySemanticItem | null>(() => {
    if (isCreatingNew) return null;
    return (snapshot.semantics || []).find((s) => s.term_id === selectedTermId) || null;
  }, [isCreatingNew, selectedTermId, snapshot.semantics]);

  useEffect(() => {
    if (isCreatingNew) {
      setFCat('权威术语');
      setFName('');
      setFDef('');
      setFRule('');
      setFSyn('');
      setFConcept(snapshot.concept_skeleton?.nodes?.[0]?.key || '培养规范');
      setFSrc('专业负责人补充审定');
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
  }, [isCreatingNew, selectedTerm, snapshot.concept_skeleton]);

  // Build deterministic 5-level mindmap layout
  const layout = useMemo(() => {
    const rawRoot = snapshot.semantic_tree?.tree;
    if (!rawRoot) return { nodes: [] as LayoutNode[], edges: [] as Array<{ p: LayoutNode; c: LayoutNode }>, bounds: { minX: 0, maxX: 900, minY: 0, maxY: 480 } };
    const allowedIds = new Set(filteredSemantics.map((s) => s.term_id));

    const buildVisible = (
      node: SemanticTreeNode,
      domStyle?: { color: string; bg: string; text: string },
      parentTermId: string | null = null
    ): LayoutNode => {
      const style = mapTeloStyle(node, domStyle);
      const curTerm = node.level === 3 ? node.term_id || null : parentTermId;
      let rawKids = node.children || [];
      if (node.level === 2) rawKids = rawKids.filter((t) => t.term_id && allowedIds.has(t.term_id));
      if (node.level === 1) {
        rawKids = rawKids.filter((d) => (d.children || []).some((t) => t.term_id && allowedIds.has(t.term_id)));
      }
      const isExp = expandedIds.has(node.id);
      const visKids = isExp ? rawKids.map((ch) => buildVisible(ch, style, curTerm)) : [];
      return {
        ...node,
        _style: style,
        _termId: curTerm,
        _totalKids: rawKids.length,
        _expanded: isExp,
        _visKids: visKids,
        _x: 0,
        _y: 0,
        _w: 160,
        _h: 34
      };
    };

    const root = buildVisible(rawRoot);
    const colX: Record<number, number> = { 1: 18, 2: 206, 3: 396, 4: 646, 5: 936 };
    const nodeH: Record<number, number> = { 1: 54, 2: 44, 3: 34, 4: 30, 5: 28 };
    const calcW = (lv: number) => (lv === 1 ? 156 : lv === 2 ? 156 : lv === 3 ? 212 : lv === 4 ? 252 : 250);

    let curY = 30;
    const nodes: LayoutNode[] = [];
    const edges: Array<{ p: LayoutNode; c: LayoutNode }> = [];

    const assign = (n: LayoutNode) => {
      n._x = colX[n.level] ?? 18;
      n._w = calcW(n.level);
      n._h = nodeH[n.level] ?? 30;
      if (n._visKids.length === 0) {
        n._y = curY;
        curY += n._h + (n.level <= 3 ? 11 : 8);
      } else {
        n._visKids.forEach((ch, idx) => {
          assign(ch);
          if (n.level === 1 && idx < n._visKids.length - 1) curY += 16;
          else if (n.level === 2 && ch._visKids.length > 0 && idx < n._visKids.length - 1) curY += 10;
        });
        n._y = (n._visKids[0]!._y + n._visKids[n._visKids.length - 1]!._y) / 2;
      }
      nodes.push(n);
      n._visKids.forEach((c) => edges.push({ p: n, c }));
    };
    assign(root);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n._x);
      maxX = Math.max(maxX, n._x + n._w + 24);
      minY = Math.min(minY, n._y - n._h / 2);
      maxY = Math.max(maxY, n._y + n._h / 2);
    }
    if (!Number.isFinite(minX)) return { nodes, edges, bounds: { minX: 0, maxX: 900, minY: 0, maxY: 480 } };
    return { nodes, edges, bounds: { minX, maxX, minY, maxY } };
  }, [snapshot.semantic_tree, filteredSemantics, expandedIds]);

  const fitView = useCallback(() => {
    const vw = stageRef.current?.clientWidth || 820;
    const vh = stageRef.current?.clientHeight || 560;
    const b = layout.bounds;
    const w = Math.max(1, b.maxX - b.minX + 44);
    const h = Math.max(1, b.maxY - b.minY + 68);
    const k = Math.max(0.32, Math.min(1.04, Math.min((vw - 24) / w, (vh - 64) / h)));
    setTf({
      k,
      x: (vw - w * k) / 2 - (b.minX - 22) * k,
      y: (vh - h * k) / 2 - (b.minY - 32) * k
    });
  }, [layout.bounds]);

  useEffect(() => {
    if (viewMode === 'mindmap') {
      const t = window.setTimeout(fitView, 30);
      return () => window.clearTimeout(t);
    }
  }, [viewMode, depthPreset, snapshot.scope, fitView]);

  const applyDepthPreset = (preset: '3' | 'focus' | '4' | '5') => {
    setDepthPreset(preset);
    const root = snapshot.semantic_tree?.tree;
    if (!root) return;
    if (preset === 'focus') {
      setExpandedIds(expandTermFull(selectedTermId));
      return;
    }
    const next = new Set<string>(['sem_root']);
    for (const dom of root.children || []) {
      next.add(dom.id);
      if (preset === '4' || preset === '5') {
        for (const t of dom.children || []) {
          next.add(t.id);
          if (preset === '5') {
            for (const c4 of t.children || []) {
              if ((c4.children || []).length > 0) next.add(c4.id);
            }
          }
        }
      }
    }
    setExpandedIds(next);
  };

  const handleL5Action = (act?: SemanticTreeNode['action']) => {
    if (!act?.type) return;
    if (act.type === 'benchmark') onJumpToOntologyDrill('标杆院校', 'bench_matrix');
    else if (act.type === 'validate') onRunValidate();
    else if (act.type === 'simulate') onRunSimulate(1);
    else if (act.type === 'drill' && act.concept) onJumpToOntologyDrill(act.concept);
    else if (act.type === 'drill_7elem') onJumpToOntologyDrill('专业课程', '7elem');
    else if (act.type === 'wiki' && act.slug) onJumpToWiki(act.slug);
    else if (act.type === 'weknora') onNotify(`溯源原件：${act.title || '官方原件'}（已锚定 WeKnora 证据库）`);
  };

  const handleSave = async (status: '已审定' | '待审定') => {
    if (!canEdit || !fName.trim()) return;
    setSaving(true);
    try {
      await onSaveSemantic(isCreatingNew ? null : selectedTermId, {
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
      setIsCreatingNew(false);
    } finally {
      setSaving(false);
    }
  };

  const stMeta = snapshot.semantic_tree?.stats || {};
  const reviewedCount = (snapshot.semantics || []).filter((s) => s.review_status === '已审定').length;

  return (
    <div className="kb-sem-rich-shell" data-testid="kb-semantic-graph">
      {/* Top Toolbar */}
      <div className="kb-rich-toolbar">
        <div className="kb-rich-toolbar-left">
          <div className="admin-v21-seg">
            <button type="button" className={viewMode === 'mindmap' ? 'active' : ''} onClick={() => setViewMode('mindmap')}>
              <Network size={12} /> 语义脑图
            </button>
            <button type="button" className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>
              <List size={12} /> 列表视图
            </button>
          </div>
          <div className="kb-rich-pills">
            {['全部', '权威术语', '计算口径', '培养规范'].map((cat) => (
              <button
                key={cat}
                type="button"
                className={`kb-rich-pill ${catFilter === cat ? 'active' : ''}`}
                onClick={() => setCatFilter(cat)}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        <div className="kb-rich-toolbar-right">
          <span className="kb-rich-meta-badge">
            已审定 {reviewedCount}/{snapshot.semantics?.length || 0}
          </span>
          <select
            className="select-input is-compact"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="按审定状态筛选"
          >
            <option value="全部">全部审定状态</option>
            <option value="已审定">仅看已审定</option>
            <option value="待审定">仅看待审定</option>
          </select>
          {canEdit && (
            <button
              type="button"
              className="btn xs primary"
              onClick={() => setIsCreatingNew(true)}
            >
              <Plus size={12} /> 新增词条
            </button>
          )}
        </div>
      </div>

      {/* Main Split: 5-Level Mindmap or List + Right-hand Review Panel */}
      <div className="kb-rich-split">
        <div className="kb-rich-main">
          {viewMode === 'mindmap' ? (
            <div className="kb-mindmap-card">
              <div className="kb-mindmap-head">
                <div className="kb-rich-pills">
                  {([
                    ['3', '展开至 3 级'],
                    ['focus', '聚焦选中 5 级'],
                    ['4', '展开至 4 级'],
                    ['5', '全部展开 5 级']
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`kb-rich-pill ${depthPreset === key ? 'active' : ''}`}
                      onClick={() => applyDepthPreset(key)}
                    >
                      {label}
                    </button>
                  ))}
                  <span className="kb-rich-stat-text">
                    {stMeta.l2_domains || 4} 业务域 · {stMeta.l3_terms || 0} 词条 · {stMeta.l4_atoms || 0} 原子 · {stMeta.l5_anchors || 0} 锚点
                  </span>
                </div>
                <div className="kb-rich-legend-inline">
                  <span><i className="kb-dot-ok" />已审定</span>
                  <span><i className="kb-dot-warn" />待审定</span>
                </div>
              </div>

              <div
                ref={stageRef}
                className="kb-rich-stage"
                onMouseDown={(e) => {
                  if ((e.target as HTMLElement).closest('[data-sem-hit]')) return;
                  dragRef.current = { active: true, sx: e.clientX - tf.x, sy: e.clientY - tf.y };
                }}
                onMouseMove={(e) => {
                  if (!dragRef.current.active) return;
                  setTf((cur) => ({ ...cur, x: e.clientX - dragRef.current.sx, y: e.clientY - dragRef.current.sy }));
                }}
                onMouseUp={() => {
                  dragRef.current.active = false;
                }}
                onMouseLeave={() => {
                  dragRef.current.active = false;
                }}
                onWheel={(e) => {
                  e.preventDefault();
                  const f = e.deltaY < 0 ? 1.12 : 0.89;
                  const rect = stageRef.current?.getBoundingClientRect();
                  if (!rect) return;
                  const mx = e.clientX - rect.left;
                  const my = e.clientY - rect.top;
                  setTf((cur) => {
                    const nk = Math.max(0.28, Math.min(1.9, cur.k * f));
                    return {
                      k: nk,
                      x: mx - (mx - cur.x) * (nk / cur.k),
                      y: my - (my - cur.y) * (nk / cur.k)
                    };
                  });
                }}
              >
                <svg className="kb-rich-svg">
                  <g transform={`translate(${tf.x},${tf.y}) scale(${tf.k})`}>
                    {/* Smooth Bézier Branches */}
                    {layout.edges.map(({ p, c }) => {
                      const x1 = p._x + p._w + (p._totalKids > 0 && p.level >= 2 ? 12 : 0);
                      const y1 = p._y;
                      const x2 = c._x;
                      const y2 = c._y;
                      const mx = (x1 + x2) / 2;
                      const isHl =
                        (c._termId && c._termId === selectedTermId) ||
                        (p.level === 1 && c._visKids.some((t) => t.term_id === selectedTermId));
                      return (
                        <path
                          key={`${p.id}->${c.id}`}
                          d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                          fill="none"
                          stroke={isHl ? c._style.color : 'var(--graph-edge-color, #cbc3b6)'}
                          strokeWidth={isHl ? 2.1 : c.level >= 4 ? 1.2 : 1.45}
                          strokeDasharray={c.level === 5 ? '4,3' : undefined}
                          opacity={isHl ? 0.96 : 0.72}
                        />
                      );
                    })}

                    {/* L1-L5 Nodes */}
                    {layout.nodes.map((n) => {
                      const st = n._style;
                      const isSelTerm = Boolean(n._termId && n._termId === selectedTermId);
                      const tagW = Math.max(30, (n.tag || '').length * 11 + 10);
                      return (
                        <g
                          key={n.id}
                          transform={`translate(${n._x},${n._y})`}
                          data-sem-hit="1"
                          className="kb-graph-node-hit"
                          style={{ cursor: 'pointer' }}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            if (n.level === 2) {
                              setExpandedIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(n.id)) next.delete(n.id);
                                else next.add(n.id);
                                return next;
                              });
                            } else if (n.level === 3 && n.term_id) {
                              setIsCreatingNew(false);
                              setSelectedTermId(n.term_id);
                              setExpandedIds((prev) => expandTermFull(n.term_id || null, prev));
                            } else if (n.level === 4) {
                              if (n._termId) {
                                setIsCreatingNew(false);
                                setSelectedTermId(n._termId);
                              }
                              if (n._totalKids > 0) {
                                setExpandedIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(n.id)) next.delete(n.id);
                                  else next.add(n.id);
                                  return next;
                                });
                              }
                            } else if (n.level === 5) {
                              if (n._termId) {
                                setIsCreatingNew(false);
                                setSelectedTermId(n._termId);
                              }
                              handleL5Action(n.action);
                            }
                          }}
                        >
                          <rect
                            x={0}
                            y={-n._h / 2}
                            width={n._w}
                            height={n._h}
                            rx={n.level <= 2 ? 10 : n.level === 3 ? 8 : 7}
                            fill={
                              n.level === 1
                                ? '#1c1917'
                                : n.level === 2
                                  ? st.bg
                                  : n.level === 3
                                    ? isSelTerm
                                      ? st.bg
                                      : '#ffffff'
                                    : n.level === 4
                                      ? isSelTerm
                                        ? '#ffffff'
                                        : '#faf8f4'
                                      : '#fef8e7'
                            }
                            stroke={
                              n.level === 1
                                ? '#1c1917'
                                : n.level === 2
                                  ? st.color
                                  : n.level === 3
                                    ? isSelTerm
                                      ? st.color
                                      : '#d9d1c5'
                                    : n.level === 4
                                      ? isSelTerm
                                        ? st.color
                                        : '#dfd8cc'
                                      : '#c9851c'
                            }
                            strokeWidth={n.level === 2 ? 1.8 : n.level === 3 && isSelTerm ? 2.1 : 1.1}
                            strokeDasharray={n.level === 5 ? '3,2' : undefined}
                          />

                          {n.level === 1 && (
                            <>
                              <text x={n._w / 2} y={-3} textAnchor="middle" fill="#fcfbf8" fontSize={13} fontWeight={700}>
                                {n.label}
                              </text>
                              <text x={n._w / 2} y={14} textAnchor="middle" fill="#c7bfb3" fontSize={10}>
                                {clipText(n.subtitle, 22)}
                              </text>
                            </>
                          )}

                          {n.level === 2 && (
                            <>
                              <text x={12} y={-2} fill={st.text} fontSize={12.5} fontWeight={700}>
                                {n.label} ({n._totalKids})
                              </text>
                              <text x={12} y={13} fill="#78716c" fontSize={10}>
                                {n.subtitle || ''}
                              </text>
                            </>
                          )}

                          {n.level === 3 && (
                            <>
                              <circle
                                cx={12}
                                cy={0}
                                r={4.2}
                                fill={n.review_status === '已审定' ? '#15803d' : '#d97706'}
                              />
                              <text
                                x={22}
                                y={4.5}
                                fill={isSelTerm ? st.text : '#1c1917'}
                                fontSize={12.3}
                                fontWeight={isSelTerm ? 700 : 600}
                              >
                                {clipText(n.label, 12)}
                              </text>
                              <text x={n._w - 7} y={4} textAnchor="end" fontSize={10} fill="#78716c">
                                {n.category === '权威术语' ? '术语' : n.category === '计算口径' ? '口径' : '规范'}
                              </text>
                            </>
                          )}

                          {n.level === 4 && (
                            <>
                              <rect x={6} y={-9.5} width={tagW} height={19} rx={4} fill={st.bg} />
                              <text x={6 + tagW / 2} y={3.8} textAnchor="middle" fill={st.text} fontSize={10} fontWeight={700}>
                                {n.tag || '明细'}
                              </text>
                              <text x={tagW + 12} y={4} fill="#2b2620" fontSize={11.5}>
                                {clipText(n.label, 16)}
                              </text>
                            </>
                          )}

                          {n.level === 5 && (
                            <>
                              <rect x={5} y={-9} width={tagW} height={18} rx={4} fill="#fef0c7" />
                              <text x={5 + tagW / 2} y={3.8} textAnchor="middle" fill="#8c5806" fontSize={10} fontWeight={700}>
                                {n.tag || '溯源'}
                              </text>
                              <text x={tagW + 10} y={4} fill="#7a4c05" fontSize={11.2} fontWeight={600}>
                                {clipText(n.label, 16)}
                              </text>
                            </>
                          )}

                          {n.level >= 2 && n.level <= 4 && n._totalKids > 0 && (
                            <g
                              transform={`translate(${n._w + 10}, 0)`}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                setExpandedIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(n.id)) next.delete(n.id);
                                  else {
                                    next.add(n.id);
                                    if (n.level === 3) {
                                      (n.children || []).forEach((c4) => {
                                        if ((c4.children || []).length > 0) next.add(c4.id);
                                      });
                                    }
                                  }
                                  return next;
                                });
                              }}
                            >
                              <circle
                                r={8.5}
                                fill={n._expanded ? '#ffffff' : st.color}
                                stroke={st.color}
                                strokeWidth={1.4}
                              />
                              <text
                                x={0}
                                y={3.3}
                                textAnchor="middle"
                                fontSize={n._expanded ? 12 : 9.5}
                                fontWeight={700}
                                fill={n._expanded ? st.color : '#ffffff'}
                              >
                                {n._expanded ? '−' : String(n._totalKids)}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}
                  </g>
                </svg>

                <div className="kb-float-zoom">
                  <button type="button" className="btn xs" onClick={() => setTf((c) => ({ ...c, k: Math.min(1.9, c.k * 1.18) }))} title="放大">
                    <ZoomIn size={13} />
                  </button>
                  <button type="button" className="btn xs" onClick={() => setTf((c) => ({ ...c, k: Math.max(0.28, c.k * 0.84) }))} title="缩小">
                    <ZoomOut size={13} />
                  </button>
                  <button type="button" className="btn xs" onClick={fitView}>
                    <Maximize2 size={12} /> 居中适配
                  </button>
                </div>

                <div className="kb-float-legend">
                  <span><strong>L1</strong> 底座</span>
                  <span><strong>L2</strong> 业务语义域</span>
                  <span><strong>L3</strong> 词条</span>
                  <span><strong>L4</strong> 语义原子</span>
                  <span><strong>L5</strong> 原文/标杆锚点</span>
                  <span style={{ opacity: 0.72 }}>· 点 + 展开 · 滚轮缩放/拖拽</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="kb-sem-list-grid">
              {filteredSemantics.length === 0 ? (
                <div className="telo-empty-card">当前筛选条件下暂无匹配语义词条。</div>
              ) : (
                filteredSemantics.map((item) => (
                  <button
                    key={item.term_id}
                    type="button"
                    className={`kb-sem-list-card ${selectedTermId === item.term_id && !isCreatingNew ? 'active' : ''}`}
                    onClick={() => {
                      setIsCreatingNew(false);
                      setSelectedTermId(item.term_id);
                    }}
                  >
                    <div className="kb-sem-list-top">
                      <strong>{item.term_name}</strong>
                      <span className={`campus-status-pill ${item.review_status === '已审定' ? 'ok' : 'warn'}`}>
                        {item.review_status}
                      </span>
                    </div>
                    <p>{item.standard_definition}</p>
                    <div className="kb-sem-list-meta">
                      <span>{item.category}</span>
                      <span>绑定概念：{item.related_concept}</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        {/* Right-hand Semantic Review Drawer */}
        <aside className="kb-rich-inspector">
          <div className="kb-rich-inspector-head">
            <h3>{isCreatingNew ? '新增语义词条' : selectedTerm ? `口径详情 · ${selectedTerm.term_name}` : '语义口径审定台'}</h3>
          </div>

          {!isCreatingNew && !selectedTerm ? (
            <p className="kb-rich-muted">点击左侧语义脑图或列表中的任意词条，展开标准定义、计算口径与权威出处。</p>
          ) : (
            <div className="kb-rich-form">
              {!isCreatingNew && selectedTerm && (
                <div className="kb-rich-tags">
                  <span className="badge">{selectedTerm.category}</span>
                  <span className="badge brand">概念：{selectedTerm.related_concept}</span>
                  <span className={`campus-status-pill ${selectedTerm.review_status === '已审定' ? 'ok' : 'warn'}`}>
                    {selectedTerm.review_status}
                  </span>
                </div>
              )}

              {!canEdit && !isCreatingNew && (
                <div className="kb-readonly-tip">
                  当前为只读查阅模式；如需调整校级语义口径，请联系管理员在后台审定。
                </div>
              )}

              {isCreatingNew && (
                <div className="admin-form-field">
                  <label>语义分类</label>
                  <select className="select-input" style={{ width: '100%' }} value={fCat} onChange={(e) => setFCat(e.target.value)}>
                    <option value="权威术语">权威术语</option>
                    <option value="计算口径">计算口径</option>
                    <option value="培养规范">培养规范</option>
                  </select>
                </div>
              )}

              <div className="admin-form-field">
                <label>规范中文名称</label>
                <input className="text-input" value={fName} disabled={!canEdit} onChange={(e) => setFName(e.target.value)} />
              </div>

              <div className="admin-form-field">
                <label>业务定义</label>
                <textarea className="text-input" rows={3} value={fDef} disabled={!canEdit} onChange={(e) => setFDef(e.target.value)} />
              </div>

              <div className="admin-form-field">
                <label>计算口径 / 约束规则</label>
                <textarea className="text-input" rows={3} value={fRule} disabled={!canEdit} onChange={(e) => setFRule(e.target.value)} />
              </div>

              <div className="admin-form-field">
                <label>同义词</label>
                <input className="text-input" value={fSyn} disabled={!canEdit} onChange={(e) => setFSyn(e.target.value)} />
              </div>

              {isCreatingNew ? (
                <div className="admin-form-field">
                  <label>关联本体概念</label>
                  <select className="select-input" style={{ width: '100%' }} value={fConcept} onChange={(e) => setFConcept(e.target.value)}>
                    {(snapshot.concept_skeleton?.nodes || []).map((n) => (
                      <option key={n.key} value={n.key}>
                        {n.key}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="admin-form-field">
                  <label>权威依据</label>
                  <div className="kb-rich-source-box">{selectedTerm?.authority_source || '国家教学标准与校级规范'}</div>
                </div>
              )}

              {canEdit && (
                <>
                  <div className="admin-form-field">
                    <label>审定备注</label>
                    <input className="text-input" value={fNote} placeholder="记录本次口径校准说明（可选）" onChange={(e) => setFNote(e.target.value)} />
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn sm primary"
                      style={{ flex: 1 }}
                      disabled={saving || !fName.trim()}
                      onClick={() => void handleSave('已审定')}
                    >
                      <Check size={13} /> 保存并设为已审定
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={saving || !fName.trim()}
                      onClick={() => void handleSave('待审定')}
                    >
                      存为待审定
                    </button>
                  </div>
                </>
              )}

              {selectedTerm?.related_concept && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onJumpToOntologyDrill(selectedTerm.related_concept)}
                >
                  查看关联概念「{selectedTerm.related_concept}」全量实例 →
                </button>
              )}
            </div>
          )}
        </aside>
      </div>

      {/* Collapsible Standard Semantic & KG Export */}
      {snapshot.export_previews && (
        <div className="kb-export-collapse-card">
          <button
            type="button"
            className="admin-ops-collapse-btn"
            onClick={() => setExportOpen((v) => !v)}
          >
            {exportOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>标准语义与图谱文件导出（Apache Ossie YAML / W3C OWL / Neo4j Cypher）</span>
          </button>
          {exportOpen && (
            <div style={{ marginTop: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                <div className="kb-rich-pills">
                  {([
                    ['ossie', 'Apache Ossie (YAML)'],
                    ['turtle', 'W3C OWL (Turtle)'],
                    ['rdf_xml', 'OWL RDF-XML'],
                    ['cypher', 'Neo4j Cypher']
                  ] as const).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`kb-rich-pill ${exportFmt === k ? 'active' : ''}`}
                      onClick={() => setExportFmt(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => {
                    void navigator.clipboard.writeText(snapshot.export_previews?.[exportFmt] || '');
                    onNotify('已复制标准图谱导出内容');
                  }}
                >
                  <Copy size={12} /> 复制当前内容
                </button>
              </div>
              <pre className="kb-export-pre">{snapshot.export_previews[exportFmt] || '暂无导出预览'}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
