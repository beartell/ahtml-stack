# A-HTML & DVCR `v0.5.0`

**Zero-dependency Agentic HTML5 (`A-HTML`), powered by the language-agnostic `DVCR` (`Draft -> Verify -> Commit / Rollback`) transactional security protocol.**

> Just as the Web standardized on **HTML** (declarative markup) + **HTTP** (stateless wire protocol), enterprise Human + AI co-work surfaces split cleanly into two layers:
> - **A-HTML (Layer 4):** A `3.79 KB` gzip HTML5 runtime (`public/ahtml.js`) with **zero application JS**, structural XSS impossibility, and native `<dialog>` HITL gates.
> - **DVCR (Layer 3):** A deterministic, language-agnostic transactional security valve (`DLP -> Schema Repair -> Cryptographic HITL -> Idempotent Commit / Partial-Commit / Rollback`) running across **8 zero-dependency runtimes** (Node.js, Go, Java, C#, Rust, C11, C++20, Python 3).

- **Release:** `v0.5.0` · **Protocol Version:** [`RFC-0001 Protocol v0.4`](docs/RFC-0001.txt) (16-page IETF-style) · **License:** [MIT](LICENSE)
- **External Dependencies:** `0` across **all 8 runtimes** (`dependencies: {}`, `devDependencies: {}`)
- **Verification:** `55 / 55` reference tests (`node:test`) · **8 / 8 runtimes passing `10 / 10` black-box Conformance TCK**
- **Maintainer:** [Beartell](https://www.beartell.com)

---

## 10-Second Example (A-HTML Surface)

```html
<!-- 1. Bind a server-side .cproc contract (prompts & models never reach the browser) -->
<agent id="invoice-agent" src="/cproc/fatura-analiz" memory="session"
       context="#sales-table" allow-templates="#summary-card, #alert-card">
  <tool name="kayit_guncelle" effect="write" require-approval="#approval-modal"></tool>
</agent>

<!-- 2. Browser privacy wall: cells tagged data-agent-ignore never leave the DOM -->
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

## 8 Zero-Dependency DVCR Runtimes (`npm run conformance:all`)

Because **DVCR** is a wire protocol (HTTP/1.1 + SSE + JSON + `.cproc` TOML), any backend language can serve the exact same A-HTML pages and `.cproc` contracts. Every runtime below passes the exact same **4 shared JSON vectors** (`conformance/vectors/`) and **10 black-box HTTP/SSE Conformance TCK suites** (`conformance/runner.mjs`):

| Runtime | Directory | External Deps | Artifact Size | Conformance TCK | Wall Time (M4) |
| :--- | :--- | :--- | :--- | :--- | ---: |
| **Node.js (Ref)** | [`src/`](src/gateway.mjs) | `0` npm pkgs | Reference JS | **PASS (10/10)** | `187 ms` |
| **Go (Static)** | [`runtimes/dvcr-go/`](runtimes/dvcr-go/) | `0` Go mods | `7.05 MB` *(macOS/Linux/Win)* | **PASS (10/10)** | `324 ms` |
| **Java 21 (VT)** | [`runtimes/dvcr-java/`](runtimes/dvcr-java/) | `0` Maven JARs | `58 KB` (`dvcr-java.jar`) | **PASS (10/10)** | `1507 ms` |
| **C# (.NET 11)** | [`runtimes/dvcr-net/`](runtimes/dvcr-net/) | `0` NuGet pkgs | `103 KB` (`dvcr-net.dll`) | **PASS (10/10)** | `998 ms` |
| **Rust (Pure)** | [`runtimes/dvcr-rs/`](runtimes/dvcr-rs/) | `0` crates | `990 KB` *(pure SHA256/RSA)* | **PASS (10/10)** | `332 ms` |
| **C11 (`libdvcr`)** | [`runtimes/dvcr-c/`](runtimes/dvcr-c/) | `0` ext libs | `121 KB` *(+ `69 KB` C ABI)* | **PASS (10/10)** | `363 ms` |
| **C++20 (RAII)** | [`runtimes/dvcr-cpp/`](runtimes/dvcr-cpp/) | `0` ext libs | `212 KB` *(wraps `libdvcr`)* | **PASS (10/10)** | `403 ms` |
| **Python 3 (FFI)** | [`runtimes/dvcr-py/`](runtimes/dvcr-py/) | `0` pip pkgs | `69 KB` *(`ctypes` + `libdvcr`)* | **PASS (10/10)** | `4567 ms` |

See [`runtimes/README.md`](runtimes/README.md) for per-language build instructions and the reusable `libdvcr` C ABI (`runtimes/dvcr-c/include/dvcr.h`).

---

## Core Security & Transaction Guarantees

- **Structural XSS Impossibility:** `public/ahtml.js` never invokes `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval`. Streaming tokens write strictly via `textContent` into allowlisted `<template>` slots.
- **Two-Layer Privacy:** Browser `[data-agent-ignore]` DOM exclusion + deterministic 5-rule server DLP (`tr_tckn` mod-10, Luhn cards, IBAN, JWT/Bearer/API keys, RFC 1918 OT private IPs) executed before any prompt reaches an LLM.
- **Cryptographic HITL & Idempotency:** `effect="write"` tools pause on native `<dialog role="agent-approval">` signed with constant-time HMAC-SHA256 (`approval_token`, `args_sha256`, Same-Origin `Origin` check, actor binding, TTL), backed by persistent SQLite `idempotency_keys`, `X-Idempotency-Key` / MCP `_meta.idempotencyKey`, `partial-commit`, and 1-hop JSON Schema self-repair.
- **Enterprise Auth & Connectors:** Zero-dependency OIDC/JWKS (`RS256`) verifier (`AUTH_MODE=oidc`, rejecting `alg:none` and `HS256`), hot-reloaded TOML `.cproc` contracts, HTTP REST + MCP Streamable HTTP (`JSON-RPC 2.0`), and multi-profile LLM routing (`llama.cpp`, BearHive, OpenAI-compatible).

---

## Verified Benchmark — A-HTML vs. Minimal React 19 + Vite 6 + Express 5

Measured on **Apple M4 (100 iterations, shared `0 ms` Mock LLM)** implementing the exact same 5-feature Invoice HITL screen. Reproducible via `node benchmarks/compare.mjs` ([full report](docs/BENCHMARK-VS-REACT.md)):

| Metric | A-HTML (`RFC-0001`) | React 19 + Vite 6 + Express 5 | Delta |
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

Requires **Node.js 22+** (built-in `node:sqlite`) for the reference server — or run any compiled DVCR binary (`dvcr-go`, `dvcr-java.jar`, `dvcr-rs`, `dvcr-c`, `dvcr-cpp`, `dvcr-net`, `dvcr-py`). No `npm install` required.

```bash
cp .env.example .env      # Point LLM_BASE_URL to local llama.cpp, BearHive, or OpenAI-compatible API
npm test                  # 55 / 55 reference unit & vector tests (~620 ms)
npm run conformance       # 10 / 10 black-box RFC-0001 Protocol v0.4 TCK (Node.js)
npm run conformance:all   # 8 / 8 polyglot DVCR conformance matrix
npm start                 # Starts gateway on http://127.0.0.1:3000
```

Open:
- `http://127.0.0.1:3000/` — **9 Live Vertical Demos** (SAP PM/MM, OT/IT SOC, Finance, Clinical EHR, DevOps, Vision, Legal, CRM, Socratic EdTech)
- `http://127.0.0.1:3000/spec` — **Interactive RFC-0001 Protocol v0.4 Spec & Reader**
- `http://127.0.0.1:3000/RFC-0001.txt` — **16-Page Plain-Text Specification**

### Air-Gap Deployment

```bash
bash deploy/build-airgap-bundle.sh
```

---

## Documentation & Links

- **16-Page Specification (IETF-style):** [`docs/RFC-0001.txt`](docs/RFC-0001.txt) · [`docs/RFC-0001.md`](docs/RFC-0001.md)
- **Multi-Language Runtimes & `libdvcr` C ABI:** [`runtimes/README.md`](runtimes/README.md) · [`conformance/runner.mjs`](conformance/runner.mjs)
- **W3C WICG / WebML Explainer:** [`docs/W3C-EXPLAINER.md`](docs/W3C-EXPLAINER.md)
- **8-Metric Benchmark Report:** [`docs/BENCHMARK-VS-REACT.md`](docs/BENCHMARK-VS-REACT.md)
- **Developer Tutorial & Slides:** [`docs/TUTORIAL.md`](docs/TUTORIAL.md) · [`docs/A-HTML-Tutorial-Sunum.html`](docs/A-HTML-Tutorial-Sunum.html)
- **Changelog & Releases:** [`CHANGELOG.md`](CHANGELOG.md) · [GitHub Releases](https://github.com/beartell/ahtml-stack/releases)
- **License:** [MIT](LICENSE) — Developed by [Beartell](https://www.beartell.com)
