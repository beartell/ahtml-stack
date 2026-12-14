# `dvcr-go` — Sıfır Bağımlılıklı Tek Statik Binary DVCR Gateway (`RFC-0001 Protokol v0.4`)

**Dil:** [English](README.md) · Türkçe

**`0` harici Go modülü** (`go.mod` içinde tek bir `require` yok), `CGO_ENABLED=0` ile **macOS ARM64 (`7.05 MB`)**, **Linux AMD64 (`7.4 MB`)** ve **Windows AMD64 (`7.6 MB`)** için tek dosya çalışan Air-Gap Sidecar Gateway.

---

## 1. En Basit Kullanım (Standalone Tek Binary)

Node.js, JVM veya Python kurulumu gerektirmez. İşletim sisteminize uygun binary'yi indirip çalıştırın:

```text
proje/
├── dvcr-go-linux-amd64        # veya darwin-arm64 / windows-amd64.exe
├── .env
├── cprocs/
│   └── fatura-analiz.cproc
└── public/
    ├── ahtml.js
    └── index.html
```

**`.env` veya ortam değişkenleri:**
```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
LLM_DEFER_SCHEMA_ON_TOOLS=1 \
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:8080 \
APPROVAL_HMAC_SECRET=uzun-rastgele-gizli-anahtar \
./dvcr-go-linux-amd64
```

Doğrulama:
```bash
curl http://127.0.0.1:3000/health
```

**Air-Gap OIDC (`RS256`) ile çalıştırma:**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_PATH=/etc/dvcr/jwks.json \
OIDC_ISSUER=https://sso.plant.local \
OIDC_AUDIENCE=dvcr-gateway \
./dvcr-go-linux-amd64
```

---

## 2. Kurumsal Kubernetes / Legacy ERP / SAP / PHP Yanında Sidecar

`dvcr-go`, elinde 15 yıllık PHP, SAP UI5, Java veya .NET uygulaması olan kurumların önüne **tek binary ters vekil / sidecar** olarak koymak için en hızlı yoldur:

```yaml
# Kubernetes Pod Sidecar örneği (mevcut ERP konteynerinin yanında)
containers:
  - name: legacy-erp
    image: registry.local/erp-portal:4.2
    ports: [{ containerPort: 8080 }]

  - name: dvcr-sidecar
    image: scratch   # veya distroless — yalnızca 7.4 MB'lık tek binary!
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

- Mevcut ERP uygulaması yalnızca arayüze `<script type="module" src="/ahtml.js">` ve `<agent src="/cproc/...">` ekler.
- Ingress `/cproc/*` trafiğini `dvcr-sidecar:3000` üzerine yönlendirir (`proxy_buffering off`).
- `dvcr-go`, kullanıcı onayından sonra ERP'nin dahili API'sine `X-Idempotency-Key`, `X-AHTML-Actor` ve `X-AHTML-Approved-By` başlıklarıyla yazar.

---

## 3. Kütüphane Olarak Kendi Go Servisinize Gömme

`runtimes/dvcr-go/internal/dvcr` paketini kendi Go projenizde (`pkg/dvcr` olarak) sıfır harici bağımlılıkla doğrudan çağırabilirsiniz:

```go
package main

import (
	"fmt"
	"time"

	"github.com/beartell/ahtml-stack/runtimes/dvcr-go/internal/dvcr"
)

func main() {
	// 1. 5 kurallı deterministik DLP redaksiyonu
	payload := map[string]any{
		"soru": "TCKN 10000000146 ve sunucu 10.44.8.19",
	}
	redacted, hits := dvcr.RedactPayload(payload, dvcr.DLPPolicy{
		Enabled: true,
		Rules:   []string{"secret_token", "credit_card", "tr_tckn", "iban", "private_ip"},
	})
	fmt.Println("Redacted:", redacted, "Hits:", hits)

	// 2. Kanonik JSON + SHA-256 + HMAC-SHA256 HITL onayı
	secret := dvcr.ResolveApprovalSecret()
	args := map[string]any{"id": "104", "status": "Ödendi"}
	ctx := dvcr.ApprovalContext{
		TxID:      "tx-101",
		CallID:    "call-1",
		Tool:      "kayit_guncelle",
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

## Kaynaktan Derleme & Çapraz Platform Yayın

```bash
go -C runtimes/dvcr-go test -v ./...
bash runtimes/dvcr-go/build-all.sh

# 10/10 Conformance TCK
node conformance/runner.mjs --runtime go --bin dist/dvcr-go-darwin-arm64
```
