mod crypto;
mod dlp;
mod json;
mod oidc;
mod slot_parser;
mod toml;
mod validator;

use crypto::{ApprovalContext, hash_args, sign_approval, verify_approval};
use dlp::{DlpPolicy, redact_payload};
use json::Value;
use oidc::OidcVerifier;
use slot_parser::IncrementalSlotParser;
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use toml::{Procedure, ToolSpec};
use validator::{validate_tool_args, verify_contract};

struct PendingApproval {
    call_id: String,
    tool: String,
    args_hash: String,
    expires_at: i64,
    tx: mpsc::Sender<(String, String, bool)>,
}

struct State {
    #[allow(dead_code)]
    port: u16,
    bound_origin: String,
    public_dir: PathBuf,
    docs_dir: PathBuf,
    llm_base_url: String,
    llm_api_key: String,
    defer_schema: bool,
    allowed_origins: Vec<String>,
    approval_secret: String,
    auth_mode: String,
    oidc: Option<OidcVerifier>,
    procs: BTreeMap<String, Procedure>,
    pending: Mutex<HashMap<String, PendingApproval>>,
    sessions: Mutex<HashMap<String, Vec<(String, String)>>>,
    idem: Mutex<HashMap<String, String>>,
    audits: Mutex<Vec<Value>>,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn env_or(k: &str, def: &str) -> String {
    env::var(k).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| def.to_string())
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() >= 3 && args[1] == "--test-vectors" {
        run_vector_tests(Path::new(&args[2]));
        return;
    }

    let port: u16 = env_or("PORT", "3000").parse().unwrap_or(3000);
    let default_model = env_or("LLM_MODEL", "local-model");
    let cprocs_dir = PathBuf::from(env_or("CPROCS_DIR", "cprocs"));
    let procs = toml::load_dir(&cprocs_dir, &default_model).unwrap_or_default();
    let auth_mode = env_or("AUTH_MODE", "header").to_lowercase();
    let oidc = if auth_mode == "oidc" {
        Some(OidcVerifier::new(
            env_or("OIDC_JWKS_PATH", ""),
            env_or("OIDC_ISSUER", ""),
            env_or("OIDC_AUDIENCE", ""),
        ))
    } else {
        None
    };

    let approval_secret = env::var("APPROVAL_HMAC_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("ephemeral-dvcr-rs-{}", now_ms()));

    let allowed_origins: Vec<String> = env_or("TOOL_ALLOWED_ORIGINS", "")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let state = Arc::new(State {
        port,
        bound_origin: format!("http://127.0.0.1:{}", port),
        public_dir: PathBuf::from(env_or("PUBLIC_DIR", "public")),
        docs_dir: PathBuf::from(env_or("DOCS_DIR", "docs")),
        llm_base_url: env_or("LLM_BASE_URL", "http://127.0.0.1:8080/v1").trim_end_matches('/').to_string(),
        llm_api_key: env_or("LLM_API_KEY", "local-no-key"),
        defer_schema: env_or("LLM_DEFER_SCHEMA_ON_TOOLS", "1") == "1",
        allowed_origins,
        approval_secret,
        auth_mode: auth_mode.clone(),
        oidc,
        procs,
        pending: Mutex::new(HashMap::new()),
        sessions: Mutex::new(HashMap::new()),
        idem: Mutex::new(HashMap::new()),
        audits: Mutex::new(Vec::new()),
    });

    let listener = TcpListener::bind(("127.0.0.1", port)).expect("bind failed");
    eprintln!("dvcr-rs (RFC-0001 v0.4) listening -> http://127.0.0.1:{} (auth={})", port, auth_mode);

    for stream in listener.incoming().flatten() {
        let st = Arc::clone(&state);
        thread::spawn(move || handle_conn(stream, st));
    }
}

struct HttpReq {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_http_request(stream: &mut TcpStream) -> Option<HttpReq> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).ok()? == 0 { return None; }
    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 { return None; }
    let method = parts[0].to_string();
    let path = parts[1].split('?').next().unwrap_or("/").to_string();

    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 { break; }
        let t = line.trim_end_matches(['\r', '\n']);
        if t.is_empty() { break; }
        if let Some(colon) = t.find(':') {
            headers.insert(t[..colon].trim().to_lowercase(), t[colon + 1..].trim().to_string());
        }
    }

    let content_len: usize = headers.get("content-length").and_then(|s| s.parse().ok()).unwrap_or(0);
    let mut body = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut body).ok()?;
    }
    Some(HttpReq { method, path, headers, body })
}

fn write_response(stream: &mut TcpStream, status: u16, status_text: &str, content_type: &str, extra_hdrs: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n{}\r\n",
        status, status_text, content_type, body.len(), extra_hdrs
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn write_json(stream: &mut TcpStream, status: u16, val: &Value) {
    let s = val.to_canonical_json();
    let txt = match status { 200 => "OK", 400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found", _ => "Error" };
    let extra = if status == 401 { "WWW-Authenticate: Bearer realm=\"dvcr-gateway\"\r\n" } else { "" };
    write_response(stream, status, txt, "application/json; charset=utf-8", extra, s.as_bytes());
}

fn send_sse(stream: &mut TcpStream, event: &str, data: &Value) {
    let frame = format!("event: {}\ndata: {}\n\n", event, data.to_canonical_json());
    let _ = stream.write_all(frame.as_bytes());
    let _ = stream.flush();
}

fn authenticate(req: &HttpReq, st: &State) -> Result<String, String> {
    if st.auth_mode == "oidc" {
        if let Some(ref oidc) = st.oidc {
            return oidc.authenticate_header(req.headers.get("authorization").map(|s| s.as_str()));
        }
        return Err("oidc_not_configured".into());
    }
    for h in ["x-forwarded-user", "x-auth-request-user", "x-remote-user", "x-user-id"] {
        if let Some(v) = req.headers.get(h) {
            let clean: String = v.chars().filter(|&c| c >= ' ' && c != '\x7f').take(120).collect();
            let trimmed = clean.trim();
            if !trimmed.is_empty() { return Ok(trimmed.to_string()); }
        }
    }
    Ok("anonymous".into())
}

fn handle_conn(mut stream: TcpStream, st: Arc<State>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let Some(req) = read_http_request(&mut stream) else { return; };

    if req.method == "GET" && req.path == "/health" {
        let mut m = BTreeMap::new();
        m.insert("status".into(), Value::Str("ok".into()));
        m.insert("runtime".into(), Value::Str("dvcr-rs".into()));
        m.insert("rfc".into(), Value::Str("0001-v0.4".into()));
        m.insert("auth_mode".into(), Value::Str(st.auth_mode.clone()));
        m.insert("procedures".into(), Value::Array(st.procs.keys().map(|k| Value::Str(k.clone())).collect()));
        m.insert("active_sessions".into(), Value::Int(st.sessions.lock().unwrap().len() as i64));
        m.insert("audit_entries".into(), Value::Int(st.audits.lock().unwrap().len() as i64));
        m.insert("idempotency_keys".into(), Value::Int(st.idem.lock().unwrap().len() as i64));
        m.insert("llm_base_url".into(), Value::Str(st.llm_base_url.clone()));
        write_json(&mut stream, 200, &Value::Object(m));
        return;
    }

    if req.method == "GET" && (req.path == "/spec" || req.path == "/spec/") {
        if let Ok(raw) = fs::read(st.public_dir.join("spec.html")) {
            write_response(&mut stream, 200, "OK", "text/html; charset=utf-8", "", &raw);
        } else {
            write_response(&mut stream, 404, "Not Found", "text/plain", "", b"Not Found");
        }
        return;
    }

    if req.method == "GET" && req.path == "/RFC-0001.txt" {
        if let Ok(raw) = fs::read(st.docs_dir.join("RFC-0001.txt")) {
            write_response(&mut stream, 200, "OK", "text/plain; charset=utf-8", "", &raw);
        } else {
            write_response(&mut stream, 404, "Not Found", "text/plain", "", b"Not Found");
        }
        return;
    }

    if req.method == "POST" && req.path.starts_with("/cproc/tx/") && req.path.ends_with("/decision") {
        handle_decision(&req, &mut stream, &st);
        return;
    }

    if req.method == "POST" && req.path.starts_with("/cproc/") {
        let proc_id = &req.path["/cproc/".len()..];
        handle_procedure(&req, &mut stream, &st, proc_id);
        return;
    }

    write_response(&mut stream, 404, "Not Found", "text/plain", "", b"Not Found");
}

fn err_json(msg: &str) -> Value {
    let mut m = BTreeMap::new();
    m.insert("ok".into(), Value::Bool(false));
    m.insert("error".into(), Value::Str(msg.into()));
    Value::Object(m)
}

fn handle_decision(req: &HttpReq, stream: &mut TcpStream, st: &State) {
    if let Some(origin) = req.headers.get("origin") {
        let expected = req.headers.get("host").map(|h| format!("http://{}", h)).unwrap_or_else(|| st.bound_origin.clone());
        if origin != &expected && origin != &st.bound_origin {
            write_json(stream, 403, &err_json("cross_origin_decision_forbidden"));
            return;
        }
    }
    let approver = match authenticate(req, st) {
        Ok(a) => a,
        Err(r) => { write_json(stream, 401, &err_json(&r)); return; }
    };

    let tx_id = &req.path["/cproc/tx/".len()..req.path.len() - "/decision".len()];
    let body_str = String::from_utf8_lossy(&req.body);
    let Ok(body) = json::parse(&body_str) else {
        write_json(stream, 400, &err_json("invalid_json"));
        return;
    };
    let call_id = body.get("call_id").and_then(|v| v.as_str()).unwrap_or("");
    let decision = body.get("decision").and_then(|v| v.as_str()).unwrap_or("deny");
    let token = body.get("approval_token").and_then(|v| v.as_str()).unwrap_or("");

    let guard = st.pending.lock().unwrap();
    let Some(pend) = guard.get(tx_id) else {
        write_response(stream, 404, "Not Found", "text/plain", "", b"No active approval");
        return;
    };
    if pend.call_id != call_id {
        write_response(stream, 404, "Not Found", "text/plain", "", b"No active approval");
        return;
    }
    let ctx = ApprovalContext {
        tx_id: tx_id.to_string(),
        call_id: call_id.to_string(),
        tool: pend.tool.clone(),
        args_hash: pend.args_hash.clone(),
        actor: approver.clone(),
        expires_at: pend.expires_at,
    };
    if let Err(reason) = verify_approval(token, &ctx, &st.approval_secret, now_ms()) {
        write_json(stream, 403, &err_json(reason));
        return;
    }
    let _ = pend.tx.send((decision.to_string(), approver, true));
    drop(guard);
    write_response(stream, 200, "OK", "text/plain", "", b"OK");
}

fn parse_http_url(url: &str) -> Result<(String, u16, String, String), String> {
    let rest = url.strip_prefix("http://").ok_or("only http:// supported in stdlib client")?;
    let (host_port, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port) = match host_port.rfind(':') {
        Some(idx) => (&host_port[..idx], host_port[idx + 1..].parse::<u16>().unwrap_or(80)),
        None => (host_port, 80),
    };
    let origin = format!("http://{}", host_port);
    Ok((host.to_string(), port, path.to_string(), origin))
}

fn read_http_response_body(reader: &mut BufReader<TcpStream>, headers: &HashMap<String, String>) -> Result<Vec<u8>, String> {
    if headers.get("transfer-encoding").map(|s| s.to_lowercase().contains("chunked")).unwrap_or(false) {
        let mut out = Vec::new();
        loop {
            let mut size_line = String::new();
            if reader.read_line(&mut size_line).map_err(|e| e.to_string())? == 0 { break; }
            let sz = usize::from_str_radix(size_line.trim().split(';').next().unwrap_or("0"), 16).unwrap_or(0);
            if sz == 0 { break; }
            let mut buf = vec![0u8; sz];
            reader.read_exact(&mut buf).map_err(|e| e.to_string())?;
            out.extend_from_slice(&buf);
            let mut crlf = [0u8; 2];
            let _ = reader.read_exact(&mut crlf);
        }
        return Ok(out);
    }
    if let Some(cl) = headers.get("content-length").and_then(|s| s.parse::<usize>().ok()) {
        let mut buf = vec![0u8; cl];
        reader.read_exact(&mut buf).map_err(|e| e.to_string())?;
        return Ok(buf);
    }
    let mut out = Vec::new();
    let _ = reader.read_to_end(&mut out);
    Ok(out)
}

fn http_post_json(url: &str, headers: &[(&str, &str)], body: &str) -> Result<(u16, String), String> {
    let (host, port, path, _) = parse_http_url(url)?;
    let mut tcp = TcpStream::connect((host.as_str(), port)).map_err(|e| e.to_string())?;
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(30)));
    let mut req = format!(
        "POST {} HTTP/1.1\r\nHost: {}:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        path, host, port, body.len()
    );
    for (k, v) in headers {
        req.push_str(&format!("{}: {}\r\n", k, v));
    }
    req.push_str("\r\n");
    tcp.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    tcp.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    tcp.flush().map_err(|e| e.to_string())?;

    let mut reader = BufReader::new(tcp);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).map_err(|e| e.to_string())?;
    let status: u16 = status_line.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(500);
    let mut resp_hdrs = HashMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 { break; }
        let t = line.trim_end_matches(['\r', '\n']);
        if t.is_empty() { break; }
        if let Some(c) = t.find(':') {
            resp_hdrs.insert(t[..c].trim().to_lowercase(), t[c + 1..].trim().to_string());
        }
    }
    let body_bytes = read_http_response_body(&mut reader, &resp_hdrs)?;
    Ok((status, String::from_utf8_lossy(&body_bytes).to_string()))
}

fn stream_llm<F>(
    st: &State,
    proc: &Procedure,
    allowed_templates: &[String],
    messages: &[Value],
    enable_tools: bool,
    mut on_chunk: F,
) -> Result<(String, Vec<Value>), String>
where
    F: FnMut(&str) -> Result<(), String>,
{
    let has_tools = enable_tools && !proc.tools.is_empty();
    let mut payload = BTreeMap::new();
    payload.insert("model".into(), Value::Str(proc.model.clone()));
    payload.insert("temperature".into(), Value::Float(proc.temperature));
    payload.insert("max_tokens".into(), Value::Int(proc.max_tokens));
    payload.insert("stream".into(), Value::Bool(true));
    payload.insert("messages".into(), Value::Array(messages.to_vec()));

    if !has_tools || !st.defer_schema {
        let mut slot_props = BTreeMap::new();
        let mut req_slots = Vec::new();
        for k in proc.slots.keys() {
            let mut sp = BTreeMap::new();
            sp.insert("type".into(), Value::Str("string".into()));
            slot_props.insert(k.clone(), Value::Object(sp));
            req_slots.push(Value::Str(k.clone()));
        }
        let mut slots_obj = BTreeMap::new();
        slots_obj.insert("type".into(), Value::Str("object".into()));
        slots_obj.insert("properties".into(), Value::Object(slot_props));
        slots_obj.insert("required".into(), Value::Array(req_slots));
        slots_obj.insert("additionalProperties".into(), Value::Bool(false));

        let mut tpl_obj = BTreeMap::new();
        tpl_obj.insert("type".into(), Value::Str("string".into()));
        tpl_obj.insert("enum".into(), Value::Array(allowed_templates.iter().map(|s| Value::Str(s.clone())).collect()));

        let mut conf_obj = BTreeMap::new();
        conf_obj.insert("type".into(), Value::Str("string".into()));
        conf_obj.insert("enum".into(), Value::Array(vec![Value::Str("high".into()), Value::Str("medium".into()), Value::Str("low".into())]));

        let mut top_props = BTreeMap::new();
        top_props.insert("template".into(), Value::Object(tpl_obj));
        top_props.insert("confidence".into(), Value::Object(conf_obj));
        top_props.insert("slots".into(), Value::Object(slots_obj));

        let mut schema = BTreeMap::new();
        schema.insert("type".into(), Value::Str("object".into()));
        schema.insert("properties".into(), Value::Object(top_props));
        schema.insert("required".into(), Value::Array(vec![Value::Str("template".into()), Value::Str("confidence".into()), Value::Str("slots".into())]));
        schema.insert("additionalProperties".into(), Value::Bool(false));

        let mut js = BTreeMap::new();
        js.insert("name".into(), Value::Str("ahtml_contract".into()));
        js.insert("strict".into(), Value::Bool(true));
        js.insert("schema".into(), Value::Object(schema));

        let mut rf = BTreeMap::new();
        rf.insert("type".into(), Value::Str("json_schema".into()));
        rf.insert("json_schema".into(), Value::Object(js));
        payload.insert("response_format".into(), Value::Object(rf));
    }

    if has_tools {
        let mut tlist = Vec::new();
        for t in &proc.tools {
            let mut f = BTreeMap::new();
            f.insert("name".into(), Value::Str(t.name.clone()));
            f.insert("description".into(), Value::Str(t.description.clone()));
            f.insert("parameters".into(), t.parameters.clone());
            let mut item = BTreeMap::new();
            item.insert("type".into(), Value::Str("function".into()));
            item.insert("function".into(), Value::Object(f));
            tlist.push(Value::Object(item));
        }
        payload.insert("tools".into(), Value::Array(tlist));
    }

    let url = format!("{}/chat/completions", st.llm_base_url);
    let body_str = Value::Object(payload).to_canonical_json();
    let auth_hdr = format!("Bearer {}", st.llm_api_key);
    let (status, raw) = http_post_json(&url, &[("Authorization", &auth_hdr)], &body_str)?;
    if status < 200 || status >= 300 {
        return Err(format!("LLM HTTP {}: {}", status, &raw[..raw.len().min(160)]));
    }

    let mut content = String::new();
    let mut tc_map: BTreeMap<i64, (String, String, String)> = BTreeMap::new();
    for line in raw.lines() {
        let t = line.trim();
        if !t.starts_with("data:") { continue; }
        let ds = t[5..].trim();
        if ds.is_empty() || ds == "[DONE]" { continue; }
        let Ok(frame) = json::parse(ds) else { continue; };
        let Some(delta) = frame.get("choices").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|c| c.get("delta")) else { continue; };
        if let Some(ch) = delta.get("content").and_then(|v| v.as_str()) {
            if !ch.is_empty() {
                content.push_str(ch);
                on_chunk(ch)?;
            }
        }
        if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
            for tc in tcs {
                let idx = tc.get("index").and_then(|v| v.as_i64()).unwrap_or(0);
                let entry = tc_map.entry(idx).or_insert_with(|| (format!("call_{}", idx), String::new(), String::new()));
                if let Some(id) = tc.get("id").and_then(|v| v.as_str()) { if !id.is_empty() { entry.0 = id.to_string(); } }
                if let Some(fn_obj) = tc.get("function") {
                    if let Some(nm) = fn_obj.get("name").and_then(|v| v.as_str()) { entry.1.push_str(nm); }
                    if let Some(ag) = fn_obj.get("arguments").and_then(|v| v.as_str()) { entry.2.push_str(ag); }
                }
            }
        }
    }

    let mut tool_calls = Vec::new();
    for (_, (id, name, arguments)) in tc_map {
        let mut fn_m = BTreeMap::new();
        fn_m.insert("name".into(), Value::Str(name));
        fn_m.insert("arguments".into(), Value::Str(arguments));
        let mut tc_m = BTreeMap::new();
        tc_m.insert("id".into(), Value::Str(id));
        tc_m.insert("type".into(), Value::Str("function".into()));
        tc_m.insert("function".into(), Value::Object(fn_m));
        tool_calls.push(Value::Object(tc_m));
    }
    Ok((content, tool_calls))
}

fn execute_tool(st: &State, tool: &ToolSpec, args: &Value, actor: &str, approved_by: &str, idem_key: &str) -> Result<String, String> {
    let store_key = if tool.effect == "write" { format!("{}::{}::{}", tool.transport, tool.name, idem_key) } else { String::new() };
    if !store_key.is_empty() {
        if let Some(cached) = st.idem.lock().unwrap().get(&store_key) {
            return Ok(cached.clone());
        }
    }

    let full_url = if tool.endpoint.starts_with('/') {
        format!("{}{}", st.bound_origin, tool.endpoint)
    } else {
        tool.endpoint.clone()
    };
    let (_, _, _, target_origin) = parse_http_url(&full_url)?;
    let allowed = target_origin == st.bound_origin
        || st.allowed_origins.iter().any(|o| o == "*" || o == &target_origin);
    if !allowed {
        return Err(format!("SSRF blocked: {}", target_origin));
    }

    let mut hdrs: Vec<(&str, String)> = Vec::new();
    if actor != "anonymous" && !actor.is_empty() { hdrs.push(("X-AHTML-Actor", actor.to_string())); }
    if approved_by != "anonymous" && !approved_by.is_empty() { hdrs.push(("X-AHTML-Approved-By", approved_by.to_string())); }
    if tool.effect == "write" && !idem_key.is_empty() { hdrs.push(("X-Idempotency-Key", idem_key.to_string())); }

    let out = if tool.transport == "mcp" {
        let remote = if tool.mcp_tool.is_empty() { &tool.name } else { &tool.mcp_tool };
        let mut params = BTreeMap::new();
        params.insert("name".into(), Value::Str(remote.clone()));
        params.insert("arguments".into(), args.clone());
        if tool.effect == "write" && !idem_key.is_empty() {
            let mut meta = BTreeMap::new();
            meta.insert("idempotencyKey".into(), Value::Str(idem_key.into()));
            params.insert("_meta".into(), Value::Object(meta));
        }
        let mut rpc = BTreeMap::new();
        rpc.insert("jsonrpc".into(), Value::Str("2.0".into()));
        rpc.insert("id".into(), Value::Int(1));
        rpc.insert("method".into(), Value::Str("tools/call".into()));
        rpc.insert("params".into(), Value::Object(params));
        hdrs.push(("MCP-Protocol-Version", "2025-03-26".into()));
        let hdr_refs: Vec<(&str, &str)> = hdrs.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let (status, raw) = http_post_json(&full_url, &hdr_refs, &Value::Object(rpc).to_canonical_json())?;
        if status < 200 || status >= 300 { return Err(format!("MCP HTTP {}", status)); }
        let parsed = json::parse(&raw)?;
        if parsed.get("error").is_some() { return Err("MCP JSON-RPC error".into()); }
        parsed.get("result").and_then(|r| r.get("structuredContent")).map(|v| v.to_canonical_json()).unwrap_or_else(|| "{\"ok\":true}".into())
    } else {
        let hdr_refs: Vec<(&str, &str)> = hdrs.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let (status, raw) = http_post_json(&full_url, &hdr_refs, &args.to_canonical_json())?;
        if status < 200 || status >= 300 { return Err(format!("HTTP tool {}", status)); }
        if raw.trim().is_empty() { "{\"ok\":true}".into() } else { raw }
    };

    if !store_key.is_empty() {
        st.idem.lock().unwrap().insert(store_key, out.clone());
    }
    Ok(out)
}

fn handle_procedure(req: &HttpReq, stream: &mut TcpStream, st: &State, proc_id: &str) {
    let actor = match authenticate(req, st) {
        Ok(a) => a,
        Err(r) => { write_json(stream, 401, &err_json(&r)); return; }
    };
    let Some(proc) = st.procs.get(proc_id) else {
        write_response(stream, 404, "Not Found", "text/plain", "", b"Procedure not found");
        return;
    };
    let Ok(body) = json::parse(&String::from_utf8_lossy(&req.body)) else {
        write_response(stream, 400, "Bad Request", "text/plain", "", b"Invalid JSON");
        return;
    };

    let tx_id = body.get("tx_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
        .map(|s| s.to_string()).unwrap_or_else(|| format!("tx_{}", now_ms()));
    let memory = body.get("memory").and_then(|v| v.as_str()).unwrap_or("none").trim().to_lowercase();
    let session_id = body.get("session_id").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let use_session = memory == "session" && !session_id.is_empty();
    let sess_key = format!("{}::{}", proc_id, session_id);

    let allowed_templates: Vec<String> = match body.get("templates").and_then(|v| v.as_array()) {
        Some(req_tpls) if !req_tpls.is_empty() => proc.allowed_templates.iter()
            .filter(|t| req_tpls.iter().any(|r| r.as_str() == Some(t.as_str())))
            .cloned().collect(),
        _ => proc.allowed_templates.clone(),
    };

    let mut dlp_in = BTreeMap::new();
    dlp_in.insert("inputs".into(), body.get("inputs").cloned().unwrap_or(Value::Object(BTreeMap::new())));
    dlp_in.insert("context".into(), body.get("context").cloned().unwrap_or(Value::Object(BTreeMap::new())));
    let (redacted_val, _dlp_hits) = redact_payload(&Value::Object(dlp_in), &proc.dlp);
    let safe_inputs = redacted_val.get("inputs").cloned().unwrap_or(Value::Object(BTreeMap::new()));
    let safe_context = redacted_val.get("context").cloned().unwrap_or(Value::Object(BTreeMap::new()));

    let sse_head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
    let _ = stream.write_all(sse_head.as_bytes());
    let _ = stream.flush();

    if allowed_templates.is_empty() {
        let mut rb = BTreeMap::new();
        rb.insert("tx_id".into(), Value::Str(tx_id));
        rb.insert("reason".into(), Value::Str("no_allowed_templates".into()));
        send_sse(stream, "rollback", &Value::Object(rb));
        return;
    }

    let mut st_ev = BTreeMap::new();
    st_ev.insert("tx_id".into(), Value::Str(tx_id.clone()));
    st_ev.insert("state".into(), Value::Str("thinking".into()));
    send_sse(stream, "state", &Value::Object(st_ev));

    let mut user_parts = Vec::new();
    if use_session {
        let hist = st.sessions.lock().unwrap().get(&sess_key).cloned().unwrap_or_default();
        if !hist.is_empty() {
            let mut hs = String::from("### Önceki Oturum Geçmişi\n");
            for (u, a) in hist { hs.push_str(&format!("- Kullanıcı: {}\n- Asistan: {}\n", u, a)); }
            user_parts.push(hs);
        }
    }
    if safe_context.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
        user_parts.push(format!("### Sayfa Bağlamı\n{}", safe_context.to_canonical_json()));
    }
    user_parts.push(format!("### Kullanıcı İsteği\n{}", safe_inputs.to_canonical_json()));

    let mut sys_m = BTreeMap::new();
    sys_m.insert("role".into(), Value::Str("system".into()));
    sys_m.insert("content".into(), Value::Str(proc.instruction.clone()));
    let mut usr_m = BTreeMap::new();
    usr_m.insert("role".into(), Value::Str("user".into()));
    usr_m.insert("content".into(), Value::Str(user_parts.join("\n\n")));
    let mut messages = vec![Value::Object(sys_m), Value::Object(usr_m)];

    let slot_names: Vec<String> = proc.slots.keys().cloned().collect();
    let mut executed_writes: Vec<Value> = Vec::new();
    let mut final_parsed: Option<Value> = None;

    let fail_tx = |stream: &mut TcpStream, executed: &[Value], reason: &str| {
        if !executed.is_empty() {
            let mut pc = BTreeMap::new();
            pc.insert("tx_id".into(), Value::Str(tx_id.clone()));
            pc.insert("mutated".into(), Value::Bool(true));
            pc.insert("executed_calls".into(), Value::Array(executed.to_vec()));
            pc.insert("reason".into(), Value::Str(reason.to_string()));
            send_sse(stream, "partial-commit", &Value::Object(pc));
        } else {
            let mut rb = BTreeMap::new();
            rb.insert("tx_id".into(), Value::Str(tx_id.clone()));
            rb.insert("reason".into(), Value::Str(reason.to_string()));
            send_sse(stream, "rollback", &Value::Object(rb));
        }
    };

    for hop in 0..proc.max_tool_hops {
        let enable_tools = !proc.tools.is_empty();
        let stream_now = !enable_tools || !st.defer_schema;
        let mut parser = IncrementalSlotParser::new(&allowed_templates, &slot_names);

        let llm_res = stream_llm(st, proc, &allowed_templates, &messages, enable_tools, |ch| {
            if !stream_now { return Ok(()); }
            parser.feed(ch, |d| {
                let mut ev = BTreeMap::new();
                ev.insert("tx_id".into(), Value::Str(tx_id.clone()));
                ev.insert("template".into(), Value::Str(d.template));
                ev.insert("slot".into(), Value::Str(d.slot));
                ev.insert("chunk".into(), Value::Str(d.chunk));
                send_sse(stream, "slot-delta", &Value::Object(ev));
            })
        });

        let (content, tool_calls) = match llm_res {
            Ok(v) => v,
            Err(e) => { fail_tx(stream, &executed_writes, &e); return; }
        };

        if tool_calls.is_empty() {
            let final_str = if enable_tools && st.defer_schema {
                let mut fp = IncrementalSlotParser::new(&allowed_templates, &slot_names);
                match stream_llm(st, proc, &allowed_templates, &messages, false, |ch| {
                    fp.feed(ch, |d| {
                        let mut ev = BTreeMap::new();
                        ev.insert("tx_id".into(), Value::Str(tx_id.clone()));
                        ev.insert("template".into(), Value::Str(d.template));
                        ev.insert("slot".into(), Value::Str(d.slot));
                        ev.insert("chunk".into(), Value::Str(d.chunk));
                        send_sse(stream, "slot-delta", &Value::Object(ev));
                    })
                }) {
                    Ok((c2, _)) => c2,
                    Err(e) => { fail_tx(stream, &executed_writes, &e); return; }
                }
            } else {
                content
            };

            let parsed = match json::parse(&final_str) {
                Ok(v) => v,
                Err(e) => { fail_tx(stream, &executed_writes, &e); return; }
            };
            if let Err(reason) = verify_contract(&parsed, &allowed_templates, &proc.slots) {
                fail_tx(stream, &executed_writes, &reason);
                return;
            }
            final_parsed = Some(parsed);
            break;
        }

        let mut asst = BTreeMap::new();
        asst.insert("role".into(), Value::Str("assistant".into()));
        asst.insert("content".into(), if content.is_empty() { Value::Null } else { Value::Str(content) });
        asst.insert("tool_calls".into(), Value::Array(tool_calls.clone()));
        messages.push(Value::Object(asst));

        for call in tool_calls {
            let call_id = call.get("id").and_then(|v| v.as_str()).unwrap_or("call_0").to_string();
            let tool_name = call.get("function").and_then(|f| f.get("name")).and_then(|v| v.as_str()).unwrap_or("");
            let raw_args = call.get("function").and_then(|f| f.get("arguments")).and_then(|v| v.as_str()).unwrap_or("{}");
            let Some(tool) = proc.tools.iter().find(|t| t.name == tool_name) else {
                fail_tx(stream, &executed_writes, &format!("unknown_tool:{}", tool_name));
                return;
            };

            let args = match json::parse(raw_args) {
                Ok(v) => v,
                Err(_) => {
                    if hop >= proc.max_tool_hops - 1 {
                        fail_tx(stream, &executed_writes, "tool_validation_failed:invalid_json");
                        return;
                    }
                    let mut em = BTreeMap::new();
                    em.insert("ok".into(), Value::Bool(false));
                    em.insert("validation_errors".into(), Value::Array(vec![Value::Str("args: invalid JSON".into())]));
                    let mut tm = BTreeMap::new();
                    tm.insert("role".into(), Value::Str("tool".into()));
                    tm.insert("tool_call_id".into(), Value::Str(call_id));
                    tm.insert("content".into(), Value::Str(Value::Object(em).to_canonical_json()));
                    messages.push(Value::Object(tm));
                    continue;
                }
            };

            if let Err(errs) = validate_tool_args(&args, &tool.parameters) {
                if hop >= proc.max_tool_hops - 1 {
                    fail_tx(stream, &executed_writes, &format!("tool_validation_failed:{}", errs.join("; ")));
                    return;
                }
                let mut em = BTreeMap::new();
                em.insert("ok".into(), Value::Bool(false));
                em.insert("validation_errors".into(), Value::Array(errs.into_iter().map(Value::Str).collect()));
                let mut tm = BTreeMap::new();
                tm.insert("role".into(), Value::Str("tool".into()));
                tm.insert("tool_call_id".into(), Value::Str(call_id));
                tm.insert("content".into(), Value::Str(Value::Object(em).to_canonical_json()));
                messages.push(Value::Object(tm));
                continue;
            }

            let args_sha = hash_args(&args);
            let idem_key = format!("{}:{}", tx_id, call_id);
            let mut approved_by = String::new();

            if tool.effect == "write" {
                let expires_at = now_ms() + 60_000;
                let token = sign_approval(&ApprovalContext {
                    tx_id: tx_id.clone(),
                    call_id: call_id.clone(),
                    tool: tool.name.clone(),
                    args_hash: args_sha.clone(),
                    actor: actor.clone(),
                    expires_at,
                }, &st.approval_secret);

                let (tx, rx) = mpsc::channel();
                st.pending.lock().unwrap().insert(tx_id.clone(), PendingApproval {
                    call_id: call_id.clone(),
                    tool: tool.name.clone(),
                    args_hash: args_sha.clone(),
                    expires_at,
                    tx,
                });

                let mut ap = BTreeMap::new();
                ap.insert("tx_id".into(), Value::Str(tx_id.clone()));
                ap.insert("call_id".into(), Value::Str(call_id.clone()));
                ap.insert("tool".into(), Value::Str(tool.name.clone()));
                ap.insert("args".into(), args.clone());
                ap.insert("args_sha256".into(), Value::Str(args_sha.clone()));
                ap.insert("approval_token".into(), Value::Str(token));
                ap.insert("expires_at".into(), Value::Int(expires_at));
                send_sse(stream, "approval-required", &Value::Object(ap));

                let (dec, by, _ver) = rx.recv_timeout(Duration::from_secs(60))
                    .unwrap_or_else(|_| ("deny".into(), String::new(), false));
                st.pending.lock().unwrap().remove(&tx_id);
                approved_by = by;
                if dec != "approve" {
                    fail_tx(stream, &executed_writes, "user_denied");
                    return;
                }
                let mut st2 = BTreeMap::new();
                st2.insert("tx_id".into(), Value::Str(tx_id.clone()));
                st2.insert("state".into(), Value::Str("thinking".into()));
                send_sse(stream, "state", &Value::Object(st2));
            }

            let res_str = match execute_tool(st, tool, &args, &actor, &approved_by, &idem_key) {
                Ok(r) => r,
                Err(e) => { fail_tx(stream, &executed_writes, &e); return; }
            };
            if tool.effect == "write" {
                let mut cr = BTreeMap::new();
                cr.insert("tool".into(), Value::Str(tool.name.clone()));
                cr.insert("call_id".into(), Value::Str(call_id.clone()));
                cr.insert("idempotency_key".into(), Value::Str(idem_key));
                cr.insert("args_sha256".into(), Value::Str(args_sha));
                executed_writes.push(Value::Object(cr));
            }
            let mut tm = BTreeMap::new();
            tm.insert("role".into(), Value::Str("tool".into()));
            tm.insert("tool_call_id".into(), Value::Str(call_id));
            tm.insert("content".into(), Value::Str(res_str));
            messages.push(Value::Object(tm));
        }
    }

    let Some(parsed) = final_parsed else {
        fail_tx(stream, &executed_writes, "max_tool_hops_exceeded");
        return;
    };

    if use_session {
        let u_sum = safe_inputs.as_object().map(|m| m.values().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" ")).unwrap_or_default();
        let a_sum = parsed.get("slots").and_then(|v| v.as_object())
            .map(|m| m.values().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" ")).unwrap_or_default();
        let mut guard = st.sessions.lock().unwrap();
        let hist = guard.entry(sess_key).or_default();
        hist.push((u_sum, a_sum));
        if hist.len() > 6 { hist.remove(0); }
    }

    let conf = parsed.get("confidence").and_then(|v| v.as_str()).unwrap_or("medium").to_string();
    let mut cm = BTreeMap::new();
    cm.insert("tx_id".into(), Value::Str(tx_id));
    cm.insert("confidence".into(), Value::Str(conf));
    cm.insert("mutated".into(), Value::Bool(!executed_writes.is_empty()));
    send_sse(stream, "commit", &Value::Object(cm));
}

fn run_vector_tests(dir: &Path) {
    // 1. slot-parser.json
    let sp_raw = fs::read_to_string(dir.join("slot-parser.json")).expect("read slot-parser.json");
    let sp_vec = json::parse(&sp_raw).expect("parse slot-parser.json");
    for c in sp_vec.get("cases").unwrap().as_array().unwrap() {
        let name = c.get("name").unwrap().as_str().unwrap();
        let tpls: Vec<String> = c.get("allowed_templates").unwrap().as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
        let slots: Vec<String> = c.get("allowed_slots").unwrap().as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
        let chunks: Vec<&str> = c.get("chunks").unwrap().as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        let exp_err = c.get("expect_error").unwrap().as_bool().unwrap();

        let mut p = IncrementalSlotParser::new(&tpls, &slots);
        let mut got_slots: BTreeMap<String, Value> = BTreeMap::new();
        let mut got_tpl = String::new();
        let mut deltas = 0i64;
        let mut err = None;
        for ch in chunks {
            if let Err(e) = p.feed(ch, |d| {
                got_tpl = d.template;
                deltas += 1;
                let cur = got_slots.get(&d.slot).and_then(|v| v.as_str()).unwrap_or("").to_string();
                got_slots.insert(d.slot, Value::Str(cur + &d.chunk));
            }) {
                err = Some(e);
                break;
            }
        }
        if exp_err {
            assert!(err.is_some(), "slot-parser {} expected error", name);
            if let Some(edc) = c.get("expect_delta_count").and_then(|v| v.as_i64()) {
                assert_eq!(deltas, edc, "slot-parser {} delta count", name);
            }
        } else {
            assert!(err.is_none(), "slot-parser {} err: {:?}", name, err);
            assert_eq!(got_tpl, c.get("expect_template").unwrap().as_str().unwrap());
            assert_eq!(Value::Object(got_slots).to_canonical_json(), c.get("expect_slots").unwrap().to_canonical_json());
        }
    }
    println!("  ✓ slot-parser.json");

    // 2. dlp.json
    let dlp_vec = json::parse(&fs::read_to_string(dir.join("dlp.json")).unwrap()).unwrap();
    for c in dlp_vec.get("cases").unwrap().as_array().unwrap() {
        let name = c.get("name").unwrap().as_str().unwrap();
        let pol = c.get("policy").unwrap();
        let rules: Vec<String> = pol.get("rules").unwrap().as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
        let (red, hits) = redact_payload(c.get("input").unwrap(), &DlpPolicy { enabled: pol.get("enabled").unwrap().as_bool().unwrap(), rules });
        assert_eq!(red.to_canonical_json(), c.get("expect_redacted").unwrap().to_canonical_json(), "dlp {}", name);
        let hits_val = Value::Object(hits.into_iter().map(|(k, v)| (k, Value::Int(v))).collect());
        assert_eq!(hits_val.to_canonical_json(), c.get("expect_hits").unwrap().to_canonical_json(), "dlp hits {}", name);
    }
    println!("  ✓ dlp.json");

    // 3. approval-hmac.json
    let hvec = json::parse(&fs::read_to_string(dir.join("approval-hmac.json")).unwrap()).unwrap();
    let secret = hvec.get("secret").unwrap().as_str().unwrap();
    let args = hvec.get("args").unwrap();
    assert_eq!(args.to_canonical_json(), hvec.get("expect_canonical_json").unwrap().as_str().unwrap());
    assert_eq!(hash_args(args), hvec.get("expect_args_sha256").unwrap().as_str().unwrap());
    let cm = hvec.get("context").unwrap();
    let base_ctx = ApprovalContext {
        tx_id: cm.get("txId").unwrap().as_str().unwrap().into(),
        call_id: cm.get("callId").unwrap().as_str().unwrap().into(),
        tool: cm.get("tool").unwrap().as_str().unwrap().into(),
        args_hash: cm.get("argsHash").unwrap().as_str().unwrap().into(),
        actor: cm.get("actor").unwrap().as_str().unwrap().into(),
        expires_at: cm.get("expiresAt").unwrap().as_i64().unwrap(),
    };
    let tok = sign_approval(&base_ctx, secret);
    assert_eq!(tok, hvec.get("expect_approval_token").unwrap().as_str().unwrap());
    for vc in hvec.get("verify_cases").unwrap().as_array().unwrap() {
        let mut ctx = base_ctx.clone();
        let ov = vc.get("override").unwrap();
        if let Some(a) = ov.get("actor").and_then(|v| v.as_str()) { ctx.actor = a.into(); }
        if let Some(ah) = ov.get("argsHash").and_then(|v| v.as_str()) { ctx.args_hash = ah.into(); }
        let t = ov.get("token").and_then(|v| v.as_str()).unwrap_or(&tok);
        let res = verify_approval(t, &ctx, secret, vc.get("now_ms").unwrap().as_i64().unwrap());
        assert_eq!(res.is_ok(), vc.get("expect_ok").unwrap().as_bool().unwrap());
        if let Some(er) = vc.get("expect_reason").and_then(|v| v.as_str()) {
            assert_eq!(res.unwrap_err(), er);
        }
    }
    println!("  ✓ approval-hmac.json");

    // 4. tool-validator.json
    let tvec = json::parse(&fs::read_to_string(dir.join("tool-validator.json")).unwrap()).unwrap();
    let schema = tvec.get("schema").unwrap();
    for c in tvec.get("cases").unwrap().as_array().unwrap() {
        let name = c.get("name").unwrap().as_str().unwrap();
        let res = validate_tool_args(c.get("args").unwrap(), schema);
        assert_eq!(res.is_ok(), c.get("expect_ok").unwrap().as_bool().unwrap(), "validator {}", name);
        if let Err(errs) = res {
            let joined = errs.join(" | ");
            if let Some(fields) = c.get("expect_error_fields").and_then(|v| v.as_array()) {
                for f in fields {
                    assert!(joined.contains(f.as_str().unwrap()), "validator {} missing {}", name, f.as_str().unwrap());
                }
            }
        }
    }
    println!("  ✓ tool-validator.json");
    println!("PASS: 4/4 shared DVCR conformance JSON vectors passed in dvcr-rs!");
}
