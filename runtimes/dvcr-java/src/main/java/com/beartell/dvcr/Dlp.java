package com.beartell.dvcr;

import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Zero-dependency RFC-0001 v0.4 deterministic 5-rule server-side DLP redactor. */
public final class Dlp {
    public static final List<String> DEFAULT_RULES = List.of("secret_token", "credit_card", "tr_tckn");

    public record Policy(boolean enabled, List<String> rules) {}
    public record Result(Object redacted, Map<String, Integer> hits) {}

    private static final Pattern RE_JWT = Pattern.compile("\\beyJ[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{6,}\\b");
    private static final Pattern RE_BEARER = Pattern.compile("(?i)\\bBearer\\s+[A-Za-z0-9._~+/=-]{12,}");
    private static final Pattern RE_API_KEY = Pattern.compile("\\b(?:sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,})\\b");
    private static final Pattern RE_IBAN = Pattern.compile("(?i)\\bTR(?:\\s*\\d){24}\\b");
    private static final Pattern RE_CARD = Pattern.compile("(?<!\\d)(?:\\d[ -]?){12,18}\\d(?!\\d)");
    private static final Pattern RE_TCKN = Pattern.compile("(?<!\\d)([1-9]\\d{10})(?!\\d)");
    private static final Pattern RE_PRIV_IP = Pattern.compile(
            "\\b(?:10\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)"
                    + "|172\\.(?:1[6-9]|2\\d|3[01])\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)"
                    + "|192\\.168\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d))\\b"
    );

    public static boolean isValidTckn(String digits) {
        if (digits == null || digits.length() != 11 || digits.charAt(0) == '0') return false;
        int[] d = new int[11];
        for (int i = 0; i < 11; i++) {
            char c = digits.charAt(i);
            if (c < '0' || c > '9') return false;
            d[i] = c - '0';
        }
        int odd = d[0] + d[2] + d[4] + d[6] + d[8];
        int even = d[1] + d[3] + d[5] + d[7];
        int d10 = ((odd * 7 - even) % 10 + 10) % 10;
        if (d[9] != d10) return false;
        int sum10 = 0;
        for (int i = 0; i < 10; i++) sum10 += d[i];
        return d[10] == sum10 % 10;
    }

    public static boolean isValidLuhn(String raw) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c >= '0' && c <= '9') sb.append(c);
        }
        if (sb.length() < 13 || sb.length() > 19) return false;
        int sum = 0;
        boolean dbl = false;
        for (int i = sb.length() - 1; i >= 0; i--) {
            int n = sb.charAt(i) - '0';
            if (dbl) {
                n *= 2;
                if (n > 9) n -= 9;
            }
            sum += n;
            dbl = !dbl;
        }
        return sum % 10 == 0;
    }

    private static String replaceAllCount(String input, Pattern pat, String replacement, String rule, Map<String, Integer> hits) {
        Matcher m = pat.matcher(input);
        StringBuilder sb = new StringBuilder();
        while (m.find()) {
            hits.merge(rule, 1, Integer::sum);
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String redactString(String input, Set<String> rules, Map<String, Integer> hits) {
        String out = input;
        if (rules.contains("secret_token")) {
            out = replaceAllCount(out, RE_JWT, "[REDACTED:SECRET]", "secret_token", hits);
            out = replaceAllCount(out, RE_BEARER, "[REDACTED:SECRET]", "secret_token", hits);
            out = replaceAllCount(out, RE_API_KEY, "[REDACTED:SECRET]", "secret_token", hits);
        }
        if (rules.contains("iban")) {
            out = replaceAllCount(out, RE_IBAN, "[REDACTED:IBAN]", "iban", hits);
        }
        if (rules.contains("credit_card")) {
            Matcher m = RE_CARD.matcher(out);
            StringBuilder sb = new StringBuilder();
            while (m.find()) {
                String seg = m.group();
                if (isValidLuhn(seg)) {
                    hits.merge("credit_card", 1, Integer::sum);
                    m.appendReplacement(sb, Matcher.quoteReplacement("[REDACTED:CARD]"));
                } else {
                    m.appendReplacement(sb, Matcher.quoteReplacement(seg));
                }
            }
            m.appendTail(sb);
            out = sb.toString();
        }
        if (rules.contains("tr_tckn")) {
            Matcher m = RE_TCKN.matcher(out);
            StringBuilder sb = new StringBuilder();
            while (m.find()) {
                String digits = m.group(1);
                if (isValidTckn(digits)) {
                    hits.merge("tr_tckn", 1, Integer::sum);
                    m.appendReplacement(sb, Matcher.quoteReplacement("[REDACTED:TCKN]"));
                } else {
                    m.appendReplacement(sb, Matcher.quoteReplacement(digits));
                }
            }
            m.appendTail(sb);
            out = sb.toString();
        }
        if (rules.contains("private_ip")) {
            out = replaceAllCount(out, RE_PRIV_IP, "[REDACTED:PRIVATE_IP]", "private_ip", hits);
        }
        return out;
    }

    public static Result redactPayload(Object value, Policy policy) {
        Map<String, Integer> hits = new LinkedHashMap<>();
        if (policy != null && !policy.enabled()) {
            return new Result(value, hits);
        }
        List<String> list = (policy != null && policy.rules() != null && !policy.rules().isEmpty())
                ? policy.rules()
                : DEFAULT_RULES;
        Set<String> ruleSet = new HashSet<>(list);
        return new Result(walk(value, ruleSet, hits), hits);
    }

    private static Object walk(Object node, Set<String> rules, Map<String, Integer> hits) {
        if (node instanceof String s) return redactString(s, rules, hits);
        if (node instanceof List<?> list) {
            List<Object> cp = new ArrayList<>(list.size());
            for (Object item : list) cp.add(walk(item, rules, hits));
            return cp;
        }
        if (node instanceof Map<?, ?> map) {
            Map<String, Object> cp = new LinkedHashMap<>();
            for (var e : map.entrySet()) {
                cp.put(String.valueOf(e.getKey()), walk(e.getValue(), rules, hits));
            }
            return cp;
        }
        return node;
    }
}
