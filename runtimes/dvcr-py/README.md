# dvcr-py — Zero-Dependency Python 3 DVCR Runtime (RFC-0001 v0.4)

`dvcr-py` proves the **Core-Once, Bind-Many** architecture in Python:

- **0 `pip` packages:** Uses only Python 3.11+ standard library (`ctypes`, `http.server`, `http.client`, `tomllib`, `threading`).
- **69 KB C ABI Core (`libdvcr`):** Delegates deterministic canonical JSON, SHA-256/HMAC-SHA256, pure-C11 RS256 OIDC verification, 5-rule DLP, streaming slot parsing, and JSON Schema validation directly to `libdvcr` (`runtimes/dvcr-c/build/libdvcr.dylib` or `dist/libdvcr-darwin-arm64.dylib`).

## Vector & Conformance Testing

```bash
python3 runtimes/dvcr-py/dvcr_gateway.py --test-vectors conformance/vectors
node conformance/runner.mjs --runtime python --bin python3 --arg runtimes/dvcr-py/dvcr_gateway.py
```

## Running the Gateway

```bash
PORT=3000 LLM_BASE_URL=http://127.0.0.1:9931/v1 python3 runtimes/dvcr-py/dvcr_gateway.py
```
