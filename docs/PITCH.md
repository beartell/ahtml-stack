# A-HTML (Agentic HTML) — Kurumsal Konumlandırma ve Teknik Özet

> **Tek cümlelik özet:** *1990'larda `<form>` etiketi sunucuyla veri alışverişini JavaScript yazmadan web'in doğal parçası yaptı. **A-HTML (RFC-0001)**, **İnsan + Yapay Zeka ortak çalışma ekranlarını** XSS, veri sızıntısı ve satıcı bağımlılığı olmadan web'in doğal parçası yapar.*

---

## 1. Kategori Tanımı: "İnsan + Yapay Zeka Ortak Çalışma Ekranları"

Kurumsal dünyada yapay zekanın gerçek değer ürettiği yerlerin çoğu *boş bir sohbet kutusu* değildir; uzmanların halihazırda çalıştığı **operasyonel ekranlardır**:

- **Finans / ERP:** Fatura analizi, gecikmiş tahsilat ve onaylı durum güncelleme
- **Sağlık / EHR:** Hasta ilaç geçmişi, canlı ilaç etkileşimi uyarısı, doktor onaylı istem kaydı
- **DevOps / SRE:** Canlı servis metrikleri, kök neden analizi, insan onaylı `restart` / `rollback`
- **Sigorta & Muhasebe (Multimodal):** Fotoğraftan fiş/hasar analizi ve onaylı dosya açma
- **Hukuk / LegalTech:** Sözleşme maddelerinde çok kademeli risk analizi ve avukat onaylı revize
- **E-Ticaret / CRM:** Temsilci yanıtında canlı politika denetimi ve onaylı iade/kupon işlemi
- **Eğitim & Kamu Portalları:** Cevap anahtarını gizleyerek canlı Sokratik rehberlik

Bu ekranların **4 ortak zorunluluğu** vardır:
1. Hassas veriler (TC kimlik, kredi kartı, API anahtarı, ticari sır) modele **asla sızmamalıdır**.
2. Yapay zeka çıktısı ekranda **XSS / kod enjeksiyonu** yaratamamalıdır.
3. Yazma/değiştirme aksiyonları **insan onayı (HITL)** olmadan çalışmamalıdır.
4. Her işlem **denetlenebilir (audit)** ve **geri alınabilir (`rollback`)** olmalıdır.

---

## 2. Mevcut Yaklaşımlarla Farkımız

| Kriter | Klasik LLM + SPA (LangChain / AI SDK / React) | Ham Text2SQL | **A-HTML (RFC-0001)** |
| :--- | :--- | :--- | :--- |
| **İstemci Kodu** | Her ekran için yüzlerce satır React/SSE/modal kodu | Özel sorgu/tablo arayüzü | **Sıfır uygulama JS'i** (~9 KB tek mikro-runtime) |
| **XSS Güvenliği** | Markdown/HTML sanitizer'a ve prompt'a güvenir | Orta | **Yapısal olarak imkansız** (yalnızca `<template>` + `textContent`) |
| **KVKK / PII Gizliliği** | Prompt kuralına güvenir (injection ile aşılabilir) | Şema ve satır sızıntısı riski | **Tarayıcı duvarı (`data-agent-ignore`)** — veri tarayıcıdan çıkmaz |
| **Yazma Güvenliği (HITL)** | Her projede özel modal + state makinesi yazılır | Tehlikeli (`UPDATE`/`DELETE`) | **Native `<dialog role="agent-approval">` + D-V-C-R `rollback`** |
| **Mevcut (Legacy) Sisteme Uyum** | Frontend'i React/Next'e taşımak gerekir | Ayrı BI aracı gerekir | **PHP, Django, Rails, Spring, .NET, saf HTML'e 5 satırla takılır** |
| **Model Bağımsızlığı** | SDK/şema değişiklikleri ön yüzü etkiler | Prompt/şema kırılgan | **`.env` tek satır** (yerel `llama.cpp`, `vLLM`, OpenAI/Gemini/Claude) |

> **Önemli:** A-HTML, LangChain / LlamaIndex / Langfuse'un rakibi değildir — **tamamlayıcısıdır**. İsterseniz gateway arkasında LangChain veya MCP çalıştırabilir, `logs/audit.jsonl` olaylarını Langfuse'a aktarabilirsiniz. A-HTML tarayıcı ile ajan arasındaki sözleşmeyi standartlaştırır.

---

## 3. Regülasyon ve Kurumsal Güvenlik (Kutudan Çıktığı Gibi)

- **KVKK / GDPR / HIPAA:** `data-agent-ignore` ile işaretli DOM hücreleri tarayıcıda serileştirmeden önce silinir; model prompt injection yese bile bilmediği veriyi sızdıramaz.
- **EU AI Act (Madde 14 — İnsan Gözetimi):** `effect="write"` işaretli hiçbir araç kullanıcının native `<dialog>` onayı olmadan yürütülemez.
- **SOC2 / Kurumsal Denetim İzi:** Her işlem (`tx_id`, prosedür, çağrılan araçlar, insan onayı/reddi, gecikme, `commit`/`rollback`) sıralı JSONL dosyasına (`logs/audit.jsonl`) ve `GET /audit` uç noktasına yazılır.
- **SSRF & Sözleşme Kabuğu (`VERIFY`):** Araç çağrıları `same-origin` / `TOOL_ALLOWED_ORIGINS` beyaz listesiyle kısıtlıdır; slot uzunluk (`min`/`max`) veya şablon ihlallerinde işlem otomatik `rollback` olur.

---

## 4. Kanıtlanmış Referans Uygulama ve Ölçümler

Bu repodaki sıfır bağımlılıklı referans uygulama (`RFC-0001 v0.3`) **tek sunucuda 9 sektör demosunu** ve **13 sıcak yüklenen `.cproc` sözleşmesini** kalıcı `node:sqlite` veritabanı üzerinde canlı olarak çalıştırır:

- **Bağımlılık:** `0` harici npm paketi (yalnızca Node 20+ yerleşik modülleri ve standart Web API'leri).
- **Test Güvencesi:** `npm test` — **45/45 birim & entegrasyon testi** (`~580 ms`, DLP + HMAC HITL + 1-Hop Onarım + `partial-commit` + MCP + SQLite dahil).
- **Gateway Protokol Yükü (`npm run bench`):**
  - Artımlı JSON Slot Ayrıştırıcı: **~272.000 sözleşme/sn** (`60.2 MB/sn`, `p50 = 2.7 µs`)
  - `.cproc` TOML ayrıştırma & doğrulama: **~36.500 ops/sn** (`ort = 27.4 µs`)
  - Gateway SSE D-V-C-R yükü: **TTFS `p50 ≈ 3.04 ms`**, **Commit `p50 ≈ 3.06 ms`**
- **A-HTML vs. En Yalın React 19 + Vite 6 + Express 5 Kıyaslaması (`node benchmarks/compare.mjs` — aynı 5 özellik, 100 tur):**
  - **Uygulama Kodu (LoC):** `0` satır istemci JS (116 HTML + 41 `.cproc` = **157 satır**) vs. **525 satır** React/Express (**%70.1 daha az kod**)
  - **Bağımlılık & Disk:** **0 paket / 0 MB** vs. **178 paket / 47.34 MB** (`2,813` dosya `node_modules`)
  - **Tarayıcı JS Yükü:** **12.21 KB ham / 3.79 KB gzip** vs. **223.12 KB ham / 69.48 KB gzip** (**18.3x daha küçük**)
  - **Cold Build & Air-Gap Arşiv:** **0 ms / 50.0 KB** vs. **531 ms / 10.61 MB** (**217x daha küçük air-gap paketi**)
  - **Protokol Gecikmesi (0 ms Mock LLM):** Streaming TTFS `p50 = 3.42 ms` vs. `3.52 ms`; HITL Onay → DB Commit `p50 = 9.58 ms` (HMAC-SHA256 + DLP + Idempotency + HTTP araç) vs. `7.67 ms` (imzasız)
- **Canlı Model Değişimi Kanıtı:** Yerel `llama.cpp` üzerinde `LFM3-Omni-2B` → `gemma-4-E4B-it` (Vision destekli) geçişi **HTML ve istemci JS'te tek satır değiştirmeden** doğrulandı.

---

## 5. Ne Zaman A-HTML, Ne Zaman Değil?

- **Doğru kullanım:** Mevcut veya yeni **İnsan + Yapay Zeka ortak çalışma ekranları** (ERP, EHR, CRM, Legal, DevOps/SRE, Sigorta/Multimodal, EdTech, Kamu portalları).
- **Kapsam dışı (Non-Goals):** Saatlerce arka planda insan olmadan çalışan otonom çoklu-ajan graf orkestrasyonları (LangGraph/Temporal alanı) ve ağır istemci canvas/IDE uygulamaları.

---

## 6. İlgili Belgeler
- Standart Taslağı: [docs/RFC-0001.md](RFC-0001.md)
- A-HTML vs. React + Express 8 Metrikli Benchmark Raporu: [docs/BENCHMARK-VS-REACT.md](BENCHMARK-VS-REACT.md)
- W3C TAG / Community Group Explainer (İngilizce): [docs/W3C-EXPLAINER.md](W3C-EXPLAINER.md)
- Beartell BearHive & Kritik Altyapılar (TÜPRAŞ/SOCAR) Mimarisi: [docs/BEARHIVE-CRITICAL-INFRA.md](BEARHIVE-CRITICAL-INFRA.md)
- Canlı Demo Showcase Kataloğu: `http://127.0.0.1:3000/` (`npm start`)
