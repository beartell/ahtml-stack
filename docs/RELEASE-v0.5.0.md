# A-HTML & DVCR v0.5.0 — 8 Zero-Dependency Polyglot Runtimes, `libdvcr` C ABI & Conformance TCK

`v0.5.0` proves that **A-HTML (`RFC-0001`)** and **DVCR (`Draft -> Verify -> Commit / Rollback`)** are a true language-agnostic wire protocol — just like **HTML + HTTP**.

The exact same zero-JS A-HTML pages (`public/ahtml.js`, `3.79 KB` gzip) and `.cproc` contracts now run identically across **8 zero-dependency DVCR server runtimes**, all verified by a shared **Language-Agnostic Conformance TCK** (`4` shared JSON vectors + `10` black-box HTTP/SSE suites).

---

## 8 / 8 Zero-Dependency DVCR Conformance Matrix (`npm run conformance:all`)

Measured on Apple M4 (`RFC-0001 Protocol v0.4` — all 10 black-box suites including streaming chunked UTF-8 SSE, 5-rule DLP, HMAC-SHA256 HITL, 1-hop JSON Schema self-repair, `partial-commit`, MCP Streamable HTTP JSON-RPC 2.0, commit-only session memory, and OIDC/JWKS `RS256`):

| Runtime | External Deps | Artifact Size | Shared Vectors | Conformance TCK | Wall Time |
| :--- | :--- | :--- | :--- | :--- | ---: |
| **Node.js (Ref)** | `0` npm packages | Reference JS | 4 / 4 (`55/55` unit) | **PASS (10/10)** | `187 ms` |
| **Go (Static)** | `0` Go modules | `7.05 MB` *(macOS/Linux/Win)* | 4 / 4 | **PASS (10/10)** | `324 ms` |
| **Java 21 (VT)** | `0` Maven JARs | `58 KB` (`dvcr-java.jar`) | 4 / 4 | **PASS (10/10)** | `1507 ms` |
| **C# (.NET 11)** | `0` NuGet packages | `103 KB` (`dvcr-net.dll`) | 4 / 4 | **PASS (10/10)** | `998 ms` |
| **Rust (Pure)** | `0` Cargo crates | `990 KB` *(pure SHA256/RSA)* | 4 / 4 | **PASS (10/10)** | `332 ms` |
| **C11 (`libdvcr`)** | `0` external libs | `121 KB` *(+ `69 KB` C ABI)* | 4 / 4 | **PASS (10/10)** | `363 ms` |
| **C++20 (RAII)** | `0` external libs | `212 KB` *(wraps `libdvcr`)* | 4 / 4 | **PASS (10/10)** | `403 ms` |
| **Python 3 (FFI)** | `0` `pip` packages | `69 KB` *(`ctypes` + `libdvcr`)* | 4 / 4 | **PASS (10/10)** | `4567 ms` |

---

## Highlights

### 1. Language-Agnostic DVCR Conformance TCK (`conformance/`)
- **4 Shared JSON Vectors:** `slot-parser.json`, `dlp.json`, `approval-hmac.json`, `tool-validator.json` — guaranteeing bit-for-bit identical canonical JSON, SHA-256, HMAC-SHA256, DLP redaction, and streaming slot parsing across every language.
- **10 Black-Box HTTP/SSE Suites (`conformance/runner.mjs`):** Spawns any DVCR gateway binary against shared Mock LLM, Mock HTTP Tool, Mock MCP, and local RSA-2048 JWKS servers.
- **Single-Command Matrix:** Run `npm run conformance:all` to validate all 8 runtimes end-to-end.

### 2. Core-Once, Bind-Many C11 ABI (`libdvcr` — `69 KB`, `0` External Libraries)
- `runtimes/dvcr-c/include/dvcr.h` exports pure-C11 FIPS 180-4 SHA-256, HMAC-SHA256, BigUint `RS256` OIDC verification, 5-rule DLP, streaming slot parser, and JSON Schema validator with **zero external library dependencies (not even OpenSSL)**.
- Proven in production bindings by both **`dvcr-cpp`** (`runtimes/dvcr-cpp/include/dvcr.hpp`, idiomatic C++20 RAII) and **`dvcr-py`** (`runtimes/dvcr-py/dvcr_lib.py`, Python 3 stdlib `ctypes`).

### 3. Single-Binary Air-Gap Sidecar (`dvcr-go`)
- Cross-compiled `CGO_ENABLED=0` static binaries for macOS ARM64 (`7.05 MB`), Linux AMD64 (`7.4 MB`), and Windows AMD64 (`7.6 MB`) — drop in front of legacy Java/SAP/.NET/PHP portals without installing Node.js or any runtime.

### 4. Windows & `llama.cpp` Developer Experience
- `.env.example` now defaults `LLM_DEFER_SCHEMA_ON_TOOLS=1` for seamless out-of-the-box compatibility with local `llama.cpp` servers (`response_format` + `tools` two-step handoff), with helpful gateway diagnostics and cross-platform `node --test test`.

---

## Quick Verification

```bash
npm test                  # 55 / 55 reference tests
npm run conformance       # 10 / 10 black-box TCK (Node.js)
npm run conformance:all   # 8 / 8 polyglot DVCR conformance matrix
```

---

## License & Maintainer

- **License:** MIT (`LICENSE`)
- **Maintainer:** Beartell — [https://www.beartell.com](https://www.beartell.com)
