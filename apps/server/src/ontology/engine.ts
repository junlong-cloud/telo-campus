import fs from 'node:fs';
import path from 'node:path';
import type {
  KbFolderDTO,
  KbGraphEdgeDTO,
  KbGraphNodeDTO,
  KbSemanticGraphResponse,
  KbWikiPageDTO,
  KbWikiPageType,
  OntologyEntityDTO,
  OntologyGraphResponse,
  OntologyProposalDTO,
  OntologyRelationDTO,
  OntologyVerificationStatus,
  UserDTO
} from '@teachcub/shared';
import type { AppDatabase } from '../db.js';
import { newId } from '../crypto.js';
import { canUserAccessSharedKb } from '../admin.js';
import {
  getUserOrgContext,
  recordAiAuditLog,
  upsertDepartment,
  upsertMajor
} from '../campus-org.js';
import { mirrorCampusDeleteToMysql } from '../db/mysql-adapter.js';
import { chunkText, isProtectedExternalKbId, mirrorKbFileRowById, mirrorKbRowById } from '../kb.js';
import { BUILTIN_ONTOLOGY_KB_SEEDS, SHANKE_FIVE_MAJORS_ORG_SEED } from './seed-data.js';
import {
  getAuthorizedSemanticGlossaryForAgent,
  resolveAllowedMajorScopeInfo
} from './docker-gateway.js';

// ============================================================================
// Built-in Multi-Tenant Ontology Engine, Dual-Track Auto-Update & Dual-MCP Core
// ============================================================================

const VALID_VERIFICATION_STATUSES = new Set<OntologyVerificationStatus>([
  'confirmed',
  'proposed',
  'suggestion',
  'historical',
  'needs_review'
]);

const VALID_WIKI_TYPES = new Set<KbWikiPageType>([
  'summary',
  'concept',
  'entity',
  'comparison',
  'synthesis'
]);

const ALLOWED_ONTOLOGY_ENTITY_TYPES = [
  '专业',
  '岗位',
  '典型工作任务',
  '职业能力',
  '课程',
  '证书标准',
  '政策依据',
  '国家标准',
  '硬红线规则',
  '实训基地'
] as const;

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeFolderPath(raw?: string | null): string {
  const clean = String(raw || '/')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
  if (!clean || clean === '/') return '/';
  const withLead = clean.startsWith('/') ? clean : `/${clean}`;
  return withLead.endsWith('/') ? withLead.slice(0, -1) : withLead;
}

function normalizeVerificationStatus(raw?: string | null): OntologyVerificationStatus {
  const v = String(raw || '').trim().toLowerCase() as OntologyVerificationStatus;
  return VALID_VERIFICATION_STATUSES.has(v) ? v : 'proposed';
}

function sanitizeFileName(raw: string): string {
  return String(raw || 'doc.md').replace(/[\\/:*?"<>|]/g, '_').slice(0, 140);
}

/**
 * Idempotently seeds the built-in read-only Campus Public Ontology Base &
 * 280402 Clothing Engineering Technology Major Ontology KB (with real docs,
 * folder tree, Wiki cross-links, ontology graph & sample conflict proposals).
 */
export function ensureBuiltinOntologyKbs(
  appDb: AppDatabase,
  tenantId: string,
  ownerUserId: string
): void {
  const now = new Date().toISOString();

  // Idempotently seed the 5 first-batch Shanke majors across departments (leaving D02 free for admin CRUD tests)
  for (const dSeed of SHANKE_FIVE_MAJORS_ORG_SEED) {
    let deptId: string;
    const existingDept = appDb.db
      .prepare('SELECT id FROM org_departments WHERE tenant_id = ? AND code = ? LIMIT 1')
      .get(tenantId, dSeed.deptCode) as { id: string } | undefined;
    if (existingDept) {
      deptId = existingDept.id;
    } else {
      deptId = upsertDepartment(appDb, tenantId, {
        code: dSeed.deptCode,
        name: dSeed.deptName,
        sortOrder: dSeed.sortOrder
      }).id;
    }
    for (const mSeed of dSeed.majors) {
      const existingMajor = appDb.db
        .prepare('SELECT id FROM org_majors WHERE tenant_id = ? AND code = ? LIMIT 1')
        .get(tenantId, mSeed.code) as { id: string } | undefined;
      if (!existingMajor) {
        upsertMajor(appDb, tenantId, {
          deptId,
          code: mSeed.code,
          name: mSeed.name,
          degreeLevel: '职业本科'
        });
      }
    }
  }

  // Cleanly retire legacy split built-in ontology KBs if present from an earlier dev DB
  for (const legacyPrefix of ['kb_official_campus_base_', 'kb_official_major_280402_']) {
    const legacyId = `${legacyPrefix}${tenantId}`;
    const hasLegacy = appDb.db
      .prepare('SELECT id FROM knowledge_bases WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(legacyId, tenantId) as { id: string } | undefined;
    if (hasLegacy) {
      const legacyFiles = appDb.db
        .prepare('SELECT id FROM kb_files WHERE tenant_id = ? AND kb_id = ?')
        .all(tenantId, legacyId) as Array<{ id: string }>;
      appDb.db.prepare('DELETE FROM ontology_proposals WHERE tenant_id = ? AND kb_id = ?').run(tenantId, legacyId);
      appDb.db.prepare('DELETE FROM ontology_relations WHERE tenant_id = ? AND kb_id = ?').run(tenantId, legacyId);
      appDb.db.prepare('DELETE FROM ontology_entities WHERE tenant_id = ? AND kb_id = ?').run(tenantId, legacyId);
      appDb.db.prepare('DELETE FROM kb_wiki_pages WHERE tenant_id = ? AND kb_id = ?').run(tenantId, legacyId);
      appDb.db.prepare('DELETE FROM kb_folders WHERE tenant_id = ? AND kb_id = ?').run(tenantId, legacyId);
      appDb.db.prepare('DELETE FROM kb_chunks WHERE tenant_id = ? AND kb_id = ?').run(tenantId, legacyId);
      appDb.db.prepare('DELETE FROM kb_files WHERE tenant_id = ? AND kb_id = ?').run(tenantId, legacyId);
      appDb.db.prepare('DELETE FROM knowledge_bases WHERE tenant_id = ? AND id = ?').run(tenantId, legacyId);
      if (appDb.mysqlPool) {
        for (const f of legacyFiles) {
          mirrorCampusDeleteToMysql(appDb.mysqlPool, 'kb_files', f.id);
        }
        mirrorCampusDeleteToMysql(appDb.mysqlPool, 'knowledge_bases', legacyId);
      }
    }
  }

  for (const seed of BUILTIN_ONTOLOGY_KB_SEEDS) {
    const kbId = `${seed.idPrefix}${tenantId}`;
    let deptId: string | null = null;
    let majorId: string | null = null;

    if (seed.deptCode && seed.deptName) {
      const existingDept = appDb.db
        .prepare('SELECT id FROM org_departments WHERE tenant_id = ? AND code = ? LIMIT 1')
        .get(tenantId, seed.deptCode) as { id: string } | undefined;
      if (existingDept) {
        deptId = existingDept.id;
      } else {
        const createdDept = upsertDepartment(appDb, tenantId, {
          code: seed.deptCode,
          name: seed.deptName,
          sortOrder: 1
        });
        deptId = createdDept.id;
      }
    }

    if (seed.majorCode && seed.majorName && deptId) {
      const existingMajor = appDb.db
        .prepare('SELECT id FROM org_majors WHERE tenant_id = ? AND code = ? LIMIT 1')
        .get(tenantId, seed.majorCode) as { id: string } | undefined;
      if (existingMajor) {
        majorId = existingMajor.id;
      } else {
        const createdMajor = upsertMajor(appDb, tenantId, {
          deptId,
          code: seed.majorCode,
          name: seed.majorName,
          degreeLevel: '职业本科'
        });
        majorId = createdMajor.id;
      }
    }

    const existingKb = appDb.db
      .prepare('SELECT id FROM knowledge_bases WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(kbId, tenantId) as { id: string } | undefined;

    if (!existingKb) {
      appDb.db
        .prepare(
          `INSERT INTO knowledge_bases (
            id, tenant_id, user_id, name, description, scope, visibility,
            dept_id, major_id, has_ontology, readonly_builtin, major_code,
            external_kb_id, engine, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'shared', ?, ?, ?, 1, 1, ?, NULL, 'local', ?, ?)`
        )
        .run(
          kbId,
          tenantId,
          ownerUserId,
          seed.name,
          seed.description,
          seed.visibility,
          deptId,
          majorId,
          seed.majorCode || '',
          now,
          now
        );
    } else {
      appDb.db
        .prepare(
          `UPDATE knowledge_bases
           SET has_ontology = 1, readonly_builtin = 1,
               dept_id = COALESCE(dept_id, ?), major_id = COALESCE(major_id, ?),
               major_code = CASE WHEN major_code = '' THEN ? ELSE major_code END
           WHERE id = ? AND tenant_id = ?`
        )
        .run(deptId, majorId, seed.majorCode || '', kbId, tenantId);
    }
    mirrorKbRowById(appDb, kbId);

    // Seed folders idempotently
    for (const f of seed.folders) {
      appDb.db
        .prepare(
          `INSERT OR IGNORE INTO kb_folders (id, tenant_id, kb_id, path, name, parent_path, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('kbfol'), tenantId, kbId, f.path, f.name, f.parentPath, now);
    }

    // Seed docs & collect docKey -> fileId mapping
    const docKeyToFileId = new Map<string, string>();
    const existingFiles = appDb.db
      .prepare('SELECT id, name FROM kb_files WHERE tenant_id = ? AND kb_id = ?')
      .all(tenantId, kbId) as Array<{ id: string; name: string }>;
    const nameToFileId = new Map(existingFiles.map((f) => [f.name, f.id]));

    const kbDir = path.join(appDb.uploadsDir, tenantId, 'kb', kbId);
    for (const doc of seed.docs) {
      const existingId = nameToFileId.get(doc.name);
      if (existingId) {
        docKeyToFileId.set(doc.key, existingId);
        continue;
      }
      fs.mkdirSync(kbDir, { recursive: true });
      const fileId = newId('kbf');
      const fullPath = path.join(kbDir, `${fileId}_${sanitizeFileName(doc.name)}`);
      const buf = Buffer.from(doc.content, 'utf8');
      fs.writeFileSync(fullPath, buf);
      const relPath = path.relative(appDb.uploadsDir, fullPath);
      const chunks = chunkText(doc.content);

      appDb.db
        .prepare(
          `INSERT INTO kb_files (
            id, tenant_id, user_id, kb_id, name, file_type, ext, size_bytes,
            uploader_name, folder_path, tags_json, storage_rel_path, external_doc_id,
            chunk_count, status, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'Markdown', '.md', ?, '校级本体底座', ?, ?, ?, NULL, ?, 'ready', ?)`
        )
        .run(
          fileId,
          tenantId,
          ownerUserId,
          kbId,
          doc.name,
          buf.byteLength,
          doc.folderPath,
          JSON.stringify(doc.tags),
          relPath,
          chunks.length,
          now
        );
      mirrorKbFileRowById(appDb, fileId);

      const insertChunk = appDb.db.prepare(
        `INSERT INTO kb_chunks (id, tenant_id, kb_id, file_id, file_name, chunk_index, content)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      chunks.forEach((c, idx) => {
        insertChunk.run(newId('kbc'), tenantId, kbId, fileId, doc.name, idx + 1, c);
      });
      docKeyToFileId.set(doc.key, fileId);
    }

    // Seed Wiki pages idempotently
    for (const w of seed.wikis) {
      const sourceFileIds = w.sourceDocKeys
        .map((k) => docKeyToFileId.get(k))
        .filter((x): x is string => Boolean(x));
      appDb.db
        .prepare(
          `INSERT OR IGNORE INTO kb_wiki_pages (
            id, tenant_id, kb_id, slug, title, page_type, folder, content,
            source_file_ids_json, linked_slugs_json, updated_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '校级本体引擎', ?, ?)`
        )
        .run(
          newId('kbw'),
          tenantId,
          kbId,
          w.slug,
          w.title,
          w.pageType,
          w.folder,
          w.content,
          JSON.stringify(sourceFileIds),
          JSON.stringify(w.linkedSlugs),
          now,
          now
        );
    }

    // Seed Ontology entities idempotently
    for (const ent of seed.entities) {
      const sourceIds = ent.sourceDocKeys
        .map((k) => docKeyToFileId.get(k))
        .filter((x): x is string => Boolean(x));
      appDb.db
        .prepare(
          `INSERT OR IGNORE INTO ontology_entities (
            id, tenant_id, kb_id, entity_key, entity_type, name, aliases_json, summary,
            properties_json, verification_status, source_doc_ids_json, weknora_doc_id,
            confidence, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run(
          newId('ont_e'),
          tenantId,
          kbId,
          ent.entityKey,
          ent.entityType,
          ent.name,
          JSON.stringify(ent.aliases),
          ent.summary,
          JSON.stringify(ent.properties),
          ent.verificationStatus,
          JSON.stringify(sourceIds),
          sourceIds[0] || null,
          ent.confidence,
          now
        );
    }

    // Seed Ontology relations idempotently
    for (const rel of seed.relations) {
      const evId = docKeyToFileId.get(rel.evidenceDocKey) || null;
      appDb.db
        .prepare(
          `INSERT OR IGNORE INTO ontology_relations (
            id, tenant_id, kb_id, from_entity_key, rel_type, to_entity_key, label,
            verification_status, evidence_doc_id, properties_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId('ont_r'),
          tenantId,
          kbId,
          rel.fromEntityKey,
          rel.relType,
          rel.toEntityKey,
          rel.label,
          rel.verificationStatus,
          evId,
          JSON.stringify(rel.properties || {}),
          now
        );
    }

    // Seed sample proposals ONLY when kb has never had proposals seeded before
    for (const prop of seed.proposals) {
      const propId = `${prop.idSuffix}_${tenantId}`;
      const exists = appDb.db
        .prepare('SELECT id FROM ontology_proposals WHERE id = ? LIMIT 1')
        .get(propId) as { id: string } | undefined;
      if (exists) continue;
      const evId = docKeyToFileId.get(prop.evidenceDocKey) || null;
      appDb.db
        .prepare(
          `INSERT INTO ontology_proposals (
            id, tenant_id, kb_id, source_track, action_type, target_entity_key, target_name,
            reason, diff_summary, before_json, after_json, evidence_doc_id, status,
            submitted_by, reviewed_by, review_note, created_at, reviewed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '自动增量抽取管线', NULL, '', ?, NULL)`
        )
        .run(
          propId,
          tenantId,
          kbId,
          prop.sourceTrack,
          prop.actionType,
          prop.targetEntityKey,
          prop.targetName,
          prop.reason,
          prop.diffSummary,
          prop.beforeData ? JSON.stringify(prop.beforeData) : null,
          JSON.stringify(prop.afterData),
          evId,
          now
        );
    }
  }
}

export function isKbReadonlyBuiltin(appDb: AppDatabase, tenantId: string, kbId: string): boolean {
  const row = appDb.db
    .prepare('SELECT id, readonly_builtin FROM knowledge_bases WHERE id = ? AND tenant_id = ? LIMIT 1')
    .get(kbId, tenantId) as { id: string; readonly_builtin?: number } | undefined;
  if (!row) return false;
  return Boolean(row.readonly_builtin) || row.id.startsWith('kb_official_');
}

export function listAuthorizedOntologyKbIds(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>
): string[] {
  ensureBuiltinOntologyKbs(appDb, user.tenantId, user.id);
  const rows = appDb.db
    .prepare(
      `SELECT id, user_id, scope, external_kb_id
       FROM knowledge_bases
       WHERE tenant_id = ? AND has_ontology = 1`
    )
    .all(user.tenantId) as Array<{
    id: string;
    user_id: string;
    scope: string;
    external_kb_id?: string | null;
  }>;

  const allowed: string[] = [];
  for (const r of rows) {
    if (isProtectedExternalKbId(r.id) || isProtectedExternalKbId(r.external_kb_id)) continue;
    if (r.scope === 'shared') {
      if (canUserAccessSharedKb(appDb, user.tenantId, user.id, user.role, r.id)) {
        allowed.push(r.id);
      }
    } else if (r.user_id === user.id || user.role === 'admin') {
      allowed.push(r.id);
    }
  }
  return allowed;
}

// ============================================================================
// Folders & Wiki Pages CRUD
// ============================================================================

export function listKbFolders(appDb: AppDatabase, tenantId: string, kbId: string): KbFolderDTO[] {
  const folderRows = appDb.db
    .prepare(
      `SELECT id, kb_id, path, name, parent_path, created_at
       FROM kb_folders
       WHERE tenant_id = ? AND kb_id = ?
       ORDER BY path ASC`
    )
    .all(tenantId, kbId) as Array<{
    id: string;
    kb_id: string;
    path: string;
    name: string;
    parent_path: string;
    created_at: string;
  }>;

  const fileRows = appDb.db
    .prepare('SELECT folder_path FROM kb_files WHERE tenant_id = ? AND kb_id = ?')
    .all(tenantId, kbId) as Array<{ folder_path?: string }>;

  const countByPath = new Map<string, number>();
  for (const f of fileRows) {
    const p = normalizeFolderPath(f.folder_path);
    countByPath.set(p, (countByPath.get(p) || 0) + 1);
  }

  return folderRows.map((r) => ({
    id: r.id,
    kbId: r.kb_id,
    path: r.path,
    name: r.name,
    parentPath: r.parent_path,
    fileCount: countByPath.get(normalizeFolderPath(r.path)) || 0,
    createdAt: r.created_at
  }));
}

export function createKbFolder(
  appDb: AppDatabase,
  tenantId: string,
  kbId: string,
  input: { name: string; parentPath?: string }
): KbFolderDTO {
  const cleanName = String(input.name || '')
    .trim()
    .replace(/[\\/]+/g, '')
    .slice(0, 64);
  if (!cleanName) throw new Error('目录名称不能为空');
  const parentPath = normalizeFolderPath(input.parentPath || '/');
  const fullPath = parentPath === '/' ? `/${cleanName}` : `${parentPath}/${cleanName}`;
  const now = new Date().toISOString();
  const id = newId('kbfol');

  appDb.db
    .prepare(
      `INSERT OR IGNORE INTO kb_folders (id, tenant_id, kb_id, path, name, parent_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, tenantId, kbId, fullPath, cleanName, parentPath, now);

  const row = appDb.db
    .prepare('SELECT * FROM kb_folders WHERE tenant_id = ? AND kb_id = ? AND path = ? LIMIT 1')
    .get(tenantId, kbId, fullPath) as {
    id: string;
    kb_id: string;
    path: string;
    name: string;
    parent_path: string;
    created_at: string;
  };
  return {
    id: row.id,
    kbId: row.kb_id,
    path: row.path,
    name: row.name,
    parentPath: row.parent_path,
    fileCount: 0,
    createdAt: row.created_at
  };
}

export function listKbWikiPages(appDb: AppDatabase, tenantId: string, kbId: string): KbWikiPageDTO[] {
  const rows = appDb.db
    .prepare(
      `SELECT * FROM kb_wiki_pages
       WHERE tenant_id = ? AND kb_id = ?
       ORDER BY CASE WHEN page_type = 'summary' THEN 0 ELSE 1 END, updated_at DESC`
    )
    .all(tenantId, kbId) as Array<{
    id: string;
    kb_id: string;
    slug: string;
    title: string;
    page_type: string;
    folder: string;
    content: string;
    source_file_ids_json: string;
    linked_slugs_json: string;
    updated_by: string;
    created_at: string;
    updated_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    kbId: r.kb_id,
    slug: r.slug,
    title: r.title,
    pageType: VALID_WIKI_TYPES.has(r.page_type as KbWikiPageType)
      ? (r.page_type as KbWikiPageType)
      : 'concept',
    folder: r.folder || '概览',
    content: r.content || '',
    sourceFileIds: safeParseJson<string[]>(r.source_file_ids_json, []),
    linkedSlugs: safeParseJson<string[]>(r.linked_slugs_json, []),
    updatedBy: r.updated_by || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }));
}

export function upsertKbWikiPage(
  appDb: AppDatabase,
  tenantId: string,
  kbId: string,
  actorName: string,
  input: {
    slug?: string;
    title: string;
    pageType?: KbWikiPageType;
    folder?: string;
    content: string;
    sourceFileIds?: string[];
  }
): KbWikiPageDTO {
  const title = String(input.title || '').trim().slice(0, 160);
  if (!title) throw new Error('Wiki 标题不能为空');
  const slug =
    String(input.slug || '')
      .trim()
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
      .slice(0, 96) ||
    `wiki-${Date.now()}`;
  const pageType: KbWikiPageType = VALID_WIKI_TYPES.has(input.pageType as KbWikiPageType)
    ? (input.pageType as KbWikiPageType)
    : 'concept';
  const folder = String(input.folder || '笔记').trim().slice(0, 64) || '笔记';
  const content = String(input.content || '');
  // Auto-extract [[slug|label]] wikilinks
  const linked = new Set<string>();
  for (const m of content.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
    const s = String(m[1] || '').trim();
    if (s && s !== slug) linked.add(s);
  }
  const sourceFileIds = Array.isArray(input.sourceFileIds) ? input.sourceFileIds.slice(0, 20) : [];
  const now = new Date().toISOString();

  const existing = appDb.db
    .prepare('SELECT id, created_at FROM kb_wiki_pages WHERE tenant_id = ? AND kb_id = ? AND slug = ? LIMIT 1')
    .get(tenantId, kbId, slug) as { id: string; created_at: string } | undefined;

  if (existing) {
    appDb.db
      .prepare(
        `UPDATE kb_wiki_pages
         SET title = ?, page_type = ?, folder = ?, content = ?,
             source_file_ids_json = ?, linked_slugs_json = ?, updated_by = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        title,
        pageType,
        folder,
        content,
        JSON.stringify(sourceFileIds),
        JSON.stringify(Array.from(linked)),
        actorName,
        now,
        existing.id
      );
    return {
      id: existing.id,
      kbId,
      slug,
      title,
      pageType,
      folder,
      content,
      sourceFileIds,
      linkedSlugs: Array.from(linked),
      updatedBy: actorName,
      createdAt: existing.created_at,
      updatedAt: now
    };
  }

  const id = newId('kbw');
  appDb.db
    .prepare(
      `INSERT INTO kb_wiki_pages (
        id, tenant_id, kb_id, slug, title, page_type, folder, content,
        source_file_ids_json, linked_slugs_json, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      tenantId,
      kbId,
      slug,
      title,
      pageType,
      folder,
      content,
      JSON.stringify(sourceFileIds),
      JSON.stringify(Array.from(linked)),
      actorName,
      now,
      now
    );
  return {
    id,
    kbId,
    slug,
    title,
    pageType,
    folder,
    content,
    sourceFileIds,
    linkedSlugs: Array.from(linked),
    updatedBy: actorName,
    createdAt: now,
    updatedAt: now
  };
}

// ============================================================================
// Semantic Graph (WeKnora Wiki Graph + Local Fallback) & Ontology Graph
// ============================================================================

export async function getKbSemanticGraph(
  appDb: AppDatabase,
  tenantId: string,
  kbId: string
): Promise<KbSemanticGraphResponse> {
  // Attempt external WeKnora Wiki Graph first if this KB maps to an external WeKnora KB
  const kbRow = appDb.db
    .prepare('SELECT external_kb_id FROM knowledge_bases WHERE id = ? AND tenant_id = ? LIMIT 1')
    .get(kbId, tenantId) as { external_kb_id?: string | null } | undefined;

  if (kbRow?.external_kb_id && !isProtectedExternalKbId(kbRow.external_kb_id)) {
    const eng = appDb.db
      .prepare('SELECT base_url, api_key_enc FROM kb_engine_configs WHERE tenant_id = ? LIMIT 1')
      .get(tenantId) as { base_url?: string; api_key_enc?: string } | undefined;
    if (eng?.base_url) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3000);
        try {
          const base = eng.base_url.replace(/\/+$/, '');
          const resp = await fetch(
            `${base}/api/v1/knowledgebase/${encodeURIComponent(kbRow.external_kb_id)}/wiki/graph`,
            {
              headers: eng.api_key_enc ? { 'X-API-Key': eng.api_key_enc } : undefined,
              signal: ctrl.signal
            }
          );
          if (resp.ok) {
            const raw = (await resp.json()) as {
              data?: { nodes?: Array<Record<string, unknown>>; edges?: Array<Record<string, unknown>> };
              nodes?: Array<Record<string, unknown>>;
              edges?: Array<Record<string, unknown>>;
            };
            const payload = raw.data || raw;
            if (Array.isArray(payload.nodes) && payload.nodes.length > 0) {
              const nodes: KbGraphNodeDTO[] = payload.nodes.map((n) => ({
                id: String(n.slug || n.id || ''),
                label: String(n.title || n.label || n.slug || ''),
                nodeType: String(n.page_type || n.type || 'concept'),
                summary: String(n.summary || ''),
                slug: String(n.slug || n.id || '')
              }));
              const edges: KbGraphEdgeDTO[] = (payload.edges || []).map((e, i) => ({
                id: `wk_e_${i}`,
                from: String(e.source || e.from || ''),
                to: String(e.target || e.to || ''),
                relType: 'wiki_link',
                label: String(e.label || '语义关联')
              }));
              return { kbId, source: 'weknora', nodes, edges };
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Fallback smoothly to local Wiki semantic graph
      }
    }
  }

  const pages = listKbWikiPages(appDb, tenantId, kbId);
  const files = appDb.db
    .prepare('SELECT id, name, folder_path FROM kb_files WHERE tenant_id = ? AND kb_id = ?')
    .all(tenantId, kbId) as Array<{ id: string; name: string; folder_path?: string }>;
  const fileMap = new Map(files.map((f) => [f.id, f]));

  const nodes: KbGraphNodeDTO[] = [];
  const edges: KbGraphEdgeDTO[] = [];
  const slugSet = new Set(pages.map((p) => p.slug));

  for (const p of pages) {
    nodes.push({
      id: p.slug,
      label: p.title,
      nodeType: p.pageType,
      summary: p.content.replace(/^#.*\n?/gm, '').trim().slice(0, 200),
      slug: p.slug
    });
    for (const target of p.linkedSlugs) {
      if (slugSet.has(target)) {
        edges.push({
          id: `sem_${p.slug}_${target}`,
          from: p.slug,
          to: target,
          relType: 'semantic_link',
          label: '语义引用'
        });
      }
    }
    for (const fid of p.sourceFileIds) {
      const f = fileMap.get(fid);
      if (!f) continue;
      const docNodeId = `doc:${f.id}`;
      if (!nodes.some((n) => n.id === docNodeId)) {
        nodes.push({
          id: docNodeId,
          label: f.name.replace(/\.md$/i, ''),
          nodeType: 'document',
          summary: `目录：${f.folder_path || '/'}`,
          fileId: f.id
        });
      }
      edges.push({
        id: `src_${p.slug}_${f.id}`,
        from: p.slug,
        to: docNodeId,
        relType: 'cites_document',
        label: '引用原文'
      });
    }
  }

  return { kbId, source: 'local-wiki', nodes, edges };
}

function mapEntityRow(r: Record<string, unknown>): OntologyEntityDTO {
  return {
    id: String(r.id),
    kbId: String(r.kb_id),
    entityKey: String(r.entity_key),
    entityType: String(r.entity_type),
    name: String(r.name),
    aliases: safeParseJson<string[]>(String(r.aliases_json || '[]'), []),
    summary: String(r.summary || ''),
    properties: safeParseJson<Record<string, unknown>>(String(r.properties_json || '{}'), {}),
    verificationStatus: normalizeVerificationStatus(String(r.verification_status || 'confirmed')),
    sourceDocIds: safeParseJson<string[]>(String(r.source_doc_ids_json || '[]'), []),
    weknoraDocId: r.weknora_doc_id ? String(r.weknora_doc_id) : null,
    confidence: Number(r.confidence ?? 1),
    version: Number(r.version ?? 1),
    updatedAt: String(r.updated_at || '')
  };
}

function mapRelationRow(r: Record<string, unknown>): OntologyRelationDTO {
  return {
    id: String(r.id),
    kbId: String(r.kb_id),
    fromEntityKey: String(r.from_entity_key),
    relType: String(r.rel_type),
    toEntityKey: String(r.to_entity_key),
    label: String(r.label || r.rel_type || ''),
    verificationStatus: normalizeVerificationStatus(String(r.verification_status || 'confirmed')),
    evidenceDocId: r.evidence_doc_id ? String(r.evidence_doc_id) : null,
    properties: safeParseJson<Record<string, unknown>>(String(r.properties_json || '{}'), {}),
    updatedAt: String(r.updated_at || '')
  };
}

export function getKbOntologyGraph(
  appDb: AppDatabase,
  tenantId: string,
  kbId: string
): OntologyGraphResponse {
  const kbRow = appDb.db
    .prepare('SELECT id, name, readonly_builtin FROM knowledge_bases WHERE id = ? AND tenant_id = ? LIMIT 1')
    .get(kbId, tenantId) as { id: string; name: string; readonly_builtin?: number } | undefined;

  const entityRows = appDb.db
    .prepare(
      `SELECT * FROM ontology_entities
       WHERE tenant_id = ? AND kb_id = ?
       ORDER BY CASE WHEN verification_status = 'confirmed' THEN 0 ELSE 1 END, entity_type ASC, name ASC`
    )
    .all(tenantId, kbId) as Array<Record<string, unknown>>;
  const relRows = appDb.db
    .prepare('SELECT * FROM ontology_relations WHERE tenant_id = ? AND kb_id = ? ORDER BY updated_at DESC')
    .all(tenantId, kbId) as Array<Record<string, unknown>>;

  const entities = entityRows.map(mapEntityRow);
  const relations = relRows.map(mapRelationRow);
  const entityTypes = Array.from(new Set(entities.map((e) => e.entityType)));
  const pendingCount = Number(
    (
      appDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM ontology_proposals WHERE tenant_id = ? AND kb_id = ? AND status = 'pending'")
        .get(tenantId, kbId) as { cnt?: number } | undefined
    )?.cnt ?? 0
  );

  const nodes: KbGraphNodeDTO[] = entities.map((e) => ({
    id: e.entityKey,
    label: e.name,
    nodeType: e.entityType,
    summary: e.summary,
    status: e.verificationStatus,
    fileId: e.sourceDocIds[0] || undefined,
    weknoraDocId: e.weknoraDocId,
    properties: e.properties,
    confidence: e.confidence
  }));

  const edges: KbGraphEdgeDTO[] = relations.map((r) => ({
    id: r.id,
    from: r.fromEntityKey,
    to: r.toEntityKey,
    relType: r.relType,
    label: r.label,
    status: r.verificationStatus,
    evidenceDocId: r.evidenceDocId
  }));

  return {
    kbId,
    kbName: kbRow?.name || kbId,
    readonly: Boolean(kbRow?.readonly_builtin) || kbId.startsWith('kb_official_'),
    entityTypes,
    nodes,
    edges,
    entities,
    relations,
    pendingProposalCount: pendingCount
  };
}

// ============================================================================
// Dual-Track Automated Ontology Update Pipeline + Conflict Proposal Review
// ============================================================================

export interface StructuredOntologyIngestInput {
  entities?: Array<{
    entityKey: string;
    entityType: string;
    name: string;
    aliases?: string[];
    summary?: string;
    properties?: Record<string, unknown>;
    verificationStatus?: OntologyVerificationStatus;
    sourceDocIds?: string[];
    weknoraDocId?: string | null;
    confidence?: number;
  }>;
  relations?: Array<{
    fromEntityKey: string;
    relType: string;
    toEntityKey: string;
    label?: string;
    evidenceDocId?: string | null;
  }>;
  /** When true, modifying an existing `confirmed` entity creates a pending review proposal instead of overwriting. */
  stageConflictsOnConfirmed?: boolean;
  reason?: string;
}

export interface OntologyIngestResult {
  autoAppliedEntities: number;
  autoAppliedRelations: number;
  stagedProposals: OntologyProposalDTO[];
  rejectedSchemaItems: string[];
}

export function ingestStructuredOntologyData(
  appDb: AppDatabase,
  tenantId: string,
  kbId: string,
  actorName: string,
  input: StructuredOntologyIngestInput,
  sourceTrack: 'structured' | 'document' = 'structured'
): OntologyIngestResult {
  const now = new Date().toISOString();
  const stageConflicts = input.stageConflictsOnConfirmed !== false;
  let autoAppliedEntities = 0;
  let autoAppliedRelations = 0;
  const stagedProposals: OntologyProposalDTO[] = [];
  const rejectedSchemaItems: string[] = [];

  for (const item of input.entities || []) {
    const entityKey = String(item.entityKey || '').trim().slice(0, 128);
    const entityType = String(item.entityType || '').trim().slice(0, 64);
    const name = String(item.name || '').trim().slice(0, 200);
    if (!entityKey || !entityType || !name) {
      rejectedSchemaItems.push(`缺失必填字段(entityKey/entityType/name)：${JSON.stringify(item).slice(0, 120)}`);
      continue;
    }

    const existingRow = appDb.db
      .prepare('SELECT * FROM ontology_entities WHERE tenant_id = ? AND kb_id = ? AND entity_key = ? LIMIT 1')
      .get(tenantId, kbId, entityKey) as Record<string, unknown> | undefined;

    const incomingConfidence = Number.isFinite(item.confidence) ? Number(item.confidence) : 1.0;

    if (existingRow) {
      const existing = mapEntityRow(existingRow);
      const changedSummary = item.summary !== undefined && item.summary !== existing.summary;
      const changedName = name !== existing.name;
      const nextProps = { ...existing.properties, ...(item.properties || {}) };
      const changedProps = JSON.stringify(nextProps) !== JSON.stringify(existing.properties);
      if (!changedSummary && !changedName && !changedProps) continue;

      if (stageConflicts && existing.verificationStatus === 'confirmed') {
        // Palantir Staged-Write guardrail: mutating an already-confirmed fact enters pending review queue!
        const propId = newId('ont_p');
        const beforeData = {
          name: existing.name,
          summary: existing.summary,
          properties: existing.properties
        };
        const afterData = {
          entityType,
          name,
          aliases: item.aliases || existing.aliases,
          summary: item.summary ?? existing.summary,
          properties: nextProps,
          verificationStatus: 'confirmed'
        };
        const diffParts: string[] = [];
        if (changedName) diffParts.push(`名称「${existing.name}」→「${name}」`);
        if (changedSummary) diffParts.push('摘要已更新');
        if (changedProps) diffParts.push('结构化属性字段变更');
        const diffSummary = diffParts.join('；') || '实体属性变更';

        appDb.db
          .prepare(
            `INSERT INTO ontology_proposals (
              id, tenant_id, kb_id, source_track, action_type, target_entity_key, target_name,
              reason, diff_summary, before_json, after_json, evidence_doc_id, status,
              submitted_by, reviewed_by, review_note, created_at, reviewed_at
            ) VALUES (?, ?, ?, ?, 'update_entity', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, '', ?, NULL)`
          )
          .run(
            propId,
            tenantId,
            kbId,
            sourceTrack,
            entityKey,
            name,
            input.reason || '检测到对已确认本体对象的属性/口径变更，已转入待审队列',
            diffSummary,
            JSON.stringify(beforeData),
            JSON.stringify(afterData),
            item.sourceDocIds?.[0] || item.weknoraDocId || null,
            actorName,
            now
          );
        stagedProposals.push(
          mapProposalRow(
            appDb.db.prepare('SELECT * FROM ontology_proposals WHERE id = ?').get(propId) as Record<string, unknown>
          )
        );
        continue;
      }

      appDb.db
        .prepare(
          `UPDATE ontology_entities
           SET entity_type = ?, name = ?, aliases_json = ?, summary = ?, properties_json = ?,
               source_doc_ids_json = ?, weknora_doc_id = COALESCE(?, weknora_doc_id),
               confidence = ?, version = version + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(
          entityType,
          name,
          JSON.stringify(item.aliases || existing.aliases),
          item.summary ?? existing.summary,
          JSON.stringify(nextProps),
          JSON.stringify(Array.from(new Set([...existing.sourceDocIds, ...(item.sourceDocIds || [])]))),
          item.weknoraDocId || item.sourceDocIds?.[0] || null,
          incomingConfidence,
          now,
          existing.id
        );
      autoAppliedEntities += 1;
    } else {
      // Unstructured low-confidence addition -> stage for review; high-confidence/structured -> auto-apply
      if (sourceTrack === 'document' && incomingConfidence < 0.85) {
        const propId = newId('ont_p');
        const afterData = {
          entityType,
          name,
          aliases: item.aliases || [],
          summary: item.summary || '',
          properties: item.properties || {},
          verificationStatus: 'confirmed',
          confidence: incomingConfidence
        };
        appDb.db
          .prepare(
            `INSERT INTO ontology_proposals (
              id, tenant_id, kb_id, source_track, action_type, target_entity_key, target_name,
              reason, diff_summary, before_json, after_json, evidence_doc_id, status,
              submitted_by, reviewed_by, review_note, created_at, reviewed_at
            ) VALUES (?, ?, ?, 'document', 'create_entity', ?, ?, ?, ?, NULL, ?, ?, 'pending', ?, NULL, '', ?, NULL)`
          )
          .run(
            propId,
            tenantId,
            kbId,
            entityKey,
            name,
            input.reason || `非结构化文档抽取置信度(${incomingConfidence})低于自动入图阈值 0.85，转入待审`,
            `新增${entityType}「${name}」`,
            JSON.stringify(afterData),
            item.sourceDocIds?.[0] || item.weknoraDocId || null,
            actorName,
            now
          );
        stagedProposals.push(
          mapProposalRow(
            appDb.db.prepare('SELECT * FROM ontology_proposals WHERE id = ?').get(propId) as Record<string, unknown>
          )
        );
        continue;
      }

      appDb.db
        .prepare(
          `INSERT INTO ontology_entities (
            id, tenant_id, kb_id, entity_key, entity_type, name, aliases_json, summary,
            properties_json, verification_status, source_doc_ids_json, weknora_doc_id,
            confidence, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run(
          newId('ont_e'),
          tenantId,
          kbId,
          entityKey,
          entityType,
          name,
          JSON.stringify(item.aliases || []),
          item.summary || '',
          JSON.stringify(item.properties || {}),
          normalizeVerificationStatus(item.verificationStatus || 'confirmed'),
          JSON.stringify(item.sourceDocIds || []),
          item.weknoraDocId || item.sourceDocIds?.[0] || null,
          incomingConfidence,
          now
        );
      autoAppliedEntities += 1;
    }
  }

  for (const rel of input.relations || []) {
    const fromKey = String(rel.fromEntityKey || '').trim();
    const toKey = String(rel.toEntityKey || '').trim();
    const relType = String(rel.relType || '').trim();
    if (!fromKey || !toKey || !relType) continue;
    appDb.db
      .prepare(
        `INSERT OR REPLACE INTO ontology_relations (
          id, tenant_id, kb_id, from_entity_key, rel_type, to_entity_key, label,
          verification_status, evidence_doc_id, properties_json, updated_at
        ) VALUES (
          COALESCE((SELECT id FROM ontology_relations WHERE tenant_id = ? AND kb_id = ? AND from_entity_key = ? AND rel_type = ? AND to_entity_key = ?), ?),
          ?, ?, ?, ?, ?, ?, 'confirmed', ?, '{}', ?
        )`
      )
      .run(
        tenantId,
        kbId,
        fromKey,
        relType,
        toKey,
        newId('ont_r'),
        tenantId,
        kbId,
        fromKey,
        relType,
        toKey,
        rel.label || relType,
        rel.evidenceDocId || null,
        now
      );
    autoAppliedRelations += 1;
  }

  return { autoAppliedEntities, autoAppliedRelations, stagedProposals, rejectedSchemaItems };
}

/**
 * Track 2 deterministic incremental document extractor (zero hallucination fallback when no LLM call needed):
 * Detects policy doc numbers (〔YYYY〕N号), OSTA codes (X-XX-XX-XX), course brackets (《...》 + 学时),
 * and routes new/conflicting items through the exact same dual-track conflict staging logic.
 */
export function extractAndStageUnstructuredUpdate(
  appDb: AppDatabase,
  tenantId: string,
  kbId: string,
  actorName: string,
  doc: { fileId?: string | null; title: string; content: string }
): OntologyIngestResult {
  const entities: NonNullable<StructuredOntologyIngestInput['entities']> = [];
  const seenKeys = new Set<string>();
  const text = String(doc.content || '');

  // 1. Policy citations like 教职成〔2026〕1号 or 工信部联消费〔2026〕98号
  for (const m of text.matchAll(/([\u4e00-\u9fa5]{2,12}[〔\[]\d{4}[〕\]]\d+号)/g)) {
    const code = m[1]!;
    const key = `policy:${code}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    entities.push({
      entityKey: key,
      entityType: '政策依据',
      name: code,
      summary: `从文档「${doc.title}」增量抽取的官方政策文号依据。`,
      properties: { docNumber: code, extractedFrom: doc.title },
      sourceDocIds: doc.fileId ? [doc.fileId] : [],
      confidence: 0.92
    });
  }

  // 2. OSTA occupation codes like 6-14-01-01
  for (const m of text.matchAll(/\b([1-8]-\d{2}-\d{2}-\d{2})\b/g)) {
    const code = m[1]!;
    const key = `cert:osta-${code}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    entities.push({
      entityKey: key,
      entityType: '证书标准',
      name: `OSTA 职业编码 ${code}`,
      summary: `从文档「${doc.title}」增量抽取的 OSTA 国家职业编码。`,
      properties: { ostaCode: code, extractedFrom: doc.title },
      sourceDocIds: doc.fileId ? [doc.fileId] : [],
      confidence: 0.9
    });
  }

  // 3. Course references with hours like 《智能服装工艺设计》（64学时）
  for (const m of text.matchAll(/《([\u4e00-\u9fa5A-Za-z0-9+_-]{2,28})》[^\n。]{0,16}?(\d{2,3})\s*学时/g)) {
    const cname = m[1]!;
    const hours = Number(m[2]);
    const key = `course:doc-${cname}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    entities.push({
      entityKey: key,
      entityType: '课程',
      name: cname,
      summary: `从文档「${doc.title}」增量抽取课程（${hours} 学时），待人工复核学分与实践占比。`,
      properties: { totalHours: hours, extractedFrom: doc.title },
      sourceDocIds: doc.fileId ? [doc.fileId] : [],
      confidence: 0.8
    });
  }

  return ingestStructuredOntologyData(
    appDb,
    tenantId,
    kbId,
    actorName,
    {
      entities,
      stageConflictsOnConfirmed: true,
      reason: `文档「${doc.title}」增量解析触发本体更新`
    },
    'document'
  );
}

function mapProposalRow(r: Record<string, unknown>): OntologyProposalDTO {
  return {
    id: String(r.id),
    kbId: String(r.kb_id),
    kbName: r.kb_name ? String(r.kb_name) : undefined,
    sourceTrack: (r.source_track === 'structured' || r.source_track === 'manual'
      ? r.source_track
      : 'document') as OntologyProposalDTO['sourceTrack'],
    actionType: (r.action_type || 'update_entity') as OntologyProposalDTO['actionType'],
    targetEntityKey: String(r.target_entity_key),
    targetName: String(r.target_name),
    reason: String(r.reason || ''),
    diffSummary: String(r.diff_summary || ''),
    beforeData: r.before_json ? safeParseJson<Record<string, unknown> | null>(String(r.before_json), null) : null,
    afterData: r.after_json ? safeParseJson<Record<string, unknown> | null>(String(r.after_json), null) : null,
    evidenceDocId: r.evidence_doc_id ? String(r.evidence_doc_id) : null,
    status: (r.status || 'pending') as OntologyProposalDTO['status'],
    submittedBy: String(r.submitted_by || ''),
    reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
    reviewNote: String(r.review_note || ''),
    createdAt: String(r.created_at || ''),
    reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null
  };
}

export function listOntologyProposals(
  appDb: AppDatabase,
  tenantId: string,
  opts?: { kbId?: string; status?: string }
): OntologyProposalDTO[] {
  const clauses = ['p.tenant_id = ?'];
  const params: Array<string | number> = [tenantId];
  if (opts?.kbId) {
    clauses.push('p.kb_id = ?');
    params.push(opts.kbId);
  }
  if (opts?.status) {
    clauses.push('p.status = ?');
    params.push(opts.status);
  }
  const rows = appDb.db
    .prepare(
      `SELECT p.*, kb.name AS kb_name
       FROM ontology_proposals p
       LEFT JOIN knowledge_bases kb ON kb.id = p.kb_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.created_at DESC`
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(mapProposalRow);
}

export function decideOntologyProposal(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'displayName'>,
  proposalId: string,
  decision: 'approve' | 'reject' | 'rollback',
  reviewNote = ''
): OntologyProposalDTO {
  const row = appDb.db
    .prepare('SELECT * FROM ontology_proposals WHERE id = ? AND tenant_id = ? LIMIT 1')
    .get(proposalId, user.tenantId) as Record<string, unknown> | undefined;
  if (!row) throw new Error('未找到该本体变更提案');
  const prop = mapProposalRow(row);
  const now = new Date().toISOString();

  if (decision === 'approve') {
    if (prop.status !== 'pending') throw new Error('仅待审核状态的提案可以批准');
    const after = prop.afterData || {};
    const existing = appDb.db
      .prepare('SELECT * FROM ontology_entities WHERE tenant_id = ? AND kb_id = ? AND entity_key = ? LIMIT 1')
      .get(user.tenantId, prop.kbId, prop.targetEntityKey) as Record<string, unknown> | undefined;

    if (existing) {
      const cur = mapEntityRow(existing);
      appDb.db
        .prepare(
          `UPDATE ontology_entities
           SET name = ?, summary = ?, properties_json = ?, verification_status = 'confirmed',
               version = version + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(
          String(after.name || cur.name),
          String(after.summary ?? cur.summary),
          JSON.stringify(after.properties || cur.properties),
          now,
          cur.id
        );
    } else {
      appDb.db
        .prepare(
          `INSERT INTO ontology_entities (
            id, tenant_id, kb_id, entity_key, entity_type, name, aliases_json, summary,
            properties_json, verification_status, source_doc_ids_json, weknora_doc_id,
            confidence, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, 1, ?)`
        )
        .run(
          newId('ont_e'),
          user.tenantId,
          prop.kbId,
          prop.targetEntityKey,
          String(after.entityType || '政策依据'),
          String(after.name || prop.targetName),
          JSON.stringify(Array.isArray(after.aliases) ? after.aliases : []),
          String(after.summary || prop.diffSummary),
          JSON.stringify(after.properties || {}),
          JSON.stringify(prop.evidenceDocId ? [prop.evidenceDocId] : []),
          prop.evidenceDocId,
          Number(after.confidence ?? 0.95),
          now
        );
    }

    appDb.db
      .prepare(
        `UPDATE ontology_proposals
         SET status = 'approved', reviewed_by = ?, review_note = ?, reviewed_at = ?
         WHERE id = ?`
      )
      .run(user.displayName, reviewNote, now, prop.id);
  } else if (decision === 'reject') {
    if (prop.status !== 'pending') throw new Error('仅待审核状态的提案可以驳回');
    appDb.db
      .prepare(
        `UPDATE ontology_proposals
         SET status = 'rejected', reviewed_by = ?, review_note = ?, reviewed_at = ?
         WHERE id = ?`
      )
      .run(user.displayName, reviewNote, now, prop.id);
  } else {
    if (prop.status !== 'approved') throw new Error('仅已批准的变更支持版本回滚');
    if (prop.beforeData) {
      appDb.db
        .prepare(
          `UPDATE ontology_entities
           SET name = ?, summary = ?, properties_json = ?, version = version + 1, updated_at = ?
           WHERE tenant_id = ? AND kb_id = ? AND entity_key = ?`
        )
        .run(
          String(prop.beforeData.name || prop.targetName),
          String(prop.beforeData.summary || ''),
          JSON.stringify(prop.beforeData.properties || {}),
          now,
          user.tenantId,
          prop.kbId,
          prop.targetEntityKey
        );
    } else {
      appDb.db
        .prepare('DELETE FROM ontology_entities WHERE tenant_id = ? AND kb_id = ? AND entity_key = ?')
        .run(user.tenantId, prop.kbId, prop.targetEntityKey);
    }
    appDb.db
      .prepare(
        `UPDATE ontology_proposals
         SET status = 'rolled_back', reviewed_by = ?, review_note = ?, reviewed_at = ?
         WHERE id = ?`
      )
      .run(user.displayName, reviewNote || '管理员执行版本回滚', now, prop.id);
  }

  recordAiAuditLog(appDb, {
    tenantId: user.tenantId,
    userId: user.id,
    actorName: user.displayName,
    action: `ontology_proposal_${decision}`,
    targetType: 'ontology_proposal',
    targetId: prop.id,
    summary: `本体变更${decision === 'approve' ? '已批准入图' : decision === 'reject' ? '已驳回' : '已回滚'}：${prop.targetName}（${prop.diffSummary}）`
  });

  const fresh = appDb.db
    .prepare(
      `SELECT p.*, kb.name AS kb_name
       FROM ontology_proposals p
       LEFT JOIN knowledge_bases kb ON kb.id = p.kb_id
       WHERE p.id = ?`
    )
    .get(prop.id) as Record<string, unknown>;
  return mapProposalRow(fresh);
}

// ============================================================================
// Standard Read-Only Ontology MCP Tool Implementations (Role + Major Scoped!)
// ============================================================================

function isEntityPermittedForMajorCodes(
  entity: OntologyEntityDTO,
  allowedMajorCodes: Set<string> | null
): boolean {
  if (allowedMajorCodes === null) return true;
  const mc = String(entity.properties?.majorCode || '').trim();
  if (!mc) return true; // National & campus-wide standards visible to all authenticated campus users
  return allowedMajorCodes.has(mc);
}

export function executeOntologyMcpTool(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  toolName: string,
  args: Record<string, unknown> = {},
  scopedKbIds?: string[]
): Record<string, unknown> {
  const authorizedKbIds = listAuthorizedOntologyKbIds(appDb, user);
  const perm = resolveAllowedMajorScopeInfo(appDb, user);
  const allowedMajorCodes = perm.isUnrestricted ? null : perm.allowedMajorCodes;
  const activeKbIds =
    scopedKbIds && scopedKbIds.length > 0
      ? authorizedKbIds.filter((id) => scopedKbIds.includes(id))
      : authorizedKbIds;

  if (activeKbIds.length === 0) {
    return {
      authorizedKbCount: 0,
      note: '当前账号无权访问目标专业本体库，或尚未配置内置本体知识库。',
      items: []
    };
  }

  const placeholders = activeKbIds.map(() => '?').join(',');

  if (toolName === 'ontology_browse') {
    const kbs = appDb.db
      .prepare(
        `SELECT id, name, visibility, major_code,
                (SELECT COUNT(*) FROM ontology_entities e WHERE e.kb_id = knowledge_bases.id) AS entity_count
         FROM knowledge_bases
         WHERE tenant_id = ? AND id IN (${placeholders})
         ORDER BY CASE WHEN visibility = 'campus_shared' THEN 0 ELSE 1 END, name ASC`
      )
      .all(user.tenantId, ...activeKbIds);
    return {
      authorizedKbCount: activeKbIds.length,
      allowedScopes: perm.allowedScopes,
      allowedMajors: perm.allowedMajors.map((m) => ({ code: m.major_code, name: m.major_name, scope: m.scope })),
      knowledgeBases: kbs,
      allowedEntityTypes: ALLOWED_ONTOLOGY_ENTITY_TYPES
    };
  }

  if (toolName === 'ontology_query') {
    const entityType = String(args.object_type || args.entityType || '').trim();
    const status = String(args.verification_status || args.status || '').trim();
    const text = String(args.text || args.query || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(30, Number(args.limit) || 12));

    const rows = appDb.db
      .prepare(`SELECT * FROM ontology_entities WHERE tenant_id = ? AND kb_id IN (${placeholders})`)
      .all(user.tenantId, ...activeKbIds) as Array<Record<string, unknown>>;
    const matched = rows
      .map(mapEntityRow)
      .filter((e) => isEntityPermittedForMajorCodes(e, allowedMajorCodes))
      .filter(
        (e) =>
          (!entityType || e.entityType === entityType) &&
          (!status || e.verificationStatus === status) &&
          (!text ||
            e.name.toLowerCase().includes(text) ||
            e.summary.toLowerCase().includes(text) ||
            e.aliases.some((a) => a.toLowerCase().includes(text)) ||
            JSON.stringify(e.properties).toLowerCase().includes(text))
      );
    return {
      total: matched.length,
      returned: Math.min(limit, matched.length),
      objects: matched.slice(0, limit)
    };
  }

  if (toolName === 'ontology_get_object') {
    const key = String(args.object_id || args.entityKey || '').trim();
    const row = appDb.db
      .prepare(
        `SELECT * FROM ontology_entities
         WHERE tenant_id = ? AND kb_id IN (${placeholders}) AND entity_key = ?
         LIMIT 1`
      )
      .get(user.tenantId, ...activeKbIds, key) as Record<string, unknown> | undefined;
    if (!row) return { found: false, object_id: key };
    const entity = mapEntityRow(row);
    if (!isEntityPermittedForMajorCodes(entity, allowedMajorCodes)) {
      return { found: false, object_id: key, reason: '无权访问该专业实体' };
    }
    const rels = (
      appDb.db
        .prepare(
          `SELECT * FROM ontology_relations
           WHERE tenant_id = ? AND kb_id = ? AND (from_entity_key = ? OR to_entity_key = ?)`
        )
        .all(user.tenantId, entity.kbId, key, key) as Array<Record<string, unknown>>
    ).map(mapRelationRow);
    return { found: true, object: entity, relations: rels };
  }

  if (toolName === 'resolve_entity') {
    const query = String(args.query || '').trim().toLowerCase();
    const rows = appDb.db
      .prepare(`SELECT * FROM ontology_entities WHERE tenant_id = ? AND kb_id IN (${placeholders})`)
      .all(user.tenantId, ...activeKbIds) as Array<Record<string, unknown>>;
    const matches = rows
      .map(mapEntityRow)
      .filter((e) => isEntityPermittedForMajorCodes(e, allowedMajorCodes))
      .filter(
        (e) =>
          e.name.toLowerCase() === query ||
          e.entityKey.toLowerCase() === query ||
          e.aliases.some((a) => a.toLowerCase() === query) ||
          (query.length >= 2 && e.name.toLowerCase().includes(query))
      );
    return {
      query: args.query || '',
      ambiguous: matches.length > 1,
      matches: matches.slice(0, 8)
    };
  }

  if (toolName === 'evidence_read') {
    const docId = String(args.doc_id || args.fileId || '').trim();
    const file = appDb.db
      .prepare(
        `SELECT f.id, f.kb_id, f.name, kb.name AS kb_name
         FROM kb_files f
         INNER JOIN knowledge_bases kb ON kb.id = f.kb_id
         WHERE f.tenant_id = ? AND f.kb_id IN (${placeholders}) AND f.id = ?
         LIMIT 1`
      )
      .get(user.tenantId, ...activeKbIds, docId) as
      | { id: string; kb_id: string; name: string; kb_name: string }
      | undefined;
    if (!file) return { found: false, doc_id: docId };
    const chunks = appDb.db
      .prepare(
        'SELECT chunk_index, content FROM kb_chunks WHERE tenant_id = ? AND file_id = ? ORDER BY chunk_index ASC LIMIT 8'
      )
      .all(user.tenantId, file.id) as Array<{ chunk_index: number; content: string }>;
    return {
      found: true,
      docId: file.id,
      kbId: file.kb_id,
      kbName: file.kb_name,
      fileName: file.name,
      content: chunks.map((c) => c.content).join('\n\n').slice(0, 5000)
    };
  }

  if (toolName === 'quality_report') {
    const entities = (
      appDb.db
        .prepare(`SELECT * FROM ontology_entities WHERE tenant_id = ? AND kb_id IN (${placeholders})`)
        .all(user.tenantId, ...activeKbIds) as Array<Record<string, unknown>>
    )
      .map(mapEntityRow)
      .filter((e) => isEntityPermittedForMajorCodes(e, allowedMajorCodes));
    const pendingProposals = Number(
      (
        appDb.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM ontology_proposals
             WHERE tenant_id = ? AND kb_id IN (${placeholders}) AND status = 'pending'`
          )
          .get(user.tenantId, ...activeKbIds) as { cnt?: number } | undefined
      )?.cnt ?? 0
    );
    const noEvidence = entities.filter((e) => e.sourceDocIds.length === 0).map((e) => e.entityKey);
    const historical = entities.filter((e) => e.verificationStatus === 'historical').map((e) => e.entityKey);
    return {
      totalEntities: entities.length,
      confirmedCount: entities.filter((e) => e.verificationStatus === 'confirmed').length,
      historicalCount: historical.length,
      pendingProposals,
      missingEvidenceKeys: noEvidence
    };
  }

  // Default: `context_assemble` — deterministic structured context with confirmed vs historical separated!
  const query = String(args.query || '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(24, Number(args.limit) || 14));
  const entities = (
    appDb.db
      .prepare(`SELECT * FROM ontology_entities WHERE tenant_id = ? AND kb_id IN (${placeholders})`)
      .all(user.tenantId, ...activeKbIds) as Array<Record<string, unknown>>
  )
    .map(mapEntityRow)
    .filter((e) => isEntityPermittedForMajorCodes(e, allowedMajorCodes));
  const relations = (
    appDb.db
      .prepare(`SELECT * FROM ontology_relations WHERE tenant_id = ? AND kb_id IN (${placeholders})`)
      .all(user.tenantId, ...activeKbIds) as Array<Record<string, unknown>>
  ).map(mapRelationRow);

  const terms = query
    .replace(/[，、。？！?,.()（）]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  let selected = entities;
  if (terms.length > 0) {
    const directKeys = new Set(
      entities
        .filter((e) => {
          const hay = `${e.name} ${e.entityType} ${e.summary} ${e.aliases.join(' ')} ${JSON.stringify(e.properties)}`.toLowerCase();
          return terms.some((t) => hay.includes(t));
        })
        .map((e) => e.entityKey)
    );
    if (directKeys.size > 0) {
      const expanded = new Set(directKeys);
      for (const r of relations) {
        if (directKeys.has(r.fromEntityKey)) expanded.add(r.toEntityKey);
        if (directKeys.has(r.toEntityKey)) expanded.add(r.fromEntityKey);
      }
      selected = entities.filter((e) => expanded.has(e.entityKey));
    }
  }

  const sliced = selected.slice(0, limit);
  const slicedKeys = new Set(sliced.map((e) => e.entityKey));
  const matchedRels = relations.filter(
    (r) => slicedKeys.has(r.fromEntityKey) && slicedKeys.has(r.toEntityKey)
  );

  const org = getUserOrgContext(appDb, user.tenantId, user.id, user.role);
  return {
    authorizedKbIds: activeKbIds,
    userScopeSummary: {
      role: user.role,
      deptCount: org.deptIds.size,
      majorCount: org.majorIds.size
    },
    groups: {
      confirmed: sliced.filter((e) => e.verificationStatus === 'confirmed'),
      historical: sliced.filter((e) => e.verificationStatus === 'historical'),
      proposed: sliced.filter(
        (e) => e.verificationStatus === 'proposed' || e.verificationStatus === 'needs_review'
      )
    },
    relations: matchedRels,
    guidance:
      '以上为本体层确定性对象与关系骨架（已区分现行已确认与历史记录）。如需引用详细条款或原话，请按 weknoraDocId/sourceDocIds 调 WeKnora 知识库精读原文。'
  };
}

/**
 * Formats a concise Dual-MCP ontology preamble injected into Agent context when
 * a user selects an ontology-enabled built-in KB in chat/messages.
 */
export function buildDualMcpOntologyPromptBlock(
  appDb: AppDatabase,
  user: Pick<UserDTO, 'id' | 'tenantId' | 'role'>,
  selectedKbIds: string[],
  userQuery: string
): string {
  const authorizedOntKbs = listAuthorizedOntologyKbIds(appDb, user).filter((id) =>
    selectedKbIds.includes(id)
  );
  if (authorizedOntKbs.length === 0) return '';

  const assembled = executeOntologyMcpTool(
    appDb,
    user,
    'context_assemble',
    { query: userQuery, limit: 12 },
    authorizedOntKbs
  ) as {
    groups?: {
      confirmed?: OntologyEntityDTO[];
      historical?: OntologyEntityDTO[];
    };
    relations?: OntologyRelationDTO[];
  };

  const confirmed = assembled.groups?.confirmed || [];
  const historical = assembled.groups?.historical || [];
  const rels = assembled.relations || [];
  const semanticPack = getAuthorizedSemanticGlossaryForAgent(appDb, user, userQuery, { limit: 6 });

  if (confirmed.length === 0 && historical.length === 0 && (!semanticPack || semanticPack.items.length === 0)) {
    return '';
  }

  const lines: string[] = [
    '## 双 MCP 协同 · 专业本体骨架与已审定语义口径（已按当前用户专业权限过滤）',
    '以下业务术语公式与本体对象均来自内置只读本体库（确认态已标注）；如需查询全量课程清单、标杆院校或更多公式请调用 `query_campus_ontology`，如需核对原文条款请调用 `search_knowledge_base` / `read_knowledge_base_file`：'
  ];

  if (semanticPack && semanticPack.items.length > 0) {
    lines.push(`### 已审定语义口径与计算公式（${semanticPack.majorName} · 必须严格遵照）`);
    for (const s of semanticPack.items) {
      lines.push(
        `- **${s.term_name}**（${s.category}）：${s.standard_definition}${
          s.formula_or_rule ? `｜公式/红线：${s.formula_or_rule}` : ''
        }${s.synonyms?.length ? `｜同义词：${s.synonyms.join('、')}` : ''}`
      );
    }
  }

  if (confirmed.length > 0) {
    lines.push('### 现行已确认对象（Confirmed）');
    for (const e of confirmed.slice(0, 10)) {
      lines.push(
        `- [${e.entityType}] **${e.name}**（\`${e.entityKey}\`）：${e.summary}${e.weknoraDocId ? ` [证据文档ID:${e.weknoraDocId}]` : ''}`
      );
    }
  }
  if (rels.length > 0) {
    lines.push('### 已确认业务关系');
    for (const r of rels.slice(0, 12)) {
      lines.push(`- ${r.fromEntityKey} —${r.label}→ ${r.toEntityKey}`);
    }
  }
  if (historical.length > 0) {
    lines.push('### 历史参考记录（不可当作现行口径）');
    for (const e of historical.slice(0, 4)) {
      lines.push(`- [历史/${e.entityType}] ${e.name}：${e.summary}`);
    }
  }

  return lines.join('\n');
}
