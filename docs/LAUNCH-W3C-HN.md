# A-HTML (RFC-0001 v0.4) — Açık Kaynak, LinkedIn, Show HN ve W3C Lansman Paketi

Bu belge `ahtml-stack` (Beartell, https://www.beartell.com · GitHub: https://github.com/beartell/ahtml-stack) projesinin kamuya açılış metinlerini içerir. Tüm metrikler Apple M4 (`Node v26.8.1`, `100` tur) üzerinde `node benchmarks/compare.mjs` ile ölçülmüştür.

---

## 1. Show HN Gönderisi

**Title:**
Show HN: A-HTML (RFC-0001) – Declarative HTML5 + HTTP/SSE for AI apps (0 deps, 3.8 KB)

**Body:**
Hi HN,

Today, adding an LLM to an enterprise web screen usually means either bolting a chat sidebar onto the corner or pulling in a heavy SPA + Agent SDK stack with hundreds of npm packages.

We asked a simpler question: in the 1990s, `<form>` made client-server data exchange a native part of HTML without JS. What if we did the same for Human + AI Co-Work Surfaces (ERP/SAP, EHR, SOC, Finance, DevOps)?

Meet **A-HTML (RFC-0001 v0.4)** — think of it as *HTMX + SQL Stored Procedures + ACID Transactions for LLMs*:

- **0 external dependencies** (`dependencies: {}`, `devDependencies: {}`), 100% air-gap compatible (Node 20+ built-ins + `node:sqlite` WAL + `systemd`/offline Dockerfile).
- **12.21 KB raw / 3.79 KB gzip** browser runtime (`public/ahtml.js`), **0 lines of client application JS** per screen.
- **Structural XSS impossibility:** `ahtml.js` never calls `innerHTML` or `eval`. Model outputs stream exclusively into pre-authored `<template>` `[slot]` elements via `textContent`.
- **Two-layer privacy:** `[data-agent-ignore]` strips sensitive DOM nodes (national IDs, PLC IPs, secrets) before leaving the browser, backed by deterministic server-side DLP (`tr_tckn`, Luhn cards, IBAN, JWT/Bearer, RFC 1918 IPs).
- **D-V-C-R, Cryptographic HITL & OIDC RS256:** State-mutating tools (`effect="write"`) pause on native `<dialog role="agent-approval">`, bound by HMAC-SHA256 `approval_token` + `args_sha256` + Same-Origin checks, zero-dependency OIDC/JWKS (`RS256`), persistent SQLite `idempotency_keys`, and `partial-commit` recovery.
- **Front-Door A-HTML, Back-Door MCP:** Prompts, model profiles (`fast|vision|reasoning`), and `http`/`mcp` connectors live in hot-reloaded server-side `.cproc` (TOML) files — swapping local `llama.cpp` models (`LFM3-Omni-2B` -> `gemma-4-E4B-it` Vision) requires zero HTML/JS changes.

We benchmarked the exact same 5-feature Invoice HITL screen against a stripped-down React 19 + Vite 6 + Express 5 control app (`node benchmarks/compare.mjs`, Apple M4, 100 runs):

- App code: **157 LoC (0 client JS)** vs **525 LoC** (-70.1%)
- Dependencies: **0 packages** vs **178 packages** (`47.34 MB` `node_modules`)
- Browser JS: **3.79 KB gzip** vs **69.48 KB gzip** (18.3x smaller)
- Air-gap `.tar.gz`: **50.0 KB** vs **10.61 MB** (217x smaller)
- Streaming TTFS `p50`: **3.42 ms** vs **3.52 ms**
- HITL -> SQLite Commit `p50`: **9.58 ms** (full HMAC + DLP + SSRF + VERIFY) vs **7.67 ms** (unsigned in-process)

Full 16-page IETF-style RFC (`docs/RFC-0001.txt`), 9 vertical demos, and 51/51 passing tests are in the repo. Feedback, red-teaming, and W3C discussion welcome!

GitHub: https://github.com/beartell/ahtml-stack
v0.4.0 Release & Air-Gap Bundle: https://github.com/beartell/ahtml-stack/releases/tag/v0.4.0
Maintainer: https://www.beartell.com

---

## 2. W3C WICG / WebML Community Group Çıkış Mesajı

**Subject:** Proposal / Explainer: Agentic HTML (A-HTML, RFC-0001 v0.4) — Declarative Hypermedia & Transactional HITL for Human + AI Co-Work Surfaces

Hello WICG / WebML CG,

While initiatives like **WebMCP** focus on exposing websites as tools to external autonomous agents, enterprises face an orthogonal browser-side problem: embedding governed, auditable AI assistance *inside* existing HTML screens (ERP/SAP, EHR, SOC, Finance) without introducing XSS vectors, PII leakage, or SPA framework lock-in.

We are sharing our Experimental specification (**RFC-0001 v0.4**, 16-page wire/markup spec in `docs/RFC-0001.txt`) and zero-dependency reference implementation (`ahtml-stack`, 51/51 tests) built around six HTML5 primitives:
1. `<agent>` / `<tool>` bindings to server-side `.cproc` contracts
2. `<form action="agent:#id">` and reactive `<output trigger="idle(ms)">`
3. `<template>` + `[slot]` (`textContent`-only rendering; zero `innerHTML`)
4. `[data-agent-ignore]` browser-side context privacy boundary
5. Native `<dialog role="agent-approval">` bound to HMAC-SHA256 `approval_token`
6. D-V-C-R HTTP/SSE wire protocol (`state`, `slot-delta`, `approval-required`, `commit`, `partial-commit`, `rollback`)

We would love feedback from the group on:
- Standardizing declarative `[data-agent-ignore]` context exclusion semantics
- Aligning `<dialog role="agent-approval">` with accessible browser HITL patterns
- Complementing WebMCP (external agents -> web) with A-HTML (governed agents inside web pages)

Repo: https://github.com/beartell/ahtml-stack | Explainer: `docs/W3C-EXPLAINER.md` | Full RFC: `docs/RFC-0001.txt` | Beartell: https://www.beartell.com

---

## 3. `README.md` Üst Vitrin Bloğu (Doğrulanmış Apple M4 Tablosu)

~~~markdown
> **1990'larda `<form>` sunucuyla veri alışverişini JS yazmadan web'in doğal parçası yaptı.**
> **A-HTML (RFC-0001 v0.3)** ise İnsan + Yapay Zeka ortak çalışma ekranlarını sıfır bağımlılık, yapısal XSS imkansızlığı ve kriptografik HITL onayı ile web'in doğal parçası yapar.

| Metrik (`Apple M4 · Node v26.8.1 · 100 tur`) | A-HTML (`RFC-0001 v0.3`) | React 19 + Vite 6 + Express 5 | Fark |
| :--- | :--- | :--- | :--- |
| Uygulama Kodu (LoC) | **157** (**0 satır istemci JS**) | 525 (246c + 279s) | **%70.1 daha az kod** |
| Harici `npm` Bağımlılığı | **0 paket** (`0.00 MB`) | 178 paket (`47.34 MB`) | **178 -> 0** paket |
| Tarayıcı JS Yükü | **12.21 KB** (`3.79 KB` gzip) | 223.12 KB (`69.48 KB` gzip) | **18.3x daha küçük** |
| Air-Gap `.tar.gz` Arşivi | **50.0 KB** | 10.61 MB | **217x daha küçük** |
| Streaming TTFS (`p50`) | **3.42 ms** | 3.52 ms | ~eşit (DLP+VERIFY dahil) |
| HITL -> SQLite Commit (`p50`) | **9.58 ms** *(HMAC+DLP+SSRF)* | 7.67 ms *(imzasız)* | ~1.9 ms kriptografik kabuk |

- **Tam 16 Sayfalık Retro Spesifikasyon:** `docs/RFC-0001.txt`
- **Etkileşimli Arşiv Web Sayfası & RFC Okuyucu:** `http://127.0.0.1:3000/spec`
- **GitHub Deposu & Release:** https://github.com/beartell/ahtml-stack
- **Geliştirici & Kurumsal Destek:** [Beartell](https://www.beartell.com)
~~~

---

## 4. LinkedIn Lansman Paylaşımı (Carousel PDF + İlk Yorum Stratejisi)

> **Paylaşım Önerisi:** Gönderiye `docs/A-HTML-Tutorial-Sunum.pdf` dosyasını LinkedIn **Belge / Carousel (13 slayt, 16:9)** olarak ekleyin; dış link baskılamasını önlemek için bağlantıları ilk yorumda ayrıca sabitleyin.

### 4.1. Türkçe LinkedIn Gönderisi

1990'larda tek bir `<form>` etiketi, tek satır JavaScript yazmadan web'i sunucuyla konuşturdu.

Bugün ise bir ERP, SAP, sağlık veya finans ekranına yapay zeka eklemek istediğinizde ya köşeye kopuk bir sohbet kutusu sıkıştırılıyor ya da yüzlerce `npm` paketli ağır SPA çatıları kuruluyor.

Biz **Beartell** olarak bu soruya çok daha yalın bir yanıt geliştirdik ve açık kaynak olarak yayınladık: **A-HTML (Agentic HTML — RFC-0001 v0.4)**.

A-HTML, **İnsan + Yapay Zeka ortak çalışma ekranlarını** ekstra framework olmadan doğrudan standart HTML5 ve HTTP'nin doğal parçası yapar:

🔹 **Sıfır Bağımlılık, Sıfır İstemci Uygulama Kodu:** Sunucuda yalnızca Node yerleşik modülleri (`0` harici paket), tarayıcıda tek bir `3.79 KB` (gzip) mikro-runtime. Yeni bir AI ekranı eklemek için tek satır istemci JS yazılmaz.
🔹 **Yapısal XSS İmkansızlığı:** Model hiçbir zaman ekrana serbest HTML/JS basamaz; çıktılar yalnızca önceden izinli `<template>` slotlarına `textContent` ile akar.
🔹 **İki Katmanlı Gizlilik (KVKK / IEC 62443):** `data-agent-ignore` ile işaretlenen hassas hücreler (TCKN, PLC IP, ticari sır) tarayıcıdan hiç çıkmaz; sunucuda 5 kurallı deterministik DLP ikinci kalkanı oluşturur.
🔹 **Kriptografik İnsan Onayı (HITL):** Veriyi değiştiren hiçbir araç (SAP iş emri, fatura güncelleme, SOC müdahalesi) `<dialog>` üzerinden HMAC-SHA256 imzalı insan onayı olmadan çalışmaz. Reddedilirse temiz `rollback` olur.
🔹 **Ön Kapı A-HTML, Arka Kapı MCP:** Promptlar, model seçimi (`llama.cpp`, BearHive veya bulut) ve REST/MCP bağlantıları sunucudaki `.cproc` sözleşmelerinde yaşar. Modeli değiştirdiğinizde ön yüzde tek satır kod değişmez.

Aynı 5 özellikli **Fatura HITL** ekranını en yalın React 19 + Vite 6 + Express 5 yığınıyla Apple M4 üzerinde birebir yarıştırdık:
• Uygulama kodu: **157 satır (0 JS)** vs **525 satır** (`%70` daha az)
• Harici `npm` paketi: **0 paket** vs **178 paket (`47.3 MB`)**
• Tarayıcı JS yükü: **3.79 KB** vs **69.48 KB** (**18.3x daha küçük**)
• Air-Gap (çevrimdışı) dağıtım paketi: **50 KB** vs **10.61 MB** (**217x daha küçük**)

16 sayfalık IETF formatında `RFC-0001 v0.4` spesifikasyonu, OIDC/JWKS (`RS256`) desteği, kalıcı SQLite katmanı, Air-Gap dağıtım kiti ve 9 canlı sektör demosuyla (SAP PM/MM, OT/IT SOC, Finans, Sağlık, DevOps, Vision, Hukuk, CRM, Eğitim) birlikte **MIT lisansıyla** yayında.

Geri bildirimlerinizi, güvenlik testlerinizi ve katkılarınızı bekliyoruz (bağlantılar ilk yorumda 👇).

#AHTML #OpenSource #WebStandards #AI #EnterpriseAI #Hypermedia #MCP #CyberSecurity #AirGap #Beartell

### 4.2. İngilizce LinkedIn Gönderisi (Global Erişim)

In the 1990s, `<form>` made client–server data exchange a native part of HTML without writing a single line of JavaScript.

Today, adding AI to an enterprise screen (ERP/SAP, SOC, Healthcare, Finance) usually means either bolting a disconnected chat sidebar onto the corner or pulling in 180+ `npm` packages and complex SPA state machines.

Today at **Beartell**, we are open-sourcing **A-HTML (Agentic HTML — RFC-0001 v0.4)**: declarative HTML5 + HTTP/SSE hypermedia for **Human + AI Co-Work Surfaces**.

Think of it as *HTMX + SQL Stored Procedures + ACID Transactions for LLMs*:

• **Zero dependencies (`dependencies: {}`)** — `3.79 KB` gzip browser runtime, `0` lines of client application JS per screen.
• **Structural XSS impossibility** — zero `innerHTML` or `eval`; tokens stream strictly into `<template>` `[slot]` nodes via `textContent`.
• **Two-layer privacy** — `[data-agent-ignore]` keeps sensitive DOM cells (national IDs, PLC IPs, secrets) inside the browser, backed by deterministic server-side DLP.
• **Cryptographic HITL & D-V-C-R** — write actions pause on native `<dialog role="agent-approval">` bound to HMAC-SHA256 `approval_token`, OIDC/JWKS (`RS256`), and persistent SQLite `idempotency_keys`.
• **Front-door A-HTML, back-door MCP** — swap local `llama.cpp` models (Gemma 4 Vision / LFM3) or air-gapped endpoints in server-side `.cproc` contracts with zero HTML/JS changes.

Benchmarked head-to-head against a minimal React 19 + Vite 6 + Express 5 control app (Apple M4, 100 runs):
→ App code: **157 LoC (0 client JS)** vs **525 LoC** (`-70.1%`)
→ Supply chain: **0 packages** vs **178 packages (`47.34 MB`)**
→ Browser JS: **3.79 KB gzip** vs **69.48 KB gzip** (**18.3x smaller**)
→ Air-Gap `.tar.gz`: **50 KB** vs **10.61 MB** (**217x smaller**)

Includes the full 16-page IETF-style `RFC-0001 v0.4` spec, 9 live enterprise demos, `51/51` passing tests, and an offline `systemd`/Docker air-gap kit — MIT licensed (links in the first comment 👇).

#OpenSource #WebStandards #HTML5 #AI #MCP #Hypermedia #ZeroDependencies #EnterpriseAI #AirGap #Beartell

### 4.3. İlk Yorum Şablonu (LinkedIn)

🔗 GitHub Deposu (MIT · 51/51 test · 9 canlı demo): https://github.com/beartell/ahtml-stack
📦 v0.4.0 Release & Air-Gap Paketi (`101.1 KB`): https://github.com/beartell/ahtml-stack/releases/tag/v0.4.0
📄 16 Sayfalık `RFC-0001 v0.4` Spesifikasyonu: https://github.com/beartell/ahtml-stack/blob/main/docs/RFC-0001.txt
📊 Apple M4 Benchmark Raporu: https://github.com/beartell/ahtml-stack/blob/main/docs/BENCHMARK-VS-REACT.md
🌐 Beartell: https://www.beartell.com
