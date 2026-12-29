# Telo-Campus 研发与团队协作规范

## 项目定位与仓库边界

- 本仓库为 **Telo 高校垂域智能体服务端平台（Web 校级专版）**，仅维护 `packages/shared`、`apps/server`、`apps/web` 与 `assets/`，不包含 Electron 桌面外壳。
- 个人桌面版留在独立仓库维护；对两端都受益的 Pi 运行时、Harness、技能机制改动应保持模块化，便于按需同步。

## 团队接口分工

- **服务端与智能体引擎（Pi / Telo-Campus 服务端）**：维护 `apps/server`、`campus-tasks.ts`、`campus-org.ts`、`campus-sso.ts`、`db/mysql-adapter.ts` 与 Skill/Worker 编排。
- **校园业务系统与数据库集成（若依业务系统 / 数据库）**：对照 `apps/server/src/db/schema.mysql.sql` 统一校级 MySQL 库表命名与迁移，通过 `docs/campus-integration-api.md` 调用 `/api/v1/tasks/*` 并在若依「系统管理」内嵌 `?embed=campus-admin`。
- **本体与知识图谱服务（产教本体 / 知识图谱 / WeKnora 三路召回）**：将本体检索接口封装为标准 HTTP MCP 端点或独立 Docker 服务（参见 `docs/ontology-docker-integration-api.md`），由管理员在「连接器中心」选择 `campus-ontology-graph` 预设并发布为 `campus_shared` 全校共享连接器。
- **行业与教学数据流水线**：输出结构化招聘/课程/产业底座数据，落入专业共享项目或校级知识库供阶段 1–6 智能体直接调用。

## 开发与安全红线

1. **个人记忆严禁共享**：`user_memories` 与 `bot_notes` 必须永远按 `tenant_id + user_id` 严格隔离，禁止加入任何院系/专业/全校共享查询。
2. **禁止提交敏感凭据**：严禁将真实模型 API Key、MySQL 生产密码、`TELO_CAMPUS_SERVICE_KEY` 或学校私有数据提交进 Git。
3. **验证先于宣称**：任何功能或结构调整合入 `main` 前，必须实跑 `npm run typecheck`、`npm run build`、`npm test`、`npm run eval` 全部通过。
4. **交接留痕**：关键架构决策、接口变更与待办阻塞统一更新到根目录 `handoff.md`。
