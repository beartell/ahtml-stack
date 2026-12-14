# `dvcr-net` — C# / .NET Sıfır Bağımlılıklı DVCR Gateway & Kütüphanesi (`RFC-0001 Protokol v0.4`)

**Dil:** [English](README.md) · Türkçe

**`0` NuGet paketi** (`<PackageReference>` yok), yerleşik ASP.NET Core Minimal API + `System.Security.Cryptography` (`HMACSHA256`, `RSA` `RS256`) + `System.Text.Json`. Çıktı boyutu yalnızca **`103 KB`** (`dvcr-net.dll`).

---

## 1. En Basit Kullanım (Standalone .NET Gateway)

`dvcr-net.dll` ve `dvcr-net.runtimeconfig.json` dosyalarını indirip yanına `.cproc` ve `public/` klasörlerinizi koyun:

```text
proje/
├── dvcr-net.dll
├── dvcr-net.runtimeconfig.json
├── cprocs/
│   └── fatura-analiz.cproc
└── public/
    ├── ahtml.js
    └── index.html
```

**Çalıştırma (Linux / macOS / Windows PowerShell):**
```bash
PORT=3000 \
LLM_BASE_URL=http://127.0.0.1:9931/v1 \
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0 \
LLM_DEFER_SCHEMA_ON_TOOLS=1 \
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:5000 \
APPROVAL_HMAC_SECRET=uzun-rastgele-gizli-anahtar \
dotnet dvcr-net.dll
```

Windows PowerShell'de:
```powershell
$env:PORT="3000"
$env:LLM_BASE_URL="http://127.0.0.1:9931/v1"
$env:LLM_MODEL="ggml-org/gemma-4-E4B-it-GGUF:Q4_0"
$env:LLM_DEFER_SCHEMA_ON_TOOLS="1"
$env:APPROVAL_HMAC_SECRET="uzun-rastgele-gizli-anahtar"
dotnet dvcr-net.dll
```

Doğrulama:
```bash
curl http://127.0.0.1:3000/health
```

---

## 2. Mevcut ASP.NET Core / IIS / Blazor / HBYS Portalı Yanında Sidecar

Kurumsal Windows / IIS ortamlarındaki mevcut .NET ERP, HBYS (Hastane Bilgi Sistemi) veya CRM portallarının yanına minimum değişiklikle eklenir:

1. **Razor / MVC / Blazor sayfasına** `<script type="module" src="/ahtml.js">` ve `<agent src="/cproc/...">` eklenir.
2. **IIS ARR veya YARP Reverse Proxy**, `/cproc/*` isteklerini `dvcr-net` (`http://127.0.0.1:3000`) üzerine tamponsuz (`ResponseBuffering=off`) yönlendirir.
3. **ASP.NET Core Web API** uç noktanız, `.cproc` içindeki `[[tools]]` üzerinden onaylanmış çağrıyı alır:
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

## 3. Kütüphane Olarak Kendi C# / ASP.NET Core Projenize Gömme

`runtimes/dvcr-net/Core/` dosyalarını projenize dahil ederek (`using Dvcr.Core;`) sıfır NuGet bağımlılığıyla doğrudan middleware veya servis içinde kullanabilirsiniz:

```csharp
using System.Text.Json;
using System.Text.Json.Nodes;
using Dvcr.Core;

// 1. 5 kurallı deterministik DLP redaksiyonu
var input = JsonNode.Parse("""{"not": "TCKN 10000000146, IP 10.44.8.19"}""");
var policy = new DlpPolicy(true, ["secret_token", "credit_card", "tr_tckn", "iban", "private_ip"]);
var (redacted, hits) = DlpEngine.RedactPayload(input, policy);

// 2. Kanonik JSON + HMAC-SHA256 HITL imzalama ve sabit zamanlı doğrulama
using var argsDoc = JsonDocument.Parse("""{"id":"104","status":"Ödendi"}""");
var secret = CryptoHelper.ResolveSecret();
var expiresAt = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds();
var ctx = new ApprovalContext(
    TxId: "tx-101",
    CallId: "call-1",
    Tool: "kayit_guncelle",
    ArgsHash: CryptoHelper.HashArgs(argsDoc.RootElement),
    Actor: "doktor@hastane.local",
    ExpiresAt: expiresAt
);

string token = CryptoHelper.SignApproval(ctx, secret);
VerifyResult check = CryptoHelper.VerifyApproval(token, ctx, secret, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
if (!check.Ok) throw new UnauthorizedAccessException(check.Reason);
```

---

## Kaynaktan Derleme & Test

```bash
dotnet build -c Release runtimes/dvcr-net/dvcr-net.csproj

# 4/4 paylaşımlı vektör testi
dotnet run --project runtimes/dvcr-net/dvcr-net.csproj -- --test-vectors "$(pwd)/conformance/vectors"

# 10/10 Conformance TCK
node conformance/runner.mjs --runtime dotnet --bin dotnet --arg dist/dvcr-net.dll
```
