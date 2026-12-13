// test/dlp.test.mjs — RFC-0001 v0.3 Sunucu Tarafı DLP / Redaksiyon Birim Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { isValidTckn, isValidLuhn, redactPayload, DEFAULT_DLP_RULES } from '../src/dlp.mjs';
import { createGatewayServer } from '../src/gateway.mjs';

function makeMockSseResponse(jsonPayload) {
  const sseText =
    `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(jsonPayload) } }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseText));
        controller.close();
      }
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );
}

async function invokeGateway(gateway, { method = 'POST', url, headers = {}, body }) {
  const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : '';
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:3000', ...headers };

  let statusCode = 200;
  let responseHeaders = {};
  let rawBody = '';

  const done = new Promise(resolve => {
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        responseHeaders = { ...responseHeaders, ...hdrs };
        return res;
      },
      setHeader(k, v) {
        responseHeaders[k.toLowerCase()] = v;
      },
      write(chunk) {
        rawBody += String(chunk);
        return true;
      },
      end(chunk) {
        if (chunk) rawBody += String(chunk);
        resolve();
      }
    };
    gateway.handleHttpRequest(req, res).catch(err => {
      rawBody += String(err);
      resolve();
    });
  });

  await done;
  return { statusCode, headers: responseHeaders, rawBody };
}

test('isValidTckn: geçerli ve geçersiz T.C. Kimlik numaralarını doğru ayırt eder', () => {
  // 10000000146 -> odd=2, even=0, d10=4, sum10=6, d11=6 (geçerli)
  assert.equal(isValidTckn('10000000146'), true);
  // 11111111110 -> odd=5, even=4, d10=(35-4)%10=1, sum10=10 -> d11=0 (geçerli)
  assert.equal(isValidTckn('11111111110'), true);
  // Son hane bozulmuş (geçersiz)
  assert.equal(isValidTckn('10000000147'), false);
  // 0 ile başlayan (geçersiz)
  assert.equal(isValidTckn('01234567890'), false);
  // 10 hane (geçersiz)
  assert.equal(isValidTckn('1000000014'), false);
});

test('isValidLuhn: geçerli ve geçersiz kredi kartı numaralarını doğrular', () => {
  assert.equal(isValidLuhn('4532 0151 1283 0366'), true);
  assert.equal(isValidLuhn('4532-0151-1283-0367'), false);
  assert.equal(isValidLuhn('12345678'), false);
});

test('redactPayload: TCKN, kredi kartı, JWT/Bearer/API anahtarı, IBAN ve private IP kurallarını uygular ve ham nesneyi bozmaz', () => {
  const raw = {
    soru: 'Müşteri TCKN 10000000146 (sahte: 10000000147), kart 4532 0151 1283 0366, sahte kart 4532 0151 1283 0367',
    auth: 'Authorization: Bearer super_secret_token_998877 ve sk-proj-abc1234567890xyz ve ghp_1234567890abcdef1234',
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    banka: 'TR33 0006 1005 1978 6457 8413 26 ve TR330006100519786457841326',
    ag: ['10.44.8.19', '192.168.1.50', '8.8.8.8']
  };
  const snapshotBefore = JSON.stringify(raw);

  // Varsayılan kurallar: secret_token, credit_card, tr_tckn (private_ip ve iban kapalı)
  const defRes = redactPayload(raw, { enabled: true, rules: DEFAULT_DLP_RULES });
  assert.equal(JSON.stringify(raw), snapshotBefore, 'Ham giriş nesnesi değiştirilmemeli');
  assert.ok(defRes.redacted.soru.includes('[REDACTED:TCKN]'));
  assert.ok(defRes.redacted.soru.includes('10000000147'), 'Geçersiz TCKN redakte edilmemeli');
  assert.ok(defRes.redacted.soru.includes('[REDACTED:CARD]'));
  assert.ok(defRes.redacted.soru.includes('4532 0151 1283 0367'), 'Luhn geçersiz kart redakte edilmemeli');
  assert.ok(!defRes.redacted.auth.includes('super_secret_token_998877'));
  assert.ok(!defRes.redacted.auth.includes('sk-proj-abc1234567890xyz'));
  assert.ok(!defRes.redacted.auth.includes('ghp_1234567890abcdef1234'));
  assert.equal(defRes.redacted.jwt, '[REDACTED:SECRET]');
  assert.equal(defRes.redacted.ag[0], '10.44.8.19', 'Varsayılan kurallarda private_ip açık olmamalı');
  assert.equal(defRes.hits.tr_tckn, 1);
  assert.equal(defRes.hits.credit_card, 1);
  assert.equal(defRes.hits.secret_token, 4);

  // Tüm kurallar etkin (iban + private_ip dahil)
  const fullRes = redactPayload(raw, {
    enabled: true,
    rules: ['secret_token', 'credit_card', 'tr_tckn', 'iban', 'private_ip']
  });
  assert.equal(fullRes.hits.iban, 2);
  assert.equal(fullRes.redacted.banka, '[REDACTED:IBAN] ve [REDACTED:IBAN]');
  assert.equal(fullRes.hits.private_ip, 2);
  assert.deepEqual(fullRes.redacted.ag, ['[REDACTED:PRIVATE_IP]', '[REDACTED:PRIVATE_IP]', '8.8.8.8']);
});

test('Gateway DLP entegrasyonu: LLM mesajını redakte eder ve denetim izine ham değer yazmaz', async () => {
  let capturedLlmBody = null;
  const llmFetchImpl = async (_url, init) => {
    capturedLlmBody = JSON.parse(init.body);
    return makeMockSseResponse({
      template: 'ozet-karti',
      confidence: 'high',
      slots: {
        baslik: 'Fatura Özeti',
        icerik: 'Redakte edilmiş bağlam işlendi.',
        kaynak: '#satis-tablosu'
      }
    });
  };

  const gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true,
    deferSchemaOnTools: false,
    llmFetchImpl
  });

  try {
    const secretTckn = '10000000146';
    const secretIban = 'TR33 0006 1005 1978 6457 8413 26';
    const secretToken = 'sk-prod-verysecretkey123456';

    const res = await invokeGateway(gateway, {
      url: '/cproc/fatura-analiz',
      body: {
        tx_id: 'tx_dlp_1',
        inputs: { soru: `TCKN ${secretTckn} IBAN ${secretIban} anahtar ${secretToken}` },
        context: { '#satis-tablosu': [['101', 'Anadolu Lojistik', '18500', 'Ödendi']] },
        templates: ['ozet-karti']
      }
    });

    assert.equal(res.statusCode, 200);
    assert.ok(res.rawBody.includes('event: commit'));

    const sentText = JSON.stringify(capturedLlmBody);
    assert.ok(!sentText.includes(secretTckn), 'Ham TCKN LLM isteğine gitmemeli');
    assert.ok(!sentText.includes('6457 8413 26'), 'Ham IBAN LLM isteğine gitmemeli');
    assert.ok(!sentText.includes(secretToken), 'Ham API anahtarı LLM isteğine gitmemeli');
    assert.ok(sentText.includes('[REDACTED:TCKN]'));
    assert.ok(sentText.includes('[REDACTED:IBAN]'));
    assert.ok(sentText.includes('[REDACTED:SECRET]'));

    const auditEntry = gateway.auditLog.recent(5).find(e => e.tx_id === 'tx_dlp_1');
    assert.ok(auditEntry);
    assert.deepEqual(auditEntry.dlp_redactions, {
      secret_token: 1,
      iban: 1,
      tr_tckn: 1
    });
    const auditSerialized = JSON.stringify(auditEntry);
    assert.ok(!auditSerialized.includes(secretTckn), 'Ham TCKN denetim izine yazılmamalı');
    assert.ok(!auditSerialized.includes(secretToken), 'Ham secret denetim izine yazılmamalı');
  } finally {
    await gateway.close();
  }
});
