package com.beartell.dvcr;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/** Zero-JUnit standalone conformance vector test runner for dvcr-java. */
public final class VectorTests {
    private static Path vectorsDir;

    public static void main(String[] args) throws Exception {
        vectorsDir = Path.of(args.length > 0 ? args[0] : "../../conformance/vectors");
        testSlotParser();
        testDlp();
        testApprovalHmac();
        testToolValidator();
        System.out.println("PASS: 4/4 shared DVCR conformance JSON vectors passed in dvcr-java!");
    }

    private static Map<String, Object> load(String name) throws Exception {
        return Json.parseObject(Files.readString(vectorsDir.resolve(name)));
    }

    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
    }

    @SuppressWarnings("unchecked")
    private static void testSlotParser() throws Exception {
        var vec = load("slot-parser.json");
        for (Object o : (List<?>) vec.get("cases")) {
            Map<String, Object> c = (Map<String, Object>) o;
            String name = String.valueOf(c.get("name"));
            List<String> allowedTpls = ((List<?>) c.get("allowed_templates")).stream().map(String::valueOf).toList();
            List<String> allowedSlots = ((List<?>) c.get("allowed_slots")).stream().map(String::valueOf).toList();
            List<String> chunks = ((List<?>) c.get("chunks")).stream().map(String::valueOf).toList();
            boolean expectErr = Boolean.TRUE.equals(c.get("expect_error"));

            Map<String, String> gotSlots = new LinkedHashMap<>();
            String[] gotTpl = {""};
            int[] deltaCount = {0};
            SlotParser parser = new SlotParser(allowedTpls, allowedSlots, d -> {
                gotTpl[0] = d.template();
                deltaCount[0]++;
                gotSlots.merge(d.slot(), d.chunk(), String::concat);
            });

            if (expectErr) {
                boolean threw = false;
                try {
                    for (String ch : chunks) parser.feed(ch);
                } catch (Exception e) {
                    threw = true;
                }
                check(threw, "slot-parser " + name + " should throw");
                if (c.get("expect_delta_count") instanceof Number n) {
                    check(deltaCount[0] == n.intValue(), "slot-parser " + name + " deltaCount");
                }
            } else {
                for (String ch : chunks) parser.feed(ch);
                check(String.valueOf(c.get("expect_template")).equals(gotTpl[0]), "slot-parser " + name + " template");
                check(c.get("expect_slots").equals(gotSlots), "slot-parser " + name + " slots: " + gotSlots);
            }
        }
        System.out.println("  ✓ slot-parser.json");
    }

    @SuppressWarnings("unchecked")
    private static void testDlp() throws Exception {
        var vec = load("dlp.json");
        for (Object o : (List<?>) vec.get("cases")) {
            Map<String, Object> c = (Map<String, Object>) o;
            String name = String.valueOf(c.get("name"));
            Map<String, Object> pol = (Map<String, Object>) c.get("policy");
            List<String> rules = ((List<?>) pol.get("rules")).stream().map(String::valueOf).toList();
            var res = Dlp.redactPayload(c.get("input"), new Dlp.Policy(Boolean.TRUE.equals(pol.get("enabled")), rules));
            check(Json.canonical(res.redacted()).equals(Json.canonical(c.get("expect_redacted"))),
                    "dlp " + name + " redacted mismatch: " + Json.canonical(res.redacted()));
            check(Json.canonical(res.hits()).equals(Json.canonical(c.get("expect_hits"))),
                    "dlp " + name + " hits mismatch: " + Json.canonical(res.hits()));
        }
        System.out.println("  ✓ dlp.json");
    }

    @SuppressWarnings("unchecked")
    private static void testApprovalHmac() throws Exception {
        var vec = load("approval-hmac.json");
        String secret = String.valueOf(vec.get("secret"));
        Object args = vec.get("args");
        check(Json.canonical(args).equals(vec.get("expect_canonical_json")), "canonical json mismatch");
        check(Crypto.hashArgs(args).equals(vec.get("expect_args_sha256")), "args_sha256 mismatch");

        Map<String, Object> cm = (Map<String, Object>) vec.get("context");
        var baseCtx = new Crypto.ApprovalContext(
                String.valueOf(cm.get("txId")),
                String.valueOf(cm.get("callId")),
                String.valueOf(cm.get("tool")),
                String.valueOf(cm.get("argsHash")),
                String.valueOf(cm.get("actor")),
                ((Number) cm.get("expiresAt")).longValue()
        );
        String token = Crypto.signApproval(baseCtx, secret);
        check(token.equals(vec.get("expect_approval_token")), "approval_token mismatch: " + token);

        for (Object o : (List<?>) vec.get("verify_cases")) {
            Map<String, Object> vc = (Map<String, Object>) o;
            Map<String, Object> ov = (Map<String, Object>) vc.get("override");
            var ctx = new Crypto.ApprovalContext(
                    baseCtx.txId(),
                    baseCtx.callId(),
                    baseCtx.tool(),
                    ov.containsKey("argsHash") ? String.valueOf(ov.get("argsHash")) : baseCtx.argsHash(),
                    ov.containsKey("actor") ? String.valueOf(ov.get("actor")) : baseCtx.actor(),
                    baseCtx.expiresAt()
            );
            String tok = ov.containsKey("token") ? String.valueOf(ov.get("token")) : token;
            var vr = Crypto.verifyApproval(tok, ctx, secret, ((Number) vc.get("now_ms")).longValue());
            check(vr.ok() == Boolean.TRUE.equals(vc.get("expect_ok")), "hmac verify " + vc.get("name"));
            if (vc.containsKey("expect_reason")) {
                check(String.valueOf(vc.get("expect_reason")).equals(vr.reason()), "hmac reason " + vc.get("name"));
            }
        }
        System.out.println("  ✓ approval-hmac.json");
    }

    @SuppressWarnings("unchecked")
    private static void testToolValidator() throws Exception {
        var vec = load("tool-validator.json");
        Map<String, Object> schema = (Map<String, Object>) vec.get("schema");
        for (Object o : (List<?>) vec.get("cases")) {
            Map<String, Object> c = (Map<String, Object>) o;
            String name = String.valueOf(c.get("name"));
            var res = Validator.validateToolArgs((Map<String, Object>) c.get("args"), schema);
            check(res.ok() == Boolean.TRUE.equals(c.get("expect_ok")), "validator " + name);
            if (!res.ok() && c.get("expect_error_fields") instanceof List<?> fields) {
                String joined = String.join(" | ", res.errors());
                for (Object f : fields) {
                    check(joined.contains(String.valueOf(f)), "validator " + name + " missing " + f);
                }
            }
        }
        System.out.println("  ✓ tool-validator.json");
    }
}
