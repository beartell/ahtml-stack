---
description: Faz 4 (v0.4) — Kurumsal Pilot Paketi: SQLite kalıcı idempotency_keys, sıfır bağımlılıklı OIDC/JWKS (RS256) doğrulama ve Air-Gap systemd / çevrimdışı Dockerfile.
---

# Faz 4 (v0.4): Kurumsal Pilot Paketi (BearHive × Poleposition × Air-Gap)

Bu iş akışı `ahtml-stack` çekirdeğini kritik altyapı (TÜPRAŞ / SOCAR / OT-IT SOC / EHR) üretim pilotuna hazır hale getirir.

**Değiştirilemez Sınırlar:** Kök `package.json` `dependencies: {}` ve `devDependencies: {}` kalır. Tüm kriptografi yalnızca Node 20+ yerleşik `node:crypto` ile yazılır. `public/ahtml.js` içinde `innerHTML` kullanılmaz.

---

## Görev 1: SQLite Kalıcı `idempotency_keys` Tablosu (`src/sqlite-db.mjs`)
1. `src/sqlite-db.mjs` şemasına kalıcı tablo ekle:
   - `idempotency_keys(key TEXT PRIMARY KEY, tool_name TEXT NOT NULL, response_json TEXT NOT NULL, created_at INTEGER NOT NULL)`
   - Otomatik temizlik: 24 saatten eski (`IDEMPOTENCY_TTL_MS`, varsayılan 86400000 ms) anahtarları silen yardımcı metot.
2. `src/gateway.mjs`, `src/tool-executor.mjs` ve `/internal/mcp` içindeki bellek içi 1000 anahtarlık dedup haritasını SQLite kalıcı `idempotency_keys` tablosuna bağla; süreç yeniden başlasa bile aynı `X-Idempotency-Key` ikinci kez kayıt açmasın.

## Görev 2: Sıfır Bağımlılıklı OIDC / JWKS `RS256` Doğrulayıcı (`src/oidc-auth.mjs`)
1. `node:crypto` (`createPublicKey({ key: jwk, format: 'jwk' })` + `crypto.verify('RSA-SHA256', ...)`) kullanarak `src/oidc-auth.mjs` oluştur:
   - `Authorization: Bearer <jwt>` başlığını ayrıştır (`header.payload.signature`).
   - `OIDC_JWKS_PATH` (Air-Gap yerel JWKS JSON dosyası) veya `OIDC_JWKS_URL` (önbellekli uzak JWKS) üzerinden `kid` eşleşen RSA açık anahtarını yükle.
   - `alg === "RS256"` (asla `none` veya `HS256` kabul etme), `exp`, `nbf`, `iss` (`OIDC_ISSUER`) ve `aud` (`OIDC_AUDIENCE`) doğrula.
   - Başarılıysa `sub` / `preferred_username` / `email` alanından güvenilir `actor` kimliğini döndür.
2. `src/gateway.mjs` içinde `AUTH_MODE=oidc` etkinse `extractRequestActor` yalnızca doğrulanmış JWT aktörünü kabul etsin (geçersiz/eksik belirteçte `401 Unauthorized`); geliştirme için varsayılan `AUTH_MODE=header` korunsun.

## Görev 3: Air-Gap Dağıtım Paketi (`deploy/`)
1. `deploy/ahtml-gateway.service`: Hardened `systemd` servis dosyası (`User=ahtml`, `NoNewPrivileges=true`, `ProtectSystem=strict`, `ReadWritePaths=/opt/ahtml-stack/data /opt/ahtml-stack/logs`, `EnvironmentFile=/opt/ahtml-stack/.env`).
2. `deploy/Dockerfile`: Çevrimdışı/Air-Gap uyumlu, `npm install` ÇALIŞTIRMAYAN minimal `node:22-slim` (veya yerel mirror) imajı, non-root kullanıcı, `/health` `HEALTHCHECK`.
3. `deploy/build-airgap-bundle.sh`: Kök projeden yalnızca çalışma zamanı dosyalarını (`src/`, `public/`, `cprocs/`, `docs/RFC-0001.txt`, `deploy/`, `package.json`, `LICENSE`) tek bir SHA-256 doğrulamalı `ahtml-stack-airgap-v0.4.tar.gz` paketine toplayan betik.

## Görev 4: Birim Testleri ve Doğrulama (`node:test`)
1. `test/idempotency-sqlite.test.mjs`: Süreç/DB bağlantısı kapatılıp yeniden açıldıktan sonra aynı `X-Idempotency-Key` ile ikinci kaydın açılmadığını doğrula.
2. `test/oidc-auth.test.mjs`: `crypto.generateKeyPairSync('rsa', ...)` ile dinamik test anahtarı üret; geçerli `RS256` JWT kabulü, bozuk imza reddi (`401`), süresi geçmiş `exp` reddi, `alg: "none"` reddi, `iss`/`aud` uyuşmazlığı reddi ve HITL aktör bağlama testi.
3. `npm test` ve `npm run bench` çalıştır; tüm testlerin yeşil olduğunu ve `dependencies: {}` kuralının bozulmadığını doğrula.
