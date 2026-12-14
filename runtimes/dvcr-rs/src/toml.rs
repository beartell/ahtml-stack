use crate::dlp::DlpPolicy;
use crate::json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub transport: String,
    pub endpoint: String,
    #[allow(dead_code)]
    pub method: String,
    pub mcp_tool: String,
    pub effect: String,
    pub parameters: Value,
}

#[derive(Debug, Clone)]
pub struct Procedure {
    pub id: String,
    pub version: String,
    pub model: String,
    pub temperature: f64,
    pub max_tokens: i64,
    pub timeout_ms: u64,
    pub max_tool_hops: usize,
    pub instruction: String,
    pub allowed_templates: Vec<String>,
    pub slots: BTreeMap<String, String>,
    pub dlp: DlpPolicy,
    pub tools: Vec<ToolSpec>,
}

struct RawTool {
    fields: BTreeMap<String, String>,
    params: BTreeMap<String, String>,
    required: Vec<String>,
}

pub fn load_dir(dir: &Path, default_model: &str) -> Result<BTreeMap<String, Procedure>, String> {
    let mut map = BTreeMap::new();
    let entries = fs::read_dir(dir).map_err(|e| format!("read_dir {:?}: {}", dir, e))?;
    for ent in entries.flatten() {
        let p = ent.path();
        if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("cproc") {
            if let Ok(raw) = fs::read_to_string(&p) {
                if let Ok(proc) = parse(&raw, default_model) {
                    map.insert(proc.id.clone(), proc);
                }
            }
        }
    }
    Ok(map)
}

pub fn parse(input: &str, default_model: &str) -> Result<Procedure, String> {
    let mut proc = Procedure {
        id: String::new(),
        version: "0.1".into(),
        model: default_model.to_string(),
        temperature: 0.2,
        max_tokens: 1024,
        timeout_ms: 30000,
        max_tool_hops: 3,
        instruction: String::new(),
        allowed_templates: Vec::new(),
        slots: BTreeMap::new(),
        dlp: DlpPolicy::default(),
        tools: Vec::new(),
    };

    let mut raw_tools: Vec<RawTool> = Vec::new();
    let mut section = String::new();
    let normalized = input.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i].trim();
        i += 1;
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with("[[") && line.ends_with("]]") {
            section = line[2..line.len() - 2].trim().to_string();
            if section == "tools" {
                raw_tools.push(RawTool {
                    fields: BTreeMap::new(),
                    params: BTreeMap::new(),
                    required: Vec::new(),
                });
            }
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        let Some(eq) = line.find('=') else { continue; };
        let key = line[..eq].trim();
        let val_part = line[eq + 1..].trim();

        let str_val = if val_part.starts_with("\"\"\"") || val_part.starts_with("'''") {
            let delim = &val_part[..3];
            let rest = &val_part[3..];
            let mut sb = String::new();
            if let Some(end_idx) = rest.find(delim) {
                sb.push_str(&rest[..end_idx]);
            } else {
                if !rest.is_empty() {
                    sb.push_str(rest);
                    sb.push('\n');
                }
                while i < lines.len() {
                    let next = lines[i];
                    i += 1;
                    if let Some(idx) = next.find(delim) {
                        sb.push_str(&next[..idx]);
                        break;
                    }
                    sb.push_str(next);
                    sb.push('\n');
                }
            }
            Some(sb.trim().to_string())
        } else {
            None
        };

        let cleaned = strip_comment(val_part);
        match section.as_str() {
            "procedure" => {
                if key == "id" { proc.id = str_val.unwrap_or_else(|| unquote(&cleaned)); }
                else if key == "version" { proc.version = str_val.unwrap_or_else(|| unquote(&cleaned)); }
            }
            "model" => {
                if (key == "name" || key == "model") && !unquote(&cleaned).is_empty() {
                    proc.model = unquote(&cleaned);
                } else if key == "temperature" {
                    if let Ok(f) = cleaned.parse::<f64>() { proc.temperature = f; }
                } else if key == "max_tokens" {
                    if let Ok(n) = cleaned.parse::<i64>() { proc.max_tokens = n; }
                } else if key == "timeout_ms" {
                    if let Ok(n) = cleaned.parse::<u64>() { proc.timeout_ms = n; }
                } else if key == "max_tool_hops" {
                    if let Ok(n) = cleaned.parse::<usize>() { proc.max_tool_hops = n; }
                }
            }
            "system" => {
                if key == "instruction" {
                    proc.instruction = str_val.unwrap_or_else(|| unquote(&cleaned));
                }
            }
            "contract" => {
                if key == "allowed_templates" {
                    proc.allowed_templates = parse_str_array(&cleaned);
                } else if key == "slots" {
                    proc.slots = parse_inline_table(&cleaned);
                }
            }
            "dlp" => {
                if key == "enabled" {
                    proc.dlp.enabled = cleaned == "true";
                } else if key == "rules" {
                    proc.dlp.rules = parse_str_array(&cleaned);
                }
            }
            "tools" => {
                if let Some(rt) = raw_tools.last_mut() {
                    if key == "params" {
                        rt.params = parse_inline_table(&cleaned);
                    } else if key == "required" {
                        rt.required = parse_str_array(&cleaned);
                    } else {
                        rt.fields.insert(key.to_string(), str_val.unwrap_or_else(|| unquote(&cleaned)));
                    }
                }
            }
            _ => {}
        }
    }

    if proc.id.is_empty() { return Err("missing [procedure].id".into()); }
    if proc.allowed_templates.is_empty() { return Err("missing allowed_templates".into()); }

    for rt in raw_tools {
        let mut props = BTreeMap::new();
        for (pk, pspec) in &rt.params {
            let (ptype, pdesc) = if let Some(paren) = pspec.find('(') {
                if pspec.ends_with(')') && paren > 0 {
                    (pspec[..paren].trim(), pspec[paren + 1..pspec.len() - 1].trim())
                } else { ("string", pspec.as_str()) }
            } else { ("string", pspec.as_str()) };
            let valid_type = match ptype {
                "string" | "number" | "integer" | "boolean" => ptype,
                _ => "string",
            };
            let mut po = BTreeMap::new();
            po.insert("type".into(), Value::Str(valid_type.into()));
            po.insert("description".into(), Value::Str(pdesc.into()));
            props.insert(pk.clone(), Value::Object(po));
        }
        let req_vec: Vec<Value> = if !rt.required.is_empty() {
            rt.required.iter().map(|s| Value::Str(s.clone())).collect()
        } else {
            rt.params.keys().map(|s| Value::Str(s.clone())).collect()
        };
        let mut schema = BTreeMap::new();
        schema.insert("type".into(), Value::Str("object".into()));
        schema.insert("properties".into(), Value::Object(props));
        schema.insert("required".into(), Value::Array(req_vec));

        proc.tools.push(ToolSpec {
            name: rt.fields.get("name").cloned().unwrap_or_default(),
            description: rt.fields.get("description").cloned().unwrap_or_default(),
            transport: rt.fields.get("transport").cloned().filter(|s| !s.is_empty()).unwrap_or_else(|| "http".into()),
            endpoint: rt.fields.get("endpoint").cloned().unwrap_or_default(),
            method: rt.fields.get("method").cloned().filter(|s| !s.is_empty()).unwrap_or_else(|| "POST".into()),
            mcp_tool: rt.fields.get("mcp_tool").cloned().unwrap_or_default(),
            effect: rt.fields.get("effect").cloned().filter(|s| !s.is_empty()).unwrap_or_else(|| "read".into()),
            parameters: Value::Object(schema),
        });
    }

    Ok(proc)
}

fn strip_comment(s: &str) -> String {
    let mut in_str = false;
    let mut q = '\0';
    let mut prev_bs = false;
    for (idx, c) in s.char_indices() {
        if in_str {
            if c == '\\' && !prev_bs { prev_bs = true; continue; }
            if c == q && !prev_bs { in_str = false; }
            prev_bs = false;
            continue;
        }
        if c == '"' || c == '\'' { in_str = true; q = c; }
        else if c == '#' { return s[..idx].trim().to_string(); }
    }
    s.trim().to_string()
}

fn unquote(s: &str) -> String {
    let t = s.trim();
    if (t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\'')) {
        if t.len() >= 2 {
            return t[1..t.len() - 1].replace("\\\"", "\"").replace("\\n", "\n");
        }
    }
    t.to_string()
}

fn split_top(s: &str, sep: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_str = false;
    let mut q = '\0';
    let mut prev_bs = false;
    let mut depth = 0usize;
    let mut start = 0usize;
    for (idx, c) in s.char_indices() {
        if in_str {
            if c == '\\' && !prev_bs { prev_bs = true; continue; }
            if c == q && !prev_bs { in_str = false; }
            prev_bs = false;
            continue;
        }
        match c {
            '"' | '\'' => { in_str = true; q = c; }
            '[' | '{' => depth += 1,
            ']' | '}' => depth = depth.saturating_sub(1),
            c if c == sep && depth == 0 => {
                out.push(s[start..idx].trim().to_string());
                start = idx + c.len_utf8();
            }
            _ => {}
        }
    }
    let tail = s[start..].trim();
    if !tail.is_empty() { out.push(tail.to_string()); }
    out
}

fn parse_str_array(s: &str) -> Vec<String> {
    let t = s.trim();
    if t.starts_with('[') && t.ends_with(']') && t.len() >= 2 {
        let inner = t[1..t.len() - 1].trim();
        if inner.is_empty() { return Vec::new(); }
        return split_top(inner, ',').into_iter().map(|p| unquote(&p)).collect();
    }
    Vec::new()
}

fn parse_inline_table(s: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let t = s.trim();
    if t.starts_with('{') && t.ends_with('}') && t.len() >= 2 {
        let inner = t[1..t.len() - 1].trim();
        if inner.is_empty() { return map; }
        for pt in split_top(inner, ',') {
            if let Some(eq) = pt.find('=') {
                map.insert(pt[..eq].trim().to_string(), unquote(&pt[eq + 1..]));
            }
        }
    }
    map
}
