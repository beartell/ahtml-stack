# A-HTML Stack (`RFC-0001 v0.4`)

**Declarative HTML5 + HTTP/SSE hypermedia for Human + AI Co-Work Surfaces — zero dependencies, structural XSS impossibility, cryptographic HITL approvals, and air-gap ready.**

> In the 1990s, `<form>` made client–server data exchange a native part of HTML without JavaScript.
> **A-HTML (`RFC-0001`)** does the same for enterprise AI screens (ERP/SAP, OT/IT SOC, EHR, Finance, DevOps, Legal) — without SPA frameworks, client SDKs, or external `npm` packages.

- **Version:** `0.4.0` · **Spec:** [`RFC-0001 v0.4`](docs/RFC-0001.txt) (16-page IETF-style) · **License:** [MIT](LICENSE)
- **Dependencies:** `0` (`dependencies: {}`, `devDependencies: {}`) · **Tests:** `51 / 51` passing (`node:test`)
- **Maintainer:** [Beartell](https://www.beartell.com)

---

## 10-Second Example

```html
<!-- 1. Bind a server-side .cproc contract (prompts & models stay on the server) -->
<agent id="invoice-agent" src="/cproc/fatura-analiz" memory="session"
       context="#sales-table" allow-templates="#summary-card, #alert-card">
  <tool name="kayit_guncelle" effect="write" require-approval="#approval-modal"></tool>
</agent>

<!-- 2. Browser privacy wall: cells tagged data-agent-ignore never leave the browser -->
<table id="sales-table">
  <tr><td>104</td><td>Kuzey Enerji</td><td>42000</td><td data-agent-ignore>INTERNAL-SECRET</td></tr>
</table>

<!-- 3. Standard HTML form -> streaming <template> slots (textContent only, 0 innerHTML) -->
<form action="agent:#invoice-agent" target="#result" stream>
  <input name="soru" placeholder="Mark invoice 104 as paid" required>
  <button type="submit">Run</button>
</form>

<template id="summary-card">
  <article class="card"><h3 slot="baslik"></h3><p slot="icerik"></p></article>
</template>
<output id="result"></output>

<!-- 4. Native HITL approval gate bound to HMAC-SHA256 approval_token -->
<dialog id="approval-modal" role="agent-approval">...</dialog>
<script type="module" src="/ahtml.js"></script>
```

---

## Key Capabilities (`v0.4.0`)

- **Zero Dependencies & Tiny Runtime:** Node 20+ built-ins (`node:sqlite` WAL, `node:crypto`, `node:http`) on the server; single `12.21 KB` raw / `3.79 KB` gzip browser runtime (`public/ahtml.js`) with **0 lines of client app JS** per screen.
- **Structural XSS Impossibility:** `public/ahtml.js` never calls `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval`. Model tokens stream exclusively into pre-authored `<template>` `[slot]` elements via `textContent`.
- **Two-Layer Privacy:** Browser-side `[data-agent-ignore]` DOM wall + deterministic server-side DLP (`src/dlp.mjs`: national ID mod-10, Luhn cards, IBAN, JWT/Bearer/API keys, RFC 1918 OT private IPs).
- **D-V-C-R Transactions & Cryptographic HITL:** `effect="write"` tools pause on native `<dialog role="agent-approval">` signed with HMAC-SHA256 (`approval_token` + `args_sha256` + Same-Origin), backed by persistent SQLite `idempotency_keys`, `partial-commit` recovery, and 1-hop JSON Schema self-repair.
- **Enterprise Auth & Connectors:** Zero-dependency OIDC/JWKS (`RS256`) verifier (`AUTH_MODE=oidc`), hot-reloaded TOML `.cproc` contracts, HTTP REST + MCP Streamable HTTP (`JSON-RPC 2.0`), and multi-profile LLM routing (`llama.cpp`, BearHive, OpenAI-compatible).

---

## Verified Benchmark — A-HTML vs. Minimal React 19 + Vite 6 + Express 5

Measured on **Apple M4 (`Node v26.8.1`, 100 iterations, shared `0 ms` Mock LLM)** implementing the exact same 5-feature Invoice HITL screen. Reproducible via `node benchmarks/compare.mjs` ([full report](docs/BENCHMARK-VS-REACT.md)):

| Metric | A-HTML (`RFC-0001 v0.4`) | React 19 + Vite 6 + Express 5 | Delta |
| :--- | :--- | :--- | :--- |
| Application Code (LoC) | **157** (**0 client JS**) | 525 (246 client + 279 server) | **70.1% less code** |
| External `npm` Packages | **0 packages** (`0.00 MB`) | 178 packages (`47.34 MB`) | **178 → 0** |
| Browser JS Payload | **12.21 KB** (`3.79 KB` gzip) | 223.12 KB (`69.48 KB` gzip) | **18.3x smaller** |
| Cold Build Time | **0 ms** *(no bundler)* | 531 ms (`vite build`) | Zero build step |
| Air-Gap Archive (`.tar.gz`) | **50.0 KB** *(single screen)* | 10.61 MB | **217x smaller** |
| Streaming TTFS (`p50`) | **3.42 ms** *(DLP + VERIFY)* | 3.52 ms | Parity (`p50` faster) |
| HITL → SQLite Commit (`p50`) | **9.58 ms** *(HMAC + SSRF + HTTP)* | 7.67 ms *(unsigned in-process)* | **~1.9 ms** security shell |

---

## Quick Start

Requires **Node.js 22+** (built-in `node:sqlite`). No `npm install` required.

```bash
cp .env.example .env      # Point LLM_BASE_URL to local llama.cpp, BearHive, or OpenAI-compatible API
npm test                  # 51 / 51 unit & integration tests (~565 ms)
npm start                 # Starts gateway on http://127.0.0.1:3000
```

Open:
- `http://127.0.0.1:3000/` — **9 Live Vertical Demos** (SAP PM/MM, OT/IT SOC, Finance, Clinical EHR, DevOps, Vision, Legal, CRM, Socratic EdTech)
- `http://127.0.0.1:3000/spec` — **Interactive RFC-0001 v0.4 Spec & Reader**
- `http://127.0.0.1:3000/RFC-0001.txt` — **16-Page Plain-Text Specification**

### Air-Gap Deployment

Build a self-contained, SHA-256 verified offline runtime bundle (`~100 KB`, includes hardened `systemd` unit and offline `Dockerfile`):

```bash
bash deploy/build-airgap-bundle.sh
```

---

## Documentation & Links

- **16-Page Specification (IETF-style):** [`docs/RFC-0001.txt`](docs/RFC-0001.txt) · [`docs/RFC-0001.md`](docs/RFC-0001.md)
- **W3C WICG / WebML Explainer:** [`docs/W3C-EXPLAINER.md`](docs/W3C-EXPLAINER.md)
- **8-Metric Benchmark Report:** [`docs/BENCHMARK-VS-REACT.md`](docs/BENCHMARK-VS-REACT.md)
- **Developer Tutorial & Slides:** [`docs/TUTORIAL.md`](docs/TUTORIAL.md) · [`docs/A-HTML-Tutorial-Sunum.html`](docs/A-HTML-Tutorial-Sunum.html)
- **Changelog & Releases:** [`CHANGELOG.md`](CHANGELOG.md) · [GitHub Releases](https://github.com/beartell/ahtml-stack/releases)
- **License:** [MIT](LICENSE) — Developed by [Beartell](https://www.beartell.com)
