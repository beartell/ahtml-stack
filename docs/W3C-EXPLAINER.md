# Explainer: Agentic HTML (A-HTML) — Declarative Hypermedia for Human + AI Co-Work Surfaces

- **Specification Draft:** RFC-0001 (v0.2)
- **Target Venue:** W3C Community Group Proposal (Web Incubator / TAG Explainer Format)
- **Reference Implementation:** `ahtml-stack` (zero-dependency Node 20+ Gateway + ~9 KB browser micro-runtime, 9 live vertical demos, 13 `.cproc` contracts, native MCP Streamable HTTP transport)

---

## 1. Problem Statement

The web platform excels at **deterministic request/response forms** (`<form>`, `<input>`, `<output>`, `<dialog>`, `<template>`), yet modern web applications increasingly embed **probabilistic AI models** directly into human-operated workspaces—Enterprise ERP, Clinical EHR, Legal Review, DevOps Runbooks, CRM Support Desks, EdTech, and Public-Sector Portals.

Today, integrating an AI assistant into any web page forces teams to abandon standard HTML and rebuild a fragile, bespoke client-side stack in every application:

1. **Repeated Glue Code:** Hand-rolled SSE streaming parsers, partial JSON decoders, debounce timers, modal approval state machines, and DOM context scrapers duplicated across React/Vue/Next.js frontends.
2. **Probabilistic Security Boundaries:** Relying on system prompts (*"do not leak the patient's SSN"* or *"do not output `<script>` tags"*) rather than structural browser-enforced isolation. Prompt injection routinely leads to XSS or sensitive data exfiltration.
3. **Lack of Transactional Guarantees:** Partial streams, rejected write actions, or schema violations leave the DOM and conversation memory in inconsistent, corrupted states.
4. **Tight Coupling & Vendor Lock-In:** Prompts, model names, temperatures, and provider SDKs leak into frontend bundles, breaking separation of concerns and making legacy/server-rendered applications (PHP, Rails, Django, Spring, .NET, static HTML) prohibitively expensive to modernize.

### Core Thesis: Human + AI Co-Work Surfaces
Autonomous background multi-agent pipelines belong to server-side workflow orchestrators. **The web browser's native domain is Human + AI Co-Work:** pages where a human professional inspects structured domain data, asks for analysis or live assistance, reviews proposed side effects, and explicitly approves or rejects mutations under strict privacy and audit guarantees.

Just as `<form>` standardized safe, zero-JS client–server data submission in the 1990s, **Agentic HTML (A-HTML)** proposes a minimal, declarative hypermedia layer for safe, transactional **Human + AI Co-Work**.

---

## 2. Design Axioms

1. **Declarative Intent, Zero Application JS:** Page authors declare context, allowed templates, memory mode, and approval dialogs in standard HTML; no custom client-side orchestration script is required.
2. **Stochastic Core, Deterministic Shell:** Models never emit raw HTML or executable script. Output streams exclusively as `textContent` into pre-authored `<template>` slots validated by a deterministic `VERIFY` stage.
3. **Browser-Enforced Privacy Boundary:** Elements marked `[data-agent-ignore]` (along with `<script>`, `<style>`, and `input[type="password"]`) are stripped **before leaving the browser**. A model cannot leak data it never receives.
4. **Transactional D-V-C-R Semantics:** Every AI interaction executes as a **Draft → Verify → Commit / Rollback** transaction spanning DOM drafts, external tool calls, and session memory.
5. **Minimal Surface Area:** Exactly **6 structural HTML primitives** and **4 CSS agentic states**.

---

## 3. Proposed Declarative Primitives (Layer 4)

### 3.1 HTML Elements & Attributes

```html
<!-- 1. Agent declaration: binds to a server-side Cognitive Procedure (.cproc) -->
<agent id="clinical-assistant"
       src="/cproc/klinik-karar"
       memory="session"
       context="#patient-table"
       allow-templates="#summary-card, #interaction-alert">
  <!-- 2. Capability declaration: read (auto) vs write (mandatory HITL dialog) -->
  <tool name="list_orders" effect="read"></tool>
  <tool name="create_order" effect="write" require-approval="#approval-dialog"></tool>
</agent>

<!-- 3. Form submission targeting an agent (supports text + standard file/image inputs) -->
<form action="agent:#clinical-assistant" target="#results" swap="append" stream>
  <input type="text" name="query" required>
  <button type="submit">Analyze</button>
</form>

<!-- 4. Reactive, form-free output triggered on typing pause -->
<output agent="#interaction-checker"
        for="prescription-note"
        trigger="idle(1000ms)"
        aria-live="polite"></output>

<!-- 5. Pre-authored safe DOM boundary (textContent-only slot binding) -->
<template id="interaction-alert">
  <article class="card card-err">
    <h3 slot="baslik"></h3>
    <p slot="icerik"></p>
    <small slot="kaynak"></small>
  </article>
</template>

<!-- 6. Native Human-in-the-Loop (HITL) approval gate -->
<dialog id="approval-dialog" role="agent-approval">
  <h3>Approval Required (VERIFY)</h3>
  <p>Tool: <strong data-slot="tool-name"></strong></p>
  <pre data-slot="tool-args"></pre>
  <form method="dialog">
    <button value="deny">Deny (Rollback)</button>
    <button value="approve">Approve (Commit)</button>
  </form>
</dialog>
```

### 3.2 Agentic CSS State Hooks
Standard attribute selectors (candidates for future CSS pseudo-classes):
- `[data-agent-state="thinking"]` (candidate `:agent-thinking`)
- `[data-agent-state="streaming"]` (candidate `:agent-streaming`)
- `[data-agent-state="awaiting-approval"]` (candidate `:agent-awaiting-approval`)
- `[data-agent-state="rollback"]` (candidate `:agent-rollback`)
- `[data-agent-confidence="low"]` (candidate `:agent-uncertain`)

### 3.3 Privacy Isolation (`data-agent-ignore`)
```html
<tr>
  <td>ORD-201</td>
  <td>Warfarin 5 mg</td>
  <td data-agent-ignore>SSN: 123-45-6789</td> <!-- Never leaves the browser -->
</tr>
```

---

## 4. Cognitive Transaction Protocol — D-V-C-R (Layer 3)

Transactions run over standard HTTP/SSE (`POST /cproc/{id}`, `Accept: text/event-stream`):

1. **BEGIN:** Client sends `{ tx_id, memory, session_id?, inputs, attachments?, context, templates }`. Prompts, model IDs, API keys, and hyperparameters **never appear in HTML**; they live strictly in server-side versioned `.cproc` contracts.
2. **DRAFT:** Gateway streams incremental JSON output through a chunk-safe `IncrementalSlotParser`, emitting `event: slot-delta` frames (`{ tx_id, template, slot, chunk }`) only after validating the declared template ID. Client writes chunks via `slotEl.textContent += chunk` inside a `[data-tx-draft]` container.
3. **VERIFY:**
   - **Read tools (`effect="read"`):** Executed against SSRF-allowlisted HTTP endpoints (`same-origin` or `TOOL_ALLOWED_ORIGINS`).
   - **Write tools (`effect="write"`):** Gateway suspends execution and emits `event: approval-required` (`{ tx_id, call_id, tool, args }`). Client opens `<dialog role="agent-approval">` and posts the human decision to `POST /cproc/tx/{tx_id}/decision`. Timeout, disconnect, or `deny` triggers immediate `rollback`.
   - **Contract Verification:** Gateway deterministically checks `allowed_templates`, declared slots, and `string(min=..., max=...)` bounds before commit.
4. **COMMIT / ROLLBACK:**
   - **`event: commit`:** Client strips `[data-tx-draft]`, applies `data-agent-confidence`, and if `mutated: true` refreshes the server-rendered `context` DOM region via safe `DOMParser` + `importNode` + `replaceChildren` (zero `innerHTML`). Gateway commits the turn to `memory="session"` **only here**.
   - **`event: rollback`:** Client removes draft nodes and restores the previous DOM snapshot; failed or denied turns are **never persisted** to session memory.
   - **Audit Trail:** Every transaction outcome (`commit` / `rollback`, tools invoked, human approvals, latency) is appended to a tamper-evident JSONL audit log (`GET /audit`).

---

## 5. Security, Privacy & Regulatory Alignment

| Threat / Requirement | A-HTML Structural Mitigation |
| :--- | :--- |
| **Prompt Injection → XSS** | Impossible by construction: zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`; model text binds exclusively via `textContent` into pre-authored `<template>` nodes. |
| **Prompt Injection → PII/Secret Exfiltration** | `[data-agent-ignore]`, `input[type="password"]`, `<script>`, `<style>` are stripped client-side before serialization. |
| **Unauthorized Side Effects (EU AI Act Art. 14)** | Mandatory native `<dialog role="agent-approval">` gate on all `effect="write"` capabilities, backed by server-side suspension and JSONL audit logging. |
| **SSRF via Misconfigured Tool** | Strict origin allowlist (`same-origin` default + explicit `TOOL_ALLOWED_ORIGINS`) enforced prior to `fetch()`. |
| **Hallucinated UI / Runaway Output** | Deterministic `VERIFY` checks on template allowlist and slot `min`/`max` constraints; automatic `rollback` on violation. |

---

## 6. Alternatives Considered & Ecosystem Relationship

A-HTML is **complementary** to the emerging 2025–2026 Agentic Web protocol stack—occupying the missing **declarative HTML5, DOM privacy, and transactional HITL** layer for human-operated web applications:

| Standard / Initiative | Primary Layer & Direction | How A-HTML Differs & Complements It |
| :--- | :--- | :--- |
| **WebMCP** *(W3C WebML CG)* | External Browser Agent → Website Tools (`registerTool()`, `<form toolname>`) | **Opposite direction:** WebMCP lets *external agents* invoke a site's functions. A-HTML embeds an *enterprise/page-native agent* inside existing web pages with `<template>` streaming, `data-agent-ignore`, and native `<dialog>` HITL. Both can coexist on the same page. |
| **A2UI** *(Agent-to-UI)* | Agent → Framework Component Catalog (React, Angular, Lit, Flutter) | A2UI targets SPA component trees via client SDKs. A-HTML follows a zero-framework, **HTML-first (HTMX-like)** model using native `<template>` + `textContent`, enabling instant adoption on legacy/SSR portals (SAP, PHP, Java, .NET) with zero client JS. |
| **AG-UI** | Agent Backend ↔ App Frontend Event Bus (SSE/WebSocket) | AG-UI defines runtime transport events for SPA SDKs, but does not define browser-enforced DOM privacy (`data-agent-ignore`), server-side `.cproc` contracts, or transactional D-V-C-R rollback spanning DOM drafts + session memory. |
| **MCP & MCP Apps** | Server Agent ↔ Backend Tools / Chat-hosted `iframe` | **Back-door vs. Front-door:** MCP connects server agents to enterprise tools—**A-HTML's reference gateway natively speaks MCP Streamable HTTP (`transport = "mcp"`)**. Unlike MCP Apps (which pull users into a chat host via `iframe`), A-HTML embeds directly into existing enterprise screens with zero `iframe`s. |
| **VOIX** *(Research)* | Declarative `<tool>` / `<context>` tags for external web agents | Focuses on page advertisement to visiting agents rather than an end-to-end streaming `<template>` renderer, D-V-C-R transaction protocol, HITL approval gate, and enterprise audit trail. |
| **LangChain / LlamaIndex / Text2SQL** | Backend orchestration SDKs & raw SQL generation | Backend frameworks can power inference behind `/cproc/{id}`. Unlike raw Text2SQL, A-HTML restricts mutations to explicit, SSRF-allowlisted HTTP/MCP capabilities gated by human approval. |

---

## 7. Explicit Non-Goals

To keep the specification minimal and browser-implementable, A-HTML explicitly excludes:
- Control-flow markup (`<if>`, `<for>`, `<switch>`) inside HTML.
- Model hyperparameters (`temperature`, `api-key`, system prompts) in DOM attributes.
- Client-side Virtual DOM or global state stores.
- Multi-agent graph orchestration in markup.
- Unconstrained LLM-generated HTML/JS injection.

---

## 8. Reference Implementation & Verified Benchmarks

The zero-dependency reference implementation in this repository demonstrates **9 vertical Human + AI Co-Work domains**—including Critical Infrastructure **SAP PM/MM + Poleposition** and **OT/IT Cyber Security SOC (IEC 62443)** alongside Finance, Clinical EHR, DevOps SRE, Multimodal Vision Claims, Legal Contract Review, E-Commerce CRM, and Socratic EdTech—powered by **13 hot-reloaded `.cproc` contracts**, native **MCP Streamable HTTP (`src/mcp-client.mjs`)**, multi-profile model routing (`fast` / `vision` / `reasoning`), SSO identity (`actor` / `approved_by`) + SIEM webhook audit delivery, and a single ~9 KB `ahtml.js` runtime:

- **Unit Tests:** 31/31 passing (`node --test`, ~560 ms, zero npm dependencies).
- **Protocol Overhead (`npm run bench`, Apple Silicon, Node 20+):**
  - `IncrementalSlotParser` (4B chunks): **~296,000–306,000 contracts/sec** (`~66–68 MB/s`, `p50 = 2.5 µs`, `p95 = 5.2 µs`).
  - `.cproc` TOML parse + validate: **~41,000–67,000 ops/sec** (`avg = 15–24 µs`).
  - `SessionStore` transactional memory: **~970,000–1,030,000 turns/sec**.
  - Full HTTP/SSE Gateway D-V-C-R loop (mock LLM): **TTFS `p50 = 3.08 ms`**, **Commit `p50 = 3.11 ms`**.
- **Provider & Transport Portability Verified Live:** Swapped live inference from `LFM3-Omni-2B` to `gemma-4-E4B-it` (with Vision `mmproj`) via a single `.env` line, and switched SAP PM tools from REST to **MCP Streamable HTTP (`/internal/mcp`)** via `.cproc` alone—**zero lines of HTML or client JavaScript changed**.
