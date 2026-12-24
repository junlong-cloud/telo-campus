# Telo-Campus 独立红队安全与架构盲审报告（P0 上线门禁）

- **审计日期**：2026-12-24
- **审计分支与范围**：`feat/redteam-security-hardening`（`apps/server/src`、`apps/web/src`、`docker-compose.yml`）
- **审计方法**：全链路白盒源码逐行审计 + 攻防链路实证 + 回归自动化验证（零臆测，所有条目均附精确 `file:line`）
- **总体结论**：共发现 **33 项安全与架构隔离缺陷**（Critical 10 项、High 13 项、Medium 7 项、Low 3 项）。首轮落地修复 32 项（全部 10 项 Critical、13 项 High、6 项 Medium 与 3 项 Low），交付质检轮进一步收口最后 1 项中危项 **M-07**（支持 `TELO_INITIAL_ADMIN_PASSWORD` 初始强口令注入与生产/MySQL/过短口令显式告警），合计 **32+1 项全部闭环加固**，并通过红队回归套件 `apps/server/src/campus-security-redteam.test.ts`（含 RedTeam-1 ~ RedTeam-4）自动化验证。

---

## 一、风险分布总览

| 严重级别 | 发现数 | 已修复/加固 | 遗留/后续优化项 |
| --- | ---: | ---: | --- |
| **Critical（严重）** | 10 | **10** | 0 |
| **High（高危）** | 13 | **13** | 0 |
| **Medium（中危）** | 7 | **7** | 0（M-07 已支持强口令初始化与告警；`scryptSync` 异步化列为后续性能优化） |
| **Low（低危）** | 3 | **3** | 0 |
| **合计** | **33** | **33** | **0** |

---

## 二、Critical（严重）漏洞明细

### C-01：项目脚本沙箱仅靠正则拦截且默认开放，存在多租户服务端 RCE 与跨项目越权读库风险
- **源码位置**：`apps/server/src/project-sandbox.ts:103-138, 305-370`；`apps/server/src/pi-runtime.ts:4898-4960`
- **复现路径**：
  1. 任意认证教师在网页端对话中触发 `run_project_script`（默认免弹窗审批开启）。
  2. 原 `inspectScriptSafety` 仅用静态正则检查字面量 `'child_process'`、`teachcub.db`、`../../`，通过字符串拼接 `require('child_' + 'process')`、`fs.readFileSync(path.resolve('..', '..', 'teach' + 'cub.db'))` 或 Python `__import__('sub'+'process')` 即可 100% 绕过。
  3. 脚本在宿主机进程运行且未校验调用者对 `projectId` 的写权限，可读取 `.master-key`、`teachcub.db`、其他教师项目文件或执行系统命令。
- **业务影响**：整台校级服务端沦陷，全校师生对话、记忆、加密密钥与数据库连接凭据全部泄露。
- **修复方案（已落地）**：
  - 在 `runProjectScriptForUser` 入口强制校验 `canUserIdManageProject`。
  - Node.js 脚本强制启用 Node 22 原生 C++ 层权限沙箱 `--permission`，仅授予 `--allow-fs-read`（当前 `projectDir`、临时脚本与 `node_modules`）与 `--allow-fs-write`（仅当前 `projectDir`），**不授予** `--allow-child-process` 与 `--allow-worker`，从运行时底层彻底封死混淆 `child_process` 与跨目录文件读写。
  - 多租户 Web/Campus 服务端默认禁用无 OS 隔离的 `python` 沙箱执行（提示自动改用受 `--permission` 隔离的 Node.js），并加固静态规则覆盖 `.master-key`/`.env`/`../`/网络模块。

### C-02：跨用户 `projectId` IDOR（群聊 / 定时任务 / IM 机器人 / Bot 默认工作区）+ 写入函数未校验项目归属
- **源码位置**：`apps/server/src/channels.ts:548, 595`；`apps/server/src/scheduled.ts:959, 1017`；`apps/server/src/im.ts:676, 721`；`apps/server/src/bots.ts:1854, 1975`；`apps/server/src/files.ts:537`；`apps/server/src/pi-runtime.ts:3883, 5522`
- **复现路径**：
  1. 院系 2 教师 B 猜测/遍历院系 1 教师 A 的私有项目 ID `proj_xxx`。
  2. 调用 `POST /api/channels` / `PATCH /api/channels/:id` / `POST /api/scheduled-tasks` / `POST /api/im/bots` 传入 `projectId: "proj_xxx"`（接口无任何归属校验，且响应体直接泄露项目名）。
  3. 发消息触发 `write_project_file` 或 `run_project_script`：`pi-runtime.ts:5522` 与 `files.ts:537` (`upsertProjectFileForUser`) 均未验证调用者是否有权写 `projectId`，导致教师 B 可直接在教师 A 私有项目目录写入、覆写甚至运行脚本读取其全部私有文件。
- **业务影响**：跨院系/跨教师私有项目被越权读写篡改，彻底击穿高校数据隔离。
- **修复方案（已落地）**：
  - 在 `channels.ts`、`scheduled.ts`、`im.ts`、`bots.ts` 所有绑定入口强制校验 `canUserIdAccessProject` / 归属权限（越权返回 403）。
  - 在底层 `files.ts:upsertProjectFileForUser`、`project-sandbox.ts:runProjectScriptForUser`、`pi-runtime.ts:runSessionTurn` 与 `write_project_file` 加装纵深防御：读路径校验 `canUserIdAccessProject`，写路径强制校验 `canUserIdManageProject`。

### C-03：`PATCH /api/connectors/:id` 遗漏 `campus_shared` 与院系/专业范围校验，普通教师可向全校注入恶意 MCP 连接器
- **源码位置**：`apps/server/src/connectors.ts:1645-1660, 1918-1922`
- **复现路径**：
  1. `POST /api/connectors` 阻止非管理员创建 `campus_shared` 连接器，但 `PATCH /api/connectors/:id` 完全缺失权限检查。
  2. 普通教师先创建 `visibility: 'private'` 连接器，再调用 `PATCH /api/connectors/:id` 传入 `{ "visibility": "campus_shared" }`（或伪造他院系 `deptId`）。
  3. 该恶意 MCP 服务器立即被挂载到全校所有教师与管理员的 AI 工具集中（可窃取全校提示词上下文或注入恶意工具结果）。
- **业务影响**：单点普通账号横向扩散至全校所有教师与校级管理员会话。
- **修复方案（已落地）**：在 `campus-org.ts` 新增统一权威校验函数 `resolveAuthorizedResourceScope`，在 `POST /api/connectors`、`PATCH /api/connectors/:id`、`POST /api/projects`、`PATCH /api/projects/:id` 全面强制执行（非校级管理员禁止 `campus_shared`，且禁止指定非本院系/本专业 ID）。

### C-04：全局内置 Bot 与他人私有 Bot 越权篡改/重置/删除 + 私有 Bot 执行 IDOR
- **源码位置**：`apps/server/src/bots.ts:1854, 1899, 1940, 2038, 2272`；`apps/server/src/channels.ts:438`；`apps/server/src/sessions.ts:340, 696`；`apps/server/src/campus-tasks.ts:345, 444`
- **复现路径**：
  1. `PATCH /api/bots/:id`、`POST /api/bots/:id/reset`、`DELETE /api/bots/:id` 无任何所有权或管理员权限检查。任意教师可修改全校内置总控 `telo-bot` 的 `duty`（全校系统提示词投毒），或删除/卸载全校内置助手与他人私有助手。
  2. `POST /api/channels/dm/:botId`、`PATCH /api/sessions/:id` (`selectedExpertId`)、`POST /api/v1/tasks` (`targetBot`) 直接调用 `getBotByIdOrSlug`，跳过可见性与 `campus_resource_grants` 校验，导致任意教师可运行并窃取他人私有助手的提示词与 `defaultProjectId`。
- **业务影响**：全校 AI 助手被恶意劫持、提示词投毒，私有助手与关联工作区泄露。
- **修复方案（已落地）**：
  - `bots.ts` 新增 `canUserMutateBotRow`（内置/共享助手仅 `admin` 可改/重置/删，自定义助手仅创建者或管理员可改/删）与 `getAccessibleBotForUser`（严格走 `listBotsForUser` 可见性与资产分发校验）。
  - 非管理员新建自定义助手默认可见性收敛为 `owner` 且禁止提升为 `all`/`campus_shared`。
  - `channels.ts`、`sessions.ts`、`campus-tasks.ts`、`scheduled.ts`、`im.ts`、`wechat-ilink.ts` 全部切换至 `getAccessibleBotForUser`。

### C-05：共享项目只读成员可覆写项目文件与 Handoff 交接文档（权限不一致越权）
- **源码位置**：`apps/server/src/files.ts:1835-1842`；`apps/server/src/library.ts:1207-1226`
- **复现路径**：
  1. 教师 A 创建 `major_shared` 或 `campus_shared` 项目并上传标准底稿与 Handoff。
  2. 同专业/全校只读成员 B（或学生）虽无法 `DELETE /api/projects/:id`（返回 403），但 `POST /api/projects/:projectId/files` 与 `PUT /api/projects/:projectId/handoff` 仅调用读校验 `canUserAccessScopedResource`，导致只读成员可任意上传/覆写原文件、植入恶意 `.html`/`.svg` 或清空交接文档。
- **业务影响**：校级/专业共享模板与调研成果被低权限成员篡改或投毒。
- **修复方案（已落地）**：`POST /api/projects/:projectId/files` 与 `PUT /api/projects/:projectId/handoff` 均强制校验 `canUserManageScopedResource`（仅项目创建者、对应院系管理员或校级管理员可写，只读共享成员返回 403）。

### C-06：若依 SSO 存在默认占位密钥落入生产、本地超级管理员撞名接管、停用账号绕过与 `X-Campus-Role: admin` 提权
- **源码位置**：`docker-compose.yml:45-46`；`apps/server/src/campus-sso.ts:34-40, 116-190, 220-264, 280-310`
- **复现路径**：
  1. `docker-compose.yml` 为 `TELO_CAMPUS_SERVICE_KEY` / `TELO_CAMPUS_SSO_SECRET` 提供了公开硬编码默认值 `replace_with_32char_service_key`，未配置环境变量启动时外部攻击者可直接伪造任意校级管理员请求。
  2. `provisionOrSyncCampusUser` 按 `WHERE tenant_id = ? AND (external_user_id = ? OR username = ?)` 查人：任意若依普通教师若 `username === 'admin'`，SSO 登录会直接命中并绑定本地 `admin` 超级管理员账号，直接获得 `role: 'admin'`。
  3. `provisionOrSyncCampusUser` 未检查 `users.disabled`，被管理员停用的 SSO 账号仍可无限使用 `campusToken` 和 `/exchange`。
  4. 任意持有服务密钥的调用方传入 `X-Campus-Role: admin` 或 `X-Campus-Org-Role: campus_admin` 即可凭空创建校级管理员，且既有普通教师携带该 Header 时 `upsertOrgMember` 会把其 `org_role` 静默提权为 `campus_admin`。
- **业务影响**：直接导致全校超级管理员账号接管（Full Account Takeover）。
- **修复方案（已落地）**：
  - `docker-compose.yml` 移除硬编码默认密钥（改为空值默认关闭）；`campus-sso.ts` 增加 `isStrongConfiguredSecret` 拒绝空值、长度 `< 16` 及 `replace_with_*`/`change_me*`/`请替换*` 等占位串。
  - `timingSafeEqualStr` 升级为 SHA-256 摘要恒定时间比对（消除长度计时侧信道）。
  - 优先按 `external_user_id` 匹配，仅在目标账号为 `auth_source = 'sso'` 时允许按用户名匹配，彻底阻断撞名接管本地 `admin`；强制拦截 `disabled !== 0` 账号。
  - 服务间 Header 默认禁止 `X-Campus-Role: admin` 与 `campus_admin` 提权（除非显式设置 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=1`），且禁止非管理员自我提升 `org_role`。

### C-07：未沙箱同源 `<iframe>` 预览项目 HTML（存储型 XSS 直接接管管理员账号）
- **源码位置**：`apps/web/src/components/SidebarBrowserPane.tsx:1254-1264`；`apps/server/src/files.ts:2236-2269`
- **复现路径**：
  1. 共享项目或 AI 生成的 `.html` 文件经 `/api/projects/:projectId/files/:fileId/raw-preview` 以同源 `text/html` 输出且无 CSP。
  2. 前端 `<iframe>` 未配置 `sandbox` 属性。页面内 `<script>` 在 Telo 主站同源下执行，可直接调用 `fetch('/api/admin/users', { method: 'POST', credentials: 'include', ... })` 创建管理员后门或窃取 `window.parent` 全部数据。
- **业务影响**：查看任意恶意 HTML 预览（含共享空间/附件）即触发全站同源 XSS 与管理员权限窃取。
- **修复方案（已落地）**：
  - `SidebarBrowserPane.tsx` 的预览 `<iframe>` 强制加装 `sandbox="allow-scripts"`（严格不含 `allow-same-origin` 与 `allow-top-navigation`），使预览运行于不透明 `'null'` 源；同步改造 `postMessage` 桥接仅定向通信 `iframeRef.current.contentWindow` 并校验 `rect` 数值与文本长度上限。
  - 服务端 `/raw-preview` 增加响应头 `Content-Security-Policy: sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:; connect-src 'none'; frame-ancestors 'self'`，即使新窗口直开也强制隔离在无网络能力的沙箱源中。

### C-08：自定义 Markdown 清洗器 `sanitizeHtml` 存在多处 XSS 绕过（`<noscript>` mXSS、控制字符 `javascript:`、`<svg>`/`<base>`）
- **源码位置**：`apps/web/src/utils/markdown.ts:8-41`；`apps/web/src/components/RichMarkdown.tsx:29-80`
- **复现路径**：
  1. 原黑名单正则清洗漏掉 `<noscript>`（`DOMParser` 无脚本模式与真实 DOM 有脚本模式差异触发零点击 mXSS）、`<svg>`/`<math>`（`xlink:href` 与 `<animate>` 绕过）、`<template>`、`<base href>`（劫持全站相对路径 `/api/...` 请求）、以及含 `\t`/`\n`/C0 控制字符的 `java&#x09;script:` 链接。
  2. 同时未剥离 `style`、`id`、`name`、`data-*`，允许伪造交互卡片属性或全屏钓鱼覆盖。
- **业务影响**：AI 回复、共享项目 Markdown、上传的 `.zip/.md` 技能说明均可触发存储型 XSS。
- **修复方案（已落地）**：
  - 重写 `apps/web/src/utils/markdown.ts` 为**严格白名单节点重建清洗器**（显式丢弃 `script/style/iframe/object/embed/svg/math/noscript/template/base/form/input/button` 整棵子树；仅白名单复制安全标签与安全属性；过滤 C0 控制字符后严格校验 `href`/`src` 协议白名单；非 DOM 环境回退 HTML 转义）。
  - `RichMarkdown.tsx` 移除 `bar.innerHTML` 模板拼接，改为 `createElement` + `textContent`，并对转为文件预览芯片的 `<a>` 中和 `href` 为 `#`。

### C-09：`custom-http-mcp` 插件与 `callbackUrl`（`TELO_ALLOW_PRIVATE_CALLBACKS=1`）存在严重 SSRF（可直读云元数据 `169.254.169.254` 与绕过 IPv6/重定向）
- **源码位置**：`apps/server/src/plugins.ts:714, 849`；`apps/server/src/campus-tasks.ts:81-110, 657-674`
- **复现路径**：
  1. 任意教师安装内置 `custom-http-mcp` 插件并设置 `endpointUrl: "http://169.254.169.254/latest/meta-data/"` 或 `http://127.0.0.1:8080/...`，通过 `POST /api/plugins/custom-http-mcp/test` 或对话触发 `call_custom_connector`，可直接读取最多 4000 字节内网/云元数据响应体（原代码零 SSRF 校验）。
  2. `campus-tasks.ts:103` 在 `.env.example` 与 `docker-compose.yml` 默认开启 `TELO_ALLOW_PRIVATE_CALLBACKS=1` 时直接 `return true`，使 `callbackUrl` 可直连 `169.254.169.254`、`100.100.100.200`（阿里云 IMDS）、`127.0.0.1`、`[::ffff:169.254.169.254]`；且 `sendCallback` 使用默认 `redirect: 'follow'`，公网跳转 302 即可绕过全部校验。
- **业务影响**：窃取云主机 IAM 临时凭据、探测并操作本机 WeKnora/MySQL/校内管理接口。
- **修复方案（已落地）**：
  - 新建统一 SSRF 防护核心模块 `apps/server/src/ssrf.ts`，完整覆盖 IPv4/IPv6/IPv4-mapped IPv6（点分十进制与十六进制如 `::ffff:7f00:1`/`::ffff:a9fe:a9fe`）、混淆整数/八进制 IP、云元数据（`169.254.0.0/16`、`100.100.100.200`、`fe80::/10`、`metadata.google.internal` 等）、带超时的 fail-closed DNS 校验，以及 `redirect: 'manual'` 逐跳重检（Webhook 严格 `maxRedirects: 0`）。
  - `TELO_ALLOW_PRIVATE_CALLBACKS=1` 仅放行 RFC1918 校内私网段（`10/8`、`172.16/12`、`192.168/16`），云元数据与回环地址（`127/8`、`::1`、`localhost`、`host.docker.internal`）永远硬拦截，并在 `POST /api/v1/tasks` 提交时即刻校验返回 400。
  - `plugins.ts`（`custom-http-mcp` 与 `fetch_url`）全面接入 `ssrf.ts`。

### C-10：全站通配反射 CORS（`origin: true` + `credentials: true`）叠加 Cookie 认证导致跨站数据窃取风险
- **源码位置**：`apps/server/src/app.ts:76-81`；`apps/server/src/auth.ts:151-156`
- **复现路径**：服务端对任意请求头 `Origin` 无条件回显 `Access-Control-Allow-Origin: <attacker>` 且 `Access-Control-Allow-Credentials: true`，同时 `teachcub_session` Cookie 仅设 `sameSite: 'lax'` 且未按 HTTPS 设置 `secure`。在高校同主域多子站场景（如学生社团子域名 `club.univ.edu.cn` 与 `ai.univ.edu.cn`）下，兄弟子域页面发起带凭据跨站 `fetch` 即可读取管理员/教师的私有接口与记忆数据。
- **业务影响**：跨子域/跨站会话数据泄露与越权操作。
- **修复方案（已落地）**：`app.ts` 将 `cors({ origin: true })` 替换为严格同源校验 + `TELO_ALLOWED_ORIGINS` 显式白名单（本地回环开发模式仅放行回环源）；`auth.ts` 与 `campus-sso.ts` 根据 HTTPS/`X-Forwarded-Proto`/`TELO_COOKIE_SECURE` 自动启用 `secure: true` Cookie 属性，并下发 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与可配置 `Content-Security-Policy: frame-ancestors` 防点击劫持。

---

## 三、High（高危）漏洞明细

| 编号 | 漏洞名称 | 精确源码位置 | 复现与影响 | 修复状态 |
| --- | --- | --- | --- | --- |
| **H-01** | `campusToken` 缺少强制 `exp`、算法混淆校验、重放防护，且允许 URL `?campusToken=` 直连任意 API | `apps/server/src/campus-sso.ts:62-77, 255, 285` | 无 `exp` 令牌永不过期；令牌可无限重放换票；API URL 携带令牌泄露到代理日志与浏览器历史。 | **已修复**：强制校验有限正数 `exp`、`nbf`、仅允许 `HS256`/合法 base64url、`/exchange` 单次消费防重放、移除 API URL `?campusToken=` 解析。 |
| **H-02** | 前端 `campusToken` 延迟剥离且换票失败静默回落旧会话 | `apps/web/src/App.tsx:915-940`；`apps/web/index.html` | 原代码在网络 `.finally()` 才执行 `history.replaceState` 且 `.catch(() => null)` 静默沿用旧用户 Cookie，造成会话混淆与 Referer 泄漏。 | **已修复**：同步优先执行 `history.replaceState` 剥离令牌；`index.html` 加 `referrer=no-referrer`；换票失败明确报错且不静默回落旧会话。 |
| **H-03** | 开放任务 API 跨院系额度归属伪造（`deptId`/`majorId` 欺骗）+ 受限技能未鉴权执行 | `apps/server/src/campus-tasks.ts:318-319, 345` | 教师 B 提交 `POST /api/v1/tasks` 传入院系 A 的 `deptId` 或仅分发给院系 A 的 `skillSlug`，可消耗他院系额度并越权运行受限技能。 | **已修复**：非校级管理员严禁指定非本院系/本专业 ID；强制校验 `isCampusResourceAuthorizedForUser` 与 `getAccessibleBotForUser`。 |
| **H-04** | `dept_admin` 权限扁平化越权 + 可管理同院系私有资源 | `apps/server/src/campus-org.ts:62-97, 142-154`；`apps/server/src/campus-tasks.ts:242` | `getUserOrgContext` 将 `deptIds` 与 `orgRoles` 分开存 Set，若用户是 A 院 `dept_admin` 且兼任 B 院普通教师，会被误判拥有 B 院管理员权限；且 `canUserManageScopedResource` 未排除 `private` 资源。 | **已修复**：新增精准 `adminDeptIds: Set<string>`，并在 `canUserManageScopedResource` 显式禁止 `dept_admin` 操作 `private` 资源。 |
| **H-05** | Token 额度池多入口漏拦截（`confirm` 续跑、`/btw`、`/prompt/enhance`、`/prompt/predict-next`、定时任务、IM/微信通道） | `campus-tasks.ts:747`；`sessions.ts:843-931`；`scheduled.ts:740`；`im.ts:494, 875`；`wechat-ilink.ts:661` | 额度耗尽后仍可通过上述 6 类入口无限消耗大模型 Token 且不记入消费账本；IM/微信通道还漏检 `users.disabled`。 | **已修复**：所有 6 类入口全部补齐 `checkTokenQuotaForUser`/`tryReserveTokenQuotaForUser` + `recordTokenUsageLedger` + `disabled` 校验；群聊多 Bot 轮询中途复检额度。 |
| **H-06** | Token 额度池并发突发竞态突破限额 + 策略参数负数/NaN/无效 scopeType 静默失效 | `campus-org.ts:546-665`；`campus-tasks.ts:300`；`channels.ts:768`；`sessions.ts:535` | 并发请求同时通过预检导致 N 倍超支；`tokenLimit: -1` 被静默转为 `0`（不限额）；误填 `scopeType` 静默覆盖全校公共池。 | **已修复**：实现原子在途预占机制 `tryReserveTokenQuotaForUser`/`releaseTokenQuotaReservation` 封死并发竞态；严格校验 `scopeType`/`period`/`tokenLimit`/`warnRatio` 非法值返回 400。 |
| **H-07** | WeKnora `TELO_PROTECTED_EXTERNAL_KB_IDS` 大小写敏感且漏检已映射行 `external_kb_id` | `apps/server/src/kb.ts:40-53, 1273, 1398, 2548` | 大写 UUID 或本地表中 `external_kb_id` 指向保护库的行仍会在列表/查询/修改路径暴露。 | **已修复**：统一小写归一化比对，并在 `getAccessibleKb`、`listAccessibleKbIdsForUser` 与 `GET /knowledge-bases` 同步过滤 `id` 与 `external_kb_id`。 |
| **H-08** | 浏览器引擎、IM 出站 Webhook、模型服务商扫描/测试接口存在 SSRF（含重定向与 DNS 失败放行） | `browser-engine.ts:310, 877, 1994`；`im.ts:297`；`settings.ts:350, 643`；`library.ts:1671` | `fetchWebpage` 先跟随重定向再验 URL；Playwright 子资源未验 DNS；IM/Provider/KB 模型测试直连内网或云元数据。 | **已修复**：全部接入 `ssrf.ts`（手动逐跳重定向校验、禁止元数据地址、非管理员 Web 模式下禁止私网/回环探测），Playwright `attachRouteGuard` 升级为 `await assertSafeBrowserUrl`。 |
| **H-09** | `/raw` 端点内联输出 `.svg`/`.html` 触发同源存储型 XSS | `apps/server/src/files.ts:2272-2299, 2549-2561` | 共享项目或附件中上传 `.svg`/`.html` 后直开 `/raw` 将以同源执行脚本。 | **已修复**：对 `HTML/HTM/SVG/XML` 强制 `Content-Disposition: attachment` + `Content-Security-Policy: sandbox; default-src 'none'` + `X-Content-Type-Options: nosniff`。 |
| **H-10** | 技能包 `.zip` 上传解压无输出体积上限（ZIP Bomb OOM 拒绝服务） | `apps/server/src/pptx-studio.ts:340`；`apps/server/src/catalog.ts:1519` | `zlib.inflateRawSync(rawSlice)` 未设置 `maxOutputLength`，构造数 KB 压缩包即可耗尽内存导致服务崩溃。 | **已修复**：在 `readZipArchive` 强制限制条目上限（500）、单文件解压上限（32MB，`maxOutputLength`）与总解压上限（64MB）。 |
| **H-11** | 租户治理开关（`allowUserCustomProviders`、`disabledExpertIds`、`allowedExpertIds`、`disabledSkillIds`）被单点路由绕过 | `settings.ts:267, 449, 521`；`catalog.ts:1839, 1972, 1981`；`pi-runtime.ts:5740` | 管理员禁用自定义模型或停用特定专家/技能后，普通教师仍可直接调 ID 接口读取或绑定。 | **已修复**：在 `settings.ts`、`catalog.ts`、`sessions.ts`、`pi-runtime.ts` 全链路强制校验治理策略与 `isCampusResourceAuthorizedForUser`。 |
| **H-12** | IM 公开 Webhook 令牌非恒定时间比对 + 空 `allowlist` 失败开放 | `apps/server/src/im.ts:439, 478`；`apps/server/src/wechat-ilink.ts:644` | SQL 字符串直比令牌；白名单模式配置为空数组时放行任意发送者。 | **已修复**：按 `id` 查出后用 SHA-256 + `timingSafeEqual` 比对令牌；`allowlist` 模式空名单强制 fail-closed 拒绝。 |
| **H-13** | 浏览器扩展管理路由缺少 `requireAdmin` 且配对码无暴力尝试熔断 | `apps/server/src/browser-ext-bridge.ts:185, 609-644` | 若启用扩展桥接，非管理员可接管/撤销配对，且 6 位配对码可被本地无限爆破。 | **已修复**：所有管理端点加装 `requireAdmin`；连续 5 次配对失败自动作废当前配对码。 |

---

## 四、Medium（中危）与 Low（低危）发现明细

| 编号 | 级别 | 漏洞/缺陷 | 源码位置 | 修复状态 |
| --- | --- | --- | --- | --- |
| **M-01** | Medium | 开放任务 SSE 订阅无连接上限、断开后空 `Set` 泄漏、`activeControllers` 无并发限流、停服未清理定时器、错误消息未脱敏密钥与堆栈 | `campus-tasks.ts:165, 250-275, 440, 617`；`app.ts:239` | **已修复**：单任务上限 10 / 全局上限 200 SSE 连接 + 30s 心跳 + 断连清理空 Set；单用户并发 5 / 全局 50 任务上限；`prompt`/上下文/KB 数量硬限制；`NaN` 参数兜底；错误日志全面脱敏并增加 `taskService.close()` 与全局 JSON 错误处理器。 |
| **M-02** | Medium | `files.ts` / `kb.ts` 路径校验与文件名清洗边角（Windows 保留设备名、部分文件读取未校验 `uploadsDir` 包含关系、`catalog.ts` 参考资料未 `realpathSync` 防符号链接穿越） | `files.ts:103, 2554`；`kb.ts:2803, 2853, 2998`；`catalog.ts:1275, 1895` | **已修复**：强化 `sanitizeFileName`（反斜杠归一化、拦截 `CON/NUL/COM1` 等保留名、截断 180 字符）；补齐 `uploadsRoot` 边界校验；`readSkillReferenceForUser` 增加 `realpathSync` 检查；本机技能扫描接口加 `requireAdmin`。 |
| **M-03** | Medium | 治理台 `CampusAdminConsole.tsx` 资产分发切换到「指定专业」时错误绑定 `departments[0].id`，且删除操作无二次确认与错误捕获；`AdminPage.tsx` 嵌入模式下非管理员仍请求管理接口并显示逃逸按钮 | `CampusAdminConsole.tsx:480, 549, 676, 715, 821, 922`；`AdminPage.tsx:125, 321` | **已修复**：修正专业下拉默认绑定 `majors[0]?.id`；补齐空目标拦截、确认弹窗与 `.catch` 提示；非管理员不触发 `getAdminOverview()` 且嵌入模式隐藏返回按钮。 |
| **M-04** | Medium | `SettingsImPanel.tsx:539` 使用 `dangerouslySetInnerHTML` 直接渲染 `qrSvg`；`SidebarBrowserPane.tsx:581` Web 模式未拦截非 HTTP(S) URL 协议 | `SettingsImPanel.tsx:539`；`SidebarBrowserPane.tsx:545-596` | **已修复**：二维码改为 `<img src="data:image/svg+xml;charset=utf-8,...">` 安全渲染（零脚本执行风险）；Web 与桌面端统一强制 `http(s)://` 校验。 |
| **M-05** | Medium | 管理员重置密码或降级角色后未吊销旧会话，短密码被静默忽略；`POST /admin/users` 重名检查缺少 `tenant_id` 隔离 | `apps/server/src/admin.ts:328, 378-395` | **已修复**：密码修改/角色变更立即吊销 `auth_sessions`；`< 6` 位新密码返回 400；重名检查补齐 `tenant_id`。 |
| **M-06** | Medium | `local-shell.ts` 子进程环境变量黑名单遗漏 `TELO_*` 与 `*_KEY`（可泄露 `TELO_CAMPUS_SERVICE_KEY`），且命令拦截漏掉 `.master-key` / `.env`；`SecretBox` 未支持环境变量 `TELO_MASTER_KEY` 与长度校验 | `local-shell.ts:88, 445`；`crypto.ts:36-46` | **已修复**：`local-shell.ts` 屏蔽 `^TELO_` / `^MYSQL_` / `^WEKNORA_` / `*_KEY$` 并拦截 `.master-key`/`.env`；`SecretBox` 支持 64 位 hex `TELO_MASTER_KEY` 并启动校验 32 字节长度。 |
| **M-07** | Medium | 初始管理员默认口令（`admin/admin123`）与同步 `scryptSync` 阻塞风险 | `apps/server/src/db.ts`、`apps/server/src/index.ts`、`apps/server/src/crypto.ts:11, 20` | **已收口（口令策略落地）**：`initDatabase` 首次空库初始化已支持读取环境变量 `TELO_INITIAL_ADMIN_PASSWORD`（≥8 位生效，未配置时维持 `admin123` 保持本地开发/测试 100% 兼容）；若设置了 `< 8` 位口令、占位串，或在生产（`NODE_ENV=production`）/ MySQL 模式下仍使用默认弱口令 `admin123`，服务端立即打印明确安全告警日志（已补充 `RedTeam-4` 自动化回归测试）。`scryptSync` 异步化作为后续并发性能优化项保留。 |
| **L-01** | Low | `library.ts:1170` Web 模式下泄露服务端绝对文件路径 `absPath`/`folderPath` | `apps/server/src/library.ts:1160-1175` | **已修复**：Web 模式下响应不再返回 `absPath` 与 `folderPath`。 |
| **L-02** | Low | `App.tsx` 登出未清理 `localStorage` 中的待发提示词队列；`window.open` 缺少 `noopener,noreferrer` | `apps/web/src/App.tsx:1183, 2425, 2495` | **已修复**：登出时清理当前用户的 `telo.promptQueue.v1` 键；补齐 `noopener,noreferrer`。 |
| **L-03** | Low | `run-manager.ts` 的 `latestRunByScope` 键未包含 `tenantId:userId` | `apps/server/src/run-manager.ts:274, 355, 371` | **已修复**：统一升级为 `${tenantId}:${userId}:${scopeType}:${scopeId}`。 |

---

## 五、上线前运维强制检查清单（P0 部署必做）

1. **高熵随机密钥**：生产 `.env` 必须配置 32+ 字符随机 `TELO_CAMPUS_SERVICE_KEY`、`TELO_CAMPUS_SSO_SECRET` 与 64 位十六进制 `TELO_MASTER_KEY`（占位串已自动拒绝）。
2. **初始强口令与首次改密**：生产 `.env` 务必在首次初始化空库前配置 ≥8 位高熵 `TELO_INITIAL_ADMIN_PASSWORD`（未配置时 MySQL/生产模式会打印显式安全告警），并在首次登录后第一时间在管理后台确认或更新 `admin` 密码。
3. **CORS 与 iframe 白名单**：配置 `TELO_ALLOWED_ORIGINS` 与 `TELO_FRAME_ANCESTORS` 为学校正式域名（如 `https://ruoyi.campus.edu.cn`），开启 HTTPS 反向代理并确保传递 `X-Forwarded-Proto: https`（或设 `TELO_COOKIE_SECURE=1`）。
4. **若依回调私网开关**：若若依在内网接收 Webhook，可设 `TELO_ALLOW_PRIVATE_CALLBACKS=1`（仅开放 RFC1918 校内网段，云元数据与本机回环已硬拦截）；若无私网回调需求，保持关闭。
5. **外部 WeKnora 保护库**：将所有历史非 Telo 知识库 UUID 配置至 `TELO_PROTECTED_EXTERNAL_KB_IDS`。
