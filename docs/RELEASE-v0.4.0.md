# A-HTML & Cognitive Web Stack `v0.4.0` — Enterprise Air-Gap Pilot (`RFC-0001 v0.4`)

> **In the 1990s, `<form>` made client–server data exchange a native part of HTML without JavaScript.**
> **A-HTML (`RFC-0001`)** makes **Human + AI Co-Work Surfaces** (ERP/SAP, OT/IT SOC, EHR, Finance, DevOps, Legal) a native part of standard HTML5, CSS, and HTTP/SSE — with **zero external dependencies**, **structural XSS impossibility**, **two-layer privacy**, and **cryptographically signed HITL approvals**.

---

## Highlights in `v0.4.0` — Enterprise Air-Gap Pilot

- **Zero-Dependency OIDC / JWKS (`RS256`) Authentication (`src/oidc-auth.mjs`):**
  - Implemented exclusively with Node 20+ built-in `node:crypto` (`createPublicKey({ format: 'jwk' })` + `crypto.verify('RSA-SHA256', ...)`).
  - Supports both Air-Gap local JWKS files (`OIDC_JWKS_PATH`) and cached remote JWKS endpoints (`OIDC_JWKS_URL`).
  - Strictly enforces `alg === "RS256"` (rejects `none` and `HS256` algorithm confusion), validates `exp`, `nbf`, `iss` (`OIDC_ISSUER`), and `aud` (`OIDC_AUDIENCE`).
  - Under `AUTH_MODE=oidc`, unauthenticated/tampered requests receive `401 Unauthorized`, `X-Forwarded-User` spoofing is ignored, and HITL HMAC approval tokens are cryptographically bound to the verified JWT actor (`AUTH_MODE=header` remains the default for local development).
- **Persistent SQLite `idempotency_keys` (`src/sqlite-db.mjs`):**
  - Migrated HTTP POST, `executeHttpTool`, and `/internal/mcp` write deduplication from in-memory maps to a persistent `node:sqlite` WAL table (`idempotency_keys`) with configurable 24-hour TTL pruning (`IDEMPOTENCY_TTL_MS`).
  - Replaying the same `X-Idempotency-Key` or MCP `_meta.idempotencyKey` across process/database restarts returns the original committed response without creating duplicate rows.
- **Air-Gap Production Deployment Kit (`deploy/`):**
  - `deploy/ahtml-gateway.service`: Hardened `systemd` unit (`User=ahtml`, `NoNewPrivileges=true`, `ProtectSystem=strict`, restricted `ReadWritePaths`).
  - `deploy/Dockerfile`: Offline/Air-Gap compatible container image that **never runs `npm install`**, supports private base-image mirrors (`ARG BASE_IMAGE`), runs non-root, and includes a Node-native `/health` `HEALTHCHECK`.
  - `deploy/build-airgap-bundle.sh`: Produces a minimal, SHA-256 verified runtime tarball (`ahtml-stack-airgap-v0.4.tar.gz`).
- **Built-in Spec & 16-Page `RFC-0001 v0.4` Routes:**
  - `GET /spec` serves the interactive `RFC-0001 v0.4` Archive & Spec Reader (`public/spec.html`).
  - `GET /RFC-0001.txt` serves the complete 16-page IETF-style plain-text specification (`docs/RFC-0001.txt`, `text/plain; charset=utf-8`).

---

## RFC-0001 Security Shield (Included)

- **Structural XSS Impossibility:** `public/ahtml.js` (`12.21 KB` raw / `3.79 KB` gzip) contains **zero** executable `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval` calls. All model outputs stream exclusively into pre-authored `<template>` `[slot]` nodes via `textContent`.
- **Two-Layer Privacy (Browser Wall + Server DLP):** `[data-agent-ignore]` strips sensitive DOM cells before leaving the browser; `src/dlp.mjs` deterministically redacts Turkish national IDs (`tr_tckn` mod-10), Luhn credit cards, Turkish IBANs, JWT/Bearer/API secrets, and opt-in OT private IPs (`RFC 1918`) before LLM invocation. Audit logs store only rule counters (`dlp_redactions`), never raw secrets.
- **Cryptographic HITL Binding (`src/approval-crypto.mjs`):** Write tools (`effect="write"`) pause on native `<dialog role="agent-approval">` and require an HMAC-SHA256 `approval_token` bound to `(txId, callId, tool, args_sha256, actor, expiresAt)`, verified with `crypto.timingSafeEqual` and Same-Origin `Origin` enforcement.
- **Idempotent Writes & `partial-commit` Semantics:** Write failures occurring *after* an external mutation emit `event: partial-commit` (`mutated: true`, `executed_calls`) rather than a misleading `rollback`, triggering automatic SSR table refresh.
- **Tool Argument Pre-Validation + 1-Hop Self-Repair (`src/tool-validator.mjs`):** Validates LLM tool arguments against `.cproc` JSON Schema before opening `<dialog>` or executing tools, feeding structured `validation_errors` back to the model for bounded self-repair.

---

## Verified Apple M4 Benchmark — A-HTML vs. Minimal React 19 + Vite 6 + Express 5

Reproducible via `node benchmarks/compare.mjs` (`Apple M4 · Node v26.8.1 · 100 iterations · shared 0 ms Mock LLM`, same 5 Invoice HITL features; full report in [`docs/BENCHMARK-VS-REACT.md`](BENCHMARK-VS-REACT.md)):

| # | Metric | A-HTML (`RFC-0001`) | React 19 + Vite 6 + Express 5 (Best-Case) | Delta / Advantage |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **Application Code (LoC)** | **157** (**0 client JS** · 116 HTML + 41 `.cproc`) | 525 (246 client + 279 server) | **70.1% less code** |
| **2** | **Dependencies (`npm`)** | **0 packages** (`dependencies: {}`) | 5 direct / **178 total** (`package-lock.json`) | **178 -> 0** supply-chain deps |
| **3** | **Disk Footprint (`node_modules`)** | **0.00 MB** (`0` files) | **47.34 MB** (`2,813` files) | **100% zero** disk overhead |
| **4** | **Browser JS Payload** | **12.21 KB** raw · **3.79 KB** gzip (`ahtml.js`) | **223.12 KB** raw · **69.48 KB** gzip | **18.3x smaller** |
| **5** | **Cold Build Time** | **0 ms** *(no build step)* | **531 ms** (`vite build`) | Zero bundler pipeline |
| **6** | **Air-Gap Runtime Archive** | **50.0 KB** (`.tar.gz`, single screen) | **10.61 MB** (`.tar.gz`) | **217x smaller** |
| **7a** | **Streaming TTFS (`p50` / `p95`)** | `3.42 ms` / `5.26 ms` *(with DLP + VERIFY)* | `3.52 ms` / `4.83 ms` | Parity (`p50` slightly faster) |
| **7b** | **HITL Approve -> SQLite Commit (`p50` / `p95`)** | `9.58 ms` / `11.70 ms` *(HMAC + DLP + HTTP tool)* | `7.67 ms` / `9.32 ms` *(unsigned in-process)* | **~1.9 ms** cryptographic shell |
| **8** | **Security Audit Surface** | `0` XSS/eval · `data-agent-ignore` + DLP + HMAC · `0` CVEs | `0` XSS/eval · manual JS filter + unsigned HITL · 178 pkg surface | Structural XSS + signed HITL |

---

## Verification & Quality Gate

- **Test Suite (`npm test`):** **51 / 51 passing** in **565 ms** (zero network/external dependencies; covers OIDC `RS256`, persistent SQLite `idempotency_keys`, `/spec`, 16-page `/RFC-0001.txt`, DLP, HMAC HITL, 1-hop tool repair, `partial-commit`, MCP, SSRF, and hot-reload).
- **Dependencies Check:** Root `package.json` strictly preserves `"dependencies": {}` and `"devDependencies": {}`.
- **Static XSS Scan:** `0` executable occurrences of `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval` in `public/ahtml.js`.

---

## Air-Gap Release Bundle & Quick Start

| Artifact | Size | SHA-256 |
| :--- | :--- | :--- |
| `ahtml-stack-airgap-v0.4.tar.gz` | **101.1 KB** (`103,476` bytes) | `c5cde101b6de7ea8a8bb1b2e8f6d8671580d2bcd07ad1a4101eaeb4d6add69d9` |

Verify and run in an offline / air-gapped environment (requires only Node.js `>= 22` — **no `npm install`**, **no internet access**):

```bash
sha256sum -c ahtml-stack-airgap-v0.4.tar.gz.sha256
mkdir -p /opt/ahtml-stack && tar -xzf ahtml-stack-airgap-v0.4.tar.gz -C /opt/ahtml-stack
cp /opt/ahtml-stack/.env.example /opt/ahtml-stack/.env
node /opt/ahtml-stack/src/gateway.mjs
```

---

## License & Maintainer

- **License:** MIT ([`LICENSE`](../LICENSE))
- **Author & Enterprise Support:** **Beartell** — [https://www.beartell.com](https://www.beartell.com)
