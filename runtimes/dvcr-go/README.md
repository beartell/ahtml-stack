# `dvcr-go` — Zero-Dependency Single-Binary DVCR Gateway (`RFC-0001 v0.4`)

Pure Go standard-library implementation of the **A-HTML / DVCR (Draft → Verify → Commit / Rollback)** gateway (`0` external Go modules in `go.mod`).

## Why `dvcr-go`?

- **Single Static Binary (`CGO_ENABLED=0`, ~6–7 MB):** Drop onto air-gapped Linux, Windows, or macOS servers with **no Node.js, JVM, or .NET runtime** required.
- **Sidecar Reverse-Proxy Mode (`UPSTREAM_URL`):** Place directly in front of any existing Java (Spring/JSF), C# (ASP.NET), PHP, Python, or SAP web portal. Your app only adds `<script type="module" src="/ahtml.js">` and declarative A-HTML tags; `dvcr-go` handles `/cproc/*`, SSE, DLP, HMAC HITL, OIDC `RS256`, and MCP.
- **100% RFC-0001 v0.4 Conformant:** Verified against both the shared JSON vectors (`go test ./...`) and the 10-suite black-box wire-protocol Conformance TCK (`node conformance/runner.mjs --runtime go --bin ...`).

## Build & Verify

```bash
# 1. Run shared conformance vector tests
go -C runtimes/dvcr-go test -v ./...

# 2. Cross-compile darwin/arm64, linux/amd64, and windows/amd64.exe
bash runtimes/dvcr-go/build-all.sh

# 3. Run the 10-suite black-box RFC-0001 v0.4 Conformance TCK
node conformance/runner.mjs --runtime go --bin dist/dvcr-go-darwin-arm64
```

## Run (Standalone or Sidecar)

```bash
# Standalone with shared cprocs/ and public/ahtml.js
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
LLM_DEFER_SCHEMA_ON_TOOLS=1 \
./dist/dvcr-go-linux-amd64

# Sidecar reverse proxy in front of an existing Spring Boot / ASP.NET portal on :8080
UPSTREAM_URL=http://127.0.0.1:8080 ./dist/dvcr-go-linux-amd64
```
