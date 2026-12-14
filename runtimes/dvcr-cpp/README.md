# `dvcr-cpp` — C++20 RAII DVCR Gateway & Library (`RFC-0001 Protocol v0.4`)

**Language:** English · [Türkçe](README.tr.md)

**`0` external C++ libraries** (no Boost, no OpenSSL, no third-party JSON library). Wraps the `libdvcr` C ABI in modern **C++20 RAII** ([`include/dvcr.hpp`](include/dvcr.hpp)) with `std::thread`, `std::mutex`, and `std::condition_variable`. Single binary: **`212 KB`**.

---

## 1. Quick Start (Standalone C++20 Gateway)

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
APPROVAL_HMAC_SECRET=replace-with-a-long-random-secret \
CPROCS_DIR=./cprocs \
DOCS_DIR=./docs \
./dvcr-cpp-darwin-arm64

curl http://127.0.0.1:3000/health
```

**Air-Gapped OIDC (`RS256`) mode:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-cpp-darwin-arm64
```

---

## 2. Sidecar Next to C++ / Qt / gRPC / `llama.cpp` Services

Ideal for industrial control consoles (Qt), high-frequency C++ gRPC backends, or directly paired with `llama.cpp`:
- All C allocations are automatically managed via `dvcr::UniqueCStr` and RAII destructors.
- Verified `[[tools]]` calls reach your internal HTTP/MCP services carrying `X-Idempotency-Key`, `X-AHTML-Actor`, and `X-AHTML-Approved-By`.

---

## 3. Embed the Header-Only C++20 RAII Library (`dvcr.hpp`)

Include [`include/dvcr.hpp`](include/dvcr.hpp) and link against `libdvcr.a`:

```cpp
#include <iostream>
#include "dvcr.hpp"

int main() {
    // 1. 5-rule deterministic DLP redaction
    std::string policy = R"({"enabled":true,"rules":["secret_token","credit_card","tr_tckn","iban","private_ip"]})";
    std::string dlp = dvcr::DlpRedactor::redact_with_policy(
        R"({"note":"ID 10000000146, OT IP 10.44.8.19"})", policy);
    std::cout << "DLP: " << dlp << "\n";

    // 2. Cryptographic HITL approval signing & verification
    dvcr::ApprovalSigner signer("secret-key");
    std::string args = R"({"id":"104","status":"Paid"})";
    std::string token = signer.sign("tx-101", "call-1", "approve_invoice", args, "op@beartell.com", 2000000000000LL);
    bool ok = signer.verify(token, "tx-101", "call-1", "approve_invoice", args, "op@beartell.com", 2000000000000LL, 1999999999000LL);
    std::cout << "Approved: " << std::boolalpha << ok << "\n";

    // 3. RAII Streaming SlotParser
    dvcr::SlotParser parser({"summary-card"}, {"title"});
    parser.push(R"({"template":"summary-card","slots":{"title":"Done"}})");
    std::cout << "Final: " << parser.finalize() << "\n";

    // 4. Deterministic JSON Schema tool validation
    auto errs = dvcr::ToolValidator::validate(args, R"({"type":"object","required":["id","status"]})");
    std::cout << "Schema valid: " << (!errs.has_value()) << "\n";
}
```

Compile:
```bash
c++ -std=c++20 -O2 app.cpp -Iruntimes/dvcr-cpp/include -Iruntimes/dvcr-c/include runtimes/dvcr-c/build/libdvcr.a -lm -o app
```

---

## Build & Conformance Test

```bash
make -C runtimes/dvcr-cpp all test
node conformance/runner.mjs --runtime cpp --bin dist/dvcr-cpp-darwin-arm64
```
