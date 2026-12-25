#!/usr/bin/env node
/**
 * Telo-Campus 若依/高校业务系统全链路联调冒烟脚本（3 分钟验通）
 * 用法：
 *   1. 启动服务：TELO_CAMPUS_SERVICE_KEY=smoke_service_key_32chars_000001 TELO_CAMPUS_SSO_SECRET=smoke_sso_secret_32chars_000002 npm run start
 *   2. 运行联调：TELO_BASE_URL=http://127.0.0.1:3100 TELO_CAMPUS_SERVICE_KEY=smoke_service_key_32chars_000001 TELO_CAMPUS_SSO_SECRET=smoke_sso_secret_32chars_000002 npm run smoke:campus
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const baseUrl = (process.env.TELO_BASE_URL || 'http://127.0.0.1:3100').replace(/\/+$/, '');
const serviceKey = process.env.TELO_CAMPUS_SERVICE_KEY || '';
const ssoSecret = process.env.TELO_CAMPUS_SSO_SECRET || serviceKey;

if (!serviceKey) {
  console.error('请先设置环境变量 TELO_CAMPUS_SERVICE_KEY（需与服务端一致）');
  process.exit(1);
}

function signCampusToken(payload, secret) {
  const encoded = Buffer.from(
    JSON.stringify({
      ...payload,
      jti: payload.jti || crypto.randomUUID(),
      exp: Math.floor(Date.now() / 1000) + 3600
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `campus.${encoded}.${sig}`;
}

async function fetchJson(url, init, expectedStatus) {
  const res = await fetch(url, init);
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = { raw };
  }
  const okStatus = expectedStatus ? res.status === expectedStatus : res.ok;
  if (!okStatus) {
    throw new Error(`HTTP ${res.status} on ${init?.method || 'GET'} ${url}: ${raw.slice(0, 300)}`);
  }
  return { res, data };
}

async function main() {
  // 1. 健康检查
  const { data: health } = await fetchJson(`${baseUrl}/api/health`, undefined, 200);
  assert.equal(health.ok, true);
  assert.equal(health.edition, 'campus');
  console.log('1) /api/health =>', {
    edition: health.edition,
    version: health.version,
    dbDriver: health.dbDriver,
    mysqlReady: health.mysqlReady
  });

  // 2. 若依服务端头自动开户并同步院系/专业
  const teacherHeaders = {
    'Content-Type': 'application/json',
    'X-Campus-Service-Key': serviceKey,
    'X-Campus-User-Id': 'smoke_teacher_01',
    'X-Campus-Username': 'smoke_teacher_01',
    'X-Campus-Display-Name': encodeURIComponent('联调测试教师'),
    'X-Campus-Role': 'teacher',
    'X-Campus-Dept-Code': 'D01',
    'X-Campus-Dept-Name': encodeURIComponent('服装与纺织学院'),
    'X-Campus-Major-Code': '280402',
    'X-Campus-Major-Name': encodeURIComponent('服装工程技术')
  };
  const { data: me } = await fetchJson(`${baseUrl}/api/auth/me`, { headers: teacherHeaders }, 200);
  assert.ok(me.user?.id, '若依头自动开户应返回 user.id');
  assert.ok(me.user?.deptId, '若依头自动同步应返回 user.deptId');
  assert.ok(me.user?.majorId, '若依头自动同步应返回 user.majorId');
  console.log('2) 若依头自动开通账号 =>', {
    userId: me.user.id,
    deptId: me.user.deptId,
    majorId: me.user.majorId
  });

  // 3. 创建专业共享项目
  const { data: projRes } = await fetchJson(
    `${baseUrl}/api/projects`,
    {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({
        name: '280402 服装工程技术人培联调空间',
        description: 'smoke-campus-api 自动创建',
        visibility: 'major_shared'
      })
    },
    201
  );
  assert.ok(projRes.project?.id, '创建专业共享空间应返回 project.id');
  assert.equal(projRes.project.visibility, 'major_shared');
  console.log('3) 创建专业共享空间 =>', {
    projectId: projRes.project.id,
    visibility: projRes.project.visibility
  });

  // 4. 提交任务级开放 API 并验证查询接口
  const { data: taskRes } = await fetchJson(
    `${baseUrl}/api/v1/tasks`,
    {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({
        title: '联调测试任务',
        prompt: '请列出 280402 服装工程技术第 1 批调研附件的三份核心清单名称。',
        projectId: projRes.project.id,
        skillSlug: 'campus-bk-research',
        modelTier: 'fast',
        inputContext: { majorCode: '280402', degreeLevel: '职业本科' }
      })
    },
    202
  );
  assert.ok(taskRes.task?.taskId, '提交任务应返回 taskId');
  const { data: taskDetail } = await fetchJson(
    `${baseUrl}/api/v1/tasks/${encodeURIComponent(taskRes.task.taskId)}`,
    { headers: teacherHeaders },
    200
  );
  assert.equal(taskDetail.task?.taskId, taskRes.task.taskId);
  // 查询完成后立即取消冒烟任务，防止配置真实模型密钥时后台消耗 Token 与遗留运行任务
  const { data: cancelledRes } = await fetchJson(
    `${baseUrl}/api/v1/tasks/${encodeURIComponent(taskRes.task.taskId)}/cancel`,
    { method: 'POST', headers: teacherHeaders, body: '{}' },
    200
  );
  assert.equal(cancelledRes.task?.status, 'cancelled');
  console.log('4) 提交、查询并取消清理 /api/v1/tasks =>', {
    taskId: taskDetail.task.taskId,
    initialStatus: taskDetail.task.status,
    cleanedStatus: cancelledRes.task.status
  });

  // 5. 验证普通教师无权访问 /api/admin/campus/db-health（必须返回 403）
  await fetchJson(`${baseUrl}/api/admin/campus/db-health`, { headers: teacherHeaders }, 403);
  console.log('5) 权限隔离自检 => 普通教师访问 /api/admin/campus/db-health 已按预期拦截 (403)');

  // 6. 验证若依「系统管理」iframe 免登令牌单次换票、二次重放拦截与校级治理总览
  const adminToken = signCampusToken(
    { sub: 'admin', username: 'admin', displayName: '教务处管理员', role: 'admin' },
    ssoSecret
  );
  const { res: exchangeRes, data: exchangeData } = await fetchJson(
    `${baseUrl}/api/auth/campus-sso/exchange`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: adminToken })
    },
    200
  );
  assert.equal(exchangeData.user?.role, 'admin');
  const setCookie = exchangeRes.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0] || '';
  assert.ok(cookiePair.includes('='), 'SSO 换票应下发 HttpOnly 会话 Cookie');

  // 单次消费防重放校验：同一 campusToken 二次换票与 Authorization: Bearer 复用均必须返回 401
  await fetchJson(
    `${baseUrl}/api/auth/campus-sso/exchange`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: adminToken })
    },
    401
  );
  await fetchJson(
    `${baseUrl}/api/v1/tasks`,
    {
      headers: { Authorization: `Bearer ${adminToken}` }
    },
    401
  );

  const { data: overview } = await fetchJson(
    `${baseUrl}/api/admin/campus/overview`,
    { headers: { Cookie: cookiePair } },
    200
  );
  assert.ok(overview.kpis.totalDepartments >= 1, '校级总览应反映已同步的院系');
  console.log('6) 若依 SSO 单次换票、防重放与校级治理总览 =>', {
    adminUser: exchangeData.user.username,
    replayBlocked: true,
    totalDepartments: overview.kpis.totalDepartments,
    totalMajors: overview.kpis.totalMajors,
    totalTasks: overview.kpis.totalTasks
  });

  // 7. 验证管理员调用 GET /api/admin/campus/db-health（含 ?reconcile=1）返回完整快照
  const { data: dbHealth } = await fetchJson(
    `${baseUrl}/api/admin/campus/db-health`,
    { headers: { Cookie: cookiePair } },
    200
  );
  assert.equal(dbHealth.dbDriver, health.dbDriver, 'db-health 返回的 dbDriver 应与 /api/health 一致');
  assert.ok('mysql' in dbHealth && 'reconciliation' in dbHealth, 'db-health 必须返回 mysql 与 reconciliation 字段');
  if (dbHealth.dbDriver === 'mysql') {
    assert.ok(dbHealth.mysql && typeof dbHealth.mysql.ready === 'boolean', 'MySQL 模式应返回连接池健康快照');
  }
  const { data: dbHealthReconcile } = await fetchJson(
    `${baseUrl}/api/admin/campus/db-health?reconcile=1`,
    { headers: { Cookie: cookiePair } },
    200
  );
  assert.equal(dbHealthReconcile.dbDriver, health.dbDriver);
  assert.ok('mysql' in dbHealthReconcile && 'reconciliation' in dbHealthReconcile);
  if (dbHealthReconcile.dbDriver === 'mysql' && dbHealthReconcile.mysql?.ready) {
    assert.ok(dbHealthReconcile.reconciliation, 'MySQL 模式 ?reconcile=1 必须返回 reconciliation 结果');
    assert.equal(
      dbHealthReconcile.reconciliation.inSync,
      true,
      'SQLite 与 MySQL 18 表对账必须完全一致（inSync === true）'
    );
  }
  console.log('7) 管理员 /api/admin/campus/db-health(?reconcile=1) 健康快照 =>', {
    dbDriver: dbHealthReconcile.dbDriver,
    mysqlReady: dbHealthReconcile.mysql ? dbHealthReconcile.mysql.ready : null,
    tableCount: dbHealthReconcile.mysql ? dbHealthReconcile.mysql.tableCount : null,
    reconciliationChecked: Boolean(dbHealthReconcile.reconciliation),
    inSync: dbHealthReconcile.reconciliation ? dbHealthReconcile.reconciliation.inSync : null
  });

  // 8. 签发一枚全新的未使用一次性令牌供人工粘贴到浏览器或若依 iframe 菜单验证
  const freshEmbedToken = signCampusToken(
    { sub: 'admin', username: 'admin', displayName: '教务处管理员', role: 'admin' },
    ssoSecret
  );
  console.log('8) 若依系统管理免登嵌入链接（全新一次性令牌，换票后自动失效并从地址栏剥离）=>');
  console.log(`   ${baseUrl}/?embed=campus-admin&campusToken=${freshEmbedToken}`);
  console.log('\n[SMOKE PASS] Telo-Campus 若依全链路冒烟校验全部通过。');
}

main().catch((err) => {
  console.error('[SMOKE FAIL] 联调失败：', err);
  process.exit(1);
});
