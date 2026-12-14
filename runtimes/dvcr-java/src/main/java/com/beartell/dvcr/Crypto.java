package com.beartell.dvcr;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.LinkedHashMap;
import java.util.Map;

/** Zero-dependency RFC-0001 v0.4 HMAC-SHA256 HITL approval signing and verification. */
public final class Crypto {
    public record ApprovalContext(
            String txId,
            String callId,
            String tool,
            String argsHash,
            String actor,
            long expiresAt
    ) {}

    public record VerifyResult(boolean ok, String reason) {}

    public static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    public static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return toHex(md.digest(input.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    public static String hashArgs(Object args) {
        return sha256Hex(Json.canonical(args == null ? Map.of() : args));
    }

    public static String signApproval(ApprovalContext ctx, String secret) {
        try {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("txId", ctx.txId() == null ? "" : ctx.txId());
            payload.put("callId", ctx.callId() == null ? "" : ctx.callId());
            payload.put("tool", ctx.tool() == null ? "" : ctx.tool());
            payload.put("argsHash", ctx.argsHash() == null ? "" : ctx.argsHash());
            payload.put("actor", (ctx.actor() == null || ctx.actor().isEmpty()) ? "anonymous" : ctx.actor());
            payload.put("expiresAt", ctx.expiresAt());

            String msg = Json.canonical(payload);
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return toHex(mac.doFinal(msg.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    public static VerifyResult verifyApproval(String token, ApprovalContext ctx, String secret, long nowMs) {
        if (token == null || token.isEmpty() || secret == null || secret.isEmpty()) {
            return new VerifyResult(false, "missing_approval_token");
        }
        if (ctx.expiresAt() <= 0 || nowMs > ctx.expiresAt()) {
            return new VerifyResult(false, "approval_token_expired");
        }
        String expected = signApproval(ctx, secret);
        boolean eq = MessageDigest.isEqual(
                token.getBytes(StandardCharsets.UTF_8),
                expected.getBytes(StandardCharsets.UTF_8)
        );
        return eq ? new VerifyResult(true, "") : new VerifyResult(false, "invalid_approval_signature");
    }

    public static String resolveSecret() {
        String env = System.getenv("APPROVAL_HMAC_SECRET");
        if (env != null && !env.trim().isEmpty()) return env.trim();
        byte[] buf = new byte[32];
        new SecureRandom().nextBytes(buf);
        return toHex(buf);
    }
}
