# `dvcr-net` — C# / .NET Zero-Dependency DVCR Gateway & Library (`RFC-0001 Protocol v0.4`)

**Language:** English · [Türkçe](README.tr.md)

**`0` NuGet packages** (zero `<PackageReference>` entries), built purely on ASP.NET Core Minimal API + `System.Security.Cryptography` (`HMACSHA256`, `RSA` `RS256`) + `System.Text.Json`. Compiled size: **`103 KB`** (`dvcr-net.dll`).

---

## 1. Quick Start (Standalone .NET Gateway)

Download `dvcr-net.dll` and `dvcr-net.runtimeconfig.json` alongside your `cprocs/` and `public/` folders:

```text
project/
├── dvcr-net.dll
├── dvcr-net.runtimeconfig.json
├── cprocs/
│   └── invoice-analysis.cproc
└── public/
    ├── ahtml.js
    └── index.html
```

**Run on Linux / macOS:**
```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
LLM_DEFER_SCHEMA_ON_TOOLS=1 \
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:5000 \
APPROVAL_HMAC_SECRET=replace-with-a-long-random-secret \
dotnet dvcr-net.dll
```

**Run on Windows PowerShell:**
```powershell
$env:PORT="3000"
$env:LLM_BASE_URL="http://127.0.0.1:9931/v1"
$env:LLM_MODEL="ggml-org/gemma-4-E4B-it-GGUF:Q4_0"
$env:LLM_DEFER_SCHEMA_ON_TOOLS="1"
$env:APPROVAL_HMAC_SECRET="replace-with-a-long-random-secret"
dotnet dvcr-net.dll
```

Verify:
```bash
curl http://127.0.0.1:3000/health
```

---

## 2. Enterprise Sidecar Next to ASP.NET Core / IIS / Blazor / EHR

Deploy alongside existing Windows/IIS enterprise ERP, CRM, or hospital EHR portals with zero invasive changes:

1. **Add A-HTML to your Razor / MVC / Blazor view:** `<script type="module" src="/ahtml.js">` and `<agent src="/cproc/...">`.
2. **Configure IIS ARR or YARP** to proxy `/cproc/*` to `http://127.0.0.1:3000` with response buffering disabled (`ResponseBuffering=off`).
3. **Accept verified, idempotent writes in ASP.NET Core:**
   ```csharp
   app.MapPost("/api/orders/approve", (
       HttpRequest req,
       ApproveOrderDto dto,
       IOrderService orders) =>
   {
       var idemKey    = req.Headers["X-Idempotency-Key"].ToString();
       var actor      = req.Headers["X-AHTML-Actor"].ToString();
       var approvedBy = req.Headers["X-AHTML-Approved-By"].ToString();
       return Results.Ok(orders.ApproveIdempotent(idemKey, dto, actor, approvedBy));
   });
   ```

---

## 3. Embed as a C# / ASP.NET Core Library

Include `runtimes/dvcr-net/Core/` (`using Dvcr.Core;`) directly inside your .NET project with zero NuGet dependencies:

```csharp
using System.Text.Json;
using System.Text.Json.Nodes;
using Dvcr.Core;

// 1. 5-rule deterministic DLP redaction
var input = JsonNode.Parse("""{"note": "ID 10000000146, OT IP 10.44.8.19"}""");
var policy = new DlpPolicy(true, ["secret_token", "credit_card", "tr_tckn", "iban", "private_ip"]);
var (redacted, hits) = DlpEngine.RedactPayload(input, policy);

// 2. Canonical JSON + HMAC-SHA256 HITL signing & fixed-time verification
using var argsDoc = JsonDocument.Parse("""{"id":"104","status":"Paid"}""");
var secret = CryptoHelper.ResolveSecret();
var expiresAt = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds();
var ctx = new ApprovalContext(
    TxId: "tx-101",
    CallId: "call-1",
    Tool: "approve_order",
    ArgsHash: CryptoHelper.HashArgs(argsDoc.RootElement),
    Actor: "clinician@hospital.local",
    ExpiresAt: expiresAt
);

string token = CryptoHelper.SignApproval(ctx, secret);
VerifyResult check = CryptoHelper.VerifyApproval(token, ctx, secret, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
if (!check.Ok) throw new UnauthorizedAccessException(check.Reason);
```

---

## Build & Conformance Test

```bash
dotnet build -c Release runtimes/dvcr-net/dvcr-net.csproj

# 4/4 shared JSON vectors
dotnet run --project runtimes/dvcr-net/dvcr-net.csproj -- --test-vectors "$(pwd)/conformance/vectors"

# 10/10 RFC-0001 Protocol v0.4 Black-Box Conformance TCK
node conformance/runner.mjs --runtime dotnet --bin dotnet --arg dist/dvcr-net.dll
```
