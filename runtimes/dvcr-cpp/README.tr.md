# `dvcr-cpp` — C++20 RAII DVCR Gateway & Kütüphanesi (`RFC-0001 Protokol v0.4`)

**Dil:** [English](README.md) · Türkçe

**`0` harici C++ kütüphanesi** (Boost, OpenSSL, nlohmann/json gerekmez). **`libdvcr` C ABI** çekirdeğini modern **C++20 RAII** ([include/dvcr.hpp](include/dvcr.hpp)) ve `std::thread` / `std::mutex` / `std::condition_variable` ile sarmalar. Tek binary **`212 KB`**.

---

## 1. En Basit Kullanım (Standalone C++20 Gateway)

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
APPROVAL_HMAC_SECRET=uzun-rastgele-gizli-anahtar \
CPROCS_DIR=./cprocs \
DOCS_DIR=./docs \
./dvcr-cpp-darwin-arm64
```

Doğrulama:
```bash
curl http://127.0.0.1:3000/health
```

**OIDC (`RS256`) etkinleştirme:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-cpp-darwin-arm64
```

---

## 2. Mevcut C++ / Qt / gRPC / `llama.cpp` Sistemleri Yanında Sidecar

Endüstriyel kontrol uygulamaları, Qt tabanlı operatör konsolları, yüksek frekanslı C++ servisleri veya doğrudan yerel `llama.cpp` motoru yanında sıfır bağımlılıklı güvenlik katmanı olarak çalışır:
- Tüm C bellek yönetimi `dvcr::UniqueCStr` ve RAII yıkıcılarla otomatik kapatılır (sıfır bellek sızıntısı).
- `[[tools]]` üzerinden mevcut dahili HTTP/MCP servislerinize `X-Idempotency-Key`, `X-AHTML-Actor` ve `X-AHTML-Approved-By` başlıklarıyla güvenli yazma çağrısı iletir.

---

## 3. Header-Only C++20 RAII Kütüphanesi (`dvcr.hpp`) Olarak Projeye Gömme

[include/dvcr.hpp](include/dvcr.hpp) başlığını projenize ekleyip `libdvcr.a` ile bağlayarak doğrudan kullanabilirsiniz:

```cpp
#include <iostream>
#include "dvcr.hpp"

int main() {
    // 1. 5 kurallı DLP redaksiyonu
    std::string policy = R"({"enabled":true,"rules":["secret_token","credit_card","tr_tckn","iban","private_ip"]})";
    std::string dlp = dvcr::DlpRedactor::redact_with_policy(
        R"({"not":"TCKN 10000000146, IP 10.44.8.19"})", policy);
    std::cout << "DLP: " << dlp << "\n";

    // 2. Kriptografik HITL onay imzalama ve doğrulama
    dvcr::ApprovalSigner signer("gizli-anahtar");
    std::string args = R"({"id":"104","status":"Ödendi"})";
    std::string token = signer.sign("tx-101", "call-1", "kayit_guncelle", args, "op@beartell.com", 2000000000000LL);
    bool ok = signer.verify(token, "tx-101", "call-1", "kayit_guncelle", args, "op@beartell.com", 2000000000000LL, 1999999999000LL);
    std::cout << "Approved: " << std::boolalpha << ok << "\n";

    // 3. RAII Streaming SlotParser
    dvcr::SlotParser parser({"ozet-karti"}, {"baslik"});
    parser.push(R"({"template":"ozet-karti","slots":{"baslik":"Tamam"}})");
    std::cout << "Final: " << parser.finalize() << "\n";

    // 4. JSON Schema araç ön-doğrulama
    auto errs = dvcr::ToolValidator::validate(args, R"({"type":"object","required":["id","status"]})");
    std::cout << "Schema valid: " << (!errs.has_value()) << "\n";
}
```

Derleme:
```bash
c++ -std=c++20 -O2 app.cpp -Iruntimes/dvcr-cpp/include -Iruntimes/dvcr-c/include runtimes/dvcr-c/build/libdvcr.a -lm -o app
```

---

## Kaynaktan Derleme & Test

```bash
make -C runtimes/dvcr-cpp all test
node conformance/runner.mjs --runtime cpp --bin dist/dvcr-cpp-darwin-arm64
```
