# `dvcr-java` — Java 21+ DVCR Gateway & Embedded Library (`RFC-0001 Protocol v0.4`)

**Language:** English · [Türkçe](README.tr.md)

**Zero Maven/Gradle dependencies** (`0` external JARs), **JDK 21 Virtual Threads**, built-in `java.net.http` + `javax.crypto` + `java.security` (`RS256`). Single **`58 KB`** executable JAR (`dvcr-java.jar`).

---

## 1. Quick Start (Standalone DVCR Gateway)

Download `dvcr-java.jar` and place your `.env`, `.cproc` contracts, and HTML pages next to it:

```text
project/
├── dvcr-java.jar
├── .env
├── cprocs/
│   └── invoice-analysis.cproc
└── public/
    ├── ahtml.js
    └── index.html
```

**`.env`** (automatically loaded on startup by `DvcrGateway`):
```dotenv
PORT=3000
LLM_BASE_URL=http://127.0.0.1:9931/v1
LLM_MODEL=ggml-org/gemma-4-E4B-it-GGUF:Q4_0
LLM_DEFER_SCHEMA_ON_TOOLS=1
TOOL_ALLOWED_ORIGINS=http://127.0.0.1:8080
APPROVAL_HMAC_SECRET=replace-with-a-long-random-secret
```

**Run and verify:**
```bash
java -jar dvcr-java.jar
# dvcr-java (RFC-0001 Protocol v0.4) listening -> http://127.0.0.1:3000 (auth=header)

curl http://127.0.0.1:3000/health
```

**Enable Enterprise OIDC (`RS256`) (Keycloak, Entra ID, Okta, or air-gapped local JWKS):**
```bash
AUTH_MODE=oidc \
OIDC_JWKS_URL=https://sso.company.com/realms/prod/protocol/openid-connect/certs \
OIDC_ISSUER=https://sso.company.com/realms/prod \
OIDC_AUDIENCE=dvcr-gateway \
java -jar dvcr-java.jar
```

---

## 2. Enterprise Sidecar Next to Spring Boot / JSF / Jakarta EE

Keep your existing Java portal (`http://127.0.0.1:8080`) untouched — no AI SDKs in core business code:

1. **Add A-HTML to any Thymeleaf / JSP / JSF page:** include `<script type="module" src="/ahtml.js">` and `<agent src="/cproc/invoice-analysis">`.
2. **Route `/cproc/*` in NGINX / Ingress** to `dvcr-java.jar` (`:3000`) with SSE buffering disabled:
   ```nginx
   location /cproc/ {
     proxy_pass http://127.0.0.1:3000;
     proxy_buffering off;   # Required for streaming SSE
     proxy_read_timeout 300s;
   }
   ```
3. **Wire `[[tools]]` in `.cproc`** to your existing Spring Boot REST endpoint:
   ```toml
   [[tools]]
   name = "approve_invoice"
   endpoint = "http://127.0.0.1:8080/api/invoices/approve"
   method = "POST"
   effect = "write"
   params = { id = "string(Invoice ID)", status = "string(New status)" }
   required = ["id", "status"]
   ```
4. **Handle idempotent, HITL-verified calls in Spring Boot:**
   ```java
   @PostMapping("/api/invoices/approve")
   public ResponseEntity<?> approve(
       @RequestHeader("X-Idempotency-Key") String idemKey,
       @RequestHeader("X-AHTML-Actor") String actor,
       @RequestHeader("X-AHTML-Approved-By") String approvedBy,
       @RequestBody ApproveRequest req) {
     // Deduplicate repeated calls using X-Idempotency-Key
     return ResponseEntity.ok(invoiceService.approveOnce(idemKey, req, actor, approvedBy));
   }
   ```

---

## 3. Embed as a Zero-Dependency Security Library

Add `dvcr-java.jar` to your classpath (`implementation files("libs/dvcr-java.jar")`) and invoke the deterministic security primitives directly from any Spring Boot service or servlet filter:

```java
import com.beartell.dvcr.*;
import java.util.List;
import java.util.Map;

public class AiSecurityValve {
    private final String secret = Crypto.resolveSecret();
    private final OidcVerifier oidc = new OidcVerifier(
        null,
        "https://sso.company.com/realms/prod/protocol/openid-connect/certs",
        "https://sso.company.com/realms/prod",
        "dvcr-gateway"
    );

    public void example(String authHeader, Map<String, Object> userPayload) {
        // 1. Verify OIDC RS256 JWT (rejects alg:none and HS256)
        var auth = oidc.authenticateHeader(authHeader);
        if (!auth.ok()) throw new SecurityException(auth.error());

        // 2. 5-rule deterministic DLP redaction before LLM
        var policy = new Dlp.Policy(true, List.of("secret_token", "credit_card", "tr_tckn", "iban", "private_ip"));
        Dlp.Result safe = Dlp.redactPayload(userPayload, policy);

        // 3. Cryptographic HITL approval signing & constant-time verification
        Map<String, Object> toolArgs = Map.of("id", "104", "status", "Paid");
        long expiresAt = System.currentTimeMillis() + 300_000L;
        var ctx = new Crypto.ApprovalContext(
            "tx-101", "call-1", "approve_invoice", Crypto.hashArgs(toolArgs), auth.actor(), expiresAt
        );
        String token = Crypto.signApproval(ctx, secret);
        Crypto.VerifyResult check = Crypto.verifyApproval(token, ctx, secret, System.currentTimeMillis());
        if (!check.ok()) throw new SecurityException(check.reason());
    }
}
```

---

## Build & Conformance Test

```bash
mkdir -p runtimes/dvcr-java/build/classes
javac -d runtimes/dvcr-java/build/classes runtimes/dvcr-java/src/main/java/com/beartell/dvcr/*.java
jar cfe dist/dvcr-java.jar com.beartell.dvcr.DvcrGateway -C runtimes/dvcr-java/build/classes .

# 10/10 RFC-0001 Protocol v0.4 Black-Box Conformance TCK
node conformance/runner.mjs --runtime java --bin java --arg -jar --arg dist/dvcr-java.jar
```
