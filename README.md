# Telo-Campus（高校垂域智能体服务端平台 v0.19.0）

Telo-Campus 是从 Telo 个人桌面版演进而来的**高校校级垂域智能体平台（Web + 服务端专版）**，集成 Pi 多智能体编排内核、Bot 协作 100x 工作台体验、MySQL 8.0 / 达梦兼容全异步仓储与并发配额事务、32+1 项红队级多租户安全加固、Office 双层视觉/结构质检与自修管线、任务级开放 API 以及若依/产教本体集成能力。

> 个人桌面版留在原仓库独立演进；本仓库专注高校多租户/多院系 Web 服务端、若依业务系统集成与职业本科专业级教研/调研/人培生成链路。

## 核心能力（v0.19.0 交付基线）

1. **Pi 智能体内核与 Bot 协作 100x 体验**：
   - 总管 Bot + 专职子助手并发扇出委派（`parallel: true`）、关键事实保真摘要瘦身（`compactReturn`）、按复杂度分级选模（`modelTier: fast | default | strong`）、人工确认节点自动重置阶段步数与时钟（`resetPhaseBudget`）。
   - 前端工作台内置**分阶段审定卡片**（`PhasedReviewCard` 一键推进下一批/回填微调）、**输入框上方单行协作进度栏与上浮清单**（`WorkingStatusBar`）、**交付成品与过程草稿自动分层**（`DeliverableFilesCard` / `FileManagerPanel`）、**委派步骤持久化与失败单步原地重试**（`delegation_steps`），以及**交付偏好学习闭环**（`PreferenceLearningBar` 一键写入个人私有记忆）。
   - 内置 `campus-bk-research`（职业本科分步调研与三批 Markdown 附件/调研报告成稿规程）等垂域技能，通过 `npm run eval:survey-bot` 双路径跨专业全链路编排与排版评测（V1 `63.5` → V3 `95.5` → V4 跨专业 `96.5`，16/16）。
2. **MySQL 8.0 / 达梦兼容生产库与全异步仓储**：
   - `apps/server/src/db/schema.mysql.sql` 覆盖全库 **39 张表**（含 `tenants`、`token_quota_reservations`、`delegation_steps`、`sso_consumed_tokens` 等核心表与校级治理表），实测 MySQL 8.0 两轮幂等建表 **0 告警**（`npm run db:init-mysql -- --verify-idempotent`）。
   - `apps/server/src/db/campus-mysql-repo.ts` 落地全异步 `CampusMysqlRepository` 仓储层，结合 `token_quota_reservations` + `SELECT ... FOR UPDATE` 行锁实现并发配额防超发预占、幂等结算与异常释放；`mysql-adapter.ts` 支持 `MYSQL_SSL`、`caching_sha2_password` 公钥获取、有界镜像重试队列、后台探活重连与零 Warning 1287 参数化 upsert。
   - 提供管理员诊断接口 `GET /api/admin/campus/db-health`（支持 `?reconcile=1&repair=1` 对 **18 张核心表**自动核对并补齐 SQLite ↔ MySQL 差异）；未配置 MySQL 时默认 SQLite 零配置本地开发模式。
3. **32+1 项红队安全加固（多租户零越权上线门禁）**：
   - 完整闭环 33 项红队审计发现（详见 [docs/reviews/redteam-audit-20261224.md](docs/reviews/redteam-audit-20261224.md)）：
     - 跨院系/专业/项目/连接器/Bot 全链路权限与 IDOR 防护，个人记忆（`user_memories`）与 Bot 个人备忘（`bot_notes`）严格按 `tenant_id + user_id` 私有隔离；
     - `campusToken` 强制有限正数 `exp` 与 `/exchange` 单次消费防重放（二次重放返回 401）、前端同步优先剥离 URL 令牌、拒绝 `replace_with_*` 占位密钥；`X-Campus-Role: admin` 默认禁止经服务头提权（需显式 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=1`）；
     - 首次空库初始化支持 `TELO_INITIAL_ADMIN_PASSWORD`（≥8 位强口令生效，生产/MySQL 仍用默认弱口令或过短口令时启动显式告警）；
     - 统一 SSRF 防护（`TELO_ALLOW_PRIVATE_CALLBACKS=1` 仅放行 RFC1918，云元数据与本机回环永远硬拦截）、Node 22 `--permission` 脚本沙箱、`.html` 预览 `sandbox="allow-scripts"` + `connect-src 'none'`、Markdown 白名单重构 XSS 清洗与严格 CORS / `frame-ancestors` 防护。
4. **Office 双层视觉/结构质检与自修管线**：
   - `apps/server/src/deliverable-visual-qa.ts` 为 `.docx` / `.pptx` 提供 Layer A 零依赖 OOXML 结构质检与安全确定性自修（空白尾页、超宽表格、越界形状、图片断链、中文字体 `eastAsia`/`<a:ea>`、残留 Markdown、占位符与截断）+ Layer B 可选 LibreOffice/WPS 栅格化查白页；已接入 Word/PPT 导出工具并新增复用工具 `inspect_office_deliverable`。
5. **任务级开放 API（`/api/v1/tasks`）、若依嵌入与高校治理台**：
   - 若依后台直调 `POST /api/v1/tasks`、`GET /api/v1/tasks/:id`、`GET /api/v1/tasks/:id/stream`、`confirm`、`cancel`、`retry`；支持 `?embed=campus-admin&campusToken=...` 无边框嵌入若依「系统管理」。
   - 高校治理台覆盖数据总览与审计、院系与专业组织、资产统一分发、共享 Token 额度池与消费账本、开放任务监控。

## 快速启动

### 方式 1：本地零配置开发（SQLite 模式）

```bash
npm install
npm run build
npm run dev
```

### 方式 2：生产容器一键编排（Telo-Campus + MySQL 8.0）

```bash
cp .env.example .env    # 务必替换数据库密码、TELO_INITIAL_ADMIN_PASSWORD、TELO_MASTER_KEY 与若依双密钥；跨站 HTTPS iframe 嵌入若依必配 TELO_COOKIE_SAMESITE=none
docker compose up -d --build
```

### 方式 3：独立 MySQL 幂等建表与若依全链路冒烟

```bash
npm run db:init-mysql -- --verify-idempotent   # 连通校内 MySQL 并做两轮幂等建表（39 张表，0 告警）
npm run smoke:campus                           # 3 分钟跑通若依头开户 -> 共享空间 -> /api/v1/tasks -> 18 表 db-health 对账 -> SSO 防重放
```

默认访问地址：
- 前端工作台：`http://localhost:5173`（或构建后由服务端直出 `http://localhost:3100`）
- 嵌入若依「系统管理」模式：`http://localhost:3100/?embed=campus-admin&campusToken=<一次性签名令牌>`
- 初始管理员账号：`admin`（本地开发未配置 `TELO_INITIAL_ADMIN_PASSWORD` 时默认 `admin123`；生产部署务必提前配置 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD` 并在首登后改密）

## 7 道自动化质量门禁

```bash
npm run build            # 1. 全工作区编译与 Vite 生产打包
npm run typecheck        # 2. shared / server / web 全量 TypeScript 检查
npm test                 # 3. 服务端单测、红队安全回归、MySQL 异步仓储、Office 质检与 Bot 协作测试
npm run eval             # 4. 17 项 Pi Harness 自动化评测
npm run eval:survey-bot  # 5. 16 项职业本科调研 Bot 双路径跨专业编排与 Word 排版专项评测
npm run test:e2e:campus  # 6. 高校治理台全 Tab + 若依 iframe 防重放 + 沙箱预览 + XSS + 协作工作台真实浏览器 E2E
npm run smoke:campus     # 7. 实机/联调环境若依全链路与 /api/admin/campus/db-health 冒烟自检
```

## 团队对接与审查文档

- 工程架构、MySQL 39 表/18 表对账、配额与 WeKnora 熔断及 REST 路由总览：[docs/architecture.md](docs/architecture.md)
- 高校生产部署手册（本机/Docker Compose/Nginx 跨站 HTTPS iframe/双卷运维）：[docs/deployment.md](docs/deployment.md)
- 研发 5 分钟开箱联调、上线 5 步安全检查、Java 若依示例与排障指南：[docs/campus-dev-quickstart-and-troubleshooting.md](docs/campus-dev-quickstart-and-troubleshooting.md)
- 若依后端、MySQL 39 表/异步仓储、SSO 令牌签发、任务级 API 与产教本体 MCP 接入规范：[docs/campus-integration-api.md](docs/campus-integration-api.md)
- 红队安全盲审与 32+1 项加固闭环报告：[docs/reviews/redteam-audit-20261224.md](docs/reviews/redteam-audit-20261224.md)
- MySQL 8.0 并发加固与 Office 双层视觉质检审查报告：[docs/reviews/mysql-and-visual-qa-20261224.md](docs/reviews/mysql-and-visual-qa-20261224.md)
- 职业本科调研报告 Bot 盲测飞轮战报（V1→V3）：[docs/reviews/survey-bot-blind-eval-report.md](docs/reviews/survey-bot-blind-eval-report.md)
- 调研报告 Bot V4 跨专业泛化双路径评测战报（260102/280402）：[docs/reviews/survey-bot-v4-crossmajor-eval.md](docs/reviews/survey-bot-v4-crossmajor-eval.md)
- 协作分工与当前交接状态：[AGENTS.md](AGENTS.md) 与 [handoff.md](handoff.md)
