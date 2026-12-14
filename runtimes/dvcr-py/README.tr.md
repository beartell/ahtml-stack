# `dvcr-py` — Python 3 Sıfır `pip` Paketli DVCR Gateway & Kütüphanesi (`RFC-0001 Protokol v0.4`)

**Dil:** [English](README.md) · Türkçe

**`0` `pip` paketi** (`requirements.txt` boş). Yalnızca Python 3.11+ standart kütüphanesi (`ctypes`, `tomllib`, `http.server`, `http.client`, `threading`) + **`69 KB` `libdvcr` C ABI** çekirdeği kullanır.

---

## 1. En Basit Kullanım (Standalone Python 3 Gateway)

`libdvcr-darwin-arm64.dylib` (veya Linux'ta `libdvcr.so`) ile `dvcr_gateway.py` + `dvcr_lib.py` dosyalarını aynı klasöre veya `LIBDVCR_PATH` ile göstererek çalıştırın:

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
APPROVAL_HMAC_SECRET=uzun-rastgele-gizli-anahtar \
CPROCS_DIR=./cprocs \
DOCS_DIR=./docs \
LIBDVCR_PATH=./dist/libdvcr-darwin-arm64.dylib \
python3 runtimes/dvcr-py/dvcr_gateway.py
```

Doğrulama:
```bash
curl http://127.0.0.1:3000/health
```

**OIDC (`RS256`) etkinleştirme (`PyJWT` veya `cryptography` kurmadan!):**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_URL=https://sso.sirket.com/realms/prod/protocol/openid-connect/certs \
OIDC_ISSUER=https://sso.sirket.com/realms/prod \
OIDC_AUDIENCE=dvcr-gateway \
python3 runtimes/dvcr-py/dvcr_gateway.py
```

---

## 2. Mevcut FastAPI / Django / Flask ML Servisleri Yanında Sidecar

AI/ML ekiplerinin elindeki FastAPI veya Django arka uçlarının önüne `dvcr-py` sidecar olarak konur:
- İstemci tarafına `<script type="module" src="/ahtml.js">` eklenir.
- `.cproc` içindeki `[[tools]]`, mevcut FastAPI uç noktasına (`http://127.0.0.1:8000/api/...`) bağlanır:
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

## 3. Kütüphane Olarak Doğrudan FastAPI / Django / Script İçine Gömme

`dvcr_lib.py` modülünü projenize import ederek (`pip install` gerektirmeden) C hızındaki `libdvcr` güvenlik çekirdeğini doğrudan çağırabilirsiniz:

```python
import time
import dvcr_lib as dvcr

# 1. 5 kurallı deterministik DLP redaksiyonu
res = dvcr.redact_with_policy(
    {"soru": "TCKN 10000000146, IP 10.44.8.19"},
    {"enabled": True, "rules": ["secret_token", "credit_card", "tr_tckn", "iban", "private_ip"]},
)
print("Redacted:", res["redacted"], "Hits:", res["hits"])

# 2. Kriptografik HITL onay belirteci imzalama ve doğrulama
args_json = '{"id":"104","status":"Ödendi"}'
expires_at = int(time.time() * 1000) + 300_000
token = dvcr.sign_approval("gizli-anahtar", "tx-101", "call-1", "kayit_guncelle", args_json, "op@beartell.com", expires_at)
ok = dvcr.verify_approval("gizli-anahtar", token, "tx-101", "call-1", "kayit_guncelle", args_json, "op@beartell.com", expires_at, int(time.time() * 1000))
assert ok

# 3. Context-manager Streaming SlotParser
with dvcr.SlotParser(["ozet-karti"], ["baslik"]) as sp:
    events = sp.push('{"template":"ozet-karti","slots":{"baslik":"Tamam"}}')
    final = sp.finalize()
    print("Final:", final)

# 4. OIDC RS256 doğrulama (harici JWT kütüphanesi olmadan)
ok, actor, err = dvcr.verify_rs256_jwt(jwt_token, jwks_json, "https://sso.corp.local", "dvcr-gateway", int(time.time()))
```

---

## Test & Conformance TCK

```bash
python3 runtimes/dvcr-py/dvcr_gateway.py --test-vectors conformance/vectors
node conformance/runner.mjs --runtime python --bin python3 --arg runtimes/dvcr-py/dvcr_gateway.py
```
