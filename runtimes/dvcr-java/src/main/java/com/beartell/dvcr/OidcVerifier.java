package com.beartell.dvcr;

import java.math.BigInteger;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.RSAPublicKeySpec;
import java.time.Duration;
import java.util.*;

/** Zero-dependency RFC-0001 v0.4 OIDC/JWKS RS256 verifier using pure JDK java.security. */
public final class OidcVerifier {
    public record AuthResult(boolean ok, String actor, String reason) {}

    private final String jwksPath;
    private final String jwksUrl;
    private final String issuer;
    private final String audience;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    private List<Map<String, Object>> cachedKeys = List.of();
    private long cachedAtMs = 0;
    private final Map<String, PublicKey> keyCache = new HashMap<>();

    public OidcVerifier(String jwksPath, String jwksUrl, String issuer, String audience) {
        this.jwksPath = jwksPath == null ? "" : jwksPath.trim();
        this.jwksUrl = jwksUrl == null ? "" : jwksUrl.trim();
        this.issuer = issuer == null ? "" : issuer.trim();
        this.audience = audience == null ? "" : audience.trim();
    }

    @SuppressWarnings("unchecked")
    private synchronized List<Map<String, Object>> loadJwks(boolean force) throws Exception {
        long now = System.currentTimeMillis();
        if (!force && !cachedKeys.isEmpty() && now - cachedAtMs < 300_000L) {
            return cachedKeys;
        }
        String raw;
        if (!jwksPath.isEmpty()) {
            raw = Files.readString(Path.of(jwksPath));
        } else if (!jwksUrl.isEmpty()) {
            HttpRequest req = HttpRequest.newBuilder(URI.create(jwksUrl))
                    .timeout(Duration.ofSeconds(10))
                    .header("Accept", "application/json")
                    .GET().build();
            HttpResponse<String> res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() < 200 || res.statusCode() >= 300) {
                throw new RuntimeException("jwks_fetch_failed");
            }
            raw = res.body();
        } else {
            throw new RuntimeException("jwks_source_not_configured");
        }
        Map<String, Object> doc = Json.parseObject(raw);
        List<Map<String, Object>> out = new ArrayList<>();
        if (doc.get("keys") instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof Map<?, ?> m && "RSA".equals(m.get("kty")) && m.get("n") != null && m.get("e") != null) {
                    out.add((Map<String, Object>) m);
                }
            }
        }
        cachedKeys = out;
        cachedAtMs = now;
        keyCache.clear();
        return out;
    }

    private synchronized PublicKey resolveKey(String kid) throws Exception {
        List<Map<String, Object>> keys = loadJwks(false);
        Map<String, Object> match = findKey(keys, kid);
        if (match == null && !jwksUrl.isEmpty()) {
            keys = loadJwks(true);
            match = findKey(keys, kid);
        }
        if (match == null) return null;
        String cacheId = match.get("kid") != null ? String.valueOf(match.get("kid")) : String.valueOf(match.get("n"));
        PublicKey existing = keyCache.get(cacheId);
        if (existing != null) return existing;

        byte[] nBytes = Base64.getUrlDecoder().decode(String.valueOf(match.get("n")));
        byte[] eBytes = Base64.getUrlDecoder().decode(String.valueOf(match.get("e")));
        RSAPublicKeySpec spec = new RSAPublicKeySpec(new BigInteger(1, nBytes), new BigInteger(1, eBytes));
        PublicKey pk = KeyFactory.getInstance("RSA").generatePublic(spec);
        keyCache.put(cacheId, pk);
        return pk;
    }

    private static Map<String, Object> findKey(List<Map<String, Object>> keys, String kid) {
        if (kid != null && !kid.isEmpty()) {
            for (var k : keys) {
                if (kid.equals(k.get("kid")) && (k.get("use") == null || "sig".equals(k.get("use")))) return k;
            }
            return null;
        }
        List<Map<String, Object>> sigs = keys.stream()
                .filter(k -> k.get("use") == null || "sig".equals(k.get("use"))).toList();
        return sigs.size() == 1 ? sigs.get(0) : null;
    }

    public AuthResult verifyJwt(String token, long nowSec) {
        if (token == null || token.trim().isEmpty()) return new AuthResult(false, "", "missing_bearer_token");
        String[] parts = token.trim().split("\\.", -1);
        if (parts.length != 3 || parts[0].isEmpty() || parts[1].isEmpty() || parts[2].isEmpty()) {
            return new AuthResult(false, "", "malformed_jwt");
        }
        Map<String, Object> hdr;
        Map<String, Object> claims;
        byte[] sig;
        try {
            hdr = Json.parseObject(new String(Base64.getUrlDecoder().decode(parts[0]), StandardCharsets.UTF_8));
            claims = Json.parseObject(new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8));
            sig = Base64.getUrlDecoder().decode(parts[2]);
        } catch (Exception e) {
            return new AuthResult(false, "", "malformed_jwt");
        }

        // Strict RS256 only (reject none, HS256, etc.)
        if (!"RS256".equals(hdr.get("alg"))) {
            return new AuthResult(false, "", "unsupported_alg");
        }

        PublicKey pk;
        try {
            pk = resolveKey(hdr.get("kid") instanceof String s ? s : "");
        } catch (Exception e) {
            return new AuthResult(false, "", e.getMessage());
        }
        if (pk == null) return new AuthResult(false, "", "unknown_signing_key");

        try {
            Signature verifier = Signature.getInstance("SHA256withRSA");
            verifier.initVerify(pk);
            verifier.update((parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII));
            if (!verifier.verify(sig)) return new AuthResult(false, "", "invalid_jwt_signature");
        } catch (Exception e) {
            return new AuthResult(false, "", "invalid_jwt_signature");
        }

        if (!(claims.get("exp") instanceof Number expN)) return new AuthResult(false, "", "missing_exp_claim");
        if (nowSec > expN.longValue() + 5) return new AuthResult(false, "", "token_expired");

        if (claims.containsKey("nbf")) {
            if (!(claims.get("nbf") instanceof Number nbfN)) return new AuthResult(false, "", "invalid_nbf_claim");
            if (nowSec + 5 < nbfN.longValue()) return new AuthResult(false, "", "token_not_active");
        }

        if (!issuer.isEmpty() && !issuer.equals(claims.get("iss"))) {
            return new AuthResult(false, "", "invalid_issuer");
        }

        if (!audience.isEmpty()) {
            Object aud = claims.get("aud");
            boolean match = audience.equals(aud) || (aud instanceof List<?> l && l.contains(audience));
            if (!match) return new AuthResult(false, "", "invalid_audience");
        }

        String actor = "";
        for (String f : List.of("preferred_username", "email", "sub")) {
            if (claims.get(f) instanceof String s && !s.trim().isEmpty()) {
                actor = s.replaceAll("[\\x00-\\x1f\\x7f]", "").trim();
                if (actor.length() > 120) actor = actor.substring(0, 120);
                break;
            }
        }
        if (actor.isEmpty()) return new AuthResult(false, "", "missing_subject");
        return new AuthResult(true, actor, "");
    }

    public AuthResult authenticateHeader(String authHeader) {
        if (authHeader == null) return new AuthResult(false, "", "missing_bearer_token");
        String trimmed = authHeader.trim();
        if (trimmed.length() < 8 || !trimmed.regionMatches(true, 0, "Bearer ", 0, 7)) {
            return new AuthResult(false, "", "missing_bearer_token");
        }
        return verifyJwt(trimmed.substring(7).trim(), System.currentTimeMillis() / 1000L);
    }
}
