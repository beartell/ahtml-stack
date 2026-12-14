using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Dvcr.Core;

public record ApprovalContext(
    string TxId,
    string CallId,
    string Tool,
    string ArgsHash,
    string Actor,
    long ExpiresAt
);

public record VerifyResult(bool Ok, string Reason);

public static class CryptoHelper
{
    private static readonly JsonSerializerOptions NoEscapeOpts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static string CanonicalJson(JsonElement el)
    {
        switch (el.ValueKind)
        {
            case JsonValueKind.Null:
            case JsonValueKind.Undefined:
                return "null";
            case JsonValueKind.True:
                return "true";
            case JsonValueKind.False:
                return "false";
            case JsonValueKind.Number:
                return el.GetRawText();
            case JsonValueKind.String:
                return JsonSerializer.Serialize(el.GetString(), NoEscapeOpts);
            case JsonValueKind.Array:
                return "[" + string.Join(",", el.EnumerateArray().Select(CanonicalJson)) + "]";
            case JsonValueKind.Object:
                var props = el.EnumerateObject()
                    .OrderBy(p => p.Name, StringComparer.Ordinal)
                    .Select(p => $"{JsonSerializer.Serialize(p.Name, NoEscapeOpts)}:{CanonicalJson(p.Value)}");
                return "{" + string.Join(",", props) + "}";
            default:
                return "null";
        }
    }

    public static string CanonicalJsonFromObject(object? obj)
    {
        if (obj is JsonElement je) return CanonicalJson(je);
        var json = JsonSerializer.Serialize(obj ?? new { }, NoEscapeOpts);
        using var doc = JsonDocument.Parse(json);
        return CanonicalJson(doc.RootElement);
    }

    public static string Sha256Hex(string input)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(input));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    public static string HashArgs(JsonElement args) => Sha256Hex(CanonicalJson(args));

    public static string SignApproval(ApprovalContext ctx, string secret)
    {
        var actor = string.IsNullOrEmpty(ctx.Actor) ? "anonymous" : ctx.Actor;
        var payload = new Dictionary<string, object>
        {
            ["actor"] = actor,
            ["argsHash"] = ctx.ArgsHash ?? "",
            ["callId"] = ctx.CallId ?? "",
            ["expiresAt"] = ctx.ExpiresAt,
            ["tool"] = ctx.Tool ?? "",
            ["txId"] = ctx.TxId ?? ""
        };
        var msg = CanonicalJsonFromObject(payload);
        var mac = HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(msg));
        return Convert.ToHexString(mac).ToLowerInvariant();
    }

    public static VerifyResult VerifyApproval(string? token, ApprovalContext ctx, string secret, long nowMs)
    {
        if (string.IsNullOrEmpty(token) || string.IsNullOrEmpty(secret))
            return new VerifyResult(false, "missing_approval_token");
        if (ctx.ExpiresAt <= 0 || nowMs > ctx.ExpiresAt)
            return new VerifyResult(false, "approval_token_expired");
        var expected = SignApproval(ctx, secret);
        var a = Encoding.UTF8.GetBytes(token);
        var b = Encoding.UTF8.GetBytes(expected);
        if (a.Length != b.Length || !CryptographicOperations.FixedTimeEquals(a, b))
            return new VerifyResult(false, "invalid_approval_signature");
        return new VerifyResult(true, "");
    }

    public static string ResolveSecret()
    {
        var env = Environment.GetEnvironmentVariable("APPROVAL_HMAC_SECRET")?.Trim();
        if (!string.IsNullOrEmpty(env)) return env;
        return Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
    }
}
