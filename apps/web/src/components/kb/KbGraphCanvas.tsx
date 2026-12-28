import React, { useMemo, useState } from 'react';
import type {
  KbFileDTO,
  KbGraphEdgeDTO,
  KbGraphNodeDTO,
  OntologyVerificationStatus
} from '@teachcub/shared';
import {
  BookOpen,
  FileText,
  Maximize2,
  Search,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';

interface KbGraphCanvasProps {
  mode: 'semantic' | 'ontology';
  nodes: KbGraphNodeDTO[];
  edges: KbGraphEdgeDTO[];
  files: KbFileDTO[];
  sourceLabel?: string;
  onOpenFile?: (file: KbFileDTO) => void;
  onOpenWikiSlug?: (slug: string) => void;
}

// Telo Theme 3 harmonized warm earthy/academic palette (no neon / foreign colors)
const NODE_TYPE_PALETTE: Record<string, { bg: string; border: string; text: string; label: string }> = {
  // Ontology entity types
  '政策依据': { bg: '#fdf2db', border: '#c9851c', text: '#7d4d07', label: '政策依据' },
  '国家标准': { bg: '#eef3f8', border: '#4b6b8a', text: '#284057', label: '国家标准' },
  '硬红线规则': { bg: '#fcebe8', border: '#b84a39', text: '#7a271a', label: '硬红线规则' },
  '专业': { bg: '#f6ebd2', border: '#b87614', text: '#6e4306', label: '专业' },
  '岗位': { bg: '#e9f2ed', border: '#3e7c59', text: '#224e35', label: '岗位' },
  '职业能力': { bg: '#eef0f8', border: '#546596', text: '#2c3961', label: '职业能力' },
  '课程': { bg: '#f4eef7', border: '#7c558e', text: '#4a2e57', label: '课程' },
  '证书标准': { bg: '#fbf0e6', border: '#ba6d34', text: '#733e16', label: '证书标准' },
  // Semantic graph node types
  summary: { bg: '#f6ebd2', border: '#b87614', text: '#6e4306', label: '总览页' },
  concept: { bg: '#eef3f8', border: '#4b6b8a', text: '#284057', label: '核心概念' },
  entity: { bg: '#e9f2ed', border: '#3e7c59', text: '#224e35', label: '标准实体' },
  synthesis: { bg: '#f4eef7', border: '#7c558e', text: '#4a2e57', label: '综合谱系' },
  comparison: { bg: '#fbf0e6', border: '#ba6d34', text: '#733e16', label: '对比综述' },
  document: { bg: '#f4f2ee', border: '#8c8376', text: '#4a453e', label: '原文文档' }
};

const ONTOLOGY_LAYER_ORDER = [
  '政策依据',
  '国家标准',
  '硬红线规则',
  '专业',
  '岗位',
  '典型工作任务',
  '职业能力',
  '课程',
  '证书标准'
];

const STATUS_META: Record<OntologyVerificationStatus, { label: string; cls: string }> = {
  confirmed: { label: '已确认现行', cls: 'is-confirmed' },
  proposed: { label: '待审核候选', cls: 'is-proposed' },
  suggestion: { label: '参考建议', cls: 'is-proposed' },
  historical: { label: '历史旧版', cls: 'is-historical' },
  needs_review: { label: '需复核', cls: 'is-proposed' }
};

function getNodeStyle(nodeType: string) {
  return (
    NODE_TYPE_PALETTE[nodeType] || {
      bg: '#f4f2ee',
      border: '#8c8376',
      text: '#3c3730',
      label: nodeType
    }
  );
}

export const KbGraphCanvas: React.FC<KbGraphCanvasProps> = ({
  mode,
  nodes,
  edges,
  files,
  sourceLabel,
  onOpenFile,
  onOpenWikiSlug
}) => {
  const [search, setSearch] = useState('');
  const [hiddenTypes, setHiddenTypes] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  const fileMap = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);

  const allTypes = useMemo(() => {
    const types = Array.from(new Set(nodes.map((n) => n.nodeType)));
    if (mode === 'ontology') {
      types.sort((a, b) => {
        const ia = ONTOLOGY_LAYER_ORDER.indexOf(a);
        const ib = ONTOLOGY_LAYER_ORDER.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });
    }
    return types;
  }, [mode, nodes]);

  const visibleNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nodes.filter((n) => {
      if (hiddenTypes.has(n.nodeType)) return false;
      if (!q) return true;
      return (
        n.label.toLowerCase().includes(q) ||
        (n.summary || '').toLowerCase().includes(q) ||
        n.nodeType.toLowerCase().includes(q)
      );
    });
  }, [hiddenTypes, nodes, search]);

  const visibleIds = useMemo(() => new Set(visibleNodes.map((n) => n.id)), [visibleNodes]);

  const visibleEdges = useMemo(
    () => edges.filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to)),
    [edges, visibleIds]
  );

  // Deterministic clean coordinate layout:
  // - Ontology mode: left-to-right layered chain (Policy/Major -> Job -> Ability -> Course -> Cert)
  // - Semantic mode: radial hub-and-ring cluster around summary/synthesis nodes
  const layout = useMemo(() => {
    const pos = new Map<string, { x: number; y: number }>();
    const width = 980;
    const height = 560;

    if (mode === 'ontology') {
      const cols = new Map<string, KbGraphNodeDTO[]>();
      for (const n of visibleNodes) {
        const arr = cols.get(n.nodeType) || [];
        arr.push(n);
        cols.set(n.nodeType, arr);
      }
      const orderedCols = Array.from(cols.keys()).sort((a, b) => {
        const ia = ONTOLOGY_LAYER_ORDER.indexOf(a);
        const ib = ONTOLOGY_LAYER_ORDER.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });
      const colCount = Math.max(1, orderedCols.length);
      const colSpan = (width - 180) / Math.max(1, colCount - 1);

      orderedCols.forEach((colKey, colIdx) => {
        const items = cols.get(colKey) || [];
        const x = colCount === 1 ? width / 2 : 95 + colIdx * colSpan;
        const stepY = Math.min(115, (height - 110) / Math.max(1, items.length));
        const startY = height / 2 - ((items.length - 1) * stepY) / 2;
        items.forEach((item, rowIdx) => {
          pos.set(item.id, { x, y: startY + rowIdx * stepY });
        });
      });
    } else {
      const hubs = visibleNodes.filter((n) => n.nodeType === 'summary');
      const mid = visibleNodes.filter((n) => n.nodeType !== 'summary' && n.nodeType !== 'document');
      const docs = visibleNodes.filter((n) => n.nodeType === 'document');
      const cx = width / 2;
      const cy = height / 2;

      hubs.forEach((h, idx) => {
        pos.set(h.id, { x: cx + (idx - (hubs.length - 1) / 2) * 140, y: cy });
      });
      mid.forEach((m, idx) => {
        const angle = (idx / Math.max(1, mid.length)) * Math.PI * 2 - Math.PI / 2;
        pos.set(m.id, { x: cx + Math.cos(angle) * 210, y: cy + Math.sin(angle) * 150 });
      });
      docs.forEach((d, idx) => {
        const angle = (idx / Math.max(1, docs.length)) * Math.PI * 2 - Math.PI / 4;
        pos.set(d.id, { x: cx + Math.cos(angle) * 370, y: cy + Math.sin(angle) * 215 });
      });
    }

    return { pos, width, height };
  }, [mode, visibleNodes]);

  const selectedNode = useMemo(
    () => (selectedId ? nodes.find((n) => n.id === selectedId) || null : null),
    [nodes, selectedId]
  );

  const selectedNeighbors = useMemo(() => {
    if (!selectedNode) return { out: [] as Array<{ edge: KbGraphEdgeDTO; node: KbGraphNodeDTO }>, inc: [] as Array<{ edge: KbGraphEdgeDTO; node: KbGraphNodeDTO }> };
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const out: Array<{ edge: KbGraphEdgeDTO; node: KbGraphNodeDTO }> = [];
    const inc: Array<{ edge: KbGraphEdgeDTO; node: KbGraphNodeDTO }> = [];
    for (const e of edges) {
      if (e.from === selectedNode.id && nodeById.has(e.to)) {
        out.push({ edge: e, node: nodeById.get(e.to)! });
      }
      if (e.to === selectedNode.id && nodeById.has(e.from)) {
        inc.push({ edge: e, node: nodeById.get(e.from)! });
      }
    }
    return { out, inc };
  }, [edges, nodes, selectedNode]);

  const highlightedIds = useMemo(() => {
    if (!selectedId) return null;
    const set = new Set<string>([selectedId]);
    for (const e of edges) {
      if (e.from === selectedId) set.add(e.to);
      if (e.to === selectedId) set.add(e.from);
    }
    return set;
  }, [edges, selectedId]);

  const toggleType = (t: string) => {
    setHiddenTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
  };

  return (
    <div className="kb-graph-shell" data-testid={mode === 'ontology' ? 'kb-ontology-graph' : 'kb-semantic-graph'}>
      {/* Top Toolbar: Search + Legend Filters + Zoom */}
      <div className="kb-graph-toolbar">
        <div className="kb-graph-search">
          <Search size={13} />
          <input
            type="text"
            placeholder={mode === 'ontology' ? '搜索专业、岗位、能力、课程或标准节点…' : '搜索语义图谱节点…'}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <div className="kb-graph-legend">
          {allTypes.map((t) => {
            const st = getNodeStyle(t);
            const off = hiddenTypes.has(t);
            return (
              <button
                key={t}
                type="button"
                className={`kb-graph-legend-pill ${off ? 'is-off' : ''}`}
                onClick={() => toggleType(t)}
              >
                <span className="kb-graph-dot" style={{ background: st.border }} />
                <span>{st.label}</span>
              </button>
            );
          })}
        </div>

        <div className="kb-graph-controls">
          {sourceLabel && <span className="kb-graph-src-tag">{sourceLabel}</span>}
          <button
            type="button"
            className="icon-btn sm"
            title="放大"
            onClick={() => setZoom((z) => Math.min(1.8, Math.round((z + 0.15) * 100) / 100))}
          >
            <ZoomIn size={14} />
          </button>
          <button
            type="button"
            className="icon-btn sm"
            title="缩小"
            onClick={() => setZoom((z) => Math.max(0.55, Math.round((z - 0.15) * 100) / 100))}
          >
            <ZoomOut size={14} />
          </button>
          <button
            type="button"
            className="icon-btn sm"
            title="复位视图"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
          >
            <Maximize2 size={13} />
          </button>
        </div>
      </div>

      {/* Main Interactive SVG Canvas + Optional Slide-in Node Drawer */}
      <div className="kb-graph-body">
        <div
          className="kb-graph-stage"
          onMouseDown={(e) => {
            if ((e.target as HTMLElement).closest('.kb-graph-node-hit')) return;
            setDragging({ sx: e.clientX, sy: e.clientY, ox: pan.x, oy: pan.y });
          }}
          onMouseMove={(e) => {
            if (!dragging) return;
            setPan({ x: dragging.ox + (e.clientX - dragging.sx), y: dragging.oy + (e.clientY - dragging.sy) });
          }}
          onMouseUp={() => setDragging(null)}
          onMouseLeave={() => setDragging(null)}
        >
          {visibleNodes.length === 0 ? (
            <div className="kb-graph-empty">暂无可显示的图谱节点</div>
          ) : (
            <svg
              className="kb-graph-svg"
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              role="img"
              aria-label={mode === 'ontology' ? '本体对象关系图谱' : '知识语义关联图谱'}
            >
              <defs>
                <marker
                  id={`arrow-${mode}`}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--graph-edge-color, #b3aa9b)" />
                </marker>
                <marker
                  id={`arrow-hi-${mode}`}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#c9851c" />
                </marker>
              </defs>

              <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
                {/* Edges */}
                {visibleEdges.map((edge) => {
                  const p1 = layout.pos.get(edge.from);
                  const p2 = layout.pos.get(edge.to);
                  if (!p1 || !p2) return null;
                  const isHi =
                    selectedId !== null && (edge.from === selectedId || edge.to === selectedId);
                  const dimmed = selectedId !== null && !isHi;
                  const mx = (p1.x + p2.x) / 2;
                  const my = (p1.y + p2.y) / 2 - 14;
                  return (
                    <g key={edge.id} style={{ opacity: dimmed ? 0.18 : 1 }}>
                      <path
                        d={`M ${p1.x} ${p1.y} Q ${mx} ${my} ${p2.x} ${p2.y}`}
                        fill="none"
                        stroke={isHi ? '#c9851c' : 'var(--graph-edge-color, #cbc3b6)'}
                        strokeWidth={isHi ? 2.2 : 1.3}
                        strokeDasharray={edge.relType === 'cites_document' ? '4 4' : undefined}
                        markerEnd={`url(#${isHi ? `arrow-hi-${mode}` : `arrow-${mode}`})`}
                      />
                      {edge.label && (
                        <text
                          x={mx}
                          y={my - 2}
                          textAnchor="middle"
                          fontSize="10"
                          fill={isHi ? '#9e650d' : 'var(--graph-edge-label, #7c7468)'}
                        >
                          {edge.label}
                        </text>
                      )}
                    </g>
                  );
                })}

                {/* Nodes */}
                {visibleNodes.map((node) => {
                  const p = layout.pos.get(node.id);
                  if (!p) return null;
                  const st = getNodeStyle(node.nodeType);
                  const isSel = selectedId === node.id;
                  const dimmed = highlightedIds !== null && !highlightedIds.has(node.id);
                  const labelText = node.label.length > 14 ? `${node.label.slice(0, 13)}…` : node.label;
                  const pillW = Math.max(106, Math.min(168, labelText.length * 10 + 28));
                  const pillH = node.status ? 42 : 34;

                  return (
                    <g
                      key={node.id}
                      className="kb-graph-node-hit"
                      transform={`translate(${p.x - pillW / 2}, ${p.y - pillH / 2})`}
                      style={{ cursor: 'pointer', opacity: dimmed ? 0.25 : 1 }}
                      onClick={() => setSelectedId(node.id)}
                    >
                      <rect
                        width={pillW}
                        height={pillH}
                        rx={11}
                        fill={st.bg}
                        stroke={isSel ? '#c9851c' : st.border}
                        strokeWidth={isSel ? 2.6 : 1.4}
                        strokeDasharray={node.status === 'historical' ? '4 3' : undefined}
                      />
                      <text
                        x={pillW / 2}
                        y={node.status ? 17 : 21}
                        textAnchor="middle"
                        fontSize="11.5"
                        fontWeight={isSel ? 700 : 600}
                        fill={st.text}
                      >
                        {labelText}
                      </text>
                      {node.status && (
                        <text
                          x={pillW / 2}
                          y={33}
                          textAnchor="middle"
                          fontSize="9.5"
                          fill={st.border}
                        >
                          {node.nodeType} · {STATUS_META[node.status]?.label || node.status}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
          <div className="kb-graph-hint">
            拖拽画布平移 · 点击任意节点查看详情与证据原文（共 {visibleNodes.length} 个节点 · {visibleEdges.length} 条关系）
          </div>
        </div>

        {/* Right Node Inspector Drawer */}
        {selectedNode && (
          <aside className="kb-graph-drawer" data-testid="kb-graph-node-drawer">
            <div className="kb-graph-drawer-head">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <span className="badge">{getNodeStyle(selectedNode.nodeType).label}</span>
                {selectedNode.status && (
                  <span className={`kb-status-tag ${STATUS_META[selectedNode.status]?.cls || ''}`}>
                    {STATUS_META[selectedNode.status]?.label || selectedNode.status}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="icon-btn sm"
                aria-label="关闭节点详情"
                onClick={() => setSelectedId(null)}
              >
                <X size={14} />
              </button>
            </div>

            <h3 className="kb-graph-drawer-title">{selectedNode.label}</h3>
            {selectedNode.summary && <p className="kb-graph-drawer-desc">{selectedNode.summary}</p>}

            {selectedNode.properties && Object.keys(selectedNode.properties).length > 0 && (
              <div className="kb-graph-drawer-sec">
                <div className="kb-graph-drawer-sec-title">结构化属性</div>
                <dl className="kb-graph-prop-list">
                  {Object.entries(selectedNode.properties).map(([k, v]) => (
                    <div key={k} className="kb-graph-prop-row">
                      <dt>{k}</dt>
                      <dd>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}

            {(selectedNeighbors.out.length > 0 || selectedNeighbors.inc.length > 0) && (
              <div className="kb-graph-drawer-sec">
                <div className="kb-graph-drawer-sec-title">关联关系</div>
                <div className="kb-graph-rel-list">
                  {selectedNeighbors.out.map(({ edge, node }) => (
                    <button
                      key={edge.id}
                      type="button"
                      className="kb-graph-rel-btn"
                      onClick={() => setSelectedId(node.id)}
                    >
                      <span className="kb-graph-rel-tag">{edge.label} →</span>
                      <span>{node.label}</span>
                    </button>
                  ))}
                  {selectedNeighbors.inc.map(({ edge, node }) => (
                    <button
                      key={edge.id}
                      type="button"
                      className="kb-graph-rel-btn"
                      onClick={() => setSelectedId(node.id)}
                    >
                      <span className="kb-graph-rel-tag">← {edge.label}</span>
                      <span>{node.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="kb-graph-drawer-actions">
              {selectedNode.slug && onOpenWikiSlug && (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => onOpenWikiSlug(selectedNode.slug!)}
                >
                  <BookOpen size={13} />
                  <span>打开对应 Wiki 词条</span>
                </button>
              )}
              {selectedNode.fileId && fileMap.has(selectedNode.fileId) && onOpenFile && (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => onOpenFile(fileMap.get(selectedNode.fileId!)!)}
                >
                  <FileText size={13} />
                  <span>查看证据原文</span>
                </button>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
};
