# Telo-Campus `v0.19.0` 高校生产部署手册

本文档面向高校信息中心、运维与后端交付团队，覆盖 **Telo-Campus v0.19.0（高校垂域 Web 服务端专版）** 的本机/直连部署、Docker Compose 双容器生产栈、Nginx HTTPS 跨站 iframe 反代以及上线运维验收流程。

---

## 一、运行前提与快速启动

### 1. 运行环境要求
- **Node.js 22+**（内置 SQLite 与原生 `--permission` 沙箱）
- **MySQL 8.0 / 达梦兼容数据库**（生产推荐；本地开发试跑可设 `TELO_DB_DRIVER=sqlite` 零配置启动）
- **Python 3（`python3`）**：用于执行人培 `check_plan.py` 与省厅 7 表 `check_provincial_7tables.py` 等校验脚本（两脚本均为纯标准库零强制第三方依赖，无 `openpyxl` 同样 100% 可用）
- **可选 LibreOffice / WPS 命令行**：启用 Office 双层视觉质检 Layer B 栅格查白页（未安装时 Layer A 零依赖 OOXML 质检与自修正常运行）

### 2. 本机直跑（直连校内 MySQL 8.0 / 达梦 或 本地 SQLite）
```bash
git clone https://github.com/junlong-cloud/telo-campus.git
cd telo-campus
cp .env.example .env
# 编辑 .env：按第二章与第六章完成密钥、数据库与域名配置

npm install
# 生产直连 MySQL 时先执行 39 张表两轮幂等初始化与 0 告警验收
npm run db:init-mysql -- --verify-idempotent

npm run build
npm run start
```
> **自动读 `.env` 说明**：`apps/server/src/index.ts` 启动时会自动加载仓库根目录 `.env` 中尚未设置的环境变量，**命令行或 Docker 显式传入的环境变量始终优先**，无需手工 `source`/逐个 `export`。

---

## 二、完整生产环境变量清单（与 `.env.example` / `docker-compose.yml` 对齐）

> 严禁将包含真实密码或密钥的 `.env` 提交进 Git。`docker-compose.yml` 已全量透传下列核心运行、数据库、安全、并发与外部检索变量。

### 2.1 运行监听与数据目录

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` | 运行环境；`production` 下启用强口令/弱密钥告警与严格 CORS |
| `HOST` | `0.0.0.0` | 监听地址（本机开发默认 `127.0.0.1`，服务器/容器设为 `0.0.0.0`） |
| `PORT` | `3100` | HTTP 服务端口 |
| `TELO_RUNTIME_TARGET` | `web` | 固定为 `web`（高校 Web 服务端专版） |
| `TEACHCUB_DATA_DIR` | `./data` | 本地 SQLite、上传文件、导出缓存与 `.master-key` 根目录（保留兼容变量名；容器内固定 `/app/data`） |
| `TELO_HOST_DATA_DIR` | `./data` | Docker Compose 宿主机持久化挂载目录（支持同机多实例隔离） |

### 2.2 数据库配置（MySQL 8.0 / 达梦 + SQLite 兼容）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TELO_DB_DRIVER` | `mysql` | 生产设为 `mysql`；本地零配置开发可设为 `sqlite` |
| `MYSQL_HOST` / `MYSQL_PORT` | `127.0.0.1` / `3306` | 本机直跑与 `npm run db:init-mysql` 连接目标 |
| `DOCKER_MYSQL_HOST` / `DOCKER_MYSQL_PORT` | `mysql` / `3306` | Docker 容器内连接目标（默认自动指向内置 `mysql` 容器；如需容器直连外部校级库请显式设置） |
| `MYSQL_BIND_HOST` / `MYSQL_HOST_PORT` | `127.0.0.1` / `3306` | Docker Compose 内置 MySQL 宿主机绑定地址与端口（默认仅绑定 `127.0.0.1` 防公网暴露） |
| `MYSQL_ROOT_PASSWORD` | 必填强密码 | 内置 MySQL 容器 root 密码（务必替换模板默认值） |
| `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE` | `telo_campus` | 业务库账号、强密码与库名（字符集 `MYSQL_CHARSET=utf8mb4`） |
| `MYSQL_SSL` | `disabled` | 传输加密：`disabled` / `required`（校验证书）/ `skip-verify`（加密不验自签证书） |
| `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL` | `true` | MySQL 8.0 `caching_sha2_password` 非 TLS 内网连接需为 `true`；启用 TLS 时可设 `false` |
| `MYSQL_POOL_LIMIT` / `MYSQL_QUEUE_LIMIT` | `16` / `200` | 连接池并发上限与排队上限 |
| `MYSQL_IDLE_TIMEOUT_MS` / `MYSQL_HEALTH_INTERVAL_MS` | `60000` / `30000` | 空闲连接回收与后台探活间隔（ms） |

### 2.3 安全加固、若依 SSO 与跨站 iframe Cookie

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TELO_MASTER_KEY` | 空（自动生成） | 64 位十六进制（32 字节）AES-256-GCM 静态加密主密钥；**生产与容器重建务必固定配置**，格式非法将拒绝启动 |
| `TELO_INITIAL_ADMIN_PASSWORD` | 空（`admin123`） | 首次空库初始化默认管理员 `admin` 的强口令（≥8 位生效；生产/MySQL 未配置弱口令或过短时启动打印安全告警） |
| `TELO_CAMPUS_SERVICE_KEY` | 必填（32+ 位） | 若依后端服务间直调与 Webhook HMAC-SHA256 签名密钥（`<16` 位或 `replace_with_*` 等占位串会被服务端直接拒绝） |
| `TELO_CAMPUS_SSO_SECRET` | 必填（32+ 位） | 若依一次性 `campusToken` 签名密钥（同上，必须高熵随机串） |
| `TELO_CAMPUS_ALLOW_HEADER_ADMIN` | `0` | 默认 `0` 禁止经 `X-Campus-Role: admin` / `X-Campus-Org-Role: campus_admin` 服务头提权 |
| `TELO_ALLOWED_ORIGINS` | 空 | CORS 跨站允许源白名单（逗号或空格分隔，自动剔除尾斜杠，非法项启动告警） |
| `TELO_FRAME_ANCESTORS` | 空 | 允许 iframe 嵌入 Telo-Campus 的父源白名单（写入 CSP `frame-ancestors 'self' ...`，支持 `https://*.campus.edu.cn` 通配子域，自动剔除尾斜杠） |
| `TELO_COOKIE_SECURE` | `0` | 设为 `1` 强制会话 Cookie 附带 `Secure`；为 `0` 时自动识别 HTTPS 与 `X-Forwarded-Proto: https` |
| `TELO_COOKIE_SAMESITE` | `lax` | 会话 Cookie `SameSite` 属性：`lax`（同站/本地 HTTP）\| **`none`（跨站 HTTPS iframe 嵌入若依必配，服务端自动强制 `Secure`）** \| `strict` |
| `TELO_TRUST_PROXY` | 空（关闭） | 可选 Express 反向代理信任设置；置于 Nginx/SLB 后可设为 `1` / `loopback` / `true`，确保 `req.secure` 与 `X-Forwarded-Proto` 准确生效 |

### 2.4 开放任务、SSRF 防护、配额、Office 质检与外部检索

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TELO_ALLOW_PRIVATE_CALLBACKS` | `1` | 是否允许 Webhook 回调 RFC1918 校内私网段；云元数据与本机回环永远硬拦截且禁用 302 重定向 |
| `TELO_ALLOWED_CALLBACK_HOSTS` | 空 | 可选 Webhook 允许回调主机/域名白名单（逗号分隔，支持精确主机/IP、`host:port`、`.domain` 或 `*.domain`；强烈建议生产配置阻断内网盲 SSRF） |
| `TELO_MAX_CONCURRENT_CAMPUS_TASKS` | `50` | 全校最大并发开放任务数（范围 1–500） |
| `TELO_MAX_CONCURRENT_CAMPUS_TASKS_PER_USER` | `5` | 单用户最大并发开放任务数（范围 1–20） |
| `TELO_QUOTA_RESERVE_TOKENS` | `2000` | Token 额度池并发在途预占值（SQLite 默认 2000，MySQL 异步仓储默认 256，结算多退少补） |
| `TELO_OFFICE_RENDERER_BIN` | 空（自动探测） | 可选 LibreOffice / WPS 命令行路径，用于 Office 双层视觉质检 Layer B 查白页 |
| `DEEPSEEK_API_KEY` | 空 | 可选，预填充默认模型服务商密钥（DeepSeek 默认推荐 `deepseek-flash`） |
| `WEKNORA_BASE_URL` / `WEKNORA_API_KEY` | 本机 `127.0.0.1:8080` / Docker `host.docker.internal:8080` | 可选，独立隔离租户的 WeKnora 文档检索服务地址与 API Key |
| `TELO_PROTECTED_EXTERNAL_KB_IDS` | 空 | 禁止被 Telo-Campus 展示、检索或删改的外部 WeKnora 历史知识库 UUID（逗号分隔，大小写不敏感） |
| `TELO_WEKNORA_CIRCUIT_BREAKER_MS` | `30000` | WeKnora 断网/超时/5xx 短路熔断窗口（毫秒；`0` 表示关闭熔断；支持 2-strike 主机熔断与单库 15s 隔离） |
| `TELO_WEKNORA_SEARCH_TIMEOUT_MS` | `4500` | WeKnora 单次外部检索超时（毫秒，默认 `4500`，范围 `100–30000`） |

> **双卷成对备份与重置红线**：生产数据持久化强依赖**成对配套**的两部分——MySQL `telo_campus` 业务库（`mysql_data` 卷）与宿主机 `TEACHCUB_DATA_DIR`（`./data`，含上传附件、`uploads/`、本地 SQLite `teachcub.db` 与 `.master-key`）。请建立每日同步定时备份并妥善保管 `TELO_MASTER_KEY`；**严禁单独清空或替换本地 SQLite `./data` 目录后继续连接旧 `mysql_data` 卷**（否则重新初始化 `admin` 与内置助手生成的随机主键 `id` 会与 MySQL 二级唯一索引冲突，导致 `db-health?reconcile=1` 永久 `inSync: false` 且 `repair=1` 无法自愈；如需重置环境必须双卷同步清空或成对恢复同一时间点备份）。

---

## 三、Docker Compose 生产容器化部署（推荐）

仓库已提供多阶段构建 `Dockerfile`（内置 `python3` + `ca-certificates` + `npm prune --omit=dev`）、`.dockerignore` 与 `docker-compose.yml`：

```bash
cp .env.example .env
# 编辑 .env，替换全部密码/随机密钥并配置校级域名与安全变量

docker compose up -d --build
docker compose ps
```

### 生产容器关键安全与运维特性
1. **MySQL 仅绑定本机回环防公网暴露**：`docker-compose.yml` 默认端口映射为 `${MYSQL_BIND_HOST:-127.0.0.1}:${MYSQL_HOST_PORT:-3306}:3306`，避免 Linux 下 Docker 修改 iptables 绕过 `ufw` 将 `3306` 暴露到 `0.0.0.0`。确需跨机直连 MySQL 时，请显式将 `MYSQL_BIND_HOST` 设为指定校园内网网卡 IP 并配合防火墙白名单。
2. **多实例 `-p` 隔离部署**：`docker-compose.yml` 不硬编码 `container_name`，可在同机用独立项目名快速拉起预发/灰度验证栈，互不冲突：
   ```bash
   PORT=3199 MYSQL_HOST_PORT=33099 TELO_HOST_DATA_DIR=/srv/telo-staging-data \
     docker compose -p telo-staging up -d --build
   # 验收完成一键清理容器、匿名卷与镜像
   docker compose -p telo-staging down -v --rmi local
   ```
3. **宿主机 `./data` 挂载与双卷成对持久化**：默认挂载 `${TELO_HOST_DATA_DIR:-./data}:/app/data`。Linux 服务器如采用独立目录（如 `/srv/telo-campus/data`），启动前请先 `mkdir -p` 并确保容器运行用户对该目录具备读写权限；重建容器时务必同时保留（或成对重置）`${TELO_HOST_DATA_DIR}` 与 `mysql_data` 卷，禁止单清 SQLite 连旧 MySQL。
4. **`mysqlReady` 感知健康检查**：`telo-campus` 服务内置健康检查脚本直接请求 `http://127.0.0.1:3100/api/health`，明确断言 `d.ok && (d.dbDriver !== 'mysql' || d.mysqlReady)`；仅当应用与 MySQL 连接池双就绪时才标记为 `healthy`，可直接接入上游 Nginx / 负载均衡探活。
5. **宿主机 WeKnora 互通**：已配置 `extra_hosts: host.docker.internal:host-gateway`，容器内未显式覆盖 `WEKNORA_BASE_URL` 时自动指向 `http://host.docker.internal:8080`；服务离线时经 30s 熔断自动降级内建检索不阻塞主业务。

---

## 四、Nginx + HTTPS 反向代理与若依跨站 iframe 联配

高校正式上线必须在校园网/公网入口前置 HTTPS 反向代理，并**关闭代理缓冲**以保障 Pi 流式 SSE 与长任务审批不超时、不卡顿：

```nginx
server {
    listen 443 ssl http2;
    server_name telo.campus.edu.cn;

    ssl_certificate     /etc/nginx/certs/telo.campus.edu.cn.fullchain.pem;
    ssl_certificate_key /etc/nginx/certs/telo.campus.edu.cn.privkey.pem;

    client_max_body_size 30m;

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 保障 Pi 流式 SSE、开放任务进度流与长耗时审批不缓冲、不中断
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 600s;
        chunked_transfer_encoding on;
    }
}
```

### 若依跨站 HTTPS `<iframe>` 嵌入必配三要素
当若依系统（如 `https://ruoyi.campus.edu.cn`）通过 `<iframe>` 嵌入 Telo-Campus（如 `https://telo.campus.edu.cn/?embed=campus-admin&campusToken=...`）时，三处配置缺一不可：
1. **Nginx 透传协议头**：必须配置 `proxy_set_header X-Forwarded-Proto $scheme;`（同时建议生产 `.env` 设置 `TELO_COOKIE_SECURE=1`），确保后端准确识别 HTTPS 链路；
2. **开启跨站 Cookie**：在 Telo-Campus `.env` 中设置 **`TELO_COOKIE_SAMESITE=none`**（服务端自动强制 `SameSite=None; Secure`，且登录、SSO 换票与登出属性严格一致），否则现代浏览器会拦截跨站 `SameSite=Lax` Cookie 引发 401 死循环；
3. **配置嵌入与跨源白名单 + 父页监听**：在 `.env` 配置 `TELO_FRAME_ANCESTORS=https://ruoyi.campus.edu.cn`（支持 `https://*.campus.edu.cn`）与 `TELO_ALLOWED_ORIGINS=https://ruoyi.campus.edu.cn`；若依父页监听 `telo:auth-expired` 事件自动重新向后端申请**全新一次性 `campusToken`** 刷新 iframe（详细代码见 [`docs/campus-integration-api.md`](./campus-integration-api.md)）。

---

## 五、高校统一身份认证、多平台 IM 与外部检索隔离

1. **若依一次性 SSO 与通用校级认证（CAS / OAuth2 / OIDC / 钉钉免登）**：
   - 若依后台优先采用 `docs/ruoyi-integration-examples/` 零依赖 Java 套件签发带 `exp` + `jti` 的一次性 `campusToken`，禁止复用已消费令牌（包括禁止作为 `Authorization: Bearer` 复用）；
   - 如需接入学校统一身份认证门户，管理员登录 **「管理后台 → 高校统一身份认证」** 填入学校认证中心地址、Client ID 与加密保存的密钥，保留本机管理员兜底通道。
2. **多平台 IM 通信（微信 / 钉钉 / 飞书 / 企业微信 / QQ）**：
   - 在 **「设置 → IM 通信」** 配置对应平台并将生成的入站回调地址 `https://telo.campus.edu.cn/api/im/webhook/<botId>/<token>` 填入平台事件订阅；全部 IM 通道均已纳入校级 Token 配额预占与账本结算。
3. **WeKnora 外部知识库隔离与熔断**：
   - 建议在 WeKnora 中为 Telo-Campus 创建独立租户 API Key，并将需屏蔽的历史/外部库 UUID 写入 `TELO_PROTECTED_EXTERNAL_KB_IDS`；设置 `TELO_WEKNORA_CIRCUIT_BREAKER_MS=30000` 防止外部检索服务波动拖慢全校对话。

---

## 六、上线验收、双库对账与优雅停机升级

### 上线前 5 步安全核对
1. 核对 `TELO_CAMPUS_SERVICE_KEY`、`TELO_CAMPUS_SSO_SECRET`（32+ 位高熵）与 `TELO_MASTER_KEY`（64 位 hex）均已替换占位串；
2. 核对首次空库前已设置 ≥8 位 `TELO_INITIAL_ADMIN_PASSWORD`（存量库确认 `admin` 已改密）；
3. 核对 `TELO_ALLOWED_ORIGINS`、`TELO_FRAME_ANCESTORS`、`TELO_COOKIE_SAMESITE`（跨站 iframe 必设 `none`）与 HTTPS 证书；
4. 核对 `TELO_CAMPUS_ALLOW_HEADER_ADMIN=0`、`TELO_ALLOW_PRIVATE_CALLBACKS`、`TELO_ALLOWED_CALLBACK_HOSTS` 与并发上限（全局 `50` / 单用户 `5`）；
5. 核对 `TELO_PROTECTED_EXTERNAL_KB_IDS` 与 MySQL 仅绑定 `127.0.0.1`。

### 上线后 3 分钟冒烟与双库核验
```bash
# 1. 验证健康探活与 MySQL 双就绪
curl -fsS https://telo.campus.edu.cn/api/health

# 2. 跑通若依全链路 + SSO 防重放 + db-health 权限与 18 表对账
TELO_BASE_URL=https://telo.campus.edu.cn \
TELO_CAMPUS_SERVICE_KEY=<SERVICE_KEY> \
TELO_CAMPUS_SSO_SECRET=<SSO_SECRET> \
npm run smoke:campus
```
管理员日常可通过 `GET /api/admin/campus/db-health?reconcile=1` 巡检 18 张核心表双库一致性（追加 `&repair=1` 自动补齐 MySQL 缺失记录）。

### 零丢数优雅停机升级
升级镜像或重启进程时请发送 `SIGTERM`（如 `docker compose stop` / `docker compose up -d --build`），切勿直接 `kill -9`：服务端会先停止接收新连接并排空在途 HTTP 请求（最多 3 秒），随后刷盘 MySQL 镜像队列并依次关闭连接池与本地 SQLite（总硬超时 8 秒），确保写穿数据与配额账本零丢失。
