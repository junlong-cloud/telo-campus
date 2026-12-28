# Telo-Campus v0.20.0 五大架构结构优化实施规划

**目标**：面向 2–3 个月打磨可用第一版“高校 AI 资源孪生平台”的研发节奏，对 `Telo-Campus` 进行全面而零回归的结构性升级，彻底理顺 **Harness 独立子系统、服务端工具插件化、技能单轨与分级、MySQL 生产主库收口、前端三大入口与模块化拆分** 五大支柱，确保全部既有单测、评测与浏览器 E2E 零倒退。

**分支策略**：全部改动在 `refactor/v0.20-architecture-overhaul` 独立分支分阶段实施与提交，五柱全部通过 `typecheck`、`build`、服务端全量单测、`eval`（17/17）、`eval:survey-bot`（16/16）及 `test:e2e:campus`（Playwright 端到端）后合入 `main` 并推送。

---

## 全局约束与防回归红线

1. **零接口破坏**：全部既有 HTTP API、SSE 事件格式、若依 SSO 签名与 `/api/v1/tasks` 回调契约保持 100% 向后兼容；`telo-bot` 工具数严格 `<= 18`；每个 `assets/skills/*/SKILL.md` 严格 `<= 1850` 字且无假脚本路径。
2. **DeepSeek-flash 优先优化**：Harness 提示词分段、前缀缓存稳定、旧工具输出裁剪、压缩工具成对守护与观测指标以 `deepseek-flash` 为主力基线模型设计，同时兼容 OpenAI / Anthropic / Qwen / GLM 等全部既有接口。
3. **测试与 E2E 零退化**：既有 36 个服务端测试套件、`harness-eval`（17/17）、`survey-bot-eval`（16/16）及 `scripts/e2e-campus.mjs`（若依 iframe 嵌入、管理员 6 Tab、工作台协作、XSS 隔离）全部必须全绿。

---

## 五大支柱分解与验收清单

### 支柱一：独立模块化 `harness/` 子系统 + 借鉴 DSH 核心能力 + 可观测治理
- **新增目录 `apps/server/src/harness/`**：
  - `policy.ts`：集中式可配置 `HarnessPolicyConfig`（前缀缓存保活开关、旧工具结果裁剪阈值与保留轮数、压缩水位、模型档位路由），支持环境变量覆盖与管理后台实时读写。
  - `protocol.ts`：模型协议适配（`resolveThinkingFormat`、`applyThinkingOffToPayload`、`normalizeRequestForPrefixCache`、`resolveDelegationModelId`、`mapThinkingLevel`、`isLocalOrMockBaseUrl`）。
  - `prompt-builder.ts`：借鉴 DSH 的**双区前缀缓存保活系统提示词拼装**（Zone 1 静态可缓存前缀：Bot 灵魂/规则/名册/技能索引/连接器索引/全局指令/日期；Zone 2 动态本轮尾注：项目口径卡/备忘/自动技能/个人记忆/知识库命中片段/额外上下文），附 `computePromptCacheMetrics` 静态前缀哈希与稳定性校验。
  - `context-manager.ts`：
    - 借鉴 DSH `ctx.toolResultPruner` 实现 **`pruneVerboseToolResults`**（保留最近 N 轮工具原样，将更早的大体积工具输出折叠为带路径/摘要的轻量占位，大幅削减长任务输入 Token）；
    - 借鉴 DSH `toolPairingBalancedBefore/After` 实现 **`findBalancedCompactionSplit`**，彻底防止多工具并发轮次在压缩边界被拆断；
    - 升级 `applyHarnessContextTransform` 串联「裁剪 → 配对安全压缩 → 高水位收敛」。
  - `guard.ts`：`HarnessGuard`、轻量钩子注册表 `HarnessHookRegistry`（`beforeModelRequest` / `afterModelResponse` / `beforeToolCall` / `afterToolCall` / `beforeCompact`）、`buildCompactDelegationDigest`、`buildRollingGroupSummary`、`detectPhantomDeliveryClaim`、`guardBinaryValidatorInput`、`shouldAutoRunValidator`。
  - `telemetry.ts`：运行账本 `agent_runs`、技能遥测 + **Harness 观测聚合 `getHarnessObservabilitySummary`**（成功率、平均步数、平均耗时、缓存读取 Token、估算前缀缓存命中率、按模型维度拆分，并在 `agent_runs` 记录 `cache_read_tokens` / `tool_pruned_count` / `compaction_count`）。
  - `mock-stream.ts`：将 990 行 `createMockPiStreamFn` 从 `pi-runtime.ts` 独立抽出。
  - `index.ts`：统一导出门面；原 `apps/server/src/harness.ts` 精简为兼容再导出层（去除旧重复实现）。
- **管理接口**：在 `campus-admin.ts` 新增 `GET /api/admin/campus/harness-metrics`、`GET /api/admin/campus/harness-policy`、`PUT /api/admin/campus/harness-policy`。
- **验收测试**：新增 `apps/server/src/harness-v020.test.ts` 验证前缀缓存字节级稳定、旧工具输出裁剪节省 >70%、多工具配对防拆断、Hook 拦截与观测接口。

### 支柱二：服务端 35 个工具插件化拆离 + 个人版遗留能力显式收拢
- **新增目录 `apps/server/src/tools/`**：
  - `types.ts`：定义 `WorkspaceToolContext` 与 `WorkspaceToolModule` 插件接口，支持按模块注册扩展。
  - `knowledge-tools.ts`：项目口径卡、Bot 备忘、知识库检索/读原文、技能加载/参考、聊天附件读取（7 个工具）。
  - `interaction-tools.ts`：澄清卡 `ask_clarification`、任务清单 `manage_task_checklist`、多助手委派 `delegate_to_bot`（3 个工具）。
  - `file-tools.ts`：项目文件读写查改重命名、CSV 分析、脚本沙箱、校验脚本与受控本机终端（11 个工具）。
  - `office-tools.ts`：Word/Excel 导出、调研终稿拼装与回填、PPT 制作/读写/改页、Word/Excel 局部改稿、交付质检、日程/引文/出题（11 个工具）。
  - `web-tools.ts`：联网检索、网页正文提取、URL 抓取与浏览器操作工具。
  - `index.ts`：统一组合上述 5 大工具域 + `telo-chief-tools` + 插件工具 + MCP 连接器工具。
- **`pi-runtime.ts` 瘦身**：从 8,406 行拆减至核心编排与流式运行时（大幅降低维护复杂度）。
- **个人桌面版包袱收拢**：新增 `apps/server/src/edition-policy.ts`，显式声明高校 Web 版能力边界（默认不主动挂载个人本机终端与非必要桌面桥接，通过显式开关兼容既有测试与可选扩展）。

### 支柱三：彻底消灭 `assets/roles` 双轨，收编校验脚本进 `assets/skills` + 技能分级
- **脚本与模板迁移**：
  - `teachcub-talent-plan/scripts/{check_plan.py, check_provincial_7tables.py}` 及 `references/templates/{课程数据模板*.csv}` → 迁入 `assets/skills/talent-plan/scripts/` 与 `references/templates/`；
  - `teachcub-courseware-design/scripts/deck_check.py` → 迁入 `assets/skills/courseware-design/scripts/`；
  - `teachcub-instructional-design/scripts/lesson_check.py` → 迁入 `assets/skills/instructional-design/scripts/`；
  - `teachcub-material-reviewer/scripts/review_check.py` → 迁入 `assets/skills/material-review/scripts/`；
- **更新 `catalog.ts`**：`getValidatorScriptPath` 与 `getExpertDetail` / `loadExpertPromptContext` 统一指向 `assets/skills/` 单轨真源；彻底删除遗留 `assets/roles/` 目录，消除历史双轨。
- **技能分级 (`SkillTier`)**：在 `packages/shared/src/index.ts`、`catalog.ts` 与前端 `SettingsSkillsPanel.tsx` 引入 `tier: 'campus-core' | 'office-general' | 'extended'`，把高校教研核心技能置顶展示，与通用办公、扩展技能清晰隔离。

### 支柱四：数据库生产直连 MySQL 主库收口 + 统一仓储门面
- **新增 `apps/server/src/db/storage-mode.ts` 与 `apps/server/src/db/campus-store.ts`**：
  - 明确区分三种运行模式（`TELO_DB_MODE`）：`sqlite`（本地开发零配置）、`mysql-mirror`（兼容镜像过渡）、`mysql-primary`（`TELO_DB_DRIVER=mysql` 时默认生产主库模式）；
  - `mysql-primary` 模式具备：**启动期从 MySQL 主库回填权威数据到本进程缓存（支持重启与多节点一致）** + **关键写操作同步直写 MySQL（支持 `TELO_MYSQL_STRICT=1` 失败阻断）** + **统一异步仓储门面 `appDb.campusStore` 供治理与任务路由优先直读 MySQL**；
  - `/api/admin/campus/db-health` 同步暴露 `dbMode`、`primaryAuthoritative`、`hydratedTables` 与 18 表零漂移对账指标。
- **验收测试**：补充 `mysql-primary` 端到端单测（验证启动回填、同步写穿、严格失败阻断与治理健康上报）。

### 支柱五：前端三大入口解耦（创作台 / Bot 空间 / 治理台）+ 样式与组件瘦身
- **CSS 模块化拆分**：将 17,683 行 `apps/web/src/styles/global.css` 按领域拆为 7 个模块化样式文件（`tokens.css`、`layout-shell.css`、`chat-workbench.css`、`files-and-kb.css`、`modals-and-settings.css`、`campus-admin-and-studio.css`、`dark-theme.css`），`global.css` 按原级联顺序 `@import`，保证像素级零回归。
- **新增 `AI 创作任务工作台`（`apps/web/src/components/StudioWorkbench.tsx`）**：
  - 在 `NavRail` 新增「创作台」（`studio` 路由），落地“前台极简任务卡片（微课动画 / 动态课件 / 知识文档）+ 后台直连对应专职 Bot（跳过总管省 Token、复用统一记忆/资料库/额度）”架构。
- **管理后台新增「Harness 观测与策略」子页签**：在 `CampusAdminConsole.tsx` 新增 `harness` Tab，直接可视化展示前缀缓存命中率、平均步数、分模型表现与在线调整裁剪/压缩策略。
- **前端 `App.tsx` 逻辑拆离**：抽出独立业务钩子 `apps/web/src/hooks/useThemeSync.ts` 与 `apps/web/src/hooks/useStudioLauncher.ts`，降低 `App.tsx` 耦合度。

---

## 全量验收门禁
1. `npm run typecheck` — 0 错误
2. `npm run build` — shared / server / web 全量构建绿灯
3. 服务端全部测试（含新增 `harness-v020.test.ts`、`mysql-primary` 测试及全部既有测试）— 全部 PASS
4. `npm run eval` — **17/17 PASS**
5. `npm run eval:survey-bot` — **16/16 PASS**
6. `npm run test:e2e:campus` — Playwright 真浏览器全链路 PASS（0 控制台报错、0 页面错误、0 HTTP>=400）
