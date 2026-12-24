# Telo-Campus 高校业务系统对接规范（若依 / MySQL / 产教本体）

本文档面向后端与平台联调团队（安兆亮、王洋洋、祥波、志涛），说明如何将 Telo-Campus 作为校级垂域智能体服务端接入若依（RuoYi）与校内数据底座。

---

## 一、环境变量与 MySQL 配置

在服务器 `.env` 或容器环境中配置以下变量：

```bash
# 运行模式（高校 Web 服务端）
TELO_RUNTIME_TARGET=web
PORT=3100

# 数据库模式：mysql（生产）或 sqlite（本地零配置开发）
TELO_DB_DRIVER=mysql
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=telo_campus
MYSQL_PASSWORD=请替换为生产强密码
MYSQL_DATABASE=telo_campus
MYSQL_CHARSET=utf8mb4

# 若依后端服务间调用密钥 & 单点登录签名密钥（务必设为 32+ 位随机高熵串）
TELO_CAMPUS_SERVICE_KEY=请替换为32位以上随机密钥
TELO_CAMPUS_SSO_SECRET=请替换为32位以上随机密钥

# 若回调地址在校内私网（如 10.x / 192.168.x），可显式开启
TELO_ALLOW_PRIVATE_CALLBACKS=1
```

生产建表脚本位于：`apps/server/src/db/schema.mysql.sql`（InnoDB + `utf8mb4_unicode_ci`，兼容 MySQL 8.0 及达梦 MySQL 兼容模式）。服务启动时若配置了 MySQL 会自动执行幂等建表（`CREATE TABLE IF NOT EXISTS`），也可由 DBA 提前导入执行。

---

## 二、若依 / 高校身份认证桥接（两种接入方式）

### 方式 1：后端服务间直调（推荐用于若依 Java 后台调用任务 API）

在请求头携带 `X-Campus-Service-Key` 及当前操作教师信息，Telo-Campus 会自动开通或同步该教师账号及院系/专业归属：

| Header | 必填 | 说明 |
| :--- | :--- | :--- |
| `X-Campus-Service-Key` | 是 | 与服务端 `TELO_CAMPUS_SERVICE_KEY` 一致 |
| `X-Campus-User-Id` | 是 | 若依侧用户唯一 ID（如工号） |
| `X-Campus-Username` | 否 | 登录名（默认同 User-Id） |
| `X-Campus-Display-Name` | 否 | 姓名（中文请 URL 编码，如 `encodeURIComponent('翟老师')`） |
| `X-Campus-Role` | 否 | `admin` / `teacher`（默认） / `student` |
| `X-Campus-Dept-Code` / `X-Campus-Dept-Name` | 否 | 院系编码与名称（自动建院系并绑定成员） |
| `X-Campus-Major-Code` / `X-Campus-Major-Name` | 否 | 专业代码与名称（如 `280402` / `服装工程技术`） |

### 方式 2：若依前端 iframe 免登嵌入治理台

若依后端按以下算法用 `TELO_CAMPUS_SSO_SECRET` 签发短期令牌：

1. 构造 JSON：`{"sub":"1001","username":"admin_campus","displayName":"教务处管理员","role":"admin","deptCode":"D00","deptName":"教务处","exp":1799999999}`
2. `payload = base64url(json)`
3. `sig = base64url(HMAC_SHA256(secret, payload))`
4. `campusToken = "campus." + payload + "." + sig`

若依「系统管理」菜单直接嵌入：
```text
https://<telo-campus-host>/?embed=campus-admin&campusToken=<campusToken>
```
页面加载后会自动调用 `POST /api/auth/campus-sso/exchange` 换取 HttpOnly 会话 Cookie，并自动隐藏左侧导航栏进入纯净治理后台视图。

---

## 三、任务级开放 API（`/api/v1/tasks`）

若依业务系统不再直接启动或解析 Pi CLI，统一走以下 REST + SSE 接口：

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

- 成功返回 `202 Accepted` 及初始 `task` 对象（含 `taskId`）。
- 若所属学校/院系/专业/个人 Token 额度池超限，立即返回 `429 Too Many Requests` 并写入 `ai_audit_logs`。

### 2. 查询任务状态与交付物：`GET /api/v1/tasks/:taskId`

返回结构化状态字段：
- `status`: `queued | thinking | tool_running | waiting_clarification | waiting_approval | completed | failed | timed_out | cancelled`
- `currentPhase`: 当前阶段中文说明
- `stepCount` / `elapsedMs` / `tokenStats`
- `artifacts[]`: 本次新落盘的文件列表（含 `name`, `ext`, `sizeBytes`, `downloadUrl`）
- `pendingClarification` / `pendingApproval`: 若进入人工确认卡，直接展示给前端表单
- `logs[]`: 按序号递增的完整过程事件日志

### 3. 实时进度流：`GET /api/v1/tasks/:taskId/stream`

标准 SSE（`text/event-stream`），支持 `afterSeq` / `Last-Event-ID` 断线重放。

### 4. 人工确认 / 审定下一批：`POST /api/v1/tasks/:taskId/confirm`

- 澄清问题提交：`{ "action": "resolve_clarity", "clarityId": "...", "answers": { "q1": ["选项A"] } }`
- 工具权限审批：`{ "action": "approve", "approvalId": "..." }`
- 分批调研人工审定后继续下一批：`{ "action": "continue", "message": "第1批A1-A3已核定无误，请继续生成第2批产业与岗位附件。" }`

### 5. 取消与重试

- `POST /api/v1/tasks/:taskId/cancel`：中止运行中 Pi 会话并记录审计
- `POST /api/v1/tasks/:taskId/retry`：复用上下文与项目空间重新发起任务

---

## 四、产教本体 / 三路召回 MCP 连接器对接（祥波侧）

校级本体库与 WeKnora 三路召回服务只需暴露标准 Streamable HTTP MCP 接口（JSON-RPC 2.0，实现 `initialize`、`tools/list`、`tools/call`）：

1. 建议工具名示例：`query_ontology_positions`（按专业查岗位群与典型任务）、`query_ontology_competencies`（查能力图谱与课程映射）、`query_national_standards`（查国家教学标准与证书目录）。
2. 工具返回文本建议附带明确来源字段（文件/标准名称、年份、条款号），便于 Telo 智能体在报告中自动生成溯源标注。
3. 管理员在后台或调用 `POST /api/connectors` 选择预设 `campus-ontology-graph`，设置 `"visibility": "campus_shared"` 后，全校教师与开放任务即可直接调用，无需每人重复配置。

---

## 五、高校治理后台 API 清单（`/api/admin/campus/*`）

- `GET /api/admin/campus/overview`：全校 KPI、7 日 Token/任务趋势、院系排行、模型指标、近期审计
- `GET/POST/DELETE /api/admin/campus/org/departments` & `/org/majors` & `/org/members`：院系/专业/成员管理
- `GET/PUT/DELETE /api/admin/campus/quotas`：共享 Token 额度池策略（支持 `campus / dept / major / user` × `daily / weekly / monthly`）
- `GET /api/admin/campus/ledger`：Token 消费与预估成本账本
- `GET/POST/DELETE /api/admin/campus/resources/distribute`：模型/技能/助手/连接器/知识库统一分发
- `GET /api/admin/campus/audit` & `/tasks`：AI 审计日志与全校开放任务监控
