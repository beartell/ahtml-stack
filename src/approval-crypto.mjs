// src/approval-crypto.mjs — RFC-0001 v0.3 Kriptografik HITL Onay İmzası (node:crypto, sıfır bağımlılık)
import crypto from 'node:crypto';

/**
 * Nesne anahtarlarını alfabetik sıraya koyarak deterministik JSON dizesi üretir.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = keys
    .filter(k => value[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  return `{${pairs.join(',')}}`;
}

/**
 * Araç argümanlarının deterministik SHA-256 hex özetini üretir (`args_sha256`).
 */
export function hashArgs(args) {
  return crypto.createHash('sha256').update(canonicalJson(args ?? {})).digest('hex');
}

function buildSigningPayload({ txId, callId, tool, argsHash, actor, expiresAt }) {
  return canonicalJson({
    txId: String(txId || ''),
    callId: String(callId || ''),
    tool: String(tool || ''),
    argsHash: String(argsHash || ''),
    actor: String(actor || 'anonymous'),
    expiresAt: Number(expiresAt || 0)
  });
}

/**
 * Onay bağlamı için HMAC-SHA256 hex imzası (`approval_token`) üretir.
 */
export function signApproval({ txId, callId, tool, argsHash, actor, expiresAt }, secret) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('HMAC onay gizli anahtarı tanımlı olmalıdır');
  }
  const message = buildSigningPayload({ txId, callId, tool, argsHash, actor, expiresAt });
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

/**
 * Gelen `approval_token` imzasını süre dolumu ve sabit zamanlı (`timingSafeEqual`) karşılaştırmayla doğrular.
 */
export function verifyApproval(
  { token, txId, callId, tool, argsHash, actor, expiresAt, nowMs = Date.now() },
  secret
) {
  if (!token || typeof token !== 'string' || !secret) {
    return { ok: false, reason: 'missing_approval_token' };
  }
  if (!Number.isFinite(expiresAt) || nowMs > expiresAt) {
    return { ok: false, reason: 'approval_token_expired' };
  }

  const expected = signApproval({ txId, callId, tool, argsHash, actor, expiresAt }, secret);
  const actualBuf = Buffer.from(token, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');

  if (actualBuf.length !== expectedBuf.length) {
    return { ok: false, reason: 'invalid_approval_signature' };
  }
  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'invalid_approval_signature' };
  }
  return { ok: true };
}

export function resolveApprovalSecret(env = process.env) {
  const configured = (env.APPROVAL_HMAC_SECRET || '').trim();
  return configured || crypto.randomBytes(32).toString('hex');
}
