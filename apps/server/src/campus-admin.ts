import { Router } from 'express';
import type {
  CampusAdminOverviewResponse,
  CampusResourceType,
  UpsertCampusResourceGrantRequest,
  UpsertTokenQuotaPolicyRequest
} from '@teachcub/shared';
import type { AppDatabase } from './db.js';
import type { AuthedRequest } from './auth.js';
import { requireAdmin } from './admin.js';
import { recordAiAuditLog } from './campus-org.js';
import type { CampusTaskService } from './campus-tasks.js';
import {
  getHarnessObservabilitySummary,
  getTenantHarnessPolicy,
  saveTenantHarnessPolicy
} from './harness/index.js';

export function createCampusAdminRouter(appDb: AppDatabase, taskService: CampusTaskService): Router {
  const router = Router();
  router.use('/admin/campus', requireAdmin);

  router.get('/admin/campus/overview', async (req: AuthedRequest, res) => {
    const tenantId = req.authUser!.tenantId;
    const now = new Date();
    const d30 = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

    const totalDepartments = Number(
      (appDb.db.prepare('SELECT COUNT(*) AS cnt FROM org_departments WHERE tenant_id = ?').get(tenantId) as { cnt: number })?.cnt ?? 0
    );
    const totalMajors = Number(
      (appDb.db.prepare('SELECT COUNT(*) AS cnt FROM org_majors WHERE tenant_id = ?').get(tenantId) as { cnt: number })?.cnt ?? 0
    );
    const activeTeachers = Number(
      (appDb.db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE tenant_id = ? AND COALESCE(disabled, 0) = 0").get(tenantId) as { cnt: number })?.cnt ?? 0
    );
    const taskStats = appDb.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
         FROM campus_tasks WHERE tenant_id = ?`
      )
      .get(tenantId) as { total?: number; completed?: number } | undefined;
    const totalTasks = Number(taskStats?.total ?? 0);
    const completedTasks = Number(taskStats?.completed ?? 0);
    const taskSuccessRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 1000) / 10 : 100;

    const ledger30 = appDb.db
      .prepare(
        `SELECT COALESCE(SUM(total_tokens), 0) AS tokens,
                COALESCE(SUM(estimated_cost_cny), 0) AS cost
         FROM token_usage_ledger WHERE tenant_id = ? AND created_at >= ?`
      )
      .get(tenantId, d30) as { tokens?: number; cost?: number } | undefined;

    const policies = await appDb.campusStore.listQuotaPolicies(tenantId);
    const quotaAlertCount = policies.filter(
      (p) => p.enabled && p.tokenLimit > 0 && (p.usedTokens || 0) >= p.tokenLimit * p.warnRatio
    ).length;

    // 7-day trend
    const dailyTrend: CampusAdminOverviewResponse['dailyTrend'] = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const day = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
      const dayStr = day.toISOString().slice(0, 10);
      const dayStart = `${dayStr}T00:00:00.000Z`;
      const dayEnd = `${dayStr}T23:59:59.999Z`;
      const tCnt = Number(
        (
          appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM campus_tasks WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?')
            .get(tenantId, dayStart, dayEnd) as { cnt: number }
        )?.cnt ?? 0
      );
      const tokSum = Number(
        (
          appDb.db
            .prepare(
              'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM token_usage_ledger WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?'
            )
            .get(tenantId, dayStart, dayEnd) as { total: number }
        )?.total ?? 0
      );
      dailyTrend.push({ date: dayStr.slice(5), tasks: tCnt, tokens: tokSum });
    }

    // Department ranking
    const deptRows = appDb.db
      .prepare(
        `SELECT d.id AS dept_id, d.name AS dept_name,
                (SELECT COUNT(*) FROM campus_tasks t WHERE t.tenant_id = d.tenant_id AND t.dept_id = d.id) AS task_count,
                (SELECT COALESCE(SUM(l.total_tokens), 0) FROM token_usage_ledger l WHERE l.tenant_id = d.tenant_id AND l.dept_id = d.id AND l.created_at >= ?) AS total_tokens,
                (SELECT COUNT(DISTINCT gm.user_id) FROM org_group_members gm WHERE gm.tenant_id = d.tenant_id AND gm.dept_id = d.id) AS active_users
         FROM org_departments d
         WHERE d.tenant_id = ?
         ORDER BY total_tokens DESC, task_count DESC
         LIMIT 10`
      )
      .all(d30, tenantId) as Array<{
      dept_id: string;
      dept_name: string;
      task_count: number;
      total_tokens: number;
      active_users: number;
    }>;

    // Model metrics from both ledger & agent_runs/campus_tasks
    const modelRows = appDb.db
      .prepare(
        `SELECT COALESCE(NULLIF(model_used, ''), 'default') AS model,
                COUNT(*) AS run_count,
                COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens,
                COALESCE(AVG(elapsed_ms), 0) AS avg_duration_ms,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS ok_count
         FROM campus_tasks
         WHERE tenant_id = ?
         GROUP BY COALESCE(NULLIF(model_used, ''), 'default')
         ORDER BY run_count DESC
         LIMIT 10`
      )
      .all(tenantId) as Array<{
      model: string;
      run_count: number;
      total_tokens: number;
      avg_duration_ms: number;
      ok_count: number;
    }>;

    const payload: CampusAdminOverviewResponse = {
      dbDriver: appDb.dbDriver,
      dbMode: appDb.dbMode,
      mysqlReady: Boolean(appDb.mysqlPool?.ready),
      kpis: {
        totalDepartments,
        totalMajors,
        activeTeachers,
        totalTasks,
        completedTasks,
        taskSuccessRate,
        totalTokens30d: Number(ledger30?.tokens ?? 0),
        estimatedCostCny30d: Math.round(Number(ledger30?.cost ?? 0) * 100) / 100,
        quotaAlertCount
      },
      dailyTrend,
      deptRanking: deptRows.map((r) => ({
        deptId: r.dept_id,
        deptName: r.dept_name,
        taskCount: Number(r.task_count ?? 0),
        totalTokens: Number(r.total_tokens ?? 0),
        activeUsers: Number(r.active_users ?? 0)
      })),
      modelMetrics: modelRows.map((m) => ({
        model: m.model,
        runCount: Number(m.run_count ?? 0),
        totalTokens: Number(m.total_tokens ?? 0),
        avgDurationMs: Math.round(Number(m.avg_duration_ms ?? 0)),
        successRate:
          Number(m.run_count ?? 0) > 0
            ? Math.round((Number(m.ok_count ?? 0) / Number(m.run_count)) * 1000) / 10
            : 100
      })),
      recentAudits: await appDb.campusStore.listAuditLogs(tenantId, { limit: 25 })
    };

    res.json(payload);
  });

  // Org hierarchy management
  router.get('/admin/campus/org/departments', async (req: AuthedRequest, res) => {
    try {
      res.json({ departments: await appDb.campusStore.listDepartments(req.authUser!.tenantId) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '读取院系列表失败' });
    }
  });

  router.post('/admin/campus/org/departments', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    try {
      const dept = await appDb.campusStore.upsertDepartment(
        admin.tenantId,
        (req.body || {}) as { code: string; name: string; sortOrder?: number }
      );
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        actorName: admin.displayName,
        action: 'org_dept_upsert',
        targetType: 'org_department',
        targetId: dept.id,
        summary: `新增/更新院系：${dept.name}（${dept.code}）`
      });
      res.status(201).json({ department: dept });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存院系失败' });
    }
  });

  router.delete('/admin/campus/org/departments/:id', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const deptId = req.params.id;
    const dept = appDb.db
      .prepare('SELECT id, code, name FROM org_departments WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(deptId, admin.tenantId) as { id: string; code: string; name: string } | undefined;

    const majorCount = Number(
      (
        appDb.db
          .prepare('SELECT COUNT(*) AS cnt FROM org_majors WHERE tenant_id = ? AND dept_id = ?')
          .get(admin.tenantId, deptId) as { cnt?: number } | undefined
      )?.cnt ?? 0
    );
    const memberCount = Number(
      (
        appDb.db
          .prepare('SELECT COUNT(*) AS cnt FROM org_group_members WHERE tenant_id = ? AND dept_id = ?')
          .get(admin.tenantId, deptId) as { cnt?: number } | undefined
      )?.cnt ?? 0
    );
    if (majorCount > 0 || memberCount > 0) {
      const deptLabel = dept ? `「${dept.name}」` : `（${deptId}）`;
      res.status(409).json({
        error: `无法删除院系${deptLabel}：当前仍关联 ${majorCount} 个专业、${memberCount} 条成员归属记录，请先清空关联专业与成员后再删除`,
        code: 'DEPARTMENT_IN_USE',
        majorCount,
        memberCount
      });
      return;
    }
    if (!dept) {
      res.status(404).json({ error: '未找到该院系' });
      return;
    }

    try {
      await appDb.campusStore.deleteDepartment(admin.tenantId, deptId);
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        deptId: dept.id,
        actorName: admin.displayName,
        action: 'org_dept_delete',
        targetType: 'org_department',
        targetId: dept.id,
        summary: `删除院系：${dept.name}（${dept.code}）`
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '删除院系失败' });
    }
  });

  router.get('/admin/campus/org/majors', async (req: AuthedRequest, res) => {
    try {
      const deptId = typeof req.query.deptId === 'string' ? req.query.deptId : undefined;
      res.json({ majors: await appDb.campusStore.listMajors(req.authUser!.tenantId, deptId) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '读取专业列表失败' });
    }
  });

  router.post('/admin/campus/org/majors', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    try {
      const major = await appDb.campusStore.upsertMajor(
        admin.tenantId,
        (req.body || {}) as { deptId: string; code: string; name: string; degreeLevel?: string }
      );
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        deptId: major.deptId,
        majorId: major.id,
        actorName: admin.displayName,
        action: 'org_major_upsert',
        targetType: 'org_major',
        targetId: major.id,
        summary: `新增/更新专业：${major.name}（${major.code} · ${major.degreeLevel}）`
      });
      res.status(201).json({ major });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存专业失败' });
    }
  });

  router.delete('/admin/campus/org/majors/:id', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const majorId = req.params.id;
    const major = appDb.db
      .prepare('SELECT id, dept_id, code, name, degree_level FROM org_majors WHERE id = ? AND tenant_id = ? LIMIT 1')
      .get(majorId, admin.tenantId) as
      | { id: string; dept_id: string; code: string; name: string; degree_level: string }
      | undefined;

    const memberCount = Number(
      (
        appDb.db
          .prepare('SELECT COUNT(*) AS cnt FROM org_group_members WHERE tenant_id = ? AND major_id = ?')
          .get(admin.tenantId, majorId) as { cnt?: number } | undefined
      )?.cnt ?? 0
    );
    if (memberCount > 0) {
      const majorLabel = major ? `「${major.name}」` : `（${majorId}）`;
      res.status(409).json({
        error: `无法删除专业${majorLabel}：当前仍关联 ${memberCount} 条成员归属记录，请先解除或迁移关联成员后再删除`,
        code: 'MAJOR_IN_USE',
        memberCount
      });
      return;
    }
    if (!major) {
      res.status(404).json({ error: '未找到该专业' });
      return;
    }

    try {
      await appDb.campusStore.deleteMajor(admin.tenantId, majorId);
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        deptId: major.dept_id,
        majorId: major.id,
        actorName: admin.displayName,
        action: 'org_major_delete',
        targetType: 'org_major',
        targetId: major.id,
        summary: `删除专业：${major.name}（${major.code} · ${major.degree_level}）`
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '删除专业失败' });
    }
  });

  router.get('/admin/campus/org/members', async (req: AuthedRequest, res) => {
    try {
      res.json({
        members: await appDb.campusStore.listOrgMembers(req.authUser!.tenantId, {
          deptId: typeof req.query.deptId === 'string' ? req.query.deptId : undefined,
          majorId: typeof req.query.majorId === 'string' ? req.query.majorId : undefined
        })
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '读取组织成员失败' });
    }
  });

  router.post('/admin/campus/org/members', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    try {
      const member = await appDb.campusStore.upsertOrgMember(
        admin.tenantId,
        (req.body || {}) as { userId: string; deptId?: string | null; majorId?: string | null; orgRole?: string }
      );
      const userRow = appDb.db
        .prepare('SELECT username, display_name FROM users WHERE id = ? AND tenant_id = ? LIMIT 1')
        .get(member.userId, admin.tenantId) as { username?: string; display_name?: string } | undefined;
      const memberLabel = userRow?.display_name
        ? `${userRow.display_name}（${userRow.username || member.userId}）`
        : member.userId;
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        deptId: member.deptId ?? null,
        majorId: member.majorId ?? null,
        actorName: admin.displayName,
        action: 'org_member_upsert',
        targetType: 'org_member',
        targetId: member.id,
        summary: `配置成员组织归属：${memberLabel}（角色 ${member.orgRole}，院系 ${member.deptId || '未指定'}，专业 ${member.majorId || '未指定'}）`,
        meta: {
          memberUserId: member.userId,
          deptId: member.deptId ?? null,
          majorId: member.majorId ?? null,
          orgRole: member.orgRole
        }
      });
      res.status(201).json({ member });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存成员归属失败' });
    }
  });

  router.delete('/admin/campus/org/members/:id', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const memberId = req.params.id;
    const member = appDb.db
      .prepare(
        `SELECT gm.id, gm.user_id, gm.dept_id, gm.major_id, gm.org_role,
                u.username, u.display_name
         FROM org_group_members gm
         LEFT JOIN users u ON u.id = gm.user_id
         WHERE gm.id = ? AND gm.tenant_id = ?
         LIMIT 1`
      )
      .get(memberId, admin.tenantId) as
      | {
          id: string;
          user_id: string;
          dept_id: string | null;
          major_id: string | null;
          org_role: string;
          username?: string | null;
          display_name?: string | null;
        }
      | undefined;
    if (!member) {
      res.status(404).json({ error: '未找到该成员归属记录' });
      return;
    }
    try {
      await appDb.campusStore.deleteOrgMember(admin.tenantId, memberId);
      const memberLabel = member.display_name
        ? `${member.display_name}（${member.username || member.user_id}）`
        : member.user_id;
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        deptId: member.dept_id ?? null,
        majorId: member.major_id ?? null,
        actorName: admin.displayName,
        action: 'org_member_delete',
        targetType: 'org_member',
        targetId: member.id,
        summary: `移除成员组织归属：${memberLabel}（角色 ${member.org_role}，院系 ${member.dept_id || '未指定'}，专业 ${member.major_id || '未指定'}）`,
        meta: {
          memberUserId: member.user_id,
          deptId: member.dept_id ?? null,
          majorId: member.major_id ?? null,
          orgRole: member.org_role
        }
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '移除成员归属失败' });
    }
  });

  // Token quota policies & consumption ledger
  router.get('/admin/campus/quotas', async (req: AuthedRequest, res) => {
    try {
      res.json({ policies: await appDb.campusStore.listQuotaPolicies(req.authUser!.tenantId) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '读取额度策略失败' });
    }
  });

  router.put('/admin/campus/quotas', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    try {
      const policy = await appDb.campusStore.upsertQuotaPolicy(
        admin.tenantId,
        admin.displayName,
        (req.body || {}) as UpsertTokenQuotaPolicyRequest
      );
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        actorName: admin.displayName,
        action: 'quota_policy_upsert',
        targetType: 'token_quota',
        targetId: policy.id,
        summary: `配置额度策略：${policy.scopeType}/${policy.scopeId}（${policy.period} 上限 ${policy.tokenLimit.toLocaleString()} Tokens）`
      });
      res.json({ policy });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存额度策略失败' });
    }
  });

  router.delete('/admin/campus/quotas/:id', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const policyId = req.params.id;
    const policy = appDb.db
      .prepare(
        'SELECT id, scope_type, scope_id, period, token_limit FROM token_quota_policies WHERE id = ? AND tenant_id = ? LIMIT 1'
      )
      .get(policyId, admin.tenantId) as
      | { id: string; scope_type: string; scope_id: string; period: string; token_limit: number }
      | undefined;
    if (!policy) {
      res.status(404).json({ error: '未找到该额度策略' });
      return;
    }
    try {
      await appDb.campusStore.deleteQuotaPolicy(admin.tenantId, policyId);
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        actorName: admin.displayName,
        action: 'quota_policy_delete',
        targetType: 'token_quota',
        targetId: policy.id,
        summary: `删除额度策略：${policy.scope_type}/${policy.scope_id}（${policy.period} 上限 ${Number(policy.token_limit ?? 0).toLocaleString()} Tokens）`
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '删除额度策略失败' });
    }
  });

  router.get('/admin/campus/ledger', async (req: AuthedRequest, res) => {
    try {
      const rawLimit = Number(req.query.limit ?? 80);
      const items = await appDb.campusStore.listTokenUsageLedger(req.authUser!.tenantId, {
        deptId: typeof req.query.deptId === 'string' ? req.query.deptId : undefined,
        userId: typeof req.query.userId === 'string' ? req.query.userId : undefined,
        limit: Number.isFinite(rawLimit) ? rawLimit : 80
      });
      res.json({ ledger: items });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '读取用量账本失败' });
    }
  });

  // Unified campus resource distribution
  router.get('/admin/campus/resources/distribute', async (req: AuthedRequest, res) => {
    try {
      const rt = typeof req.query.resourceType === 'string' ? (req.query.resourceType as CampusResourceType) : undefined;
      res.json({ grants: await appDb.campusStore.listResourceGrants(req.authUser!.tenantId, rt) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '读取资源分发配置失败' });
    }
  });

  router.post('/admin/campus/resources/distribute', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    try {
      const grant = await appDb.campusStore.upsertResourceGrant(
        admin.tenantId,
        admin.displayName,
        (req.body || {}) as UpsertCampusResourceGrantRequest
      );
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        actorName: admin.displayName,
        action: 'resource_distribute',
        targetType: grant.resourceType,
        targetId: grant.resourceId,
        summary: `分发${grant.resourceType}「${grant.resourceName}」至 ${grant.scopeType}/${grant.scopeId}`
      });
      res.status(201).json({ grant });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存资源分发配置失败' });
    }
  });

  router.delete('/admin/campus/resources/distribute/:id', async (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const grantId = req.params.id;
    const grant = appDb.db
      .prepare(
        'SELECT id, resource_type, resource_id, resource_name, scope_type, scope_id FROM campus_resource_grants WHERE id = ? AND tenant_id = ? LIMIT 1'
      )
      .get(grantId, admin.tenantId) as
      | {
          id: string;
          resource_type: string;
          resource_id: string;
          resource_name: string;
          scope_type: string;
          scope_id: string;
        }
      | undefined;
    if (!grant) {
      res.status(404).json({ error: '未找到该资产分发授权' });
      return;
    }
    try {
      await appDb.campusStore.deleteResourceGrant(admin.tenantId, grantId);
      recordAiAuditLog(appDb, {
        tenantId: admin.tenantId,
        userId: admin.id,
        actorName: admin.displayName,
        action: 'resource_distribute_delete',
        targetType: grant.resource_type,
        targetId: grant.resource_id,
        summary: `撤销资产分发：${grant.resource_type}「${grant.resource_name}」（${grant.scope_type}/${grant.scope_id}）`
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '撤销资产分发失败' });
    }
  });

  // MySQL pool health, primary bootstrap state, mirror queue metrics & optional SQLite <-> MySQL reconciliation
  router.get('/admin/campus/db-health', async (req: AuthedRequest, res) => {
    const doReconcile = req.query.reconcile === '1' || req.query.reconcile === 'true';
    const doRepair = req.query.repair === '1' || req.query.repair === 'true';
    const mysqlHealth = appDb.mysqlPool ? appDb.mysqlPool.getHealthSnapshot() : null;
    const primaryBootstrap = appDb.getPrimaryBootstrapReport();
    if (!doReconcile || !appDb.mysqlRepo || !appDb.mysqlPool?.ready) {
      res.json({
        dbDriver: appDb.dbDriver,
        dbMode: appDb.dbMode,
        primaryAuthoritative: Boolean(appDb.campusStore.isMysqlPrimaryActive()),
        primaryBootstrap,
        mysql: mysqlHealth,
        reconciliation: null
      });
      return;
    }
    try {
      await appDb.mysqlPool.flushMirrorQueue(2_000);
      const reconciliation = await appDb.mysqlRepo.reconcileWithSqlite(appDb.db, {
        repairMissingInMysql: doRepair
      });
      res.json({
        dbDriver: appDb.dbDriver,
        dbMode: appDb.dbMode,
        primaryAuthoritative: Boolean(appDb.campusStore.isMysqlPrimaryActive()),
        primaryBootstrap,
        mysql: appDb.mysqlPool.getHealthSnapshot(),
        reconciliation
      });
    } catch (err) {
      res.status(500).json({
        dbDriver: appDb.dbDriver,
        dbMode: appDb.dbMode,
        primaryAuthoritative: Boolean(appDb.campusStore.isMysqlPrimaryActive()),
        primaryBootstrap,
        mysql: appDb.mysqlPool.getHealthSnapshot(),
        error: err instanceof Error ? err.message : '数据对账检查失败'
      });
    }
  });

  // AI audit & campus-wide task monitoring
  router.get('/admin/campus/audit', async (req: AuthedRequest, res) => {
    try {
      const rawLimit = Number(req.query.limit ?? 100);
      const audits = await appDb.campusStore.listAuditLogs(req.authUser!.tenantId, {
        action: typeof req.query.action === 'string' ? req.query.action : undefined,
        deptId: typeof req.query.deptId === 'string' ? req.query.deptId : undefined,
        limit: Number.isFinite(rawLimit) ? rawLimit : 100
      });
      res.json({ audits });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '读取审计日志失败' });
    }
  });

  router.get('/admin/campus/tasks', (req: AuthedRequest, res) => {
    const rawLimit = Number(req.query.limit ?? 80);
    const tasks = taskService.listTasks(req.authUser!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      deptId: typeof req.query.deptId === 'string' ? req.query.deptId : undefined,
      majorId: typeof req.query.majorId === 'string' ? req.query.majorId : undefined,
      limit: Number.isFinite(rawLimit) ? rawLimit : 80,
      allTenant: true
    });
    res.json({ tasks });
  });

  // v0.20: Independent Harness Observability & Live Policy Control
  router.get('/admin/campus/harness-metrics', (req: AuthedRequest, res) => {
    const rawDays = Number(req.query.days ?? 30);
    const summary = getHarnessObservabilitySummary(
      appDb,
      req.authUser!.tenantId,
      Number.isFinite(rawDays) ? rawDays : 30
    );
    res.json(summary);
  });

  router.get('/admin/campus/harness-policy', (req: AuthedRequest, res) => {
    res.json({ policy: getTenantHarnessPolicy(appDb, req.authUser!.tenantId) });
  });

  router.put('/admin/campus/harness-policy', (req: AuthedRequest, res) => {
    const admin = req.authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const updated = saveTenantHarnessPolicy(appDb, admin.tenantId, {
      prefixCacheOptimization:
        typeof body.prefixCacheOptimization === 'boolean' ? body.prefixCacheOptimization : undefined,
      toolPruneEnabled: typeof body.toolPruneEnabled === 'boolean' ? body.toolPruneEnabled : undefined,
      toolPruneKeepRecent:
        typeof body.toolPruneKeepRecent === 'number' ? body.toolPruneKeepRecent : undefined,
      toolPruneMaxChars: typeof body.toolPruneMaxChars === 'number' ? body.toolPruneMaxChars : undefined,
      contextCompactTriggerChars:
        typeof body.contextCompactTriggerChars === 'number' ? body.contextCompactTriggerChars : undefined,
      maxTurnsDefault: typeof body.maxTurnsDefault === 'number' ? body.maxTurnsDefault : undefined
    });
    recordAiAuditLog(appDb, {
      tenantId: admin.tenantId,
      userId: admin.id,
      actorName: admin.displayName,
      action: 'harness_policy_update',
      targetType: 'harness',
      targetId: admin.tenantId,
      summary: `更新 Harness 运行策略（缓存保活=${updated.prefixCacheOptimization ? '开' : '关'}，旧工具裁剪=${updated.toolPruneEnabled ? '开' : '关'}，保留最近${updated.toolPruneKeepRecent}轮）`
    });
    res.json({ policy: updated });
  });

  return router;
}
