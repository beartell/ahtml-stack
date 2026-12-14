using System.Collections.Concurrent;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Dvcr.Core;

// Vector test mode: dotnet run -- --test-vectors ../../conformance/vectors
if (args.Length >= 2 && args[0] == "--test-vectors")
{
    RunVectorTests(args[1]);
    return;
}

static void RunVectorTests(string vecDir)
{
    void Check(bool cond, string msg) { if (!cond) throw new Exception("FAIL: " + msg); }

    // 1. slot-parser.json
    using (var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(vecDir, "slot-parser.json"))))
    {
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var tpls = c.GetProperty("allowed_templates").EnumerateArray().Select(e => e.GetString()!).ToList();
            var slots = c.GetProperty("allowed_slots").EnumerateArray().Select(e => e.GetString()!).ToList();
            var chunks = c.GetProperty("chunks").EnumerateArray().Select(e => e.GetString()!).ToList();
            bool expErr = c.GetProperty("expect_error").GetBoolean();

            var gotSlots = new Dictionary<string, string>();
            string gotTpl = "";
            int deltaCnt = 0;
            var parser = new IncrementalSlotParser(tpls, slots, d =>
            {
                gotTpl = d.Template;
                deltaCnt++;
                gotSlots[d.Slot] = gotSlots.TryGetValue(d.Slot, out var cur) ? cur + d.Chunk : d.Chunk;
            });

            if (expErr)
            {
                bool threw = false;
                try { foreach (var ch in chunks) parser.Feed(ch); } catch { threw = true; }
                Check(threw, $"slot-parser {name} should throw");
                if (c.TryGetProperty("expect_delta_count", out var edc))
                    Check(deltaCnt == edc.GetInt32(), $"slot-parser {name} delta count");
            }
            else
            {
                foreach (var ch in chunks) parser.Feed(ch);
                Check(gotTpl == c.GetProperty("expect_template").GetString(), $"slot-parser {name} tpl");
                Check(CryptoHelper.CanonicalJsonFromObject(gotSlots) == CryptoHelper.CanonicalJson(c.GetProperty("expect_slots")),
                    $"slot-parser {name} slots");
            }
        }
        Console.WriteLine("  ✓ slot-parser.json");
    }

    // 2. dlp.json
    using (var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(vecDir, "dlp.json"))))
    {
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var pol = c.GetProperty("policy");
            var rules = pol.GetProperty("rules").EnumerateArray().Select(e => e.GetString()!).ToList();
            var inputNode = JsonNode.Parse(c.GetProperty("input").GetRawText());
            var (redacted, hits) = DlpEngine.RedactPayload(inputNode, new DlpPolicy(pol.GetProperty("enabled").GetBoolean(), rules));
            using var redDoc = JsonDocument.Parse(redacted!.ToJsonString());
            Check(CryptoHelper.CanonicalJson(redDoc.RootElement) == CryptoHelper.CanonicalJson(c.GetProperty("expect_redacted")),
                $"dlp {name} redacted");
            Check(CryptoHelper.CanonicalJsonFromObject(hits) == CryptoHelper.CanonicalJson(c.GetProperty("expect_hits")),
                $"dlp {name} hits");
        }
        Console.WriteLine("  ✓ dlp.json");
    }

    // 3. approval-hmac.json
    using (var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(vecDir, "approval-hmac.json"))))
    {
        var r = doc.RootElement;
        var secret = r.GetProperty("secret").GetString()!;
        var argsEl = r.GetProperty("args");
        Check(CryptoHelper.CanonicalJson(argsEl) == r.GetProperty("expect_canonical_json").GetString(), "canonical json");
        Check(CryptoHelper.HashArgs(argsEl) == r.GetProperty("expect_args_sha256").GetString(), "args_sha256");

        var cm = r.GetProperty("context");
        var baseCtx = new ApprovalContext(
            cm.GetProperty("txId").GetString()!,
            cm.GetProperty("callId").GetString()!,
            cm.GetProperty("tool").GetString()!,
            cm.GetProperty("argsHash").GetString()!,
            cm.GetProperty("actor").GetString()!,
            cm.GetProperty("expiresAt").GetInt64());
        var token = CryptoHelper.SignApproval(baseCtx, secret);
        Check(token == r.GetProperty("expect_approval_token").GetString(), $"token mismatch: {token}");

        foreach (var vc in r.GetProperty("verify_cases").EnumerateArray())
        {
            var ov = vc.GetProperty("override");
            var ctx = baseCtx with
            {
                Actor = ov.TryGetProperty("actor", out var a) ? a.GetString()! : baseCtx.Actor,
                ArgsHash = ov.TryGetProperty("argsHash", out var ah) ? ah.GetString()! : baseCtx.ArgsHash
            };
            var tok = ov.TryGetProperty("token", out var tk) ? tk.GetString()! : token;
            var vr = CryptoHelper.VerifyApproval(tok, ctx, secret, vc.GetProperty("now_ms").GetInt64());
            Check(vr.Ok == vc.GetProperty("expect_ok").GetBoolean(), $"hmac {vc.GetProperty("name").GetString()}");
            if (vc.TryGetProperty("expect_reason", out var er))
                Check(vr.Reason == er.GetString(), $"hmac reason {vc.GetProperty("name").GetString()}");
        }
        Console.WriteLine("  ✓ approval-hmac.json");
    }

    // 4. tool-validator.json
    using (var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(vecDir, "tool-validator.json"))))
    {
        var schema = doc.RootElement.GetProperty("schema");
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var (ok, errs) = SchemaValidator.ValidateToolArgs(c.GetProperty("args"), schema);
            Check(ok == c.GetProperty("expect_ok").GetBoolean(), $"validator {name}");
            if (!ok && c.TryGetProperty("expect_error_fields", out var fields))
            {
                var joined = string.Join(" | ", errs);
                foreach (var f in fields.EnumerateArray())
                    Check(joined.Contains(f.GetString()!), $"validator {name} missing {f.GetString()}");
            }
        }
        Console.WriteLine("  ✓ tool-validator.json");
    }

    Console.WriteLine("PASS: 4/4 shared DVCR conformance JSON vectors passed in dvcr-net!");
}

// --- HTTP/SSE D-V-C-R Gateway Server ---
string EnvOr(string k, string def) =>
    Environment.GetEnvironmentVariable(k) is { Length: > 0 } v ? v.Trim() : def;

int port = int.TryParse(EnvOr("PORT", "3000"), out var p) && p > 0 ? p : 3000;
string boundOrigin = $"http://127.0.0.1:{port}";
string publicDir = Path.GetFullPath(EnvOr("PUBLIC_DIR", "public"));
string docsDir = Path.GetFullPath(EnvOr("DOCS_DIR", "docs"));
string llmBaseUrl = EnvOr("LLM_BASE_URL", "http://127.0.0.1:8080/v1").TrimEnd('/');
string llmModel = EnvOr("LLM_MODEL", "local-model");
string llmApiKey = EnvOr("LLM_API_KEY", "local-no-key");
bool deferSchema = EnvOr("LLM_DEFER_SCHEMA_ON_TOOLS", "1") == "1";
var allowedOrigins = EnvOr("TOOL_ALLOWED_ORIGINS", "")
    .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
string approvalSecret = CryptoHelper.ResolveSecret();
string authMode = EnvOr("AUTH_MODE", "header").ToLowerInvariant();
var oidc = authMode == "oidc"
    ? new OidcVerifier(
        Environment.GetEnvironmentVariable("OIDC_JWKS_PATH"),
        Environment.GetEnvironmentVariable("OIDC_JWKS_URL"),
        Environment.GetEnvironmentVariable("OIDC_ISSUER"),
        Environment.GetEnvironmentVariable("OIDC_AUDIENCE"))
    : null;
var procs = CprocLoader.LoadDir(EnvOr("CPROCS_DIR", "cprocs"), llmModel);

var jsonOpts = new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
var httpClient = new HttpClient { Timeout = TimeSpan.FromSeconds(45) };
var pending = new ConcurrentDictionary<string, PendingApproval>();
var sessions = new ConcurrentDictionary<string, List<(string User, string Assistant)>>();
var idemCache = new ConcurrentDictionary<string, string>();
var audits = new ConcurrentQueue<Dictionary<string, object?>>();

async Task<(bool Ok, string Actor, string Reason)> AuthenticateAsync(HttpRequest req)
{
    if (authMode == "oidc")
        return await oidc!.AuthenticateHeaderAsync(req.Headers.Authorization.FirstOrDefault());

    foreach (var h in new[] { "X-Forwarded-User", "X-Auth-Request-User", "X-Remote-User", "X-User-Id" })
    {
        var v = req.Headers[h].FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(v))
        {
            var clean = new string(v.Where(c => c >= 0x20 && c != 0x7f).ToArray()).Trim();
            if (clean.Length > 0) return (true, clean.Length > 120 ? clean[..120] : clean, "");
        }
    }
    return (true, "anonymous", "");
}

async Task SendSseAsync(HttpResponse res, string ev, object data)
{
    var line = $"event: {ev}\ndata: {JsonSerializer.Serialize(data, jsonOpts)}\n\n";
    await res.WriteAsync(line, Encoding.UTF8);
    await res.Body.FlushAsync();
}

var builder = WebApplication.CreateBuilder(args);
builder.Logging.ClearProviders();
builder.WebHost.UseUrls($"http://127.0.0.1:{port}");
var app = builder.Build();

app.MapGet("/health", () => Results.Json(new Dictionary<string, object>
{
    ["status"] = "ok",
    ["runtime"] = "dvcr-net",
    ["rfc"] = "0001-v0.4",
    ["auth_mode"] = authMode,
    ["procedures"] = procs.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList(),
    ["active_sessions"] = sessions.Count,
    ["audit_entries"] = audits.Count,
    ["idempotency_keys"] = idemCache.Count,
    ["llm_base_url"] = llmBaseUrl
}, jsonOpts));

app.MapGet("/audit", async (HttpContext ctx) =>
{
    var auth = await AuthenticateAsync(ctx.Request);
    if (!auth.Ok)
    {
        ctx.Response.Headers.WWWAuthenticate = "Bearer realm=\"dvcr-gateway\"";
        return Results.Json(new { ok = false, error = auth.Reason }, statusCode: 401);
    }
    var list = audits.ToList();
    return Results.Json(new { count = list.Count, entries = list }, jsonOpts);
});

app.MapGet("/spec", async (HttpContext ctx) =>
{
    var f = Path.Combine(publicDir, "spec.html");
    if (!File.Exists(f)) return Results.NotFound();
    return Results.Text(await File.ReadAllTextAsync(f), "text/html; charset=utf-8");
});

app.MapGet("/RFC-0001.txt", async (HttpContext ctx) =>
{
    var f = Path.Combine(docsDir, "RFC-0001.txt");
    if (!File.Exists(f)) return Results.NotFound();
    return Results.Text(await File.ReadAllTextAsync(f), "text/plain; charset=utf-8");
});

app.MapPost("/cproc/tx/{txId}/decision", async (string txId, HttpContext ctx) =>
{
    var reqOrigin = ctx.Request.Headers.Origin.FirstOrDefault();
    if (!string.IsNullOrEmpty(reqOrigin))
    {
        var host = ctx.Request.Headers.Host.FirstOrDefault();
        var expected = !string.IsNullOrEmpty(host) ? $"http://{host}" : boundOrigin;
        if (reqOrigin != expected && reqOrigin != boundOrigin)
            return Results.Json(new { ok = false, error = "cross_origin_decision_forbidden" }, statusCode: 403);
    }

    var auth = await AuthenticateAsync(ctx.Request);
    if (!auth.Ok)
    {
        ctx.Response.Headers.WWWAuthenticate = "Bearer realm=\"dvcr-gateway\"";
        return Results.Json(new { ok = false, error = auth.Reason }, statusCode: 401);
    }

    using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
    var root = doc.RootElement;
    var callId = root.TryGetProperty("call_id", out var cid) ? cid.GetString() ?? "" : "";
    var decision = root.TryGetProperty("decision", out var dec) ? dec.GetString() ?? "deny" : "deny";
    var token = root.TryGetProperty("approval_token", out var tok) ? tok.GetString() ?? "" : "";

    if (!pending.TryGetValue(txId, out var pend) || pend.CallId != callId)
        return Results.NotFound("No active approval");

    var sig = CryptoHelper.VerifyApproval(
        token,
        new ApprovalContext(txId, callId, pend.Tool, pend.ArgsHash, auth.Actor, pend.ExpiresAt),
        approvalSecret,
        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    if (!sig.Ok)
        return Results.Json(new { ok = false, error = sig.Reason }, statusCode: 403);

    pend.Tcs.TrySetResult((decision, auth.Actor, true));
    return Results.Text("OK");
});

app.MapPost("/cproc/{procId}", async (string procId, HttpContext ctx) =>
{
    var auth = await AuthenticateAsync(ctx.Request);
    if (!auth.Ok)
    {
        ctx.Response.Headers.WWWAuthenticate = "Bearer realm=\"dvcr-gateway\"";
        ctx.Response.StatusCode = 401;
        await ctx.Response.WriteAsJsonAsync(new { ok = false, error = auth.Reason });
        return;
    }

    if (!procs.TryGetValue(procId, out var proc))
    {
        ctx.Response.StatusCode = 404;
        await ctx.Response.WriteAsync("Procedure not found");
        return;
    }

    JsonNode? bodyNode;
    try { bodyNode = await JsonNode.ParseAsync(ctx.Request.Body); }
    catch { ctx.Response.StatusCode = 400; await ctx.Response.WriteAsync("Invalid JSON"); return; }
    if (bodyNode is not JsonObject reqObj) { ctx.Response.StatusCode = 400; return; }

    var txStart = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    string txId = reqObj["tx_id"]?.GetValue<string>() is { Length: > 0 } t ? t : $"tx_{txStart}";
    string memory = (reqObj["memory"]?.GetValue<string>() ?? "none").Trim().ToLowerInvariant();
    string sessionId = (reqObj["session_id"]?.GetValue<string>() ?? "").Trim();
    bool useSession = memory == "session" && sessionId.Length > 0;
    string sessKey = $"{procId}::{sessionId}";

    var allowedTpls = new List<string>(proc.AllowedTemplates);
    if (reqObj["templates"] is JsonArray reqTpls && reqTpls.Count > 0)
    {
        var reqSet = reqTpls.Select(x => x?.GetValue<string>() ?? "").ToHashSet();
        allowedTpls = proc.AllowedTemplates.Where(reqSet.Contains).ToList();
    }

    var dlpObj = new JsonObject
    {
        ["inputs"] = reqObj["inputs"]?.DeepClone() ?? new JsonObject(),
        ["context"] = reqObj["context"]?.DeepClone() ?? new JsonObject()
    };
    var (redactedNode, dlpHits) = DlpEngine.RedactPayload(dlpObj, proc.Dlp);
    var safeInputs = redactedNode?["inputs"] as JsonObject ?? new JsonObject();
    var safeContext = redactedNode?["context"] as JsonObject ?? new JsonObject();

    ctx.Response.StatusCode = 200;
    ctx.Response.ContentType = "text/event-stream; charset=utf-8";
    ctx.Response.Headers.CacheControl = "no-cache";
    ctx.Response.Headers.Connection = "keep-alive";

    if (allowedTpls.Count == 0)
    {
        await SendSseAsync(ctx.Response, "rollback", new { tx_id = txId, reason = "no_allowed_templates" });
        return;
    }

    await SendSseAsync(ctx.Response, "state", new { tx_id = txId, state = "thinking" });

    var userSb = new StringBuilder();
    if (useSession && sessions.TryGetValue(sessKey, out var hist) && hist.Count > 0)
    {
        userSb.Append("### Önceki Oturum Geçmişi\n");
        foreach (var h in hist) userSb.Append($"- Kullanıcı: {h.User}\n- Asistan: {h.Assistant}\n");
        userSb.Append('\n');
    }
    if (safeContext.Count > 0) userSb.Append("### Sayfa Bağlamı\n").Append(safeContext.ToJsonString(jsonOpts)).Append("\n\n");
    userSb.Append("### Kullanıcı İsteği\n").Append(safeInputs.ToJsonString(jsonOpts));

    var messages = new List<Dictionary<string, object?>>
    {
        new() { ["role"] = "system", ["content"] = proc.Instruction },
        new() { ["role"] = "user", ["content"] = userSb.ToString() }
    };

    var executedWrites = new List<Dictionary<string, object?>>();
    var toolsCalled = new List<Dictionary<string, object?>>();
    var approvals = new List<Dictionary<string, object?>>();
    JsonDocument? finalDoc = null;

    try
    {
        for (int hop = 0; hop < proc.MaxToolHops; hop++)
        {
            bool enableTools = proc.Tools.Count > 0;
            var pendingDeltas = new List<SlotDelta>();
            var parser = new IncrementalSlotParser(allowedTpls, proc.Slots.Keys, d => pendingDeltas.Add(d));
            bool streamNow = !enableTools || !deferSchema;

            var (content, toolCalls) = await StreamLlmAsync(proc, allowedTpls, messages, enableTools, async ch =>
            {
                if (!streamNow) return;
                parser.Feed(ch);
                foreach (var d in pendingDeltas)
                    await SendSseAsync(ctx.Response, "slot-delta", new { tx_id = txId, template = d.Template, slot = d.Slot, chunk = d.Chunk });
                pendingDeltas.Clear();
            }, ctx.RequestAborted);

            if (toolCalls.Count == 0)
            {
                string finalStr = content;
                if (enableTools && deferSchema)
                {
                    var fp = new IncrementalSlotParser(allowedTpls, proc.Slots.Keys, d => pendingDeltas.Add(d));
                    var (c2, _) = await StreamLlmAsync(proc, allowedTpls, messages, false, async ch =>
                    {
                        fp.Feed(ch);
                        foreach (var d in pendingDeltas)
                            await SendSseAsync(ctx.Response, "slot-delta", new { tx_id = txId, template = d.Template, slot = d.Slot, chunk = d.Chunk });
                        pendingDeltas.Clear();
                    }, ctx.RequestAborted);
                    finalStr = c2;
                }
                finalDoc = JsonDocument.Parse(finalStr);
                var (vOk, vReason) = SchemaValidator.VerifyContract(finalDoc.RootElement, allowedTpls, proc.Slots);
                if (!vOk) throw new Exception(vReason);
                break;
            }

            messages.Add(new Dictionary<string, object?>
            {
                ["role"] = "assistant",
                ["content"] = string.IsNullOrEmpty(content) ? null : content,
                ["tool_calls"] = toolCalls
            });

            foreach (var call in toolCalls)
            {
                string callId = call["id"]?.ToString() ?? "call_0";
                var fn = (Dictionary<string, object?>)call["function"]!;
                string toolName = fn["name"]?.ToString() ?? "";
                string rawArgs = fn["arguments"]?.ToString() ?? "{}";

                var tool = proc.Tools.FirstOrDefault(t => t.Name == toolName)
                    ?? throw new Exception($"unknown_tool:{toolName}");

                JsonDocument argsDoc;
                try { argsDoc = JsonDocument.Parse(rawArgs); }
                catch
                {
                    if (hop >= proc.MaxToolHops - 1) throw new Exception("tool_validation_failed:invalid_json");
                    messages.Add(new Dictionary<string, object?>
                    {
                        ["role"] = "tool",
                        ["tool_call_id"] = callId,
                        ["content"] = JsonSerializer.Serialize(new { ok = false, validation_errors = new[] { "args: invalid JSON" } })
                    });
                    continue;
                }

                using (argsDoc)
                {
                    var (vOk, vErrs) = SchemaValidator.ValidateToolArgs(argsDoc.RootElement, tool.Parameters);
                    if (!vOk)
                    {
                        if (hop >= proc.MaxToolHops - 1) throw new Exception("tool_validation_failed:" + string.Join("; ", vErrs));
                        messages.Add(new Dictionary<string, object?>
                        {
                            ["role"] = "tool",
                            ["tool_call_id"] = callId,
                            ["content"] = JsonSerializer.Serialize(new { ok = false, validation_errors = vErrs })
                        });
                        continue;
                    }

                    string argsSha = CryptoHelper.HashArgs(argsDoc.RootElement);
                    string idemKey = $"{txId}:{callId}";
                    string approvedBy = "";

                    if (tool.Effect == "write")
                    {
                        long expiresAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 60_000;
                        string token = CryptoHelper.SignApproval(
                            new ApprovalContext(txId, callId, tool.Name, argsSha, auth.Actor, expiresAt),
                            approvalSecret);

                        var tcs = new TaskCompletionSource<(string, string, bool)>(TaskCreationOptions.RunContinuationsAsynchronously);
                        pending[txId] = new PendingApproval(callId, tool.Name, argsSha, auth.Actor, expiresAt, tcs);

                        await SendSseAsync(ctx.Response, "approval-required", new Dictionary<string, object?>
                        {
                            ["tx_id"] = txId,
                            ["call_id"] = callId,
                            ["tool"] = tool.Name,
                            ["args"] = argsDoc.RootElement,
                            ["args_sha256"] = argsSha,
                            ["approval_token"] = token,
                            ["expires_at"] = expiresAt
                        });

                        (string Decision, string ApprovedBy, bool Verified) dec;
                        try
                        {
                            dec = await tcs.Task.WaitAsync(TimeSpan.FromSeconds(60), ctx.RequestAborted);
                        }
                        catch { dec = ("deny", "", false); }
                        finally { pending.TryRemove(txId, out _); }

                        approvedBy = dec.ApprovedBy;
                        approvals.Add(new Dictionary<string, object?>
                        {
                            ["tool"] = tool.Name,
                            ["decision"] = dec.Decision,
                            ["approved_by"] = dec.ApprovedBy,
                            ["args_sha256"] = argsSha,
                            ["approval_verified"] = dec.Verified
                        });
                        if (dec.Decision != "approve") throw new Exception("user_denied");
                        await SendSseAsync(ctx.Response, "state", new { tx_id = txId, state = "thinking" });
                    }

                    var extraHdrs = new Dictionary<string, string>();
                    if (auth.Actor != "anonymous") extraHdrs["X-AHTML-Actor"] = auth.Actor;
                    if (!string.IsNullOrEmpty(approvedBy) && approvedBy != "anonymous") extraHdrs["X-AHTML-Approved-By"] = approvedBy;

                    string toolResJson = await ExecuteToolAsync(tool, argsDoc.RootElement, extraHdrs, idemKey, ctx.RequestAborted);
                    var callRec = new Dictionary<string, object?>
                    {
                        ["tool"] = tool.Name,
                        ["call_id"] = callId,
                        ["transport"] = tool.Transport,
                        ["effect"] = tool.Effect
                    };
                    if (tool.Effect == "write")
                    {
                        callRec["idempotency_key"] = idemKey;
                        callRec["args_sha256"] = argsSha;
                        executedWrites.Add(callRec);
                    }
                    toolsCalled.Add(callRec);
                    messages.Add(new Dictionary<string, object?> { ["role"] = "tool", ["tool_call_id"] = callId, ["content"] = toolResJson });
                }
            }
        }

        if (finalDoc is null) throw new Exception("max_tool_hops_exceeded");

        if (useSession)
        {
            var uSum = string.Join(" ", safeInputs.Select(kv => kv.Value?.ToString() ?? ""));
            var aSum = string.Join(" ", finalDoc.RootElement.GetProperty("slots").EnumerateObject().Select(p => p.Value.GetString() ?? ""));
            sessions.AddOrUpdate(sessKey,
                _ => [(uSum, aSum)],
                (_, list) => { lock (list) { list.Add((uSum, aSum)); if (list.Count > 6) list.RemoveAt(0); return list; } });
        }

        string conf = finalDoc.RootElement.TryGetProperty("confidence", out var cf) ? cf.GetString() ?? "medium" : "medium";
        audits.Enqueue(new Dictionary<string, object?>
        {
            ["timestamp"] = DateTime.UtcNow.ToString("O"),
            ["tx_id"] = txId,
            ["proc_id"] = procId,
            ["actor"] = auth.Actor,
            ["dlp_redactions"] = dlpHits,
            ["outcome"] = "commit",
            ["tools_called"] = toolsCalled,
            ["approvals"] = approvals,
            ["duration_ms"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - txStart
        });
        await SendSseAsync(ctx.Response, "commit", new { tx_id = txId, confidence = conf, mutated = executedWrites.Count > 0 });
    }
    catch (Exception ex)
    {
        bool isPartial = executedWrites.Count > 0;
        audits.Enqueue(new Dictionary<string, object?>
        {
            ["timestamp"] = DateTime.UtcNow.ToString("O"),
            ["tx_id"] = txId,
            ["proc_id"] = procId,
            ["actor"] = auth.Actor,
            ["dlp_redactions"] = dlpHits,
            ["outcome"] = isPartial ? "partial-commit" : "rollback",
            ["reason"] = ex.Message,
            ["tools_called"] = toolsCalled,
            ["executed_calls"] = executedWrites,
            ["approvals"] = approvals,
            ["duration_ms"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - txStart
        });
        if (isPartial)
            await SendSseAsync(ctx.Response, "partial-commit", new { tx_id = txId, mutated = true, executed_calls = executedWrites, reason = ex.Message });
        else
            await SendSseAsync(ctx.Response, "rollback", new { tx_id = txId, reason = ex.Message });
    }
    finally
    {
        finalDoc?.Dispose();
    }
});

async Task<(string Content, List<Dictionary<string, object?>> ToolCalls)> StreamLlmAsync(
    Procedure proc, List<string> allowedTpls, List<Dictionary<string, object?>> messages,
    bool enableTools, Func<string, Task> onChunk, CancellationToken ct)
{
    bool hasTools = enableTools && proc.Tools.Count > 0;
    var payload = new Dictionary<string, object?>
    {
        ["model"] = proc.Model,
        ["temperature"] = proc.Temperature,
        ["max_tokens"] = proc.MaxTokens,
        ["stream"] = true,
        ["messages"] = messages
    };
    if (!hasTools || !deferSchema)
    {
        var slotProps = proc.Slots.Keys.ToDictionary(k => k, _ => (object)new { type = "string" });
        payload["response_format"] = new
        {
            type = "json_schema",
            json_schema = new
            {
                name = "ahtml_contract",
                strict = true,
                schema = new
                {
                    type = "object",
                    properties = new
                    {
                        template = new { type = "string", @enum = allowedTpls },
                        confidence = new { type = "string", @enum = new[] { "high", "medium", "low" } },
                        slots = new { type = "object", properties = slotProps, required = proc.Slots.Keys.ToList(), additionalProperties = false }
                    },
                    required = new[] { "template", "confidence", "slots" },
                    additionalProperties = false
                }
            }
        };
    }
    if (hasTools)
    {
        payload["tools"] = proc.Tools.Select(t => new
        {
            type = "function",
            function = new { name = t.Name, description = t.Description, parameters = t.Parameters }
        }).ToList();
    }

    using var req = new HttpRequestMessage(HttpMethod.Post, $"{llmBaseUrl}/chat/completions");
    req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", llmApiKey);
    req.Content = new StringContent(JsonSerializer.Serialize(payload, jsonOpts), Encoding.UTF8, "application/json");

    using var resp = await httpClient.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
    if (!resp.IsSuccessStatusCode)
    {
        var errText = await resp.Content.ReadAsStringAsync(ct);
        throw new Exception($"LLM HTTP {(int)resp.StatusCode}: {errText[..Math.Min(160, errText.Length)]}");
    }

    var contentSb = new StringBuilder();
    var tcMap = new SortedDictionary<int, Dictionary<string, object?>>();
    using var stream = await resp.Content.ReadAsStreamAsync(ct);
    using var reader = new StreamReader(stream, Encoding.UTF8);

    while (await reader.ReadLineAsync(ct) is { } rawLine)
    {
        var line = rawLine.Trim();
        if (!line.StartsWith("data:")) continue;
        var dataStr = line[5..].Trim();
        if (string.IsNullOrEmpty(dataStr) || dataStr == "[DONE]") continue;
        using var fdoc = JsonDocument.Parse(dataStr);
        if (!fdoc.RootElement.TryGetProperty("choices", out var chArr) || chArr.GetArrayLength() == 0) continue;
        if (!chArr[0].TryGetProperty("delta", out var delta)) continue;
        if (delta.TryGetProperty("content", out var cEl) && cEl.ValueKind == JsonValueKind.String)
        {
            var chunk = cEl.GetString() ?? "";
            if (chunk.Length > 0) { contentSb.Append(chunk); await onChunk(chunk); }
        }
        if (delta.TryGetProperty("tool_calls", out var tcs) && tcs.ValueKind == JsonValueKind.Array)
        {
            foreach (var tc in tcs.EnumerateArray())
            {
                int idx = tc.TryGetProperty("index", out var ix) ? ix.GetInt32() : 0;
                if (!tcMap.TryGetValue(idx, out var cur))
                {
                    cur = new Dictionary<string, object?>
                    {
                        ["id"] = $"call_{idx}",
                        ["type"] = "function",
                        ["function"] = new Dictionary<string, object?> { ["name"] = "", ["arguments"] = "" }
                    };
                    tcMap[idx] = cur;
                }
                if (tc.TryGetProperty("id", out var idEl) && idEl.GetString() is { Length: > 0 } idS) cur["id"] = idS;
                if (tc.TryGetProperty("function", out var fnEl))
                {
                    var curFn = (Dictionary<string, object?>)cur["function"]!;
                    if (fnEl.TryGetProperty("name", out var nm) && nm.GetString() is { } ns) curFn["name"] = (curFn["name"]?.ToString() ?? "") + ns;
                    if (fnEl.TryGetProperty("arguments", out var ag) && ag.GetString() is { } asStr) curFn["arguments"] = (curFn["arguments"]?.ToString() ?? "") + asStr;
                }
            }
        }
    }
    return (contentSb.ToString(), tcMap.Values.ToList());
}

async Task<string> ExecuteToolAsync(ToolSpec tool, JsonElement toolArgs, Dictionary<string, string> extraHdrs, string idemKey, CancellationToken ct)
{
    string storeKey = tool.Effect == "write" ? $"{tool.Transport}::{tool.Name}::{idemKey}" : "";
    if (!string.IsNullOrEmpty(storeKey) && idemCache.TryGetValue(storeKey, out var cached)) return cached;

    var uri = tool.Endpoint.StartsWith('/') ? new Uri(new Uri(boundOrigin), tool.Endpoint) : new Uri(tool.Endpoint);
    if (uri.Scheme is not ("http" or "https")) throw new Exception("SSRF blocked: scheme");
    string targetOrigin = $"{uri.Scheme}://{uri.Authority}";
    var allowSet = new HashSet<string> { boundOrigin };
    bool allowAll = false;
    foreach (var o in allowedOrigins)
    {
        if (o == "*") allowAll = true;
        else { var u = new Uri(o); allowSet.Add($"{u.Scheme}://{u.Authority}"); }
    }
    if (!allowAll && !allowSet.Contains(targetOrigin)) throw new Exception($"SSRF blocked: {targetOrigin}");

    if (tool.Transport == "mcp")
    {
        string remoteName = string.IsNullOrEmpty(tool.McpTool) ? tool.Name : tool.McpTool;
        var rpcParams = new Dictionary<string, object?> { ["name"] = remoteName, ["arguments"] = toolArgs };
        if (tool.Effect == "write" && !string.IsNullOrEmpty(idemKey))
            rpcParams["_meta"] = new Dictionary<string, string> { ["idempotencyKey"] = idemKey };
        var rpc = new Dictionary<string, object?> { ["jsonrpc"] = "2.0", ["id"] = 1, ["method"] = "tools/call", ["params"] = rpcParams };
        using var req = new HttpRequestMessage(HttpMethod.Post, uri);
        req.Headers.Add("MCP-Protocol-Version", "2025-03-26");
        foreach (var (k, v) in extraHdrs) req.Headers.TryAddWithoutValidation(k, v);
        if (tool.Effect == "write" && !string.IsNullOrEmpty(idemKey)) req.Headers.TryAddWithoutValidation("X-Idempotency-Key", idemKey);
        req.Content = new StringContent(JsonSerializer.Serialize(rpc, jsonOpts), Encoding.UTF8, "application/json");
        using var resp = await httpClient.SendAsync(req, ct);
        var raw = await resp.Content.ReadAsStringAsync(ct);
        if (!resp.IsSuccessStatusCode) throw new Exception($"MCP HTTP {(int)resp.StatusCode}");
        using var rdoc = JsonDocument.Parse(raw);
        if (rdoc.RootElement.TryGetProperty("error", out _)) throw new Exception("MCP JSON-RPC error");
        var resJson = rdoc.RootElement.GetProperty("result").TryGetProperty("structuredContent", out var sc) ? sc.GetRawText() : "{\"ok\":true}";
        if (!string.IsNullOrEmpty(storeKey)) idemCache[storeKey] = resJson;
        return resJson;
    }

    var method = new HttpMethod(tool.Method.ToUpperInvariant());
    using var hreq = new HttpRequestMessage(method, uri);
    foreach (var (k, v) in extraHdrs) hreq.Headers.TryAddWithoutValidation(k, v);
    if (tool.Effect == "write" && !string.IsNullOrEmpty(idemKey)) hreq.Headers.TryAddWithoutValidation("X-Idempotency-Key", idemKey);
    if (method != HttpMethod.Get && method != HttpMethod.Delete)
        hreq.Content = new StringContent(toolArgs.GetRawText(), Encoding.UTF8, "application/json");
    using var hresp = await httpClient.SendAsync(hreq, ct);
    var hraw = await hresp.Content.ReadAsStringAsync(ct);
    if (!hresp.IsSuccessStatusCode) throw new Exception($"HTTP tool {(int)hresp.StatusCode}");
    if (!string.IsNullOrEmpty(storeKey)) idemCache[storeKey] = hraw;
    return string.IsNullOrWhiteSpace(hraw) ? "{\"ok\":true}" : hraw;
}

Console.WriteLine($"dvcr-net (RFC-0001 v0.4) listening -> {boundOrigin} (auth={authMode})");
await app.RunAsync();

sealed record PendingApproval(
    string CallId,
    string Tool,
    string ArgsHash,
    string Actor,
    long ExpiresAt,
    TaskCompletionSource<(string, string, bool)> Tcs
);
