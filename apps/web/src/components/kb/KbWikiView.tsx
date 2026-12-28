import React, { useMemo, useState } from 'react';
import type { KbFileDTO, KbWikiPageDTO, KbWikiPageType } from '@teachcub/shared';
import {
  BookOpen,
  FileText,
  Link2,
  Pencil,
  Plus,
  Search,
  Trash2,
  X
} from 'lucide-react';
import { RichMarkdown } from '../RichMarkdown';

interface KbWikiViewProps {
  kbId: string;
  pages: KbWikiPageDTO[];
  files: KbFileDTO[];
  writable: boolean;
  initialSlug?: string | null;
  onSavePage: (payload: {
    slug?: string;
    title: string;
    pageType: KbWikiPageType;
    folder: string;
    content: string;
  }) => Promise<void>;
  onDeletePage: (page: KbWikiPageDTO) => Promise<void>;
  onOpenSourceFile: (file: KbFileDTO) => void;
}

const PAGE_TYPE_LABELS: Record<KbWikiPageType, string> = {
  summary: '总览',
  concept: '概念',
  entity: '标准/实体',
  comparison: '对比',
  synthesis: '综合谱系'
};

export const KbWikiView: React.FC<KbWikiViewProps> = ({
  pages,
  files,
  writable,
  initialSlug,
  onSavePage,
  onDeletePage,
  onOpenSourceFile
}) => {
  const [search, setSearch] = useState('');
  const [selectedSlug, setSelectedSlug] = useState<string>(
    initialSlug || pages[0]?.slug || ''
  );
  const [editing, setEditing] = useState(false);
  const [editSlug, setEditSlug] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editFolder, setEditFolder] = useState('笔记');
  const [editType, setEditType] = useState<KbWikiPageType>('concept');
  const [editContent, setEditContent] = useState('');
  const [saving, setSaving] = useState(false);

  const fileMap = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);

  const filteredPages = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return pages;
    return pages.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.folder.toLowerCase().includes(q) ||
        p.content.toLowerCase().includes(q)
    );
  }, [pages, search]);

  const groupedByFolder = useMemo(() => {
    const map = new Map<string, KbWikiPageDTO[]>();
    for (const p of filteredPages) {
      const folder = p.folder || '概览';
      const arr = map.get(folder) || [];
      arr.push(p);
      map.set(folder, arr);
    }
    return Array.from(map.entries());
  }, [filteredPages]);

  const activePage = useMemo(() => {
    if (selectedSlug) {
      const hit = pages.find((p) => p.slug === selectedSlug);
      if (hit) return hit;
    }
    return pages[0] || null;
  }, [pages, selectedSlug]);

  const backlinks = useMemo(() => {
    if (!activePage) return [];
    return pages.filter(
      (p) => p.slug !== activePage.slug && p.linkedSlugs.includes(activePage.slug)
    );
  }, [activePage, pages]);

  const startCreate = () => {
    setEditSlug('');
    setEditTitle('');
    setEditFolder('笔记');
    setEditType('concept');
    setEditContent('# 新建词条\n\n在此整理要点，可使用 `[[其他词条slug|显示名]]` 建立语义关联。\n');
    setEditing(true);
  };

  const startEdit = (p: KbWikiPageDTO) => {
    setEditSlug(p.slug);
    setEditTitle(p.title);
    setEditFolder(p.folder || '概览');
    setEditType(p.pageType);
    setEditContent(p.content);
    setEditing(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTitle.trim()) return;
    setSaving(true);
    try {
      await onSavePage({
        slug: editSlug || undefined,
        title: editTitle.trim(),
        pageType: editType,
        folder: editFolder.trim() || '笔记',
        content: editContent
      });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  // Replace [[slug|label]] with clean bold text in preview; linked pills below allow instant navigation
  const formattedMarkdown = useMemo(() => {
    if (!activePage) return '';
    return activePage.content.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, slug, label) => {
      return `**${label || slug}**`;
    });
  }, [activePage]);

  return (
    <div className="kb-wiki-layout" data-testid="kb-wiki-view">
      {/* Left Directory Rail */}
      <aside className="kb-wiki-sidebar">
        <div className="kb-wiki-sidebar-head">
          <div className="kb-wiki-search">
            <Search size={13} />
            <input
              type="text"
              placeholder="筛选 Wiki 词条…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {writable && (
            <button type="button" className="btn xs primary" onClick={startCreate}>
              <Plus size={12} />
              <span>新建</span>
            </button>
          )}
        </div>

        <div className="kb-wiki-tree">
          {groupedByFolder.length === 0 ? (
            <div className="kb-wiki-empty-nav">
              {pages.length === 0 ? '暂无 Wiki 词条' : '未匹配到词条'}
            </div>
          ) : (
            groupedByFolder.map(([folder, list]) => (
              <div key={folder} className="kb-wiki-folder-group">
                <div className="kb-wiki-folder-title">
                  <span>{folder}</span>
                  <span className="kb-wiki-folder-cnt">{list.length}</span>
                </div>
                {list.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`kb-wiki-nav-item ${activePage?.slug === p.slug && !editing ? 'active' : ''}`}
                    onClick={() => {
                      setEditing(false);
                      setSelectedSlug(p.slug);
                    }}
                  >
                    <BookOpen size={13} />
                    <span className="kb-wiki-nav-label">{p.title}</span>
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Right Content / Editor */}
      <section className="kb-wiki-reader">
        {editing ? (
          <form className="kb-wiki-editor" onSubmit={handleSave}>
            <div className="kb-wiki-editor-head">
              <h3>{editSlug ? '编辑 Wiki 词条' : '新建 Wiki 词条'}</h3>
              <button type="button" className="icon-btn" onClick={() => setEditing(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="kb-wiki-editor-grid">
              <input
                className="text-input"
                placeholder="词条标题"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                required
              />
              <input
                className="text-input"
                placeholder="分类目录（如 概览 / 笔记）"
                value={editFolder}
                onChange={(e) => setEditFolder(e.target.value)}
              />
              <select
                className="select-input"
                value={editType}
                onChange={(e) => setEditType(e.target.value as KbWikiPageType)}
              >
                {Object.entries(PAGE_TYPE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              className="text-input kb-wiki-editor-textarea"
              value={editContent}
              onChange={(e) => setEditContent(e.target.value)}
              placeholder="使用 Markdown 编写词条正文…"
            />
            <div className="kb-wiki-editor-foot">
              <button type="button" className="btn ghost sm" onClick={() => setEditing(false)}>
                取消
              </button>
              <button type="submit" className="btn primary sm" disabled={saving}>
                {saving ? '保存中…' : '保存词条'}
              </button>
            </div>
          </form>
        ) : !activePage ? (
          <div className="kb-wiki-empty-main">
            <BookOpen size={28} style={{ opacity: 0.45 }} />
            <h4>本知识库暂无 Wiki 词条</h4>
            <p>
              {writable
                ? '你可以新建专题词条，将零散文档沉淀为结构化知识页与双向链接。'
                : '该内置只读知识库尚未生成 Wiki 汇总页。'}
            </p>
            {writable && (
              <button type="button" className="btn primary sm" onClick={startCreate}>
                <Plus size={13} />
                <span>新建第一篇 Wiki</span>
              </button>
            )}
          </div>
        ) : (
          <article className="kb-wiki-article">
            <header className="kb-wiki-article-head">
              <div>
                <div className="kb-wiki-meta-row">
                  <span className="badge">{PAGE_TYPE_LABELS[activePage.pageType] || '词条'}</span>
                  <span className="kb-wiki-meta-text">目录：{activePage.folder}</span>
                  <span className="kb-wiki-meta-text">
                    更新：{activePage.updatedAt.replace('T', ' ').slice(0, 16)}
                  </span>
                </div>
                <h2>{activePage.title}</h2>
              </div>
              {writable && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="btn xs" onClick={() => startEdit(activePage)}>
                    <Pencil size={12} />
                    <span>编辑</span>
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => {
                      if (!window.confirm(`确认删除 Wiki 词条「${activePage.title}」？`)) return;
                      void onDeletePage(activePage);
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              )}
            </header>

            <div className="kb-wiki-markdown">
              <RichMarkdown content={formattedMarkdown} />
            </div>

            {(activePage.linkedSlugs.length > 0 || backlinks.length > 0 || activePage.sourceFileIds.length > 0) && (
              <footer className="kb-wiki-refs">
                {activePage.linkedSlugs.length > 0 && (
                  <div className="kb-wiki-ref-group">
                    <span className="kb-wiki-ref-label">
                      <Link2 size={12} /> 关联词条
                    </span>
                    <div className="kb-wiki-ref-chips">
                      {activePage.linkedSlugs.map((slug) => {
                        const target = pages.find((p) => p.slug === slug);
                        return (
                          <button
                            key={slug}
                            type="button"
                            className="kb-wiki-ref-chip"
                            onClick={() => setSelectedSlug(slug)}
                          >
                            {target ? target.title : slug}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {backlinks.length > 0 && (
                  <div className="kb-wiki-ref-group">
                    <span className="kb-wiki-ref-label">
                      <Link2 size={12} /> 被引用自
                    </span>
                    <div className="kb-wiki-ref-chips">
                      {backlinks.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          className="kb-wiki-ref-chip"
                          onClick={() => setSelectedSlug(b.slug)}
                        >
                          {b.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {activePage.sourceFileIds.length > 0 && (
                  <div className="kb-wiki-ref-group">
                    <span className="kb-wiki-ref-label">
                      <FileText size={12} /> 溯源原文
                    </span>
                    <div className="kb-wiki-ref-chips">
                      {activePage.sourceFileIds.map((fid) => {
                        const f = fileMap.get(fid);
                        if (!f) return null;
                        return (
                          <button
                            key={fid}
                            type="button"
                            className="kb-wiki-ref-chip is-doc"
                            onClick={() => onOpenSourceFile(f)}
                          >
                            <FileText size={11} />
                            <span>{f.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </footer>
            )}
          </article>
        )}
      </section>
    </div>
  );
};
