// test/approval-crypto.test.mjs — RFC-0001 v0.3 Kriptografik HITL Onay İmzası Birim Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { canonicalJson, hashArgs, signApproval, verifyApproval } from '../src/approval-crypto.mjs';
import { createGatewayServer } from '../src/gateway.mjs';

function makeSseResponse(frames) {
  const payload = frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      }
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );
}

function invokeGatewayStreaming(gateway, { method = 'POST', url, headers = {}, body, onSseEvent }) {
  const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : '';
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:3000', ...headers };

  let statusCode = 200;
  let rawBody = '';
  let sseBuffer = '';

  return new Promise(resolve => {
    const res = {
      writeHead(code) {
        statusCode = code;
        return res;
      },
      setHeader() {},
      write(chunk) {
        const text = String(chunk);
        rawBody += text;
        sseBuffer += text;
        const frames = sseBuffer.split(/\r?\n\r?\n/);
        sseBuffer = frames.pop() || '';
        for (const frame of frames) {
          let ev = 'message';
          let dataStr = '';
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          if (dataStr && onSseEvent) {
            onSseEvent(ev, JSON.parse(dataStr));
          }
        }
        return true;
      },
      end(chunk) {
        if (chunk) rawBody += String(chunk);
        resolve({ statusCode, rawBody });
      }
    };
    gateway.handleHttpRequest(req, res).catch(err => {
      rawBody += String(err);
      resolve({ statusCode, rawBody });
    });
  });
}

test('canonicalJson ve hashArgs: anahtar sırasından bağımsız deterministik SHA-256 üretir', () => {
  assert.equal(
    canonicalJson({ b: 2, a: 1, nested: { z: true, m: 'ok' } }),
    '{"a":1,"b":2,"nested":{"m":"ok","z":true}}'
  );
  assert.equal(
    hashArgs({ id: '104', status: 'Ödendi' }),
    hashArgs({ status: 'Ödendi', id: '104' })
  );
  assert.notEqual(
    hashArgs({ id: '104', status: 'Ödendi' }),
    hashArgs({ id: '104', status: 'İptal' })
  );
});

test('signApproval & verifyApproval: geçerli imza, bozulmuş argüman, süre dolumu ve farklı aktör', () => {
  const secret = 'test-hmac-secret-key-2026';
  const argsHash = hashArgs({ id: '104', status: 'Ödendi' });
  const expiresAt = 2_000_000_000_000;
  const ctx = {
    txId: 'tx_1',
    callId: 'call_1',
    tool: 'kayit_guncelle',
    argsHash,
    actor: 'ali@beartell.com',
    expiresAt
  };
  const token = signApproval(ctx, secret);

  assert.deepEqual(
    verifyApproval({ ...ctx, token, nowMs: expiresAt - 1000 }, secret),
    { ok: true }
  );

  // Bozulmuş argüman özeti
  assert.equal(
    verifyApproval({ ...ctx, argsHash: hashArgs({ id: '109', status: 'Ödendi' }), token, nowMs: expiresAt - 1000 }, secret).ok,
    false
  );

  // Süresi dolmuş token
  assert.deepEqual(
    verifyApproval({ ...ctx, token, nowMs: expiresAt + 1 }, secret),
    { ok: false, reason: 'approval_token_expired' }
  );

  // Farklı SSO aktörü
  assert.equal(
    verifyApproval({ ...ctx, actor: 'saldirgan@evil.com', token, nowMs: expiresAt - 1000 }, secret).ok,
    false
  );

  // Bozulmuş token
  assert.deepEqual(
    verifyApproval({ ...ctx, token: '0'.repeat(token.length), nowMs: expiresAt - 1000 }, secret),
    { ok: false, reason: 'invalid_approval_signature' }
  );
});

test('Gateway HITL kararı: cross-origin (403), sahte token (403), farklı aktör (403) reddedilir; geçerli imza onaylanır', async () => {
  let hop = 0;
  const llmFetchImpl = async () => {
    hop++;
    if (hop === 1) {
      return makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_hmac_1',
                    type: 'function',
                    function: {
                      name: 'kayit_guncelle',
                      arguments: JSON.stringify({ id: '104', status: 'Ödendi' })
                    }
                  }
                ]
              }
            }
          ]
        }
      ]);
    }
    return makeSseResponse([
      {
        choices: [
          {
            delta: {
              content: JSON.stringify({
                template: 'ozet-karti',
                confidence: 'high',
                slots: {
                  baslik: 'Fatura Güncellendi',
                  icerik: '104 numaralı fatura Ödendi olarak işaretlendi.',
                  kaynak: '#satis-tablosu'
                }
              })
            }
          }
        ]
      }
    ]);
  };

  let capturedIdempotencyHeader = null;
  const toolFetchImpl = async (_url, init) => {
    capturedIdempotencyHeader = init.headers['X-Idempotency-Key'];
    const parsed = JSON.parse(init.body);
    return new Response(
      JSON.stringify({ ok: true, record: { id: parsed.id, durum: parsed.status } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true,
    deferSchemaOnTools: false,
    approvalSecret: 'unit-test-hmac-secret',
    llmFetchImpl,
    toolFetchImpl
  });

  try {
    const decisionResults = {};
    let approvalPayload = null;

    const txResult = await invokeGatewayStreaming(gateway, {
      url: '/cproc/fatura-analiz',
      headers: { 'x-forwarded-user': 'operasyon@beartell.com' },
      body: {
        tx_id: 'tx_hmac_e2e',
        inputs: { soru: '104 numaralı faturayı Ödendi yap' },
        context: {},
        templates: ['ozet-karti']
      },
      onSseEvent: (ev, data) => {
        if (ev !== 'approval-required') return;
        approvalPayload = data;
        void (async () => {
          // 1. Cross-origin saldırı denemesi -> 403
          decisionResults.crossOrigin = await invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            headers: {
              origin: 'https://evil.example',
              'x-forwarded-user': 'operasyon@beartell.com'
            },
            body: {
              call_id: data.call_id,
              decision: 'approve',
              approval_token: data.approval_token
            }
          });

          // 2. Sahte/bozulmuş approval_token -> 403
          decisionResults.badToken = await invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            headers: {
              origin: 'http://127.0.0.1:3000',
              'x-forwarded-user': 'operasyon@beartell.com'
            },
            body: {
              call_id: data.call_id,
              decision: 'approve',
              approval_token: 'deadbeef'
            }
          });

          // 3. Farklı SSO kullanıcısı ile token çalma denemesi -> 403
          decisionResults.wrongActor = await invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            headers: {
              origin: 'http://127.0.0.1:3000',
              'x-forwarded-user': 'baska-kullanici@beartell.com'
            },
            body: {
              call_id: data.call_id,
              decision: 'approve',
              approval_token: data.approval_token
            }
          });

          // 4. Geçerli same-origin + doğru aktör + geçerli HMAC token -> 200
          decisionResults.valid = await invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            headers: {
              origin: 'http://127.0.0.1:3000',
              'x-forwarded-user': 'operasyon@beartell.com'
            },
            body: {
              call_id: data.call_id,
              decision: 'approve',
              approval_token: data.approval_token
            }
          });
        })();
      }
    });

    assert.ok(approvalPayload?.approval_token);
    assert.equal(approvalPayload.args_sha256, hashArgs({ id: '104', status: 'Ödendi' }));
    assert.equal(decisionResults.crossOrigin.statusCode, 403);
    assert.equal(decisionResults.badToken.statusCode, 403);
    assert.equal(decisionResults.wrongActor.statusCode, 403);
    assert.equal(decisionResults.valid.statusCode, 200);
    assert.equal(capturedIdempotencyHeader, 'tx_hmac_e2e:call_hmac_1');
    assert.ok(txResult.rawBody.includes('event: commit'));

    const auditEntry = gateway.auditLog.recent(5).find(e => e.tx_id === 'tx_hmac_e2e');
    assert.equal(auditEntry.outcome, 'commit');
    assert.equal(auditEntry.approvals[0].approved_by, 'operasyon@beartell.com');
    assert.equal(auditEntry.approvals[0].args_sha256, approvalPayload.args_sha256);
    assert.equal(auditEntry.approvals[0].approval_verified, true);
  } finally {
    await gateway.close();
  }
});
