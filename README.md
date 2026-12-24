# Telo-Campus（高校垂域智能体服务端平台）

Telo-Campus 是从 Telo 个人桌面版拆分演进而来的**高校校级垂域智能体平台（Web + 服务端专版）**，内置 Pi 智能体编排内核、多院系/专业三层共享空间、任务级开放 API、共享 Token 额度治理与消费账本、若依/高校统一身份认证桥接，以及校级产教融合本体连接器。

> 个人桌面版留在原仓库独立演进；本仓库专注高校多租户/多院系 Web 服务端、若依业务系统集成与专业级教研/人培生成链路。

## 核心能力

1. **Pi 智能体双端通用底座（v0.19）**：
   - 支持总管 Bot + 专职子助手并发扇出委派（`parallel: true`）、结果摘要瘦身回传（`compactReturn`）、按任务复杂度分级路由模型（`modelTier: fast | default | strong`）、阶段人工确认后自动重置阶段步数与时钟（`resetPhaseBudget`）。
   - 内置 `campus-bk-research`（职业本科分步调研与三批 Markdown 附件生成）等高校垂域技能与自动覆盖防冲突机制。
2. **MySQL 8.0 / 达梦兼容生产库 + SQLite 零配置开发模式**：
   - 完整生产建表脚本见 `apps/server/src/db/schema.mysql.sql`；配置 `TELO_DB_DRIVER=mysql` 与 `MYSQL_HOST/PORT/USER/PASSWORD/DATABASE` 后通过 `mysql2` 连接池自动建表并镜像落库。
   - 未配置 MySQL 时默认 SQLite 本地模式，零配置即可启动开发、单测与评测。
3. **三层组织架构与共享空间隔离**：
   - 支持「全校（`campus_shared`）→ 院系（`dept_shared`）→ 专业教研室（`major_shared`）→ 个人（`private`）」四档可见性，覆盖项目空间、项目文件、项目交接（`project_handoffs`）与 MCP 连接器。
   - 教师个人偏好记忆（`user_memories`）与 Bot 个人备忘（`bot_notes`）始终按 `user_id` 严格私有，绝不跨人泄露。
4. **任务级开放 API（`/api/v1/tasks`）与若依 / 统一身份认证桥接**：
   - 若依后台无需再手搓 Pi 命令行子进程，直接调用 `POST /api/v1/tasks`、`GET /api/v1/tasks/:id`、`GET /api/v1/tasks/:id/stream`、`POST /api/v1/tasks/:id/confirm`、`cancel`、`retry`。
   - 支持受信任服务端头（`X-Campus-Service-Key` + `X-Campus-User-Id`/`Dept`/`Major`）自动开户同步组织，也支持 HMAC-SHA256 签名令牌（`campus.<payload>.<sig>`）免登换取 Cookie 并以 `?embed=campus-admin` 嵌入若依「系统管理」。
5. **高校治理后台（对标校级资产分发与算力管控）**：
   - 数据总览与审计、院系与专业组织管理、资产统一分发（模型/技能/助手/本体连接器/知识库）、共享 Token 额度池（日/周/月自动刷新与 429 超限拦截）与消费账本、开放任务监控。

## 快速启动

### 方式 1：本地零配置开发（SQLite 模式）

```bash
npm install
npm run build
npm run dev
```

### 方式 2：生产容器一键编排（Telo-Campus + MySQL 8.0）

```bash
cp .env.example .env    # 修改密码与若依密钥
docker compose up -d --build
```

### 方式 3：独立 MySQL 建表与若依联调自检

```bash
npm run db:init-mysql   # 连通校内 MySQL 并幂等执行 schema.mysql.sql
npm run smoke:campus    # 3 分钟跑通若依头开户 -> 共享空间 -> /api/v1/tasks -> 嵌入链接
```

默认访问地址：
- 前端工作台：`http://localhost:5173`（或构建后由服务端直出 `http://localhost:3100`）
- 嵌入若依「系统管理」模式：`http://localhost:3100/?embed=campus-admin&campusToken=<签名令牌>`
- 默认初始管理员账号：`admin` / `admin123`

## 常用校验命令

```bash
npm run typecheck   # 全工作区 TypeScript 校验
npm run build       # 构建 shared / server / web
npm test            # 全量单元测试与高校平台端到端集成测试
npm run eval        # 17 项 Pi Harness 自动化评测
```

## 团队对接文档

- 研发 5 分钟开箱联调、Java 若依示例与常见排障指南：见 [docs/campus-dev-quickstart-and-troubleshooting.md](docs/campus-dev-quickstart-and-troubleshooting.md)
- 若依后端、MySQL 部署、SSO 令牌签发、任务级 API 与产教本体 MCP 接入规范：见 [docs/campus-integration-api.md](docs/campus-integration-api.md)
- 协作分工与当前交接状态：见 [AGENTS.md](AGENTS.md) 与 [handoff.md](handoff.md)
