# Telo-Campus 项目交接文档（handoff.md）

> 最后更新：2026-12-25 | 当前版本：v0.19.0（高校垂域 Web 专版 · A+B+C1+C2+T6b/c/d+T10+T11+T12+T15+T15b+T15c+T15e 全合体交付基线，R4 审计 9 项 P1 + 3 项 P2 全部清零）

## 一、已落地核心能力（全部经编译、单测、评测、真实浏览器 E2E 与 Linux Docker 核验）

1. **Bot 协作 100x 工作台体验与双端通用底座（Track A + v0.19 底座）**：
   - `HarnessGuard` 支持最大 48 步及人工确认节点自动重置阶段步数与时钟（`resetPhaseBudget`）；`delegate_to_bot` 支持并行扇出、`compactReturn` 关键事实保真瘦身与 `modelTier`（`fast / default / strong`）分级选模；
   - 工作台落地五大协作体验升级：分阶段审定卡片（`PhasedReviewCard` 一键继续下一批 / 回填微调）、顶部协作进度条与耗时状态栏（`WorkingStatusBar`）、交付成品与过程草稿自动分层（`DeliverableFilesCard` / `FileManagerPanel`）、委派步骤落库与失败单步原地重试（`delegation_steps`）、交付偏好学习闭环（`PreferenceLearningBar` 一键写入个人私有记忆）；
   - `Telo Bot` 与 `teaching-expert` 内置高校分步调研编排规范，首推「职业本科专业调研与人培编审团（`renpei-research-team`）」；新建/编辑项目与连接器支持四档高校可见性（私有 / 本专业教研室共享 / 本院系共享 / 全校共享），后台「资产统一分发」已在技能/助手运行时按全校/院系/专业真生效。
2. **职业本科调研报告 Bot 模式 + Skill 盲测飞轮（Track B）**：
   - `buildCompactDelegationDigest` 升级为 55% 瘦身同时 100% 保留文号/OSTA 编码/量化红线/待补缺口；修复总管 `ask_clarification` 确认节点重置阶段预算与同轮顺派 `.md` 误拦截；`assessDelegationQuality` 覆盖 `.md` / `.json` 缺件门禁；
   - `campus-bk-research/SKILL.md` 配套 `01-三批附件分步调研规程.md` 与 `02-职业本科调研报告成稿与红队核验规范.md`；Word 引擎修复 GFM `:-:` 居中表解析并支持表题防孤立、`【待学校补充/待联网核验】` 琥珀色高亮、H1–H3 三级目录与中文首行缩进；
   - 新增 `apps/server/src/survey-bot-eval.ts`（`npm run eval:survey-bot`，16/16 双路径跨专业评测）、V1→V3 盲测战报 [docs/reviews/survey-bot-blind-eval-report.md](docs/reviews/survey-bot-blind-eval-report.md)（8 维总分 `63.5` → `95.5`，7 维内容排版 `85.5/90`）以及 V4 跨专业泛化战报 [docs/reviews/survey-bot-v4-crossmajor-eval.md](docs/reviews/survey-bot-v4-crossmajor-eval.md)（`260102 智能制造工程技术` 2025 国标路径对标 `280402` 降级路径，`86.0` → `96.5/100`，修复 6 类工科宽表/编码/图题细节）。
3. **32+1 项红队级安全与多租户隔离加固（Track C1 + T6b M-07 收口）**：
   - 完整闭环 33 项安全缺陷（10 Critical / 13 High / 7 Medium / 3 Low），详见 [docs/reviews/redteam-audit-20261224.md](docs/reviews/redteam-audit-20261224.md)，配套 `apps/server/src/campus-security-redteam.test.ts`（`RedTeam-1 ~ RedTeam-4`）；
   - **认证与 SSO**：`campusToken` 强制有限正数 `exp`（及 `nbf`/`HS256` 校验）与 `/exchange` 单次消费防重放（二次返回 401）、前端同步优先剥离地址栏令牌；`isStrongConfiguredSecret` 拒绝 `<16` 位与 `replace_with_*` 等占位串；`X-Campus-Role: admin` 默认禁止服务头提权（需显式 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=1`）；按 `external_user_id` 匹配阻断本地 `admin` 撞名接管；
   - **初始口令 M-07 收口**：`apps/server/src/db.ts` 首次空库初始化支持读取 `TELO_INITIAL_ADMIN_PASSWORD`（≥8 位生效；未配置保持 `admin123` 兼容本地开发测试；过短口令、占位串或生产/MySQL 模式仍用弱口令时启动打印安全告警）；
   - **多租户、SSRF、沙箱与 XSS**：全链路校验项目/连接器/Bot/技能/任务归属与 `dept_admin` 精准 `adminDeptIds`；`user_memories` 与 `bot_notes` 严格按 `tenant_id + user_id` 隔离；统一 `apps/server/src/ssrf.ts` 永久拦截云元数据与回环且 `TELO_ALLOW_PRIVATE_CALLBACKS=1` 仅放行 RFC1918；Node 22 `--permission` 脚本沙箱（Web 默认禁用 Python 沙箱）；`.html` 预览强制 `sandbox="allow-scripts"` + `connect-src 'none'`；Markdown 白名单重建清洗器彻底拦截 `<script>` / `<img onerror>` / `javascript:` / `<noscript>`；严格 CORS 白名单与 `frame-ancestors` 防点击劫持。
4. **MySQL 8.0 并发加固、全异步仓储与 Office 双层视觉质检（Track C2）**：
   - **39 张生产表 0 告警幂等**：`apps/server/src/db/schema.mysql.sql` 完整覆盖全库 **39 张 MySQL 8.0 / 达梦兼容表**（含 `tenants`、`token_quota_reservations`、`delegation_steps`、`sso_consumed_tokens` 等全部核心与校级治理表），彻底消除 `TINYINT(1)` 弃用告警，支持 `npm run db:init-mysql -- --verify-idempotent` 两轮幂等校验 0 告警；
   - **全异步仓储与防超发事务**：`apps/server/src/db/campus-mysql-repo.ts` 已完整实现 `CampusMysqlRepository` 全异步仓储层（覆盖组织架构、配额策略与账本、资源分发、审计日志、开放任务与连续 `seq` 日志、核心项目/交接/会话/消息异步 CRUD），结合 `token_quota_reservations` 表与 `SELECT ... FOR UPDATE` 行锁实现并发预占防超发、幂等结算与异常释放；SQLite 模式同步落地 `BEGIN IMMEDIATE` 原子预占闭环；
   - **连接池加固与自动对账接口**：`apps/server/src/db/mysql-adapter.ts` 支持 `MYSQL_SSL`、`MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL`、全参数化 `ON DUPLICATE KEY UPDATE col = ?`（零 Warning 1287）、有界镜像重试队列（含删除同步与优雅刷盘）与后台健康探活；新增管理员诊断接口 `GET /api/admin/campus/db-health`（普通教师返回 403，暴露 `tableCount`，支持 `?reconcile=1` 逐表核对与 `&repair=1` 自动补齐 MySQL 缺失数据）；
   - **Office 双层视觉/结构质检**：新增 `apps/server/src/deliverable-visual-qa.ts`（Layer A 零依赖 OOXML 巡检与自修 + Layer B 可选 `TELO_OFFICE_RENDERER_BIN` LibreOffice/WPS 栅格化查白页），已集成至 Word/PPT 生成与编辑工具，并新增复用工具 `inspect_office_deliverable`。详见 [docs/reviews/mysql-and-visual-qa-20261224.md](docs/reviews/mysql-and-visual-qa-20261224.md)。
5. **交付质检与浏览器 E2E 巡检（T6b）**：
   - 修复治理台 `CampusAdminConsole.tsx` 下拉切换触发 8 接口重复刷新、初始加载失败空态缺少重试按钮与空列表下拉占位缺口，修复 `scripts/smoke-campus-api.mjs` 复打印已消费 `campusToken` 问题；
   - `scripts/e2e-campus.mjs` 升级为全程零未捕获前端报错（`pageerror` / `console.error` / 未预期 HTTP >= 400）深度巡检（19/19），覆盖 `db-health` RBAC、`campusToken` 单次剥离与防重放、`.html` 沙箱预览、Markdown XSS 过滤、工作台协作主界面与高校治理台全部 6 大主 Tab + 5 大子 Tab（1440/1280 零溢出）。
6. **真机 Linux Docker 双容器栈、`.dockerignore` 与 PPTX 全幅护栏（T6c）**：
   - 新增 `.dockerignore` 排除宿主机 `node_modules` / `.git` / `data` / `.env` / 构建产物，`.gitignore` 与 `.dockerignore` 同步排除 `__pycache__/` 与 `*.pyc`；
   - 加固 `Dockerfile`（`npm prune --omit=dev`、`python3` + `ca-certificates`、数据目录初始化与 `mysqlReady` 感知健康检查）及 `docker-compose.yml`（去掉固定 `container_name` 支持 `-p` 隔离、解耦 `DOCKER_MYSQL_HOST/PORT` 与宿主机 `.env`、参数化 `TELO_HOST_DATA_DIR`）；
   - `autoRepairPptxBuffer` 新增 `30000 EMU` 容差保护合法全幅背景图形；`projects` / `project_handoffs` / `chat_sessions` 接入写穿镜像，`/api/admin/campus/db-health?reconcile=1` 对账前自动刷盘队列。
7. **职本人培五大红线 + 省厅 7 表零依赖校验 + Linux `python3` 运行时修复（T6d）**：
   - 修复 `apps/server/src/catalog.ts` `runRoleValidatorScript` 在 Linux 容器下 `ENOENT`，统一复用 `detectPythonRuntime()`（`python3` / `python` / `py -3`）并提供中文降级提示；注册 `check_provincial_7tables` 并白名单放行职业本科与省厅表参数；`apps/server/src/pi-runtime.ts` 同步扩展 `run_role_validator` 支持 `.xlsx/.csv/.json` 与项目目录输入；
   - `assets/roles/teachcub-talent-plan/scripts/check_plan.py` 保持高职专科 100% 向后兼容，新增 `--profile vocational-bachelor` 职业本科五大硬红线（有效统计集合 `S_eff` 排除不计统备用任选、省厅静默默认陷阱拦截、实践 >60% / 选修 >10% / 公共基础 >25% / 专业拓展必修+计统选修 / 三向守恒与 BK 12/14 位课程编码）及标准库 `.xlsx` 兜底；
   - 新增零依赖 `assets/roles/teachcub-talent-plan/scripts/check_provincial_7tables.py`（`--stdlib-xlsx` 纯 `zipfile+xml` 解析器，不依赖 `openpyxl`），覆盖 TPL-01~07 全套表结构、示例行残留、典型工作任务、学期数值、跨表编码与整套红线校验，配套 `apps/server/src/vocational-bachelor-plan-validator.test.ts`。
8. **开放任务全态签名回调 + KB/院系隔离 + 治理台排障抽屉 + 若依零依赖 Java 套件（T10）**：
   - `/api/v1/tasks` 全终态与暂停态（`finished` / `failed` / `timed_out` / `cancelled` / `waiting_clarification` / `waiting_approval`）均下发 HMAC-SHA256 签名回调（`X-Telo-Signature` / `X-Telo-Timestamp` / `X-Telo-Delivery-Id`），5xx 重试保持 `deliveryId` 幂等；
   - 加固任务 `selectedKbIds` 知识库隔离（阶段续跑 `/confirm` 未显式覆盖时保留原集合），支持 `dept_admin` 通过 `scope=dept` 查本院系任务（普通教师越权返回 403）；
   - 治理台 `CampusAdminConsole.tsx` 新增开放任务排障抽屉（状态、过程日志、回调诊断、取消与重跑）；新增 `docs/ruoyi-integration-examples/` 零外部依赖 JDK 11+ Java 联调套件（`TeloCampusSsoSigner.java`、`TeloCampusTaskClient.java`、`TeloWebhookVerifier.java`），配套 `apps/server/src/campus-tasks-lifecycle.test.ts`。
9. **`tenants`/`users` MySQL 全量零漂移 + 治理删前保护与审计 + 真机 Linux Docker 终验（T11）**：
   - 在 `apps/server/src/db.ts`（`ensureSchema()` 就绪后自动把初始/已有 `tenants` 与 `users` 排入镜像队列并刷盘）、`apps/server/src/auth.ts`（注册）、`apps/server/src/admin.ts`（后台建/改/删用户与 `tenants.sso_enabled`）、`apps/server/src/campus-sso.ts`（SSO 开通与信息同步）和 `apps/server/src/campus-org.ts`（`upsertOrgMember` 同步 `users.dept_id/major_id`）全链路补齐 MySQL 写穿镜像（严禁明文口令），并将 `'tenants'`、`'users'` 纳入 `DEFAULT_RECONCILE_TABLES`（14 张全校核心对账表）；
   - `apps/server/src/campus-admin.ts` 新增院系/专业删前关联保护（院系仍关联专业或成员归属、专业仍关联成员归属时返回 HTTP `409` 及精确中文数量提示，清空后删除返回 200），并补齐 `org_member_upsert`、`org_dept_delete`、`org_major_delete`、`quota_policy_delete`、`resource_distribute_delete` 5 处中文审计日志，配套 `apps/server/src/campus-mysql-users-and-audit.test.ts`；
   - 在独立真机 Linux Docker 双容器栈（MySQL 8.0 + `node:22-slim`，无 `openpyxl`）实测验通：`/api/health`（`ok: true, dbDriver: "mysql", mysqlReady: true`）、`npm run smoke:campus`、容器内 `python3` 执行 `check_plan.py --profile vocational-bachelor` 与 `check_provincial_7tables.py --stdlib-xlsx`（零 `ENOENT`、零 `openpyxl` 崩溃）、线上 409 删前护栏，以及 `GET /api/admin/campus/db-health?reconcile=1` 全 14 张对账表（含 `tenants` 与 `users`）**`inSync: true` 零漂移**（MySQL 8.0 38 张表实库核验一致），测完彻底清理 0 容器/卷/镜像残留。
10. **优雅异步停机、共享知识库/搜索连接器真隔离与 18 表 MySQL 零漂移（T12）**：
   - **优雅异步停机防丢数**：在 `mysql-adapter.ts`、`db.ts`、`app.ts` 新增幂等 `closeAsync(timeoutMs)`（先停调度器/IM/任务/扩展桥/运行器，再并发关闭浏览器引擎与等待 `mysqlPool.close()` 完成镜像队列刷盘及 `pool.end()`，最后安全关闭 SQLite），`index.ts` 在 `SIGINT`/`SIGTERM` 先停接新连接并等待 `bundle.closeAsync(5_000)`（外层 `8_000ms` `.unref()` 硬超时兜底），保留同步 `close()` 兼容既有测试；
   - **共享知识库权限与 `campus_resource_grants` 真接通**：`admin.ts` `canUserAccessSharedKb()` 叠加 `isCampusResourceAuthorizedForUser(..., 'kb', kbId)` 实现按院系/专业精准隔离（`kb_official_*` 保持零配置全校可用）；`kb.ts` 禁止普通教师/学生创建或升级 `scope: 'shared'`（返回 403），`dept_admin` 创建/更新共享库自动写入本院系 `campus_resource_grants` 与审计日志，补齐 `users` 查询 `tenant_id` 隔离及全部 WeKnora `fetch` `finally { clearTimeout(timer) }` 降级保护；`/api/auth/me` 透出 `orgRoles` 对齐前端 `CreateKbDialog` 与 `LibraryPage` 权限展示；
   - **共享搜索连接器生效与 Bot 范围校验**：`connectors.ts` `resolveConfiguredSearchConnector()` 放通并按 `canUserAccessScopedResource` 严格隔离 `campus_shared` / `dept_shared` / `major_shared` 博查/Tavily 搜索连接器（优先个人已连通、其次已授权共享已连通）；`bots.ts` `POST /bots` 与 `PATCH /bots/:id` 接通 `resolveAuthorizedResourceScope` 校验并落库 `dept_id`/`major_id`；
   - **18 张核心表零漂移对账**：补齐 `knowledge_bases`、`kb_files`、`mcp_connectors`（仅写加密密文 `secret_enc`/`custom_headers_enc`）与 `bots` 全链路 MySQL 写穿镜像与删除同步，将四表纳入 `DEFAULT_RECONCILE_TABLES`（14 → 18 张表），配套 `apps/server/src/campus-kb-search-shutdown.test.ts` 全项验证。
11. **跨站 iframe Cookie `SameSite`、WeKnora 并发熔断与全入口配额闭环（T15，合入提交 `09eaf5f`）**：
   - **跨站 HTTPS iframe Cookie 闭环**：`apps/server/src/auth.ts` 与 `campus-sso.ts` 新增 `TELO_COOKIE_SAMESITE`（默认 `lax`，跨站 iframe 设 `none` 自动强制 `Secure`，登录/SSO 换票/登出清除 Cookie 属性严格一致）；嵌入态前端在换票失败或 401 时向若依父页发送脱敏 `postMessage({ type: 'telo:auth-expired', source: 'telo-campus', reason })` 并提供重登引导卡；
   - **WeKnora 受控并发 + 30s 短路熔断 + 品牌清理**：`apps/server/src/kb.ts` 外部多库检索改为受控并发（并发度 4）与 `TELO_WEKNORA_CIRCUIT_BREAKER_MS=30000` 短路熔断（断网/超时/5xx 触发后 `<100ms` 降级内建检索，404/401 不误触发，管理端改配置/测试自动重置）；外部 WeKnora 建库名称前缀已从旧品牌前缀统一规范为 `[Telo]`；
   - **全入口 Token 额度预占与结算**：`/prompt/enhance`、`/prompt/predict-next`、`/btw` 以及 IM Webhook/测试推送、定时任务、微信 iLink 全面接入原子配额预占、幂等结算（`led_<reservationId>`）与 429 拦截，配套 `apps/server/src/campus-iframe-weknora-quota.test.ts`。
12. **R2 安全复审 3 P0 + 7 P1 + P2-1/P2-4 清零（T15b，合入提交 `24fa2b5`）与 R3 口径/文档终版升级（T15c-DocsSkills）**：
   - **3 项 P0 彻底清零**：① `manage_bot` 权限收紧（非管理员禁止改写内置/全局助手、新建助手默认归属创建者、停用助手不可被绕过复活）；② 已消费一次性 `campusToken` 同步禁止作为 `Authorization: Bearer` 复用；③ 共享知识库撤销 `campus_resource_grants` 后由 `visibility / dept_id / major_id` 硬兜底绝不 Fail-Open，退回 `personal` 自动清理旧授权；
   - **7 项 P1 与 P2-1/P2-4 收口**：① `runRoleValidatorScript` 改异步执行并收窄子进程环境变量白名单，`check_plan.py`/`check_provincial_7tables.py` 强化裸容器纯标准库解析（支持中文标点 `--sheet`、合并单元格、`注` 开头课程、`Decimal` 精度与输入错误统一退出码 `2`）；② 修复优雅停机顺序（`index.ts` 先排空 HTTP 再关库，`app.closeAsync` 为浏览器回收加超时边界）；③ 补齐 18 表写穿漏项（`deleteById` 主键表映射、`project_handoffs`/`org_group_members` 级联同步、新增 `DELETE /api/admin/campus/org/members/:id` 解除归属、会话标题长度上限）；④ 开放任务新增 `TELO_ALLOWED_CALLBACK_HOSTS` 回调白名单、`TELO_MAX_CONCURRENT_CAMPUS_TASKS` / `TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER` 并发控制、`confirmTask` 取消/终态/并发与授权守卫及非管理员 `callback_failed` 脱敏；⑤ 资产分发 `connector` 与 `model` 在运行时真生效；⑥ `load-env.ts` 启动轻量加载根目录 `.env`（命令行/Docker 显式优先）、`TELO_FRAME_ANCESTORS`/`TELO_ALLOWED_ORIGINS` 去尾斜杠/通配子域与非法项告警、`docker-compose.yml` MySQL 默认绑定 `127.0.0.1:${MYSQL_HOST_PORT:-3306}:3306` 并补齐透传变量；
   - **T15b 基线实测门禁**：`npm test` **108 tests（106 pass / 0 fail / 2 skipped）**、`npm run eval` **17/17**、`npm run eval:survey-bot` **16/16**、`npm run test:e2e:campus` **19/19**，配套 `apps/server/src/campus-r2-security-hardening.test.ts`；
   - **T15c-DocsSkills（分支 `feat/r3-skills-and-docs-v19`）**：完成全部 12 角色 + 63 技能 + `AGENT.md` 口径清洗（高职/职本双轨骨架与 `课程数据模板-职业本科.csv` 实测 `check_plan.py --profile vocational-bachelor` 退出码 `0`、Web 端去 Python 办公库依赖、桌面工具 Web 标注、`Telo 管家` 品牌统一），并将 `docs/` 4 篇核心研发文档与 `handoff.md` 全面升级对齐 `v0.19.0`（并行代码线 `T15c-Code` 同期收口 R3 审计代码项，合入 `main` 后由调度官统一复跑全量门禁）。
13. **R4 深度审计 9 项 P1 + 3 项脚本/Java P2 清零（T15e，分支 `feat/r4-p1-fixes`）**：
   - **权限与防重放收口（`F-01`/`F-02`/`F-03`/`F-08`/`F-09`）**：① `bots.ts` 新增 `getRunnableBotForUser`（强制 `enabled === true` + 访问与分发授权），在 `channels.ts`、`campus-tasks.ts`、`telo-chief-tools.ts`（`executeRetryDelegationStep`/`manage_scheduled_task`）、`scheduled.ts` 与 `sessions.ts` 统一封堵禁用或撤权 Bot 旁路执行；② `kb.ts` 修复校级管理员编辑 `dept_shared`/`major_shared` 知识库时静默升格 `campus_shared`；③ `db.ts` 与 `schema.mysql.sql` 新增第 39 张表 `sso_consumed_tokens(replay_key, exp_sec)`（纳入 `ALLOWED_MIRROR_TABLES`/`TABLE_KEY_COLUMNS`/`TABLE_PK_MAP`），`campus-sso.ts` 持久化读写防重放并异步写穿镜像与定期清理过期记录，`resolveCampusBridgeUser`/`auth.ts` 兼容大小写无关 `^bearer\s+`；④ `connectors.ts` 工具 `execute` 运行时复检补齐 `isCampusResourceAuthorizedForUser`；⑤ `campus-tasks.ts` `cancelTask` 传 `user` 脱敏非管理员 `callback_failed` 日志；
   - **MySQL 8.0 健壮性与双库一致性（`F-04`/`F-05`/`F-06`/`F-07`）**：① `TABLE_KEY_COLUMNS` 与 `TABLE_PK_MAP` 补齐 `delegation_steps -> step_id` 与 `sso_consumed_tokens -> replay_key` 根除 1054；② `campus-mysql-repo.ts` 抽取 `clampMysqlLimit` 替换全部 6 处 `LIMIT` 根除 `LIMIT NaN` 1064；③ 补齐 `knowledge_bases.name`/`projects.name`/`resource_name`(191)、`updated_by`(64)、`campus_tasks.title`(255) 截断防 `STRICT_TRANS_TABLES` 1406，补齐 `DELETE /project-groups/:id` 与 `DELETE /projects/:id`（改为 `WHERE project_id = ? AND tenant_id = ?`）两处 18 表漏镜像；④ 在 `deployment.md` 与 `quickstart.md` 明确 `./data` 与 `mysql_data` 双卷成对备份/重置红线；
   - **脚本与若依 Java 三件套打磨（`F-10`/`F-11`/`F-12`）**：`init-mysql.mjs` 同步 `load-env.ts` 的 `.env` 解析并硬校验 `tableCount >= 39`；`smoke-campus-api.mjs` 改用 32 位非占位示例密钥、步骤 4 查后即 `/cancel` 清理、增补已消费 `Bearer` 401 断言与 `inSync === true` 强断言；`docs/ruoyi-integration-examples/` 3 个 JDK 11+ Java 类补齐 `X-Campus-Role` ASCII 校验、`listTasks(..., majorId, ...)` 重载、`pollUntilSettled` 判空、签名头大小写对称与占位密钥拦截；`quickstart.md` 移除旧内联代码改为直接引用 `docs/ruoyi-integration-examples/`，配套 `apps/server/src/campus-r4-p1-fixes.test.ts` 全覆盖回归。

## 二、数据库运行架构与运维边界（团队对齐真相）

- **建表与仓储现状**：`apps/server/src/db/schema.mysql.sql` 覆盖全部 **39 张**表；`apps/server/src/db/campus-mysql-repo.ts`（`CampusMysqlRepository`）已完整实现并挂载至 `appDb.mysqlRepo`，支持多节点并发安全配额预占、异步 CRUD 与 SQLite ↔ MySQL 18 张核心表（含 `tenants`/`users`/`knowledge_bases`/`kb_files`/`mcp_connectors`/`bots`）自动对账补齐。
- **默认单实例运行态**：开启 `TELO_DB_DRIVER=mysql` 后，单实例部署默认通过本地 SQLite 承载低延迟同步读，同时经 `mysql-adapter.ts` 有界重试队列向 MySQL 写穿镜像同步（含 `tenants`/`users`/组织/任务/审计/项目/会话/知识库/连接器/助手的新增、更新与删除）并周期探活自愈，优雅停机自动刷盘；运维可随时调用 `GET /api/admin/campus/db-health?reconcile=1&repair=1` 核验双库一致性与自动补齐。如后续需要多节点无本地盘水平扩展，直接将对应路由入口切换调用已就绪的 `appDb.mysqlRepo` 异步方法即可，表结构与仓储层均已就绪。

## 三、团队开箱联调与进校部署指引

1. **安兆亮（后端 / MySQL / 进校运维）**：
   - 复制 `.env.example` 为 `.env`（直跑 `npm run start` 会自动加载根目录 `.env`，命令行/Docker 显式环境变量优先），逐项完成**上线 5 步检查**：① 替换 32+ 位 `TELO_CAMPUS_SERVICE_KEY` / `TELO_CAMPUS_SSO_SECRET` 与 64 位 hex `TELO_MASTER_KEY`（占位串 `replace_with_*` 会被服务端拒绝）；② 配置 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD`（首登后再改密）；③ 配置 `TELO_ALLOWED_ORIGINS` / `TELO_FRAME_ANCESTORS`（支持 `https://*.campus.edu.cn`）与 HTTPS（或 `TELO_COOKIE_SECURE=1`），**跨站 HTTPS iframe 嵌入若依务必设置 `TELO_COOKIE_SAMESITE=none`**；④ 评估 `TELO_ALLOW_PRIVATE_CALLBACKS`（仅开放 RFC1918）并配置 `TELO_ALLOWED_CALLBACK_HOSTS` 回调白名单，按容量配置 `TELO_MAX_CONCURRENT_CAMPUS_TASKS`（默认 50）/ `TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER`（默认 5）并保持 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=0`；⑤ 配置 `TELO_PROTECTED_EXTERNAL_KB_IDS` 保护外部历史库与 `TELO_WEKNORA_CIRCUIT_BREAKER_MS=30000`；核对 `docker-compose.yml` MySQL 默认仅绑定 `127.0.0.1:${MYSQL_HOST_PORT:-3306}:3306` 且已透传全部上述变量。
   - 执行 `npm run db:init-mysql -- --verify-idempotent` 验通 39 张表 0 告警，或直接 `docker compose up -d --build` 拉起 MySQL 8.0 + Telo-Campus 双容器栈，再跑 `npm run smoke:campus` 3 分钟验通若依全链路 + `db-health?reconcile=1`（`inSync: true`）+ SSO 防重放（注意 `./data` 与 `mysql_data` 卷须成对备份/重置）。
2. **王洋洋（若依系统集成 / 前端嵌入）**：
   - 可直接复用 `docs/ruoyi-integration-examples/` 下零依赖 JDK 11+ 参考类（`TeloCampusSsoSigner.java` / `TeloCampusTaskClient.java` / `TeloWebhookVerifier.java`），对照 `docs/campus-integration-api.md` 与 `docs/campus-dev-quickstart-and-troubleshooting.md` 签发带 `exp` + `jti` 的一次性 `campusToken`，在若依「系统管理」挂接 `?embed=campus-admin&campusToken=...`（令牌单次消费不可复用且**同步禁止作为 `Authorization: Bearer` 复用**，页面加载后会立即从地址栏剥离；若依父页请监听 `telo:auth-expired` 自动重新签发一次性票据）；
   - 业务模块调用 `/api/v1/tasks` 时中文 Header 必须 UTF-8 URL 编码；Webhook 回调请使用 `TeloWebhookVerifier` 校验 `X-Telo-Signature` 与 `X-Telo-Timestamp` 并按 `X-Telo-Delivery-Id` 做幂等去重；删除院系/专业前如遇 `409` 先在治理台点击「移除归属」或调 `DELETE /api/admin/campus/org/members/:id`；默认禁止通过 `X-Campus-Role: admin` 提权，请使用管理员 SSO 令牌或后台分配角色。
3. **祥波（产教本体 / WeKnora 三路召回）**：
   - 将本体检索服务封装为标准 Streamable HTTP MCP 端点（`initialize` / `tools/list` / `tools/call`），由校级管理员在「连接器中心」选 `campus-ontology-graph` 预设并发布为 `campus_shared` 全校共享连接器。

## 四、7 道质量门禁命令速查

- `npm run build`
- `npm run typecheck`
- `npm test`（`24fa2b5` 基线：108 tests / 106 pass / 0 fail / 2 skipped）
- `npm run eval`（17/17 Harness）
- `npm run eval:survey-bot`（16/16 职业本科调研 Bot 双路径跨专业与 Word 排版）
- `npm run test:e2e:campus`（19/19 真实浏览器深度 E2E，零前端报错）
- `npm run smoke:campus`（实机 / Linux Docker 3 分钟若依全链路冒烟与零漂移对账）
