# `dvcr-java` — Java 21+ DVCR Gateway & Kütüphanesi (`RFC-0001 Protokol v0.4`)

**Dil:** [English](README.md) · Türkçe

**Sıfır Maven/Gradle bağımlılığı** (`0` harici JAR), **JDK 21 Virtual Threads**, yerleşik `java.net.http` + `javax.crypto` + `java.security` (`RS256`). Tek dosya **`58 KB`** (`dvcr-java.jar`).

---

## 1. En Basit Kullanım (Standalone DVCR Gateway)

`dvcr-java.jar`'ı indirip yanına `.env`, `.cproc` sözleşmeleri ve HTML sayfanızı koyun:

```text
proje/
├── dvcr-java.jar
├── .env
├── cprocs/
│   └── fatura-analiz.cproc
└── public/
    ├── ahtml.js
    └── index.html
```

**`.env`** (`DvcrGateway` açılışta otomatik yükler):
```dotenv
PORT=3000
LLM_BASE_URL=http://127.0.0.1:9931/v1
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0
LLM_DEFER_SCHEMA_ON_TOOLS=1
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:8080
APPROVAL_HMAC_SECRET=uzun-rastgele-gizli-anahtar
```

**Çalıştırma ve sağlık kontrolü:**
```bash
java -jar dvcr-java.jar
# dvcr-java (RFC-0001 Protokol v0.4) listening -> http://127.0.0.1:3000 (auth=header)

curl http://127.0.0.1:3000/health
```

**Kurumsal OIDC (`RS256`) etkinleştirme (Keycloak / Azure AD / Okta veya Air-Gap JWKS):**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_URL=https://sso.sirket.com/realms/prod/protocol/openid-connect/certs \
OIDC_ISSUER=https://sso.sirket.com/realms/prod \
OIDC_AUDIENCE=dvcr-gateway \
java -jar dvcr-java.jar
```

---

## 2. Mevcut Spring Boot / JSF / Jakarta EE Portalı Yanında Sidecar

Mevcut kurumsal Java uygulamanız `http://127.0.0.1:8080` üzerinde çalışırken çekirdek koduna AI SDK sokmadan **DVCR sidecar** ekleyebilirsiniz:

1. **HTML / Thymeleaf / JSF sayfasına** yalnızca `<script type="module" src="/ahtml.js">` ve `<agent src="/cproc/fatura-analiz">` ekleyin.
2. **NGINX / Kubernetes Ingress** üzerinde `/cproc/*` ve `/ahtml.js` trafiğini `dvcr-java.jar` (`:3000`) portuna yönlendirin:
   ```nginx
   location /cproc/ {
     proxy_pass http://127.0.0.1:3000;
     proxy_buffering off;   # SSE akışı için zorunlu
     proxy_read_timeout 300s;
   }
   ```
3. **`.cproc` içindeki `[[tools]]`** mevcut Spring Boot REST uç noktanıza bağlanır:
   ```toml
   [[tools]]
   name = "fatura_onayla"
   endpoint = "http://127.0.0.1:8080/api/invoices/approve"
   method = "POST"
   effect = "write"
   params = { id = "string(Fatura ID)", status = "string(Yeni durum)" }
   required = ["id", "status"]
   ```
4. **Spring Boot tarafında** kullanıcı `<dialog>` onayı sonrası gelen isteği idempotent işleyin:
   ```java
   @PostMapping("/api/invoices/approve")
   public ResponseEntity<?> approve(
       @RequestHeader("X-Idempotency-Key") String idemKey,
       @RequestHeader("X-AHTML-Actor") String actor,
       @RequestHeader("X-AHTML-Approved-By") String approvedBy,
       @RequestBody ApproveRequest req) {
     // Aynı X-Idempotency-Key ile tekrar gelen çağrıyı tekilleştirin
     return ResponseEntity.ok(invoiceService.approveOnce(idemKey, req, actor, approvedBy));
   }
   ```

---

## 3. Kütüphane Olarak Kendi Java Projenize Gömme

`dvcr-java.jar`'ı classpath'e ekleyerek (`implementation files("libs/dvcr-java.jar")`) doğrudan Spring Boot servislerinizden veya servlet filtrelerinizden sıfır bağımlılıklı güvenlik çekirdeğini kullanabilirsiniz:

```java
import com.beartell.dvcr.*;
import java.util.List;
import java.util.Map;

public class AiSecurityValve {
    private final String secret = Crypto.resolveSecret();
    private final OidcVerifier oidc = new OidcVerifier(
        null,
        "https://sso.sirket.com/realms/prod/protocol/openid-connect/certs",
        "https://sso.sirket.com/realms/prod",
        "dvcr-gateway"
    );

    public void example(String authHeader, Map<String, Object> userPayload) {
        // 1. OIDC RS256 doğrulama (alg:none ve HS256 otomatik reddedilir)
        var auth = oidc.authenticateHeader(authHeader);
        if (!auth.ok()) throw new SecurityException(auth.error());

        // 2. 5 kurallı DLP redaksiyonu (TCKN, kart, IBAN, JWT/secret, private IP)
        var policy = new Dlp.Policy(true, List.of("secret_token", "credit_card", "tr_tckn", "iban", "private_ip"));
        Dlp.Result safe = Dlp.redactPayload(userPayload, policy);

        // 3. Kriptografik HITL onay belirteci imzalama ve sabit zamanlı doğrulama
        Map<String, Object> toolArgs = Map.of("id", "104", "status", "Ödendi");
        long expiresAt = System.currentTimeMillis() + 300_000L;
        var ctx = new Crypto.ApprovalContext(
            "tx-101", "call-1", "fatura_onayla", Crypto.hashArgs(toolArgs), auth.actor(), expiresAt
        );
        String token = Crypto.signApproval(ctx, secret);
        Crypto.VerifyResult check = Crypto.verifyApproval(token, ctx, secret, System.currentTimeMillis());
        if (!check.ok()) throw new SecurityException(check.reason());
    }
}
```

---

## Kaynaktan Derleme & Test

```bash
mkdir -p runtimes/dvcr-java/build/classes
javac -d runtimes/dvcr-java/build/classes runtimes/dvcr-java/src/main/java/com/beartell/dvcr/*.java
jar cfe dist/dvcr-java.jar com.beartell.dvcr.DvcrGateway -C runtimes/dvcr-java/build/classes .

# 4/4 paylaşımlı vektör testi + 10/10 Conformance TCK
node conformance/runner.mjs --runtime java --bin java --arg -jar --arg dist/dvcr-java.jar
```
