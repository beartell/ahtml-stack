# `dvcr-rs` — Pure-Rust Zero-Crate DVCR Gateway (`RFC-0001 Protocol v0.4`)

**Language:** English · [Türkçe](README.tr.md)

**`0` Cargo crates** (`[dependencies]` in `Cargo.toml` is completely empty). Pure Rust `std` implementation of FIPS 180-4 SHA-256, HMAC-SHA256, BigUint `RS256` OIDC verification, 5-rule DLP, chunked UTF-8 slot parser, JSON Schema validator, and multi-threaded HTTP/1.1 + SSE server. Single binary: **`990 KB`** (< 1 MB).

---

## 1. Quick Start (Standalone <1 MB Native Binary)

Requires zero runtime dependencies or shared libraries:

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
LLM_DEFER_SCHEMA_ON_TOOLS=1 \
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:8080 \
APPROVAL_HMAC_SECRET=replace-with-a-long-random-secret \
./dvcr-rs-darwin-arm64

curl http://127.0.0.1:3000/health
```

**Air-Gapped OIDC (`RS256`) mode:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-rs-darwin-arm64
```

---

## 2. High-Assurance OT/Edge & Axum / Actix-Web Sidecar

Designed for defense, OT/SCADA edge appliances, and low-latency Axum/Actix services requiring memory safety, zero GC pauses, and zero supply-chain footprint:

- Proxy `/cproc/*` from Envoy or NGINX to `dvcr-rs` (`127.0.0.1:3000`).
- Full DLP + schema validation + cryptographic HITL + MCP/HTTP execution completes in **1.7–4.7 ms**.
- **Zero third-party SBOM footprint** — not a single external crate to audit or patch.

---

## 3. Embed as Rust Modules in Your Crate

Include `runtimes/dvcr-rs/src/{json,crypto,dlp,slot_parser,validator,oidc,toml}.rs` directly in your project:

```rust
mod crypto;
mod dlp;
mod json;

use crypto::{hash_args, sign_approval, verify_approval, ApprovalContext};
use dlp::{redact_payload, DlpPolicy};
use json::Value;

fn example() {
    // 1. 5-rule deterministic DLP redaction
    let input = Value::parse(r#"{"prompt":"ID 10000000146, OT IP 10.44.8.19"}"#).unwrap();
    let policy = DlpPolicy {
        enabled: true,
        rules: vec!["secret_token".into(), "credit_card".into(), "tr_tckn".into(), "iban".into(), "private_ip".into()],
    };
    let (redacted, hits) = redact_payload(&input, &policy);
    println!("redacted={} hits={:?}", redacted.to_canonical_json(), hits);

    // 2. Canonical JSON + HMAC-SHA256 HITL approval
    let args = Value::parse(r#"{"id":"104","status":"Paid"}"#).unwrap();
    let ctx = ApprovalContext {
        tx_id: "tx-101".into(),
        call_id: "call-1".into(),
        tool: "approve_invoice".into(),
        args_hash: hash_args(&args),
        actor: "op@beartell.com".into(),
        expires_at: 2_000_000_000_000,
    };
    let token = sign_approval(&ctx, "secret-key");
    assert!(verify_approval(&token, &ctx, "secret-key", 1_999_999_999_000).is_ok());
}
```

---

## Build & Conformance Test

```bash
# Compiles directly with rustc — even Cargo is optional:
rustc --edition 2021 -O runtimes/dvcr-rs/src/main.rs -o dist/dvcr-rs-darwin-arm64

# 4/4 shared JSON vectors
./dist/dvcr-rs-darwin-arm64 --test-vectors conformance/vectors

# 10/10 RFC-0001 Protocol v0.4 Black-Box Conformance TCK
node conformance/runner.mjs --runtime rust --bin dist/dvcr-rs-darwin-arm64
```
