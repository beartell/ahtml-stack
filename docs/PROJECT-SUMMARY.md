# A-HTML & Cognitive Web Stack (RFC-0001 v0.2) — Kapsamlı Proje Özeti ve Devir Belgesi

Bu belge, **`ahtml-stack`** reposunda sıfırdan geliştirilen, test edilen ve yerel `llama.cpp` (`gemma-4-E4B-it`) üzerinde canlı doğrulanan **Agentic HTML (A-HTML)** referans uygulamasının tam mimarisini, dosyalarını, kararlarını, benchmark sonuçlarını ve stratejik konumlandırmasını özetler.

---

## 1. Proje Özeti & Temel Tez

**Tek cümlelik özet:**  
> *1990'larda `<form>` etiketi sunucuyla veri alışverişini JavaScript yazmadan web'in doğal parçası yaptı. **A-HTML (RFC-0001 v0.2)** ise **İnsan + Yapay Zeka Ortak Çalışma Ekranlarını (Human + AI Co-Work Surfaces)** — ERP/SAP, Sağlık (EHR), DevOps (SRE), Hukuk, CRM, Cyber Security (OT/IT SOC), Multimodal Vision, Eğitim — XSS, veri sızıntısı ve satıcı bağımlılığı olmadan web'in doğal parçası yapar.*

### Değiştirilemez Mimari Aksiyomlar
1. **Sıfır Harici Bağımlılık (`package.json` `dependencies: {}`):** Sunucuda yalnızca Node 20+ yerleşik modülleri (`node:http`, `node:fs`, `node:sqlite`, `node:test`), istemcide yalnızca standart Web API'leri (~9 KB `public/ahtml.js`). %100 **Air-Gap (kapalı ağ)** uyumlu.
2. **Yapısal XSS İmkansızlığı:** `public/ahtml.js` içinde `innerHTML`, `outerHTML` veya `insertAdjacentHTML` asla kullanılmaz. Model çıktısı yalnızca geliştiricinin önceden yazdığı `<template>` klonlarındaki `[slot]` düğümlerine `textContent` ile akar.
3. **Tarayıcı Seviyesi Gizlilik Duvarı (`data-agent-ignore`):** `<script>`, `<style>`, `input[type="password"]` ve `[data-agent-ignore]` işaretli alanlar (TC kimlik, PLC IP, API anahtarı, tedarikçi iskontosu, hedef bütçe, kart/fraud puanı, cevap anahtarı) **tarayıcıdan hiç dışarı çıkmaz**.
4. **Sözleşme Sınırı:** Sistem promptları, model adları, `temperature`, API anahtarları ve araç URL'leri HTML içinde **asla** bulunmaz; yalnızca sunucu tarafındaki sıcak yüklenen `cprocs/*.cproc` (TOML) dosyalarında yaşar.
5. **D-V-C-R İşlem Bütünlüğü (`Draft → Verify → Commit / Rollback`) & Zorunlu HITL:** `effect="write"` işaretli hiçbir araç native `<dialog role="agent-approval">` üzerinden insan onayı almadan çalışamaz. Reddedilen veya hata veren işlemlerde DOM taslağı geri alınır ve `memory="session"` belleği kirletilmez.
6. **Non-Goals:** HTML içine `<if>`, `<for>`, `<switch>`, istemci state store / Virtual DOM veya çoklu-ajan graf orkestrasyonu eklenmez.

---

## 2. 4 Katmanlı Mimari ve 7 Adımlık Uçtan Uca Akış

```text
Katman 4 · A-HTML Yüzeyi        -> 6 standart HTML öğesi (<agent>, <tool>, <form action="agent:#...">,
                                   <output trigger="idle">, <template>+[slot], <dialog role="agent-approval">)
                                   + 9 KB public/ahtml.js (0 satır istemci uygulama JS'i)
Katman 3 · D-V-C-R Gateway      -> src/gateway.mjs (HTTP/SSE, IncrementalSlotParser, VERIFY slot kısıtları,
                                   HITL onay kapısı, SSRF beyaz listesi, commit-only session memory,
                                   JSONL + SIEM webhook audit, HTTP REST & MCP Streamable HTTP yürütücü,
                                   SQLite WAL kalıcılığı, canlı SSR tablo yenileme)
Katman 2 · Cognitive Procedures -> src/cproc-loader.mjs + 13 adet hot-reloaded cprocs/*.cproc (TOML)
Katman 1 · Inference Runtime    -> Yerel llama.cpp (Gemma 4 E4B Vision / LFM3), Beartell BearHive (Air-Gap)
                                   veya herhangi bir OpenAI-uyumlu /v1/chat/completions uç noktası
```

### Bir İşlemin 7 Adımlık Akışı *(A-HTML vs. MCP Ayrımı)*
1. **Tarayıcı (`public/ahtml.js`):** Kullanıcı niyet gönderir (form, dosya/görsel veya `trigger="idle(1000ms)"`). `ahtml.js` `context` bölgesini toplar, `data-agent-ignore` alanlarını siler ve `POST /cproc/{id}` açar.
2. **Gateway → LLM:** `.cproc` sözleşmesini ve `[model].profile` (`fast` | `vision` | `reasoning`) yönlendirmesini çözer; DOM tablosunu okunaklı Markdown tablosu olarak modele yollar.
3. **LLM Kararı (`tool_call`):** Model ya doğrudan yanıt verir ya da bir `tool_call` üretir (yerel küçük modellerin sarmalayıcısız pythonic çağrıları için güvenli `parseFallbackToolCall` desteği mevcuttur).
4. **HITL Duraklatma (`effect="write"`):** Araç yazma etkiliyse Gateway çalışmayı durdurur ve `event: approval-required` yollar (`effect="read"` araçları doğrudan çalışır).
5. **İnsan Onayı (`<dialog role="agent-approval">`):** Kullanıcı araç adını ve argümanlarını görür. **Reddet** → `rollback` (DB ve bellek değişmez). **Onayla** → `POST /cproc/tx/{txId}/decision` (`approved_by` SSO kimliğiyle).
6. **Arka Uç Yürütme *(MCP Yalnızca Burada Devreye Girer)*:**
   - `transport = "http"` → `src/tool-executor.mjs` (REST + SSRF beyaz listesi) → SQLite / SAP / ERP
   - `transport = "mcp"` → `src/mcp-client.mjs` (JSON-RPC 2.0 Streamable HTTP `tools/call` + SSRF beyaz listesi) → MCP Sunucusu (`/internal/mcp` veya harici SAP/SIEM MCP)
7. **VERIFY → COMMIT & Canlı Tablo Yenileme:** Modelin yapılandırılmış JSON yanıtı `IncrementalSlotParser` ile canlı akar, `src/verify.mjs` izinli şablon ve `string(min=..., max=...)` kısıtlarını denetler. `commit { mutated: true }` geldiğinde `ahtml.js` sunucudan güncel SSR HTML'i çekip `DOMParser` + `replaceChildren` ile tabloyu **F5 basmadan ve `innerHTML` kullanmadan** yeniler; işlem `logs/audit.jsonl` + opsiyonel SIEM webhook'a kaydedilir.

---

## 3. Tamamlanan Fazlar ve Kod Envanteri

### Çekirdek Sunucu Modülleri (`src/` — 11 dosya, 0 npm bağımlılığı)
| Dosya | Rolü |
| :--- | :--- |
| `src/gateway.mjs` | D-V-C-R HTTP/SSE geçidi, iki aşamalı `LLM_DEFER_SCHEMA_ON_TOOLS` desteği, çoklu model profili (`resolveModelProfile`), SSO kimlik (`extractRequestActor`), multimodal Vision (`image_url`), SSR tablo enjeksiyonu, `/internal/mcp` sunucusu, `/health`, `/audit`, `/db/status` |
| `src/cproc-loader.mjs` | Sıfır bağımlılıklı recursive-descent TOML ayrıştırıcı, RFC-0001 doğrulayıcı (`transport="http\|mcp"`, `mcp_tool`) ve `fs.watch` hot-reload (hatalı kayıtta önceki geçerli sürümü korur) |
| `src/slot-parser.mjs` | Chunk-safe artımlı JSON slot akış ayrıştırıcısı (izinsiz şablonda delta yaymadan hata fırlatır) |
| `src/verify.mjs` | Deterministik `VERIFY` (`allowed_templates`, `string(min=..., max=...)`, tanımsız slot reddi) ve XSS-güvenli `escapeHtml` / SSR satır üretici |
| `src/tool-executor.mjs` | `GET/POST/PUT/PATCH/DELETE` HTTP araç yürütücüsü, `{param}` yol doldurma, `TOOL_ALLOWED_ORIGINS` SSRF koruması, `X-AHTML-Actor` / `X-AHTML-Approved-By` başlık aktarımı |
| `src/mcp-client.mjs` | Sıfır bağımlılıklı **MCP Streamable HTTP (JSON-RPC 2.0)** istemcisi (`initialize`, `tools/list`, `tools/call`, hem JSON hem SSE yanıt desteği, SSRF korumalı) + `createReferenceMcpHandler` |
| `src/session-store.mjs` | Commit-only `memory="session"` deposu (kayan pencere `maxTurns`, TTL, LRU kapasite) |
| `src/sqlite-db.mjs` | Node yerleşik **`node:sqlite` (`DatabaseSync`)** WAL veritabanı katmanı (`data/ahtml.db`, 8 ilişkisel tablo) |
| `src/record-store.mjs` | SQLite destekli Finans fatura deposu (`invoices`) |
| `src/domain-stores.mjs` | SQLite destekli 7 dikey domain deposu (`clinical_orders`, `devops_services`, `claims`, `legal_notes`, `crm_orders`, `sap_orders`, `soc_incidents`) |
| `src/audit-log.mjs` | Sıralı yazım kuyruklu JSONL denetim izi (`logs/audit.jsonl`) + non-blocking SIEM/OTel Webhook (`AUDIT_WEBHOOK_URL`) |

### İstemci ve 9 Canlı Dikey Demo Showcase (`public/` & `cprocs/` — 13 `.cproc`)
Ana Katalog: `public/index.html` (`http://127.0.0.1:3000/`) · Ortak stil: `public/showcase.css` · Tek mikro-runtime: `public/ahtml.js`

1. **Kritik Altyapı — SAP PM/MM & Poleposition Bakım** (`public/demos/sap-erp.html`): `sap-bakim.cproc` (*`profile="reasoning"`, **`transport="mcp"` → `/internal/mcp`**, `IW31/ME51N` HITL*) + `sap-isg-kontrol.cproc` (*`profile="fast"`, `trigger="idle(1000ms)"` İSG/PTW uyarısı*)
2. **Kritik Altyapı — Cyber Security OT/IT SOC (IEC 62443)** (`public/demos/siber.html`): `soc-olay.cproc` (*`profile="reasoning"`, PLC IP / FW Token maskeleme, zorunlu SOC analisti HITL müdahale*)
3. **Finans — Fatura Analiz Masası** (`public/demos/fatura.html`): `fatura-analiz.cproc` (*`memory="session"`, `read+write`*) + `hizli-yorum.cproc` (*`profile="fast"`, reaktif öneri*)
4. **Sağlık — Klinik Karar Destek (EHR)** (`public/demos/klinik.html`): `klinik-karar.cproc` (*KVKK maskeleme, doktor HITL*) + `klinik-etkilesim.cproc` (*`profile="fast"`, Varfarin + İbuprofen anlık alarmı*)
5. **DevOps / SRE Runbook Konsolu** (`public/demos/devops.html`): `devops-runbook.cproc` (*secret maskeleme, HITL `rollback`*)
6. **Multimodal Vision — Fiş & Hasar Görsel Analizi** (`public/demos/multimodal.html`): `gorsel-analiz.cproc` (*`profile="vision"`, `<input type="file" accept="image/*">`, Gemma 4 Vision, HITL kayıt açma*)
7. **Hukuk — Sözleşme Risk İnceleme** (`public/demos/hukuk.html`): `hukuk-sozlesme.cproc` (*`profile="reasoning"`, 3 kademeli risk şablonu `#dusuk-risk / #orta-risk / #kritik-madde`*)
8. **E-Ticaret / CRM Destek & İade** (`public/demos/eticaret.html`): `destek-triage.cproc` (*kart/fraud gizleme, HITL iade*) + `destek-politika.cproc` (*`profile="fast"`, canlı üslup/politika kontrolü*)
9. **Eğitim — Sokratik Çalışma Sayfası** (`public/demos/egitim.html`): `sokratik-egitmen.cproc` (*eğitmen cevap anahtarı gizli, `trigger="idle(1200ms)"` Sokratik ipucu*)

### Dokümantasyon & Sunumlar (`docs/`)
- `docs/RFC-0001.md` — Çekirdek spesifikasyon (v0.2)
- `docs/W3C-EXPLAINER.md` — İngilizce W3C TAG / Community Group Explainer (WebMCP, A2UI, AG-UI, MCP/MCP Apps, VOIX, LangChain, Text2SQL karşılaştırmalı)
- `docs/PITCH.md` — Türkçe kurumsal konumlandırma ve CTO özeti
- `docs/BEARHIVE-CRITICAL-INFRA.md` — **Beartell BearHive × Poleposition × A-HTML** kapalı ağ (Air-Gap) kritik altyapı (TÜPRAŞ / SOCAR) mimari rehberi (ERP/SAP, CRM, Legal, Cyber Security)
- `docs/TUTORIAL.md` — 5 dakikada yeni A-HTML uygulaması geliştirme rehberi (`teklif-onay`)
- `docs/A-HTML-Tutorial.pdf` — 4 sayfalık yazdırılabilir A4 Geliştirici Rehberi PDF'i
- `docs/A-HTML-Tutorial-Sunum.html` & `docs/A-HTML-Tutorial-Sunum.pdf` — 11 slaytlık 16:9 etkileşimli web sunumu ve PDF'i (7 adımlık A-HTML vs. MCP akış slaydı dahil)

---

## 4. Doğrulanmış Testler, Canlı Modeller ve Benchmark Sonuçları

- **Birim Testleri (`npm test` — 9 test dosyası):** **32 / 32 geçti** (`~565 ms`, `0` harici bağımlılık).
  - `slot-parser`, `cproc-loader` (hot-reload dahil), `session-store`, `tool-executor` (SSRF dahil), `verify-audit`, `showcase` (tüm 13 `.cproc`), `mcp-client`, `enterprise-controls` (model profilleri, SSO, SIEM webhook), `sqlite-persistence` (diskten restart kalıcılığı).
- **Performans Benchmark (`npm run bench`, Apple Silicon, Node 26):**
  - `IncrementalSlotParser` (4B chunk): **~296.000–306.000 sözleşme/sn** (`~66–68 MB/sn`, `p50 = 2.5 µs`, `p95 = 5.1 µs`)
  - `.cproc` TOML Parse + Validate: **~41.000–67.000 ops/sn** (`ort = 15–24 µs`)
  - `SessionStore` get + commit: **~1.000.000+ tur/sn**
  - Gateway SSE D-V-C-R Yükü (Mock LLM): **TTFS `p50 = 3.15 ms`**, **Commit `p50 = 3.18 ms`**, HITL Onayla + SQLite Yazma **`5.09 ms`**
- **Canlı Yerel `llama.cpp` Doğrulamaları (`http://localhost:9931/v1`):**
  - Önce `ggml-org/LFM3-Omni-2B-GGUF:Q8_0`, ardından **`ggml-org/gemma-4-E4B-it-GGUF:Q4_0`** (Vision `mmproj` yüklü) ile **HTML ve istemci JS'te tek satır değiştirmeden** doğrulandı.
  - Gemma 4 ile canlı doğrulanan senaryolar: Finans (4 turlu oturum + HITL + canlı tablo yenileme), Sağlık (`Varfarin + İbuprofen` kırmızı `etkilesim-alarm`), DevOps (HITL `rollback`), Hukuk (`Madde 4` kırmızı `kritik-madde`), Eğitim (Sokratik `O(1)` ipucu), **SAP PM (`IW31` HITL → MCP `tools/call` `sap_iw31_create_order` → SQLite + Audit)** ve **İSG PTW (`isg-uyari`)**, **OT/IT SOC (HITL `Hesap Kilitle`)**.

---

## 5. Stratejik Konumlandırma Özeti

### A) Beartell BearHive × Poleposition × A-HTML (TÜPRAŞ / SOCAR)
- **BearHive** → %100 Air-Gap / On-Premise Model Yönetişimi (Katman 1)
- **MCP** → Arka kapı araç konektörleri (SAP, SIEM, Poleposition — Katman 3 arkası)
- **A-HTML** → Ön kapı: mevcut kurumsal portallara (SAP, EHR, CRM, SOC) 0 bağımlılık + 9 KB ile gömülen XSS-imkansız, `data-agent-ignore` gizlilik duvarlı, zorunlu `<dialog>` HITL ve `audit.jsonl`/SIEM denetimli web yüzeyi.

### B) W3C & 2026 Ekosistemindeki Benzersiz Yerimiz
- **WebMCP (W3C WebML CG):** *Dış ajan → Web sitesini araç olarak çağırır.* A-HTML ise ters yönde: *mevcut kurumsal ekranın içine güvenli ajan gömer.*
- **A2UI / AG-UI:** React/Angular/Lit/Flutter SPA SDK'ları gerektirir. A-HTML **"Agentic Web'in HTMX'i"**dir — sıfır framework, saf HTML5 `<template>` + `<dialog>`.
- **MCP Apps:** Kullanıcıyı sohbet uygulamasına (`iframe`) çeker. A-HTML kullanıcıyı iş ekranından koparmadan doğrudan mevcut sayfaya gömülür.

---

## 6. Çalıştırma ve Doğrulama Komutları

```bash
npm test              # 32/32 birim testi (sıfır bağımlılık)
npm start             # Gateway + 9 canlı demo + 13 .cproc + SQLite -> http://127.0.0.1:3000
npm run bench         # Çevrimdışı + yerel mock D-V-C-R protokol yükü benchmark'ı
npm run bench:live    # Çalışan Gateway + yerel LLM uçtan uca benchmark
```

**Canlı Uç Noktalar:**
- Showcase Kataloğu: `GET http://127.0.0.1:3000/`
- Sağlık & Yüklü Prosedürler: `GET http://127.0.0.1:3000/health`
- SQLite Tablo Durumu: `GET http://127.0.0.1:3000/db/status`
- Denetim İzi (JSONL): `GET http://127.0.0.1:3000/audit`
- Referans MCP Sunucusu: `POST http://127.0.0.1:3000/internal/mcp`
- Demo Verilerini Sıfırlama: `POST http://127.0.0.1:3000/internal/showcase/reset`
