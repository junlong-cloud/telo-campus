package com.ruoyi.telo;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Locale;

/**
 * Telo-Campus 任务回调 Webhook 防伪签名与防重放校验器。
 *
 * <p>仅依赖 JDK 11+ 标准库，直接用于若依后端回调 Controller：
 * <ol>
 *   <li>读取原始 HTTP 请求体字节（切勿先反序列化再重新 {@code JSON.toJSONString}，否则空格/字段顺序变化会导致验签失败）；</li>
 *   <li>读取请求头 {@code X-Telo-Timestamp}、{@code X-Telo-Signature}、{@code X-Telo-Event}、{@code X-Telo-Delivery-Id}；</li>
 *   <li>调用 {@link #verify(String, String, String, byte[])} 校验时间窗与恒定时间 HMAC-SHA256 签名；</li>
 *   <li>按 {@code X-Telo-Delivery-Id} 做业务侧幂等去重（5xx 重试时投递 ID 保持不变）。</li>
 * </ol>
 *
 * <p>签名算法：{@code X-Telo-Signature = "sha256=" + lowerHex(HMAC_SHA256(TELO_CAMPUS_SERVICE_KEY, timestamp + "." + rawBody))}。
 */
public final class TeloWebhookVerifier {

    public static final String HEADER_EVENT = "X-Telo-Event";
    public static final String HEADER_DELIVERY_ID = "X-Telo-Delivery-Id";
    public static final String HEADER_TIMESTAMP = "X-Telo-Timestamp";
    public static final String HEADER_SIGNATURE = "X-Telo-Signature";

    public static final String EVENT_FINISHED = "campus.task.finished";
    public static final String EVENT_FAILED = "campus.task.failed";
    public static final String EVENT_TIMED_OUT = "campus.task.timed_out";
    public static final String EVENT_CANCELLED = "campus.task.cancelled";
    public static final String EVENT_WAITING_CLARIFICATION = "campus.task.waiting_clarification";
    public static final String EVENT_WAITING_APPROVAL = "campus.task.waiting_approval";

    /** 默认允许的防重放时间偏差窗口（秒）：±5 分钟。 */
    public static final long DEFAULT_MAX_SKEW_SECONDS = 300L;

    private static final String HMAC_ALGORITHM = "HmacSHA256";
    private static final String SIG_PREFIX = "sha256=";
    private static final char[] HEX_LOWER = "0123456789abcdef".toCharArray();

    private TeloWebhookVerifier() {
    }

    /**
     * 验签结果对象。
     */
    public static final class VerifyResult {
        private final boolean valid;
        private final String reason;

        private VerifyResult(boolean valid, String reason) {
            this.valid = valid;
            this.reason = reason;
        }

        public static VerifyResult ok() {
            return new VerifyResult(true, "ok");
        }

        public static VerifyResult fail(String reason) {
            return new VerifyResult(false, reason);
        }

        public boolean isValid() {
            return valid;
        }

        public String getReason() {
            return reason;
        }
    }

    /**
     * 使用默认 ±300 秒防重放窗口校验 Webhook 原始字节体。
     */
    public static VerifyResult verify(
            String serviceKey,
            String timestampHeader,
            String signatureHeader,
            byte[] rawBodyBytes
    ) {
        return verify(
                serviceKey,
                timestampHeader,
                signatureHeader,
                rawBodyBytes,
                DEFAULT_MAX_SKEW_SECONDS,
                Instant.now().getEpochSecond()
        );
    }

    /**
     * 使用默认 ±300 秒防重放窗口校验 Webhook UTF-8 字符串原始体。
     */
    public static VerifyResult verify(
            String serviceKey,
            String timestampHeader,
            String signatureHeader,
            String rawBody
    ) {
        byte[] bytes = rawBody == null ? new byte[0] : rawBody.getBytes(StandardCharsets.UTF_8);
        return verify(serviceKey, timestampHeader, signatureHeader, bytes);
    }

    /**
     * 完整验签入口（支持自定义时间窗与时钟注入，便于单元测试）。
     */
    public static VerifyResult verify(
            String serviceKey,
            String timestampHeader,
            String signatureHeader,
            byte[] rawBodyBytes,
            long maxSkewSeconds,
            long nowEpochSeconds
    ) {
        if (serviceKey == null || serviceKey.trim().length() < 16) {
            return VerifyResult.fail("TELO_CAMPUS_SERVICE_KEY 未配置或长度不足 16 位");
        }
        if (timestampHeader == null || timestampHeader.trim().isEmpty()) {
            return VerifyResult.fail("缺少 X-Telo-Timestamp 请求头");
        }
        if (signatureHeader == null || !signatureHeader.trim().startsWith(SIG_PREFIX)) {
            return VerifyResult.fail("缺少或格式错误的 X-Telo-Signature 请求头");
        }

        String ts = timestampHeader.trim();
        long parsedTs;
        try {
            parsedTs = Long.parseLong(ts);
        } catch (NumberFormatException e) {
            return VerifyResult.fail("X-Telo-Timestamp 不是合法的 Unix 秒级时间戳");
        }
        if (parsedTs <= 0L) {
            return VerifyResult.fail("X-Telo-Timestamp 必须为正整数 Unix 秒级时间戳");
        }

        long allowedSkew = Math.max(1L, maxSkewSeconds);
        long minAllowed = nowEpochSeconds > Long.MIN_VALUE + allowedSkew ? nowEpochSeconds - allowedSkew : Long.MIN_VALUE;
        long maxAllowed = nowEpochSeconds < Long.MAX_VALUE - allowedSkew ? nowEpochSeconds + allowedSkew : Long.MAX_VALUE;
        if (parsedTs < minAllowed || parsedTs > maxAllowed) {
            return VerifyResult.fail("Webhook 时间戳超出防重放窗口（允许偏差 ±" + allowedSkew + "s）");
        }

        String provided = signatureHeader.trim().toLowerCase(Locale.ROOT);
        if (provided.length() != SIG_PREFIX.length() + 64) {
            return VerifyResult.fail("X-Telo-Signature 摘要长度非法");
        }

        String expected = computeSignature(serviceKey.trim(), ts, rawBodyBytes == null ? new byte[0] : rawBodyBytes);
        boolean matched = MessageDigest.isEqual(
                expected.getBytes(StandardCharsets.UTF_8),
                provided.getBytes(StandardCharsets.UTF_8)
        );
        return matched ? VerifyResult.ok() : VerifyResult.fail("X-Telo-Signature HMAC-SHA256 验签失败");
    }

    /**
     * 计算预期签名串：{@code sha256=<lowercaseHex>}。
     */
    public static String computeSignature(String serviceKey, String timestamp, byte[] rawBodyBytes) {
        try {
            Mac mac = Mac.getInstance(HMAC_ALGORITHM);
            mac.init(new SecretKeySpec(serviceKey.getBytes(StandardCharsets.UTF_8), HMAC_ALGORITHM));
            mac.update(timestamp.getBytes(StandardCharsets.UTF_8));
            mac.update((byte) '.');
            mac.update(rawBodyBytes);
            return SIG_PREFIX + toLowerHex(mac.doFinal());
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("Failed to compute HMAC-SHA256 webhook signature", e);
        }
    }

    private static String toLowerHex(byte[] bytes) {
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = HEX_LOWER[v >>> 4];
            out[i * 2 + 1] = HEX_LOWER[v & 0x0F];
        }
        return new String(out);
    }
}
