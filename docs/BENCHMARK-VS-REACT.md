# A-HTML vs. React + Express — 8 Metrikli Tekrarlanabilir Benchmark Raporu

> **Amaç:** Aynı 5 özelliği ("Fatura HITL Masası") eksiksiz uygulayan **A-HTML (RFC-0001 v0.3)** ekranı ile gereksiz UI kütüphanesi (MUI, Tailwind, Redux vb.) eklenmemiş **en yalın (best-case) React 19 + Vite 6 + Express 5 + SQLite** kontrol uygulamasını nesnel ve tekrarlanabilir biçimde kıyaslamak.

- **Ölçüm Tarihi:** 2026-12-12T16:08:21.624Z
- **Çalışma Ortamı:** Node.js `v26.8.1` · `darwin/arm64` · `Apple M4`
- **Mock LLM:** Ortak yerel loopback SSE sunucusu (`0 ms` model gecikmesi, 12-byte token parçaları)
- **İterasyon Sayısı:** `100` streaming + `100` HITL Onay → SQLite DB Commit
- **Tekrar Çalıştırma:** `node benchmarks/compare.mjs`

---

## 1. Adil Eşdeğerlik Doğrulaması (5/5 Özellik)

Her iki yığın da aynı SQLite (`node:sqlite`) motorunu ve aynı ortak Mock LLM sunucusunu kullanır:

| Özellik | A-HTML (RFC-0001 v0.3) | React + Express Kontrol | Durum |
| :--- | :--- | :--- | :--- |
| 1. Gizli `İç Not` sütunu izolasyonu | `data-agent-ignore` (sızıntı: `0`) | JS projeksiyonu (sızıntı: `0`) | Eşdeğer |
| 2. Canlı token streaming kartı | `IncrementalSlotParser` + SSE `slot-delta` | Express SSE + React state | Eşdeğer |
| 3. `kayit_guncelle` HITL onay kapısı | Native `<dialog>` + HMAC `approval_token` | React modal + `/api/tx/:id/decision` | Eşdeğer |
| 4. Reddetme sonrası temiz `rollback` | DB durumu: `Gecikmiş` | DB durumu: `Gecikmiş` | Eşdeğer |
| 5. Onay sonrası SQLite + canlı yenileme | DB durumu: `Ödendi` (SSR `DOMParser`) | DB durumu: `Ödendi` (`GET /api/invoices`) | Eşdeğer |

---

## 2. 8 Metrikli Karşılaştırma Tablosu

| # | Metrik | A-HTML (RFC-0001 v0.3) | React + Vite + Express (Best-Case) | Fark / Avantaj |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **Uygulama Kodu (LoC)** *(yorum/boş satır hariç)* | **0 satır istemci JS** · 116 satır HTML + 41 satır `.cproc` (toplam **157** satır) | **246 satır istemci** (JSX/Vite) + **279 satır sunucu** (Express) = **525 satır** | A-HTML istemcide **0 satır JS**; toplamda **70.1% daha az** uygulama kodu |
| **2** | **Bağımlılık Sayısı** *(doğrudan / toplam)* | **0** doğrudan · **0** geçişli (**0 paket**) | **5** doğrudan · **178** toplam paket (`package-lock.json`) | **178 → 0** tedarik zinciri bağımlılığı |
| **3** | **Disk Ayak İzi (`node_modules`)** | **0.00 MB** (**0 dosya**) | **47.34 MB** (**2,813 dosya**) | **%100 sıfır** disk yükü |
| **4** | **Tarayıcı JS Yükü** *(ham / gzip)* | **12.21 KB** ham · **3.79 KB** gzip (`public/ahtml.js`) | **223.12 KB** ham · **69.48 KB** gzip (`index-CP4Bfdwd.js`) | **18.3x daha küçük** ham · **18.3x daha küçük** gzip |
| **5** | **Derleme Süresi (Cold Build)** | **0 ms** *(derleme / bundler yok)* | **531 ms** (`vite build`) | Derleme adımı tamamen ortadan kalkar |
| **6** | **Air-Gap Taşınabilirlik** *(çevrimdışı arşiv)* | **50.0 KB** (`.tar.gz`, `npm install` yok, tek kopyala-çalıştır) | **10.61 MB** (`.tar.gz`, `dist/` + `node_modules/` veya iç npm aynası gerekir) | **217x daha küçük** air-gap dağıtım paketi |
| **7a** | **Protokol Gecikmesi — Streaming TTFS** *(100 tur)* | `p50 = 3.42 ms` · `p95 = 5.26 ms` *(Commit `p50 = 3.48 ms`)* | `p50 = 3.52 ms` · `p95 = 4.83 ms` *(Commit `p50 = 3.54 ms`)* | A-HTML ek DLP + VERIFY katmanına rağmen **~3.42 ms** mertebesinde |
| **7b** | **Protokol Gecikmesi — HITL Onay → DB Commit** *(100 tur)* | `p50 = 9.58 ms` · `p95 = 11.70 ms` *(HMAC + Idempotency + HTTP araç)* | `p50 = 7.67 ms` · `p95 = 9.32 ms` *(imzasız, süreç içi DB çağrısı)* | A-HTML kriptografik HMAC + SSRF + HTTP araç sınırına rağmen **tek haneli ms** |
| **8** | **Güvenlik Denetim Yüzeyi** | `innerHTML/eval`: **0** · `data-agent-ignore` tarayıcı duvarı + DLP + HMAC HITL · `npm audit`: **0** | `innerHTML/eval`: **0** · geliştiriciye bağlı JS filtre + imzasız HITL · `npm audit`: **0 bulgu (critical=0, high=0, moderate=0, low=0)** | Yapısal XSS imkansızlığı + kriptografik HITL + sıfır CVE yüzeyi |

---

## 3. Teknik Bulgular ve Dürüst Yorum

1. **Tarayıcı JS ve Dağıtım Farkı Dramatiktir:** En yalın React 19 + Vite derlemesi dahi hiçbir UI kütüphanesi eklenmeden **223.12 KB ham / 69.48 KB gzip** tarayıcı JS'i ve **47.34 MB (2,813 dosya)** `node_modules` üretir. A-HTML ise tüm ekranlar için tek seferlik **12.21 KB ham / 3.79 KB gzip** mikro-runtime ve **0 paket** ile çalışır.
2. **Protokol Gecikmesinde Dürüst Karşılaştırma:** `0 ms` gecikmeli ortak Mock LLM karşısında her iki sunucu da **tek haneli milisaniyelerde** (`~3–10 ms`) yanıt verir. React kontrol sunucusu SQLite güncellemesini doğrudan Express sürecinde imzasız çağırırken, A-HTML aynı işlemde **DLP taraması + JSON Schema argüman doğrulama + HMAC-SHA256 imza doğrulama + SSRF korumalı HTTP araç çağrısı + `X-Idempotency-Key` + deterministik `VERIFY`** katmanlarını çalıştırır ve buna rağmen `p50 = 9.58 ms` ile gerçek LLM yanıt sürelerinin (`500–4000 ms`) **%1'inin altında** protokol yükü oluşturur.
3. **Gerçek Fark Operasyonel Ölçekte Ortaya Çıkar:** İkinci bir kurumsal ekran (ör. SAP Bakım veya SOC Olay Masası) eklemek React yığınında yeni bileşenler, SSE okuyucu, onay state makinesi ve veri temizleme filtreleri gerektirirken; A-HTML'de yalnızca bir HTML `<agent>` etiketi ve sunucu tarafında bir `.cproc` dosyası eklenir (**0 yeni JS, 0 rebuild**).
4. **Air-Gap ve Kritik Altyapı Avantajı:** Rafineri, savunma veya kamu ağları gibi internetsiz (air-gap) ortamlarda **50.0 KB** boyutundaki tek bir A-HTML arşivini kopyalayıp `node src/gateway.mjs` ile çalıştırmak yeterlidir; özel npm aynası, bundler veya `178` paketlik güvenlik taraması gerekmez.
