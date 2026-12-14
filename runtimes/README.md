# DVCR Multi-Language Runtimes (RFC-0001 v0.4)

A-HTML & DVCR (`Draft -> Verify -> Commit / Rollback`) is a language-agnostic wire protocol over standard HTML5, HTTP/1.1 + SSE, JSON, and TOML (`.cproc`). Every runtime below implements the complete RFC-0001 v0.4 security and transaction contract with **zero external dependencies** and is verified against the exact same **4 shared JSON test vectors** and **10-suite black-box HTTP/SSE Conformance TCK** (`conformance/runner.mjs`).

## Conformance Capabilities (All 8 Runtimes)

- Streaming `IncrementalSlotParser` (chunked UTF-8, split `\uXXXX` escapes, unauthorized template blocking, out-of-order `slots` buffering)
- Server-side 5-rule DLP redaction before LLM (`secret_token`, `credit_card` Luhn, `tr_tckn` mod-10, `iban`, `private_ip`)
- Deterministic JSON Schema tool pre-validation + 1-hop automatic repair
- Cryptographic HITL approval (`canonicalJson` + SHA-256 + constant-time HMAC-SHA256 + CSRF `Origin` check + actor binding + TTL)
- `X-Idempotency-Key` (`<tx_id>:<call_id>`) on HTTP tools & `_meta.idempotencyKey` on MCP Streamable HTTP (`transport="mcp"`, JSON-RPC 2.0)
- `partial-commit` vs clean `rollback` state machine
- Commit-only session memory (`memory="session"`)
- Zero-dependency OIDC / JWKS `RS256` JWT authentication (`AUTH_MODE=oidc`, rejecting `alg:none`, `HS256`, expired/tampered tokens, and spoofed headers)

## Directory Layout & Build Commands

| Runtime | Directory | External Deps | Build & Vector Test |
|---|---|---|---|
| **Node.js (Ref)** | `src/` | `0` npm packages | `npm test && npm run conformance` |
| **Go** | [`dvcr-go/`](./dvcr-go/) | `0` Go modules | `go -C runtimes/dvcr-go test ./... && bash runtimes/dvcr-go/build-all.sh` |
| **Java 21** | [`dvcr-java/`](./dvcr-java/) | `0` Maven JARs | `javac` + `jar` (Virtual Threads, `java.net.http`, `java.security`) -> `dist/dvcr-java.jar` |
| **C# (.NET)** | [`dvcr-net/`](./dvcr-net/) | `0` NuGet packages | `dotnet build -c Release runtimes/dvcr-net/dvcr-net.csproj` |
| **Rust** | [`dvcr-rs/`](./dvcr-rs/) | `0` Cargo crates | `rustc --edition 2021 -O runtimes/dvcr-rs/src/main.rs -o dist/dvcr-rs-darwin-arm64` |
| **C11 (`libdvcr`)** | [`dvcr-c/`](./dvcr-c/) | `0` external libs | `make -C runtimes/dvcr-c all test` (builds `libdvcr.a`, `libdvcr.dylib`, `dvcr-c`) |
| **C++20 (RAII)** | [`dvcr-cpp/`](./dvcr-cpp/) | `0` external libs | `make -C runtimes/dvcr-cpp all test` (wraps `libdvcr` C ABI with `include/dvcr.hpp`) |
| **Python 3 (FFI)** | [`dvcr-py/`](./dvcr-py/) | `0` pip packages | `python3 runtimes/dvcr-py/dvcr_gateway.py --test-vectors conformance/vectors` |

## Running the Full 8-Runtime Conformance Matrix

```bash
npm run conformance:all
```

## Reusable C ABI (`libdvcr`)

`runtimes/dvcr-c/include/dvcr.h` exports the deterministic DVCR security core (`dvcr_canonical_json`, `dvcr_sign_approval`, `dvcr_verify_approval`, `dvcr_redact_with_policy`, `dvcr_slot_parser_*`, `dvcr_validate_tool_args`, `dvcr_verify_rs256_jwt`) as a ~69 KB zero-dependency shared/static library (`libdvcr.dylib` / `libdvcr.a`) for embedding into C/C++ gateways, NGINX/Envoy modules, `llama.cpp`, SCADA/OT appliances, or FFI bindings.
