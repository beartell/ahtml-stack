package com.beartell.dvcr;

import java.util.*;

/** Zero-dependency RFC 8259 JSON parser and deterministic canonical serializer. */
public final class Json {
    private final String s;
    private int pos;

    private Json(String s) {
        this.s = s;
    }

    public static Object parse(String input) {
        if (input == null) throw new IllegalArgumentException("null JSON");
        Json p = new Json(input);
        p.skipWs();
        Object val = p.parseValue();
        p.skipWs();
        if (p.pos != p.s.length()) {
            throw new IllegalArgumentException("Trailing JSON content at " + p.pos);
        }
        return val;
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> parseObject(String input) {
        Object v = parse(input);
        if (!(v instanceof Map<?, ?>)) throw new IllegalArgumentException("Expected JSON object");
        return (Map<String, Object>) v;
    }

    private void skipWs() {
        while (pos < s.length()) {
            char c = s.charAt(pos);
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
            else break;
        }
    }

    private Object parseValue() {
        skipWs();
        if (pos >= s.length()) throw new IllegalArgumentException("Unexpected end of JSON");
        char c = s.charAt(pos);
        return switch (c) {
            case '{' -> parseObj();
            case '[' -> parseArr();
            case '"' -> parseStr();
            case 't' -> parseLiteral("true", Boolean.TRUE);
            case 'f' -> parseLiteral("false", Boolean.FALSE);
            case 'n' -> parseLiteral("null", null);
            default -> parseNum();
        };
    }

    private Object parseLiteral(String lit, Object val) {
        if (!s.startsWith(lit, pos)) throw new IllegalArgumentException("Invalid literal at " + pos);
        pos += lit.length();
        return val;
    }

    private Map<String, Object> parseObj() {
        pos++; // '{'
        Map<String, Object> map = new LinkedHashMap<>();
        skipWs();
        if (pos < s.length() && s.charAt(pos) == '}') {
            pos++;
            return map;
        }
        while (true) {
            skipWs();
            if (pos >= s.length() || s.charAt(pos) != '"') throw new IllegalArgumentException("Expected key at " + pos);
            String key = parseStr();
            skipWs();
            if (pos >= s.length() || s.charAt(pos) != ':') throw new IllegalArgumentException("Expected ':' at " + pos);
            pos++;
            Object val = parseValue();
            map.put(key, val);
            skipWs();
            if (pos >= s.length()) throw new IllegalArgumentException("Unterminated object");
            char next = s.charAt(pos++);
            if (next == '}') return map;
            if (next != ',') throw new IllegalArgumentException("Expected ',' or '}' at " + (pos - 1));
        }
    }

    private List<Object> parseArr() {
        pos++; // '['
        List<Object> list = new ArrayList<>();
        skipWs();
        if (pos < s.length() && s.charAt(pos) == ']') {
            pos++;
            return list;
        }
        while (true) {
            list.add(parseValue());
            skipWs();
            if (pos >= s.length()) throw new IllegalArgumentException("Unterminated array");
            char next = s.charAt(pos++);
            if (next == ']') return list;
            if (next != ',') throw new IllegalArgumentException("Expected ',' or ']' at " + (pos - 1));
        }
    }

    private String parseStr() {
        pos++; // '"'
        StringBuilder sb = new StringBuilder();
        while (pos < s.length()) {
            char c = s.charAt(pos++);
            if (c == '"') return sb.toString();
            if (c == '\\') {
                if (pos >= s.length()) throw new IllegalArgumentException("Unterminated escape");
                char esc = s.charAt(pos++);
                switch (esc) {
                    case '"', '\\', '/' -> sb.append(esc);
                    case 'b' -> sb.append('\b');
                    case 'f' -> sb.append('\f');
                    case 'n' -> sb.append('\n');
                    case 'r' -> sb.append('\r');
                    case 't' -> sb.append('\t');
                    case 'u' -> {
                        if (pos + 4 > s.length()) throw new IllegalArgumentException("Bad unicode escape");
                        sb.append((char) Integer.parseInt(s.substring(pos, pos + 4), 16));
                        pos += 4;
                    }
                    default -> sb.append(esc);
                }
            } else {
                sb.append(c);
            }
        }
        throw new IllegalArgumentException("Unterminated string");
    }

    private Number parseNum() {
        int start = pos;
        if (pos < s.length() && s.charAt(pos) == '-') pos++;
        while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
        boolean isFloat = false;
        if (pos < s.length() && s.charAt(pos) == '.') {
            isFloat = true;
            pos++;
            while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
        }
        if (pos < s.length() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
            isFloat = true;
            pos++;
            if (pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
            while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
        }
        String raw = s.substring(start, pos);
        if (raw.isEmpty()) throw new IllegalArgumentException("Invalid number at " + start);
        if (!isFloat) {
            try {
                return Long.parseLong(raw);
            } catch (NumberFormatException ignored) {
            }
        }
        return Double.parseDouble(raw);
    }

    public static String stringify(Object val) {
        return serialize(val, false);
    }

    public static String canonical(Object val) {
        return serialize(val, true);
    }

    private static String serialize(Object val, boolean sortKeys) {
        if (val == null) return "null";
        if (val instanceof Boolean b) return b ? "true" : "false";
        if (val instanceof Long l) return Long.toString(l);
        if (val instanceof Integer i) return Integer.toString(i);
        if (val instanceof Double d) {
            if (d == Math.rint(d) && !Double.isInfinite(d) && Math.abs(d) < 1e15) {
                return Long.toString(d.longValue());
            }
            return Double.toString(d);
        }
        if (val instanceof Number n) return n.toString();
        if (val instanceof String str) return quote(str);
        if (val instanceof Collection<?> col) {
            StringBuilder sb = new StringBuilder("[");
            boolean first = true;
            for (Object item : col) {
                if (!first) sb.append(',');
                first = false;
                sb.append(serialize(item, sortKeys));
            }
            return sb.append(']').toString();
        }
        if (val instanceof Map<?, ?> map) {
            List<String> keys = new ArrayList<>();
            for (Object k : map.keySet()) keys.add(String.valueOf(k));
            if (sortKeys) Collections.sort(keys);
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (String k : keys) {
                if (!first) sb.append(',');
                first = false;
                sb.append(quote(k)).append(':').append(serialize(map.get(k), sortKeys));
            }
            return sb.append('}').toString();
        }
        return quote(String.valueOf(val));
    }

    public static String quote(String s) {
        StringBuilder sb = new StringBuilder(s.length() + 2);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.append('"').toString();
    }
}
