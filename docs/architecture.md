# Telo-Campus `v0.21.0` 工程架构与接口契约

> 本文档与 `packages/shared/src/index.ts` 共同构成 **Telo-Campus（高校垂域智能体服务端平台 · Web 校级专版）** 的工程架构说明与前后端/第三方对接契约。
> **仓库边界**：本仓库仅维护 `packages/shared`、`apps/server`、`apps/web` 与 `assets/`，不包含桌面端外壳；对双端均有益的 Pi 运行时、Harness、技能与校验机制保持模块化演进。

---

## 1. 服务运行形态、启动加载与健康契约

- **后端服务（`apps/server`）**：Node.js 22+ / Express + Pi Agent Core（`@earendil-works/pi-agent-core@1.8.0`），默认监听 `http://127.0.0.1:3100`（生产/Docker 设 `HOST=0.0.0.0`）。
  - **自动加载 `.env`**：`apps/server/src/index.ts` 启动首行引入 `load-env.ts`，自动轻量加载仓库根目录 `.env` 中未定义的键（命令行与 Docker 显式传入的环境变量始终优先，无需手动 `export`）。
- **前端开发与托管（`apps/web`）**：开发期 Vite 监听 `http://127.0.0.1:5173` 并将 `/api/*` 代理至 `3100`；生产构建后由 `apps/server` 直接托管 `apps/web/dist` 静态产物，并附带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `Content-Security-Policy: frame-ancestors 'self' <TELO_FRAME_ANCESTORS>`。
- **健康探活契约（`GET /api/health`）**：返回 `{ ok: true, brand: "Telo", edition: "campus", dbDriver: "mysql" | "sqlite", mysqlReady: boolean, version: "0.19.0", piEngine, runtimeTarget: "web", capabilities, timestamp }`，供 Docker Healthcheck 与校园网关判定 MySQL 与服务双就绪。

---

## 2. 双引擎数据库架构：MySQL 8.0 / 达梦 46 表与 18 表写穿对账

- **生产库 46 张表（0 告警幂等）**：`apps/server/src/db/schema.mysql.sql` 覆盖全部 **46 张** InnoDB + `utf8mb4_unicode_ci` 生产表（含 v0.21 新增的 `kb_folders`、`kb_wiki_pages`、`ontology_entities`、`ontology_relations`、`ontology_proposals`、`campus_feedback`、`campus_review_requests` 以及原有 39 张表：`tenants`、`users`、`auth_sessions`、`org_departments`、`org_majors`、`org_group_members`、`token_quota_policies`、`token_usage_ledger`、`token_quota_reservations`、`campus_resource_grants`、`ai_audit_logs`、`campus_tasks`、`campus_task_logs`、`delegation_steps`、`sso_consumed_tokens`、`projects`、`project_files`、`project_handoffs`、`chat_sessions`、`chat_messages`、`bots`、`chat_channels`、`channel_messages`、`knowledge_bases`、`kb_files`、`kb_chunks`、`mcp_connectors`、`user_memories`、`bot_notes` 等），已消除 `TINYINT(1)` 弃用告警，支持 `npm run db:init-mysql -- --verify-idempotent` 两轮幂等验证。
- **全异步仓储层（`CampusMysqlRepository`）**：`apps/server/src/db/campus-mysql-repo.ts` 实现组织架构、配额策略与账本、资源分发、审计日志、开放任务与连续序号 `seq` 日志、核心项目/交接/会话/消息异步 CRUD，并通过 `token_quota_reservations` + `SELECT ... FOR UPDATE` 悲观行锁杜绝高并发配额超发，以确定性主键 `led_<reservationId>` 保证结算幂等。
- **单实例运行态与 18 表写穿镜像**：开启 `TELO_DB_DRIVER=mysql` 后，单实例部署以本地 SQLite 承载低延迟同步读（含 `BEGIN IMMEDIATE` 原子配额预占），同时经 `apps/server/src/db/mysql-adapter.ts` 有界重试队列向 MySQL 执行全参数化 `ON DUPLICATE KEY UPDATE col = ?`（零 Warning 1287）写穿镜像及删除同步（含 `TABLE_PK_MAP` 主键映射与 `project_handoffs`/`org_group_members` 级联同步），并后台周期探活自愈。
- **双库对账与自动修复**：管理员调用 `GET /api/admin/campus/db-health?reconcile=1`（支持追加 `&repair=1`）前自动刷盘镜像队列，对 **18 张全校核心表**（`DEFAULT_RECONCILE_TABLES`：`tenants`、`users`、`org_departments`、`org_majors`、`org_group_members`、`token_quota_policies`、`token_usage_ledger`、`campus_resource_grants`、`ai_audit_logs`、`campus_tasks`、`campus_task_logs`、`projects`、`project_handoffs`、`chat_sessions`、`knowledge_bases`、`kb_files`、`mcp_connectors`、`bots`）执行逐表条数、缺失 ID 与账本校验并支持自动补齐。

---

## 3. 认证、若依一次性 SSO 与红队安全防线

1. **多租户与个人记忆硬红线**：
   - 全部业务表携带 `tenant_id` 与 `user_id`；`user_memories` 与 `bot_notes` 严格按 `tenant_id + user_id` 物理隔离，**永远禁止**进入院系/专业/全校共享查询。
   - 首次空库初始化支持读取 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD`（未配置时维持 `admin123` 兼容本地测试，但在生产或 MySQL 模式下会打印明确安全告警）。
2. **若依一次性 SSO 与跨站 HTTPS iframe 闭环（`apps/server/src/campus-sso.ts` / `auth.ts`）**：
   - `TELO_CAMPUS_SERVICE_KEY` 与 `TELO_CAMPUS_SSO_SECRET` 均经 `isStrongConfiguredSecret` 校验（拒绝 `<16` 位与 `replace_with_*`/`change_me*` 占位串）；默认 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=0` 禁止经 `X-Campus-Role: admin` / `X-Campus-Org-Role: campus_admin` 服务头提权；按 `external_user_id` 匹配阻断撞名接管本地管理员。
   - 一次性 `campusToken`（`campus.<base64url(json)>.<sig>`）强制有限正数 `exp`、`nbf` 与 `HS256` 校验；`POST /api/auth/campus-sso/exchange` 持久化单次消费防重放（写入 `sso_consumed_tokens` 并写穿镜像 MySQL，服务重启后未过期已消费票据仍返回 `401`），且**已消费令牌同步禁止作为 `Authorization: Bearer` 复用访问业务 API**（兼容大小写无关 `^bearer\s+` 前缀）；前端在换票请求前同步 `history.replaceState` 剥离地址栏令牌。
   - 会话 Cookie 通过 `TELO_COOKIE_SAMESITE` 控制（默认 `lax`，跨站 HTTPS iframe 嵌入若依必配 `none` 并由服务端强制附加 `Secure`，登录/SSO 换票/登出属性严格一致）；嵌入态（`?embed=campus-admin`）换票失败或会话 401 时，前端向父窗口发送脱敏 `postMessage({ type: 'telo:auth-expired', source: 'telo-campus', reason })` 触发若依自动刷新票据。
3. **CORS、CSP、SSRF、沙箱与 XSS 红队防线**：
   - `TELO_ALLOWED_ORIGINS` 与 `TELO_FRAME_ANCESTORS`（支持 `https://*.campus.edu.cn` 子域通配）自动剔除尾斜杠并在格式非法时打印启动告警；生产禁用通配反射。
   - 统一 `apps/server/src/ssrf.ts` 永久拦截云元数据（`169.254.169.254`/`100.100.100.200` 等）与本机回环（`127.0.0.1`/`::1`）；`TELO_ALLOW_PRIVATE_CALLBACKS=1` 仅放行 RFC1918 私网段，可叠加 `TELO_ALLOWED_CALLBACK_HOSTS` 精确收窄回调主机白名单；Webhook 强制 `maxRedirects: 0` 禁用重定向。
   - 项目脚本执行启用 Node 22 `--permission` 沙箱（Web 服务端默认禁用 Python 沙箱）；`.html` 项目文件预览强制 `sandbox="allow-scripts"` + `connect-src 'none'`；Markdown 渲染采用白名单清洗阻断 `<script>` / `<img onerror>` / `javascript:`；所有模型 Key、IM/连接器/SSO 凭据使用 AES-256-GCM 静态加密落盘。

---

## 4. 开放任务引擎、高校治理后台与资产分发

### 4.1 任务级开放接口（`/api/v1/tasks/*`，`apps/server/src/campus-tasks.ts`）
- `POST /api/v1/tasks`：异步提交任务（`202 Accepted`），实施全局并发（`TELO_MAX_CONCURRENT_CAMPUS_TASKS`，默认 50，范围 1–500）与单用户并发（`TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER`，默认 5，范围 1–20）双上限校验、原子配额预占（超限 `429`）、技能/Bot/模型授权校验以及 `selectedKbIds` 权限过滤与持久化。
- `GET /api/v1/tasks` & `GET /api/v1/tasks/:taskId`：支持默认个人视图、`scope=dept`（`dept_admin` 限定 `adminDeptIds` 所辖院系，普通教师 `403`）与 `scope=campus`（仅 `admin`）；非管理员读取 `callback_failed` 日志自动脱敏内网地址与底层异常。
- `GET /api/v1/tasks/:taskId/stream`：标准 SSE，支持 `afterSeq` / `Last-Event-ID` 断线重放、30s 心跳与连接上限（单任务 10 / 全局 200）。
- `POST /api/v1/tasks/:taskId/confirm` / `cancel` / `retry`：支持工具审批、澄清确认与分阶段审定续跑（自动重置阶段步数与时钟并保留原任务已鉴权 `selectedKbIds`）；已取消/已失败/已超时/运行中任务拒绝续跑（`409`），续跑同步复检并发上限、Bot/Skill 授权与额度预占。
- **全终态与暂停态 HMAC Webhook**：`completed`（`campus.task.finished`）、`failed`、`timed_out`、`cancelled`、`waiting_clarification`、`waiting_approval` 均推送 `X-Telo-Event`、`X-Telo-Delivery-Id`（5xx 退避重试 1 次保持幂等）、`X-Telo-Timestamp` 与 `X-Telo-Signature`（`sha256=HMAC_SHA256(serviceKey, timestamp + "." + rawBody)`），失败写入任务日志 `callback_failed` 与 `ai_audit_logs`。

### 4.2 高校商用 4 大类治理后台（`/api/admin/campus/*`，均强制 `requireAdmin`）
- **Monkey AI 风格 4 大类左侧导航（Telo Theme 3 暖纸/深炭统一视觉）**：① **数据分析**（`/analytics`：Token 消耗量、会话总量、今日新建会话、活跃会话、7/30 天趋势与院系排行）；② **使用记录**（`/usage-records` 默认仅元数据且原文预览受安全开关管控 + 实时任务台监控 + `/ledger/export.csv` + `/audit`）；③ **资源管理**（大模型与四级额度池、内置本体库专业权限绑定与冲突提案、数字员工与资产分发、技能、WeKnora/Ontology MCP 连接器熔断复位、校级规则）；④ **系统设置**（组织与权限、身份认证、审核中心批准/驳回/一键回滚、安全设置含默认折叠运维灯、全局公告横幅 `/api/campus/notice-banner`、师生反馈闭环 `/api/feedback`）。后端保留 `/db-health` 与 `/harness-*` 接口供运维脚本调用，不在商用管理后台前端暴露。
- `GET /api/admin/campus/overview`：全校 KPI、7 日 Token/任务趋势、院系排行、模型统计与近期审计（附 `dbMode` 存储模式）。
- `GET /api/admin/campus/db-health`：MySQL 连接池、`mysql-primary` 权威主库启动回填状态（`primaryAuthoritative` / `primaryBootstrap`）、镜像队列与 18 表对账/修复快照（普通教师 `403`）。
- `GET/PUT /api/admin/campus/harness-metrics` & `/harness-policy`：独立 Harness 运行观测（近 N 天前缀缓存命中率、分模型步数/耗时/成功率、旧工具裁剪与配对安全压缩计数）及热更新运行策略（`tenant_governance.config_json.harnessPolicy`）。
- `GET/POST/DELETE /api/admin/campus/org/departments`、`/org/majors`、`/org/members` 及 **`DELETE /api/admin/campus/org/members/:id`**：统一经 `CampusDataStore`（`apps/server/src/db/campus-store.ts`）在 `mysql-primary` 模式下直读 MySQL 并同步写穿（支持 `TELO_MYSQL_STRICT=1` 严禁静默降级）；院系/专业删前若仍关联专业或成员归属返回 `409 Conflict` 精确中文提示。
- `GET/PUT/DELETE /api/admin/campus/quotas` & `GET /api/admin/campus/ledger`：支持 `campus / dept / major / user` × `daily / weekly / monthly` 四级额度池与全入口消费账本（覆盖对话、开放任务、`/prompt/enhance`、`/prompt/predict-next`、`/btw`、IM、定时任务、微信，以及 `delegate_subrun`、`auto_title`、`memory_extract`、`bot_quick_create`、`kb_vlm_ocr` 5 类专项入口；`delegate_to_bot` 子运行前执行原子预检/预占并在成功或异常部分消耗后幂等结算，`auto_title`/`memory_extract` 超额自动回退本地规则标题或优雅跳过）。
- `GET/POST/DELETE /api/admin/campus/resources/distribute`：统一分发 `model`、`skill`、`bot`、`connector`、`kb` 五类资产，**五类资产全部在运行时真生效**；共享知识库撤销授权后受 `visibility / dept_id / major_id` 硬兜底保护，**绝不 Fail-Open**（退回 `personal` 自动清理旧授权）。
- `GET /api/admin/campus/audit` & `GET /api/admin/campus/tasks`：全校 AI 审计日志与开放任务排障监控。

---

## 5. 多 Bot 协作、后台流式续传、内置资产与校验器

- **多 Bot 与专家团体系**：内置总协调者 `Telo Bot`、可复用专职助手与专业协作团（首推 `renpei-research-team` 职业本科专业调研与人培编审团），支持 `POST /api/bots`、`PATCH /api/bots/:id`、`DELETE /api/bots/:id`、`POST /api/bots/quick-create`、`POST /api/bots/teams/:slug/install` 及 `GET /api/bots/runs`；非管理员禁止改写内置或全局助手，新建助手默认归属创建者。
- **`BackgroundRunManager` 后台流式续传**：会话与频道执行由 `apps/server/src/run-manager.ts` 托管在服务端后台运行，支持浏览器刷新/断线后通过活动任务列表重新挂载 SSE 流继续接收输出，支持 `POST /api/channels/:id/steer` / `/sessions/:id/steer` 流中插话与 `/abort` 中止。
- **独立模块化 Harness 子系统（`apps/server/src/harness/`）与可插拔工具注册表（`apps/server/src/tools/`）**：
  - `harness/` 拆分为 `policy.ts`（租户级热调优策略）、`protocol.ts`（前缀缓存规范化与 DeepSeek 思考模式协议适配）、`prompt-builder.ts`（纯静态系统提示前缀 + 每轮临时动态上下文分离，保证多轮历史 KV 前缀缓存不打穿）、`tool-spill.ts`（超大工具输出到达即落盘 + `read_tool_spill` 按编号关键词/行号按需回查，历史只追加不回改）、`context-manager.ts`（临时上下文挂载 + 压近阈值兜底裁剪 + `toolCall/toolResult` 成对安全压缩）、`cache-audit.ts`（连续两轮前缀缓存漂移体检与提示词分项拆账）、`guard.ts`（`HarnessGuard` 步数/超时/Token/防循环守卫 + `checkToolExecutionPolicy` 统一执行拦截 + 轻量 Hook 注册表）、`telemetry.ts`（`cache_read_tokens / cache_write_tokens` 持久化与分模型观测聚合）；
  - 35 项内置工作区工具已从 `pi-runtime.ts` 彻底拆分为 `tools/` 下 5 个按域解耦模块（`knowledge-tools`、`interaction-tools`、`file-tools`、`office-tools`、`web-tools`），通过 `registerWorkspaceToolModule` 插件式装配；
  - `edition-policy.ts` 提供高校 Web 生产版/个人桌面版能力边界策略，避免个人微信/本地浏览器桥在严格高校集群模式越界拉起；
  - 前端提供「数字员工协作空间（`MessagesView`，适合调研/人培等跨环节多助手协同）」+「统一任务引导台（`ChatWorkspace` + `TaskLauncherHome`，合并办公与教学资源创作 6 大场景胶囊，自动挂载对应 Skill 标签并填入结构化模板，发送即进入单任务对话流）」+「高校治理与 Harness 观测台（`CampusAdminConsole`）」三视图布局，样式按 8 个领域 CSS 模块拆分维护。
- **单轨统一资产目录与技能分层（`assets/skills/`）**：
  - 历史 `assets/roles/` 目录已彻底退役合并至单轨真源 `assets/skills/`（全量 75 项内置技能与专业角色包，全部通过 `read_skill_reference` 按需加载），按 `campus-core`（高校核心必装）、`office-general`（通用办公）、`extended`（扩展技能）三级分层呈现与筛选；
  - `run_role_validator` 异步执行白名单校验脚本（`apps/server/src/catalog.ts` 直接指向 `assets/skills/<slug>/scripts/`，经 `detectPythonRuntime()` 自动适配 Linux `python3` / Windows `python`/`py -3`，严格收窄子进程环境变量白名单），覆盖全部 5 个校验器：
    - `check_plan.py`：高职专科默认模式 + `--profile vocational-bachelor` 职业本科五大硬红线（实践 `>60%`、选修 `>10%`、公基 `>25%`、专业拓展双性质、三维守恒 + `BK` 12/14 位编码 + 有效统计集合 `S_eff`）；
    - **`check_provincial_7tables.py`**：省厅 7 张职业本科导入表（`TPL-01 ~ TPL-07`）零依赖校验（内置 `--stdlib-xlsx` 纯 `zipfile + xml` 解析器，无 `openpyxl` 容器直接可用）；
    - `deck_check.py`、`lesson_check.py`、`review_check.py`；
    - 统一退出码：`0` = 通过（或仅预警），`1` = 规则不通过（硬阻断），`2` = 输入文件/工作表/表头错误。

---

## 6. 知识库检索、WeKnora 并发熔断与 Office 双层视觉质检

- **知识库权限与外部隔离（`apps/server/src/kb.ts`）**：
  - 仅操作 Telo 自身映射的合法知识库，外部 WeKnora 建库统一使用 `[Telo]` 前缀；所有需要屏蔽的外部历史知识库通过 **`TELO_PROTECTED_EXTERNAL_KB_IDS`**（逗号分隔 UUID，大小写不敏感）在服务端强制过滤，禁止展示、检索或删改；
  - 共享知识库仅允许管理员或 `dept_admin` 创建/维护，访问同时校验 `visibility / dept_id / major_id` 与 `campus_resource_grants`（`kb_official_*` 保持零配置全校可用）；
  - **受控并发 + 2-strike 主机熔断 + 单库 15s 隔离**：外部 WeKnora 多库检索默认并发度 4、单次超时 `TELO_WEKNORA_SEARCH_TIMEOUT_MS=4500`（范围 `100–30000`），全部 `fetch` 定时器在 `finally` 清理；同批存在健康库时仅对异常单库执行 15s 隔离（`weknoraKbQuarantineUntil`，`min(ttlMs, 15000)`，按租户+URL+库 ID 隔离），连续 2 次失败（2-strike）或网络不可达时触发主机级熔断（`TELO_WEKNORA_CIRCUIT_BREAKER_MS=30000`）并 `<100ms` 降级内建本地检索（HTTP 400/401/403/404 与 HTTP 200 非法 JSON 不误触熔断，外部结果 `score` 兼容合法 `0` 并安全兜底排序，管理端修改引擎配置或测试连通自动重置熔断）。
- **内置多租户本体引擎、双 MCP 协同与知识库 4 视图/2 视图工作台（`apps/server/src/ontology/`）**：
  - 同库多租户落地 `kb_folders`、`kb_wiki_pages`、`ontology_entities`、`ontology_relations`、`ontology_proposals`（SQLite 与 MySQL DDL 双端齐平），幂等预置「全校公共底座｜国家职本与产教政策本体库」（`campus_shared`）与「服装工程技术（280402）专业本体库」（`major_shared`，绑定 D01/280402）；
  - 暴露标准 HTTP JSON-RPC 2.0 本体 MCP 端点 **`POST /api/mcp/ontology`**（与 WeKnora 构成双 MCP 协同），服务端强制按 `tenant_id + dept_id + major_id + orgRoles` 注入可见范围，阻断跨专业越权读取；内置本体库对普通教师硬只读（写接口返回 `403`）；
  - 支持双轨自动化本体更新：结构化导入（`/ontology/ingest-structured`）与高置信度政策/OSTA 增量抽取（`/ontology/extract-doc`）自动生效，修改已确认实体或低置信度候选自动进入 `ontology_proposals` 供管理员在「审核中心」批准、驳回或一键回滚；
  - 前端知识库详情页对内置本体库开启 4 视图（`文档`+目录树 | `Wiki` | `语义图谱` | `本体图谱`），个人库聚焦 2 视图（`文档`+目录树 | `Wiki`），交互式图谱画布支持拖拽/缩放/类型筛选与右侧节点详情抽屉。
- **产教本体与共享连接器（`apps/server/src/connectors.ts`）**：
  - 支持标准 Streamable HTTP MCP 端点（含 `campus-ontology-graph` 预设）与博查/Tavily 共享搜索连接器，支持四档高校可见性（`private` / `major_shared` / `dept_shared` / `campus_shared`），并与 `campus_resource_grants` 联动生效。
- **Office 双层视觉/结构质检（`apps/server/src/deliverable-visual-qa.ts`）**：
  - **Layer A（零依赖 OOXML 质检与自修）**：自动集成至 `export_office_document`、`create_pptx_deck`、`edit_pptx_deck`、`patch_docx_section`，移除空白尾页、压缩超宽表格、回拉越界形状（含 `30000 EMU` 全幅背景容差）、补齐中文字体 `eastAsia`/`<a:ea>`、清洗残留 Markdown 符号并巡检断链/占位符；
  - **Layer B（可选栅格查白页）**：自动探测本机 LibreOffice 或读取 `TELO_OFFICE_RENDERER_BIN`，无渲染器时优雅降级不阻断交付；另提供独立工具 `inspect_office_deliverable` 供按需复检修复。

---

## 7. 优雅异步停机顺序（防丢数与防库锁）

`apps/server/src/index.ts` 与 `apps/server/src/app.ts`（`closeAsync`）在收到 `SIGINT` / `SIGTERM` 后严格按以下顺序优雅退出（外层 8000ms `.unref()` 硬超时兜底）：
1. **先排空在途 HTTP 请求**：调用 `server.close()` 与 `server.closeIdleConnections()` 停止接收新连接，等待在途请求完成（最多 3000ms），此时 SQLite 与 MySQL 连接池保持开放，避免在途写请求报库已关闭错误；
2. **停止后台组件与超时回收浏览器**：停止定时调度器、微信/IM 接入、开放任务控制器、扩展桥与后台运行器，并以 `timeoutMs` 为界并发回收浏览器引擎；
3. **刷盘 MySQL 镜像队列并关库**：等待 `mysqlPool.close()` 完成有界写穿队列刷盘并执行 `pool.end()`，最后安全关闭本地 SQLite。

---

## 8. 核心 REST API 路由总览

| 模块 | 路径前缀 | 关键能力 |
| :--- | :--- | :--- |
| 健康与认证 | `/api/health`、`/api/auth/*` | 健康探活、本地登录/注册/登出、若依一次性 `POST /api/auth/campus-sso/exchange`、`GET /api/auth/me`（含 `orgRoles`） |
| 设置与模型 | `/api/settings`、`/api/providers` | 全局指令重置（`assets/presets/AGENT.md`）、OpenAI/Anthropic 服务商管理、模型在线扫描、运行时模型分发过滤 |
| 项目与预览 | `/api/projects/*`、`/api/project-groups/*` | 四档高校可见性、项目文件上传/下载、多模态预览（含 `.html` 沙箱）、划词/单元格/图片批注、快照 Diff 与一键回退 |
| 对话与多 Bot 频道 | `/api/sessions/*`、`/api/channels/*`、`/api/bots/*` | SSE 流式对话、后台续传、流中插话 `/steer`、`@助手` 路由、委派重试、`/compact`、`/export`、`/btw`、`/prompt/enhance`、`/prompt/predict-next` |
| 角色、技能与插件 | `/api/experts/*`、`/api/skills/*`、`/api/plugins/*`、`/api/connectors/*` | 单轨 `assets/skills/` 75 项技能与分层筛选、运行时分发过滤、HTTP MCP 连接器与共享搜索连接器 |
| 知识库与记忆 | `/api/knowledge-bases/*`、`/api/memories/*` | 知识库 CRUD、项目文件一键沉淀、WeKnora 并发熔断检索、严格私有个人记忆 |
| 定时任务与 IM | `/api/scheduled-tasks/*`、`/api/im/*` | 周期调度试跑与日志、微信/钉钉/飞书/企微/QQ 回调网关（均接入配额结算） |
| 开放任务 API | `/api/v1/tasks/*` | 异步任务提交、个人/院系/全校范围查询、SSE 续传、`/confirm` 守卫、`/cancel`、`/retry`、HMAC Webhook |
| 系统与高校治理台 | `/api/admin/*`、`/api/admin/campus/*` | 用户/SSO 治理、全校概览、`db-health` 主库/对账状态、`harness-metrics`/`harness-policy` 观测调优、院系/专业/成员、四级额度池与账本、五类资产分发、审计与任务监控 |
