// src/dlp.mjs — RFC-0001 v0.3 Sunucu Tarafı Deterministik DLP / Redaksiyon Filtresi (sıfır bağımlılık)

export const DEFAULT_DLP_RULES = ['secret_token', 'credit_card', 'tr_tckn'];
export const ALL_DLP_RULES = new Set([
  'tr_tckn',
  'iban',
  'secret_token',
  'private_ip',
  'credit_card'
]);

/**
 * Resmi T.C. Kimlik Numarası 10. ve 11. basamak mod-10 doğrulaması.
 */
export function isValidTckn(digits) {
  if (!/^[1-9]\d{10}$/.test(digits)) return false;
  const d = Array.from(digits, ch => Number(ch));
  const oddSum = d[0] + d[2] + d[4] + d[6] + d[8];
  const evenSum = d[1] + d[3] + d[5] + d[7];
  const d10 = ((oddSum * 7 - evenSum) % 10 + 10) % 10;
  if (d[9] !== d10) return false;
  const first10Sum = d.slice(0, 10).reduce((a, b) => a + b, 0);
  return d[10] === first10Sum % 10;
}

/**
 * Kredi kartı numarası Luhn algoritması doğrulaması (13–19 hane).
 */
export function isValidLuhn(rawDigits) {
  const digits = rawDigits.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function recordHit(hits, rule) {
  hits[rule] = (hits[rule] || 0) + 1;
}

function redactString(input, ruleSet, hits) {
  let out = input;

  // 1. Secret / Token / JWT (en önce çalıştırılır ki JWT/Bearer içindeki sayılar başka kurala takılmasın)
  if (ruleSet.has('secret_token')) {
    // 3 parçalı JWT (eyJ...)
    out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, () => {
      recordHit(hits, 'secret_token');
      return '[REDACTED:SECRET]';
    });
    // Bearer <token>
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, () => {
      recordHit(hits, 'secret_token');
      return '[REDACTED:SECRET]';
    });
    // API anahtar önekleri (sk-..., sk_live_..., ghp_..., glpat-...)
    out = out.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,})\b/g, () => {
      recordHit(hits, 'secret_token');
      return '[REDACTED:SECRET]';
    });
  }

  // 2. Türk IBAN: TR + 24 rakam (boşluklu veya bitişik)
  if (ruleSet.has('iban')) {
    out = out.replace(/\bTR(?:\s*\d){24}\b/gi, () => {
      recordHit(hits, 'iban');
      return '[REDACTED:IBAN]';
    });
  }

  // 3. Kredi Kartı: 13–19 hane (boşluk veya tireli olabilir) + Luhn kontrolü
  if (ruleSet.has('credit_card')) {
    out = out.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, match => {
      const digitsOnly = match.replace(/\D/g, '');
      if (digitsOnly.length >= 13 && digitsOnly.length <= 19 && isValidLuhn(digitsOnly)) {
        recordHit(hits, 'credit_card');
        return '[REDACTED:CARD]';
      }
      return match;
    });
  }

  // 4. T.C. Kimlik Numarası: 11 hane + mod-10 doğrulama
  if (ruleSet.has('tr_tckn')) {
    out = out.replace(/(?<!\d)([1-9]\d{10})(?!\d)/g, (match, digits) => {
      if (isValidTckn(digits)) {
        recordHit(hits, 'tr_tckn');
        return '[REDACTED:TCKN]';
      }
      return match;
    });
  }

  // 5. Özel IPv4 adresleri (10.x.x.x, 172.16-31.x.x, 192.168.x.x) — yalnızca etkinse
  if (ruleSet.has('private_ip')) {
    out = out.replace(
      /\b(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/g,
      () => {
        recordHit(hits, 'private_ip');
        return '[REDACTED:PRIVATE_IP]';
      }
    );
  }

  return out;
}

/**
 * Verilen payload ağacını (string, dizi, nesne) ham veriyi bozmadan özyinelemeli tarar,
 * redakte edilmiş kopyayı ve yalnızca kural bazlı sayaç özetini (`hits`) döner.
 */
export function redactPayload(value, policy = {}) {
  const enabled = policy?.enabled !== false;
  if (!enabled) {
    return { redacted: value, hits: {} };
  }

  const rules = Array.isArray(policy?.rules) && policy.rules.length ? policy.rules : DEFAULT_DLP_RULES;
  const ruleSet = new Set(rules.filter(r => ALL_DLP_RULES.has(r)));
  const hits = {};

  function walk(node) {
    if (typeof node === 'string') {
      return redactString(node, ruleSet, hits);
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node && typeof node === 'object') {
      const copy = {};
      for (const [k, v] of Object.entries(node)) {
        copy[k] = walk(v);
      }
      return copy;
    }
    return node;
  }

  return { redacted: walk(value), hits };
}
