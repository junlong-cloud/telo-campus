#!/usr/bin/env node
/**
 * Telo-Campus 若依/高校业务系统全链路联调冒烟脚本（3 分钟验通）
 * 用法：
 *   1. 启动服务：TELO_CAMPUS_SERVICE_KEY=demo-key TELO_CAMPUS_SSO_SECRET=demo-secret npm run start
 *   2. 运行联调：TELO_BASE_URL=http://127.0.0.1:3100 TELO_CAMPUS_SERVICE_KEY=demo-key TELO_CAMPUS_SSO_SECRET=demo-secret npm run smoke:campus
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
    JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + 3600 }),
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
  console.log('4) 提交与查询 /api/v1/tasks =>', {
    taskId: taskDetail.task.taskId,
    status: taskDetail.task.status,
    currentPhase: taskDetail.task.currentPhase
  });

  // 5. 验证若依「系统管理」iframe 免登令牌换取会话 Cookie 并拉取校级治理总览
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
  const { data: overview } = await fetchJson(
    `${baseUrl}/api/admin/campus/overview`,
    { headers: { Cookie: cookiePair } },
    200
  );
  assert.ok(overview.kpis.totalDepartments >= 1, '校级总览应反映已同步的院系');
  console.log('5) 若依 SSO 换票与校级治理总览 =>', {
    adminUser: exchangeData.user.username,
    totalDepartments: overview.kpis.totalDepartments,
    totalMajors: overview.kpis.totalMajors,
    totalTasks: overview.kpis.totalTasks
  });
  console.log('6) 若依系统管理免登嵌入链接 =>');
  console.log(`   ${baseUrl}/?embed=campus-admin&campusToken=${adminToken}`);
  console.log('\n[SMOKE PASS] Telo-Campus 若依全链路冒烟校验全部通过。');
}

main().catch((err) => {
  console.error('[SMOKE FAIL] 联调失败：', err);
  process.exit(1);
});
