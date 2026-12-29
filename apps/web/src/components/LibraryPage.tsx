import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KbEngineStatusDTO,
  KbFileContentResponse,
  KbFileDTO,
  KbFolderDTO,
  KbScope,
  KbSemanticGraphResponse,
  KbWikiPageDTO,
  KbWikiPageType,
  KnowledgeBaseDTO,
  OntologyGraphResponse,
  UserDTO
} from '@teachcub/shared';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronRight,
  Database,
  Eye,
  FilePlus,
  FileText,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  Lock,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import { formatBytes, formatRelativeTime } from '../utils/format';
import { FileTypeIcon } from './FileTypeIcon';
import { InlineDocumentWorkspace } from './InlineDocumentWorkspace';
import { KbWikiView } from './kb/KbWikiView';
import { KbGraphCanvas } from './kb/KbGraphCanvas';
import { KbSemanticMindmapView } from './kb/KbSemanticMindmapView';
import { KbOntologyRichGraphView } from './kb/KbOntologyRichGraphView';
import type { OntologyWorkspaceResponse } from './kb/ontologyWorkspaceTypes';

type ScopeFilter = 'all' | 'ontology' | 'personal' | 'shared' | 'official';
type KbDetailTab = 'documents' | 'wiki' | 'semantic' | 'ontology';

interface LibraryPageProps {
  user: UserDTO;
  knowledgeBases: KnowledgeBaseDTO[];
  kbEngine: KbEngineStatusDTO | null;
  selectedKbIds: string[];
  initialKbId?: string | null;
  initialReadDocName?: string | null;
  homeResetTick?: number;
  onConsumeInitialTarget?: () => void;
  onToggleSelectKb: (kbId: string) => void;
  onOpenCreateKb: () => void;
  onDeleteKb: (kb: KnowledgeBaseDTO) => void;
  onRefreshKbs: () => Promise<void>;
  onOpenKbModelSettings: () => void;
  onNotify: (msg: string, type?: 'info' | 'error') => void;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  user,
  knowledgeBases,
  kbEngine,
  selectedKbIds,
  initialKbId,
  initialReadDocName,
  homeResetTick = 0,
  onConsumeInitialTarget,
  onToggleSelectKb,
  onOpenCreateKb,
  onDeleteKb,
  onRefreshKbs,
  onOpenKbModelSettings,
  onNotify
}) => {
  // Overview state (card grid when activeKbId === null)
  const [gridSearch, setGridSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [openMenuKbId, setOpenMenuKbId] = useState<string | null>(null);

  // Edit KB modal state
  const [editingKb, setEditingKb] = useState<KnowledgeBaseDTO | null>(null);
  const [editKbName, setEditKbName] = useState('');
  const [editKbDesc, setEditKbDesc] = useState('');
  const [editKbScope, setEditKbScope] = useState<KbScope>('personal');
  const [savingKbEdit, setSavingKbEdit] = useState(false);

  // Detail view state (activeKbId !== null)
  const [activeKbId, setActiveKbId] = useState<string | null>(() => initialKbId || null);
  const [activeKbFresh, setActiveKbFresh] = useState<KnowledgeBaseDTO | null>(null);
  const [detailTab, setDetailTab] = useState<KbDetailTab>('documents');
  const [selectedFolderPath, setSelectedFolderPath] = useState<string>('ALL');
  const [kbFolders, setKbFolders] = useState<KbFolderDTO[]>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [wikiPages, setWikiPages] = useState<KbWikiPageDTO[]>([]);
  const [focusWikiSlug, setFocusWikiSlug] = useState<string | null>(null);
  const [semanticGraph, setSemanticGraph] = useState<KbSemanticGraphResponse | null>(null);
  const [ontologyGraph, setOntologyGraph] = useState<OntologyGraphResponse | null>(null);
  const [ontologyWorkspace, setOntologyWorkspace] = useState<OntologyWorkspaceResponse | null>(null);
  const [ontologyWorkspaceError, setOntologyWorkspaceError] = useState<string | null>(null);
  const [selectedMajorScope, setSelectedMajorScope] = useState<string>('');
  const [focusSemanticTermId, setFocusSemanticTermId] = useState<string | null>(null);
  const [pendingOntologyDrill, setPendingOntologyDrill] = useState<{ conceptKey: string; subMode?: string } | null>(null);
  const [loadingSubView, setLoadingSubView] = useState(false);
  const [fileSearch, setFileSearch] = useState('');
  const [kbFiles, setKbFiles] = useState<KbFileDTO[]>([]);
  const [loadingKbFiles, setLoadingKbFiles] = useState(false);
  const [uploadingKb, setUploadingKb] = useState(false);
  const [rebuildingKbId, setRebuildingKbId] = useState<string | null>(null);
  const [creatingNote, setCreatingNote] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const kbUploadRef = useRef<HTMLInputElement>(null);

  // Full-text KB document inline reader/editor
  const [readingDoc, setReadingDoc] = useState<KbFileContentResponse | null>(null);
  const [loadingDocRead, setLoadingDocRead] = useState(false);
  const [readingDocTitle, setReadingDocTitle] = useState('');
  const [readingDocKbId, setReadingDocKbId] = useState<string | null>(null);
  const [kbFilesError, setKbFilesError] = useState<string | null>(null);
  const [kbFilesReloadTick, setKbFilesReloadTick] = useState(0);

  const docReadSeqRef = useRef(0);
  const pendingReadTargetRef = useRef<{ kbId: string | null; docName: string } | null>(null);
  const autoRebuiltOfficialRef = useRef<Set<string>>(new Set());

  const openKbDocReader = useCallback(
    async (kbId: string, file: KbFileDTO) => {
      const reqSeq = ++docReadSeqRef.current;
      setReadingDocKbId(kbId);
      setReadingDocTitle(file.name);
      setReadingDoc(null);
      setLoadingDocRead(true);
      try {
        const res = await api.getKbFileContent(kbId, file.id);
        if (reqSeq !== docReadSeqRef.current) return;
        setReadingDoc(res);
      } catch (err) {
        if (reqSeq !== docReadSeqRef.current) return;
        onNotify(err instanceof ApiError ? err.message : '读取知识库文档失败', 'error');
        setReadingDocTitle('');
        setReadingDocKbId(null);
      } finally {
        if (reqSeq === docReadSeqRef.current) {
          setLoadingDocRead(false);
        }
      }
    },
    [onNotify]
  );

  const closeKbDocReader = useCallback(() => {
    docReadSeqRef.current += 1;
    setReadingDoc(null);
    setLoadingDocRead(false);
    setReadingDocTitle('');
    setReadingDocKbId(null);
  }, []);

  const openKbDocReaderRef = useRef(openKbDocReader);
  openKbDocReaderRef.current = openKbDocReader;
  const consumeInitialTargetRef = useRef(onConsumeInitialTarget);
  consumeInitialTargetRef.current = onConsumeInitialTarget;

  // Return to Card-Grid overview when user re-clicks the Knowledge Base icon on NavRail
  const lastResetTickRef = useRef(homeResetTick);
  useEffect(() => {
    if (homeResetTick !== lastResetTickRef.current) {
      lastResetTickRef.current = homeResetTick;
      closeKbDocReader();
      setCreatingNote(false);
      setActiveKbId(null);
    }
  }, [homeResetTick, closeKbDocReader]);

  // Close card overflow menu on outside click
  useEffect(() => {
    if (!openMenuKbId) return;
    const handleOutside = () => setOpenMenuKbId(null);
    window.addEventListener('click', handleOutside);
    return () => window.removeEventListener('click', handleOutside);
  }, [openMenuKbId]);

  // Handle deep-link targets from Citation Pane, Settings free-quota guide, SearchModal, or newly created KB
  useEffect(() => {
    if (initialKbId) {
      if (initialReadDocName) {
        pendingReadTargetRef.current = { kbId: initialKbId, docName: initialReadDocName };
      }
      setActiveKbId(initialKbId);
      onConsumeInitialTarget?.();
    } else if (initialReadDocName) {
      const fallbackKb = knowledgeBases.find((k) => k.isOfficial) || knowledgeBases[0] || null;
      pendingReadTargetRef.current = { kbId: fallbackKb?.id ?? null, docName: initialReadDocName };
      if (fallbackKb) {
        setActiveKbId(fallbackKb.id);
        onConsumeInitialTarget?.();
      }
    }
  }, [initialKbId, initialReadDocName, knowledgeBases, onConsumeInitialTarget]);

  // If the currently open KB was deleted, return cleanly to Card-Grid overview
  useEffect(() => {
    if (activeKbId && !initialKbId && knowledgeBases.length > 0 && !knowledgeBases.some((k) => k.id === activeKbId)) {
      closeKbDocReader();
      setActiveKbId(null);
    }
  }, [activeKbId, initialKbId, knowledgeBases, closeKbDocReader]);

  const activeKbExists = Boolean(activeKbId && knowledgeBases.some((k) => k.id === activeKbId));

  // Reset detail filters when entering another KB
  useEffect(() => {
    setFileSearch('');
    setCreatingNote(false);
  }, [activeKbId]);

  // Reset fresh KB snapshot whenever parent list updates
  useEffect(() => {
    setActiveKbFresh(null);
  }, [knowledgeBases]);

  // Load files of the currently opened KB
  useEffect(() => {
    if (!activeKbId || !activeKbExists) return;
    let cancelled = false;
    setLoadingKbFiles(true);
    setKbFilesError(null);
    api
      .listKbFiles(activeKbId)
      .then((res) => {
        if (cancelled) return;
        setKbFiles(res.files || []);
        setKbFilesError(null);
        if (res.knowledgeBase) {
          setActiveKbFresh(res.knowledgeBase);
        }
        const pending = pendingReadTargetRef.current;
        const targetDocName =
          pending && (!pending.kbId || pending.kbId === activeKbId)
            ? pending.docName
            : !pending
              ? initialReadDocName
              : null;
        if (targetDocName) {
          const list = res.files || [];
          const found =
            list.find((f) => f.name === targetDocName) ||
            list.find((f) => f.name.includes(targetDocName) || targetDocName.includes(f.name));
          pendingReadTargetRef.current = null;
          if (found) {
            void openKbDocReaderRef.current(activeKbId, found);
          }
          consumeInitialTargetRef.current?.();
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setKbFilesError(err instanceof ApiError ? err.message : '加载知识库文档列表失败，请稍后重试');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingKbFiles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeKbId, activeKbExists, initialReadDocName, kbFilesReloadTick]);

  const baseActiveKb = activeKbId ? knowledgeBases.find((k) => k.id === activeKbId) || null : null;
  const activeKb =
    baseActiveKb && activeKbFresh?.id === baseActiveKb.id
      ? { ...baseActiveKb, ...activeKbFresh }
      : baseActiveKb;

  const canManageSharedScope = useMemo(
    () =>
      Boolean(
        user.role === 'admin' ||
          user.orgRoles?.includes('campus_admin') ||
          user.orgRoles?.includes('dept_admin')
      ),
    [user.role, user.orgRoles]
  );

  const canWriteKb = useCallback(
    (kb: KnowledgeBaseDTO | null) =>
      Boolean(
        kb &&
          ((!kb.isOfficial && !kb.readonlyBuiltin) || user.role === 'admin') &&
          (kb.scope === 'personal' || user.role === 'admin' || Boolean(kb.isOwner))
      ),
    [user.role]
  );

  const canWriteActiveKb = canWriteKb(activeKb);

  // Reset detail tab & load folder tree / wiki / graphs when entering a KB
  useEffect(() => {
    setDetailTab('documents');
    setSelectedFolderPath('ALL');
    setFocusWikiSlug(null);
    setFocusSemanticTermId(null);
    setPendingOntologyDrill(null);
    setSemanticGraph(null);
    setOntologyGraph(null);
    setOntologyWorkspace(null);
    setOntologyWorkspaceError(null);
    setSelectedMajorScope('');
    if (!activeKbId) {
      setKbFolders([]);
      setWikiPages([]);
      return;
    }
    let cancelled = false;
    void Promise.all([
      api.listKbFolders(activeKbId).catch(() => ({ folders: [] })),
      api.listKbWikiPages(activeKbId).catch(() => ({ pages: [] }))
    ]).then(([fRes, wRes]) => {
      if (cancelled) return;
      setKbFolders(fRes.folders);
      setWikiPages(wRes.pages);
    });
    return () => {
      cancelled = true;
    };
  }, [activeKbId]);

  // Load rich 5-major ontology workspace (standalone Docker gateway OR bundled 5-major fallback)
  const loadOntologyWorkspace = useCallback(
    async (kbId: string, scope?: string) => {
      setLoadingSubView(true);
      setOntologyWorkspaceError(null);
      try {
        const res = await api.getKbOntologyWorkspace(kbId, scope || undefined);
        setOntologyWorkspace(res);
        setSelectedMajorScope(res.snapshot.scope);
      } catch (err) {
        setOntologyWorkspace(null);
        setOntologyWorkspaceError(err instanceof ApiError ? err.message : '加载专业本体工作台失败');
      } finally {
        setLoadingSubView(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!activeKbId || !activeKb?.hasOntology) return;
    void loadOntologyWorkspace(activeKbId, selectedMajorScope || undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKbId, activeKb?.hasOntology]);

  useEffect(() => {
    if (!activeKbId) return;
    if (activeKb?.hasOntology) return;
    let cancelled = false;
    if (detailTab === 'semantic' && !semanticGraph) {
      setLoadingSubView(true);
      void api
        .getKbSemanticGraph(activeKbId)
        .then((res) => {
          if (!cancelled) setSemanticGraph(res);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLoadingSubView(false);
        });
    } else if (detailTab === 'ontology' && !ontologyGraph) {
      setLoadingSubView(true);
      void api
        .getKbOntologyGraph(activeKbId)
        .then((res) => {
          if (!cancelled) setOntologyGraph(res);
        })
        .catch((err) => {
          if (!cancelled) onNotify(err instanceof ApiError ? err.message : '加载本体图谱失败', 'error');
        })
        .finally(() => {
          if (!cancelled) setLoadingSubView(false);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [activeKbId, activeKb?.hasOntology, detailTab, onNotify, ontologyGraph, semanticGraph]);

  const effectiveWikiPages = useMemo<KbWikiPageDTO[]>(() => {
    const richPages = ontologyWorkspace?.snapshot?.wiki_pages;
    if (activeKb?.hasOntology && Array.isArray(richPages) && richPages.length > 0) {
      return richPages.map((p, idx) => ({
        id: `ont_wiki_${ontologyWorkspace!.snapshot.scope}_${p.slug || idx}`,
        kbId: activeKb.id,
        slug: p.slug || `wiki-${idx}`,
        title: p.title || '专题 Wiki',
        pageType: 'summary' as KbWikiPageType,
        folder: p.domain || ontologyWorkspace!.snapshot.active_major?.major_name || '专题综述',
        content: p.markdown || p.body_md || p.content || p.summary || '',
        sourceFileIds: [],
        linkedSlugs: [],
        updatedBy: '专业本体中枢',
        createdAt: p.updated_at || new Date().toISOString(),
        updatedAt: p.updated_at || new Date().toISOString()
      }));
    }
    return wikiPages;
  }, [activeKb?.hasOntology, activeKb?.id, ontologyWorkspace, wikiPages]);

  const handleCreateFolderSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeKb || !newFolderName.trim()) return;
    try {
      const res = await api.createKbFolder(activeKb.id, { name: newFolderName.trim() });
      setKbFolders((prev) =>
        prev.some((f) => f.path === res.folder.path) ? prev : [...prev, res.folder]
      );
      setNewFolderName('');
      setCreatingFolder(false);
      setSelectedFolderPath(res.folder.path);
      onNotify(`已新建目录「${res.folder.name}」`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '创建目录失败', 'error');
    }
  };

  // Auto-warmup vectors once for the built-in Official Guide KB when an Embedding model is configured
  useEffect(() => {
    if (
      !activeKb ||
      !activeKb.isOfficial ||
      !activeKb.vectorModel ||
      activeKb.hybridReady ||
      (activeKb.totalChunkCount ?? 0) === 0 ||
      rebuildingKbId
    ) {
      return;
    }
    const key = `${activeKb.id}::${activeKb.vectorModel}`;
    if (autoRebuiltOfficialRef.current.has(key)) return;
    autoRebuiltOfficialRef.current.add(key);
    setRebuildingKbId(activeKb.id);
    void api
      .rebuildKbVectors(activeKb.id)
      .then(async () => {
        await onRefreshKbs();
        const filesRes = await api.listKbFiles(activeKb.id).catch(() => null);
        if (filesRes?.knowledgeBase) {
          setActiveKbFresh(filesRes.knowledgeBase);
        }
      })
      .catch(() => {
        // Offline or transient embedding failure: stay quietly on keyword retrieval
      })
      .finally(() => {
        setRebuildingKbId(null);
      });
  }, [activeKb, rebuildingKbId, onRefreshKbs]);

  const scopeCounts = useMemo(() => {
    let ontology = 0;
    let personal = 0;
    let shared = 0;
    let official = 0;
    for (const kb of knowledgeBases) {
      if (kb.hasOntology) ontology += 1;
      if (kb.isOfficial) official += 1;
      else if (kb.scope === 'shared') shared += 1;
      else personal += 1;
    }
    return { all: knowledgeBases.length, ontology, personal, shared, official };
  }, [knowledgeBases]);

  const showScopeFilters =
    [scopeCounts.ontology > 0, scopeCounts.personal > 0, scopeCounts.shared > 0, scopeCounts.official > 0].filter(Boolean).length >= 2;

  const filteredKbs = useMemo(() => {
    const q = gridSearch.trim().toLowerCase();
    return knowledgeBases.filter((kb) => {
      if (scopeFilter === 'ontology' && !kb.hasOntology) return false;
      if (scopeFilter === 'official' && !kb.isOfficial) return false;
      if (scopeFilter === 'shared' && (kb.isOfficial || kb.scope !== 'shared')) return false;
      if (scopeFilter === 'personal' && (kb.isOfficial || kb.scope !== 'personal')) return false;
      if (!q) return true;
      return (
        kb.name.toLowerCase().includes(q) ||
        (kb.description || '').toLowerCase().includes(q) ||
        (kb.majorName || '').toLowerCase().includes(q) ||
        (kb.majorCode || '').toLowerCase().includes(q)
      );
    });
  }, [knowledgeBases, gridSearch, scopeFilter]);

  const filteredKbFiles = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    return kbFiles.filter((f) => {
      if (selectedFolderPath !== 'ALL' && (f.folderPath || '/') !== selectedFolderPath) {
        return false;
      }
      if (!q) return true;
      return (
        f.name.toLowerCase().includes(q) ||
        (f.uploaderName || '').toLowerCase().includes(q) ||
        (f.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [kbFiles, fileSearch, selectedFolderPath]);

  const handleSaveKbDoc = async (nextContent: string) => {
    if (!readingDoc || !readingDocKbId) return;
    try {
      const updated = await api.updateKbFileContent(readingDocKbId, readingDoc.file.id, nextContent);
      setReadingDoc(updated);
      setKbFiles((prev) => prev.map((f) => (f.id === updated.file.id ? updated.file : f)));
      await onRefreshKbs();
      onNotify(`已保存「${updated.file.name}」并同步重建 ${updated.file.chunkCount} 段索引`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '保存文档失败', 'error');
      throw err;
    }
  };

  const handleUploadKbFiles = async (files: FileList | null) => {
    if (!activeKb || !files || files.length === 0) return;
    setUploadingKb(true);
    try {
      const uploadedFiles: KbFileDTO[] = [];
      for (const f of Array.from(files)) {
        const up = await api.uploadKbFile(activeKb.id, f);
        uploadedFiles.push(up.file);
      }
      const res = await api.listKbFiles(activeKb.id);
      setKbFiles(res.files);
      if (res.knowledgeBase) setActiveKbFresh(res.knowledgeBase);
      await onRefreshKbs();
      const totalChunks = uploadedFiles.reduce((sum, f) => sum + (f.chunkCount || 0), 0);
      const zeroFiles = uploadedFiles.filter((f) => (f.chunkCount || 0) === 0);
      if (zeroFiles.length > 0) {
        const hasLegacyPpt = zeroFiles.some((z) => z.ext.toLowerCase() === '.ppt');
        const extraTip = hasLegacyPpt
          ? '老版 .ppt 建议在 WPS/PowerPoint 中另存为 .pptx 或 .pdf 后重新上传'
          : '可能是纯图片扫描件、加密文档或空文件，扫描件可配置视觉模型后点「重建向量」';
        onNotify(
          `已上传 ${uploadedFiles.length} 个文件（共解析 ${totalChunks} 段），但「${zeroFiles[0]!.name}」等 ${zeroFiles.length} 个文件未提取出文字（${extraTip}）`,
          'error'
        );
      } else {
        onNotify(`已上传并解析 ${uploadedFiles.length} 个文件至「${activeKb.name}」（共 ${totalChunks} 段索引）`);
      }
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '上传知识库文件失败', 'error');
    } finally {
      setUploadingKb(false);
    }
  };

  const handleRebuildKbVectors = async (targetKb: KnowledgeBaseDTO) => {
    if (rebuildingKbId) return;
    setRebuildingKbId(targetKb.id);
    try {
      const res = await api.rebuildKbVectors(targetKb.id);
      await onRefreshKbs();
      if (activeKbId === targetKb.id) {
        const filesRes = await api.listKbFiles(targetKb.id).catch(() => null);
        if (filesRes?.files) setKbFiles(filesRes.files);
        if (filesRes?.knowledgeBase) setActiveKbFresh(filesRes.knowledgeBase);
      }
      const isOk =
        res.totalChunks === 0 ||
        res.embeddedChunks > 0 ||
        res.skippedChunks === res.totalChunks;
      onNotify(res.message, isOk ? 'info' : 'error');
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '重建知识库向量失败', 'error');
    } finally {
      setRebuildingKbId(null);
    }
  };

  const handleCreateKbTextNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeKb || !noteTitle.trim() || !noteBody.trim()) return;
    try {
      const name = noteTitle.trim().endsWith('.md') ? noteTitle.trim() : `${noteTitle.trim()}.md`;
      await api.createKbTextFile(activeKb.id, { name, content: noteBody.trim() });
      setNoteTitle('');
      setNoteBody('');
      setCreatingNote(false);
      const res = await api.listKbFiles(activeKb.id);
      setKbFiles(res.files);
      if (res.knowledgeBase) setActiveKbFresh(res.knowledgeBase);
      await onRefreshKbs();
      onNotify(`已写入知识条目「${name}」`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '创建条目失败', 'error');
    }
  };

  const openEditKbModal = (kb: KnowledgeBaseDTO) => {
    setOpenMenuKbId(null);
    setEditingKb(kb);
    setEditKbName(kb.name);
    setEditKbDesc(kb.description || '');
    setEditKbScope(kb.scope);
  };

  const handleSaveKbEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingKb || !editKbName.trim() || savingKbEdit) return;
    setSavingKbEdit(true);
    try {
      const res = await api.updateKnowledgeBase(editingKb.id, {
        name: editKbName.trim(),
        description: editKbDesc.trim(),
        scope: canManageSharedScope ? editKbScope : editingKb.scope
      });
      if (activeKbId === editingKb.id && res.knowledgeBase) {
        setActiveKbFresh(res.knowledgeBase);
      }
      await onRefreshKbs();
      setEditingKb(null);
      onNotify(`已更新知识库「${res.knowledgeBase.name}」`);
    } catch (err) {
      onNotify(err instanceof ApiError ? err.message : '更新知识库失败', 'error');
    } finally {
      setSavingKbEdit(false);
    }
  };

  const renderVectorBadge = (kb: KnowledgeBaseDTO, compact = false) => {
    if (kb.fileCount > 0 && (kb.totalChunkCount ?? 0) === 0) {
      return (
        <span
          className="badge telo-kb-vector-badge pending"
          title="文件已保存但尚未提取出可检索正文，可点击「重建向量」重新解析"
        >
          <AlertTriangle size={11} />
          {compact ? '未解析正文' : '未解析出正文（0 段）'}
        </span>
      );
    }
    if (kb.vectorModel) {
      const ready = Boolean(kb.hybridReady || kb.fileCount === 0);
      return (
        <span
          className={`badge telo-kb-vector-badge ${ready ? 'ready' : 'pending'}`}
          title={`语义向量模型：${kb.vectorModel}`}
        >
          <Sparkles size={11} />
          {kb.fileCount === 0
            ? compact
              ? '语义就绪'
              : '已启用语义向量 · 待上传文档'
            : kb.hybridReady
              ? compact
                ? `语义就绪`
                : `已启用语义向量 ${kb.vectorChunkCount ?? 0}/${kb.totalChunkCount ?? 0} 段`
              : compact
                ? `待建向量`
                : `待建语义向量 ${kb.vectorChunkCount ?? 0}/${kb.totalChunkCount ?? 0} 段`}
        </span>
      );
    }
    if (kbEngine?.mode === 'weknora' && !kb.isOfficial) {
      return <span className="badge muted">深度语义检索</span>;
    }
    return <span className="badge muted">{compact ? '关键词检索' : '内建关键词检索'}</span>;
  };

  const handleBackToGrid = () => {
    closeKbDocReader();
    setCreatingNote(false);
    setActiveKbId(null);
  };

  return (
    <div className="telo-split-view">
      <div className="telo-sub-main telo-kb-full-main">
        {/* ==================== VIEW 3: INLINE FULL-TEXT DOCUMENT READER ==================== */}
        {readingDoc || loadingDocRead ? (
          <InlineDocumentWorkspace
            title={readingDoc?.file.name || readingDocTitle}
            ext={readingDoc?.file.ext}
            subtitle={
              readingDoc
                ? `${activeKb?.name || '知识库'} · ${readingDoc.file.uploaderName || '系统'} · ${formatBytes(readingDoc.file.sizeBytes)} · 已切分 ${readingDoc.file.chunkCount} 段索引`
                : '正在加载文档…'
            }
            content={readingDoc?.content || ''}
            loading={loadingDocRead}
            editable={Boolean(readingDoc?.isText && canWriteActiveKb)}
            readOnlyHint={activeKb?.isOfficial && user.role !== 'admin' ? '官方只读' : undefined}
            backLabel={`返回「${activeKb?.name || '文件列表'}」`}
            onBack={closeKbDocReader}
            onSave={handleSaveKbDoc}
            headerActions={
              (readingDoc?.file.name || readingDocTitle).includes('免费领取') ? (
                <button type="button" className="btn xs primary" onClick={onOpenKbModelSettings}>
                  <Settings2 size={12} />
                  去设置填 API Key
                </button>
              ) : undefined
            }
          />
        ) : activeKb ? (
          /* ==================== VIEW 2: KNOWLEDGE BASE DETAIL VIEW ==================== */
          <div className="telo-kb-shell">
            <div className="telo-kb-breadcrumb">
              <button type="button" className="telo-kb-back-btn" onClick={handleBackToGrid}>
                <ArrowLeft size={14} />
                <span>返回知识库</span>
              </button>
              <span className="telo-kb-crumb-sep">/</span>
              <span className="telo-kb-crumb-cur">{activeKb.name}</span>
            </div>

            <div className="telo-kb-detail-head">
              <div className="telo-kb-detail-title-col">
                <div className="telo-kb-title-row">
                  <h1>{activeKb.name}</h1>
                  {activeKb.hasOntology ? (
                    <span className="badge brand">
                      <Lock size={10} style={{ marginRight: 3 }} />
                      内置只读 · 本体库
                    </span>
                  ) : activeKb.isOfficial ? (
                    <span className="badge brand">官方内置</span>
                  ) : (
                    <span className="badge">{activeKb.scope === 'shared' ? '团队共享' : '个人库'}</span>
                  )}
                  {activeKb.hasOntology && ontologyWorkspace && (
                    <>
                      <select
                        className="select-input is-compact"
                        data-testid="kb-major-scope-select"
                        aria-label="切换专业本体空间"
                        style={{ minWidth: 185 }}
                        value={selectedMajorScope || ontologyWorkspace.snapshot.scope}
                        onChange={(e) => {
                          const nextScope = e.target.value;
                          setSelectedMajorScope(nextScope);
                          void loadOntologyWorkspace(activeKb.id, nextScope);
                        }}
                      >
                        {ontologyWorkspace.allowedMajors.map((m) => (
                          <option key={m.scope} value={m.scope}>
                            {m.major_code} {m.major_name}
                          </option>
                        ))}
                      </select>
                      <span className="badge">
                        {ontologyWorkspace.gatewayMode === 'external-docker'
                          ? '独立本体 Docker'
                          : `首批 ${ontologyWorkspace.allowedMajors.length} 专业权限范围`}
                      </span>
                    </>
                  )}
                  {!activeKb.hasOntology && activeKb.majorName && (
                    <span className="badge">
                      {activeKb.majorCode ? `${activeKb.majorCode} ` : ''}
                      {activeKb.majorName}
                    </span>
                  )}
                  {renderVectorBadge(activeKb, false)}
                </div>
                <p className="telo-page-sub">
                  {activeKb.description || '上传教学大纲、管理制度与参考资料，对话中自动精准检出出处'}
                </p>
              </div>

              <div className="telo-kb-detail-actions">
                <button
                  type="button"
                  className={`btn xs ${selectedKbIds.includes(activeKb.id) ? 'primary' : ''}`}
                  onClick={() => onToggleSelectKb(activeKb.id)}
                >
                  {selectedKbIds.includes(activeKb.id) ? <Check size={12} /> : <Database size={12} />}
                  {selectedKbIds.includes(activeKb.id) ? '对话中已选用' : '对话中选用'}
                </button>
                {!activeKb.isOfficial && canWriteActiveKb && (
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => openEditKbModal(activeKb)}
                  >
                    <Pencil size={12} />
                    编辑信息
                  </button>
                )}
                <button type="button" className="btn xs" onClick={onOpenKbModelSettings}>
                  <Settings2 size={12} />
                  检索模型
                </button>
                {activeKb.vectorModel && (canWriteActiveKb || activeKb.isOfficial) && (
                  <button
                    type="button"
                    className="btn xs telo-kb-rebuild-btn"
                    disabled={rebuildingKbId === activeKb.id}
                    title={`使用 ${activeKb.vectorModel} 补全或重建当前知识库语义向量`}
                    onClick={() => void handleRebuildKbVectors(activeKb)}
                  >
                    {rebuildingKbId === activeKb.id ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <RefreshCw size={12} />
                    )}
                    {rebuildingKbId === activeKb.id ? '重建中…' : '重建向量'}
                  </button>
                )}
                {canWriteActiveKb && (
                  <>
                    <input
                      ref={kbUploadRef}
                      type="file"
                      multiple
                      accept=".md,.markdown,.txt,.pdf,.docx,.doc,.pptx,.ppt,.xlsx,.xls,.csv,.json,.html,.htm,.png,.jpg,.jpeg,.webp"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        void handleUploadKbFiles(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => setCreatingNote((v) => !v)}
                    >
                      <FilePlus size={12} />
                      写条目
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={uploadingKb}
                      onClick={() => kbUploadRef.current?.click()}
                    >
                      {uploadingKb ? <Loader2 size={12} className="spin" /> : <Upload size={12} />}
                      {uploadingKb ? '解析建索引中…' : '上传资料'}
                    </button>
                  </>
                )}
                {!activeKb.isOfficial && canWriteActiveKb && (
                  <button
                    type="button"
                    className="icon-btn sm danger"
                    title="删除该知识库"
                    onClick={() => onDeleteKb(activeKb)}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>

            {/* View Tabs: 4 views (文档/Wiki/语义图谱/本体图谱) on Ontology KBs; 2 views (文档/Wiki) on Personal KBs */}
            <div className="kb-detail-tabs" role="tablist" aria-label="知识库视图切换" data-testid="kb-detail-tabs">
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === 'documents'}
                className={`kb-detail-tab ${detailTab === 'documents' ? 'active' : ''}`}
                onClick={() => setDetailTab('documents')}
              >
                <FileText size={14} />
                <span>文档</span>
                <span className="kb-detail-tab-cnt">{kbFiles.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === 'wiki'}
                className={`kb-detail-tab ${detailTab === 'wiki' ? 'active' : ''}`}
                onClick={() => setDetailTab('wiki')}
              >
                <BookOpen size={14} />
                <span>Wiki</span>
                <span className="kb-detail-tab-cnt">{effectiveWikiPages.length}</span>
              </button>
              {activeKb.hasOntology && (
                <>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'semantic'}
                    className={`kb-detail-tab ${detailTab === 'semantic' ? 'active' : ''}`}
                    onClick={() => setDetailTab('semantic')}
                  >
                    <GitBranch size={14} />
                    <span>语义</span>
                    {(ontologyWorkspace?.snapshot.semantics?.length ?? 0) > 0 && (
                      <span className="kb-detail-tab-cnt">{ontologyWorkspace!.snapshot.semantics.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'ontology'}
                    className={`kb-detail-tab ${detailTab === 'ontology' ? 'active' : ''}`}
                    onClick={() => setDetailTab('ontology')}
                  >
                    <Network size={14} />
                    <span>本体图谱</span>
                    {(ontologyWorkspace?.snapshot.tri_color_graph?.nodes?.length ?? activeKb.ontologyEntityCount ?? 0) > 0 && (
                      <span className="kb-detail-tab-cnt">
                        {ontologyWorkspace?.snapshot.tri_color_graph?.nodes?.length ?? activeKb.ontologyEntityCount}
                      </span>
                    )}
                  </button>
                </>
              )}
            </div>

            {detailTab === 'wiki' ? (
              <KbWikiView
                kbId={activeKb.id}
                pages={effectiveWikiPages}
                files={kbFiles}
                writable={!activeKb.hasOntology && canWriteActiveKb}
                initialSlug={focusWikiSlug}
                onSavePage={async (payload) => {
                  await api.saveKbWikiPage(activeKb.id, payload);
                  const wRes = await api.listKbWikiPages(activeKb.id);
                  setWikiPages(wRes.pages);
                  setSemanticGraph(null);
                  await onRefreshKbs();
                  onNotify(`已保存 Wiki 词条「${payload.title}」`);
                }}
                onDeletePage={async (p) => {
                  await api.deleteKbWikiPage(activeKb.id, p.id);
                  const wRes = await api.listKbWikiPages(activeKb.id);
                  setWikiPages(wRes.pages);
                  setSemanticGraph(null);
                  await onRefreshKbs();
                  onNotify(`已删除 Wiki 词条「${p.title}」`);
                }}
                onOpenSourceFile={(f) => void openKbDocReader(activeKb.id, f)}
              />
            ) : detailTab === 'semantic' ? (
              activeKb.hasOntology ? (
                loadingSubView && !ontologyWorkspace ? (
                  <div className="telo-loading-row">
                    <Loader2 size={15} className="spin" />
                    <span>正在加载 5 级语义脑图与口径库…</span>
                  </div>
                ) : ontologyWorkspaceError ? (
                  <div className="telo-empty-card">{ontologyWorkspaceError}</div>
                ) : ontologyWorkspace ? (
                  <KbSemanticMindmapView
                    snapshot={ontologyWorkspace.snapshot}
                    canEdit={ontologyWorkspace.canEditSemantics}
                    initialTermId={focusSemanticTermId}
                    onSaveSemantic={async (termId, payload) => {
                      await api.saveKbOntologySemantic(activeKb.id, termId, payload);
                      onNotify(`已保存语义口径「${String(payload.term_name || '')}」`);
                      await loadOntologyWorkspace(activeKb.id, ontologyWorkspace.snapshot.scope);
                    }}
                    onJumpToOntologyDrill={(conceptKey, subMode) => {
                      setPendingOntologyDrill({ conceptKey, subMode });
                      setDetailTab('ontology');
                    }}
                    onJumpToWiki={(slug) => {
                      setFocusWikiSlug(slug);
                      setDetailTab('wiki');
                    }}
                    onRunValidate={() => {
                      setDetailTab('ontology');
                      onNotify('请在右侧节点「挂载行动」中点击实跑红线校验');
                    }}
                    onRunSimulate={() => {
                      setDetailTab('ontology');
                      onNotify('请在右侧节点「挂载行动」中点击演练上游修订穿透');
                    }}
                    onNotify={onNotify}
                  />
                ) : null
              ) : (
                <KbGraphCanvas
                  mode="semantic"
                  nodes={semanticGraph?.nodes || []}
                  edges={semanticGraph?.edges || []}
                  files={kbFiles}
                  sourceLabel={semanticGraph?.source === 'weknora' ? 'WeKnora 语义图谱' : '语义互链图'}
                  onOpenFile={(f) => void openKbDocReader(activeKb.id, f)}
                  onOpenWikiSlug={(slug) => {
                    setFocusWikiSlug(slug);
                    setDetailTab('wiki');
                  }}
                />
              )
            ) : detailTab === 'ontology' ? (
              activeKb.hasOntology ? (
                loadingSubView && !ontologyWorkspace ? (
                  <div className="telo-loading-row">
                    <Loader2 size={15} className="spin" />
                    <span>正在加载专业本体三色图谱与三域架构…</span>
                  </div>
                ) : ontologyWorkspaceError ? (
                  <div className="telo-empty-card">{ontologyWorkspaceError}</div>
                ) : ontologyWorkspace ? (
                  <KbOntologyRichGraphView
                    snapshot={ontologyWorkspace.snapshot}
                    initialDrill={pendingOntologyDrill}
                    onConsumeInitialDrill={() => setPendingOntologyDrill(null)}
                    onFetchConceptInstances={async (conceptKey) => {
                      try {
                        return await api.getKbOntologyConceptInstances(
                          activeKb.id,
                          conceptKey,
                          ontologyWorkspace.snapshot.scope
                        );
                      } catch (err) {
                        onNotify(err instanceof ApiError ? err.message : '加载实例明细失败', 'error');
                        return null;
                      }
                    }}
                    onRunAction={async (action, payload) => {
                      try {
                        return await api.runKbOntologyAction(activeKb.id, action, {
                          scope: ontologyWorkspace.snapshot.scope,
                          ...(payload || {})
                        });
                      } catch (err) {
                        onNotify(err instanceof ApiError ? err.message : '执行本体行动失败', 'error');
                        return null;
                      }
                    }}
                    onJumpToSemantic={(termId) => {
                      setFocusSemanticTermId(termId);
                      setDetailTab('semantic');
                    }}
                    onJumpToWiki={(slug) => {
                      setFocusWikiSlug(slug);
                      setDetailTab('wiki');
                    }}
                    onJumpToDocs={(query) => {
                      if (query) setFileSearch(query);
                      setDetailTab('documents');
                    }}
                    onNotify={onNotify}
                  />
                ) : null
              ) : (
                <KbGraphCanvas
                  mode="ontology"
                  nodes={ontologyGraph?.nodes || []}
                  edges={ontologyGraph?.edges || []}
                  files={kbFiles}
                  sourceLabel="本体关系图谱"
                  onOpenFile={(f) => void openKbDocReader(activeKb.id, f)}
                />
              )
            ) : (
              <div className="kb-docs-split">
                {/* Left Folder Directory Tree (matches Fig 2 in Telo Warm Paper theme) */}
                <aside className="kb-folder-rail" data-testid="kb-folder-rail">
                  <div className="kb-folder-rail-head">
                    <span>目录</span>
                    {canWriteActiveKb && (
                      <button
                        type="button"
                        className="icon-btn sm"
                        title="新建目录"
                        onClick={() => setCreatingFolder((v) => !v)}
                      >
                        <FolderPlus size={13} />
                      </button>
                    )}
                  </div>
                  {creatingFolder && (
                    <form className="kb-folder-create-form" onSubmit={handleCreateFolderSubmit}>
                      <input
                        className="field-input sm"
                        placeholder="新目录名"
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        autoFocus
                      />
                      <button type="submit" className="btn xs primary">
                        建
                      </button>
                    </form>
                  )}
                  <button
                    type="button"
                    className={`kb-folder-item ${selectedFolderPath === 'ALL' ? 'active' : ''}`}
                    onClick={() => setSelectedFolderPath('ALL')}
                  >
                    <FolderOpen size={13} />
                    <span className="kb-folder-name">全部文档</span>
                    <span className="kb-folder-cnt">{kbFiles.length}</span>
                  </button>
                  {kbFolders.map((fol) => (
                    <button
                      key={fol.id}
                      type="button"
                      className={`kb-folder-item ${selectedFolderPath === fol.path ? 'active' : ''}`}
                      onClick={() => setSelectedFolderPath(fol.path)}
                    >
                      <FolderOpen size={13} />
                      <span className="kb-folder-name">{fol.name}</span>
                      <span className="kb-folder-cnt">{fol.fileCount}</span>
                    </button>
                  ))}
                </aside>

                <div className="kb-docs-main">
            {creatingNote && (
              <form className="telo-note-form" onSubmit={handleCreateKbTextNote}>
                <input
                  className="field-input sm"
                  placeholder="条目标题（例如：2026本科毕业论文格式要求）"
                  value={noteTitle}
                  onChange={(e) => setNoteTitle(e.target.value)}
                  required
                />
                <textarea
                  className="field-textarea"
                  rows={4}
                  placeholder="粘贴正文内容，提交后自动切块建索引…"
                  value={noteBody}
                  onChange={(e) => setNoteBody(e.target.value)}
                  required
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button type="button" className="btn xs" onClick={() => setCreatingNote(false)}>
                    取消
                  </button>
                  <button type="submit" className="btn xs primary">
                    保存并建索引
                  </button>
                </div>
              </form>
            )}

            <div className="telo-kb-detail-filterbar">
              <div className="telo-kb-search-box">
                <Search size={14} />
                <input
                  placeholder={`搜索「${activeKb.name}」内的文档…`}
                  value={fileSearch}
                  onChange={(e) => setFileSearch(e.target.value)}
                />
                {fileSearch && (
                  <button
                    type="button"
                    className="telo-kb-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setFileSearch('')}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
              <span className="telo-kb-detail-count">
                共 {filteredKbFiles.length} 份文档
                {fileSearch.trim() && filteredKbFiles.length !== kbFiles.length
                  ? `（总计 ${kbFiles.length} 份）`
                  : ''}
              </span>
            </div>

            {loadingKbFiles ? (
              <div className="telo-loading-row">
                <Loader2 size={15} className="spin" />
                <span>正在加载知识文档…</span>
              </div>
            ) : kbFilesError ? (
              <div className="telo-empty-card" role="alert" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--ds-error)' }}>
                  <AlertTriangle size={15} />
                  <span>{kbFilesError}</span>
                </div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setKbFilesReloadTick((n) => n + 1)}
                >
                  <RefreshCw size={13} />
                  重新加载
                </button>
              </div>
            ) : filteredKbFiles.length === 0 ? (
              <div className="telo-empty-card">
                {fileSearch.trim()
                  ? `未找到包含「${fileSearch.trim()}」的文档。`
                  : '当前知识库暂无文件，点击右上角「上传资料」或「写条目」即可自动切块建索引。'}
              </div>
            ) : (
              <div className="telo-lib-table-wrap">
                <table className="telo-lib-table">
                  <thead>
                    <tr>
                      <th style={{ width: '44%' }}>名称</th>
                      <th>类型与索引</th>
                      <th>上传者</th>
                      <th>更新时间</th>
                      <th>大小</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredKbFiles.map((f) => (
                      <tr key={f.id}>
                        <td>
                          <div className="telo-art-name-cell">
                            <FileTypeIcon name={f.name} ext={f.ext} size={30} />
                            <div>
                              <button
                                type="button"
                                className="telo-art-title-link"
                                title={`点击阅读 ${f.name}`}
                                onClick={() => void openKbDocReader(activeKb.id, f)}
                              >
                                {f.name}
                              </button>
                              {f.tags && f.tags.length > 0 && (
                                <div className="kb-file-tags-row">
                                  {f.tags.slice(0, 4).map((tag) => (
                                    <span key={tag} className="kb-file-tag-chip">
                                      {tag}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td>
                          <span>{f.fileType}</span>
                          {f.chunkCount > 0 ? (
                            <span
                              className="badge"
                              style={{ marginLeft: 6, fontSize: 10.5, padding: '1px 6px' }}
                            >
                              {f.chunkCount} 段
                            </span>
                          ) : (
                            <span
                              className="badge telo-kb-vector-badge pending"
                              style={{ marginLeft: 6, fontSize: 10.5, padding: '1px 6px' }}
                              title={
                                f.ext.toLowerCase() === '.ppt'
                                  ? '老版 .ppt 未提取出正文，建议在 WPS/PowerPoint 另存为 .pptx 或 .pdf 后重新上传'
                                  : '暂未解析出正文，请点击上方「重建向量」重试，扫描件需配置视觉模型'
                              }
                            >
                              {f.ext.toLowerCase() === '.ppt' ? '建议转 .pptx（0 段）' : '未解析（0 段）'}
                            </span>
                          )}
                        </td>
                        <td>{f.uploaderName || '系统'}</td>
                        <td>{formatRelativeTime(f.updatedAt)}</td>
                        <td>{formatBytes(f.sizeBytes)}</td>
                        <td>
                          <div className="telo-art-ops">
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() => void openKbDocReader(activeKb.id, f)}
                            >
                              <Eye size={12} />
                              阅读
                            </button>
                            {!activeKb.isOfficial && canWriteActiveKb && (
                              <button
                                type="button"
                                className="icon-btn sm danger"
                                title="删除文件"
                                onClick={async () => {
                                  if (!window.confirm(`确定要从知识库「${activeKb.name}」中删除文档「${f.name}」吗？此操作不可恢复。`)) {
                                    return;
                                  }
                                  try {
                                    await api.deleteKbFile(activeKb.id, f.id);
                                    setKbFiles((prev) => prev.filter((x) => x.id !== f.id));
                                    await onRefreshKbs();
                                    onNotify(`已从知识库移除「${f.name}」`);
                                  } catch (err) {
                                    onNotify(err instanceof ApiError ? err.message : '删除知识库文档失败', 'error');
                                  }
                                }}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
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
        ) : (
          /* ==================== VIEW 1: CARD-GRID KNOWLEDGE BASE OVERVIEW ==================== */
          <div className="telo-kb-shell">
            <div className="telo-kb-overview-head">
              <div>
                <h1>知识库</h1>
                <p className="telo-page-sub">
                  统一管理教学大纲、规章制度与课题资料；点击任意卡片进入管理文档与向量索引
                </p>
              </div>

              <div className="telo-kb-overview-toolbar">
                <div className="telo-kb-search-box">
                  <Search size={14} />
                  <input
                    placeholder="搜索知识库名称或简介…"
                    value={gridSearch}
                    onChange={(e) => setGridSearch(e.target.value)}
                  />
                  {gridSearch && (
                    <button
                      type="button"
                      className="telo-kb-search-clear"
                      aria-label="清空搜索"
                      onClick={() => setGridSearch('')}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
                <button type="button" className="btn sm" onClick={onOpenKbModelSettings}>
                  <Settings2 size={14} />
                  <span>检索模型</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="刷新知识库"
                  aria-label="刷新知识库"
                  onClick={() => void onRefreshKbs()}
                >
                  <RefreshCw size={15} />
                </button>
                <button type="button" className="btn sm primary" onClick={onOpenCreateKb}>
                  <Plus size={14} />
                  <span>新建知识库</span>
                </button>
              </div>
            </div>

            {showScopeFilters && (
              <div className="telo-kb-scope-pills" role="tablist" aria-label="知识库范围筛选">
                {(
                  [
                    { id: 'all', label: `全部 (${scopeCounts.all})` },
                    ...(scopeCounts.ontology > 0
                      ? [{ id: 'ontology' as const, label: `内置本体 (${scopeCounts.ontology})` }]
                      : []),
                    ...(scopeCounts.personal > 0
                      ? [{ id: 'personal' as const, label: `个人库 (${scopeCounts.personal})` }]
                      : []),
                    ...(scopeCounts.shared > 0
                      ? [{ id: 'shared' as const, label: `团队共享 (${scopeCounts.shared})` }]
                      : []),
                    ...(scopeCounts.official > 0
                      ? [{ id: 'official' as const, label: `官方内置 (${scopeCounts.official})` }]
                      : [])
                  ] as Array<{ id: ScopeFilter; label: string }>
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={scopeFilter === tab.id}
                    className={`telo-kb-scope-pill ${scopeFilter === tab.id ? 'active' : ''}`}
                    onClick={() => setScopeFilter(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            )}

            {knowledgeBases.length === 0 ? (
              <div className="telo-empty-card" style={{ marginTop: 20 }}>
                <p>还没有知识库，点此新建一个个人或共享知识库，上传制度、教案或论文资料。</p>
                <button type="button" className="btn sm primary" onClick={onOpenCreateKb}>
                  <Plus size={14} />
                  新建知识库
                </button>
              </div>
            ) : filteredKbs.length === 0 ? (
              <div className="telo-empty-card" style={{ marginTop: 20 }}>
                <p>未找到匹配的知识库。</p>
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => {
                    setGridSearch('');
                    setScopeFilter('all');
                  }}
                >
                  重置筛选
                </button>
              </div>
            ) : (
              <div className="telo-kb-card-grid">
                {filteredKbs.map((kb) => {
                  const isSelected = selectedKbIds.includes(kb.id);
                  const writable = canWriteKb(kb);
                  const menuOpen = openMenuKbId === kb.id;
                  return (
                    <div
                      key={kb.id}
                      role="button"
                      tabIndex={0}
                      className={`telo-kb-card ${isSelected ? 'selected' : ''} ${kb.isOfficial ? 'official' : ''}`}
                      onClick={() => {
                        setOpenMenuKbId(null);
                        setActiveKbId(kb.id);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setOpenMenuKbId(null);
                          setActiveKbId(kb.id);
                        }
                      }}
                    >
                      <div className="telo-kb-card-top">
                        <div className={`telo-kb-card-icon ${kb.isOfficial ? 'official' : ''}`}>
                          {kb.isOfficial ? <BookOpen size={18} /> : <FolderOpen size={18} />}
                        </div>
                        <div className="telo-kb-card-head-text">
                          <div className="telo-kb-card-title-line">
                            <h3 title={kb.name}>{kb.name}</h3>
                            {kb.hasOntology ? (
                              <span className="badge brand">内置本体 · 只读</span>
                            ) : kb.isOfficial ? (
                              <span className="badge brand">官方内置</span>
                            ) : (
                              <span className="badge">{kb.scope === 'shared' ? '团队共享' : '个人库'}</span>
                            )}
                          </div>
                          <div className="telo-kb-card-submeta">
                            <span>{kb.fileCount} 份文档</span>
                            {(kb.wikiPageCount ?? 0) > 0 && (
                              <>
                                <span>·</span>
                                <span>{kb.wikiPageCount} Wiki</span>
                              </>
                            )}
                            {kb.hasOntology && (kb.ontologyEntityCount ?? 0) > 0 && (
                              <>
                                <span>·</span>
                                <span>{kb.ontologyEntityCount} 本体节点</span>
                              </>
                            )}
                            {kb.majorName && (
                              <>
                                <span>·</span>
                                <span>{kb.majorName}</span>
                              </>
                            )}
                          </div>
                        </div>
                        <div
                          className="telo-kb-card-menu-wrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="icon-btn sm telo-kb-card-more"
                            aria-label={`操作 ${kb.name}`}
                            aria-expanded={menuOpen}
                            onClick={() => setOpenMenuKbId(menuOpen ? null : kb.id)}
                          >
                            <MoreHorizontal size={16} />
                          </button>
                          {menuOpen && (
                            <div className="telo-kb-card-menu" role="menu">
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuKbId(null);
                                  onToggleSelectKb(kb.id);
                                }}
                              >
                                {isSelected ? <Check size={13} /> : <Database size={13} />}
                                <span>{isSelected ? '取消对话选用' : '在对话中选用'}</span>
                              </button>
                              {!kb.isOfficial && writable && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => openEditKbModal(kb)}
                                >
                                  <Pencil size={13} />
                                  <span>编辑名称与简介</span>
                                </button>
                              )}
                              {kb.vectorModel && (writable || kb.isOfficial) && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={rebuildingKbId === kb.id}
                                  onClick={() => {
                                    setOpenMenuKbId(null);
                                    void handleRebuildKbVectors(kb);
                                  }}
                                >
                                  <RefreshCw size={13} className={rebuildingKbId === kb.id ? 'spin' : ''} />
                                  <span>{rebuildingKbId === kb.id ? '重建向量中…' : '重建语义向量'}</span>
                                </button>
                              )}
                              {!kb.isOfficial && writable && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="danger"
                                  onClick={() => {
                                    setOpenMenuKbId(null);
                                    onDeleteKb(kb);
                                  }}
                                >
                                  <Trash2 size={13} />
                                  <span>删除知识库</span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      <p className="telo-kb-card-desc">
                        {kb.description || '上传教学大纲、管理制度与参考资料，对话中自动精准检出出处'}
                      </p>

                      <div className="telo-kb-card-foot">
                        <div className="telo-kb-card-badges">
                          {renderVectorBadge(kb, true)}
                          {isSelected && (
                            <span className="telo-kb-selected-pill">
                              <Check size={11} />
                              对话中已选用
                            </span>
                          )}
                        </div>
                        <span className="telo-kb-card-enter" aria-hidden="true">
                          进入
                          <ChevronRight size={13} />
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Lightweight Edit Knowledge Base Modal */}
      {editingKb && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="编辑知识库信息"
          onClick={() => !savingKbEdit && setEditingKb(null)}
        >
          <div
            className="dialog-card"
            style={{ width: 'min(460px, 92vw)', padding: 0 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-head">
              <h3>编辑知识库</h3>
              <button
                type="button"
                className="icon-btn sm"
                aria-label="关闭"
                onClick={() => !savingKbEdit && setEditingKb(null)}
              >
                <X size={16} />
              </button>
            </div>
            <form className="dialog-body" onSubmit={handleSaveKbEdit}>
              <label className="field-label">
                <span>知识库名称</span>
                <input
                  className="field-input"
                  value={editKbName}
                  onChange={(e) => setEditKbName(e.target.value)}
                  maxLength={60}
                  required
                />
              </label>
              <label className="field-label">
                <span>简介说明</span>
                <textarea
                  className="field-textarea"
                  rows={3}
                  placeholder="简要说明该知识库包含哪些制度、教案或资料…"
                  value={editKbDesc}
                  onChange={(e) => setEditKbDesc(e.target.value)}
                  maxLength={200}
                />
              </label>
              {canManageSharedScope ? (
                <label className="field-label">
                  <span>可见范围</span>
                  <select
                    className="field-input"
                    value={editKbScope}
                    onChange={(e) => setEditKbScope(e.target.value as KbScope)}
                  >
                    <option value="personal">个人库（仅自己可见）</option>
                    <option value="shared">团队共享（管理员 / 本院系共享）</option>
                  </select>
                </label>
              ) : (
                <div style={{ fontSize: 12, color: 'var(--ds-text-muted)', lineHeight: 1.5 }}>
                  可见范围：{editingKb.scope === 'shared' ? '共享知识库' : '个人库'}（共享知识库需管理员权限）
                </div>
              )}
              <div className="dialog-foot" style={{ padding: '10px 0 0', borderTop: 'none' }}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={savingKbEdit}
                  onClick={() => setEditingKb(null)}
                >
                  取消
                </button>
                <button type="submit" className="btn sm primary" disabled={savingKbEdit || !editKbName.trim()}>
                  {savingKbEdit ? '保存中…' : '保存修改'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
