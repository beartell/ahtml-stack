// src/gmail-connector.mjs — Sıfır Bağımlılıklı Gmail REST API v1 Bağlayıcısı (RFC 2822 + OAuth2)
// Harici Google SDK gerekmez; yalnızca yerleşik Node fetch + Buffer kullanır.

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/**
 * Türkçe / UTF-8 karakterleri bozmadan RFC 2047 Subject başlığı üretir.
 */
export function encodeMimeHeader(value) {
  const clean = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/**
 * RFC 2822 UTF-8 e-postayı Gmail API'nin beklediği Base64URL raw dizesine kodlar.
 */
export function buildGmailRawMessage({ to, subject, body, inReplyTo = '', references = '' }) {
  const safeTo = String(to || '').replace(/[\r\n]+/g, '').trim();
  if (!safeTo || !safeTo.includes('@')) {
    throw new Error('Geçerli bir alıcı e-posta adresi (to) zorunludur.');
  }
  const lines = [
    `To: ${safeTo}`,
    `Subject: ${encodeMimeHeader(subject || '(Konusuz)')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64'
  ];
  if (inReplyTo) lines.push(`In-Reply-To: ${String(inReplyTo).replace(/[\r\n]+/g, '')}`);
  if (references) lines.push(`References: ${String(references).replace(/[\r\n]+/g, '')}`);
  lines.push('');
  lines.push(Buffer.from(String(body || ''), 'utf8').toString('base64'));
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

export function createGmailConnector({
  accessToken = process.env.GMAIL_ACCESS_TOKEN || '',
  clientId = process.env.GMAIL_CLIENT_ID || '',
  clientSecret = process.env.GMAIL_CLIENT_SECRET || '',
  refreshToken = process.env.GMAIL_REFRESH_TOKEN || '',
  fetchImpl = fetch,
  fallbackOutbox = null
} = {}) {
  let cachedToken = String(accessToken || '').trim();
  let cachedExpiresAt = cachedToken ? Date.now() + 45 * 60 * 1000 : 0;

  function isLiveConfigured() {
    return Boolean(cachedToken || (clientId && clientSecret && refreshToken));
  }

  async function resolveAccessToken() {
    if (cachedToken && Date.now() < cachedExpiresAt) return cachedToken;
    if (clientId && clientSecret && refreshToken) {
      const form = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      });
      const res = await fetchImpl(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        throw new Error(`Gmail OAuth2 token yenilenemedi (HTTP ${res.status}): ${data.error_description || data.error || 'bilinmeyen hata'}`);
      }
      cachedToken = data.access_token;
      cachedExpiresAt = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000;
      return cachedToken;
    }
    return '';
  }

  async function createDraft({ to, subject, body, threadId = '' }) {
    const raw = buildGmailRawMessage({ to, subject, body });
    const token = await resolveAccessToken();

    if (!token) {
      // Google OAuth henüz yapılandırılmadıysa yerel SQLite önizleme + Gmail yanıt kutusuna aktarım
      const saved = fallbackOutbox
        ? fallbackOutbox.send({ alici: to, konu: `[Taslak] ${subject}`, mesaj: body })
        : { ok: true, sent: { id: 'LOCAL-DRAFT', alici: to, konu: subject, mesaj: body } };
      return {
        ok: true,
        code: 200,
        mode: 'local-preview',
        action: 'draft',
        to,
        subject,
        body,
        record: saved.sent || null,
        note: 'GMAIL_ACCESS_TOKEN tanımlı olmadığı için yerel olarak kaydedildi; eklenti yanıtı Gmail kutusuna doğrudan yerleştirebilir.'
      };
    }

    const payload = { message: { raw, ...(threadId ? { threadId } : {}) } };
    const res = await fetchImpl(`${GMAIL_API_BASE}/drafts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        code: res.status >= 400 ? res.status : 502,
        error: `Gmail Draft API hatası (${res.status}): ${data.error?.message || 'bilinmeyen hata'}`
      };
    }
    return {
      ok: true,
      code: 200,
      mode: 'gmail-api',
      action: 'draft',
      draft_id: data.id,
      message_id: data.message?.id || null,
      to,
      subject,
      body
    };
  }

  async function sendMessage({ to, subject, body, threadId = '' }) {
    const raw = buildGmailRawMessage({ to, subject, body });
    const token = await resolveAccessToken();

    if (!token) {
      const saved = fallbackOutbox
        ? fallbackOutbox.send({ alici: to, konu: subject, mesaj: body })
        : { ok: true, sent: { id: 'LOCAL-SENT', alici: to, konu: subject, mesaj: body } };
      return {
        ok: true,
        code: 200,
        mode: 'local-preview',
        action: 'send',
        to,
        subject,
        body,
        record: saved.sent || null,
        note: 'Gerçek Gmail gönderimi için .env dosyasına GMAIL_ACCESS_TOKEN (veya OAuth2 refresh bilgileri) ekleyin.'
      };
    }

    const payload = { raw, ...(threadId ? { threadId } : {}) };
    const res = await fetchImpl(`${GMAIL_API_BASE}/messages/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        code: res.status >= 400 ? res.status : 502,
        error: `Gmail Send API hatası (${res.status}): ${data.error?.message || 'bilinmeyen hata'}`
      };
    }
    return {
      ok: true,
      code: 200,
      mode: 'gmail-api',
      action: 'send',
      message_id: data.id,
      thread_id: data.threadId || null,
      to,
      subject,
      body
    };
  }

  return {
    isLiveConfigured,
    createDraft,
    sendMessage
  };
}
