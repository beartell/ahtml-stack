# AGENTS.md — A-HTML & Cognitive Web Stack

Bu proje **RFC-0001 (v0.2)** spesifikasyonunun sıfır bağımlılıklı referans uygulamasıdır. Bu repoda değişiklik yapan her geliştirici ve kodlama ajanı aşağıdaki mimari ilkelere uymak zorundadır.

## Mimari Özeti (4 Katman)

1. **Katman 4 — A-HTML (`public/index.html`, `public/ahtml.js`):** Deklaratif HTML/CSS yüzeyi. İstemcide sıfır uygulama JavaScript'i, sıfır bağımlılık, `memory="none | session | dom"`, çoklu `<template>` ve `trigger="idle(ms)"` desteği.
2. **Katman 3 — Cognitive Transaction Bridge (`src/gateway.mjs`, `src/slot-parser.mjs`, `src/verify.mjs`, `src/tool-executor.mjs`, `src/session-store.mjs`, `src/audit-log.mjs`):** D-V-C-R (`Draft -> Verify -> Commit / Rollback`) HTTP/SSE geçidi, artımlı JSON slot ayrıştırıcı, deterministik slot kısıt doğrulayıcısı, SSRF korumalı HTTP araç yürütücüsü, işlemsel oturum belleği ve JSONL denetim izi.
3. **Katman 2 — Cognitive Procedures (`src/cproc-loader.mjs`, `cprocs/*.cproc`):** Sıfır bağımlılıkla TOML ayrıştırılan, doğrulanan ve `fs.watch` ile sıcak yeniden yüklenen (hot-reload) sözleşmeler.
4. **Katman 1 — Inference Runtime:** Yerel (`llama.cpp` / `llama-server`) veya uzak herhangi bir OpenAI-uyumlu `/v1/chat/completions` motoru.

## Değiştirilemez Kurallar

- **Sıfır Bağımlılık:** `package.json` içinde harici `dependencies` ekleme. Yalnızca tarayıcı standart API'leri ve Node 20+ yerleşik modülleri (`node:http`, `node:fs`, `node:test`, vb.) kullanılır.
- **XSS İmkansızlığı:** `public/ahtml.js` içinde asla `innerHTML`, `outerHTML` veya `insertAdjacentHTML` kullanma. Tüm slot verileri yalnızca `textContent` ile `<template>` içine yazılır.
- **Sözleşme Sınırı:** Sistem promptları, model adları, `temperature` veya API anahtarları HTML içine taşınmaz; yalnızca gateway / `.cproc` katmanında yaşar.
- **HITL Zorunluluğu:** `effect === "write"` işaretli hiçbir araç kullanıcı `<dialog role="agent-approval">` üzerinden onaylamadan yürütülemez.
- **Non-Goals:** HTML içine `<if>`, `<for>`, istemci state store (Redux/Virtual DOM) veya çoklu-ajan graf orkestrasyonu ekleme.

## Komutlar

- Test: `npm test`
- Çalıştırma: `npm start` (geliştirme için `npm run dev`)
- Benchmark (çevrimdışı + yerel protokol yükü): `npm run bench`
- Benchmark (canlı LLM uçtan uca): `npm run bench:live`
- Sağlık & Denetim: `GET http://127.0.0.1:3000/health` · `GET http://127.0.0.1:3000/audit` · `GET http://127.0.0.1:3000/internal/records`

## Yol Haritası

- **Faz 1 (Tamamlandı):** `ahtml.js`, streaming `gateway.mjs`, `IncrementalSlotParser`, birim testleri.
- **Faz 1.5 (Tamamlandı):** Sıfır bağımlılıklı `cproc-loader.mjs` TOML ayrıştırıcı, doğrulayıcı ve `fs.watch` hot-reload.
- **Faz 2 (Tamamlandı):** Gerçek HTTP araç yürütücüsü (`tool-executor.mjs`, `record-store.mjs`), işlemsel `memory="session"` (`session-store.mjs`) ve `bench/benchmark.mjs`.
- **Faz 3 (Tamamlandı):** Sunucu taraflı canlı tablo SSR, çoklu şablon seçimi (`#ozet-karti`, `#uyari-karti`), `effect="read"` + `effect="write"` araçlar, reaktif `trigger="idle(700ms)"` (`hizli-yorum.cproc`), deterministik `VERIFY` slot kısıtları (`verify.mjs`), SSRF köken beyaz listesi ve JSONL denetim izi (`audit-log.mjs`).
