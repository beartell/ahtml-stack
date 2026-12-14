using System.Text.Json;
using System.Text.RegularExpressions;

namespace Dvcr.Core;

public static class SchemaValidator
{
    private static readonly Regex ReMin = new(@"min\s*=\s*(\d+)", RegexOptions.Compiled);
    private static readonly Regex ReMax = new(@"max\s*=\s*(\d+)", RegexOptions.Compiled);

    public static (bool Ok, List<string> Errors) ValidateToolArgs(JsonElement args, JsonElement schema)
    {
        if (args.ValueKind != JsonValueKind.Object)
            return (false, ["args: must be a JSON object"]);
        if (schema.ValueKind != JsonValueKind.Object)
            return (true, []);
        var errs = new List<string>();
        ValidateNode(args, schema, "args", errs);
        return (errs.Count == 0, errs);
    }

    private static bool MatchesType(JsonElement val, string expected) => expected switch
    {
        "string" => val.ValueKind == JsonValueKind.String,
        "number" => val.ValueKind == JsonValueKind.Number,
        "integer" => val.ValueKind == JsonValueKind.Number && val.TryGetDouble(out var d) && Math.Truncate(d) == d,
        "boolean" => val.ValueKind is JsonValueKind.True or JsonValueKind.False,
        "array" => val.ValueKind == JsonValueKind.Array,
        "object" => val.ValueKind == JsonValueKind.Object,
        _ => true
    };

    private static void ValidateNode(JsonElement val, JsonElement schema, string path, List<string> errs)
    {
        if (schema.TryGetProperty("type", out var tEl) && tEl.ValueKind == JsonValueKind.String)
        {
            var expected = tEl.GetString()!;
            if (!MatchesType(val, expected))
            {
                errs.Add($"{path}: expected type '{expected}'");
                return;
            }
        }

        if (schema.TryGetProperty("enum", out var enumEl) && enumEl.ValueKind == JsonValueKind.Array)
        {
            string valStr = val.ValueKind == JsonValueKind.String ? val.GetString()! : val.GetRawText();
            bool found = enumEl.EnumerateArray().Any(e =>
                (e.ValueKind == JsonValueKind.String ? e.GetString() : e.GetRawText()) == valStr);
            if (!found) errs.Add($"{path}: value '{valStr}' not in enum");
        }

        if (val.ValueKind == JsonValueKind.String)
        {
            var s = val.GetString() ?? "";
            int len = s.EnumerateRunes().Count();
            if (schema.TryGetProperty("minLength", out var minL) && minL.TryGetInt32(out int ml) && len < ml)
                errs.Add($"{path}: minLength {ml} violated");
            if (schema.TryGetProperty("maxLength", out var maxL) && maxL.TryGetInt32(out int xl) && len > xl)
                errs.Add($"{path}: maxLength {xl} violated");
        }

        if (val.ValueKind == JsonValueKind.Number && val.TryGetDouble(out var num))
        {
            if (schema.TryGetProperty("minimum", out var minV) && minV.TryGetDouble(out var mn) && num < mn)
                errs.Add($"{path}: minimum {mn} violated");
            if (schema.TryGetProperty("maximum", out var maxV) && maxV.TryGetDouble(out var mx) && num > mx)
                errs.Add($"{path}: maximum {mx} violated");
        }

        if (val.ValueKind == JsonValueKind.Object)
        {
            bool hasProps = schema.TryGetProperty("properties", out var propsEl) && propsEl.ValueKind == JsonValueKind.Object;
            if (schema.TryGetProperty("required", out var reqEl) && reqEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var r in reqEl.EnumerateArray())
                {
                    var reqKey = r.GetString() ?? "";
                    bool exists = val.TryGetProperty(reqKey, out var propVal);
                    bool missing = !exists || propVal.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined;
                    if (!missing && propVal.ValueKind == JsonValueKind.String && string.IsNullOrWhiteSpace(propVal.GetString()))
                    {
                        if (hasProps && propsEl.TryGetProperty(reqKey, out var ps) &&
                            ps.TryGetProperty("type", out var pt) && pt.GetString() == "string")
                            missing = true;
                    }
                    if (missing) errs.Add($"{path}.{reqKey}: required field missing");
                }
            }

            if (schema.TryGetProperty("additionalProperties", out var addEl) && addEl.ValueKind == JsonValueKind.False)
            {
                foreach (var prop in val.EnumerateObject())
                {
                    if (!hasProps || !propsEl.TryGetProperty(prop.Name, out _))
                        errs.Add($"{path}.{prop.Name}: additional property forbidden");
                }
            }

            if (hasProps)
            {
                foreach (var propDef in propsEl.EnumerateObject())
                {
                    if (val.TryGetProperty(propDef.Name, out var propVal) && propVal.ValueKind != JsonValueKind.Undefined)
                        ValidateNode(propVal, propDef.Value, $"{path}.{propDef.Name}", errs);
                }
            }
        }

        if (val.ValueKind == JsonValueKind.Array && schema.TryGetProperty("items", out var itemSchema))
        {
            int idx = 0;
            foreach (var item in val.EnumerateArray())
                ValidateNode(item, itemSchema, $"{path}[{idx++}]", errs);
        }
    }

    public static (bool Ok, string Reason) VerifyContract(JsonElement parsed, List<string> allowedTemplates, Dictionary<string, string> slotSpecs)
    {
        if (parsed.ValueKind != JsonValueKind.Object) return (false, "invalid_json");
        var tpl = parsed.TryGetProperty("template", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() ?? "" : "";
        if (!allowedTemplates.Contains(tpl)) return (false, $"unauthorized_template:{tpl}");
        if (!parsed.TryGetProperty("slots", out var slotsEl) || slotsEl.ValueKind != JsonValueKind.Object)
            return (false, "missing_slots");

        foreach (var prop in slotsEl.EnumerateObject())
            if (!slotSpecs.ContainsKey(prop.Name)) return (false, $"unknown_slot:{prop.Name}");

        foreach (var (name, spec) in slotSpecs)
        {
            if (!slotsEl.TryGetProperty(name, out var sEl) || sEl.ValueKind != JsonValueKind.String)
                return (false, $"missing_slot:{name}");
            var text = (sEl.GetString() ?? "").Trim();
            int len = text.EnumerateRunes().Count();
            var mMin = ReMin.Match(spec);
            if (mMin.Success && len < int.Parse(mMin.Groups[1].Value)) return (false, $"slot_min_length:{name}");
            var mMax = ReMax.Match(spec);
            if (mMax.Success && len > int.Parse(mMax.Groups[1].Value)) return (false, $"slot_max_length:{name}");
        }
        return (true, "");
    }
}
