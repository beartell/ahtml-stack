using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Dvcr.Core;

public sealed class OidcVerifier
{
    private readonly string _jwksPath;
    private readonly string _jwksUrl;
    private readonly string _issuer;
    private readonly string _audience;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(10) };

    private List<JsonElement> _cachedKeys = [];
    private DateTime _cachedAt = DateTime.MinValue;
    private readonly SemaphoreSlim _lock = new(1, 1);

    public OidcVerifier(string? jwksPath, string? jwksUrl, string? issuer, string? audience)
    {
        _jwksPath = (jwksPath ?? "").Trim();
        _jwksUrl = (jwksUrl ?? "").Trim();
        _issuer = (issuer ?? "").Trim();
        _audience = (audience ?? "").Trim();
    }

    private static byte[] Base64UrlDecode(string seg)
    {
        string s = seg.Replace('-', '+').Replace('_', '/');
        switch (s.Length % 4)
        {
            case 2: s += "=="; break;
            case 3: s += "="; break;
        }
        return Convert.FromBase64String(s);
    }

    private async Task<List<JsonElement>> LoadJwksAsync(bool force)
    {
        await _lock.WaitAsync();
        try
        {
            if (!force && _cachedKeys.Count > 0 && DateTime.UtcNow - _cachedAt < TimeSpan.FromMinutes(5))
                return _cachedKeys;

            string raw;
            if (!string.IsNullOrEmpty(_jwksPath))
                raw = await File.ReadAllTextAsync(_jwksPath);
            else if (!string.IsNullOrEmpty(_jwksUrl))
                raw = await _http.GetStringAsync(_jwksUrl);
            else
                throw new InvalidOperationException("jwks_source_not_configured");

            using var doc = JsonDocument.Parse(raw);
            var list = new List<JsonElement>();
            if (doc.RootElement.TryGetProperty("keys", out var keysEl) && keysEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var k in keysEl.EnumerateArray())
                {
                    if (k.TryGetProperty("kty", out var kty) && kty.GetString() == "RSA" &&
                        k.TryGetProperty("n", out _) && k.TryGetProperty("e", out _))
                    {
                        list.Add(k.Clone());
                    }
                }
            }
            _cachedKeys = list;
            _cachedAt = DateTime.UtcNow;
            return list;
        }
        finally { _lock.Release(); }
    }

    private static JsonElement? FindKey(List<JsonElement> keys, string kid)
    {
        if (!string.IsNullOrEmpty(kid))
        {
            foreach (var k in keys)
            {
                bool useOk = !k.TryGetProperty("use", out var u) || u.GetString() == "sig";
                if (useOk && k.TryGetProperty("kid", out var kd) && kd.GetString() == kid) return k;
            }
            return null;
        }
        var sigs = keys.Where(k => !k.TryGetProperty("use", out var u) || u.GetString() == "sig").ToList();
        return sigs.Count == 1 ? sigs[0] : null;
    }

    public async Task<(bool Ok, string Actor, string Reason)> VerifyJwtAsync(string token, long nowSec)
    {
        var parts = (token ?? "").Trim().Split('.');
        if (parts.Length != 3 || parts.Any(string.IsNullOrEmpty))
            return (false, "", "malformed_jwt");

        JsonDocument hdrDoc;
        JsonDocument payDoc;
        byte[] sigBytes;
        try
        {
            hdrDoc = JsonDocument.Parse(Base64UrlDecode(parts[0]));
            payDoc = JsonDocument.Parse(Base64UrlDecode(parts[1]));
            sigBytes = Base64UrlDecode(parts[2]);
        }
        catch { return (false, "", "malformed_jwt"); }

        using (hdrDoc)
        using (payDoc)
        {
            var hdr = hdrDoc.RootElement;
            var claims = payDoc.RootElement;

            if (!hdr.TryGetProperty("alg", out var algEl) || algEl.GetString() != "RS256")
                return (false, "", "unsupported_alg");

            string kid = hdr.TryGetProperty("kid", out var kidEl) ? kidEl.GetString() ?? "" : "";
            List<JsonElement> keys;
            try { keys = await LoadJwksAsync(false); }
            catch (Exception ex) { return (false, "", ex.Message); }

            var match = FindKey(keys, kid);
            if (match is null && !string.IsNullOrEmpty(_jwksUrl))
            {
                keys = await LoadJwksAsync(true);
                match = FindKey(keys, kid);
            }
            if (match is null) return (false, "", "unknown_signing_key");

            using var rsa = RSA.Create();
            try
            {
                rsa.ImportParameters(new RSAParameters
                {
                    Modulus = Base64UrlDecode(match.Value.GetProperty("n").GetString()!),
                    Exponent = Base64UrlDecode(match.Value.GetProperty("e").GetString()!)
                });
                var signingInput = Encoding.ASCII.GetBytes($"{parts[0]}.{parts[1]}");
                if (!rsa.VerifyData(signingInput, sigBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
                    return (false, "", "invalid_jwt_signature");
            }
            catch { return (false, "", "invalid_jwt_signature"); }

            if (!claims.TryGetProperty("exp", out var expEl) || !expEl.TryGetInt64(out long exp))
                return (false, "", "missing_exp_claim");
            if (nowSec > exp + 5) return (false, "", "token_expired");

            if (claims.TryGetProperty("nbf", out var nbfEl))
            {
                if (!nbfEl.TryGetInt64(out long nbf)) return (false, "", "invalid_nbf_claim");
                if (nowSec + 5 < nbf) return (false, "", "token_not_active");
            }

            if (!string.IsNullOrEmpty(_issuer) &&
                (!claims.TryGetProperty("iss", out var issEl) || issEl.GetString() != _issuer))
                return (false, "", "invalid_issuer");

            if (!string.IsNullOrEmpty(_audience))
            {
                bool audOk = false;
                if (claims.TryGetProperty("aud", out var audEl))
                {
                    if (audEl.ValueKind == JsonValueKind.String) audOk = audEl.GetString() == _audience;
                    else if (audEl.ValueKind == JsonValueKind.Array)
                        audOk = audEl.EnumerateArray().Any(a => a.GetString() == _audience);
                }
                if (!audOk) return (false, "", "invalid_audience");
            }

            string actor = "";
            foreach (var f in new[] { "preferred_username", "email", "sub" })
            {
                if (claims.TryGetProperty(f, out var fEl) && fEl.ValueKind == JsonValueKind.String)
                {
                    var s = new string((fEl.GetString() ?? "").Where(c => c >= 0x20 && c != 0x7f).ToArray()).Trim();
                    if (!string.IsNullOrEmpty(s)) { actor = s.Length > 120 ? s[..120] : s; break; }
                }
            }
            if (string.IsNullOrEmpty(actor)) return (false, "", "missing_subject");
            return (true, actor, "");
        }
    }

    public Task<(bool Ok, string Actor, string Reason)> AuthenticateHeaderAsync(string? authHeader)
    {
        var s = (authHeader ?? "").Trim();
        if (s.Length < 8 || !s.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            return Task.FromResult((false, "", "missing_bearer_token"));
        return VerifyJwtAsync(s[7..].Trim(), DateTimeOffset.UtcNow.ToUnixTimeSeconds());
    }
}
