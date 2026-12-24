package com.ruoyi.telo;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Objects;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Telo-Campus 任务级开放接口（/api/v1/tasks）若依 Java 客户端。
 *
 * <p>仅依赖 JDK 11+ 标准库（{@code java.net.http.HttpClient}），无额外第三方依赖，
 * 自动完成中文请求头 UTF-8 URL 编码、任务提交、状态轮询、SSE 断线续传订阅、阶段审定续跑、取消与重试。
 */
public final class TeloCampusTaskClient {

    private static final Pattern STATUS_FIELD_PATTERN = Pattern.compile("\"status\"\\s*:\\s*\"([a-z_]+)\"");

    private final String baseUrl;
    private final String serviceKey;
    private final HttpClient httpClient;
    private final Duration requestTimeout;

    public TeloCampusTaskClient(String baseUrl, String serviceKey) {
        this(
                baseUrl,
                serviceKey,
                HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build(),
                Duration.ofSeconds(30)
        );
    }

    public TeloCampusTaskClient(String baseUrl, String serviceKey, HttpClient httpClient, Duration requestTimeout) {
        if (baseUrl == null || baseUrl.trim().isEmpty()) {
            throw new IllegalArgumentException("baseUrl must not be blank");
        }
        if (serviceKey == null || serviceKey.trim().length() < 16) {
            throw new IllegalArgumentException("serviceKey must be at least 16 characters");
        }
        this.baseUrl = baseUrl.trim().replaceAll("/+$", "");
        this.serviceKey = serviceKey.trim();
        this.httpClient = Objects.requireNonNull(httpClient, "httpClient must not be null");
        this.requestTimeout = Objects.requireNonNull(requestTimeout, "requestTimeout must not be null");
    }

    /**
     * 当前操作教师/管理员身份头（中文字段会自动执行 UTF-8 URL 编码）。
     */
    public static final class CampusIdentity {
        private final String userId;
        private final String username;
        private final String displayName;
        private final String role;
        private final String deptCode;
        private final String deptName;
        private final String majorCode;
        private final String majorName;
        private final String orgRole;

        private CampusIdentity(Builder builder) {
            this.userId = builder.userId;
            this.username = builder.username;
            this.displayName = builder.displayName;
            this.role = builder.role;
            this.deptCode = builder.deptCode;
            this.deptName = builder.deptName;
            this.majorCode = builder.majorCode;
            this.majorName = builder.majorName;
            this.orgRole = builder.orgRole;
        }

        public static Builder builder(String userId) {
            return new Builder(userId);
        }

        public static final class Builder {
            private final String userId;
            private String username = "";
            private String displayName = "";
            private String role = "teacher";
            private String deptCode = "";
            private String deptName = "";
            private String majorCode = "";
            private String majorName = "";
            private String orgRole = "";

            private Builder(String userId) {
                if (userId == null || userId.trim().isEmpty()) {
                    throw new IllegalArgumentException("userId must not be blank");
                }
                this.userId = userId.trim();
            }

            public Builder username(String username) {
                this.username = safeTrim(username);
                return this;
            }

            public Builder displayName(String displayName) {
                this.displayName = safeTrim(displayName);
                return this;
            }

            /** teacher | student（默认禁止经服务头提权为 admin） */
            public Builder role(String role) {
                this.role = safeTrim(role);
                return this;
            }

            public Builder dept(String deptCode, String deptName) {
                this.deptCode = safeTrim(deptCode);
                this.deptName = safeTrim(deptName);
                return this;
            }

            public Builder major(String majorCode, String majorName) {
                this.majorCode = safeTrim(majorCode);
                this.majorName = safeTrim(majorName);
                return this;
            }

            /** teacher | major_lead | dept_admin */
            public Builder orgRole(String orgRole) {
                this.orgRole = safeTrim(orgRole);
                return this;
            }

            public CampusIdentity build() {
                return new CampusIdentity(this);
            }
        }
    }

    /**
     * HTTP 接口原始响应封装（便于接入项目自有的 Jackson / Fastjson2 解析）。
     */
    public static final class ApiResult {
        private final int statusCode;
        private final String body;

        public ApiResult(int statusCode, String body) {
            this.statusCode = statusCode;
            this.body = body == null ? "" : body;
        }

        public int getStatusCode() {
            return statusCode;
        }

        public String getBody() {
            return body;
        }

        public boolean is2xx() {
            return statusCode >= 200 && statusCode < 300;
        }
    }

    /**
     * SSE 实时事件对象。
     */
    public static final class SseEvent {
        private final long id;
        private final String event;
        private final String data;

        public SseEvent(long id, String event, String data) {
            this.id = id;
            this.event = event;
            this.data = data;
        }

        public long getId() {
            return id;
        }

        public String getEvent() {
            return event;
        }

        public String getData() {
            return data;
        }
    }

    /**
     * 提交智能体任务：{@code POST /api/v1/tasks}（成功返回 202 Accepted）。
     */
    public ApiResult submitTask(CampusIdentity identity, String taskPayloadJson)
            throws IOException, InterruptedException {
        return sendJson("POST", "/api/v1/tasks", identity, taskPayloadJson);
    }

    /**
     * 查询单条任务详情（含 artifacts 与 logs）：{@code GET /api/v1/tasks/{taskId}}。
     */
    public ApiResult getTask(CampusIdentity identity, String taskId)
            throws IOException, InterruptedException {
        return sendGet("/api/v1/tasks/" + urlEncode(taskId), identity);
    }

    /**
     * 查询任务列表：{@code GET /api/v1/tasks}。
     *
     * @param scope 可选：{@code null}（本人任务）、{@code "dept"}（院系管理员查所辖院系任务）、{@code "campus"}（校级管理员）
     */
    public ApiResult listTasks(CampusIdentity identity, String scope, String status, String deptId, int limit)
            throws IOException, InterruptedException {
        return listTasks(identity, scope, status, deptId, null, limit);
    }

    /**
     * 查询任务列表（支持按专业 {@code majorId} 过滤）：{@code GET /api/v1/tasks}。
     *
     * @param scope   可选：{@code null}（本人任务）、{@code "dept"}（院系管理员查所辖院系任务）、{@code "campus"}（校级管理员）
     * @param majorId 可选：按专业 ID 过滤
     */
    public ApiResult listTasks(
            CampusIdentity identity,
            String scope,
            String status,
            String deptId,
            String majorId,
            int limit
    ) throws IOException, InterruptedException {
        StringBuilder qs = new StringBuilder();
        appendQuery(qs, "scope", scope);
        appendQuery(qs, "status", status);
        appendQuery(qs, "deptId", deptId);
        appendQuery(qs, "majorId", majorId);
        if (limit > 0) {
            appendQuery(qs, "limit", String.valueOf(limit));
        }
        String path = qs.length() > 0 ? "/api/v1/tasks?" + qs : "/api/v1/tasks";
        return sendGet(path, identity);
    }

    /**
     * 轮询任务直至进入终态或人工等待态（completed / failed / timed_out / cancelled / waiting_*）。
     */
    public ApiResult pollUntilSettled(
            CampusIdentity identity,
            String taskId,
            Duration pollInterval,
            Duration maxWait
    ) throws IOException, InterruptedException {
        Objects.requireNonNull(pollInterval, "pollInterval must not be null");
        Objects.requireNonNull(maxWait, "maxWait must not be null");
        long intervalMs = Math.max(200L, pollInterval.toMillis());
        long deadlineNanos = System.nanoTime() + maxWait.toNanos();
        ApiResult latest = getTask(identity, taskId);
        while (latest.is2xx() && !isSettledStatus(extractStatus(latest.getBody()))) {
            if (System.nanoTime() >= deadlineNanos) {
                break;
            }
            Thread.sleep(intervalMs);
            latest = getTask(identity, taskId);
        }
        return latest;
    }

    /**
     * 订阅任务实时进度 SSE 流：{@code GET /api/v1/tasks/{taskId}/stream}。
     *
     * <p>断线重连时传入上次收到的 {@code event.getId()} 作为 {@code afterSeq}，
     * 会同时携带 {@code afterSeq} 查询参数与 {@code Last-Event-ID} 请求头，实现零漏帧重放。
     */
    public void streamTaskEvents(
            CampusIdentity identity,
            String taskId,
            long afterSeq,
            Consumer<SseEvent> onEvent
    ) throws IOException, InterruptedException {
        Objects.requireNonNull(onEvent, "onEvent must not be null");
        String path = "/api/v1/tasks/" + urlEncode(taskId) + "/stream"
                + (afterSeq > 0 ? "?afterSeq=" + afterSeq : "");

        HttpRequest.Builder reqBuilder = HttpRequest.newBuilder()
                .uri(URI.create(baseUrl + path))
                .header("Accept", "text/event-stream")
                .GET();
        if (afterSeq > 0) {
            reqBuilder.header("Last-Event-ID", String.valueOf(afterSeq));
        }
        applyCampusHeaders(reqBuilder, identity);

        HttpResponse<InputStream> response = httpClient.send(
                reqBuilder.build(),
                HttpResponse.BodyHandlers.ofInputStream()
        );
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            String errBody;
            try (InputStream in = response.body()) {
                errBody = new String(in.readAllBytes(), StandardCharsets.UTF_8);
            }
            throw new IOException("SSE stream failed with HTTP " + response.statusCode() + ": " + errBody);
        }

        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
            long currentId = 0L;
            String currentEvent = "message";
            StringBuilder dataBuf = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isEmpty()) {
                    if (dataBuf.length() > 0) {
                        onEvent.accept(new SseEvent(currentId, currentEvent, dataBuf.toString()));
                        dataBuf.setLength(0);
                    }
                    currentId = 0L;
                    currentEvent = "message";
                    continue;
                }
                if (line.startsWith(":")) {
                    // Heartbeat comment (: keepalive)
                    continue;
                }
                if (line.startsWith("id:")) {
                    try {
                        currentId = Long.parseLong(line.substring(3).trim());
                    } catch (NumberFormatException ignored) {
                        currentId = 0L;
                    }
                } else if (line.startsWith("event:")) {
                    currentEvent = line.substring(6).trim();
                } else if (line.startsWith("data:")) {
                    if (dataBuf.length() > 0) {
                        dataBuf.append('\n');
                    }
                    dataBuf.append(line.substring(5).trim());
                }
            }
            if (dataBuf.length() > 0) {
                onEvent.accept(new SseEvent(currentId, currentEvent, dataBuf.toString()));
            }
        }
    }

    /**
     * 人工确认 / 澄清回填 / 阶段审定续跑：{@code POST /api/v1/tasks/{taskId}/confirm}。
     */
    public ApiResult confirmTask(CampusIdentity identity, String taskId, String confirmPayloadJson)
            throws IOException, InterruptedException {
        return sendJson("POST", "/api/v1/tasks/" + urlEncode(taskId) + "/confirm", identity, confirmPayloadJson);
    }

    /**
     * 分阶段审定续跑便捷方法：不传 {@code overrideSelectedKbIds} 时自动保留原任务已鉴权的知识库范围；
     * 传入时按新列表重新鉴权覆盖。
     */
    public ApiResult continueStage(
            CampusIdentity identity,
            String taskId,
            String reviewMessage,
            List<String> overrideSelectedKbIds
    ) throws IOException, InterruptedException {
        StringBuilder json = new StringBuilder(128);
        json.append("{\"action\":\"continue\",\"message\":\"")
                .append(escapeJson(reviewMessage == null ? "" : reviewMessage))
                .append('"');
        if (overrideSelectedKbIds != null) {
            json.append(",\"selectedKbIds\":[");
            int written = 0;
            for (String kbId : overrideSelectedKbIds) {
                if (kbId == null) {
                    continue;
                }
                String trimmed = kbId.trim();
                if (trimmed.isEmpty()) {
                    continue;
                }
                if (written > 0) {
                    json.append(',');
                }
                json.append('"').append(escapeJson(trimmed)).append('"');
                written++;
            }
            json.append(']');
        }
        json.append('}');
        return confirmTask(identity, taskId, json.toString());
    }

    /**
     * 取消运行中或等待中的任务：{@code POST /api/v1/tasks/{taskId}/cancel}。
     */
    public ApiResult cancelTask(CampusIdentity identity, String taskId)
            throws IOException, InterruptedException {
        return sendJson("POST", "/api/v1/tasks/" + urlEncode(taskId) + "/cancel", identity, "{}");
    }

    /**
     * 复用原上下文与已授权知识库重新提交任务：{@code POST /api/v1/tasks/{taskId}/retry}。
     */
    public ApiResult retryTask(CampusIdentity identity, String taskId)
            throws IOException, InterruptedException {
        return sendJson("POST", "/api/v1/tasks/" + urlEncode(taskId) + "/retry", identity, "{}");
    }

    private ApiResult sendGet(String path, CampusIdentity identity) throws IOException, InterruptedException {
        HttpRequest.Builder req = HttpRequest.newBuilder()
                .uri(URI.create(baseUrl + path))
                .timeout(requestTimeout)
                .GET();
        applyCampusHeaders(req, identity);
        HttpResponse<String> resp = httpClient.send(req.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        return new ApiResult(resp.statusCode(), resp.body());
    }

    private ApiResult sendJson(String method, String path, CampusIdentity identity, String jsonBody)
            throws IOException, InterruptedException {
        String payload = jsonBody == null ? "{}" : jsonBody;
        HttpRequest.Builder req = HttpRequest.newBuilder()
                .uri(URI.create(baseUrl + path))
                .timeout(requestTimeout)
                .header("Content-Type", "application/json; charset=utf-8")
                .method(method, HttpRequest.BodyPublishers.ofString(payload, StandardCharsets.UTF_8));
        applyCampusHeaders(req, identity);
        HttpResponse<String> resp = httpClient.send(req.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        return new ApiResult(resp.statusCode(), resp.body());
    }

    private static String requireAsciiHeaderValue(String headerName, String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch < 0x20 || ch > 0x7E) {
                throw new IllegalArgumentException(
                        headerName + " 仅支持可见 ASCII 字符（检测到非 ASCII 或控制字符）；中文姓名请通过 displayName 传入"
                );
            }
        }
        return value;
    }

    private void applyCampusHeaders(HttpRequest.Builder builder, CampusIdentity id) {
        Objects.requireNonNull(id, "identity must not be null");
        builder.header("X-Campus-Service-Key", serviceKey);
        builder.header("X-Campus-User-Id", requireAsciiHeaderValue("X-Campus-User-Id", id.userId));
        if (!id.username.isEmpty()) {
            builder.header("X-Campus-Username", requireAsciiHeaderValue("X-Campus-Username", id.username));
        }
        if (!id.displayName.isEmpty()) {
            builder.header("X-Campus-Display-Name", urlEncode(id.displayName));
        }
        if (!id.role.isEmpty()) {
            builder.header("X-Campus-Role", requireAsciiHeaderValue("X-Campus-Role", id.role));
        }
        if (!id.deptCode.isEmpty()) {
            builder.header("X-Campus-Dept-Code", urlEncode(id.deptCode));
        }
        if (!id.deptName.isEmpty()) {
            builder.header("X-Campus-Dept-Name", urlEncode(id.deptName));
        }
        if (!id.majorCode.isEmpty()) {
            builder.header("X-Campus-Major-Code", urlEncode(id.majorCode));
        }
        if (!id.majorName.isEmpty()) {
            builder.header("X-Campus-Major-Name", urlEncode(id.majorName));
        }
        if (!id.orgRole.isEmpty()) {
            builder.header("X-Campus-Org-Role", urlEncode(id.orgRole));
        }
    }

    private static String extractStatus(String jsonBody) {
        if (jsonBody == null) {
            return "";
        }
        Matcher m = STATUS_FIELD_PATTERN.matcher(jsonBody);
        return m.find() ? m.group(1) : "";
    }

    private static boolean isSettledStatus(String status) {
        return "completed".equals(status)
                || "failed".equals(status)
                || "timed_out".equals(status)
                || "cancelled".equals(status)
                || "waiting_clarification".equals(status)
                || "waiting_approval".equals(status);
    }

    private static void appendQuery(StringBuilder sb, String key, String value) {
        if (value == null || value.trim().isEmpty()) {
            return;
        }
        if (sb.length() > 0) {
            sb.append('&');
        }
        sb.append(urlEncode(key)).append('=').append(urlEncode(value.trim()));
    }

    private static String urlEncode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String safeTrim(String value) {
        return value == null ? "" : value.trim();
    }

    private static String escapeJson(String input) {
        StringBuilder out = new StringBuilder(input.length() + 8);
        for (int i = 0; i < input.length(); i++) {
            char ch = input.charAt(i);
            switch (ch) {
                case '"':
                    out.append("\\\"");
                    break;
                case '\\':
                    out.append("\\\\");
                    break;
                case '\n':
                    out.append("\\n");
                    break;
                case '\r':
                    out.append("\\r");
                    break;
                case '\t':
                    out.append("\\t");
                    break;
                default:
                    if (ch < 0x20) {
                        out.append(String.format("\\u%04x", (int) ch));
                    } else {
                        out.append(ch);
                    }
                    break;
            }
        }
        return out.toString();
    }
}
