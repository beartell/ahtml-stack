# `dvcr-c` & `libdvcr` — C11 Zero-Dependency DVCR Core & Gateway (`RFC-0001 Protocol v0.4`)

**Language:** English · [Türkçe](README.tr.md)

**`0` external libraries — not even OpenSSL.** Pure C11 + POSIX (`-lpthread -lm`) implementing FIPS 180-4 SHA-256, HMAC-SHA256, BigUint `RS256` OIDC verification, 5-rule DLP, chunked UTF-8 slot parser, and JSON Schema validation:
- **`dvcr-c`** (full HTTP/1.1 + SSE Gateway): **`121 KB`**
- **`libdvcr.dylib` / `libdvcr.a`** (reusable C ABI library): **`69 KB`**

---

## 1. Quick Start (121 KB Standalone Gateway)

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
APPROVAL_HMAC_SECRET=replace-with-a-long-random-secret \
CPROCS_DIR=./cprocs \
DOCS_DIR=./docs \
./dvcr-c-darwin-arm64

curl http://127.0.0.1:3000/health
```

**Air-Gapped OIDC (`RS256`) mode:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-c-darwin-arm64
```

---

## 2. Embedded OT/SCADA, NGINX Module, or `llama-server` Sidecar

With a `121 KB` footprint and zero external shared library dependencies, `dvcr-c` runs seamlessly:
- On constrained ARM/Linux industrial edge gateways (PLC/SCADA data diodes, plant DMZ hosts),
- Directly in front of a local `llama-server` process as a minimal transactional security valve,
- Inside minimal NGINX/Envoy sidecars with virtually zero memory overhead.

---

## 3. Embed the `libdvcr` C ABI Library in Your Application

Include [`include/dvcr.h`](include/dvcr.h) and link against `libdvcr.a` or `libdvcr.dylib` (`-ldvcr -lm`) from C — or bind via FFI from Python, Swift, Zig, or Ruby:

```c
#include <stdio.h>
#include "dvcr.h"

int main(void) {
    /* 1. 5-rule deterministic DLP redaction */
    const char *policy = "{\"enabled\":true,\"rules\":[\"secret_token\",\"credit_card\",\"tr_tckn\",\"iban\",\"private_ip\"]}";
    char *dlp_res = dvcr_redact_with_policy("{\"prompt\":\"ID 10000000146, OT IP 10.44.8.19\"}", policy);
    printf("DLP: %s\n", dlp_res);
    dvcr_free(dlp_res);

    /* 2. Cryptographic HITL approval signing & verification */
    const char *args = "{\"id\":\"104\",\"status\":\"Paid\"}";
    char *token = dvcr_sign_approval("secret-key", "tx-101", "call-1", "approve_invoice", args, "op@beartell.com", 2000000000000LL);
    int ok = dvcr_verify_approval("secret-key", token, "tx-101", "call-1", "approve_invoice", args, "op@beartell.com", 2000000000000LL, 1999999999000LL);
    printf("HITL valid=%d token=%s\n", ok, token);
    dvcr_free(token);

    /* 3. Chunked UTF-8 streaming slot parser */
    const char *tpls[] = { "summary-card" };
    dvcr_slot_parser_t *sp = dvcr_slot_parser_new(tpls, 1);
    char *ev1 = dvcr_slot_parser_push(sp, "{\"template\":\"summary-card\",\"slots\":{\"title\":\"Hel", 48);
    char *ev2 = dvcr_slot_parser_push(sp, "lo\"}}", 5);
    char *fin = dvcr_slot_parser_finalize(sp);
    printf("Final: %s\n", fin);
    dvcr_free(ev1); dvcr_free(ev2); dvcr_free(fin);
    dvcr_slot_parser_free(sp);
    return 0;
}
```

Compile:
```bash
cc -std=c11 -O2 app.c -Iruntimes/dvcr-c/include runtimes/dvcr-c/build/libdvcr.a -lm -o app
```

---

## Build & Conformance Test

```bash
make -C runtimes/dvcr-c all test
node conformance/runner.mjs --runtime c --bin dist/dvcr-c-darwin-arm64
```
