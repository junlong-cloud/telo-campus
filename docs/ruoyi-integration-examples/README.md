# 若依（RuoYi）Java 实战联调代码包

本目录提供 3 个**零外部依赖（仅用 JDK 11+ 标准库 `java.net.http` 与 `javax.crypto`）**的 Java 参考类，可直接复制到若依工程（如 `ruoyi-admin` 或 `ruoyi-system` 的 `com.ruoyi.telo` 包）中开箱联调。

## 文件清单

| 文件 | 用途 |
|---|---|
| [`TeloCampusSsoSigner.java`](./TeloCampusSsoSigner.java) | 签发带强制 `exp` + 一次性 `jti` 的 `campusToken`，并拼接 `?embed=campus-admin&campusToken=...` 免登地址 |
| [`TeloCampusTaskClient.java`](./TeloCampusTaskClient.java) | 封装 `/api/v1/tasks` 全生命周期调用：自动 UTF-8 URL 编码中文 Header、提交任务、按 `scope=dept` 查院系任务、轮询、SSE 断线续传（`afterSeq` + `Last-Event-ID`）、阶段审定续跑（`/confirm`）、取消与重试 |
| [`TeloWebhookVerifier.java`](./TeloWebhookVerifier.java) | 校验 Webhook `X-Telo-Signature`（恒定时间 HMAC-SHA256 比对）与 `X-Telo-Timestamp` 防重放时间窗，内置 6 类全事件常量 |

## 快速接入示例

### 1. 签发若依 iframe 治理台免登链接

```java
String token = TeloCampusSsoSigner.sign(
    TeloCampusSsoSigner.SsoClaims.builder("1001", "admin_campus")
        .displayName("教务处管理员")
        .role("admin")
        .dept("D00", "教务处")
        .orgRole("campus_admin")
        .build(),
    ssoSecret, // 与服务端 TELO_CAMPUS_SSO_SECRET 一致（>=16 位高熵随机串）
    300        // 建议短期有效，单次消费不可复用
);
String iframeUrl = TeloCampusSsoSigner.buildCampusAdminEmbedUrl("https://telo.campus.edu.cn", token);
```

### 2. 若依后台提交任务与阶段续跑

```java
TeloCampusTaskClient client = new TeloCampusTaskClient("http://10.0.0.20:3100", serviceKey);
TeloCampusTaskClient.CampusIdentity teacher = TeloCampusTaskClient.CampusIdentity.builder("1001")
    .username("zhai_teacher")
    .displayName("翟老师")
    .dept("D01", "服装与纺织学院")
    .major("280402", "服装工程技术")
    .orgRole("dept_admin")
    .build();

// 提交任务（自动编码中文 Header）
String body = "{\"title\":\"第1批调研附件\",\"prompt\":\"请生成280402第1批底稿\","
    + "\"skillSlug\":\"campus-bk-research\",\"callbackUrl\":\"http://10.0.0.12:8080/api/ai/callback\"}";
TeloCampusTaskClient.ApiResult submitted = client.submitTask(teacher, body);

// 院系管理员按院系范围查看任务（普通教师传 scope=dept 返回 403）
TeloCampusTaskClient.ApiResult deptTasks = client.listTasks(teacher, "dept", null, null, 50);

// 阶段审定续跑（不传第 4 参数时自动保留原任务 selectedKbIds）
client.continueStage(teacher, taskId, "第1批已审定无误，请继续推进第2批。", null);
```

### 3. Spring Boot Webhook 回调验签 Controller 模板

```java
@PostMapping("/api/ai/callback")
public ResponseEntity<String> onTeloCallback(
        @RequestHeader(value = TeloWebhookVerifier.HEADER_EVENT, required = false) String event,
        @RequestHeader(value = TeloWebhookVerifier.HEADER_DELIVERY_ID, required = false) String deliveryId,
        @RequestHeader(value = TeloWebhookVerifier.HEADER_TIMESTAMP, required = false) String timestamp,
        @RequestHeader(value = TeloWebhookVerifier.HEADER_SIGNATURE, required = false) String signature,
        @RequestBody byte[] rawBody
) {
    TeloWebhookVerifier.VerifyResult vr = TeloWebhookVerifier.verify(
        serviceKey, timestamp, signature, rawBody
    );
    if (!vr.isValid()) {
        return ResponseEntity.status(401).body(vr.getReason());
    }
    // 建议按 deliveryId 做幂等去重（5xx 重试时 X-Telo-Delivery-Id 保持不变）
    // 按 event 分发处理：
    //   campus.task.finished | campus.task.failed | campus.task.timed_out
    //   campus.task.cancelled | campus.task.waiting_clarification | campus.task.waiting_approval
    return ResponseEntity.ok("ok");
}
```

## 更多参考文档

- 完整接口契约与安全约束：[高校业务系统对接规范](../campus-integration-api.md)
- 本地启动、冒烟测试与排障清单：[研发 5 分钟开箱联调与排障指南](../campus-dev-quickstart-and-troubleshooting.md)
