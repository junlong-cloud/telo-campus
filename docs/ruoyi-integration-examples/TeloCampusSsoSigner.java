package com.ruoyi.telo;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.time.Instant;
import java.util.Base64;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;

/**
 * Telo-Campus 一次性高校单点登录令牌（campusToken）签发工具。
 *
 * <p>仅依赖 JDK 11+ 标准库，可直接复制到若依（RuoYi）后端工程中使用。
 *
 * <p>安全约定：
 * <ul>
 *   <li>签名算法固定为 HMAC-SHA256，令牌格式为 {@code campus.<b64urlPayload>.<b64urlSig>}；</li>
 *   <li>强制携带有限正数 {@code exp} 与随机唯一 {@code jti}（生产推荐 {@code ttlSeconds <= 300}，即 5 分钟内短期有效），服务端 {@code /api/auth/campus-sso/exchange} 持久化单次消费防重放；</li>
 *   <li>密钥长度必须 ≥ 16 位（生产建议 32+ 位高熵随机串），禁止使用 {@code replace_with_*}、{@code change_me*} 等占位串。</li>
 * </ul>
 */
public final class TeloCampusSsoSigner {

    private static final String HMAC_ALGORITHM = "HmacSHA256";
    private static final Base64.Encoder B64URL = Base64.getUrlEncoder().withoutPadding();
    private static final long MAX_TTL_SECONDS = 86_400L;

    private TeloCampusSsoSigner() {
    }

    /**
     * 单点登录身份声明。
     */
    public static final class SsoClaims {
        private final String sub;
        private final String username;
        private final String displayName;
        private final String role;
        private final String deptCode;
        private final String deptName;
        private final String majorCode;
        private final String majorName;
        private final String orgRole;

        private SsoClaims(Builder builder) {
            this.sub = builder.sub;
            this.username = builder.username;
            this.displayName = builder.displayName;
            this.role = builder.role;
            this.deptCode = builder.deptCode;
            this.deptName = builder.deptName;
            this.majorCode = builder.majorCode;
            this.majorName = builder.majorName;
            this.orgRole = builder.orgRole;
        }

        public static Builder builder(String userId, String username) {
            return new Builder(userId, username);
        }

        public static final class Builder {
            private final String sub;
            private final String username;
            private String displayName = "";
            private String role = "teacher";
            private String deptCode = "";
            private String deptName = "";
            private String majorCode = "";
            private String majorName = "";
            private String orgRole = "";

            private Builder(String userId, String username) {
                this.sub = requireNonBlank(userId, "userId");
                this.username = requireNonBlank(username, "username");
            }

            public Builder displayName(String displayName) {
                this.displayName = nonNull(displayName);
                return this;
            }

            /** 角色：teacher | student | admin */
            public Builder role(String role) {
                this.role = nonNull(role).isEmpty() ? "teacher" : role.trim();
                return this;
            }

            public Builder dept(String deptCode, String deptName) {
                this.deptCode = nonNull(deptCode);
                this.deptName = nonNull(deptName);
                return this;
            }

            /**
             * 专业代码与名称。
             * <p>注意：服务端同步专业归属依赖所属院系 {@code deptCode}，传入 {@code major(...)} 时必须同时调用 {@link #dept(String, String)}。
             */
            public Builder major(String majorCode, String majorName) {
                this.majorCode = nonNull(majorCode);
                this.majorName = nonNull(majorName);
                return this;
            }

            /** 组织角色：teacher | major_lead | dept_admin | campus_admin */
            public Builder orgRole(String orgRole) {
                this.orgRole = nonNull(orgRole);
                return this;
            }

            public SsoClaims build() {
                return new SsoClaims(this);
            }
        }
    }

    /**
     * 签发一次性 campusToken（便捷重载；生产推荐 {@code ttlSeconds <= 300}）。
     */
    public static String sign(
            String userId,
            String username,
            String displayName,
            String role,
            String deptCode,
            String deptName,
            String ssoSecret,
            long ttlSeconds
    ) {
        SsoClaims claims = SsoClaims.builder(userId, username)
                .displayName(displayName)
                .role(role)
                .dept(deptCode, deptName)
                .build();
        return sign(claims, ssoSecret, ttlSeconds);
    }

    /**
     * 签发一次性 campusToken（完整字段，含 exp 与随机 jti；生产推荐 {@code ttlSeconds <= 300}）。
     */
    public static String sign(SsoClaims claims, String ssoSecret, long ttlSeconds) {
        Objects.requireNonNull(claims, "claims must not be null");
        String secret = validateStrongSecret(ssoSecret);
        if (ttlSeconds <= 0L || ttlSeconds > MAX_TTL_SECONDS) {
            throw new IllegalArgumentException("ttlSeconds must be between 1 and " + MAX_TTL_SECONDS);
        }

        long exp = Instant.now().getEpochSecond() + ttlSeconds;
        String jti = UUID.randomUUID().toString();
        String json = buildClaimsJson(claims, jti, exp);
        String payload = B64URL.encodeToString(json.getBytes(StandardCharsets.UTF_8));
        String signature = hmacSha256Base64Url(secret, payload);
        return "campus." + payload + "." + signature;
    }

    /**
     * 拼接若依「系统管理」iframe 免登嵌入治理台地址：
     * {@code https://<telo-host>/?embed=campus-admin&campusToken=<token>}
     */
    public static String buildCampusAdminEmbedUrl(String teloBaseUrl, String campusToken) {
        return buildEmbedUrl(teloBaseUrl, "campus-admin", campusToken);
    }

    /**
     * 拼接通用 iframe 免登嵌入地址。
     */
    public static String buildEmbedUrl(String teloBaseUrl, String embedTarget, String campusToken) {
        String base = requireNonBlank(teloBaseUrl, "teloBaseUrl").replaceAll("/+$", "");
        String target = requireNonBlank(embedTarget, "embedTarget");
        String token = requireNonBlank(campusToken, "campusToken");
        return base + "/?embed=" + urlEncode(target) + "&campusToken=" + urlEncode(token);
    }

    private static String buildClaimsJson(SsoClaims c, String jti, long exp) {
        StringBuilder sb = new StringBuilder(256);
        sb.append('{');
        appendJsonField(sb, "sub", c.sub, true);
        appendJsonField(sb, "username", c.username, false);
        if (!c.displayName.isEmpty()) {
            appendJsonField(sb, "displayName", c.displayName, false);
        }
        appendJsonField(sb, "role", c.role, false);
        if (!c.deptCode.isEmpty()) {
            appendJsonField(sb, "deptCode", c.deptCode, false);
        }
        if (!c.deptName.isEmpty()) {
            appendJsonField(sb, "deptName", c.deptName, false);
        }
        if (!c.majorCode.isEmpty()) {
            appendJsonField(sb, "majorCode", c.majorCode, false);
        }
        if (!c.majorName.isEmpty()) {
            appendJsonField(sb, "majorName", c.majorName, false);
        }
        if (!c.orgRole.isEmpty()) {
            appendJsonField(sb, "orgRole", c.orgRole, false);
        }
        appendJsonField(sb, "jti", jti, false);
        sb.append(",\"exp\":").append(exp).append('}');
        return sb.toString();
    }

    private static void appendJsonField(StringBuilder sb, String key, String value, boolean first) {
        if (!first) {
            sb.append(',');
        }
        sb.append('"').append(escapeJson(key)).append("\":\"").append(escapeJson(value)).append('"');
    }

    private static String hmacSha256Base64Url(String secret, String message) {
        try {
            Mac mac = Mac.getInstance(HMAC_ALGORITHM);
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), HMAC_ALGORITHM));
            byte[] digest = mac.doFinal(message.getBytes(StandardCharsets.UTF_8));
            return B64URL.encodeToString(digest);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("Failed to sign campusToken with HmacSHA256", e);
        }
    }

    private static String validateStrongSecret(String raw) {
        if (raw == null || raw.trim().length() < 16) {
            throw new IllegalArgumentException("TELO_CAMPUS_SSO_SECRET must be at least 16 characters");
        }
        String trimmed = raw.trim();
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.startsWith("replace_with_")
                || lower.startsWith("change_me")
                || lower.startsWith("changeme")
                || lower.startsWith("your_")
                || lower.startsWith("your-")
                || lower.startsWith("example")
                || lower.startsWith("default_secret")
                || lower.startsWith("default-secret")
                || trimmed.startsWith("请替换")) {
            throw new IllegalArgumentException(
                    "TELO_CAMPUS_SSO_SECRET must not use placeholder values such as replace_with_* or change_me*");
        }
        return trimmed;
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
                case '\b':
                    out.append("\\b");
                    break;
                case '\f':
                    out.append("\\f");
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

    private static String urlEncode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String requireNonBlank(String value, String name) {
        if (value == null || value.trim().isEmpty()) {
            throw new IllegalArgumentException(name + " must not be blank");
        }
        return value.trim();
    }

    private static String nonNull(String value) {
        return value == null ? "" : value.trim();
    }
}
