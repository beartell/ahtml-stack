# `dvcr-go` — Zero-Dependency Single-Binary DVCR Gateway (`RFC-0001 Protocol v0.4`)

**Language:** English · [Türkçe](README.tr.md)

**`0` external Go modules** (zero `require` entries in `go.mod`), compiled with `CGO_ENABLED=0` into single static air-gap binaries for **macOS ARM64 (`7.05 MB`)**, **Linux AMD64 (`7.4 MB`)**, and **Windows AMD64 (`7.6 MB`)**.

---

## 1. Quick Start (Standalone Single Binary)

No Node.js, JVM, or Python runtime required — drop the binary into any directory with your `.cproc` contracts and `public/` assets:

```text
project/
├── dvcr-go-linux-amd64        # or darwin-arm64 / windows-amd64.exe
├── cprocs/
│   └── invoice-analysis.cproc
└── public/
    ├── ahtml.js
    └── index.html
```

**Run and verify:**
```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
LLM_DEFER_SCHEMA_ON_TOOLS=1 \
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:8080 \
APPROVAL_HMAC_SECRET=replace-with-a-long-random-secret \
./dvcr-go-linux-amd64

curl http://127.0.0.1:3000/health
```

**Air-Gapped OIDC (`RS256`) mode:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-go-linux-amd64
```

---

## 2. Enterprise Sidecar for Kubernetes / Legacy ERP / SAP / PHP

`dvcr-go` is the fastest way to place a transactional AI security valve in front of legacy Java, SAP UI5, .NET, or PHP portals without touching backend runtimes:

```yaml
# Kubernetes Pod Sidecar next to an existing ERP container
containers:
  - name: legacy-erp
    image: registry.local/erp-portal:4.2
    ports: [{ containerPort: 8080 }]

  - name: dvcr-sidecar
    image: scratch   # or distroless — single 7.4 MB static binary
    command: ["/dvcr-go-linux-amd64"]
    env:
      - name: PORT
        value: "3000"
      - name: LLM_BASE_URL
        value: "http://bearhive-llm.internal:9931/v1"
      - name: TOOL_ALLOWED_ORIGINS
        value: "http://127.0.0.1:8080"
      - name: AUTH_MODE
        value: "oidc"
      - name: OIDC_JWKS_URL
        value: "https://sso.corp.local/certs"
```

- The existing portal only adds `<script type="module" src="/ahtml.js">` and `<agent src="/cproc/...">`.
- Ingress forwards `/cproc/*` to `dvcr-sidecar:3000` (`proxy_buffering off`).
- After HITL approval, `dvcr-go` invokes internal ERP REST/MCP endpoints with `X-Idempotency-Key`, `X-AHTML-Actor`, and `X-AHTML-Approved-By`.

---

## 3. Embed as a Go Library

Import the zero-dependency `dvcr` core directly inside your Go services:

```go
package main

import (
	"fmt"
	"time"

	"github.com/beartell/ahtml-stack/runtimes/dvcr-go/internal/dvcr"
)

func main() {
	// 1. 5-rule deterministic DLP redaction
	payload := map[string]any{
		"prompt": "National ID 10000000146 and OT host 10.44.8.19",
	}
	redacted, hits := dvcr.RedactPayload(payload, dvcr.DLPPolicy{
		Enabled: true,
		Rules:   []string{"secret_token", "credit_card", "tr_tckn", "iban", "private_ip"},
	})
	fmt.Println("Redacted:", redacted, "Hits:", hits)

	// 2. Canonical JSON + SHA-256 + HMAC-SHA256 HITL approval
	secret := dvcr.ResolveApprovalSecret()
	args := map[string]any{"id": "104", "status": "Paid"}
	ctx := dvcr.ApprovalContext{
		TxID:      "tx-101",
		CallID:    "call-1",
		Tool:      "approve_invoice",
		ArgsHash:  dvcr.HashArgs(args),
		Actor:     "op@beartell.com",
		ExpiresAt: time.Now().Add(5 * time.Minute).UnixMilli(),
	}
	token := dvcr.SignApproval(ctx, secret)
	ok, reason := dvcr.VerifyApproval(token, ctx, secret, time.Now().UnixMilli())
	fmt.Println("Approved:", ok, "Reason:", reason)
}
```

---

## Build & Conformance Test

```bash
go -C runtimes/dvcr-go test -v ./...
bash runtimes/dvcr-go/build-all.sh

# 10/10 RFC-0001 Protocol v0.4 Black-Box Conformance TCK
node conformance/runner.mjs --runtime go --bin dist/dvcr-go-darwin-arm64
```
