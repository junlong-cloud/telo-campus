# Telo-Campus 项目交接文档（handoff.md）

> 最后更新：2026-12-24 | 当前版本：v0.19.0（高校垂域 Web 专版）

## 一、当前已落地能力（均已通过编译、单测与评测）

1. **双端通用升级底座（同步沉淀自 Telo v0.18.2 → v0.19）**：
   - `HarnessGuard` 支持最大 48 步及人工确认节点自动重置阶段步数与时钟（`resetPhaseBudget`）；
   - `delegate_to_bot` 新增 `compactReturn`（高密度摘要瘦身回传，完整内容仍留在专家会话与项目文件中）与 `modelTier`（`fast / default / strong` 分级选模）；
   - 技能自动注入预算放宽至单技能 3,600 字 / 总预算 6,400 字，并支持自定义/校级垂域技能自动覆盖通用 `talent-plan` 防冲突；
   - 新增内置 `campus-bk-research`（职业本科分步调研与三批 Markdown 附件生成）技能及配套规程参考。
2. **高校垂域核心改造（本次首版完整落地）**：
   - **MySQL 生产适配**：新增 `apps/server/src/db/schema.mysql.sql`（InnoDB / utf8mb4，覆盖全部核心表 + 9 张校级治理表）与 `apps/server/src/db/mysql-adapter.ts`（`mysql2` 连接池 + 启动自动建表 + 写穿镜像），同时保留 SQLite 本地零配置开发模式；
   - **三层组织与共享空间**：新增 `campus-org.ts`，实现院系/专业/成员维护，以及项目空间、项目文件、项目交接（`project_handoffs`）、MCP 连接器的 4 档可见性控制（`private / major_shared / dept_shared / campus_shared`），同时保持 `user_memories` 严格私有；
   - **若依 / 高校 SSO 桥接**：新增 `campus-sso.ts`，支持 `X-Campus-Service-Key` 受信任服务端头自动开户同步院系/专业，以及 HMAC-SHA256 签名令牌换取会话 Cookie；
   - **任务级开放 API**：新增 `campus-tasks.ts`，开放 `POST /api/v1/tasks`、`GET /api/v1/tasks/:id`、`GET /api/v1/tasks/:id/stream`（SSE）、`POST /api/v1/tasks/:id/confirm`、`cancel`、`retry`，带 Token 额度 429 自动拦截与可选回调；
   - **校级治理后台**：新增 `campus-admin.ts` + 前端 `CampusAdminConsole.tsx`，集成数据总览与审计、院系专业组织、资产统一分发、Token 额度池与消费账本、开放任务监控，并支持 `?embed=campus-admin` 无侧边栏嵌入若依「系统管理」；
   - **产教本体连接器预设**：在 `connectors.ts` 预置 `campus-ontology-graph`（三路召回 / WeKnora）与 `campus-national-standards`（国家职教标准与职业大典）两类共享连接器模板。

## 二、团队接手下一步建议

1. **安兆亮**：拉取本仓库，在测试环境配置 `.env`（`TELO_DB_DRIVER=mysql` + `MYSQL_*` + `TELO_CAMPUS_SERVICE_KEY`）联通校内 MySQL 并验证与若依联调 `/api/v1/tasks`。
2. **王洋洋**：审阅 `apps/server/src/db/schema.mysql.sql` 与 `docs/campus-integration-api.md`，在若依「系统管理」中挂接 `?embed=campus-admin&campusToken=...` 菜单入口，并在业务模块直接调用任务级开放 API。
3. **祥波**：将产教本体三路召回服务封装为 HTTP MCP 工具接口（支持 `tools/list`、`tools/call`），由管理员在连接器中心发布为全校共享连接器。
4. **后续迭代可选增强**：
   - 将 SQLite 核心业务表读写也按需升级为全异步 MySQL Repository（当前核心运行层支持 SQLite 开发 + 校级治理/任务/组织/账本 MySQL 写穿镜像）；
   - 接入学校真实 CAS / OAuth2 统一身份认证中心回调。
