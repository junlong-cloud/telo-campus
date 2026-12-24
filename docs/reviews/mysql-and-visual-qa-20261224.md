# Telo-Campus MySQL 8.0 并发加固与 Office 视觉质检审查报告

- **日期**：2026-12-24
- **分支**：`feat/mysql-async-and-visual-qa`
- **工作树**：`Telo-Campus-wt-mysql-async`
- **审查与实施范围**：MySQL 8.0 / 达梦兼容 DDL、连接池与写穿一致性、全异步 Repository、并发配额防超发事务，以及 Office（`.docx` / `.pptx`）双层交付前质检与自修管线。

---

## 一、深度审计发现的真实缺陷与根因

### 1. MySQL 8.0 连接认证与 DDL 隐患（实机验证复现）
1. **`caching_sha2_password` 首次连接直接报错（阻断级）**：
   - 实测本机 Docker `mysql:8.0.46`（端口 `33079`）运行原 `scripts/init-mysql.mjs` 时，`mysql2@3.27.0` 直接抛出 `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` 导致建表和服务端启动失败。
   - 根因：`mysql-adapter.ts` 与 `init-mysql.mjs` 均未配置 `ssl`（`MYSQL_SSL`）或非 TLS 内网场景下的 `allowPublicKeyRetrieval`。
2. **`schema.mysql.sql` 弃用语法与表/索引缺口**：
   - 原 DDL 使用 17 处 `TINYINT(1)`，在 MySQL 8.0.46 上产生 17 条 `Warning 1681: Integer display width is deprecated`；且缺少 `SET NAMES utf8mb4`、`tenants` 表、`token_quota_reservations` 预占表；`campus_task_logs` 仅建普通索引而非 `(task_id, seq)` 唯一键；`token_usage_ledger` 缺少 `(tenant_id, major_id, created_at)` 与 `(task_id)` 索引。
3. **`ON DUPLICATE KEY UPDATE VALUES(col)` 弃用告警风险**：
   - 原 `mysql-adapter.ts` `upsertRow()` 生成 `\`col\` = VALUES(\`col\`)`，在 MySQL 8.0.20+ 会触发 `Warning 1287` 且未来将在 MySQL 9.x 移除。
4. **写穿同步静默吞错与删除漏同步**：
   - 原 `mirrorCampusRowToMysql()` 采用 `void upsertRow(...).catch(() => {})`，失败时不更新 `lastError`、不翻转 `ready`、无重试队列、无失败计数；且 `campus-admin.ts` 的 4 处 `DELETE`（院系/专业/配额/资源分发）未镜像同步至 MySQL，导致双库残余幽灵记录。
   - 初始实现 `flushMirrorQueue()` 时还发现并修复了并发竞态：当 `mirrorQueue` 刚被 `drainMirrorQueue()` 弹出但 `await upsertRow()` 尚在飞行中时，`flushMirrorQueue()` 若仅检查 `queue.length > 0` 会提前返回；现已通过追踪 `activeDrainPromise` 确保优雅刷盘与停机不丢写。
5. **Token 配额超额拦截与账本记账存在并发竞态**：
   - 原逻辑先读 `SUM(total_tokens)`，等大模型调用完成后再写 `token_usage_ledger`。高并发突发请求下，所有请求在首条账本落盘前都会通过配额检查，导致严重超额漏扣；同时缺少幂等结算键，重试结算可能重复扣账。

### 2. Office 成品生成与质检审计发现
1. **`office-engine.ts` 两处实际版式缺陷**：
   - 标题解析正则 `^(#{1,4})\s+` 仅支持 1–4 级标题，5/6 级标题（`#####`）会以原始 Markdown 符号直出到 Word 正文。
   - `includeCover: true` 或目录启用但正文为空时，末尾仍强制追加 `PageBreak`，产生空白尾页。
2. **缺少统一交付前结构/视觉质检与自动修复闭环**：
   - 原先仅有面向输入对象的 `auditPptxDeckLayout`，对实际生成的 `.docx` / `.pptx` 二进制 OOXML 包缺少图片断链/0字节、表格列宽超出版心、形状越出 16:9 画布、中文字体（`eastAsia` / `<a:ea>`）缺失、残留 Markdown 符号、占位符与异常截断等巡检，也没有接入 `export_office_document` / `create_pptx_deck` / `edit_pptx_deck` / `patch_docx_section`。

---

## 二、核心变更清单

### 1. MySQL 8.0 生产级并发加固与全异步 Repository 层
- **`apps/server/src/db/schema.mysql.sql`**：
  - 增加 `SET NAMES utf8mb4;`、`tenants`、`token_quota_reservations` 表（共 37 张表）；
  - 全量移除 `TINYINT(1)` 改为 `TINYINT`，实测 MySQL 8.0.46 两轮幂等建表 **0 告警**；
  - 升级 `campus_task_logs` 为 `UNIQUE KEY uq_campus_task_logs_seq (task_id, seq)`，补齐 `idx_token_ledger_major_time`、`idx_token_ledger_task`、`idx_ai_audit_user_time`。
- **`apps/server/src/db/mysql-adapter.ts`**：
  - 新增 `MYSQL_SSL`（`disabled` / `required` / `skip-verify`）与 `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL`（非 TLS 默认 `true`，TLS 默认 `false`），补齐 `enableKeepAlive`、`maxIdle`、`idleTimeout`、`queueLimit`；
  - 重写引号与注释感知的 `splitMysqlStatements()`；
  - `buildSafeUpsertSql()` 改为全参数化 `ON DUPLICATE KEY UPDATE \`col\` = ?`（零 Warning 1287，兼容 MySQL 8.0/8.4/9.x 与达梦 DM8 MySQL 兼容模式）；
  - 新增 `query`、`execute`、`withTransaction`（自动识别死锁 `1213` / 锁等待超时 `1205` / 断连并退避重试）、`deleteById`、有界镜像重试队列（`enqueueMirrorUpsert` / `enqueueMirrorDelete` / `flushMirrorQueue`）、后台健康探活重连（`startHealthMonitor` / `stopHealthMonitor`）与 `getHealthSnapshot()` 指标快照。
- **`apps/server/src/db/campus-mysql-repo.ts`**（新增）：
  - 独立解耦的 `CampusMysqlRepository` 全异步仓储层，覆盖组织架构（院系/专业/成员）、配额策略与账本、资源分发、审计日志、开放任务与日志、核心项目/交接/会话/消息异步 CRUD；
  - 实现 `checkAndReserveTokenQuota()`（按 `id ASC` 确定性顺序对匹配配额策略加 `SELECT ... FOR UPDATE` 行锁，避免死锁并杜绝多实例并发超发）、`settleTokenQuotaReservation()`（基于 `FOR UPDATE` 行锁与确定性 `led_<reservationId>` 主键实现幂等结算、零重复扣账）、`releaseTokenQuotaReservation()`；
  - 实现 `appendTaskLog()`（锁父任务行 `FOR UPDATE` 分配连续 `seq`）与 `reconcileWithSqlite()`（SQLite ↔ MySQL 逐表条数/缺失 ID/账本 Token 差额自检与可选自动补齐）。
- **`apps/server/src/db.ts`、`campus-org.ts`、`campus-tasks.ts`、`campus-admin.ts`、`sessions.ts`、`channels.ts`**：
  - SQLite 默认单实例模式同样补充 `token_quota_reservations` 与 `BEGIN IMMEDIATE` 原子预占/幂等结算/异常释放闭环，保持零配置 SQLite 模式完全兼容；
  - `campus-admin.ts` 补齐 4 处删除操作向 MySQL 的镜像同步，并新增管理员诊断接口 `GET /api/admin/campus/db-health`（支持 `?reconcile=1&repair=1`）；
  - 更新 `scripts/init-mysql.mjs`（支持 `--verify-idempotent`、SSL 与 `allowPublicKeyRetrieval`）、`docker-compose.yml`、`Dockerfile`（增加健康检查）与 `.env.example`。

### 2. Office 交付前视觉/结构质检与自修管线
- **`apps/server/src/deliverable-visual-qa.ts`**（新增）：
  - **Layer A（零外部依赖确定性结构巡检）**：直接解析 `.docx` / `.pptx` OOXML ZIP 包，巡检：
    - 包结构完整性（`OFFICE_CORRUPT_ZIP` / `DOCX_INVALID_PACKAGE` / `PPTX_INVALID_PACKAGE`）；
    - 空页/空白尾页/空白幻灯片/过多连续空段；
    - 表格列宽超出版心（`.docx` 按 `pgSz - margins` 计算 twips，`.pptx` 按 `sldSz` 与 `graphicFrame` EMU 校验）与 16:9 形状越界、文本框高度溢出风险；
    - 图片断链（dangling `r:embed` / ZIP 缺媒体文件）、0 字节空图、损坏文件头及 `[附图：...]` 降级占位；
    - 中文字体声明缺失（`.docx` `w:eastAsia`，`.pptx` 主题 `<a:ea>` 与 run `<a:ea>` 精准区分 `<a:cs>`）；
    - 未渲染 Markdown 原文符号（`**`、`###`、`` ` ``、代码围栏、链接、表格分隔线），同时排除 `.docx` 合法代码块；
    - 页眉页脚完整性、未替换占位符（`{{...}}` / `TODO`）与异常截断（未闭合中文括号）。
  - **Layer B（可选 LibreOffice / WPS 视觉渲染层）**：自动探测 `TELO_OFFICE_RENDERER_BIN` 或本机 LibreOffice，可用时无头转 PDF 并借助 `pdftoppm` 逐页栅格化检查疑似白页与尺寸；无渲染环境时优雅降级返回结构化说明，不阻塞交付。
  - **安全确定性自修**：`autoRepairDocxBuffer()`（移除空白尾页分页符、等比压缩超宽表格至版心宽度、补齐中文 `Microsoft YaHei` 字体、清洗残留 Markdown 符号）与 `autoRepairPptxBuffer()`（清洗 Markdown、越界形状回拉安全区、缩放超宽表格列宽、补齐 `<a:ea>` 字体）。
- **`apps/server/src/office-engine.ts`、`pptx-studio.ts`、`pi-runtime.ts`**：
  - 导出 `buildProDocxWithQa()` 与 `buildPptxWithQa()`（原 `buildProDocxBuffer` / `buildPptxBuffer` 签名 100% 兼容）；
  - 接入 `export_office_document`、`create_pptx_deck`、`edit_pptx_deck`、`patch_docx_section`，在返回 `details.qaReport` 与文本摘要中呈现自动修复记录与优化建议；
  - 新增复用工具 `inspect_office_deliverable`（支持对项目内 `.docx`/`.pptx` 执行双层质检与可选自动写回修复）。

---

## 三、实测验证证据

### 1. 真实 MySQL 8.0.46 Docker 容器集成验证（独立端口 `33079`，测后已 `docker rm -f` 清理）
- **建表与幂等验证**（`node scripts/init-mysql.mjs --verify-idempotent`）：
  - 第 1 轮建表：执行 38 条语句，生成 37 张表，非 1050 告警 **0 条**；
  - 第 2 轮幂等复验：稳定 37 张表，非 1050 告警 **0 条**，退出码 `0`。
- **并发事务与异步仓储集成测试**（`TELO_TEST_MYSQL_HOST=127.0.0.1 TELO_TEST_MYSQL_PORT=33079 npx tsx --test src/mysql-async-and-visual-qa.test.ts`）：
  - 7/7 用例全部通过（0 fail, 0 skipped）；
  - **12 并发配额抢占压测**（上限 `1000` Tokens，单次预占 `300`）：精确放行 **3** 个（`900 <= 1000`）、精确拦截 **9** 个，无竞态漏扣；重复结算幂等验证仅记账 1 笔，最终精确 `1000/1000`；
  - **15 并发任务日志写入压测**：`campus_task_logs` 严格生成连续 `seq = 1..15`，无冲突无死锁；
  - **写穿镜像刷盘 + SQLite↔MySQL 对账补齐**：精准检出缺失 ID 并通过 `repairMissingInMysql: true` 自动补齐。

### 2. 本地环境说明（Layer B 视觉渲染）
- 本机未安装 LibreOffice / WPS 无头渲染二进制，Layer B 自动优雅降级为 `available: false` 并返回清晰中文说明；Layer A 零依赖确定性巡检与自动修复在 `.docx` 与 `.pptx` 正向/缺陷注入/损坏包场景下均 100% 实测通过。

### 3. 全量构建与回归门禁（`npm run typecheck && npm test && npm run build && npm run eval`）
- `npm run typecheck`：`@teachcub/shared`、`@teachcub/server`、`@teachcub/web` 全部 0 报错通过；
- `npm run build`：三包全量编译与 Vite 生产打包（1657 modules）0 报错通过；
- `npm test`：70 项测试全部绿灯（68 通过 / 0 失败 / 2 跳过；其中实时 MySQL 8.0 用例已通过 `TELO_TEST_MYSQL_HOST` 实机单独跑通 7/7）；
- `npm run eval`：17/17 Harness 门禁 100.0% 通过。
