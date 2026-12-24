# Telo-Campus 项目交接文档（handoff.md）

> 最后更新：2026-12-25 | 当前版本：v0.19.0（高校垂域 Web 专版 · A+B+C1+C2+T7+T6b 全合体交付基线）

## 一、已落地核心能力（全部经编译、单测、评测与真实浏览器 E2E 核验）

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
   - **38 张生产表 0 告警幂等**：`apps/server/src/db/schema.mysql.sql` 完整覆盖全库 **38 张 MySQL 8.0 / 达梦兼容表**（含 `tenants`、`token_quota_reservations`、`delegation_steps` 等全部核心与校级治理表），彻底消除 `TINYINT(1)` 弃用告警，支持 `npm run db:init-mysql -- --verify-idempotent` 两轮幂等校验 0 告警；
   - **全异步仓储与防超发事务**：`apps/server/src/db/campus-mysql-repo.ts` 已完整实现 `CampusMysqlRepository` 全异步仓储层（覆盖组织架构、配额策略与账本、资源分发、审计日志、开放任务与连续 `seq` 日志、核心项目/交接/会话/消息异步 CRUD），结合 `token_quota_reservations` 表与 `SELECT ... FOR UPDATE` 行锁实现并发预占防超发、幂等结算与异常释放；SQLite 模式同步落地 `BEGIN IMMEDIATE` 原子预占闭环；
   - **连接池加固与自动对账接口**：`apps/server/src/db/mysql-adapter.ts` 支持 `MYSQL_SSL`、`MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL`、全参数化 `ON DUPLICATE KEY UPDATE col = ?`（零 Warning 1287）、有界镜像重试队列（含删除同步与优雅刷盘）与后台健康探活；新增管理员诊断接口 `GET /api/admin/campus/db-health`（普通教师返回 403，支持 `?reconcile=1` 逐表核对与 `&repair=1` 自动补齐 MySQL 缺失数据）；
   - **Office 双层视觉/结构质检**：新增 `apps/server/src/deliverable-visual-qa.ts`（Layer A 零依赖 OOXML 巡检与自修 + Layer B 可选 `TELO_OFFICE_RENDERER_BIN` LibreOffice/WPS 栅格化查白页），已集成至 Word/PPT 生成与编辑工具，并新增复用工具 `inspect_office_deliverable`。详见 [docs/reviews/mysql-and-visual-qa-20261224.md](docs/reviews/mysql-and-visual-qa-20261224.md)。
5. **交付质检与浏览器 E2E 巡检（T6b）**：
   - 修复治理台 `CampusAdminConsole.tsx` 下拉切换触发 8 接口重复刷新、初始加载失败空态缺少重试按钮与空列表下拉占位缺口，修复 `scripts/smoke-campus-api.mjs` 复打印已消费 `campusToken` 问题；
   - `scripts/e2e-campus.mjs` 升级为全程零未捕获前端报错（`pageerror` / `console.error` / 未预期 HTTP >= 400）深度巡检，覆盖 `db-health` RBAC、`campusToken` 单次剥离与防重放、`.html` 沙箱预览、Markdown XSS 过滤、工作台协作主界面与高校治理台全部 6 大主 Tab + 5 大子 Tab（1440/1280 零溢出）。

## 二、数据库运行架构与运维边界（团队对齐真相）

- **建表与仓储现状**：`apps/server/src/db/schema.mysql.sql` 覆盖全部 **38 张**表；`apps/server/src/db/campus-mysql-repo.ts`（`CampusMysqlRepository`）已完整实现并挂载至 `appDb.mysqlRepo`，支持多节点并发安全配额预占、异步 CRUD 与 SQLite ↔ MySQL 自动对账补齐。
- **默认单实例运行态**：开启 `TELO_DB_DRIVER=mysql` 后，单实例部署默认通过本地 SQLite 承载低延迟同步读，同时经 `mysql-adapter.ts` 有界重试队列向 MySQL 写穿镜像同步（含新增/更新/删除）并周期探活自愈；运维可随时调用 `GET /api/admin/campus/db-health?reconcile=1&repair=1` 核验双库一致性与自动补齐。如后续需要多节点无本地盘水平扩展，直接将对应路由入口切换调用已就绪的 `appDb.mysqlRepo` 异步方法即可，表结构与仓储层均已就绪。

## 三、明天上班团队开箱联调与进校部署指引

1. **安兆亮（后端 / MySQL / 进校运维）**：
   - 复制 `.env.example` 为 `.env`，逐项完成**上线 5 步检查**：① 替换 32+ 位 `TELO_CAMPUS_SERVICE_KEY` / `TELO_CAMPUS_SSO_SECRET` 与 64 位 hex `TELO_MASTER_KEY`（占位串 `replace_with_*` 会被服务端拒绝）；② 配置 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD`（首登后再改密）；③ 配置 `TELO_ALLOWED_ORIGINS` / `TELO_FRAME_ANCESTORS` 与 HTTPS（或 `TELO_COOKIE_SECURE=1`）；④ 评估 `TELO_ALLOW_PRIVATE_CALLBACKS`（仅开放 RFC1918）与保持 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=0`；⑤ 配置 `TELO_PROTECTED_EXTERNAL_KB_IDS` 保护外部历史库。
   - 执行 `npm run db:init-mysql -- --verify-idempotent` 验通 38 张表 0 告警，再跑 `npm run smoke:campus` 3 分钟验通若依全链路 + `db-health` + SSO 防重放。
2. **王洋洋（若依系统集成 / 前端嵌入）**：
   - 对照 `docs/campus-integration-api.md` 与 `docs/campus-dev-quickstart-and-troubleshooting.md` 内的 Java 示例签发带 `exp` + `jti` 的一次性 `campusToken`，在若依「系统管理」挂接 `?embed=campus-admin&campusToken=...`（注意：令牌单次消费不可复用，页面加载后会立即从地址栏剥离）；
   - 业务模块调用 `/api/v1/tasks` 时中文 Header 必须 UTF-8 URL 编码；默认禁止通过 `X-Campus-Role: admin` 提权，请使用管理员 SSO 令牌或后台分配角色。
3. **祥波（产教本体 / WeKnora 三路召回）**：
   - 将本体检索服务封装为标准 Streamable HTTP MCP 端点（`initialize` / `tools/list` / `tools/call`），由校级管理员在「连接器中心」选 `campus-ontology-graph` 预设并发布为 `campus_shared` 全校共享连接器。

## 四、7 道质量门禁命令速查

- `npm run build`
- `npm run typecheck`
- `npm test`
- `npm run eval`（17 项 Harness）
- `npm run eval:survey-bot`（16 项职业本科调研 Bot 双路径跨专业与 Word 排版）
- `npm run test:e2e:campus`（真实浏览器深度 E2E，零前端报错）
- `npm run smoke:campus`（实机/联调 3 分钟若依全链路冒烟）
