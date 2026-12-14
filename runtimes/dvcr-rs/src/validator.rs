use crate::json::Value;
use std::collections::BTreeMap;

pub fn validate_tool_args(args: &Value, schema: &Value) -> Result<(), Vec<String>> {
    if args.as_object().is_none() {
        return Err(vec!["args: must be a JSON object".into()]);
    }
    if schema.as_object().is_none() {
        return Ok(());
    }
    let mut errors = Vec::new();
    validate_node(args, schema, "args", &mut errors);
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

fn matches_type(val: &Value, expected: &str) -> bool {
    match expected {
        "string" => matches!(val, Value::Str(_)),
        "number" => val.as_f64().is_some(),
        "integer" => match val {
            Value::Int(_) => true,
            Value::Float(f) => f.is_finite() && f.fract() == 0.0,
            _ => false,
        },
        "boolean" => matches!(val, Value::Bool(_)),
        "array" => matches!(val, Value::Array(_)),
        "object" => matches!(val, Value::Object(_)),
        _ => true,
    }
}

fn validate_node(val: &Value, schema: &Value, path: &str, errors: &mut Vec<String>) {
    let Some(smap) = schema.as_object() else { return; };

    if let Some(expected) = smap.get("type").and_then(|v| v.as_str()) {
        if !matches_type(val, expected) {
            errors.push(format!("{}: expected type '{}'", path, expected));
            return;
        }
    }

    if let Some(enum_arr) = smap.get("enum").and_then(|v| v.as_array()) {
        let v_str = val.as_str().map(|s| s.to_string()).unwrap_or_else(|| val.to_canonical_json());
        let ok = enum_arr.iter().any(|ev| {
            ev.as_str().map(|s| s.to_string()).unwrap_or_else(|| ev.to_canonical_json()) == v_str
        });
        if !ok {
            errors.push(format!("{}: value '{}' not in enum", path, v_str));
        }
    }

    if let Some(s) = val.as_str() {
        let len = s.chars().count() as i64;
        if let Some(min_l) = smap.get("minLength").and_then(|v| v.as_i64()) {
            if len < min_l { errors.push(format!("{}: minLength {} violated", path, min_l)); }
        }
        if let Some(max_l) = smap.get("maxLength").and_then(|v| v.as_i64()) {
            if len > max_l { errors.push(format!("{}: maxLength {} violated", path, max_l)); }
        }
    }

    if let Some(f) = val.as_f64() {
        if let Some(min_v) = smap.get("minimum").and_then(|v| v.as_f64()) {
            if f < min_v { errors.push(format!("{}: minimum {} violated", path, min_v)); }
        }
        if let Some(max_v) = smap.get("maximum").and_then(|v| v.as_f64()) {
            if f > max_v { errors.push(format!("{}: maximum {} violated", path, max_v)); }
        }
    }

    if let Some(obj) = val.as_object() {
        let props = smap.get("properties").and_then(|v| v.as_object());
        if let Some(req_arr) = smap.get("required").and_then(|v| v.as_array()) {
            for r in req_arr {
                if let Some(rk) = r.as_str() {
                    let missing = match obj.get(rk) {
                        None | Some(Value::Null) => true,
                        Some(Value::Str(sv)) if sv.trim().is_empty() => props
                            .and_then(|pm| pm.get(rk))
                            .and_then(|ps| ps.get("type"))
                            .and_then(|t| t.as_str())
                            == Some("string"),
                        _ => false,
                    };
                    if missing {
                        errors.push(format!("{}.{}: required field missing", path, rk));
                    }
                }
            }
        }
        if smap.get("additionalProperties").and_then(|v| v.as_bool()) == Some(false) {
            for k in obj.keys() {
                if !props.map(|pm| pm.contains_key(k)).unwrap_or(false) {
                    errors.push(format!("{}.{}: additional property forbidden", path, k));
                }
            }
        }
        if let Some(pm) = props {
            for (k, ps) in pm {
                if let Some(v) = obj.get(k) {
                    validate_node(v, ps, &format!("{}.{}", path, k), errors);
                }
            }
        }
    }

    if let (Some(arr), Some(item_schema)) = (val.as_array(), smap.get("items")) {
        for (i, item) in arr.iter().enumerate() {
            validate_node(item, item_schema, &format!("{}[{}]", path, i), errors);
        }
    }
}

fn parse_bound(spec: &str, key: &str) -> Option<usize> {
    let needle = format!("{}=", key);
    let idx = spec.find(&needle)?;
    let rest = spec[idx + needle.len()..].trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

pub fn verify_contract(
    parsed: &Value,
    allowed_templates: &[String],
    slot_specs: &BTreeMap<String, String>,
) -> Result<(), String> {
    let tpl = parsed.get("template").and_then(|v| v.as_str()).unwrap_or("");
    if !allowed_templates.iter().any(|t| t == tpl) {
        return Err(format!("unauthorized_template:{}", tpl));
    }
    let Some(slots) = parsed.get("slots").and_then(|v| v.as_object()) else {
        return Err("missing_slots".into());
    };
    for k in slots.keys() {
        if !slot_specs.contains_key(k) {
            return Err(format!("unknown_slot:{}", k));
        }
    }
    for (name, spec) in slot_specs {
        let Some(sv) = slots.get(name).and_then(|v| v.as_str()) else {
            return Err(format!("missing_slot:{}", name));
        };
        let len = sv.trim().chars().count();
        if let Some(mn) = parse_bound(spec, "min") {
            if len < mn { return Err(format!("slot_min_length:{}", name)); }
        }
        if let Some(mx) = parse_bound(spec, "max") {
            if len > mx { return Err(format!("slot_max_length:{}", name)); }
        }
    }
    Ok(())
}
