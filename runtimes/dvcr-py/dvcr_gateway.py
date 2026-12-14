#!/usr/bin/env python3
"""
dvcr-py — Zero-dependency Python 3 RFC-0001 v0.4 DVCR Gateway
Uses only Python standard library + libdvcr C ABI (via ctypes).
"""

from __future__ import annotations

import http.client
import json
import os
import sys
import threading
import time
import tomllib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import dvcr_lib as dvcr


def now_ms() -> int:
    return int(time.time() * 1000)


class PendingApproval:
    def __init__(self, tx_id: str, call_id: str, tool: str, args_json: str, actor: str, expires_at: int) -> None:
        self.tx_id = tx_id
        self.call_id = call_id
        self.tool = tool
        self.args_json = args_json
        self.actor = actor
        self.expires_at = expires_at
        self.resolved = False
        self.approved = False
        self.cond = threading.Condition()


class GatewayState:
    def __init__(self) -> None:
        self.host = os.environ.get("HOST", "127.0.0.1")
        self.port = int(os.environ.get("PORT", "3000"))
        self.llm_base_url = os.environ.get("LLM_BASE_URL", "http://127.0.0.1:9931/v1").rstrip("/")
        self.llm_model = os.environ.get("LLM_MODEL", "local-model")
        self.llm_api_key = os.environ.get("LLM_API_KEY", "")
        self.cprocs_dir = Path(os.environ.get("CPROCS_DIR", "./cprocs"))
        self.docs_dir = Path(os.environ.get("DOCS_DIR", "./docs"))
        self.approval_secret = (
            os.environ.get("APPROVAL_HMAC_SECRET")
            or os.environ.get("APPROVAL_SECRET")
            or "dev-secret-change-me"
        )
        self.auth_mode = os.environ.get("AUTH_MODE", "header")
        self.oidc_jwks_url = os.environ.get("OIDC_JWKS_URL", "")
        self.oidc_jwks_path = os.environ.get("OIDC_JWKS_PATH", "")
        self.oidc_issuer = os.environ.get("OIDC_ISSUER", "")
        self.oidc_audience = os.environ.get("OIDC_AUDIENCE", "")
        self.allowed_origins = [
            o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()
        ]

        self.approvals_lock = threading.Lock()
        self.approvals: dict[str, PendingApproval] = {}

        self.sessions_lock = threading.Lock()
        self.sessions: dict[str, list[tuple[str, str]]] = {}

        self.jwks_lock = threading.Lock()
        self.cached_jwks: str | None = None
        self.cached_jwks_at = 0

        self.tx_seq = 0
        self.tx_lock = threading.Lock()

    def next_tx_id(self) -> str:
        with self.tx_lock:
            self.tx_seq += 1
            return f"tx-py-{now_ms()}-{self.tx_seq}"

    def fetch_jwks(self) -> str | None:
        if self.oidc_jwks_path and os.path.exists(self.oidc_jwks_path):
            return Path(self.oidc_jwks_path).read_text(encoding="utf-8")
        with self.jwks_lock:
            if self.cached_jwks and now_ms() - self.cached_jwks_at < 5000:
                return self.cached_jwks
        if not self.oidc_jwks_url:
            return None
        status, body = http_post_or_get("GET", self.oidc_jwks_url, {"Accept": "application/json"}, None)
        if status != 200 or not body:
            return None
        with self.jwks_lock:
            self.cached_jwks = body
            self.cached_jwks_at = now_ms()
        return body

    def origin_allowed(self, origin: str | None) -> bool:
        if not origin:
            return True
        if origin in (f"http://127.0.0.1:{self.port}", f"http://localhost:{self.port}"):
            return True
        return origin in self.allowed_origins


G = GatewayState()


def http_post_or_get(method: str, url: str, headers: dict[str, str], body: str | None) -> tuple[int, str]:
    u = urlparse(url)
    conn_cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(u.hostname or "127.0.0.1", u.port or (443 if u.scheme == "https" else 80), timeout=15)
    try:
        path = u.path or "/"
        if u.query:
            path += "?" + u.query
        conn.request(method, path, body=body.encode("utf-8") if body is not None else None, headers=headers)
        resp = conn.getresponse()
        data = resp.read().decode("utf-8", errors="replace")
        return resp.status, data
    except Exception as exc:
        return 0, str(exc)
    finally:
        conn.close()


def _parse_param_type(spec: str) -> str:
    s = spec.strip().lower()
    if s.startswith(("integer", "int")):
        return "integer"
    if s.startswith("number"):
        return "number"
    if s.startswith(("boolean", "bool")):
        return "boolean"
    if s.startswith("array"):
        return "array"
    return "string"


def load_cproc(name: str) -> dict[str, Any] | None:
    if not name or ".." in name or "/" in name:
        return None
    p = G.cprocs_dir / f"{name}.cproc"
    if not p.exists():
        return None
    doc = tomllib.loads(p.read_text(encoding="utf-8"))
    contract = doc.get("contract", {})
    allowed_templates = contract.get("allowed_templates") or doc.get("allowed_templates") or []
    dlp_policy = doc.get("dlp", {"enabled": True})
    sys_prompt = (
        doc.get("prompt", {}).get("system")
        or doc.get("system_prompt")
        or doc.get("system")
        or "You are a structured A-HTML assistant. Output valid JSON with template and slots."
    )

    tools: list[dict[str, Any]] = []
    for raw_t in doc.get("tools", doc.get("tool", [])):
        if "parameters" in raw_t and isinstance(raw_t["parameters"], str):
            schema = json.loads(raw_t["parameters"])
        elif "parameters" in raw_t and isinstance(raw_t["parameters"], dict):
            schema = raw_t["parameters"]
        else:
            props = {k: {"type": _parse_param_type(str(v))} for k, v in raw_t.get("params", {}).items()}
            schema = {"type": "object", "properties": props}
            if raw_t.get("required"):
                schema["required"] = list(raw_t["required"])
        tools.append(
            {
                "name": raw_t.get("name", ""),
                "description": raw_t.get("description", ""),
                "effect": raw_t.get("effect", "read"),
                "transport": raw_t.get("transport", "http"),
                "endpoint": raw_t.get("endpoint") or raw_t.get("url") or "",
                "mcp_tool": raw_t.get("mcp_tool") or raw_t.get("name", ""),
                "schema": schema,
            }
        )
    return {
        "name": doc.get("procedure", {}).get("id") or doc.get("name") or name,
        "system_prompt": sys_prompt,
        "allowed_templates": list(allowed_templates),
        "dlp_policy": dlp_policy,
        "tools": tools,
    }


class DvcrHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        pass

    def _send_bytes(self, status: int, content_type: str, data: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def _send_json(self, status: int, obj: Any) -> None:
        self._send_bytes(status, "application/json; charset=utf-8", json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def _send_sse(self, event: str, data: Any) -> None:
        frame = f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8")
        self.wfile.write(frame)
        self.wfile.flush()

    def _authenticate(self) -> tuple[bool, str, str]:
        if G.auth_mode == "oidc":
            auth = self.headers.get("Authorization", "")
            if not auth.lower().startswith("bearer "):
                return False, "", "missing Bearer token"
            jwt = auth[7:].strip()
            jwks = G.fetch_jwks()
            if not jwks:
                return False, "", "unable to fetch JWKS"
            return dvcr.verify_rs256_jwt(jwt, jwks, G.oidc_issuer, G.oidc_audience, int(time.time()))
        actor = self.headers.get("X-Forwarded-User", "").strip() or "anonymous"
        return True, actor, ""

    def _read_body_json(self) -> dict[str, Any] | None:
        cl = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(cl).decode("utf-8") if cl > 0 else "{}"
        try:
            parsed = json.loads(raw or "{}")
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/health":
            procs = sorted(p.stem for p in G.cprocs_dir.glob("*.cproc")) if G.cprocs_dir.exists() else []
            self._send_json(200, {"status": "ok", "ok": True, "runtime": "python", "rfc": "0001-v0.4", "procedures": procs})
        elif path == "/RFC-0001.txt":
            f = G.docs_dir / "RFC-0001.txt"
            if f.exists():
                self._send_bytes(200, "text/plain; charset=utf-8", f.read_bytes())
            else:
                self._send_json(404, {"error": "RFC-0001.txt not found"})
        elif path == "/spec":
            html = (
                "<!doctype html><html><head><meta charset='utf-8'><title>RFC-0001 — A-HTML &amp; DVCR v0.4</title></head>"
                "<body><h1>RFC-0001 v0.4 — A-HTML &amp; DVCR (Python 3 + libdvcr)</h1>"
                "<p><a href='/RFC-0001.txt'>Download RFC-0001.txt</a></p></body></html>"
            )
            self._send_bytes(200, "text/html; charset=utf-8", html.encode("utf-8"))
        else:
            self._send_json(404, {"error": "not found"})

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/cproc/approve":
            self._handle_decision("")
        elif path.startswith("/cproc/tx/") and path.endswith("/decision"):
            tx_id = path[len("/cproc/tx/") : -len("/decision")]
            self._handle_decision(tx_id)
        elif path.startswith("/cproc/"):
            self._handle_cproc(path[len("/cproc/") :])
        else:
            self._send_json(404, {"error": "not found"})

    def _handle_decision(self, url_tx_id: str) -> None:
        if not G.origin_allowed(self.headers.get("Origin")):
            self._send_json(403, {"error": "forbidden origin"})
            return
        ok, actor, err = self._authenticate()
        if not ok:
            self._send_json(401, {"error": err})
            return
        body = self._read_body_json()
        if body is None:
            self._send_json(400, {"error": "invalid JSON"})
            return

        tx_id = url_tx_id or body.get("tx_id") or body.get("txId") or ""
        call_id = body.get("call_id") or body.get("callId") or ""
        decision = body.get("decision") or ""
        token = body.get("approval_token") or body.get("approvalToken") or ""
        approved = decision in ("approve", "approved")

        with G.approvals_lock:
            pa = G.approvals.get(f"{tx_id}:{call_id}")
        if pa is None:
            self._send_json(404, {"error": "pending approval not found"})
            return

        if approved:
            if pa.actor != actor:
                self._send_json(403, {"error": "actor mismatch"})
                return
            if not dvcr.verify_approval(
                G.approval_secret, token, pa.tx_id, pa.call_id, pa.tool, pa.args_json, actor, pa.expires_at, now_ms()
            ):
                self._send_json(403, {"error": "invalid or expired approval token"})
                return

        with pa.cond:
            pa.resolved = True
            pa.approved = approved
            pa.cond.notify_all()
        self._send_json(200, {"ok": True, "status": "approved" if approved else "denied"})

    def _call_llm_streaming(
        self, tx_id: str, req_payload: dict[str, Any], allowed_templates: list[str]
    ) -> dict[str, Any]:
        u = urlparse(G.llm_base_url + "/chat/completions")
        conn_cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        conn = conn_cls(u.hostname or "127.0.0.1", u.port or (443 if u.scheme == "https" else 80), timeout=15)
        headers = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream, application/json",
            "Connection": "close",
        }
        if G.llm_api_key:
            headers["Authorization"] = f"Bearer {G.llm_api_key}"

        tool_calls: dict[int, dict[str, str]] = {}
        raw_content: list[str] = []

        try:
            conn.request("POST", u.path or "/", body=json.dumps(req_payload, ensure_ascii=False).encode("utf-8"), headers=headers)
            resp = conn.getresponse()
            if resp.status != 200:
                return {"ok": False, "error": f"LLM HTTP error {resp.status}"}

            with dvcr.SlotParser(allowed_templates) as parser:
                ctype = (resp.getheader("Content-Type") or "").lower()
                if "text/event-stream" not in ctype:
                    lines = [b"data: " + resp.read()]
                else:
                    lines = resp

                for raw_line in lines:
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if not payload or payload == "[DONE]":
                        continue
                    ev = json.loads(payload)
                    choices = ev.get("choices") or []
                    if not choices:
                        continue
                    delta = choices[0].get("delta") or choices[0].get("message") or {}

                    for tc in delta.get("tool_calls") or []:
                        idx = int(tc.get("index", 0))
                        acc = tool_calls.setdefault(idx, {"id": "", "name": "", "arguments": ""})
                        if tc.get("id"):
                            acc["id"] = tc["id"]
                        fn = tc.get("function") or {}
                        if fn.get("name"):
                            acc["name"] = fn["name"]
                        if fn.get("arguments"):
                            acc["arguments"] += fn["arguments"]

                    content = delta.get("content")
                    if content:
                        raw_content.append(content)
                        for pev in parser.push(content):
                            if pev.get("type") == "template":
                                self._send_sse("template-select", {"tx_id": tx_id, "template": pev["template"]})
                            elif pev.get("type") == "delta":
                                self._send_sse("slot-delta", {"tx_id": tx_id, "slot": pev["slot"], "chunk": pev["delta"]})

                if tool_calls:
                    return {"ok": True, "tool_calls": [tool_calls[k] for k in sorted(tool_calls)]}
                fin = parser.finalize()
                if fin.get("ok"):
                    return {
                        "ok": True,
                        "tool_calls": [],
                        "template": fin["template"],
                        "slots": fin["slots"],
                        "raw_content": "".join(raw_content),
                    }
                return {"ok": False, "error": fin.get("reason", "slot finalize failed")}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        finally:
            conn.close()

    def _handle_cproc(self, cproc_name: str) -> None:
        ok, actor, err = self._authenticate()
        if not ok:
            self._send_json(401, {"error": err})
            return
        spec = load_cproc(cproc_name)
        if spec is None:
            self._send_json(404, {"error": "cproc not found"})
            return
        body = self._read_body_json()
        if body is None:
            self._send_json(400, {"error": "invalid JSON"})
            return

        # 5-rule DLP via libdvcr BEFORE LLM
        bundle: dict[str, Any] = {}
        for k in ("intent", "inputs", "context"):
            if k in body:
                bundle[k] = body[k]
        dlp_res = dvcr.redact_with_policy(bundle, spec["dlp_policy"])
        safe_bundle = dlp_res["redacted"]
        if "intent" in safe_bundle and safe_bundle["intent"]:
            user_msg = str(safe_bundle["intent"])
        elif "inputs" in safe_bundle:
            user_msg = json.dumps(safe_bundle["inputs"], ensure_ascii=False)
        else:
            user_msg = ""
        if "context" in safe_bundle and safe_bundle["context"] is not None:
            user_msg += "\n\nContext:\n" + json.dumps(safe_bundle["context"], ensure_ascii=False)

        use_session = body.get("memory") == "session" and bool(body.get("session_id") or body.get("sessionId"))
        session_id = str(body.get("session_id") or body.get("sessionId") or "")
        allowed_tpls = list(body.get("templates") or spec["allowed_templates"])
        tx_id = str(body.get("tx_id") or body.get("txId") or G.next_tx_id())

        # Start SSE stream
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        self._send_sse("tx-start", {"tx_id": tx_id, "cproc": spec["name"], "actor": actor})

        messages: list[dict[str, Any]] = [{"role": "system", "content": spec["system_prompt"]}]
        if use_session:
            with G.sessions_lock:
                for u_m, a_m in G.sessions.get(session_id, []):
                    messages.append({"role": "user", "content": u_m})
                    messages.append({"role": "assistant", "content": a_m})
        messages.append({"role": "user", "content": user_msg})

        openai_tools = [
            {
                "type": "function",
                "function": {"name": t["name"], "description": t["description"], "parameters": t["schema"]},
            }
            for t in spec["tools"]
        ]

        write_committed = False
        executed_calls: list[dict[str, str]] = []
        repair_hops = 0

        for _ in range(6):
            req_payload: dict[str, Any] = {"model": G.llm_model, "stream": True, "messages": messages}
            if openai_tools:
                req_payload["tools"] = openai_tools

            hr = self._call_llm_streaming(tx_id, req_payload, allowed_tpls)
            if not hr.get("ok"):
                self._send_sse(
                    "partial-commit" if write_committed else "rollback",
                    {"tx_id": tx_id, "reason": hr.get("error", "llm error"), "mutated": write_committed, "executed_calls": executed_calls},
                )
                return

            tcs = hr.get("tool_calls") or []
            if tcs:
                messages.append(
                    {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": [
                            {
                                "id": tc["id"] or "call_1",
                                "type": "function",
                                "function": {"name": tc["name"], "arguments": tc["arguments"] or "{}"},
                            }
                            for tc in tcs
                        ],
                    }
                )

                for tc in tcs:
                    cid = tc["id"] or "call_1"
                    args_raw = tc["arguments"] or "{}"
                    tool = next((t for t in spec["tools"] if t["name"] == tc["name"]), None)
                    if tool is None:
                        self._send_sse(
                            "partial-commit" if write_committed else "rollback",
                            {"tx_id": tx_id, "reason": "unknown tool", "mutated": write_committed, "executed_calls": executed_calls},
                        )
                        return

                    # Deterministic Tool Schema Pre-Validation + 1-Hop Repair
                    val_errs = dvcr.validate_tool_args(args_raw, tool["schema"])
                    if val_errs:
                        if repair_hops < 1:
                            repair_hops += 1
                            messages.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": cid,
                                    "content": json.dumps(
                                        {"validation_errors": val_errs, "instruction": "Fix arguments and retry."},
                                        ensure_ascii=False,
                                    ),
                                }
                            )
                            continue
                        self._send_sse(
                            "partial-commit" if write_committed else "rollback",
                            {"tx_id": tx_id, "reason": "tool schema validation failed", "mutated": write_committed, "executed_calls": executed_calls},
                        )
                        return

                    # Cryptographic HITL Gate for effect="write"
                    approved_by = ""
                    if tool["effect"] == "write":
                        exp_at = now_ms() + 300_000
                        args_sha = dvcr.hash_args(args_raw)
                        tok = dvcr.sign_approval(G.approval_secret, tx_id, cid, tool["name"], args_raw, actor, exp_at)
                        pa = PendingApproval(tx_id, cid, tool["name"], args_raw, actor, exp_at)
                        key = f"{tx_id}:{cid}"
                        with G.approvals_lock:
                            G.approvals[key] = pa

                        self._send_sse(
                            "approval-required",
                            {
                                "tx_id": tx_id,
                                "call_id": cid,
                                "tool": tool["name"],
                                "args": json.loads(args_raw),
                                "args_sha256": args_sha,
                                "actor": actor,
                                "expires_at": exp_at,
                                "approval_token": tok,
                            },
                        )

                        with pa.cond:
                            pa.cond.wait_for(lambda: pa.resolved, timeout=60.0)
                            was_approved = pa.resolved and pa.approved
                        with G.approvals_lock:
                            G.approvals.pop(key, None)

                        if not was_approved:
                            self._send_sse(
                                "partial-commit" if write_committed else "rollback",
                                {"tx_id": tx_id, "reason": "user_denied", "mutated": write_committed, "executed_calls": executed_calls},
                            )
                            return
                        approved_by = actor

                    # Execute Tool (HTTP or MCP JSON-RPC 2.0)
                    idem_key = f"{tx_id}:{cid}"
                    hdrs = {
                        "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream",
                        "X-Idempotency-Key": idem_key,
                        "X-AHTML-Actor": actor,
                    }
                    if approved_by:
                        hdrs["X-AHTML-Approved-By"] = approved_by

                    if tool["transport"] == "mcp":
                        rpc_body = json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "id": 1,
                                "method": "tools/call",
                                "params": {
                                    "name": tool["mcp_tool"],
                                    "arguments": json.loads(args_raw),
                                    "_meta": {"idempotencyKey": idem_key, "txId": tx_id, "actor": actor},
                                },
                            },
                            ensure_ascii=False,
                        )
                        status, t_body = http_post_or_get("POST", tool["endpoint"], hdrs, rpc_body)
                    else:
                        status, t_body = http_post_or_get("POST", tool["endpoint"], hdrs, args_raw)

                    if 200 <= status < 300 and tool["effect"] == "write":
                        write_committed = True
                        executed_calls.append({"call_id": cid, "tool": tool["name"]})

                    messages.append({"role": "tool", "tool_call_id": cid, "content": t_body or "{}"})
                continue

            # Commit!
            if use_session:
                with G.sessions_lock:
                    G.sessions.setdefault(session_id, []).append((user_msg, hr.get("raw_content", "{}")))
            self._send_sse(
                "commit",
                {
                    "tx_id": tx_id,
                    "template": hr["template"],
                    "slots": hr["slots"],
                    "mutated": write_committed,
                    "executed_calls": executed_calls,
                },
            )
            return


def run_vectors(vdir: Path) -> int:
    # 1. slot-parser.json
    doc = json.loads((vdir / "slot-parser.json").read_text(encoding="utf-8"))
    for c in doc["cases"]:
        with dvcr.SlotParser(c.get("allowed_templates", []), c.get("allowed_slots", [])) as sp:
            for ch in c["chunks"]:
                sp.push(ch)
            fin = sp.finalize()
        exp_ok = not c["expect_error"]
        assert fin["ok"] == exp_ok, f"slot-parser {c['name']}: {fin}"
        if exp_ok:
            assert fin["template"] == c["expect_template"]
            assert fin["slots"] == c["expect_slots"]
    print("  ✓ slot-parser.json")

    # 2. dlp.json
    doc = json.loads((vdir / "dlp.json").read_text(encoding="utf-8"))
    for c in doc["cases"]:
        res = dvcr.redact_with_policy(c["input"], c["policy"])
        assert res["redacted"] == c["expect_redacted"], f"dlp {c['name']}: {res}"
        assert res["hits"] == c["expect_hits"], f"dlp hits {c['name']}: {res}"
    print("  ✓ dlp.json")

    # 3. approval-hmac.json
    doc = json.loads((vdir / "approval-hmac.json").read_text(encoding="utf-8"))
    args_s = json.dumps(doc["args"], ensure_ascii=False)
    assert dvcr.canonical_json(args_s) == doc["expect_canonical_json"]
    assert dvcr.hash_args(args_s) == doc["expect_args_sha256"]
    ctx = doc["context"]
    tok = dvcr.sign_approval(doc["secret"], ctx["txId"], ctx["callId"], ctx["tool"], args_s, ctx["actor"], ctx["expiresAt"])
    assert tok == doc["expect_approval_token"]
    for vc in doc["verify_cases"]:
        ov = vc.get("override", {})
        aj = '{"tampered":true}' if "argsHash" in ov else args_s
        ok = dvcr.verify_approval(
            doc["secret"],
            ov.get("token", tok),
            ctx["txId"],
            ctx["callId"],
            ctx["tool"],
            aj,
            ov.get("actor", ctx["actor"]),
            ctx["expiresAt"],
            vc["now_ms"],
        )
        assert ok == vc["expect_ok"], f"verify {vc['name']}"
    print("  ✓ approval-hmac.json")

    # 4. tool-validator.json
    doc = json.loads((vdir / "tool-validator.json").read_text(encoding="utf-8"))
    for c in doc["cases"]:
        errs = dvcr.validate_tool_args(c["args"], doc["schema"])
        assert (errs is None) == c["expect_ok"], f"validator {c['name']}: {errs}"
    print("  ✓ tool-validator.json")

    print("PASS: 4/4 shared DVCR conformance JSON vectors passed in dvcr-py (Python 3 + libdvcr)!")
    return 0


def main() -> int:
    if len(sys.argv) >= 3 and sys.argv[1] == "--test-vectors":
        return run_vectors(Path(sys.argv[2]))

    ThreadingHTTPServer.allow_reuse_address = True
    srv = ThreadingHTTPServer((G.host, G.port), DvcrHandler)
    print(f"dvcr-py (Python 3 + libdvcr / RFC-0001 v0.4) listening on http://{G.host}:{G.port}", flush=True)
    srv.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
