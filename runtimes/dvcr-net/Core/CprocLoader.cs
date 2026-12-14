using System.Globalization;
using System.Text;
using System.Text.Json;

namespace Dvcr.Core;

public sealed class ToolSpec
{
    public string Name { get; set; } = "";
    public string Description { get; set; } = "";
    public string Transport { get; set; } = "http";
    public string Endpoint { get; set; } = "";
    public string Method { get; set; } = "POST";
    public string McpTool { get; set; } = "";
    public string Effect { get; set; } = "read";
    public JsonElement Parameters { get; set; }
}

public sealed class Procedure
{
    public string Id { get; set; } = "";
    public string Version { get; set; } = "0.1";
    public string Mode { get; set; } = "structured-slot";
    public string ModelProfile { get; set; } = "local-default";
    public string Model { get; set; } = "local-model";
    public double Temperature { get; set; } = 0.2;
    public int MaxTokens { get; set; } = 1024;
    public int TimeoutMs { get; set; } = 30000;
    public int MaxToolHops { get; set; } = 3;
    public string Instruction { get; set; } = "";
    public List<string> AllowedTemplates { get; set; } = [];
    public Dictionary<string, string> Slots { get; set; } = [];
    public DlpPolicy Dlp { get; set; } = new(true, DlpEngine.DefaultRules);
    public List<ToolSpec> Tools { get; set; } = [];
}

public static class CprocLoader
{
    private sealed class RawTool
    {
        public Dictionary<string, object?> Fields { get; } = [];
        public Dictionary<string, string> Params { get; set; } = [];
        public List<string> Required { get; set; } = [];
    }

    public static Dictionary<string, Procedure> LoadDir(string dir, string defaultModel)
    {
        var map = new Dictionary<string, Procedure>();
        if (!Directory.Exists(dir)) return map;
        foreach (var file in Directory.GetFiles(dir, "*.cproc"))
        {
            try
            {
                var p = Parse(File.ReadAllText(file), defaultModel);
                map[p.Id] = p;
            }
            catch { }
        }
        return map;
    }

    public static Procedure Parse(string input, string defaultModel)
    {
        var p = new Procedure { Model = defaultModel };
        var rawTools = new List<RawTool>();
        RawTool? curTool = null;
        string section = "";
        bool dlpEnabled = true;
        var dlpRules = new List<string>(DlpEngine.DefaultRules);

        var lines = input.Replace("\r\n", "\n").Split('\n');
        for (int i = 0; i < lines.Length; i++)
        {
            var line = lines[i].Trim();
            if (line.Length == 0 || line.StartsWith('#')) continue;

            if (line.StartsWith("[[") && line.EndsWith("]]"))
            {
                section = line[2..^2].Trim();
                if (section == "tools") { curTool = new RawTool(); rawTools.Add(curTool); }
                continue;
            }
            if (line.StartsWith('[') && line.EndsWith(']'))
            {
                section = line[1..^1].Trim();
                curTool = null;
                continue;
            }

            int eq = line.IndexOf('=');
            if (eq <= 0) continue;
            string key = line[..eq].Trim();
            string valPart = line[(eq + 1)..].Trim();

            object? val;
            if (valPart.StartsWith("\"\"\"") || valPart.StartsWith("'''"))
            {
                string delim = valPart[..3];
                string rest = valPart[3..];
                var sb = new StringBuilder();
                int endIdx = rest.IndexOf(delim, StringComparison.Ordinal);
                if (endIdx >= 0) sb.Append(rest[..endIdx]);
                else
                {
                    if (rest.Length > 0) sb.Append(rest).Append('\n');
                    while (i + 1 < lines.Length)
                    {
                        i++;
                        var next = lines[i];
                        int idx = next.IndexOf(delim, StringComparison.Ordinal);
                        if (idx >= 0) { sb.Append(next[..idx]); break; }
                        sb.Append(next).Append('\n');
                    }
                }
                val = sb.ToString().Trim();
            }
            else
            {
                val = ParseVal(StripComment(valPart));
            }

            switch (section)
            {
                case "procedure":
                    if (key == "id") p.Id = val?.ToString() ?? "";
                    else if (key == "version") p.Version = val?.ToString() ?? "0.1";
                    else if (key == "mode") p.Mode = val?.ToString() ?? "structured-slot";
                    break;
                case "model":
                    if (key == "profile") p.ModelProfile = val?.ToString() ?? "local-default";
                    else if ((key is "name" or "model") && !string.IsNullOrEmpty(val?.ToString())) p.Model = val!.ToString()!;
                    else if (key == "temperature" && val is double td) p.Temperature = td;
                    else if (key == "max_tokens" && val is double mt) p.MaxTokens = (int)mt;
                    else if (key == "timeout_ms" && val is double tm) p.TimeoutMs = (int)tm;
                    else if (key == "max_tool_hops" && val is double mh) p.MaxToolHops = (int)mh;
                    break;
                case "system":
                    if (key == "instruction") p.Instruction = val?.ToString() ?? "";
                    break;
                case "contract":
                    if (key == "allowed_templates" && val is List<string> at) p.AllowedTemplates = at;
                    else if (key == "slots" && val is Dictionary<string, string> sm) p.Slots = sm;
                    break;
                case "dlp":
                    if (key == "enabled" && val is bool b) dlpEnabled = b;
                    else if (key == "rules" && val is List<string> rl) dlpRules = rl;
                    break;
                case "tools":
                    if (curTool != null)
                    {
                        if (key == "params" && val is Dictionary<string, string> pm) curTool.Params = pm;
                        else if (key == "required" && val is List<string> rq) curTool.Required = rq;
                        else curTool.Fields[key] = val;
                    }
                    break;
            }
        }

        p.Dlp = new DlpPolicy(dlpEnabled, dlpRules);
        if (string.IsNullOrEmpty(p.Id)) throw new InvalidOperationException("missing [procedure].id");
        if (p.AllowedTemplates.Count == 0) throw new InvalidOperationException("missing allowed_templates");

        foreach (var rt in rawTools)
        {
            var props = new Dictionary<string, object>();
            foreach (var (pk, pspec) in rt.Params)
            {
                string ptype = "string";
                string pdesc = pspec;
                int paren = pspec.IndexOf('(');
                if (paren > 0 && pspec.EndsWith(')'))
                {
                    ptype = pspec[..paren].Trim();
                    pdesc = pspec[(paren + 1)..^1].Trim();
                }
                if (ptype is not ("string" or "number" or "integer" or "boolean")) ptype = "string";
                props[pk] = new Dictionary<string, object> { ["type"] = ptype, ["description"] = pdesc };
            }
            var req = rt.Required.Count > 0 ? rt.Required : rt.Params.Keys.ToList();
            var schemaObj = new Dictionary<string, object>
            {
                ["type"] = "object",
                ["properties"] = props,
                ["required"] = req
            };
            using var doc = JsonDocument.Parse(JsonSerializer.Serialize(schemaObj));
            p.Tools.Add(new ToolSpec
            {
                Name = Str(rt.Fields, "name", ""),
                Description = Str(rt.Fields, "description", ""),
                Transport = Str(rt.Fields, "transport", "http"),
                Endpoint = Str(rt.Fields, "endpoint", ""),
                Method = Str(rt.Fields, "method", "POST"),
                McpTool = Str(rt.Fields, "mcp_tool", ""),
                Effect = Str(rt.Fields, "effect", "read"),
                Parameters = doc.RootElement.Clone()
            });
        }
        return p;
    }

    private static string Str(Dictionary<string, object?> d, string k, string def) =>
        d.TryGetValue(k, out var v) && !string.IsNullOrWhiteSpace(v?.ToString()) ? v!.ToString()!.Trim() : def;

    private static string StripComment(string s)
    {
        bool inStr = false;
        char q = '\0';
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (inStr) { if (c == '\\' && i + 1 < s.Length) { i++; continue; } if (c == q) inStr = false; continue; }
            if (c is '"' or '\'') { inStr = true; q = c; continue; }
            if (c == '#') return s[..i].Trim();
        }
        return s.Trim();
    }

    private static object? ParseVal(string s)
    {
        s = s.Trim();
        if (s.Length == 0) return "";
        if (s == "true") return true;
        if (s == "false") return false;
        if ((s.StartsWith('"') && s.EndsWith('"')) || (s.StartsWith('\'') && s.EndsWith('\'')))
            return s[1..^1].Replace("\\\"", "\"").Replace("\\n", "\n");
        if (s.StartsWith('[') && s.EndsWith(']'))
        {
            var inner = s[1..^1].Trim();
            var list = new List<string>();
            if (inner.Length > 0)
                foreach (var pt in SplitTop(inner, ',')) list.Add(ParseVal(pt)?.ToString() ?? "");
            return list;
        }
        if (s.StartsWith('{') && s.EndsWith('}'))
        {
            var inner = s[1..^1].Trim();
            var dict = new Dictionary<string, string>();
            if (inner.Length > 0)
                foreach (var pt in SplitTop(inner, ','))
                {
                    int eq = pt.IndexOf('=');
                    if (eq > 0) dict[pt[..eq].Trim()] = ParseVal(pt[(eq + 1)..])?.ToString() ?? "";
                }
            return dict;
        }
        if (double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var d)) return d;
        return s;
    }

    private static List<string> SplitTop(string s, char sep)
    {
        var list = new List<string>();
        bool inStr = false;
        char q = '\0';
        int depth = 0, start = 0;
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (inStr) { if (c == '\\' && i + 1 < s.Length) { i++; continue; } if (c == q) inStr = false; continue; }
            if (c is '"' or '\'') { inStr = true; q = c; }
            else if (c is '[' or '{') depth++;
            else if (c is ']' or '}') depth--;
            else if (c == sep && depth == 0) { list.Add(s[start..i].Trim()); start = i + 1; }
        }
        var tail = s[start..].Trim();
        if (tail.Length > 0) list.Add(tail);
        return list;
    }
}
