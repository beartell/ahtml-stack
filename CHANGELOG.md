# Changelog — A-HTML & Cognitive Web Stack (`ahtml-stack`)

Tüm önemli değişiklikler bu dosyada belgelenir. Proje [Semantic Versioning](https://semver.org/) ilkelerini izler ve **sıfır harici `npm` bağımlılığı (`dependencies: {}`, `devDependencies: {}`)** aksiyomunu her sürümde korur.

---

## [0.4.0] — 2026-12-13 (Kurumsal Air-Gap Pilot Paketi)

### Eklenenler
- **Sıfır Bağımlılıklı OIDC / JWKS (`RS256`) Doğrulayıcı (`src/oidc-auth.mjs`):**
  - Yalnızca yerleşik `node:crypto` (`createPublicKey({ format: 'jwk' })` + `crypto.verify('RSA-SHA256', ...)`) ile Air-Gap yerel `OIDC_JWKS_PATH` veya önbellekli `OIDC_JWKS_URL` üzerinden JWT doğrulama.
  - `alg === "RS256"` zorunluluğu (`none` ve `HS256` kesin red), `exp`, `nbf`, `iss` (`OIDC_ISSUER`) ve `aud` (`OIDC_AUDIENCE`) denetimi.
  - `AUTH_MODE=oidc` etkinleştirildiğinde eksik/bozuk belirteçte `401 Unauthorized`, `X-Forwarded-User` başlık sahteciliğine karşı tam koruma ve HMAC HITL onay aktörünün doğrulanmış JWT kimliğine bağlanması.
- **SQLite Kalıcı `idempotency_keys` Tablosu (`src/sqlite-db.mjs`):**
  - `idempotency_keys(key, tool_name, response_json, created_at)` tablosu ve 24 saatlik TTL (`IDEMPOTENCY_TTL_MS`) otomatik temizliği.
  - Gateway HTTP POST uç noktaları, `executeHttpTool` ve `/internal/mcp` tekilleştirme mekanizmalarının kalıcı SQLite deposuna taşınması (süreç/DB yeniden başlasa bile çift kayıt engellenir).
- **Air-Gap Dağıtım Kiti (`deploy/`):**
  - `deploy/ahtml-gateway.service`: Sertleştirilmiş `systemd` servis birimi (`NoNewPrivileges`, `ProtectSystem=strict`, kısıtlı `ReadWritePaths`).
  - `deploy/Dockerfile`: `npm install` çalıştırmayan, yerel imaj aynası destekli (`ARG BASE_IMAGE`), non-root kullanıcılı ve Node-native `/health` `HEALTHCHECK` içeren çevrimdışı Docker imajı.
  - `deploy/build-airgap-bundle.sh`: Yalnızca çalışma zamanı dosyalarını tek bir SHA-256 doğrulamalı `ahtml-stack-airgap-v0.4.tar.gz` (`100.5 KB`) arşivinde toplayan betik.
- **Web Spec & Sunum v0.3/v0.4 Entegrasyonu:**
  - `GET /spec` (`public/spec.html`) ve `GET /RFC-0001.txt` (`docs/RFC-0001.txt`) gateway rotaları ve ana gezinti bağlantıları.
  - 13 slaytlık güncellenmiş geliştirici sunumu (`docs/A-HTML-Tutorial-Sunum.html` ve `.pdf`).
- **Yeni Testler (`51 / 51`):** `test/idempotency-sqlite.test.mjs`, `test/oidc-auth.test.mjs`, `test/spec-routes.test.mjs`.

---

## [0.3.0] — 2026-12-12 (RFC-0001 v0.3 Kurumsal Sertleştirme & Apple M4 Benchmark)

### Eklenenler
- **`partial-commit` Semantiği & İdempotent Yazma:** `X-Idempotency-Key: <tx_id>:<call_id>` (HTTP) ve `params._meta.idempotencyKey` (MCP); yazma aracı yürütüldükten sonra oluşan arızalarda sahte `rollback` yerine `event: partial-commit` + SSR canlı tablo yenileme (`public/ahtml.js`, `public/showcase.css`).
- **5 Kurallı Deterministik Sunucu DLP (`src/dlp.mjs`):** LLM'e gönderilmeden önce özyinelemeli redaksiyon (`tr_tckn` resmi mod-10, `credit_card` Luhn, `iban`, `secret_token` JWT/Bearer/API anahtarı, OT `private_ip`); `.cproc` içinde `[dlp]` bölümü; denetim izine ham değer yerine yalnızca `dlp_redactions` sayaçları yazılır.
- **Kriptografik HITL Onay İmzası (`src/approval-crypto.mjs`):** HMAC-SHA256 `approval_token`, `args_sha256`, `expires_at`, Same-Origin `Origin` denetimi ve sabit zamanlı `crypto.timingSafeEqual` doğrulaması (`approval_token` istemcide yalnızca bellekte tutulur).
- **Araç Argümanı Ön-Doğrulama + 1-Hop Otomatik Onarım (`src/tool-validator.mjs`):** `<dialog>` ve araç yürütmesinden önce JSON Schema denetimi; geçersiz argümanlarda `validation_errors` LLM'e geri beslenir.
- **16 Sayfalık IETF-Stili Spesifikasyon & Web Okuyucu:** `docs/RFC-0001.txt`, `public/spec.html`, `docs/LAUNCH-W3C-HN.md`, `LICENSE` (MIT).
- **Tekrarlanabilir Apple M4 8 Metrikli Benchmark (`benchmarks/compare.mjs`):** İzole en yalın React 19 + Vite 6 + Express 5 kontrol uygulamasına karşı 8 objektif metrikte kıyaslama (`docs/BENCHMARK-VS-REACT.md`).

---

## [0.2.0] — 2026-12-11 (9 Dikey Demo, SQLite WAL, MCP & Multimodal Vision)

### Eklenenler
- **Kalıcı Yerleşik SQLite (`src/sqlite-db.mjs`):** Node yerleşik `node:sqlite` WAL veritabanı (`data/ahtml.db`) ve 8 dikey domain tablosu (`src/record-store.mjs`, `src/domain-stores.mjs`).
- **9 Canlı Dikey Sektör Demosu & 13 `.cproc` Sözleşmesi:** Kritik altyapı (SAP PM/MM + Poleposition, OT/IT Cyber Security SOC), Finans, Sağlık (EHR), DevOps/SRE, Multimodal Vision (Gemma 4 E4B), Hukuk, E-Ticaret/CRM ve Sokratik Eğitim.
- **Sıfır Bağımlılıklı MCP Streamable HTTP (`src/mcp-client.mjs`):** JSON-RPC 2.0 `tools/call` + SSE desteği ve yerleşik `/internal/mcp` referans sunucusu.
- **Kurumsal Hazırlık:** Çoklu model profil yönlendirmesi (`fast | vision | reasoning`), SSO aktör başlıkları (`actor`, `approved_by`), SIEM webhook aktarımı, `trigger="idle(ms)"` formsuz reaktif akış ve mutasyon sonrası F5'siz SSR tablo yenileme (`DOMParser` + `replaceChildren`).
- **Belgeler:** `docs/W3C-EXPLAINER.md`, `docs/PITCH.md`, `docs/BEARHIVE-CRITICAL-INFRA.md`, `docs/TUTORIAL.md`, `docs/PROJECT-SUMMARY.md`.

---

## [0.1.0] — 2026-12-11 (Çekirdek RFC-0001 Referans Uygulaması)

### Eklenenler
- **Katman 4 — A-HTML Mikro-Runtime (`public/ahtml.js`):** `<agent>`, `<tool>`, `<form action="agent:#id">`, `<template>` + `[slot]` (`textContent`-only, sıfır `innerHTML`), `[data-agent-ignore]` tarayıcı gizlilik duvarı ve native `<dialog role="agent-approval">`.
- **Katman 3 — D-V-C-R Gateway (`src/gateway.mjs`, `src/slot-parser.mjs`, `src/verify.mjs`, `src/tool-executor.mjs`, `src/session-store.mjs`, `src/audit-log.mjs`):** `Draft -> Verify -> Commit / Rollback` HTTP/SSE akışı, parça-güvenli `IncrementalSlotParser`, deterministik `VERIFY` kısıtları, SSRF köken beyaz listesi, commit-only `memory="session"` ve JSONL denetim izi.
- **Katman 2 — `.cproc` Yükleyici (`src/cproc-loader.mjs`):** Sıfır bağımlılıklı TOML ayrıştırıcı, sözleşme doğrulayıcı ve `fs.watch` ile atomik sıcak yeniden yükleme (hot-reload).
