package com.beartell.dvcr;

import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** JSON Schema tool argument validator and deterministic VERIFY contract checker. */
public final class Validator {
    public record ValidationResult(boolean ok, List<String> errors) {}
    public record VerifyResult(boolean ok, String reason) {}

    private static final Pattern RE_MIN = Pattern.compile("min\\s*=\\s*(\\d+)");
    private static final Pattern RE_MAX = Pattern.compile("max\\s*=\\s*(\\d+)");

    public static ValidationResult validateToolArgs(Map<String, Object> args, Map<String, Object> schema) {
        if (args == null) return new ValidationResult(false, List.of("args: must be a JSON object"));
        if (schema == null) return new ValidationResult(true, List.of());
        List<String> errors = new ArrayList<>();
        validateNode(args, schema, "args", errors);
        return new ValidationResult(errors.isEmpty(), errors);
    }

    @SuppressWarnings("unchecked")
    private static void validateNode(Object val, Map<String, Object> schema, String path, List<String> errors) {
        if (schema == null) return;
        String type = (String) schema.get("type");
        if (type != null && !matchesType(val, type)) {
            errors.add(path + ": expected type '" + type + "'");
            return;
        }
        if (schema.get("enum") instanceof List<?> enumList && !enumList.isEmpty()) {
            boolean found = false;
            for (Object ev : enumList) {
                if (Objects.equals(String.valueOf(ev), String.valueOf(val))) { found = true; break; }
            }
            if (!found) errors.add(path + ": value '" + val + "' not in enum");
        }
        if (val instanceof String s) {
            int cpLen = s.codePointCount(0, s.length());
            if (schema.get("minLength") instanceof Number minL && cpLen < minL.intValue()) {
                errors.add(path + ": minLength " + minL.intValue() + " violated");
            }
            if (schema.get("maxLength") instanceof Number maxL && cpLen > maxL.intValue()) {
                errors.add(path + ": maxLength " + maxL.intValue() + " violated");
            }
        }
        if (val instanceof Number num) {
            double d = num.doubleValue();
            if (schema.get("minimum") instanceof Number minV && d < minV.doubleValue()) {
                errors.add(path + ": minimum " + minV + " violated");
            }
            if (schema.get("maximum") instanceof Number maxV && d > maxV.doubleValue()) {
                errors.add(path + ": maximum " + maxV + " violated");
            }
        }
        if (val instanceof Map<?, ?> rawMap) {
            Map<String, Object> obj = (Map<String, Object>) rawMap;
            Map<String, Object> props = schema.get("properties") instanceof Map<?, ?> m
                    ? (Map<String, Object>) m : Map.of();
            if (schema.get("required") instanceof List<?> reqList) {
                for (Object rObj : reqList) {
                    String reqKey = String.valueOf(rObj);
                    Object v = obj.get(reqKey);
                    boolean missing = !obj.containsKey(reqKey) || v == null;
                    if (!missing && v instanceof String sv && sv.trim().isEmpty()) {
                        if (props.get(reqKey) instanceof Map<?, ?> ps && "string".equals(ps.get("type"))) {
                            missing = true;
                        }
                    }
                    if (missing) errors.add(path + "." + reqKey + ": required field missing");
                }
            }
            if (Boolean.FALSE.equals(schema.get("additionalProperties"))) {
                for (String k : obj.keySet()) {
                    if (!props.containsKey(k)) errors.add(path + "." + k + ": additional property forbidden");
                }
            }
            for (var e : props.entrySet()) {
                if (obj.containsKey(e.getKey()) && obj.get(e.getKey()) != null
                        && e.getValue() instanceof Map<?, ?> ps) {
                    validateNode(obj.get(e.getKey()), (Map<String, Object>) ps, path + "." + e.getKey(), errors);
                }
            }
        }
        if (val instanceof List<?> arr && schema.get("items") instanceof Map<?, ?> itemSchema) {
            for (int i = 0; i < arr.size(); i++) {
                validateNode(arr.get(i), (Map<String, Object>) itemSchema, path + "[" + i + "]", errors);
            }
        }
    }

    private static boolean matchesType(Object v, String expected) {
        return switch (expected) {
            case "string" -> v instanceof String;
            case "number" -> v instanceof Number n && Double.isFinite(n.doubleValue());
            case "integer" -> v instanceof Long || v instanceof Integer
                    || (v instanceof Number n && Double.isFinite(n.doubleValue()) && Math.rint(n.doubleValue()) == n.doubleValue());
            case "boolean" -> v instanceof Boolean;
            case "array" -> v instanceof List<?>;
            case "object" -> v instanceof Map<?, ?>;
            default -> true;
        };
    }

    @SuppressWarnings("unchecked")
    public static VerifyResult verifyContract(Map<String, Object> parsed, List<String> allowedTemplates, Map<String, String> slotSpecs) {
        if (parsed == null) return new VerifyResult(false, "invalid_json");
        String tpl = parsed.get("template") instanceof String s ? s : "";
        if (!allowedTemplates.contains(tpl)) return new VerifyResult(false, "unauthorized_template:" + tpl);
        if (!(parsed.get("slots") instanceof Map<?, ?> rawSlots)) return new VerifyResult(false, "missing_slots");
        Map<String, Object> slots = (Map<String, Object>) rawSlots;
        for (String k : slots.keySet()) {
            if (!slotSpecs.containsKey(k)) return new VerifyResult(false, "unknown_slot:" + k);
        }
        for (var e : slotSpecs.entrySet()) {
            Object raw = slots.get(e.getKey());
            if (!(raw instanceof String sv)) return new VerifyResult(false, "missing_or_invalid_slot:" + e.getKey());
            int len = sv.trim().codePointCount(0, sv.trim().length());
            Matcher mMin = RE_MIN.matcher(e.getValue());
            if (mMin.find() && len < Integer.parseInt(mMin.group(1))) {
                return new VerifyResult(false, "slot_min_length:" + e.getKey());
            }
            Matcher mMax = RE_MAX.matcher(e.getValue());
            if (mMax.find() && len > Integer.parseInt(mMax.group(1))) {
                return new VerifyResult(false, "slot_max_length:" + e.getKey());
            }
        }
        return new VerifyResult(true, "");
    }
}
