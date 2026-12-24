# Telo-Campus 研发 5 分钟开箱联调与排障指南

> 适用对象：安兆亮（后端 / MySQL / 运维部署）、王洋洋（若依系统集成 / 前端嵌入 / 业务接口联调）、祥波（产教本体三路召回 / WeKnora 接入）。
> 当前基线：`Telo-Campus v0.19.0`（Node.js 22+、MySQL 8.0 / 达梦兼容 + SQLite 零配置本地模式）。

---

## 一、开箱即跑：3 种启动方式（按场景选择）

### 场景 A：本地零配置开发（最快，30 秒启动）
无需安装 MySQL，默认使用内置 SQLite：
```bash
git clone https://github.com/junlong-cloud/telo-campus.git
cd telo-campus
npm install
npm run build
TELO_CAMPUS_SERVICE_KEY=demo-service-key-32chars \
TELO_CAMPUS_SSO_SECRET=demo-sso-secret-32chars \
npm run start
```
- 工作台入口：`http://127.0.0.1:3100`
- 初始管理员：`admin` / `admin123`（首次启动自动创建，**上线前请立即在管理后台修改密码**）

### 场景 B：直连校内已有 MySQL 8.0 / 达梦库（推荐联调环境）
```bash
cp .env.example .env
# 编辑 .env，必填：
#   TELO_DB_DRIVER=mysql
#   MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
#   TELO_CAMPUS_SERVICE_KEY（32 位以上随机串）
#   TELO_CAMPUS_SSO_SECRET（32 位以上随机串）

npm run db:init-mysql   # 自动建库并幂等执行 schema.mysql.sql，输出已建表数量
npm run build
npm run start
```
启动后检查健康状态：
```bash
curl http://127.0.0.1:3100/api/health
# 预期返回："edition":"campus", "dbDriver":"mysql", "mysqlReady":true
```

### 场景 C：Docker Compose 一键生产编排（自带 MySQL 8.0）
```bash
cp .env.example .env    # 务必修改 MYSQL_ROOT_PASSWORD、MYSQL_PASSWORD 与两个密钥
docker compose up -d --build
docker compose ps       # 等待 mysql 与 telo-campus 均变为 healthy
```

---

## 二、3 分钟全链路自动验收（拉完仓先跑一遍）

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
5. 签发 `campus.<payload>.<sig>` 令牌调 `POST /api/auth/campus-sso/exchange` 换取 Cookie 并拉取 `/api/admin/campus/overview`；
6. 打印可直接粘贴到浏览器或若依 iframe 菜单验证的 `?embed=campus-admin&campusToken=...` 免登链接。

完整本地质量门禁（改代码前后运行）：
```bash
npm run typecheck         # TypeScript 全量检查
npm test                  # 服务端单测 + 高校平台/安全集成测试
npm run build             # 构建 shared / server / web
npm run eval              # 17 项 Pi Harness 评测
npm run test:e2e          # 18 项通用端到端浏览器回归
npm run test:e2e:campus   # 高校治理台 + 若依 iframe 嵌入 + 共享空间浏览器实测
```

---

## 三、若依 Java 后端对接最小代码示例（直接复制可用）

### 1. 签发 iframe 免登令牌（`campusToken`）
```java
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

public final class TeloCampusSsoSigner {
    private static final Base64.Encoder B64URL = Base64.getUrlEncoder().withoutPadding();

    public static String sign(String userId, String username, String displayName,
                              String role, String deptCode, String deptName,
                              String ssoSecret, long ttlSeconds) throws Exception {
        long exp = (System.currentTimeMillis() / 1000L) + ttlSeconds;
        String json = String.format(
            "{\"sub\":\"%s\",\"username\":\"%s\",\"displayName\":\"%s\",\"role\":\"%s\",\"deptCode\":\"%s\",\"deptName\":\"%s\",\"exp\":%d}",
            esc(userId), esc(username), esc(displayName), esc(role), esc(deptCode), esc(deptName), exp
        );
        String payload = B64URL.encodeToString(json.getBytes(StandardCharsets.UTF_8));
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(ssoSecret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        String sig = B64URL.encodeToString(mac.doFinal(payload.getBytes(StandardCharsets.UTF_8)));
        return "campus." + payload + "." + sig;
    }

    private static String esc(String s) {
        return s == null ? "" : s.replace("\\", "\\\\").replace("\"", "\\\"");
    }
}
```
若依前端菜单 iframe 地址：
```text
https://<telo-campus-domain>/?embed=campus-admin&campusToken=<sign返回值>
```
> 说明：页面加载完成换取 HttpOnly Cookie 后，前端会自动调用 `history.replaceState` 清除地址栏中的 `campusToken`，保留 `embed=campus-admin` 隐藏左侧主导航栏。

### 2. 若依后端调用 `/api/v1/tasks` 常见请求头编码注意
- 中文姓名、院系名、专业名**必须使用 `URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20")`** 放入 HTTP Header（`X-Campus-Display-Name`、`X-Campus-Dept-Name`、`X-Campus-Major-Name`），否则 HTTP 协议层会拒绝非 ASCII 请求头。
- 若若依部署在独立域名并通过 iframe 嵌入 Telo-Campus，请确保两者同站（同一顶级域名下不同子域，如 `ruoyi.sdut.edu.cn` 与 `ai.sdut.edu.cn`）或通过 Nginx 反向代理挂在同源路径下，避免浏览器第三方 Cookie 拦截。

---

## 四、常见排障清单（Top 10）

| 现象 | 常见原因 | 排查与解决办法 |
|---|---|---|
| `/api/health` 中 `mysqlReady: false` | MySQL 未启动、账号密码错误、库未创建或容器网络不通 | 先跑 `npm run db:init-mysql` 看具体报错；Docker 内 `MYSQL_HOST` 必须填 `mysql`（服务名）而非 `127.0.0.1` |
| `smoke:campus` 返回 `401 Unauthorized` | 客户端与服务端的 `TELO_CAMPUS_SERVICE_KEY` 或 `TELO_CAMPUS_SSO_SECRET` 不一致，或服务端未设置该环境变量 | 检查服务端 `.env` 是否加载，且两个密钥无多余空格/换行 |
| 若依 iframe 打开仍停留在登录页 | ① `campusToken` 已过期（注意服务器时间偏差）；② 跨站 iframe 导致浏览器拦截 Cookie | 核对两台机器 NTP 时间；建议用 Nginx 把 Telo-Campus 反代到若依同源子路径或同主域 HTTPS 下 |
| 提交 `/api/v1/tasks` 返回 `429 Too Many Requests` | 命中全校 / 院系 / 专业 / 个人 Token 额度池上限 | 到「高校治理中心 → 额度池与消费账本」查看当前周期用量并调整策略上限 |
| 教师看不到某项技能（如 `campus-bk-research`） | 管理员在「资产统一分发」将该技能限定给了其他院系或专业 | 核对教师所属院系/专业归属与「资产统一分发」授权范围 |
| WeKnora 连不上导致知识库报错 | 外部 WeKnora 地址未通或 `WEKNORA_API_KEY` 失效 | 系统默认自动降级回内置自研知识库不卡死；检查 `WEKNORA_BASE_URL`（Docker 内访宿主机用 `http://host.docker.internal:8080`） |
| 需保护指定外部 WeKnora 私有库不被删改 | 未配置隔离保护 ID | 在 `.env` 设置 `TELO_PROTECTED_EXTERNAL_KB_IDS=uuid1,uuid2`（逗号分隔）并重启服务 |
| 回调若依内网 `callbackUrl` 被拒 | 内网私网地址默认开启 SSRF 防护拦截 | 确认校内部署环境安全后，在 `.env` 设置 `TELO_ALLOW_PRIVATE_CALLBACKS=1` |
| 前端报「未配置模型服务商 / API Key」 | 首次部署尚未配置校内大模型路由 | 用管理员登录 → 左下角「设置 → 模型服务商」填入校内 OpenAI 兼容网关地址与 Key（或按院系下发） |
| Docker 启动报找不到 Python 校验器 | 自定义基础镜像未装 `python3` | 使用仓库自带 `Dockerfile`（已内置 `python3` 运行环境） |
