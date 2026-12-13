---
description: Faz 3.6 — /spec ve /RFC-0001.txt rotalarını gateway'e bağlar, README vitrinini ve 11 slaytlık sunumu v0.3 güvenlik kalkanı + Apple M4 benchmark verileriyle günceller.
---

# Faz 3.6: Sunum v0.3 + Benchmark ve RFC-0001.txt Web Entegrasyonu

**Değiştirilemez Sınırlar:** Kök `package.json` `dependencies: {}` ve `devDependencies: {}` kalır. `public/ahtml.js` içinde `innerHTML` kullanılmaz. Mevcut 45/45 test yeşil kalır.

## Görev 1: Gateway'de `/spec` ve `/RFC-0001.txt` Rotaları
1. `src/gateway.mjs`:
   - `GET /spec` isteğini `public/spec.html` (`text/html; charset=utf-8`) olarak sun.
   - `GET /RFC-0001.txt` isteğini `docs/RFC-0001.txt` (`text/plain; charset=utf-8`) olarak sun.
2. `public/index.html` üst gezinti çubuğuna `RFC-0001 v0.3 Spec (/spec)` ve `RFC-0001.txt` bağlantılarını ekle.

## Görev 2: `README.md` Vitrin Güncellemesi
1. `docs/LAUNCH-W3C-HN.md` Bölüm 3'teki doğrulanmış Apple M4 benchmark özet tablosunu, `docs/RFC-0001.txt` ve `LICENSE` referanslarını `README.md` üst bölümüne ekle.

## Görev 3: Sunum (`docs/A-HTML-Tutorial-Sunum.html`) v0.3 Güncellemesi
1. Mevcut `docs/A-HTML-Tutorial-Sunum.html` sunumuna iki yeni 16:9 slayt ekle:
   - **Slayt A — RFC-0001 v0.3 Kurumsal Güvenlik Kalkanı:** `partial-commit` + `X-Idempotency-Key`, 5 kurallı deterministik sunucu DLP (`tr_tckn`, Luhn, IBAN, JWT/Secret, OT Private IP), HMAC-SHA256 `approval_token` + `args_sha256` + Same-Origin, JSON Schema ön-doğrulama + 1-hop onarım, 45/45 birim testi (`574 ms`).
   - **Slayt B — Apple M4 8 Metrikli Benchmark (A-HTML v0.3 vs. React 19 + Vite 6 + Express 5):** `157 vs 525` LoC (`0` istemci JS), `0 vs 178` paket, `3.79 KB vs 69.48 KB` gzip (`18.3x`), `50.0 KB vs 10.61 MB` Air-Gap (`217x`), `3.42 ms` TTFS ve `9.58 ms` HMAC HITL maliyeti (`~1.9 ms`).
2. `docs/A-HTML-Tutorial-Sunum.pdf` dosyasını (eğer mevcut araçla üretiliyorsa) yeni slaytlarla yenile.

## Görev 4: Doğrulama
1. `test/` altında `GET /spec` ve `GET /RFC-0001.txt` (16 sayfa, `\f` ayırıcılı, `Beartell`) kontrolünü ekle veya doğrula.
2. `npm test` çalıştır ve tüm testlerin geçtiğini doğrula.
