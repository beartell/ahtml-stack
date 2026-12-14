using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Dvcr.Core;

public record DlpPolicy(bool Enabled, List<string> Rules);

public static partial class DlpEngine
{
    public static readonly List<string> DefaultRules = ["secret_token", "credit_card", "tr_tckn"];

    private static readonly Regex ReJwt = new(@"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b", RegexOptions.Compiled);
    private static readonly Regex ReBearer = new(@"\bBearer\s+[A-Za-z0-9._~+/=-]{12,}", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex ReApiKey = new(@"\b(?:sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,})\b", RegexOptions.Compiled);
    private static readonly Regex ReIban = new(@"\bTR(?:\s*\d){24}\b", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex ReCard = new(@"(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)", RegexOptions.Compiled);
    private static readonly Regex ReTckn = new(@"(?<!\d)([1-9]\d{10})(?!\d)", RegexOptions.Compiled);
    private static readonly Regex RePrivIp = new(
        @"\b(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)" +
        @"|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)" +
        @"|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b",
        RegexOptions.Compiled);

    public static bool IsValidTckn(string digits)
    {
        if (digits.Length != 11 || digits[0] == '0') return false;
        int[] d = new int[11];
        for (int i = 0; i < 11; i++)
        {
            if (digits[i] < '0' || digits[i] > '9') return false;
            d[i] = digits[i] - '0';
        }
        int odd = d[0] + d[2] + d[4] + d[6] + d[8];
        int even = d[1] + d[3] + d[5] + d[7];
        int d10 = ((odd * 7 - even) % 10 + 10) % 10;
        if (d[9] != d10) return false;
        int sum10 = 0;
        for (int i = 0; i < 10; i++) sum10 += d[i];
        return d[10] == sum10 % 10;
    }

    public static bool IsValidLuhn(string raw)
    {
        var digits = new List<int>(20);
        foreach (char c in raw)
        {
            if (c >= '0' && c <= '9') digits.Add(c - '0');
        }
        if (digits.Count < 13 || digits.Count > 19) return false;
        int sum = 0;
        bool dbl = false;
        for (int i = digits.Count - 1; i >= 0; i--)
        {
            int n = digits[i];
            if (dbl) { n *= 2; if (n > 9) n -= 9; }
            sum += n;
            dbl = !dbl;
        }
        return sum % 10 == 0;
    }

    private static void Inc(Dictionary<string, int> hits, string rule)
    {
        hits[rule] = hits.TryGetValue(rule, out int v) ? v + 1 : 1;
    }

    private static string RedactString(string input, HashSet<string> rules, Dictionary<string, int> hits)
    {
        string outStr = input;
        if (rules.Contains("secret_token"))
        {
            outStr = ReJwt.Replace(outStr, _ => { Inc(hits, "secret_token"); return "[REDACTED:SECRET]"; });
            outStr = ReBearer.Replace(outStr, _ => { Inc(hits, "secret_token"); return "[REDACTED:SECRET]"; });
            outStr = ReApiKey.Replace(outStr, _ => { Inc(hits, "secret_token"); return "[REDACTED:SECRET]"; });
        }
        if (rules.Contains("iban"))
        {
            outStr = ReIban.Replace(outStr, _ => { Inc(hits, "iban"); return "[REDACTED:IBAN]"; });
        }
        if (rules.Contains("credit_card"))
        {
            outStr = ReCard.Replace(outStr, m =>
            {
                if (IsValidLuhn(m.Value)) { Inc(hits, "credit_card"); return "[REDACTED:CARD]"; }
                return m.Value;
            });
        }
        if (rules.Contains("tr_tckn"))
        {
            outStr = ReTckn.Replace(outStr, m =>
            {
                if (IsValidTckn(m.Groups[1].Value)) { Inc(hits, "tr_tckn"); return "[REDACTED:TCKN]"; }
                return m.Value;
            });
        }
        if (rules.Contains("private_ip"))
        {
            outStr = RePrivIp.Replace(outStr, _ => { Inc(hits, "private_ip"); return "[REDACTED:PRIVATE_IP]"; });
        }
        return outStr;
    }

    public static (JsonNode? Redacted, Dictionary<string, int> Hits) RedactPayload(JsonNode? node, DlpPolicy? policy)
    {
        var hits = new Dictionary<string, int>();
        if (policy != null && !policy.Enabled) return (node?.DeepClone(), hits);
        var list = (policy != null && policy.Rules.Count > 0) ? policy.Rules : DefaultRules;
        var ruleSet = new HashSet<string>(list);
        return (Walk(node, ruleSet, hits), hits);
    }

    private static JsonNode? Walk(JsonNode? node, HashSet<string> rules, Dictionary<string, int> hits)
    {
        if (node is null) return null;
        if (node is JsonValue jv && jv.TryGetValue<string>(out var str))
            return JsonValue.Create(RedactString(str, rules, hits));
        if (node is JsonArray arr)
        {
            var cp = new JsonArray();
            foreach (var item in arr) cp.Add(Walk(item, rules, hits));
            return cp;
        }
        if (node is JsonObject obj)
        {
            var cp = new JsonObject();
            foreach (var kv in obj) cp[kv.Key] = Walk(kv.Value, rules, hits);
            return cp;
        }
        return node.DeepClone();
    }
}
