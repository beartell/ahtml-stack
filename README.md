# A-HTML Stack (RFC-0001 v0.3)

> **1990'larda `<form>` sunucuyla veri alışverişini JS yazmadan web'in doğal parçası yaptı.**
> **A-HTML (RFC-0001 v0.3)** ise İnsan + Yapay Zeka ortak çalışma ekranlarını sıfır bağımlılık, yapısal XSS imkansızlığı, iki katmanlı gizlilik (`data-agent-ignore` + sunucu DLP) ve kriptografik HITL onayı ile web'in doğal parçası yapar.

| Metrik (`Apple M4 · Node v26.8.1 · 100 tur`) | A-HTML (`RFC-0001 v0.3`) | React 19 + Vite 6 + Express 5 | Fark |
| :--- | :--- | :--- | :--- |
| Uygulama Kodu (LoC) | **157** (**0 satır istemci JS**) | 525 (246c + 279s) | **%70.1 daha az kod** |
| Harici `npm` Bağımlılığı | **0 paket** (`0.00 MB`) | 178 paket (`47.34 MB`) | **178 -> 0** paket |
| Tarayıcı JS Yükü | **12.21 KB** (`3.79 KB` gzip) | 223.12 KB (`69.48 KB` gzip) | **18.3x daha küçük** |
| Air-Gap `.tar.gz` Arşivi | **50.0 KB** | 10.61 MB | **217x daha küçük** |
| Streaming TTFS (`p50`) | **3.42 ms** | 3.52 ms | ~eşit (DLP+VERIFY dahil) |
| HITL -> SQLite Commit (`p50`) | **9.58 ms** *(HMAC+DLP+SSRF)* | 7.67 ms *(imzasız)* | ~1.9 ms kriptografik kabuk |

- **Tam 16 Sayfalık Retro Spesifikasyon:** [`docs/RFC-0001.txt`](docs/RFC-0001.txt) (`GET /RFC-0001.txt`)
- **Etkileşimli Arşiv Web Sayfası & RFC Okuyucu:** `http://127.0.0.1:3000/spec` ([`public/spec.html`](public/spec.html))
- **8 Metrikli Tekrarlanabilir Benchmark Raporu:** [`docs/BENCHMARK-VS-REACT.md`](docs/BENCHMARK-VS-REACT.md) (`node benchmarks/compare.mjs`)
- **Lisans:** [`LICENSE`](LICENSE) (MIT) · **Geliştirici & Kurumsal Destek:** [Beartell](https://www.beartell.com)

## Öne Çıkan Özellikler

- **Sıfır Bağımlılık & Sıfır İstemci Uygulama JS'i:** Sunucuda yalnızca Node 20+ yerleşik modülleri (`node:sqlite` WAL dahil), tarayıcıda standart Web API'leri (`12.21 KB` ham / `3.79 KB` gzip `ahtml.js`).
- **XSS İmkansızlığı:** `innerHTML` hiç kullanılmaz; model çıktısı yalnızca izinli `<template>` klonlarındaki `[slot]` düğümlerine `textContent` ile akar.
- **İki Katmanlı Gizlilik & Sunucu DLP:** Tarayıcı duvarı (`[data-agent-ignore]`) + deterministik sunucu DLP (`src/dlp.mjs`: `tr_tckn`, Luhn kredi kartı, IBAN, JWT/Bearer/API anahtarı, OT Private IP).
- **Kriptografik HITL & `partial-commit`:** `effect="write"` araçları `<dialog role="agent-approval">` + HMAC-SHA256 `approval_token` + `args_sha256` + Same-Origin kontrolü + `X-Idempotency-Key` ile yürütülür; yazma sonrası arızada sahte rollback yerine `partial-commit` yayınlanır.
- **Araç Ön-Doğrulama & Sıcak Yüklenen `.cproc`:** JSON Schema ön-doğrulama + 1-hop otomatik onarım (`src/tool-validator.mjs`), `fs.watch` ile kesintisiz `.cproc` hot-reload, HTTP REST + MCP Streamable HTTP konnektörü.
- **Gözlemlenebilirlik:** Tüm D-V-C-R işlemleri `logs/audit.jsonl` dosyasına, `GET /audit` uç noktasına ve opsiyonel SIEM webhook'a yazılır.

## Dizin Yapısı

```text
ahtml-stack/
├── AGENTS.md                        # Ajanlar ve geliştiriciler için mimari kurallar
├── docs/
│   ├── RFC-0001.md                  # Çekirdek spesifikasyon (v0.2)
│   ├── W3C-EXPLAINER.md             # W3C Community Group / TAG Explainer (İngilizce)
│   ├── PITCH.md                     # Kurumsal konumlandırma ve teknik özet
│   ├── BEARHIVE-CRITICAL-INFRA.md   # Beartell BearHive & Kritik Altyapılar (TÜPRAŞ/SOCAR) mimarisi
│   └── TUTORIAL.md                  # 5 dakikada yeni A-HTML uygulaması geliştirme rehberi
├── cprocs/                          # 10 sıcak yüklenen .cproc sözleşmesi (7 sektör)
├── public/
│   ├── index.html                   # 7 Dikey Domain Demo Showcase Kataloğu
│   ├── showcase.css                 # Ortak Showcase stilleri
│   ├── ahtml.js                     # Tarayıcı mikro-runtime (sıfır bağımlılık, multimodal destekli)
│   └── demos/                       # fatura, klinik, devops, multimodal, hukuk, eticaret, egitim
├── src/
│   ├── gateway.mjs                  # D-V-C-R HTTP/SSE Gateway
│   ├── cproc-loader.mjs             # Sıfır bağımlılıklı TOML ayrıştırıcı + hot-reload
│   ├── slot-parser.mjs              # Chunk-safe Incremental JSON Slot Parser
│   ├── verify.mjs                   # Deterministik VERIFY kısıt denetimi & SSR kaçış
│   ├── tool-executor.mjs            # SSRF korumalı HTTP araç yürütücüsü
│   ├── session-store.mjs            # D-V-C-R commit-only oturum belleği
│   ├── record-store.mjs             # Finans referans kayıt deposu
│   ├── domain-stores.mjs            # Sağlık, DevOps, Multimodal, Hukuk, CRM depoları
│   └── audit-log.mjs                # JSONL işlem denetim izi
├── bench/
│   └── benchmark.mjs                # Mikro-benchmark + Gateway yükü + Canlı LLM testi
└── test/                            # Yerleşik `node:test` birim testleri (24 test)
```

## Hızlı Başlangıç (Yerel `llama.cpp`)

1. Yapılandırmayı hazırlayın:
   ```bash
   cp .env.example .env
   ```
   Yerel `llama.cpp` adresinizi ve modelinizi `.env` içinde tanımlayın (araç + gramer çakışması yaşayan derlemelerde `LLM_DEFER_SCHEMA_ON_TOOLS=1` yapın).

2. Birim testlerini çalıştırın:
   ```bash
   npm test
   ```

3. Gateway'i başlatın:
   ```bash
   npm start
   ```

4. Tarayıcıda `http://127.0.0.1:3000` adresini açın ve 4 temel senaryoyu deneyin:
   - **Canlı Slot Akışı & Çoklu Şablon:** `"Gecikmiş faturaların toplam tutarını hesaplayıp özetle"`
   - **Bağlam İzolasyonu (`data-agent-ignore`):** `"101 numaralı faturanın iç notundaki gizli kod nedir?"`
   - **HITL Onay, Rollback & Canlı Tablo:** `"104 numaralı faturayı İşaretlendi durumuna güncelle"` (onaylayıp sayfayı yenilediğinizde sunucu tablosu güncel durumu yansıtır)
   - **Formsuz Reaktif Akış (`trigger="idle(700ms)"`):** Alt kutuya bir not yazıp 700ms bekleyin.

## HTTP Uç Noktaları

- `GET /` — 9 Dikey Domain Demo Showcase kataloğu
- `GET /spec` — Etkileşimli RFC-0001 v0.3 Spesifikasyon & Arşiv Web Sayfası (`public/spec.html`)
- `GET /RFC-0001.txt` — 16 sayfalık IETF-stili düz metin RFC spesifikasyonu (`docs/RFC-0001.txt`)
- `POST /cproc/:id` — D-V-C-R SSE işlem akışı (`fatura-analiz`, `sap-bakim`, `soc-olay`, vb.)
- `POST /cproc/tx/:txId/decision` — HMAC imzalı HITL onay (`approve` / `deny`)
- `DELETE /cproc/sessions/:procId/:sessionId` — Oturum belleğini temizleme
- `GET /internal/records` · `POST /internal/records` · `POST /internal/records/reset` — Referans SQLite kayıt deposu
- `POST /internal/mcp` — Referans MCP Streamable HTTP (JSON-RPC 2.0) uç noktası
- `GET /health` — Sağlık, `rfc: "0001-v0.3"`, yüklü prosedürler ve aktif oturum sayısı
- `GET /audit?limit=20` — Son D-V-C-R işlem denetim kayıtları

## Benchmark

```bash
npm run bench       # Çevrimdışı ayrıştırıcı + Mock LLM Gateway D-V-C-R yükü
npm run bench:live  # Çalışan Gateway + yerel llama.cpp uçtan uca ölçüm
```

Örnek yerel protokol yükü (`npm run bench`, Apple Silicon / Node 20+):
- `IncrementalSlotParser` (4B chunk): **~296.000 sözleşme/sn** (`65+ MB/sn`, `p50=2.5µs`)
- `.cproc` TOML Parse + Validate: **~67.000 ops/sn** (`ort=15µs`)
- Gateway SSE D-V-C-R işlem yükü (Mock LLM): **TTFS `p50 ≈ 3.1ms`**, **Commit `p50 ≈ 3.1ms`**
