# `dvcr-py` — Zero-`pip` Python 3 DVCR Gateway & Library (`RFC-0001 Protocol v0.4`)

**Language:** English · [Türkçe](README.tr.md)

**`0` `pip` packages** (no `requirements.txt`, no `cryptography`, no `PyJWT`, no `pydantic`). Uses only Python 3.11+ standard library (`ctypes`, `tomllib`, `http.server`, `http.client`, `threading`) bound to the **`69 KB` `libdvcr` C ABI** core.

---

## 1. Quick Start (Standalone Python 3 Gateway)

Place `dvcr_gateway.py`, `dvcr_lib.py`, and `libdvcr-darwin-arm64.dylib` (or `libdvcr.so` on Linux) together — or point `LIBDVCR_PATH` to the shared library:

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
APPROVAL_HMAC_SECRET=replace-with-a-long-random-secret \
CPROCS_DIR=./cprocs \
DOCS_DIR=./docs \
LIBDVCR_PATH=./dist/libdvcr-darwin-arm64.dylib \
python3 runtimes/dvcr-py/dvcr_gateway.py

curl http://127.0.0.1:3000/health
```

**Enterprise OIDC (`RS256`) mode (without installing `PyJWT` or `cryptography`):**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_URL=https://sso.company.com/realms/prod/protocol/openid-connect/certs \
OIDC_ISSUER=https://sso.company.com/realms/prod \
OIDC_AUDIENCE=dvcr-gateway \
python3 runtimes/dvcr-py/dvcr_gateway.py
```

---

## 2. Sidecar Next to FastAPI / Django / Flask ML Services

Place `dvcr-py` in front of existing Python ML/data APIs:
- Add `<script type="module" src="/ahtml.js">` and `<agent src="/cproc/...">` to your frontend template.
- Point `.cproc` `[[tools]]` to your existing FastAPI endpoint (`http://127.0.0.1:8000/api/...`):
  ```python
  from fastapi import FastAPI, Header

  app = FastAPI()

  @app.post("/api/orders/approve")
  def approve_order(
      payload: dict,
      x_idempotency_key: str = Header(...),
      x_ahtml_actor: str = Header(...),
      x_ahtml_approved_by: str = Header(...),
  ):
      return service.approve_once(x_idempotency_key, payload, x_ahtml_actor, x_ahtml_approved_by)
  ```

---

## 3. Embed `dvcr_lib.py` Directly in FastAPI / Django / Python Scripts

Import `dvcr_lib` with zero `pip install` steps to invoke the C-speed `libdvcr` security core directly:

```python
import time
import dvcr_lib as dvcr

# 1. 5-rule deterministic DLP redaction
res = dvcr.redact_with_policy(
    {"prompt": "ID 10000000146, OT IP 10.44.8.19"},
    {"enabled": True, "rules": ["secret_token", "credit_card", "tr_tckn", "iban", "private_ip"]},
)
print("Redacted:", res["redacted"], "Hits:", res["hits"])

# 2. Cryptographic HITL approval signing & verification
args_json = '{"id":"104","status":"Paid"}'
expires_at = int(time.time() * 1000) + 300_000
token = dvcr.sign_approval("secret-key", "tx-101", "call-1", "approve_order", args_json, "op@beartell.com", expires_at)
ok = dvcr.verify_approval("secret-key", token, "tx-101", "call-1", "approve_order", args_json, "op@beartell.com", expires_at, int(time.time() * 1000))
assert ok

# 3. Context-manager Streaming SlotParser
with dvcr.SlotParser(["summary-card"], ["title"]) as sp:
    events = sp.push('{"template":"summary-card","slots":{"title":"Done"}}')
    final = sp.finalize()
    print("Final:", final)

# 4. OIDC RS256 verification (zero external JWT packages)
ok, actor, err = dvcr.verify_rs256_jwt(jwt_token, jwks_json, "https://sso.corp.local", "dvcr-gateway", int(time.time()))
```

---

## Vector & Conformance Test

```bash
python3 runtimes/dvcr-py/dvcr_gateway.py --test-vectors conformance/vectors
node conformance/runner.mjs --runtime python --bin python3 --arg runtimes/dvcr-py/dvcr_gateway.py
```
