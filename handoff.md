# Telo-Campus 项目交接文档（handoff.md）

> 最后更新：2026-12-24 | 当前版本：v0.19.0（高校垂域 Web 专版）

## 一、当前已落地能力（均已通过编译、单测与评测）

1. **双端通用升级底座（同步沉淀自 Telo v0.18.2 → v0.19）**：
   - `HarnessGuard` 支持最大 48 步及人工确认节点自动重置阶段步数与时钟（`resetPhaseBudget`）；
   - `delegate_to_bot` 新增 `compactReturn`（高密度摘要瘦身回传，完整内容仍留在专家会话与项目文件中）与 `modelTier`（`fast / default / strong` 分级选模）；
   - 技能自动注入预算放宽至单技能 3,600 字 / 总预算 6,400 字，并支持自定义/校级垂域技能自动覆盖通用 `talent-plan` 防冲突；
   - 新增内置 `campus-bk-research`（职业本科分步调研与三批 Markdown 附件生成）技能及配套规程参考。
2. **高校垂域核心改造（本次首版完整落地）**：
   - **MySQL 生产适配与一键编排**：提供 `apps/server/src/db/schema.mysql.sql`（InnoDB / utf8mb4，覆盖全库核心表与 9 张校级治理表）、`apps/server/src/db/mysql-adapter.ts`（`mysql2` 连接池 + 启动自动建表 + 校级表写穿镜像）、`docker-compose.yml`（Telo-Campus + MySQL 8.0 编排）、`.env.example` 与 `npm run db:init-mysql` 建表自检脚本；保留 SQLite 零配置本地开发模式；
   - **高校 Bot 编排框架与资产分发真生效**：`Telo Bot` 提示词内置分步调研/摘要瘦身/`modelTier` 分级路由（36 步上限），`teaching-expert` 挂载 `campus-bk-research`（28 步上限，总管派活自动启用），内置首推「职业本科专业调研与人培编审团（`renpei-research-team`）」；后台「资产统一分发」已在技能/助手运行时按全校/院系/专业生效；
   - **全入口统一控额与记账**：网页频道（`channels`）、直接会话（`sessions`）与开放任务 API（`/api/v1/tasks`）全部接入统一 Token 额度池（超限返回 429 + 写审计）与 `token_usage_ledger` 消费账本；
   - **前端共享范围与联调脚本**：新建/编辑项目与连接器弹窗均支持直接选择「个人私有 / 本专业教研室共享 / 本院系共享 / 全校共享」，并提供 `npm run smoke:campus` 3 分钟若依联调脚本。
3. **Track B 职业本科调研报告 Bot 模式 + Skill 盲测飞轮升级（`feat/track-b-survey-bot-loop`）**：
   - **Runtime / Harness 升级**：`buildCompactDelegationDigest` 升级为关键事实保真压缩（55% 瘦身同时 100% 保留文号/OSTA编码/量化红线/待补缺口）；总管 `ask_clarification` 确认节点自动触发 `resetPhaseBudget` 并同步 `project-context.md`；修复同轮顺序委派同一专家写不同 `.md` 文件的 `already_delivered` 误拦截；`assessDelegationQuality` 扩展 `.md` / `.json` 缺件拦截；
   - **Bot 与 Skill 升级**：`BUILTIN_PROMPT_VERSION` 升至 18，为 `telo-bot`/`researcher` 补齐 `campus-bk-research` 协同规范；`campus-bk-research/SKILL.md`（1,590 字 ≤ 1,850 红线）配套升级 `01-三批附件分步调研规程.md` 并新增 `02-职业本科调研报告成稿与红队核验规范.md`；
   - **Word 排版引擎升级**：修复 `office-engine.ts` 与 `harness.ts` 对 GFM 单短横 `:-:` 居中表的解析缺陷，新增居中加粗表题 `keepNext` 防孤立、`【待学校补充/待联网核验】` 琥珀色醒目高亮、宽表列宽优化、H1–H3 三级目录、章前自动分页与中文首行缩进；
   - **评测与战报**：新增 `apps/server/src/survey-bot-eval.ts`（`npm run eval:survey-bot`）与三轮盲测战报 `docs/reviews/survey-bot-blind-eval-report.md`（8 维盲测分从 V1 `63.5` 跃升至 V3 `95.5`，7 维内容排版分 `85.5/90`）。

## 二、团队接手下一步建议（含当前 MySQL 边界说明）

> **数据库边界实情（供安兆亮、王洋洋提前对齐）**：
> - `apps/server/src/db/schema.mysql.sql` 已覆盖全库全部 MySQL 8.0 / 达梦兼容建表，可通过 `npm run db:init-mysql` 或 `docker compose up` 直接初始化；
> - 当前版本单实例部署开箱可用：原有会话/消息核心层仍走内嵌 SQLite 同步读写（零重构风险、100% 稳定），校级组织/任务/额度/账本/审计表在开启 `TELO_DB_DRIVER=mysql` 时自动写穿同步到 MySQL；
> - 如校方后续需要**多节点无本地盘水平扩展**，安兆亮下一迭代基于 `apps/server/src/db/mysql-adapter.ts` 将剩余核心表的同步查询逐步迁为异步 MySQL Repository 即可，表结构无需推倒重来。

1. **安兆亮**：复制 `.env.example` 为 `.env`，运行 `npm run db:init-mysql` 验通测试库 MySQL，再跑 `npm run smoke:campus` 验通若依头开户 + 共享空间 + `/api/v1/tasks` 全链路。
2. **王洋洋**：审阅 `apps/server/src/db/schema.mysql.sql` 与 `docs/campus-integration-api.md`，在若依「系统管理」中挂接 `?embed=campus-admin&campusToken=...` 菜单入口，并在业务模块直接调用任务级开放 API。
3. **祥波**：将产教本体三路召回服务封装为 HTTP MCP 工具接口（支持 `tools/list`、`tools/call`），由管理员在连接器中心发布为全校共享连接器。
4. **后续迭代可选增强**：
   - 将 SQLite 核心业务表读写也按需升级为全异步 MySQL Repository（当前核心运行层支持 SQLite 开发 + 校级治理/任务/组织/账本 MySQL 写穿镜像）；
   - 接入学校真实 CAS / OAuth2 统一身份认证中心回调。
