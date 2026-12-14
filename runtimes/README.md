# DVCR Multi-Language Runtimes (`RFC-0001 Protocol v0.4`)

A-HTML & DVCR (`Draft -> Verify -> Commit / Rollback`) is a language-agnostic wire protocol over standard HTML5, HTTP/1.1 + SSE, JSON, and TOML (`.cproc`). Every runtime below implements the complete RFC-0001 Protocol v0.4 security and transaction contract with **zero external dependencies** and is verified against the exact same **4 shared JSON test vectors** and **10-suite black-box HTTP/SSE Conformance TCK** (`conformance/runner.mjs`).

## Per-Runtime Usage Guides (Standalone · Sidecar · Embedded Library)

Each runtime README documents three adoption paths: **(1) 1-command standalone gateway**, **(2) enterprise sidecar next to existing apps**, and **(3) embedded zero-dependency security library**:

| Runtime | Usage Guide (EN / TR) | External Deps | Artifact Size | Conformance TCK |
| :--- | :--- | :--- | :--- | :--- |
| **Node.js (Ref)** | [`../README.md`](../README.md) | `0` npm packages | Reference JS | **PASS (10/10)** |
| **Go (Static)** | [EN](./dvcr-go/README.md) · [TR](./dvcr-go/README.tr.md) | `0` Go modules | `7.05 MB` *(macOS/Linux/Win)* | **PASS (10/10)** |
| **Java 21 (VT)** | [EN](./dvcr-java/README.md) · [TR](./dvcr-java/README.tr.md) | `0` Maven JARs | `58 KB` (`dvcr-java.jar`) | **PASS (10/10)** |
| **C# (.NET 11)** | [EN](./dvcr-net/README.md) · [TR](./dvcr-net/README.tr.md) | `0` NuGet packages | `103 KB` (`dvcr-net.dll`) | **PASS (10/10)** |
| **Rust (Pure)** | [EN](./dvcr-rs/README.md) · [TR](./dvcr-rs/README.tr.md) | `0` Cargo crates | `990 KB` *(pure SHA256/RSA)* | **PASS (10/10)** |
| **C11 (`libdvcr`)** | [EN](./dvcr-c/README.md) · [TR](./dvcr-c/README.tr.md) | `0` external libs | `121 KB` *(+ `69 KB` C ABI)* | **PASS (10/10)** |
| **C++20 (RAII)** | [EN](./dvcr-cpp/README.md) · [TR](./dvcr-cpp/README.tr.md) | `0` external libs | `212 KB` *(wraps `libdvcr`)* | **PASS (10/10)** |
| **Python 3 (FFI)** | [EN](./dvcr-py/README.md) · [TR](./dvcr-py/README.tr.md) | `0` `pip` packages | `69 KB` *(`ctypes` + `libdvcr`)* | **PASS (10/10)** |

## Conformance Capabilities (All 8 Runtimes)

- Streaming `IncrementalSlotParser` (chunked UTF-8, split `\uXXXX` escapes, unauthorized template blocking, out-of-order `slots` buffering)
- Server-side 5-rule DLP redaction before LLM (`secret_token`, `credit_card` Luhn, `tr_tckn` mod-10, `iban`, `private_ip`)
- Deterministic JSON Schema tool pre-validation + 1-hop automatic repair
- Cryptographic HITL approval (`canonicalJson` + SHA-256 + constant-time HMAC-SHA256 + CSRF `Origin` check + actor binding + TTL)
- `X-Idempotency-Key` (`<tx_id>:<call_id>`) on HTTP tools & `_meta.idempotencyKey` on MCP Streamable HTTP (`transport="mcp"`, JSON-RPC 2.0)
- `partial-commit` vs clean `rollback` state machine
- Commit-only session memory (`memory="session"`)
- Zero-dependency OIDC / JWKS `RS256` JWT authentication (`AUTH_MODE=oidc`, rejecting `alg:none`, `HS256`, expired/tampered tokens, and spoofed headers)

## Running the Full 8-Runtime Conformance Matrix

```bash
npm run conformance:all
```

## Reusable C ABI (`libdvcr`)

[`dvcr-c/include/dvcr.h`](./dvcr-c/include/dvcr.h) exports the deterministic DVCR security core (`dvcr_canonical_json`, `dvcr_sign_approval`, `dvcr_verify_approval`, `dvcr_redact_with_policy`, `dvcr_slot_parser_*`, `dvcr_validate_tool_args`, `dvcr_verify_rs256_jwt`) as a `69 KB` zero-dependency shared/static library (`libdvcr.dylib` / `libdvcr.a`) — proven in real-world bindings by both [`dvcr-cpp`](./dvcr-cpp/include/dvcr.hpp) (C++20 RAII) and [`dvcr-py`](./dvcr-py/dvcr_lib.py) (Python 3 `ctypes`).
