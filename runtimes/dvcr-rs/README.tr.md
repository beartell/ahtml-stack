# `dvcr-rs` — Saf Rust Sıfır Crate'li DVCR Gateway (`RFC-0001 Protokol v0.4`)

**Dil:** [English](README.md) · Türkçe

**`0` Cargo crate'i** (`Cargo.toml` içinde `[dependencies]` tamamen boş). FIPS 180-4 SHA-256, HMAC-SHA256, BigUint `RS256` OIDC doğrulama, 5 kurallı DLP, parçalı slot ayrıştırıcı, JSON Schema doğrulayıcı ve çok iş parçacıklı HTTP/1.1 + SSE sunucusu tamamen Rust `std` ile yazılmıştır. Tek binary **`990 KB`** (< 1 MB).

---

## 1. En Basit Kullanım (Standalone <1 MB Native Binary)

Herhangi bir çalışma zamanı veya paylaşımlı kütüphane gerektirmez:

```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
LLM_DEFER_SCHEMA_ON_TOOLS=1 \
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:8080 \
APPROVAL_HMAC_SECRET=uzun-rastgele-gizli-anahtar \
./dvcr-rs-darwin-arm64
```

Doğrulama:
```bash
curl http://127.0.0.1:3000/health
```

**OIDC (`RS256`) ile çalıştırma:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-rs-darwin-arm64
```

---

## 2. Yüksek Güvenlikli OT/Edge, Axum / Actix-Web Yanında Sidecar

Bellek güvenliği (memory safety), sıfır GC duraklaması ve `<1 MB` bellek ayak izi gereken savunma, OT/SCADA edge ağ geçitleri veya yüksek trafikli Axum/Actix mikroservislerinin önüne doğrudan konur:

- **Envoy / NGINX** ön yüzünden `/cproc/*` trafiği `dvcr-rs` (`127.0.0.1:3000`) üzerine aktarılır.
- `dvcr-rs` ortalama **1.7–4.7 ms** içinde DLP redaksiyonu, şema ön-doğrulaması, kriptografik HITL ve MCP/HTTP yazma çağrısını tamamlar.
- `Cargo.lock` tedarik zinciri riski **sıfırdır** — güvenlik denetiminde (SBOM) tek bir üçüncü parti crate dahi çıkmaz.

---

## 3. Kütüphane Modülleri Olarak Kendi Rust Projenize Gömme

`runtimes/dvcr-rs/src/{json,crypto,dlp,slot_parser,validator,oidc,toml}.rs` modüllerini kendi crate'inize dahil edip doğrudan kullanabilirsiniz:

```rust
mod crypto;
mod dlp;
mod json;

use crypto::{hash_args, sign_approval, verify_approval, ApprovalContext};
use dlp::{redact_payload, DlpPolicy};
use json::Value;

fn example() {
    // 1. 5 kurallı deterministik DLP
    let input = Value::parse(r#"{"soru":"TCKN 10000000146, IP 10.44.8.19"}"#).unwrap();
    let policy = DlpPolicy {
        enabled: true,
        rules: vec!["secret_token".into(), "credit_card".into(), "tr_tckn".into(), "iban".into(), "private_ip".into()],
    };
    let (redacted, hits) = redact_payload(&input, &policy);
    println!("redacted={} hits={:?}", redacted.to_canonical_json(), hits);

    // 2. Kanonik JSON + HMAC-SHA256 HITL onayı
    let args = Value::parse(r#"{"id":"104","status":"Ödendi"}"#).unwrap();
    let ctx = ApprovalContext {
        tx_id: "tx-101".into(),
        call_id: "call-1".into(),
        tool: "kayit_guncelle".into(),
        args_hash: hash_args(&args),
        actor: "op@beartell.com".into(),
        expires_at: 2_000_000_000_000,
    };
    let token = sign_approval(&ctx, "gizli-anahtar");
    assert!(verify_approval(&token, &ctx, "gizli-anahtar", 1_999_999_999_000).is_ok());
}
```

---

## Kaynaktan Derleme & Test

```bash
# Cargo bile gerekmeden doğrudan rustc ile derlenir:
rustc --edition 2021 -O runtimes/dvcr-rs/src/main.rs -o dist/dvcr-rs-darwin-arm64

# 4/4 paylaşımlı vektör testi
./dist/dvcr-rs-darwin-arm64 --test-vectors conformance/vectors

# 10/10 Conformance TCK
node conformance/runner.mjs --runtime rust --bin dist/dvcr-rs-darwin-arm64
```
