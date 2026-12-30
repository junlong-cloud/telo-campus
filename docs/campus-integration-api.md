# Telo-Campus 高校业务系统对接规范（v0.19.0 · 若依 / MySQL / 产教本体）

本文档面向后端、若依业务集成与本体数据联调团队，说明如何将 **Telo-Campus v0.19.0** 作为校级垂域智能体服务端接入若依（RuoYi）、校内 MySQL 8.0 / 达梦数据库与产教本体底座。

---

## 一、环境变量与 MySQL 39 表生产配置

完整带注释模板见仓库根目录 [`.env.example`](../.env.example)。核心生产变量如下：

```bash
# 运行模式（高校 Web 服务端）
NODE_ENV=production
TELO_RUNTIME_TARGET=web
HOST=0.0.0.0
PORT=3100

# 数据库模式：mysql（生产）或 sqlite（本地零配置开发）
TELO_DB_DRIVER=mysql
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=telo_campus
MYSQL_PASSWORD=<生产强密码>
MYSQL_DATABASE=telo_campus
MYSQL_CHARSET=utf8mb4
MYSQL_SSL=disabled                    # disabled | required | skip-verify
MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true # MySQL 8.0 caching_sha2_password 非 TLS 内网连接建议 true
MYSQL_POOL_LIMIT=16
MYSQL_QUEUE_LIMIT=200
MYSQL_IDLE_TIMEOUT_MS=60000
MYSQL_HEALTH_INTERVAL_MS=30000

# 加密主密钥与初始管理员强口令（上线必配）
TELO_MASTER_KEY=<64位十六进制32字节密钥>
TELO_INITIAL_ADMIN_PASSWORD=<8位以上高熵初始口令>

# 若依后端服务间调用密钥 & 单点登录签名密钥（必须 16+ 位推荐 32+ 位高熵随机串；replace_with_* 会被服务端安全校验自动拒绝）
TELO_CAMPUS_SERVICE_KEY=<32位以上高熵随机密钥>
TELO_CAMPUS_SSO_SECRET=<32位以上高熵随机密钥>
TELO_CAMPUS_ALLOW_HEADER_ADMIN=0      # 默认禁止 X-Campus-Role: admin 服务头提权

# CORS、iframe 嵌入白名单与 Cookie 安全属性
TELO_ALLOWED_ORIGINS=https://ruoyi.campus.edu.cn
TELO_FRAME_ANCESTORS=https://ruoyi.campus.edu.cn   # 支持 https://*.campus.edu.cn 通配子域，自动剔除尾斜杠
TELO_COOKIE_SECURE=1
TELO_COOKIE_SAMESITE=none             # 跨站 HTTPS iframe 嵌入若依必配 none（自动强制 Secure）；同站或本地 HTTP 开发保持默认 lax
TELO_TRUST_PROXY=                     # 可选 Express 反向代理信任设置（如 1 / loopback / true），留空默认关闭

# 开放任务回调与并发预占配置
TELO_ALLOW_PRIVATE_CALLBACKS=1        # 仅放行 RFC1918 校内网段；云元数据与本机回环永久硬拦截，Webhook 禁重定向
TELO_ALLOWED_CALLBACK_HOSTS=          # 可选回调主机/域名白名单（逗号分隔，支持精确主机、.domain、*.domain）；配置后仅放行命中主机
TELO_MAX_CONCURRENT_CAMPUS_TASKS=50   # 全局最大并发开放任务数（默认 50，范围 1–500）
TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER=5 # 单用户最大并发开放任务数（默认 5，范围 1–20）
TELO_QUOTA_RESERVE_TOKENS=2000        # SQLite 默认 2000 / CampusMysqlRepository 默认 256，结算多退少补

# 可选：Office 双层视觉质检 Layer B 渲染器与 WeKnora 外部保护库 / 熔断窗口
TELO_OFFICE_RENDERER_BIN=             # 留空自动探测 LibreOffice，无渲染器时 Layer A 零依赖质检正常运行
TELO_PROTECTED_EXTERNAL_KB_IDS=       # 逗号分隔，大小写不敏感
TELO_WEKNORA_CIRCUIT_BREAKER_MS=30000 # WeKnora 检索断网/超时/5xx 短路熔断窗口（毫秒，默认 30000；设 0 关闭熔断）
TELO_WEKNORA_SEARCH_TIMEOUT_MS=4500   # WeKnora 单次外部检索超时（毫秒，默认 4500，范围 100–30000）
```

### MySQL 8.0 / 达梦兼容架构与全异步仓储
1. **39 张表 0 告警幂等建表**：建表脚本位于 `apps/server/src/db/schema.mysql.sql`（InnoDB + `utf8mb4_unicode_ci`，完整覆盖 `tenants`、`token_quota_reservations`、`delegation_steps`、`sso_consumed_tokens` 等全部 **39 张表**，全量消除 `TINYINT(1)` 弃用语法）。可通过 `npm run db:init-mysql -- --verify-idempotent` 做两轮幂等建表与 0 告警验收。
2. **全异步仓储层（`CampusMysqlRepository`）与并发防超发事务**：
   - `apps/server/src/db/campus-mysql-repo.ts` 已完整实现 `CampusMysqlRepository`，覆盖组织架构、配额策略与账本、资源分发、审计日志、开放任务与连续序号 `seq` 日志、核心项目/交接/会话/消息异步 CRUD；
   - `checkAndReserveTokenQuota()` 按 `id ASC` 对匹配策略行加 `SELECT ... FOR UPDATE` 悲观锁并写入 `token_quota_reservations`，彻底杜绝高并发突发超发；`settleTokenQuotaReservation()` 以确定性主键 `led_<reservationId>` 实现幂等结算不重复扣账；
   - `apps/server/src/db/mysql-adapter.ts` 使用全参数化 `ON DUPLICATE KEY UPDATE col = ?`（零 MySQL 8.0 Warning 1287），配套有界镜像重试队列（含删除同步与停机优雅刷盘）与后台探活自动重连。
3. **双库一致性自动对账与补齐**：管理员可随时调用 `GET /api/admin/campus/db-health?reconcile=1` 核对 SQLite ↔ MySQL 逐表条数、缺失 ID 与账本 Token 差额；追加 `&repair=1` 自动补齐 MySQL 缺失记录。

---

## 二、若依 / 高校身份认证桥接（两种接入方式与安全约束）

### 方式 1：后端服务间直调（推荐用于若依 Java 后台调用任务 API）

在请求头携带 `X-Campus-Service-Key` 及当前操作教师信息，Telo-Campus 自动开通或同步账号及院系/专业归属：

| Header | 必填 | 说明与安全约束 |
| :--- | :--- | :--- |
| `X-Campus-Service-Key` | 是 | 与服务端 `TELO_CAMPUS_SERVICE_KEY` 一致（须 ≥16 位非占位高熵密钥，恒定时间比对） |
| `X-Campus-User-Id` | 是 | 若依侧用户唯一 ID（优先按 `external_user_id` 匹配，阻断撞名接管本地 `admin`） |
| `X-Campus-Username` | 否 | 登录名（默认同 User-Id；仅当目标账号 `auth_source='sso'` 时允许按用户名匹配） |
| `X-Campus-Display-Name` | 否 | 姓名（中文必须 UTF-8 URL 编码，如 `encodeURIComponent('张老师')`） |
| `X-Campus-Role` | 否 | `teacher`（默认） / `student`；**`admin` 默认禁止经服务头提权**（需显式 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=1` 方可放开） |
| `X-Campus-Org-Role` | 否 | 组织内角色：`member` / `dept_admin`（院系管理员，可查 `scope=dept` 任务） / `campus_admin`（**默认禁止经服务头提权**，须 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=1`） |
| `X-Campus-Dept-Code` / `X-Campus-Dept-Name` | 否 | 院系编码与名称（自动建院系并绑定成员；中文须 URL 编码） |
| `X-Campus-Major-Code` / `X-Campus-Major-Name` | 否 | 专业代码与名称（如 `280402` / `服装工程技术`；中文须 URL 编码） |

> 停用账号约束：已在后台停用（`disabled = 1`）的账号即使携带合法 Header 或 SSO 令牌也会被立即拒绝。

### 方式 2：若依前端 iframe 免登嵌入治理台

若依后端使用 `TELO_CAMPUS_SSO_SECRET` 签发短期**一次性**令牌（必须包含有限正数 `exp`，强烈建议附带随机 `jti`）：

1. 构造 JSON：`{"sub":"1001","username":"admin_campus","displayName":"教务处管理员","role":"admin","orgRole":"campus_admin","deptCode":"D00","deptName":"教务处","jti":"<UUID>","exp":1799999999}`
2. `payload = base64url(json)`（禁止设置非 `HS256` 的 `alg` 字段）
3. `sig = base64url(HMAC_SHA256(secret, payload))`
4. `campusToken = "campus." + payload + "." + sig`

若依「系统管理」菜单直接嵌入：
```text
https://<telo-campus-host>/?embed=campus-admin&campusToken=<一次性campusToken>
```
安全行为规范与跨站 HTTPS iframe 必配项：
- **跨站 HTTPS iframe 必配 `TELO_COOKIE_SAMESITE=none`**：若若依管理后台与 Telo-Campus 不在同一站点（如 `https://ruoyi.school.edu.cn` 嵌入 `https://telo.school.edu.cn`），必须在 Telo-Campus 服务端配置 `TELO_COOKIE_SAMESITE=none`（同时配齐 `TELO_FRAME_ANCESTORS`、`TELO_ALLOWED_ORIGINS` 并确保经 HTTPS 反向代理访问）；服务端会自动强制附加 `SameSite=None; Secure`，且登录、SSO 换票与登出清除均保持完全一致的 Cookie 属性，彻底避免浏览器丢弃跨站 `SameSite=Lax` Cookie 引发 401 死循环；
- 前端在发起换票前**同步**通过 `history.replaceState` 剥离 URL 中的 `campusToken`，避免泄露至 Referer 或浏览器历史；
- 服务端 `POST /api/auth/campus-sso/exchange` 校验 `exp`/`nbf`/`HS256` 签名后，**单次消费该令牌**（同一令牌或相同 `jti` 二次重放立即返回 `401`），签发 `HttpOnly` 会话 Cookie；**已消费的一次性 `campusToken` 同步禁止作为 `Authorization: Bearer` 复用访问任何业务 API**（后端服务间直调统一走 `X-Campus-Service-Key`）；
- 业务接口已禁用 URL 查询参数 `?campusToken=` 直连鉴权；嵌入页需在 `.env` 配置 `TELO_FRAME_ANCESTORS` 放行若依父域名（支持 `https://*.campus.edu.cn` 子域通配，与 `TELO_ALLOWED_ORIGINS` 均会自动剔除尾斜杠并在格式非法时输出启动告警）；
- **父窗口监听 `telo:auth-expired` 自动刷新票据**：当嵌入态下 SSO 换票失败、跨站 Cookie 被拦截或会话中途 401 过期时，Telo-Campus 嵌入页会安全向父窗口发送 `postMessage({ type: 'telo:auth-expired', source: 'telo-campus', reason }, targetOrigin)`（载荷绝不携带任何 Token/密钥），同时在嵌入区展示重登引导卡片。若依前端父页面推荐监听示例：

```javascript
const TELO_ORIGIN = 'https://telo.campus.edu.cn';
const iframeEl = document.getElementById('telo-admin-iframe');

window.addEventListener('message', async (event) => {
  if (event.origin !== TELO_ORIGIN) return;
  const data = event.data;
  if (!data || data.source !== 'telo-campus' || data.type !== 'telo:auth-expired') return;

  // 调用若依后端实时重新签发一次性 campusToken 并刷新 iframe（禁止复用旧票据）
  const resp = await fetch('/prod-api/campus/telo/sso-embed-url', { credentials: 'include' });
  if (!resp.ok) return;
  const { embedUrl } = await resp.json();
  if (iframeEl && embedUrl) {
    iframeEl.src = embedUrl;
  }
});
```

---

## 三、任务级开放 API（`/api/v1/tasks`）

若依业务系统无需再手搓或解析 Pi CLI，统一走以下 REST + SSE 接口：

### 1. 提交智能体任务：`POST /api/v1/tasks`

```bash
curl -X POST http://127.0.0.1:3100/api/v1/tasks \
  -H "Content-Type: application/json" \
  -H "X-Campus-Service-Key: <SERVICE_KEY>" \
  -H "X-Campus-User-Id: 1001" \
  -H "X-Campus-Dept-Code: D01" \
  -H "X-Campus-Major-Code: 280402" \
  -d '{
    "title": "服装工程技术第1批调研附件",
    "prompt": "请启动280402服装工程技术第1批调研附件生成，产出A1-A3 Markdown底稿",
    "projectId": "proj_xxx",
    "skillSlug": "campus-bk-research",
    "targetBot": "telo-bot",
    "modelTier": "fast",
    "inputContext": {
      "majorCode": "280402",
      "majorName": "服装工程技术",
      "degreeLevel": "职业本科",
      "batch": 1
    },
    "timeoutMs": 300000,
    "callbackUrl": "http://10.0.0.12:8080/api/ai/callback"
  }'
```

- 成功返回 `202 Accepted` 及初始 `task` 对象（含 `taskId`）；单用户并发上限默认 5（`TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER`，范围 1–20），全局并发上限默认 50（`TELO_MAX_CONCURRENT_CAMPUS_TASKS`，范围 1–500）。
- 并发配额拦截：提交时立即执行原子在途预占（`token_quota_reservations`），超限直接返回 `429 Too Many Requests` 并写入 `ai_audit_logs`；非校级管理员禁止伪造他人院系/专业 `deptId`/`majorId`，且强制校验技能、Bot 与模型授权范围。
- 知识库鉴权与跨阶段保留：传入的 `selectedKbIds` 会严格按当前用户的可访问知识库与 `TELO_PROTECTED_EXTERNAL_KB_IDS` 过滤，无权或受保护外部库 ID 会被静默剥离（不泄漏他人私库存在性）；校验后的 `selectedKbIds` 会随任务持久化，在 `/confirm` 阶段续跑与 `/retry` 重试时自动还原（`/confirm` 也支持传入新的 `selectedKbIds` 按需覆盖并重新鉴权）。
- 回调 SSRF 防护：提交时即校验 `callbackUrl`（非法返回 `400`）；`TELO_ALLOW_PRIVATE_CALLBACKS=1` 仅放行 RFC1918 校内网段，可叠加 `TELO_ALLOWED_CALLBACK_HOSTS` 进一步收窄回调主机白名单；云元数据与本机回环永远硬拦截，推送严格禁用重定向（`maxRedirects: 0`）；非管理员读取 `callback_failed` 日志时自动隐去内网 IP/端口与底层网络异常细节。

### 2. 查询任务列表与详情：`GET /api/v1/tasks` & `GET /api/v1/tasks/:taskId`

**任务列表 `GET /api/v1/tasks`（支持多级范围查询）：**
- 默认（不传 `scope`）：仅返回当前登录用户本人提交的任务；
- `scope=dept`（**院系管理员闭环**）：仅校级管理员（`admin`）或拥有所辖院系（`org.adminDeptIds`）的院系管理员（`dept_admin`）可调用，严格限定在 `adminDeptIds` 范围内（支持附加 `deptId`、`majorId`、`status`、`limit` 过滤；查询非所辖 `deptId` 或普通教师调用均返回 `403`）；
- `scope=campus`：仅校级管理员（`admin`）可调用（非管理员返回 `403`）。

**单条任务详情 `GET /api/v1/tasks/:taskId`：**
返回结构化状态字段（仅任务所属人、对应院系管理员或校级管理员可读，越权返回 `404`）：
- `status`: `queued | thinking | tool_running | waiting_clarification | waiting_approval | completed | failed | timed_out | cancelled`
- `currentPhase`: 当前阶段中文说明
- `selectedKbIds`: 经服务端鉴权保留的关联知识库 ID 列表（若指定）
- `stepCount` / `elapsedMs` / `tokenStats`
- `artifacts[]`: 本次新落盘的文件列表（含 `name`, `ext`, `sizeBytes`, `downloadUrl`）
- `pendingClarification` / `pendingApproval`: 人工确认卡结构化载荷
- `errorMessage`: 失败或超时时的脱敏诊断信息
- `logs[]`: 按连续序号递增的完整过程事件日志（MySQL 模式由 `UNIQUE KEY (task_id, seq)` 保障并发连续；Webhook 最终投递失败会追加 `callback_failed` 日志）

### 3. 实时进度流：`GET /api/v1/tasks/:taskId/stream`

标准 SSE（`text/event-stream`），支持 `afterSeq` / `Last-Event-ID` 断线重放、30 秒心跳及连接数防泄漏上限（单任务 10 / 全局 200）。

### 4. 人工确认 / 审定下一批：`POST /api/v1/tasks/:taskId/confirm`

- 澄清问题提交：`{ "action": "resolve_clarity", "clarityId": "...", "answers": { "q1": ["选项A"] } }`
- 工具权限审批：`{ "action": "approve", "approvalId": "..." }`
- 分批调研人工审定后继续下一批：`{ "action": "continue", "message": "第1批A1-A3已核定无误，请继续生成第2批产业与岗位附件。" }`（自动重置阶段步数与时钟，并保留原任务已鉴权的 `selectedKbIds`；如需切换知识库可传 `"selectedKbIds": ["kb_xxx"]` 重新鉴权覆盖）
- **续跑安全与状态守卫**：
  - 已取消（`cancelled`）、已失败/超时（`failed` / `timed_out`）或仍在执行中的任务均拒绝续跑并返回 `409`（失败或超时任务请改调 `/retry`）；
  - 阶段续跑同样受全局/单用户并发上限（`TELO_MAX_CONCURRENT_CAMPUS_TASKS` / `TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER`，超限返回 `429`）、Bot/Skill 组织分发授权复检（无权返回 `403`）以及 Token 额度在途预占（超额返回 `429`）约束。

### 5. 取消与重试

- `POST /api/v1/tasks/:taskId/cancel`：中止运行中 Pi 会话、立即释放额度预占、推送 `campus.task.cancelled` 回调并记录审计
- `POST /api/v1/tasks/:taskId/retry`：复用原任务上下文、已授权 `selectedKbIds`、项目空间与 `callbackUrl` 重新发起任务

### 6. 全生命周期 Webhook 回调、防伪签名与排障可观测性

只要提交任务时配置了合法的 `callbackUrl`，Telo-Campus 会在**所有终态与人工暂停态**主动向业务系统推送 HTTP POST JSON 回调：

| 任务状态 | `X-Telo-Event` / `body.event` | 触发时机 |
| :--- | :--- | :--- |
| `completed` | `campus.task.finished` | 任务执行完成（100% 向后兼容） |
| `failed` | `campus.task.failed` | 模型调用或执行异常失败 |
| `timed_out` | `campus.task.timed_out` | 超过 `timeoutMs` 超时中止 |
| `cancelled` | `campus.task.cancelled` | 人工或接口主动取消任务 |
| `waiting_clarification` | `campus.task.waiting_clarification` | 触发结构化澄清卡等待业务方确认 |
| `waiting_approval` | `campus.task.waiting_approval` | 触发工具审批卡等待业务方放行 |

**回调请求头与防伪验签算法：**
- `X-Telo-Event`：上述事件名；
- `X-Telo-Delivery-Id`：单次投递唯一 ID（`whd_...`，重试时保持不变，便于若依侧幂等去重）；
- `X-Telo-Timestamp`：Unix 秒级时间戳（建议业务侧校验 ±300s 防重放窗口）；
- `X-Telo-Signature`：当服务端配置了合法强密钥 `TELO_CAMPUS_SERVICE_KEY` 时自动附带，格式为：
  ```text
  X-Telo-Signature: sha256=<lowerHex(HMAC_SHA256(TELO_CAMPUS_SERVICE_KEY, X-Telo-Timestamp + "." + rawBody))>
  ```
  验证时必须使用 HTTP 原始请求体字节并使用恒定时间比对（如 Java `MessageDigest.isEqual`）。

**重试与失败落盘排障：**
- 始终经 `fetchWithSsrfGuard` 推送并强制 `maxRedirects: 0`（严禁 302 跳转）；
- 遇瞬态网络异常或 HTTP `5xx` 至多短退避重试 **1 次**（安全策略拦截 / 302 重定向不重试）；
- 若最终投递仍失败，系统**不再静默丢弃**，而是向该任务追加非阻断过程日志 `callback_failed`，同时向 `ai_audit_logs` 写入 `action: "task_callback_failed"`（URL 中的查询凭据自动脱敏），管理员在治理台「开放任务监控」点击对应任务详情抽屉即可一眼定位原因。

> **若依 Java 开箱联调代码包**：仓库已提供零外部依赖（仅 JDK 11+ 标准库）的完整参考实现 [`docs/ruoyi-integration-examples/`](./ruoyi-integration-examples/README.md)，包含 `TeloCampusSsoSigner.java`、`TeloCampusTaskClient.java` 与 `TeloWebhookVerifier.java`，可直接放入若依工程编译联调。

---

## 四、Bot 协作 100x 与 Office 双层视觉质检能力

1. **工作台协作主界面（Track A）**：
   - 支持分阶段审定卡片（`PhasedReviewCard` 一键推进下一批 / 一键微调）、输入框上方单行协作进度栏与上浮清单（`WorkingStatusBar`）、交付成品与过程草稿自动分层（`DeliverableFilesCard` / `FileManagerPanel`）、委派步骤落库与单步原地重试（`delegation_steps`）、交付偏好学习闭环（`PreferenceLearningBar` 严格写入个人私有记忆）。
2. **Office 双层视觉/结构质检与自修（Track C2）**：
   - `export_office_document`、`create_pptx_deck`、`edit_pptx_deck`、`patch_docx_section` 均自动执行 `deliverable-visual-qa.ts` 质检与安全确定性自修（移除空白尾页、压缩超宽表格、回拉越界形状、补齐中文字体 `eastAsia`/`<a:ea>`、清洗残留 Markdown 符号，并巡检图片断链/占位符/截断）；
   - 智能体与运维也可直接调用工具 `inspect_office_deliverable` 对项目内 `.docx` / `.pptx` 执行 Layer A（零依赖 OOXML 质检）+ Layer B（可选 `TELO_OFFICE_RENDERER_BIN` LibreOffice/WPS 栅格查白页）并选择自动写回修复。

---

## 五、产教本体 / 三路召回 MCP 连接器对接（本体服务侧）

校级本体库与 WeKnora 三路召回服务只需暴露标准 Streamable HTTP MCP 接口（JSON-RPC 2.0，实现 `initialize`、`tools/list`、`tools/call`）：

1. 建议工具名示例：`query_ontology_positions`（按专业查岗位群与典型任务）、`query_ontology_competencies`（查能力图谱与课程映射）、`query_national_standards`（查国家教学标准与证书目录）。
2. 工具返回文本建议附带明确来源字段（文件/标准名称、年份、条款号），便于 Telo 智能体在报告中自动生成溯源标注。
3. 管理员在后台或调用 `POST /api/connectors` 选择预设 `campus-ontology-graph`，设置 `"visibility": "campus_shared"` 后，全校教师与开放任务即可直接调用（普通教师禁止创建或修改 `campus_shared` 连接器）。

---

## 六、高校治理后台 API 清单（`/api/admin/campus/*`，均强制 `requireAdmin`，普通教师返回 403）

- `GET /api/admin/campus/overview`：全校 KPI、7 日 Token/任务趋势、院系排行、模型指标、近期审计
- `GET /api/admin/campus/db-health`：MySQL 连接池健康快照、镜像队列指标；传 `?reconcile=1` 触发 SQLite ↔ MySQL 全量逐表对账，传 `?reconcile=1&repair=1` 自动补齐 MySQL 缺失行
- `GET/POST/DELETE /api/admin/campus/org/departments` & `/org/majors` & `/org/members`（含 **`DELETE /api/admin/campus/org/members/:id`** 解除成员院系/专业归属并同步清理 `users.dept_id/major_id` 与镜像删除 MySQL；院系/专业删前若仍有关联成员或专业返回 `409`）
- `GET/PUT/DELETE /api/admin/campus/quotas`：共享 Token 额度池策略（支持 `campus / dept / major / user` × `daily / weekly / monthly`，非法参数返回 400）
- `GET /api/admin/campus/ledger`：Token 消费与预估成本账本
- `GET/POST/DELETE /api/admin/campus/resources/distribute`：模型（`model`）、技能（`skill`）、助手（`bot`）、连接器（`connector`）、知识库（`kb`）5 类资产统一分发——**5 类资源全部已在运行时真生效**（含模型列表/路由解析、连接器调用/搜索与管理员联调测试），且共享知识库撤销分发授权后受 `visibility / dept_id / major_id` 硬兜底保护，**绝不 Fail-Open**（知识库退回 `personal` 时自动清理旧授权）
- `GET /api/admin/campus/audit` & `/tasks`：AI 审计日志与全校开放任务监控
