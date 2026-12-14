package com.beartell.dvcr;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.*;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.Duration;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;

/**
 * Zero-dependency RFC-0001 v0.4 D-V-C-R Gateway for JDK 21+ (Virtual Threads, 0 Maven jars).
 */
public final class DvcrGateway {
    private record PendingApproval(
            String callId,
            String tool,
            String argsHash,
            String actor,
            long expiresAt,
            CompletableFuture<ApprovalDecision> future
    ) {}

    private record ApprovalDecision(String decision, String approvedBy, boolean verified) {}
    private record SessionTurn(String user, String assistant) {}

    private final int port;
    private final String boundOrigin;
    private final Path publicDir;
    private final Path docsDir;
    private final String llmBaseUrl;
    private final String llmApiKey;
    private final boolean deferSchemaOnTools;
    private final List<String> allowedOrigins;
    private final String approvalSecret;
    private final String authMode;
    private final OidcVerifier oidc;
    private final Map<String, CprocLoader.Procedure> procs;
    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(15)).build();

    private final ConcurrentHashMap<String, PendingApproval> pending = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, List<SessionTurn>> sessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Map<String, Object>> idempotencyCache = new ConcurrentHashMap<>();
    private final List<Map<String, Object>> audits = Collections.synchronizedList(new ArrayList<>());

    public DvcrGateway() throws IOException {
        loadDotEnv(Path.of(".env"));
        this.port = Integer.parseInt(envOr("PORT", "3000"));
        this.boundOrigin = "http://127.0.0.1:" + this.port;
        this.publicDir = Path.of(envOr("PUBLIC_DIR", "public")).toAbsolutePath().normalize();
        this.docsDir = Path.of(envOr("DOCS_DIR", "docs")).toAbsolutePath().normalize();
        this.llmBaseUrl = envOr("LLM_BASE_URL", "http://127.0.0.1:8080/v1").replaceAll("/+$", "");
        this.llmApiKey = envOr("LLM_API_KEY", "local-no-key");
        String defaultModel = envOr("LLM_MODEL", "local-model");
        this.deferSchemaOnTools = "1".equals(envOr("LLM_DEFER_SCHEMA_ON_TOOLS", "1"));
        this.allowedOrigins = Arrays.stream(envOr("TOOL_ALLOWED_ORIGINS", "").split(","))
                .map(String::trim).filter(s -> !s.isEmpty()).toList();
        this.approvalSecret = Crypto.resolveSecret();
        this.authMode = envOr("AUTH_MODE", "header").toLowerCase(Locale.ROOT);
        this.oidc = "oidc".equals(this.authMode)
                ? new OidcVerifier(
                        System.getenv("OIDC_JWKS_PATH"),
                        System.getenv("OIDC_JWKS_URL"),
                        System.getenv("OIDC_ISSUER"),
                        System.getenv("OIDC_AUDIENCE"))
                : null;
        this.procs = CprocLoader.loadDir(Path.of(envOr("CPROCS_DIR", "cprocs")), defaultModel);
    }

    private static final Map<String, String> DOTENV = new HashMap<>();

    private static void loadDotEnv(Path path) {
        if (!Files.exists(path)) return;
        try {
            for (String raw : Files.readAllLines(path)) {
                String line = raw.trim();
                if (line.isEmpty() || line.startsWith("#")) continue;
                int eq = line.indexOf('=');
                if (eq <= 0) continue;
                String k = line.substring(0, eq).trim();
                String v = line.substring(eq + 1).trim().replaceAll("^[\"']|[\"']$", "");
                DOTENV.put(k, v);
            }
        } catch (IOException ignored) {
        }
    }

    private static String envOr(String key, String fallback) {
        String v = System.getenv(key);
        if (v != null && !v.trim().isEmpty()) return v.trim();
        String dv = DOTENV.get(key);
        if (dv != null && !dv.trim().isEmpty()) return dv.trim();
        return fallback;
    }

    public static void main(String[] args) throws Exception {
        DvcrGateway gw = new DvcrGateway();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", gw.port), 0);
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.createContext("/", gw::handle);
        server.start();
        System.out.printf("dvcr-java (RFC-0001 v0.4) listening -> %s (auth=%s)%n", gw.boundOrigin, gw.authMode);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> server.stop(2)));
    }

    private OidcVerifier.AuthResult authenticate(HttpExchange ex) {
        if ("oidc".equals(authMode)) {
            return oidc.authenticateHeader(ex.getRequestHeaders().getFirst("Authorization"));
        }
        for (String h : List.of("X-Forwarded-User", "X-Auth-Request-User", "X-Remote-User", "X-User-Id")) {
            String v = ex.getRequestHeaders().getFirst(h);
            if (v != null && !v.trim().isEmpty()) {
                String clean = v.replaceAll("[\\x00-\\x1f\\x7f]", "").trim();
                if (!clean.isEmpty()) return new OidcVerifier.AuthResult(true, clean.substring(0, Math.min(120, clean.length())), "");
            }
        }
        return new OidcVerifier.AuthResult(true, "anonymous", "");
    }

    private void handle(HttpExchange ex) {
        try {
            String method = ex.getRequestMethod();
            String path = ex.getRequestURI().getPath();

            if ("GET".equals(method) && "/health".equals(path)) {
                List<String> names = new ArrayList<>(procs.keySet());
                Collections.sort(names);
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("status", "ok");
                body.put("runtime", "dvcr-java");
                body.put("rfc", "0001-v0.4");
                body.put("auth_mode", authMode);
                body.put("procedures", names);
                body.put("active_sessions", sessions.size());
                body.put("audit_entries", audits.size());
                body.put("idempotency_keys", idempotencyCache.size());
                body.put("llm_base_url", llmBaseUrl);
                sendJson(ex, 200, body);
                return;
            }

            if ("GET".equals(method) && "/audit".equals(path)) {
                var auth = authenticate(ex);
                if (!auth.ok()) { sendUnauthorized(ex, auth.reason()); return; }
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("count", audits.size());
                body.put("entries", new ArrayList<>(audits));
                sendJson(ex, 200, body);
                return;
            }

            if ("GET".equals(method) && ("/spec".equals(path) || "/spec/".equals(path))) {
                serveFile(ex, publicDir.resolve("spec.html"), "text/html; charset=utf-8");
                return;
            }

            if ("GET".equals(method) && "/RFC-0001.txt".equals(path)) {
                serveFile(ex, docsDir.resolve("RFC-0001.txt"), "text/plain; charset=utf-8");
                return;
            }

            if ("POST".equals(method) && path.startsWith("/cproc/tx/") && path.endsWith("/decision")) {
                handleDecision(ex, path);
                return;
            }

            if ("POST".equals(method) && path.startsWith("/cproc/")) {
                handleProcedure(ex, path.substring("/cproc/".length()));
                return;
            }

            if ("GET".equals(method)) {
                String rel = "/".equals(path) ? "index.html" : path.replaceFirst("^/+", "");
                Path target = publicDir.resolve(rel).normalize();
                if (target.startsWith(publicDir) && Files.isRegularFile(target)) {
                    serveFile(ex, target, guessMime(target.getFileName().toString()));
                    return;
                }
            }

            sendText(ex, 404, "Not Found");
        } catch (Exception e) {
            try { sendText(ex, 500, e.getMessage() == null ? "Internal Error" : e.getMessage()); } catch (IOException ignored) {}
        }
    }

    private void handleDecision(HttpExchange ex, String path) throws IOException {
        String reqOrigin = ex.getRequestHeaders().getFirst("Origin");
        if (reqOrigin != null && !reqOrigin.isEmpty()) {
            String host = ex.getRequestHeaders().getFirst("Host");
            String expected = (host != null && !host.isEmpty()) ? "http://" + host : boundOrigin;
            if (!reqOrigin.equals(expected) && !reqOrigin.equals(boundOrigin)) {
                sendJson(ex, 403, Map.of("ok", false, "error", "cross_origin_decision_forbidden"));
                return;
            }
        }
        var auth = authenticate(ex);
        if (!auth.ok()) { sendUnauthorized(ex, auth.reason()); return; }

        String txId = path.substring("/cproc/tx/".length(), path.length() - "/decision".length());
        Map<String, Object> body;
        try {
            body = Json.parseObject(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "invalid_json"));
            return;
        }
        String callId = String.valueOf(body.getOrDefault("call_id", ""));
        String decision = String.valueOf(body.getOrDefault("decision", "deny"));
        String token = body.get("approval_token") instanceof String s ? s : "";

        PendingApproval pend = pending.get(txId);
        if (pend == null || !pend.callId().equals(callId)) {
            sendText(ex, 404, "No active approval");
            return;
        }

        var check = Crypto.verifyApproval(
                token,
                new Crypto.ApprovalContext(txId, callId, pend.tool(), pend.argsHash(), auth.actor(), pend.expiresAt()),
                approvalSecret,
                System.currentTimeMillis()
        );
        if (!check.ok()) {
            sendJson(ex, 403, Map.of("ok", false, "error", check.reason()));
            return;
        }

        pend.future().complete(new ApprovalDecision(decision, auth.actor(), true));
        sendText(ex, 200, "OK");
    }

    @SuppressWarnings("unchecked")
    private void handleProcedure(HttpExchange ex, String procId) throws IOException {
        var auth = authenticate(ex);
        if (!auth.ok()) { sendUnauthorized(ex, auth.reason()); return; }

        CprocLoader.Procedure proc = procs.get(procId);
        if (proc == null) { sendText(ex, 404, "Procedure not found"); return; }

        Map<String, Object> reqBody;
        try {
            reqBody = Json.parseObject(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
        } catch (Exception e) {
            sendText(ex, 400, "Invalid JSON");
            return;
        }

        long txStart = System.currentTimeMillis();
        String txId = reqBody.get("tx_id") instanceof String s && !s.isEmpty() ? s : "tx_" + txStart;
        String memory = reqBody.get("memory") instanceof String s ? s.trim().toLowerCase(Locale.ROOT) : "none";
        String sessionId = reqBody.get("session_id") instanceof String s ? s.trim() : "";
        boolean useSession = "session".equals(memory) && !sessionId.isEmpty();
        String sessKey = procId + "::" + sessionId;

        List<String> allowedTemplates = new ArrayList<>(proc.allowedTemplates);
        if (reqBody.get("templates") instanceof List<?> reqTpls && !reqTpls.isEmpty()) {
            Set<String> reqSet = new HashSet<>();
            for (Object t : reqTpls) reqSet.add(String.valueOf(t));
            allowedTemplates = proc.allowedTemplates.stream().filter(reqSet::contains).toList();
        }

        Map<String, Object> dlpIn = new LinkedHashMap<>();
        dlpIn.put("inputs", reqBody.getOrDefault("inputs", Map.of()));
        dlpIn.put("context", reqBody.getOrDefault("context", Map.of()));
        Dlp.Result dlpRes = Dlp.redactPayload(dlpIn, proc.dlp);
        Map<String, Object> redMap = (Map<String, Object>) dlpRes.redacted();
        Map<String, Object> safeInputs = redMap.get("inputs") instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
        Map<String, Object> safeContext = redMap.get("context") instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();

        ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-cache");
        ex.getResponseHeaders().set("Connection", "keep-alive");
        ex.sendResponseHeaders(200, 0);

        try (OutputStream out = ex.getResponseBody()) {
            if (allowedTemplates.isEmpty()) {
                sendSSE(out, "rollback", Map.of("tx_id", txId, "reason", "no_allowed_templates"));
                return;
            }

            sendSSE(out, "state", Map.of("tx_id", txId, "state", "thinking"));

            StringBuilder userContent = new StringBuilder();
            if (useSession) {
                List<SessionTurn> hist = sessions.getOrDefault(sessKey, List.of());
                if (!hist.isEmpty()) {
                    userContent.append("### Önceki Oturum Geçmişi\n");
                    for (SessionTurn t : hist) {
                        userContent.append("- Kullanıcı: ").append(t.user()).append("\n- Asistan: ").append(t.assistant()).append("\n");
                    }
                    userContent.append("\n");
                }
            }
            if (!safeContext.isEmpty()) {
                userContent.append("### Sayfa Bağlamı\n").append(Json.stringify(safeContext)).append("\n\n");
            }
            userContent.append("### Kullanıcı İsteği\n").append(Json.stringify(safeInputs));

            List<Map<String, Object>> messages = new ArrayList<>();
            messages.add(new LinkedHashMap<>(Map.of("role", "system", "content", proc.instruction)));
            messages.add(new LinkedHashMap<>(Map.of("role", "user", "content", userContent.toString())));

            List<Map<String, Object>> executedWrites = new ArrayList<>();
            List<Map<String, Object>> toolsCalled = new ArrayList<>();
            List<Map<String, Object>> approvals = new ArrayList<>();
            Map<String, Object> finalParsed = null;

            try {
                for (int hop = 0; hop < proc.maxToolHops; hop++) {
                    boolean enableTools = !proc.tools.isEmpty();
                    SlotParser parser = new SlotParser(allowedTemplates, proc.slots.keySet(), d -> {
                        try {
                            sendSSE(out, "slot-delta", Map.of(
                                    "tx_id", txId, "template", d.template(), "slot", d.slot(), "chunk", d.chunk()));
                        } catch (IOException ignored) {}
                    });

                    boolean streamNow = !enableTools || !deferSchemaOnTools;
                    LlmResult llmRes = streamLlm(proc, allowedTemplates, messages, enableTools,
                            streamNow ? parser::feed : null);

                    if (llmRes.toolCalls.isEmpty()) {
                        String contentStr = llmRes.content;
                        if (enableTools && deferSchemaOnTools) {
                            SlotParser finalParser = new SlotParser(allowedTemplates, proc.slots.keySet(), d -> {
                                try {
                                    sendSSE(out, "slot-delta", Map.of(
                                            "tx_id", txId, "template", d.template(), "slot", d.slot(), "chunk", d.chunk()));
                                } catch (IOException ignored) {}
                            });
                            contentStr = streamLlm(proc, allowedTemplates, messages, false, finalParser::feed).content;
                        }
                        finalParsed = Json.parseObject(contentStr);
                        var vCheck = Validator.verifyContract(finalParsed, allowedTemplates, proc.slots);
                        if (!vCheck.ok()) throw new RuntimeException(vCheck.reason());
                        break;
                    }

                    Map<String, Object> assistantMsg = new LinkedHashMap<>();
                    assistantMsg.put("role", "assistant");
                    assistantMsg.put("content", llmRes.content.isEmpty() ? null : llmRes.content);
                    assistantMsg.put("tool_calls", llmRes.toolCalls);
                    messages.add(assistantMsg);

                    for (Map<String, Object> call : llmRes.toolCalls) {
                        String callId = String.valueOf(call.get("id"));
                        Map<String, Object> fn = (Map<String, Object>) call.get("function");
                        String toolName = String.valueOf(fn.get("name"));
                        String rawArgs = String.valueOf(fn.getOrDefault("arguments", "{}"));

                        CprocLoader.ToolSpec tool = proc.tools.stream()
                                .filter(t -> t.name().equals(toolName)).findFirst().orElse(null);
                        if (tool == null) throw new RuntimeException("unknown_tool:" + toolName);

                        Map<String, Object> args;
                        try {
                            args = Json.parseObject(rawArgs);
                        } catch (Exception parseEx) {
                            if (hop >= proc.maxToolHops - 1) throw new RuntimeException("tool_validation_failed:invalid_json");
                            messages.add(Map.of("role", "tool", "tool_call_id", callId,
                                    "content", Json.stringify(Map.of("ok", false, "validation_errors", List.of("args: invalid JSON")))));
                            continue;
                        }

                        var valRes = Validator.validateToolArgs(args, tool.parameters());
                        if (!valRes.ok()) {
                            if (hop >= proc.maxToolHops - 1) {
                                throw new RuntimeException("tool_validation_failed:" + String.join("; ", valRes.errors()));
                            }
                            messages.add(Map.of("role", "tool", "tool_call_id", callId,
                                    "content", Json.stringify(Map.of("ok", false, "validation_errors", valRes.errors()))));
                            continue;
                        }

                        String argsSha = Crypto.hashArgs(args);
                        String idemKey = txId + ":" + callId;
                        String approvedBy = "";

                        if ("write".equals(tool.effect())) {
                            long expiresAt = System.currentTimeMillis() + 60_000L;
                            String token = Crypto.signApproval(
                                    new Crypto.ApprovalContext(txId, callId, tool.name(), argsSha, auth.actor(), expiresAt),
                                    approvalSecret);

                            CompletableFuture<ApprovalDecision> fut = new CompletableFuture<>();
                            pending.put(txId, new PendingApproval(callId, tool.name(), argsSha, auth.actor(), expiresAt, fut));

                            Map<String, Object> apPayload = new LinkedHashMap<>();
                            apPayload.put("tx_id", txId);
                            apPayload.put("call_id", callId);
                            apPayload.put("tool", tool.name());
                            apPayload.put("args", args);
                            apPayload.put("args_sha256", argsSha);
                            apPayload.put("approval_token", token);
                            apPayload.put("expires_at", expiresAt);
                            sendSSE(out, "approval-required", apPayload);

                            ApprovalDecision dec;
                            try {
                                dec = fut.get(60, TimeUnit.SECONDS);
                            } catch (Exception waitEx) {
                                dec = new ApprovalDecision("deny", "", false);
                            } finally {
                                pending.remove(txId);
                            }

                            approvedBy = dec.approvedBy();
                            approvals.add(Map.of(
                                    "tool", tool.name(),
                                    "decision", dec.decision(),
                                    "approved_by", dec.approvedBy(),
                                    "args_sha256", argsSha,
                                    "approval_verified", dec.verified()
                            ));
                            if (!"approve".equals(dec.decision())) {
                                throw new RuntimeException("user_denied");
                            }
                            sendSSE(out, "state", Map.of("tx_id", txId, "state", "thinking"));
                        }

                        Map<String, String> extraHdrs = new LinkedHashMap<>();
                        if (!"anonymous".equals(auth.actor())) extraHdrs.put("X-AHTML-Actor", auth.actor());
                        if (!approvedBy.isEmpty() && !"anonymous".equals(approvedBy)) extraHdrs.put("X-AHTML-Approved-By", approvedBy);

                        Map<String, Object> toolOut = executeTool(tool, args, extraHdrs, idemKey, proc.timeoutMs);
                        Map<String, Object> callRec = new LinkedHashMap<>();
                        callRec.put("tool", tool.name());
                        callRec.put("call_id", callId);
                        callRec.put("transport", tool.transport());
                        callRec.put("effect", tool.effect());
                        if ("write".equals(tool.effect())) {
                            callRec.put("idempotency_key", idemKey);
                            callRec.put("args_sha256", argsSha);
                            executedWrites.add(callRec);
                        }
                        toolsCalled.add(callRec);
                        messages.add(Map.of("role", "tool", "tool_call_id", callId, "content", Json.stringify(toolOut)));
                    }
                }

                if (finalParsed == null) throw new RuntimeException("max_tool_hops_exceeded");

                if (useSession) {
                    String uSum = safeInputs.values().stream().map(String::valueOf).reduce((a, b) -> a + " " + b).orElse("");
                    Map<String, Object> sMap = (Map<String, Object>) finalParsed.get("slots");
                    String aSum = sMap.values().stream().map(String::valueOf).reduce((a, b) -> a + " " + b).orElse("");
                    sessions.compute(sessKey, (k, v) -> {
                        List<SessionTurn> list = new ArrayList<>(v == null ? List.of() : v);
                        list.add(new SessionTurn(uSum, aSum));
                        if (list.size() > 6) list = new ArrayList<>(list.subList(list.size() - 6, list.size()));
                        return list;
                    });
                }

                String conf = finalParsed.get("confidence") instanceof String s ? s : "medium";
                recordAudit(txId, procId, auth.actor(), dlpRes.hits(), "commit", "", toolsCalled, executedWrites, approvals, txStart);
                sendSSE(out, "commit", Map.of("tx_id", txId, "confidence", conf, "mutated", !executedWrites.isEmpty()));
            } catch (Exception txEx) {
                boolean isPartial = !executedWrites.isEmpty();
                String reason = txEx.getMessage() == null ? "tx_error" : txEx.getMessage();
                recordAudit(txId, procId, auth.actor(), dlpRes.hits(), isPartial ? "partial-commit" : "rollback",
                        reason, toolsCalled, executedWrites, approvals, txStart);
                if (isPartial) {
                    sendSSE(out, "partial-commit", Map.of(
                            "tx_id", txId, "mutated", true, "executed_calls", executedWrites, "reason", reason));
                } else {
                    sendSSE(out, "rollback", Map.of("tx_id", txId, "reason", reason));
                }
            }
        }
    }

    private record LlmResult(String content, List<Map<String, Object>> toolCalls) {}

    @SuppressWarnings("unchecked")
    private LlmResult streamLlm(
            CprocLoader.Procedure proc,
            List<String> allowedTemplates,
            List<Map<String, Object>> messages,
            boolean enableTools,
            java.util.function.Consumer<String> onChunk
    ) throws Exception {
        boolean hasTools = enableTools && !proc.tools.isEmpty();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("model", proc.model);
        payload.put("temperature", proc.temperature);
        payload.put("max_tokens", proc.maxTokens);
        payload.put("stream", true);
        payload.put("messages", messages);

        if (!hasTools || !deferSchemaOnTools) {
            Map<String, Object> slotProps = new LinkedHashMap<>();
            for (String k : proc.slots.keySet()) slotProps.put(k, Map.of("type", "string"));
            Map<String, Object> schema = Map.of(
                    "type", "object",
                    "properties", Map.of(
                            "template", Map.of("type", "string", "enum", allowedTemplates),
                            "confidence", Map.of("type", "string", "enum", List.of("high", "medium", "low")),
                            "slots", Map.of("type", "object", "properties", slotProps,
                                    "required", new ArrayList<>(proc.slots.keySet()), "additionalProperties", false)
                    ),
                    "required", List.of("template", "confidence", "slots"),
                    "additionalProperties", false
            );
            payload.put("response_format", Map.of("type", "json_schema",
                    "json_schema", Map.of("name", "ahtml_contract", "strict", true, "schema", schema)));
        }
        if (hasTools) {
            List<Object> tList = new ArrayList<>();
            for (var t : proc.tools) {
                tList.add(Map.of("type", "function",
                        "function", Map.of("name", t.name(), "description", t.description(), "parameters", t.parameters())));
            }
            payload.put("tools", tList);
        }

        HttpRequest req = HttpRequest.newBuilder(URI.create(llmBaseUrl + "/chat/completions"))
                .timeout(Duration.ofMillis(Math.max(5000, proc.timeoutMs)))
                .header("Content-Type", "application/json")
                .header("Authorization", "Bearer " + llmApiKey)
                .POST(HttpRequest.BodyPublishers.ofString(Json.stringify(payload)))
                .build();

        HttpResponse<InputStream> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofInputStream());
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            String err = new String(resp.body().readAllBytes(), StandardCharsets.UTF_8);
            throw new RuntimeException("LLM HTTP " + resp.statusCode() + ": " + err.substring(0, Math.min(160, err.length())));
        }

        StringBuilder content = new StringBuilder();
        TreeMap<Integer, Map<String, Object>> tcMap = new TreeMap<>();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(resp.body(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                String t = line.trim();
                if (!t.startsWith("data:")) continue;
                String dataStr = t.substring(5).trim();
                if (dataStr.isEmpty() || "[DONE]".equals(dataStr)) continue;
                Map<String, Object> frame = Json.parseObject(dataStr);
                if (!(frame.get("choices") instanceof List<?> choices) || choices.isEmpty()) continue;
                Map<String, Object> c0 = (Map<String, Object>) choices.get(0);
                if (!(c0.get("delta") instanceof Map<?, ?> rawDelta)) continue;
                Map<String, Object> delta = (Map<String, Object>) rawDelta;
                if (delta.get("content") instanceof String ch && !ch.isEmpty()) {
                    content.append(ch);
                    if (onChunk != null) onChunk.accept(ch);
                }
                if (delta.get("tool_calls") instanceof List<?> tcs) {
                    for (Object tcObj : tcs) {
                        Map<String, Object> tc = (Map<String, Object>) tcObj;
                        int idx = tc.get("index") instanceof Number n ? n.intValue() : 0;
                        Map<String, Object> cur = tcMap.computeIfAbsent(idx, k -> {
                            Map<String, Object> m = new LinkedHashMap<>();
                            m.put("id", "call_" + k);
                            m.put("type", "function");
                            Map<String, Object> fn = new LinkedHashMap<>();
                            fn.put("name", "");
                            fn.put("arguments", "");
                            m.put("function", fn);
                            return m;
                        });
                        if (tc.get("id") instanceof String idStr && !idStr.isEmpty()) cur.put("id", idStr);
                        if (tc.get("function") instanceof Map<?, ?> fnDelta) {
                            Map<String, Object> curFn = (Map<String, Object>) cur.get("function");
                            if (fnDelta.get("name") instanceof String ns) curFn.put("name", curFn.get("name") + ns);
                            if (fnDelta.get("arguments") instanceof String as) curFn.put("arguments", curFn.get("arguments") + as);
                        }
                    }
                }
            }
        }
        return new LlmResult(content.toString(), new ArrayList<>(tcMap.values()));
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> executeTool(
            CprocLoader.ToolSpec tool,
            Map<String, Object> args,
            Map<String, String> extraHeaders,
            String idemKey,
            int timeoutMs
    ) throws Exception {
        String storeKey = "write".equals(tool.effect()) ? tool.transport() + "::" + tool.name() + "::" + idemKey : "";
        if (!storeKey.isEmpty() && idempotencyCache.containsKey(storeKey)) {
            return idempotencyCache.get(storeKey);
        }

        URI uri = tool.endpoint().startsWith("/")
                ? URI.create(boundOrigin).resolve(tool.endpoint())
                : URI.create(tool.endpoint());
        if (!"http".equals(uri.getScheme()) && !"https".equals(uri.getScheme())) {
            throw new RuntimeException("SSRF blocked: unsupported scheme");
        }
        String origin = uri.getScheme() + "://" + uri.getAuthority();
        Set<String> allow = new HashSet<>();
        allow.add(boundOrigin);
        boolean allowAll = false;
        for (String o : allowedOrigins) {
            if ("*".equals(o)) allowAll = true;
            else {
                URI u = URI.create(o);
                allow.add(u.getScheme() + "://" + u.getAuthority());
            }
        }
        if (!allowAll && !allow.contains(origin)) {
            throw new RuntimeException("SSRF blocked: origin not allowed " + origin);
        }

        if ("mcp".equals(tool.transport())) {
            String remoteName = tool.mcpTool().isEmpty() ? tool.name() : tool.mcpTool();
            Map<String, Object> params = new LinkedHashMap<>();
            params.put("name", remoteName);
            params.put("arguments", args);
            if ("write".equals(tool.effect()) && !idemKey.isEmpty()) {
                params.put("_meta", Map.of("idempotencyKey", idemKey));
            }
            Map<String, Object> rpc = Map.of("jsonrpc", "2.0", "id", 1, "method", "tools/call", "params", params);
            HttpRequest.Builder rb = HttpRequest.newBuilder(uri)
                    .timeout(Duration.ofMillis(Math.max(5000, timeoutMs)))
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json, text/event-stream")
                    .header("MCP-Protocol-Version", "2025-03-26");
            extraHeaders.forEach(rb::header);
            if ("write".equals(tool.effect()) && !idemKey.isEmpty()) rb.header("X-Idempotency-Key", idemKey);
            HttpResponse<String> resp = httpClient.send(
                    rb.POST(HttpRequest.BodyPublishers.ofString(Json.stringify(rpc))).build(),
                    HttpResponse.BodyHandlers.ofString());
            if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
                throw new RuntimeException("MCP HTTP " + resp.statusCode());
            }
            Map<String, Object> parsed = Json.parseObject(resp.body());
            if (parsed.get("error") != null) throw new RuntimeException("MCP JSON-RPC error");
            Map<String, Object> resObj = (Map<String, Object>) parsed.get("result");
            Map<String, Object> out = resObj.get("structuredContent") instanceof Map<?, ?> sc
                    ? new LinkedHashMap<>((Map<String, Object>) sc) : new LinkedHashMap<>(Map.of("ok", true));
            if (!storeKey.isEmpty()) idempotencyCache.put(storeKey, out);
            return out;
        }

        String method = tool.method().toUpperCase(Locale.ROOT);
        URI finalUri = uri;
        HttpRequest.Builder rb;
        if ("GET".equals(method) || "DELETE".equals(method)) {
            if (!args.isEmpty()) {
                StringBuilder q = new StringBuilder();
                for (var e : args.entrySet()) {
                    if (!q.isEmpty()) q.append('&');
                    q.append(URLEncoder.encode(e.getKey(), StandardCharsets.UTF_8)).append('=')
                            .append(URLEncoder.encode(String.valueOf(e.getValue()), StandardCharsets.UTF_8));
                }
                finalUri = URI.create(uri.toString() + (uri.getQuery() == null ? "?" : "&") + q);
            }
            rb = HttpRequest.newBuilder(finalUri).method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            rb = HttpRequest.newBuilder(finalUri)
                    .header("Content-Type", "application/json")
                    .method(method, HttpRequest.BodyPublishers.ofString(Json.stringify(args)));
        }
        rb.timeout(Duration.ofMillis(Math.max(5000, timeoutMs))).header("Accept", "application/json");
        extraHeaders.forEach(rb::header);
        if ("write".equals(tool.effect()) && !idemKey.isEmpty()) rb.header("X-Idempotency-Key", idemKey);

        HttpResponse<String> resp = httpClient.send(rb.build(), HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            throw new RuntimeException("HTTP tool " + resp.statusCode());
        }
        Map<String, Object> out = resp.body().trim().startsWith("{")
                ? new LinkedHashMap<>(Json.parseObject(resp.body())) : new LinkedHashMap<>(Map.of("ok", true));
        if (!storeKey.isEmpty()) idempotencyCache.put(storeKey, out);
        return out;
    }

    private void recordAudit(String txId, String procId, String actor, Map<String, Integer> dlpHits,
                             String outcome, String reason, List<Map<String, Object>> toolsCalled,
                             List<Map<String, Object>> executedWrites, List<Map<String, Object>> approvals, long txStart) {
        Map<String, Object> e = new LinkedHashMap<>();
        e.put("timestamp", Instant.now().toString());
        e.put("tx_id", txId);
        e.put("proc_id", procId);
        e.put("actor", actor);
        e.put("dlp_redactions", dlpHits);
        e.put("outcome", outcome);
        if (!reason.isEmpty()) e.put("reason", reason);
        e.put("tools_called", toolsCalled);
        e.put("executed_calls", executedWrites);
        e.put("approvals", approvals);
        e.put("duration_ms", System.currentTimeMillis() - txStart);
        audits.add(e);
    }

    private static void sendSSE(OutputStream out, String event, Object data) throws IOException {
        String frame = "event: " + event + "\ndata: " + Json.stringify(data) + "\n\n";
        out.write(frame.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static void sendJson(HttpExchange ex, int status, Object data) throws IOException {
        byte[] bytes = Json.stringify(data).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(bytes); }
    }

    private static void sendUnauthorized(HttpExchange ex, String reason) throws IOException {
        ex.getResponseHeaders().set("WWW-Authenticate", "Bearer realm=\"dvcr-gateway\"");
        sendJson(ex, 401, Map.of("ok", false, "error", reason));
    }

    private static void sendText(HttpExchange ex, int status, String text) throws IOException {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(bytes); }
    }

    private static void serveFile(HttpExchange ex, Path file, String mime) throws IOException {
        if (!Files.isRegularFile(file)) { sendText(ex, 404, "Not Found"); return; }
        byte[] bytes = Files.readAllBytes(file);
        ex.getResponseHeaders().set("Content-Type", mime);
        ex.sendResponseHeaders(200, bytes.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(bytes); }
    }

    private static String guessMime(String name) {
        if (name.endsWith(".html")) return "text/html; charset=utf-8";
        if (name.endsWith(".js") || name.endsWith(".mjs")) return "application/javascript; charset=utf-8";
        if (name.endsWith(".css")) return "text/css; charset=utf-8";
        if (name.endsWith(".json")) return "application/json; charset=utf-8";
        if (name.endsWith(".txt")) return "text/plain; charset=utf-8";
        return "application/octet-stream";
    }
}
