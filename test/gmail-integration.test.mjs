// test/gmail-integration.test.mjs — Sıfır Bağımlılıklı Gmail API Bağlayıcısı, MIME Kodlama ve Chrome MV3 Eklenti Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { buildGmailRawMessage, encodeMimeHeader, createGmailConnector } from '../src/gmail-connector.mjs';
import { createGatewayServer } from '../src/gateway.mjs';
import { createUniversalStores } from '../src/universal-stores.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT_DIR, 'integrations', 'gmail-extension');

test('buildGmailRawMessage: Türkçe UTF-8 Subject ve gövdeyi geçerli RFC 2822 Base64URL formatına çevirir', () => {
  assert.equal(encodeMimeHeader('Hello World'), 'Hello World');
  assert.match(encodeMimeHeader('Şubat Ödeme Özeti'), /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);

  const raw = buildGmailRawMessage({
    to: 'test@example.com',
    subject: 'Deneme Süresi Uzatıldı',
    body: 'Merhaba, 14 günlük uzatma onaylandı.'
  });
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  assert.ok(decoded.includes('To: test@example.com'));
  assert.ok(decoded.includes('Content-Type: text/plain; charset="UTF-8"'));
  assert.throws(() => buildGmailRawMessage({ to: 'gecersiz-adres', subject: 'x', body: 'y' }));
});

test('createGmailConnector: tokensız yerel önizleme ve OAuth2 refresh + gerçek Gmail Draft/Send API akışı', async () => {
  const stores = createUniversalStores();
  try {
    // 1. Token yoksa yerel önizleme + SQLite kaydı
    const localConn = createGmailConnector({
      accessToken: '',
      clientId: '',
      clientSecret: '',
      refreshToken: '',
      fallbackOutbox: stores.outbox
    });
    assert.equal(localConn.isLiveConfigured(), false);
    const localDraft = await localConn.createDraft({
      to: 'can@example.com',
      subject: 'Re: Deneme',
      body: 'Onaylandı'
    });
    assert.equal(localDraft.ok, true);
    assert.equal(localDraft.mode, 'local-preview');

    // 2. OAuth2 refresh token ile gerçek Gmail API çağrısı simülasyonu
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'ya29.mock_token', expires_in: 3600 }), { status: 200 });
      }
      if (String(url).endsWith('/drafts')) {
        return new Response(JSON.stringify({ id: 'draft_99', message: { id: 'msg_99' } }), { status: 200 });
      }
      if (String(url).endsWith('/messages/send')) {
        return new Response(JSON.stringify({ id: 'sent_42', threadId: 'thr_1' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const liveConn = createGmailConnector({
      accessToken: '',
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'rtok',
      fetchImpl: mockFetch
    });
    assert.equal(liveConn.isLiveConfigured(), true);
    const dr = await liveConn.createDraft({ to: 'can@example.com', subject: 'Konu', body: 'Taslak' });
    assert.equal(dr.ok, true);
    assert.equal(dr.mode, 'gmail-api');
    assert.equal(dr.draft_id, 'draft_99');

    const sr = await liveConn.sendMessage({ to: 'can@example.com', subject: 'Konu', body: 'Gönderildi' });
    assert.equal(sr.ok, true);
    assert.equal(sr.message_id, 'sent_42');
    // Token önbelleklendiği için OAuth endpoint yalnızca 1 kez çağrılmalı
    assert.equal(calls.filter(c => c.url.includes('oauth2.googleapis.com')).length, 1);
  } finally {
    stores.close();
  }
});

test('Gateway TRUSTED_CLIENT_ORIGINS: chrome-extension://* CORS/preflight izni verir, evil.example yine 403 alır', async () => {
  const gw = await createGatewayServer({
    port: 3000,
    trustedClientOrigins: ['chrome-extension://*'],
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true
  });

  async function invoke(method, urlPath, headers = {}, body = '') {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    req.method = method;
    req.url = urlPath;
    req.headers = { host: '127.0.0.1:3000', ...headers };
    let statusCode = 200;
    let resHeaders = {};
    let raw = '';
    await new Promise(resolve => {
      const res = {
        writeHead(c, h = {}) {
          statusCode = c;
          resHeaders = h;
          return res;
        },
        write(chunk) {
          raw += String(chunk);
          return true;
        },
        end(chunk) {
          if (chunk) raw += String(chunk);
          resolve();
        }
      };
      gw.handleHttpRequest(req, res).catch(resolve);
    });
    return { statusCode, resHeaders, raw };
  }

  try {
    // Preflight chrome-extension -> 204 + ACAO
    const pre = await invoke('OPTIONS', '/cproc/gmail-copilot', { origin: 'chrome-extension://abcdefghijklmnop' });
    assert.equal(pre.statusCode, 204);
    assert.equal(pre.resHeaders['Access-Control-Allow-Origin'], 'chrome-extension://abcdefghijklmnop');

    // /internal/gmail/status -> 200 + ACAO
    const st = await invoke('GET', '/internal/gmail/status', { origin: 'chrome-extension://abcdefghijklmnop' });
    assert.equal(st.statusCode, 200);
    assert.equal(st.resHeaders['Access-Control-Allow-Origin'], 'chrome-extension://abcdefghijklmnop');

    // Yetkisiz origin HITL decision -> 403
    const evil = await invoke(
      'POST',
      '/cproc/tx/tx_fake/decision',
      { origin: 'https://evil.example', 'content-type': 'application/json' },
      JSON.stringify({ call_id: 'c1', decision: 'approve', approval_token: 'deadbeef' })
    );
    assert.equal(evil.statusCode, 403);
    assert.equal(evil.resHeaders['Access-Control-Allow-Origin'], undefined);

    // gmail-copilot prosedürü yüklü olmalı
    assert.ok(gw.registry.list().includes('gmail-copilot'));
  } finally {
    await gw.close();
  }
});

test('Chrome MV3 Gmail eklenti dosyaları geçerli Manifest V3 ve sıfır innerHTML/eval kuralına uyar', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.side_panel.default_path, 'sidepanel.html');

  for (const jsFile of ['ahtml.js', 'bridge.js', 'content.js', 'background.js']) {
    const src = await fs.readFile(path.join(EXT_DIR, jsFile), 'utf8');
    // Yorum satırlarını çıkarıp çalıştırılabilir kodda innerHTML / outerHTML / eval olmadığını doğrula
    const codeOnly = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML|eval)\b/.test(codeOnly), `${jsFile} yasaklı DOM/eval API içermemeli`);
  }
});
