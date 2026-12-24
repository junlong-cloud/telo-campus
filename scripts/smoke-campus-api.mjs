#!/usr/bin/env node
/**
 * Telo-Campus 若依/高校业务系统全链路联调冒烟脚本（3 分钟验通）
 * 用法：
 *   1. 启动服务：TELO_CAMPUS_SERVICE_KEY=demo-key TELO_CAMPUS_SSO_SECRET=demo-secret npm run start
 *   2. 运行联调：TELO_BASE_URL=http://127.0.0.1:3100 TELO_CAMPUS_SERVICE_KEY=demo-key TELO_CAMPUS_SSO_SECRET=demo-secret npm run smoke:campus
 */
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

async function main() {
  // 1. 健康检查
  const health = await (await fetch(`${baseUrl}/api/health`)).json();
  console.log('1) /api/health =>', { edition: health.edition, version: health.version, dbDriver: health.dbDriver, mysqlReady: health.mysqlReady });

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
  const me = await (await fetch(`${baseUrl}/api/auth/me`, { headers: teacherHeaders })).json();
  console.log('2) 若依头自动开通账号 =>', { userId: me.user?.id, deptId: me.user?.deptId, majorId: me.user?.majorId });

  // 3. 创建专业共享项目
  const projRes = await (
    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({
        name: '280402 服装工程技术人培联调空间',
        description: 'smoke-campus-api 自动创建',
        visibility: 'major_shared'
      })
    })
  ).json();
  console.log('3) 创建专业共享空间 =>', { projectId: projRes.project?.id, visibility: projRes.project?.visibility });

  // 4. 提交任务级开放 API
  const taskRes = await (
    await fetch(`${baseUrl}/api/v1/tasks`, {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({
        title: '联调测试任务',
        prompt: '请列出 280402 服装工程技术第 1 批调研附件的三份核心清单名称。',
        projectId: projRes.project?.id,
        skillSlug: 'campus-bk-research',
        modelTier: 'fast',
        inputContext: { majorCode: '280402', degreeLevel: '职业本科' }
      })
    })
  ).json();
  console.log('4) 提交 /api/v1/tasks =>', { taskId: taskRes.task?.taskId, status: taskRes.task?.status });

  // 5. 生成若依「系统管理」iframe 免登嵌入链接
  const adminToken = signCampusToken(
    { sub: 'admin', username: 'admin', displayName: '教务处管理员', role: 'admin' },
    ssoSecret
  );
  console.log('5) 若依系统管理免登嵌入链接 =>');
  console.log(`   ${baseUrl}/?embed=campus-admin&campusToken=${adminToken}`);
}

main().catch((err) => {
  console.error('联调失败：', err);
  process.exit(1);
});
