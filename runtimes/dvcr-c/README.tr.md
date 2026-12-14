# `dvcr-c` & `libdvcr` — C11 Sıfır Bağımlılıklı DVCR Çekirdeği & Gateway (`RFC-0001 Protokol v0.4`)

**Dil:** [English](README.md) · Türkçe

**`0` harici kütüphane — OpenSSL bile gerektirmez.** Saf C11 + POSIX (`-lpthread -lm`) ile FIPS 180-4 SHA-256, HMAC-SHA256, BigUint `RS256` OIDC doğrulama, 5 kurallı DLP, parçalı UTF-8 slot ayrıştırıcı ve JSON Schema doğrulayıcı:
- **`dvcr-c`** (tam HTTP/1.1 + SSE Gateway): **`121 KB`**
- **`libdvcr.dylib` / `libdvcr.a`** (yeniden kullanılabilir C ABI çekirdeği): **`69 KB`**

---

## 1. En Basit Kullanım (121 KB Standalone Gateway)

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
APPROVAL_HMAC_SECRET=uzun-rastgele-gizli-anahtar \
CPROCS_DIR=./cprocs \
DOCS_DIR=./docs \
./dvcr-c-darwin-arm64
```

Doğrulama:
```bash
curl http://127.0.0.1:3000/health
```

**Air-Gap OIDC (`RS256`) ile çalıştırma:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-c-darwin-arm64
```

---

## 2. Gömülü OT/SCADA, NGINX Modülü veya `llama-server` Yanında Sidecar

`121 KB` binary boyutu ve sıfır üçüncü parti kütüphane gereksinimi sayesinde:
- Endüstriyel ARM/Linux edge cihazlarında (TÜPRAŞ/SOCAR saha geçitleri, PLC/SCADA veri diyotları),
- Yerel `llama-server` sürecinin hemen önünde tek hafif güvenlik valfi olarak,
- NGINX / Envoy yan konteynerinde minimum RAM tüketimiyle çalışır.

---

## 3. C ABI Kütüphanesi (`libdvcr`) Olarak Doğrudan Projeye Gömme

[include/dvcr.h](include/dvcr.h) başlık dosyasını ekleyip `libdvcr.a` veya `libdvcr.dylib` ile bağlayarak (`-ldvcr -lm`) herhangi bir C uygulamasından (veya FFI ile Python/Swift/Zig/Ruby'den) doğrudan çağırabilirsiniz:

```c
#include <stdio.h>
#include "dvcr.h"

int main(void) {
    /* 1. 5 kurallı DLP redaksiyonu */
    const char *policy = "{\"enabled\":true,\"rules\":[\"secret_token\",\"credit_card\",\"tr_tckn\",\"iban\",\"private_ip\"]}";
    char *dlp_res = dvcr_redact_with_policy("{\"soru\":\"TCKN 10000000146, IP 10.44.8.19\"}", policy);
    printf("DLP: %s\n", dlp_res);
    dvcr_free(dlp_res);

    /* 2. Kriptografik HITL onay imzalama ve doğrulama */
    const char *args = "{\"id\":\"104\",\"status\":\"Ödendi\"}";
    char *token = dvcr_sign_approval("gizli-anahtar", "tx-101", "call-1", "kayit_guncelle", args, "op@beartell.com", 2000000000000LL);
    int ok = dvcr_verify_approval("gizli-anahtar", token, "tx-101", "call-1", "kayit_guncelle", args, "op@beartell.com", 2000000000000LL, 1999999999000LL);
    printf("HITL valid=%d token=%s\n", ok, token);
    dvcr_free(token);

    /* 3. Parçalı UTF-8 streaming slot ayrıştırıcı */
    const char *tpls[] = { "ozet-karti" };
    dvcr_slot_parser_t *sp = dvcr_slot_parser_new(tpls, 1);
    char *ev1 = dvcr_slot_parser_push(sp, "{\"template\":\"ozet-karti\",\"slots\":{\"baslik\":\"Mer", 51);
    char *ev2 = dvcr_slot_parser_push(sp, "haba\"}}", 7);
    char *fin = dvcr_slot_parser_finalize(sp);
    printf("Final: %s\n", fin);
    dvcr_free(ev1); dvcr_free(ev2); dvcr_free(fin);
    dvcr_slot_parser_free(sp);
    return 0;
}
```

Derleme:
```bash
cc -std=c11 -O2 app.c -Iruntimes/dvcr-c/include runtimes/dvcr-c/build/libdvcr.a -lm -o app
```

---

## Kaynaktan Derleme & Test

```bash
make -C runtimes/dvcr-c all test
node conformance/runner.mjs --runtime c --bin dist/dvcr-c-darwin-arm64
```
