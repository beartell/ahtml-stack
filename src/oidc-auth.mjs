// src/oidc-auth.mjs — RFC-0001 v0.4 Sıfır Bağımlılıklı OIDC / JWKS (RS256) Doğrulayıcı (node:crypto)
import crypto from 'node:crypto';
import fs from 'node:fs/promises';

function decodeBase64Url(segment) {
  if (typeof segment !== 'string' || !segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new Error('invalid_base64url');
  }
  const padded = segment + '='.repeat((4 - (segment.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function parseJsonSegment(segment) {
  const buf = decodeBase64Url(segment);
  const parsed = JSON.parse(buf.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_jwt_json');
  }
  return parsed;
}

function sanitizeActor(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t\x00-\x1f]/g, '').trim().slice(0, 120);
}

function matchesAudience(audClaim, expectedAudience) {
  if (!expectedAudience) return true;
  if (typeof audClaim === 'string') return audClaim === expectedAudience;
  if (Array.isArray(audClaim)) return audClaim.includes(expectedAudience);
  return false;
}

/**
 * Air-Gap yerel JWKS JSON dosyası (`OIDC_JWKS_PATH`) veya önbellekli uzak JWKS URL (`OIDC_JWKS_URL`)
 * üzerinden yalnızca `RS256` imzalı OIDC JWT belirteçlerini doğrular.
 */
export function createOidcVerifier({
  jwksPath = (process.env.OIDC_JWKS_PATH || '').trim() || null,
  jwksUrl = (process.env.OIDC_JWKS_URL || '').trim() || null,
  issuer = (process.env.OIDC_ISSUER || '').trim() || null,
  audience = (process.env.OIDC_AUDIENCE || '').trim() || null,
  cacheTtlMs = 5 * 60 * 1000,
  clockSkewSec = 5,
  fetchImpl = fetch
} = {}) {
  let cachedKeys = null;
  let cachedAt = 0;
  const keyObjectCache = new Map(); // kid/index -> KeyObject

  async function loadJwks(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedKeys && now - cachedAt < cacheTtlMs) {
      return cachedKeys;
    }

    let jwksObj = null;
    if (jwksPath) {
      const raw = await fs.readFile(jwksPath, 'utf8');
      jwksObj = JSON.parse(raw);
    } else if (jwksUrl) {
      const res = await fetchImpl(jwksUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) {
        throw new Error(`jwks_fetch_failed_${res.status}`);
      }
      jwksObj = await res.json();
    } else {
      throw new Error('jwks_source_not_configured');
    }

    const keys = Array.isArray(jwksObj?.keys) ? jwksObj.keys : [];
    cachedKeys = keys.filter(k => k && k.kty === 'RSA' && k.n && k.e);
    cachedAt = now;
    keyObjectCache.clear();
    return cachedKeys;
  }

  function toPublicKey(jwk, cacheId) {
    if (keyObjectCache.has(cacheId)) return keyObjectCache.get(cacheId);
    const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    keyObjectCache.set(cacheId, keyObj);
    return keyObj;
  }

  async function resolvePublicKey(kid) {
    let keys = await loadJwks(false);
    let match = findMatchingJwk(keys, kid);
    if (!match && jwksUrl) {
      keys = await loadJwks(true);
      match = findMatchingJwk(keys, kid);
    }
    if (!match) return null;
    const cacheId = match.kid || `${match.n.slice(0, 16)}:${match.e}`;
    return toPublicKey(match, cacheId);
  }

  function findMatchingJwk(keys, kid) {
    if (!keys.length) return null;
    if (kid) {
      return keys.find(k => k.kid === kid && (!k.use || k.use === 'sig')) || null;
    }
    const sigKeys = keys.filter(k => !k.use || k.use === 'sig');
    return sigKeys.length === 1 ? sigKeys[0] : null;
  }

  async function verifyJwt(token, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
    if (typeof token !== 'string' || !token.trim()) {
      return { ok: false, reason: 'missing_bearer_token' };
    }

    const parts = token.trim().split('.');
    if (parts.length !== 3 || parts.some(p => !p)) {
      return { ok: false, reason: 'malformed_jwt' };
    }

    const [headerB64, payloadB64, sigB64] = parts;
    let header;
    let payload;
    let sigBuf;
    try {
      header = parseJsonSegment(headerB64);
      payload = parseJsonSegment(payloadB64);
      sigBuf = decodeBase64Url(sigB64);
    } catch {
      return { ok: false, reason: 'malformed_jwt' };
    }

    // Yalnızca RS256 kabul edilir; alg: "none", HS256 vb. kesinlikle reddedilir
    if (header.alg !== 'RS256') {
      return { ok: false, reason: 'unsupported_alg' };
    }

    let publicKey;
    try {
      publicKey = await resolvePublicKey(header.kid);
    } catch (err) {
      return { ok: false, reason: err.message || 'jwks_load_error' };
    }
    if (!publicKey) {
      return { ok: false, reason: 'unknown_signing_key' };
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    let verified = false;
    try {
      verified = crypto.verify('RSA-SHA256', signingInput, publicKey, sigBuf);
    } catch {
      verified = false;
    }
    if (!verified) {
      return { ok: false, reason: 'invalid_jwt_signature' };
    }

    // Zaman ve bağlam doğrulamaları (exp, nbf, iss, aud)
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { ok: false, reason: 'missing_exp_claim' };
    }
    if (nowSec > payload.exp + clockSkewSec) {
      return { ok: false, reason: 'token_expired' };
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
        return { ok: false, reason: 'invalid_nbf_claim' };
      }
      if (nowSec + clockSkewSec < payload.nbf) {
        return { ok: false, reason: 'token_not_active' };
      }
    }

    if (issuer && payload.iss !== issuer) {
      return { ok: false, reason: 'invalid_issuer' };
    }

    if (audience && !matchesAudience(payload.aud, audience)) {
      return { ok: false, reason: 'invalid_audience' };
    }

    const actor = sanitizeActor(payload.preferred_username || payload.email || payload.sub);
    if (!actor) {
      return { ok: false, reason: 'missing_subject' };
    }

    return { ok: true, actor, claims: payload };
  }

  async function authenticateRequest(req, opts = {}) {
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
    if (typeof authHeader !== 'string') {
      return { ok: false, reason: 'missing_bearer_token' };
    }
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1].trim()) {
      return { ok: false, reason: 'missing_bearer_token' };
    }
    return verifyJwt(match[1].trim(), opts);
  }

  function clearCache() {
    cachedKeys = null;
    cachedAt = 0;
    keyObjectCache.clear();
  }

  return { verifyJwt, authenticateRequest, loadJwks, clearCache };
}
