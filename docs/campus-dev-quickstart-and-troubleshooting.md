# Telo-Campus 研发 5 分钟开箱联调与排障指南（v0.19.0）

> 适用对象：安兆亮（后端 / MySQL / 运维部署）、王洋洋（若依系统集成 / 前端嵌入 / 业务接口联调）、祥波（产教本体三路召回 / WeKnora 接入）。
> 当前基线：`Telo-Campus v0.19.0`（Node.js 22+、MySQL 8.0 / 达梦兼容 **39 张表 0 告警幂等** + `CampusMysqlRepository` 全异步仓储 + SQLite 零配置本地开发模式 + **32+1 项红队安全加固** + Office 双层视觉质检）。

---

## 一、开箱即跑：3 种启动方式（按场景选择）

### 场景 A：本地零配置开发（最快，30 秒启动）
无需安装 MySQL，默认使用内置 SQLite：
```bash
git clone https://github.com/junlong-cloud/telo-campus.git
cd telo-campus
npm install
npm run build
TELO_CAMPUS_SERVICE_KEY=demo_service_key_32chars_local01 \
TELO_CAMPUS_SSO_SECRET=demo_sso_secret_32chars_local02 \
npm run start
```
- 工作台入口：`http://127.0.0.1:3100`
- 初始管理员：`admin`（本地未设 `TELO_INITIAL_ADMIN_PASSWORD` 时默认 `admin123` 保持测试兼容；如配置 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD` 则按该口令初始化；**切勿把 `replace_with_*` 占位串当作密钥，服务端安全校验会直接拒绝**）。

### 场景 B：直连校内已有 MySQL 8.0 / 达梦库（推荐联调环境）
```bash
cp .env.example .env
# 编辑 .env，必填：
#   TELO_DB_DRIVER=mysql
#   MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
#   MYSQL_SSL（disabled / required / skip-verify）与 MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL
#   TELO_MASTER_KEY（64 位 hex，推荐固定）
#   TELO_INITIAL_ADMIN_PASSWORD（8 位以上高熵初始口令）
#   TELO_CAMPUS_SERVICE_KEY（32 位以上随机串，不可用 replace_with_*）
#   TELO_CAMPUS_SSO_SECRET（32 位以上随机串，不可用 replace_with_*）

npm run db:init-mysql -- --verify-idempotent   # 自动建库并做两轮幂等校验（39 张表，0 告警）
npm run build
npm run start                                  # apps/server/src/index.ts 启动即自动加载仓库根目录 .env（无需手动 export；命令行/Docker 显式环境变量优先）
```
启动后检查健康状态与管理员数据库对账接口：
```bash
curl http://127.0.0.1:3100/api/health
# 预期返回："edition":"campus", "dbDriver":"mysql", "mysqlReady":true

# 管理员会话还可调用对账诊断接口（普通教师返回 403）：
# GET /api/admin/campus/db-health?reconcile=1           （核对 SQLite <-> MySQL 逐表条数与缺失 ID）
# GET /api/admin/campus/db-health?reconcile=1&repair=1  （自动补齐 MySQL 缺失行）
```

### 场景 C：Docker Compose 一键生产编排（自带 MySQL 8.0）
```bash
cp .env.example .env    # 务必完成下方「上线前 5 步安全检查」并替换 MYSQL_ROOT_PASSWORD / MYSQL_PASSWORD
docker compose up -d --build
docker compose ps       # 等待 mysql 与 telo-campus 均变为 healthy（telo-campus 健康检查已校验 MySQL 就绪）
```
- **开箱自动适配**：仓库已配 `.dockerignore` 自动屏蔽宿主机 `node_modules/`、`data/`、`.env` 与 `.git/`；`docker-compose.yml` 默认将内置 MySQL 端口仅绑定在 `127.0.0.1:${MYSQL_HOST_PORT:-3306}:3306`（防止 Linux Docker iptables 绕过 `ufw` 暴露 `0.0.0.0:3306`；确需跨机直连可通过 `MYSQL_BIND_HOST` 显式改为指定内网 IP），并已透传 `TELO_COOKIE_SAMESITE`、`TELO_TRUST_PROXY`、`TELO_ALLOWED_CALLBACK_HOSTS`、`TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER`、`TELO_WEKNORA_CIRCUIT_BREAKER_MS` 与 `TELO_WEKNORA_SEARCH_TIMEOUT_MS`，同时自动将容器内数据库指向内置 `mysql:3306`（无需手动把 `.env` 中的 `MYSQL_HOST=127.0.0.1` 改成 `mysql`，同一份 `.env` 同时兼容宿主机 `npm run db:init-mysql` 与 Docker Compose；如需容器直连外部校级 MySQL，可额外设置 `DOCKER_MYSQL_HOST` / `DOCKER_MYSQL_PORT`）。
- **多实例/隔离联调**：未硬编码 `container_name`，可直接用 `PORT=3199 MYSQL_HOST_PORT=33099 TELO_HOST_DATA_DIR=/tmp/telo-staging docker compose -p telo-staging up -d --build` 在同机起独立验证栈，测完用 `docker compose -p telo-staging down -v --rmi local` 一键回收。
- **宿主机 WeKnora 连通**：`.env.example` 默认注释 `WEKNORA_BASE_URL`，在 Docker Compose 内自动回退到 `http://host.docker.internal:8080`（已配置 `extra_hosts: host.docker.internal:host-gateway`）；未填 `WEKNORA_API_KEY` 或端口离线时自动安全降级至内建检索。
- **双卷成对备份与重置运维红线**：宿主机 `./data` 目录（含 SQLite `teachcub.db`、上传附件与 `.master-key`）与 MySQL `mysql_data` 卷必须**成对备份、恢复或重置**，**严禁单独清空 `./data`（本地 SQLite）后直接连接旧 `mysql_data` 卷**。否则空 SQLite 重新初始化 `admin` 与内置助手时会生成全新随机主键 `id`，写穿镜像命中 MySQL 二级唯一键（如 `uq_users_tenant_username`、`uq_bots_tenant_slug`）而保留旧主键，导致 `db-health?reconcile=1` 长期 `inSync: false` 且 `repair=1` 无法自愈。

---

## 二、生产上线前 5 步强制安全检查（32+1 项红队加固门禁）

进校部署前请按顺序逐项确认（完整 33 项审计明细见 [docs/reviews/redteam-audit-20261224.md](reviews/redteam-audit-20261224.md)）：
1. **高熵随机密钥**：生产 `.env` 必须配置 32+ 位随机 `TELO_CAMPUS_SERVICE_KEY`、`TELO_CAMPUS_SSO_SECRET` 与 64 位十六进制 `TELO_MASTER_KEY`；`replace_with_*` / `change_me*` / `< 16` 位占位串会被 `isStrongConfiguredSecret` 自动拒绝。
2. **初始强口令与首次改密**：首次初始化空库前务必配置 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD`（MySQL 或 `NODE_ENV=production` 未配置弱口令或配置过短口令时，启动会打印明确安全告警），首次登录后在管理后台复核或改密。
3. **CORS、iframe 白名单与跨站 Cookie**：配置 `TELO_ALLOWED_ORIGINS` 与 `TELO_FRAME_ANCESTORS` 为学校正式域名（如 `https://ruoyi.campus.edu.cn`，`TELO_FRAME_ANCESTORS` 支持 `https://*.campus.edu.cn` 通配子域；两者均会自动剔除尾斜杠并在格式非法时打印告警日志），开启 HTTPS 反代并透传 `X-Forwarded-Proto: https`（或设 `TELO_COOKIE_SECURE=1`）；若若依与 Telo-Campus 跨站通过 HTTPS `<iframe>` 嵌入，**务必配置 `TELO_COOKIE_SAMESITE=none`**（服务端自动强制 `SameSite=None; Secure`）。
4. **私网回调白名单、并发限流与服务头提权收口**：保持 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=0`（默认禁止 `X-Campus-Role: admin` 服务头提权）；若依需要内网 Webhook 回调时设置 `TELO_ALLOW_PRIVATE_CALLBACKS=1` 并**强烈建议配置 `TELO_ALLOWED_CALLBACK_HOSTS`** 精确收窄允许回调的主机/域名白名单（如 `ruoyi.campus.edu.cn,10.0.0.12`，阻断校内盲 SSRF 端口探测；云元数据 `169.254.169.254`/`100.100.100.200` 与本机回环永远硬拦截，且禁用重定向）；按校级容量配置 `TELO_MAX_CONCURRENT_CAMPUS_TASKS`（全局默认 50，范围 1–500）与 `TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER`（单用户默认 5，范围 1–20）。
5. **外部 WeKnora 历史库隔离**：将所有不希望被 Telo-Campus 展示或删改的外部 WeKnora 知识库 UUID 配入 `TELO_PROTECTED_EXTERNAL_KB_IDS`（逗号分隔，大小写不敏感）。

---

## 三、3 分钟全链路冒烟与 7 道质量门禁

服务启动后另开终端执行：
```bash
TELO_BASE_URL=http://127.0.0.1:3100 \
TELO_CAMPUS_SERVICE_KEY=<你的SERVICE_KEY> \
TELO_CAMPUS_SSO_SECRET=<你的SSO_SECRET> \
npm run smoke:campus
```
脚本会依次实测并严格断言 HTTP 状态码：
1. `GET /api/health` 确认 `edition: "campus"` 与数据库状态；
2. 携带 `X-Campus-Service-Key` + 教师院系/专业头调用 `GET /api/auth/me` 自动开户并同步组织；
3. `POST /api/projects` 创建 `major_shared` 专业共享空间；
4. `POST /api/v1/tasks` 提交任务级开放接口任务并回查 `GET /api/v1/tasks/:taskId`；
5. 普通教师调用 `GET /api/admin/campus/db-health` 断言返回 `403`；
6. 签发带 `exp` + `jti` 的 `campus.<payload>.<sig>` 令牌调 `POST /api/auth/campus-sso/exchange` 换取 Cookie，断言**同一令牌二次重放返回 `401`**，再拉取 `/api/admin/campus/overview`；
7. 管理员调用 `GET /api/admin/campus/db-health` 与 `?reconcile=1` 断言返回 `200` 及完整健康快照；
8. 签发一枚**全新未使用**的一次性令牌，打印可直接粘贴到浏览器或若依 iframe 菜单验证的 `?embed=campus-admin&campusToken=...` 免登链接。

完整 7 道质量门禁（改代码及发版前全跑）：
```bash
npm run build            # 1. 构建 shared / server / web
npm run typecheck        # 2. TypeScript 全量检查
npm test                 # 3. 服务端全量单测、红队安全回归(RedTeam-1~4)、MySQL异步仓储与Office质检、Bot协作测试
npm run eval             # 4. 17 项 Pi Harness 评测
npm run eval:survey-bot  # 5. 16 项职业本科调研 Bot 双路径跨专业编排与 Word 排版专项评测
npm run test:e2e:campus  # 6. 高校治理台全 Tab + 若依 iframe 防重放 + .html 沙箱 + Markdown XSS + 协作工作台浏览器 E2E
npm run smoke:campus     # 7. 实机/联调环境若依全链路与 db-health 冒烟（另附通用回归 npm run test:e2e）
```

---

## 四、若依 Java 后端开箱联调套件（零外部依赖，JDK 11+ 直接可用）

> 完整可直接复制到若依工程的 3 个标准库参考类见 [`docs/ruoyi-integration-examples/`](./ruoyi-integration-examples/README.md)：
> - [`TeloCampusSsoSigner.java`](./ruoyi-integration-examples/TeloCampusSsoSigner.java)：签发带 `exp` + `jti` 一次性 `campusToken` 并拼接 `?embed=campus-admin&campusToken=...`；
> - [`TeloCampusTaskClient.java`](./ruoyi-integration-examples/TeloCampusTaskClient.java)：自动编码中文 Header、提交任务、`scope=dept` 院系任务查询、轮询/SSE 断线续传、`/confirm` 阶段审定续跑、取消与重试；
> - [`TeloWebhookVerifier.java`](./ruoyi-integration-examples/TeloWebhookVerifier.java)：恒定时间校验 `X-Telo-Signature`（`sha256=HMAC_SHA256(serviceKey, timestamp + "." + rawBody)`）与 `X-Telo-Timestamp` 防重放窗。

### 1. 签发一次性 iframe 免登令牌（`campusToken`）
请直接将 [`docs/ruoyi-integration-examples/TeloCampusSsoSigner.java`](./ruoyi-integration-examples/TeloCampusSsoSigner.java) 复制到若依工程（如 `com.ruoyi.telo` 包，零外部依赖、纯 JDK 11+ 标准库），按以下方式签发并拼接 iframe 免登地址（更多调用示例见 [`docs/ruoyi-integration-examples/README.md`](./ruoyi-integration-examples/README.md)）：
```java
String token = TeloCampusSsoSigner.sign(
    TeloCampusSsoSigner.SsoClaims.builder("1001", "admin_campus")
        .displayName("教务处管理员")
        .role("admin")
        .dept("D00", "教务处")
        .orgRole("campus_admin")
        .build(),
    ssoSecret, // 与服务端 TELO_CAMPUS_SSO_SECRET 一致（>=16 位高熵随机串，禁止 replace_with_* 等占位串）
    300        // 生产推荐 <= 300 秒短期有效，单次消费且持久化防重放
);
String iframeUrl = TeloCampusSsoSigner.buildCampusAdminEmbedUrl("https://telo.campus.edu.cn", token);
```
> 提示：如需同步专业归属，调用 `.major(majorCode, majorName)` 时必须同时传入 `.dept(deptCode, deptName)`。
若依前端菜单 iframe 地址：
```text
https://<telo-campus-domain>/?embed=campus-admin&campusToken=<sign返回值>
```
> 安全机制说明：
> 1. `exp` 为**强制有限正数时间戳**（生产推荐 `ttlSeconds <= 300`），缺少或过期均会被拒绝；`/api/auth/campus-sso/exchange` 为**持久化单次消费防重放**（落库 `sso_consumed_tokens` 并写穿镜像 MySQL，服务重启后未过期已消费票据仍不可重放），同一令牌二次使用返回 `401`，且**已消费的 `campusToken` 同步禁止作为 `Authorization: Bearer` 复用访问业务 API**（后端服务间直调统一走 `X-Campus-Service-Key` + 教师头），每次打开 iframe 请实时签发新令牌。
> 2. 前端在发起换票网络请求**之前**就会同步执行 `history.replaceState` 从地址栏剥离 `campusToken`，并强制 `Referrer-Policy: no-referrer`，同时隐藏左侧导航栏进入无边框治理视图；换票失败会明确报错而绝不静默回落旧会话。
> 3. 已禁用通过业务 API URL 携带 `?campusToken=` 直连，请统一使用 `/exchange` Cookie 或服务端受信任 Header。
> 4. **跨站 HTTPS iframe 必配 `TELO_COOKIE_SAMESITE=none`**：若依与 Telo-Campus 跨站部署时必须在 `.env` 配置 `TELO_COOKIE_SAMESITE=none`（自动强制 `SameSite=None; Secure`），并在若依父页面监听 `telo:auth-expired` 事件自动重新签发一次性 `campusToken`：
>
> ```javascript
> window.addEventListener('message', async (event) => {
>   if (event.origin !== 'https://telo.campus.edu.cn') return;
>   if (event.data?.source === 'telo-campus' && event.data?.type === 'telo:auth-expired') {
>     const res = await fetch('/prod-api/campus/telo/sso-embed-url', { credentials: 'include' });
>     if (res.ok) {
>       const { embedUrl } = await res.json();
>       document.getElementById('telo-admin-iframe').src = embedUrl;
>     }
>   }
> });
> ```

### 2. 若依后端调用 `/api/v1/tasks` 与 Webhook 验签注意事项
- 中文姓名、院系名、专业名**必须使用 `URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20")`** 放入 HTTP Header（`X-Campus-Display-Name`、`X-Campus-Dept-Name`、`X-Campus-Major-Name`），否则 HTTP 协议层会拒绝非 ASCII 请求头（`TeloCampusTaskClient.java` 已内置处理）。
- `X-Campus-Role: admin` / `X-Campus-Org-Role: campus_admin` 默认禁止经服务间 Header 提权（防横向失陷提权），请使用管理员 SSO 令牌或在治理后台授予管理员角色；院系管理员可通过 `X-Campus-Org-Role: dept_admin` 或后台组织绑定后调用 `GET /api/v1/tasks?scope=dept` 查询本院系任务。
- 接收全终态/暂停态 Webhook 回调（`campus.task.finished` / `failed` / `timed_out` / `cancelled` / `waiting_clarification` / `waiting_approval`）时，请直接使用原始 HTTP Body 字节调用 `TeloWebhookVerifier.verify(...)` 校验 `X-Telo-Signature` 与 `X-Telo-Timestamp`，并按 `X-Telo-Delivery-Id` 做幂等去重。
- 若若依通过跨站 HTTPS `<iframe>` 嵌入 Telo-Campus，请务必配置 `TELO_FRAME_ANCESTORS=https://<若依域名>`、`TELO_ALLOWED_ORIGINS=https://<若依域名>` 与 `TELO_COOKIE_SAMESITE=none`（服务端自动强制 `SameSite=None; Secure`），同时建议在若依父页面监听 `telo:auth-expired` 消息以便票据失效时自动刷新。

---

## 五、常见排障清单（Top 17）

| 现象 | 常见原因 | 排查与解决办法 |
|---|---|---|
| `init-mysql` 报 `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` | MySQL 8.0 默认 `caching_sha2_password` 在非 TLS 内网连接未允许公钥获取 | 确认 `.env` 设置 `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true`（非 TLS 默认已开启），或开启 `MYSQL_SSL=required` 使用 TLS |
| `/api/health` 中 `mysqlReady: false` 或双库数据有差异 | MySQL 未启动、账号密码错误、库未创建、容器网络不通，或曾单独清空 `./data`（SQLite）连旧 `mysql_data` 导致 `admin`/内置助手主键碰撞 | 先跑 `npm run db:init-mysql -- --verify-idempotent` 查具体错误；Docker 内 `MYSQL_HOST` 填 `mysql`；连通后调 `GET /api/admin/campus/db-health?reconcile=1&repair=1` 自动核对补齐；若 `users`/`bots` 仍因主键冲突长期 `inSync: false`，务必严格遵守双卷运维红线——成对恢复或成对重置 `./data` 与 `mysql_data` 卷 |
| `smoke:campus` 或 SSO 返回 `401 Unauthorized` | ① 密钥仍为 `replace_with_*` 等占位串或长度 `< 16` 被服务端自动拒用；② 客户端与服务端密钥不一致；③ `campusToken` 已过期或被二次重放 | 替换为 32+ 位高熵随机密钥并核对两端无空格换行；每次 iframe 嵌入须签发全新一次性 `campusToken` 并核对 NTP 时钟 |
| 服务头传 `X-Campus-Role: admin` 但实际账号仍是 `teacher` | C1 红队加固默认禁止经服务头提权（`TELO_CAMPUS_ALLOW_HEADER_ADMIN=0`） | 正常安全策略；管理员入口请走管理员 SSO 令牌或在后台配置，确需放开时显式设置 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=1` |
| 生产/MySQL 启动日志出现 `默认弱口令 admin123` 安全告警 | 首次空库初始化未配置 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD`（或配置过短/占位串），或库内 `admin` 仍在使用 `admin123` | 在 `.env` 配置 ≥8 位高熵 `TELO_INITIAL_ADMIN_PASSWORD`（首次空库生效），已初始化环境请立即登录管理后台修改 `admin` 密码 |
| 若依 iframe 被浏览器拦截、停在登录页或出现 401 死循环 | ① 未配置 `TELO_FRAME_ANCESTORS` 被 CSP `frame-ancestors 'self'` 拦住；② 跨站 HTTPS iframe 未设 `TELO_COOKIE_SAMESITE=none`，导致默认 `SameSite=Lax` Cookie 被浏览器拦截 | 在 `.env` 配置 `TELO_FRAME_ANCESTORS`、`TELO_ALLOWED_ORIGINS` 与 `TELO_COOKIE_SAMESITE=none`（跨站 HTTPS 必配），确保经 HTTPS 反代访问并在父页面监听 `telo:auth-expired` 自动重新换票 |
| 提交 `/api/v1/tasks` 或对话返回 `429 Too Many Requests` | 命中全校 / 院系 / 专业 / 个人 Token 额度池上限（含并发在途预占 `token_quota_reservations`） | 到「高校治理中心 → 额度池与消费账本」查看当前周期用量、消费明细并调整策略上限 |
| 教师看不到某项技能（如 `campus-bk-research`） | 管理员在「资产统一分发」将该技能限定给了其他院系或专业 | 核对教师所属院系/专业归属与「资产统一分发」授权范围 |
| 回调若依内网 `callbackUrl` 返回 `400` 被拒 | ① 未开启 `TELO_ALLOW_PRIVATE_CALLBACKS=1`；② 目标主机不在已配置的 `TELO_ALLOWED_CALLBACK_HOSTS` 白名单内；③ 指向被永久硬拦截的本机回环（`127.0.0.1`）/云元数据（`169.254.169.254`） | 校内 RFC1918 私网回调（`10.x`/`172.16.x`/`192.168.x`）请设 `TELO_ALLOW_PRIVATE_CALLBACKS=1`；如配置了 `TELO_ALLOWED_CALLBACK_HOSTS`，核对目标主机/端口或 `.domain` / `*.domain` 通配规则已加入白名单并重启；禁止回调回环与云元数据且禁用 302 跳转 |
| 删除院系或专业返回 `409 Conflict` | 删前关联保护生效：院系下仍存在关联专业或成员归属，或专业下仍存在成员归属 | 先在「高校治理中心 → 院系与专业组织」成员归属表点击「移除归属」或调用 `DELETE /api/admin/campus/org/members/:id` 解除成员归属（删院系前需同时清空其下专业），再重试删除 |
| 人培校验脚本（`check_plan.py` / `check_provincial_7tables.py`）返回退出码 `2` | 输入文件路径不存在、`.xlsx` 工作表名不匹配、文件损坏或缺少必需表头列（区别于退出码 `1` 规则不通过、`0` 通过/仅预警） | 检查传入文件名、工作表名 `--sheet` 及首 10 行必需列（`课程名称/课程类别/课程性质/学分/总学时/理论学时/实践学时/开课学期`）；职业本科课程表请以 `课程数据模板-职业本科.csv` 为底板并补齐 `课程编码`、`选修课类型`、`是否计入统计` |
| 若依未收到任务回调，或治理台任务详情出现 `callback_failed` | ① 若依回调接口返回 5xx（已自动短退避重试 1 次后仍失败）或 4xx；② 回调网关返回了 `302` 重定向（被 SSRF 防护拦截）；③ 内网防火墙不通或超时 | 在治理台「开放任务监控」点击该任务展开详情抽屉，查看 `callback_failed` 日志与「数据总览与审计」中的 `task_callback_failed` 记录，定位具体目标路径、HTTP 状态码或重定向原因 |
| 若依验签 `X-Telo-Signature` 失败 | ① 先把请求体反序列化再重新 `JSON.toJSONString` 导致字节变化；② 两端 `TELO_CAMPUS_SERVICE_KEY` 不一致或使用了 `<16` 位弱密钥（未发签名头）；③ 服务器时钟偏差超过防重放窗 | 使用 Spring `@RequestBody byte[] rawBody` 原样传入 `TeloWebhookVerifier.verify(...)`；核对两端密钥一致且同步 NTP 时钟 |
| 调用 `GET /api/v1/tasks?scope=dept` 返回 `403` | 当前用户是普通教师（未绑定 `dept_admin` 组织角色），或指定的 `deptId` 不在其 `adminDeptIds` 所辖院系内 | 在「高校治理中心 → 院系与专业组织」将目标教师绑定为对应院系的 `dept_admin`，并仅查询其所辖院系 |
| Office 视觉质检返回 Layer B `available: false` | 服务器未安装 LibreOffice / WPS 无头渲染二进制 | 正常优雅降级：Layer A（OOXML 零依赖结构质检与自修）已完整运行不阻塞交付；如需启用 Layer B 逐页栅格查白页，安装 LibreOffice 或配置 `TELO_OFFICE_RENDERER_BIN` |
| WeKnora 外部私有库需防止被 Telo 展示或删改 | 未配置隔离保护 ID | 在 `.env` 设置 `TELO_PROTECTED_EXTERNAL_KB_IDS=uuid1,uuid2`（逗号分隔，大小写不敏感）并重启服务 |
| 前端报「未配置模型服务商 / API Key」 | 首次部署尚未配置校内大模型路由 | 用管理员登录 → 左下角「设置 → 模型服务商」填入校内 OpenAI 兼容网关地址与 Key（DeepSeek 通道默认推荐 `deepseek-flash`） |
