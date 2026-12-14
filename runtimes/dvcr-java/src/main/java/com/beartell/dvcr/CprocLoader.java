package com.beartell.dvcr;

import java.io.IOException;
import java.nio.file.*;
import java.util.*;

/** Zero-dependency .cproc TOML subset parser and directory loader. */
public final class CprocLoader {
    public record ToolSpec(
            String name,
            String description,
            String transport,
            String endpoint,
            String method,
            String mcpTool,
            String effect,
            Map<String, Object> parameters
    ) {}

    public static final class Procedure {
        public String id = "";
        public String version = "0.1";
        public String mode = "structured-slot";
        public String modelProfile = "local-default";
        public String model = "local-model";
        public double temperature = 0.2;
        public int maxTokens = 1024;
        public int timeoutMs = 30000;
        public int maxToolHops = 3;
        public String instruction = "";
        public List<String> allowedTemplates = new ArrayList<>();
        public Map<String, String> slots = new LinkedHashMap<>();
        public Dlp.Policy dlp = new Dlp.Policy(true, Dlp.DEFAULT_RULES);
        public List<ToolSpec> tools = new ArrayList<>();
    }

    private static final class RawTool {
        Map<String, Object> fields = new LinkedHashMap<>();
        Map<String, String> params = new LinkedHashMap<>();
        List<String> required = new ArrayList<>();
    }

    public static Map<String, Procedure> loadDir(Path dir, String defaultModel) throws IOException {
        Map<String, Procedure> map = new LinkedHashMap<>();
        try (var stream = Files.list(dir)) {
            for (Path p : stream.toList()) {
                if (!Files.isRegularFile(p) || !p.getFileName().toString().endsWith(".cproc")) continue;
                try {
                    Procedure proc = parse(Files.readString(p), defaultModel);
                    map.put(proc.id, proc);
                } catch (Exception ignored) {
                }
            }
        }
        return map;
    }

    public static Procedure parse(String input, String defaultModel) {
        Procedure p = new Procedure();
        p.model = defaultModel;
        List<RawTool> rawTools = new ArrayList<>();
        RawTool curTool = null;
        String section = "";
        boolean dlpEnabled = true;
        List<String> dlpRules = new ArrayList<>(Dlp.DEFAULT_RULES);

        String[] lines = input.replace("\r\n", "\n").split("\n", -1);
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i].trim();
            if (line.isEmpty() || line.startsWith("#")) continue;

            if (line.startsWith("[[") && line.endsWith("]]")) {
                section = line.substring(2, line.length() - 2).trim();
                if ("tools".equals(section)) {
                    curTool = new RawTool();
                    rawTools.add(curTool);
                }
                continue;
            }
            if (line.startsWith("[") && line.endsWith("]")) {
                section = line.substring(1, line.length() - 1).trim();
                curTool = null;
                continue;
            }

            int eq = line.indexOf('=');
            if (eq <= 0) continue;
            String key = line.substring(0, eq).trim();
            String valPart = line.substring(eq + 1).trim();

            Object val;
            if (valPart.startsWith("\"\"\"") || valPart.startsWith("'''")) {
                String delim = valPart.substring(0, 3);
                String rest = valPart.substring(3);
                StringBuilder sb = new StringBuilder();
                int endIdx = rest.indexOf(delim);
                if (endIdx >= 0) {
                    sb.append(rest, 0, endIdx);
                } else {
                    if (!rest.isEmpty()) sb.append(rest).append('\n');
                    while (i + 1 < lines.length) {
                        i++;
                        String next = lines[i];
                        int idx = next.indexOf(delim);
                        if (idx >= 0) {
                            sb.append(next, 0, idx);
                            break;
                        }
                        sb.append(next).append('\n');
                    }
                }
                val = sb.toString().trim();
            } else {
                val = parseVal(stripComment(valPart));
            }

            switch (section) {
                case "procedure" -> {
                    if ("id".equals(key)) p.id = String.valueOf(val);
                    else if ("version".equals(key)) p.version = String.valueOf(val);
                    else if ("mode".equals(key)) p.mode = String.valueOf(val);
                }
                case "model" -> {
                    if ("profile".equals(key)) p.modelProfile = String.valueOf(val);
                    else if (("name".equals(key) || "model".equals(key)) && !String.valueOf(val).isEmpty())
                        p.model = String.valueOf(val);
                    else if ("temperature".equals(key) && val instanceof Number n) p.temperature = n.doubleValue();
                    else if ("max_tokens".equals(key) && val instanceof Number n) p.maxTokens = n.intValue();
                    else if ("timeout_ms".equals(key) && val instanceof Number n) p.timeoutMs = n.intValue();
                    else if ("max_tool_hops".equals(key) && val instanceof Number n) p.maxToolHops = n.intValue();
                }
                case "system" -> {
                    if ("instruction".equals(key)) p.instruction = String.valueOf(val);
                }
                case "contract" -> {
                    if ("allowed_templates".equals(key) && val instanceof List<?> l) {
                        p.allowedTemplates = toStrList(l);
                    } else if ("slots".equals(key) && val instanceof Map<?, ?> m) {
                        p.slots = toStrMap(m);
                    }
                }
                case "dlp" -> {
                    if ("enabled".equals(key) && val instanceof Boolean b) dlpEnabled = b;
                    else if ("rules".equals(key) && val instanceof List<?> l) dlpRules = toStrList(l);
                }
                case "tools" -> {
                    if (curTool != null) {
                        if ("params".equals(key) && val instanceof Map<?, ?> m) curTool.params = toStrMap(m);
                        else if ("required".equals(key) && val instanceof List<?> l) curTool.required = toStrList(l);
                        else curTool.fields.put(key, val);
                    }
                }
                default -> {}
            }
        }

        p.dlp = new Dlp.Policy(dlpEnabled, dlpRules);
        if (p.id.isEmpty()) throw new IllegalArgumentException("missing [procedure].id");
        if (p.allowedTemplates.isEmpty()) throw new IllegalArgumentException("missing allowed_templates");

        for (RawTool rt : rawTools) {
            String name = str(rt.fields.get("name"), "");
            String desc = str(rt.fields.get("description"), "");
            String transport = str(rt.fields.get("transport"), "http");
            String endpoint = str(rt.fields.get("endpoint"), "");
            String method = str(rt.fields.get("method"), "POST");
            String mcpTool = str(rt.fields.get("mcp_tool"), "");
            String effect = str(rt.fields.get("effect"), "read");

            Map<String, Object> props = new LinkedHashMap<>();
            for (var e : rt.params.entrySet()) {
                String pspec = e.getValue();
                String ptype = "string";
                String pdesc = pspec;
                int paren = pspec.indexOf('(');
                if (paren > 0 && pspec.endsWith(")")) {
                    ptype = pspec.substring(0, paren).trim();
                    pdesc = pspec.substring(paren + 1, pspec.length() - 1).trim();
                }
                if (!List.of("string", "number", "integer", "boolean").contains(ptype)) ptype = "string";
                Map<String, Object> propObj = new LinkedHashMap<>();
                propObj.put("type", ptype);
                propObj.put("description", pdesc);
                props.put(e.getKey(), propObj);
            }
            List<Object> req = new ArrayList<>();
            if (!rt.required.isEmpty()) req.addAll(rt.required);
            else req.addAll(rt.params.keySet());

            Map<String, Object> schema = new LinkedHashMap<>();
            schema.put("type", "object");
            schema.put("properties", props);
            schema.put("required", req);

            p.tools.add(new ToolSpec(name, desc, transport, endpoint, method, mcpTool, effect, schema));
        }

        return p;
    }

    private static String str(Object o, String def) {
        if (o == null) return def;
        String s = String.valueOf(o).trim();
        return s.isEmpty() ? def : s;
    }

    private static List<String> toStrList(List<?> l) {
        List<String> out = new ArrayList<>();
        for (Object o : l) out.add(String.valueOf(o));
        return out;
    }

    private static Map<String, String> toStrMap(Map<?, ?> m) {
        Map<String, String> out = new LinkedHashMap<>();
        for (var e : m.entrySet()) out.put(String.valueOf(e.getKey()), String.valueOf(e.getValue()));
        return out;
    }

    private static String stripComment(String s) {
        boolean inStr = false;
        char q = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (inStr) {
                if (c == '\\' && i + 1 < s.length()) { i++; continue; }
                if (c == q) inStr = false;
                continue;
            }
            if (c == '"' || c == '\'') { inStr = true; q = c; continue; }
            if (c == '#') return s.substring(0, i).trim();
        }
        return s.trim();
    }

    private static Object parseVal(String s) {
        s = s.trim();
        if (s.isEmpty()) return "";
        if ("true".equals(s)) return Boolean.TRUE;
        if ("false".equals(s)) return Boolean.FALSE;
        if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) {
            return s.substring(1, s.length() - 1).replace("\\\"", "\"").replace("\\n", "\n");
        }
        if (s.startsWith("[") && s.endsWith("]")) {
            String inner = s.substring(1, s.length() - 1).trim();
            List<Object> out = new ArrayList<>();
            if (!inner.isEmpty()) {
                for (String pt : splitTop(inner, ',')) out.add(parseVal(pt));
            }
            return out;
        }
        if (s.startsWith("{") && s.endsWith("}")) {
            String inner = s.substring(1, s.length() - 1).trim();
            Map<String, Object> out = new LinkedHashMap<>();
            if (!inner.isEmpty()) {
                for (String pt : splitTop(inner, ',')) {
                    int eq = pt.indexOf('=');
                    if (eq > 0) out.put(pt.substring(0, eq).trim(), parseVal(pt.substring(eq + 1)));
                }
            }
            return out;
        }
        try {
            if (!s.contains(".")) return Long.parseLong(s);
            return Double.parseDouble(s);
        } catch (NumberFormatException ignored) {
            return s;
        }
    }

    private static List<String> splitTop(String s, char sep) {
        List<String> out = new ArrayList<>();
        boolean inStr = false;
        char q = 0;
        int depth = 0, start = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (inStr) {
                if (c == '\\' && i + 1 < s.length()) { i++; continue; }
                if (c == q) inStr = false;
                continue;
            }
            if (c == '"' || c == '\'') { inStr = true; q = c; }
            else if (c == '[' || c == '{') depth++;
            else if (c == ']' || c == '}') depth--;
            else if (c == sep && depth == 0) {
                out.add(s.substring(start, i).trim());
                start = i + 1;
            }
        }
        String tail = s.substring(start).trim();
        if (!tail.isEmpty()) out.add(tail);
        return out;
    }
}
