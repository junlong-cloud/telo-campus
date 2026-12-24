# 更新日志（Telo-Campus）

## v0.19.0（2026-12-24）— 高校垂域智能体服务端平台首版

- **架构拆分**：从 Telo 个人桌面版拆出独立校级 Web/服务端仓库（移除 Electron 桌面壳），保持个人版桌面端与校级服务端解耦演进。
- **双端通用底座升级**：
  - `HarnessGuard` 步数上限提升至 48 步，并支持人工确认停点后自动重置阶段步数与超时基线（`resetPhaseBudget`）。
  - `delegate_to_bot` 支持 `compactReturn` 摘要瘦身回传（完整过程留存专职会话与项目文件）及 `modelTier`（`fast / default / strong`）分级路由选模。
  - 技能自动注入预算提升至单技能 3,600 字 / 总预算 6,400 字，新增自定义/校级技能自动覆盖通用模板机制。
  - 新增内置技能 `campus-bk-research`（职业本科分步调研与三批 Markdown 附件生成）。
- **高校多院系与服务端核心能力**：
  - 新增 MySQL 8.0 / 达梦兼容生产建表脚本（`apps/server/src/db/schema.mysql.sql`）与 `mysql2` 连接池适配层，保留 SQLite 零配置本地开发模式。
  - 实现「全校 / 院系 / 专业教研室 / 个人」四档可见性权限，覆盖项目空间、项目文件、项目交接与 MCP 连接器，严格保持个人记忆（`user_memories`）私有隔离。
  - 实现若依服务端头（`X-Campus-Service-Key`）与 HMAC-SHA256 签名令牌单点登录桥接，自动开户并同步院系/专业归属。
  - 开放任务级 REST + SSE 接口（`/api/v1/tasks/*`），支持任务提交、进度流、人工审定续跑、取消重试与 Token 额度池 429 拦截。
  - 新增高校治理后台界面（数据总览与审计、院系与专业组织、资产统一分发、额度池与消费账本、开放任务监控），支持 `?embed=campus-admin` 无侧边栏嵌入若依「系统管理」。
  - 预置 `campus-ontology-graph`（产教本体三路召回 / WeKnora）与 `campus-national-standards`（国家职教标准与职业大典）两类校级共享连接器模板。
