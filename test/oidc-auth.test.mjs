// test/oidc-auth.test.mjs — RFC-0001 v0.4 Sıfır Bağımlılıklı OIDC / JWKS (RS256) Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createOidcVerifier } from '../src/oidc-auth.mjs';
import { createGatewayServer } from '../src/gateway.mjs';

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signRs256Jwt(header, payload, privateKey) {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'ascii'), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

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

test('createOidcVerifier: geçerli RS256 JWT kabul eder; bozuk imza, expired exp, alg:none, HS256, iss/aud uyuşmazlığını reddeder', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'plant-key-1', use: 'sig', alg: 'RS256' };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahtml-jwks-'));
  const jwksPath = path.join(tmpDir, 'jwks.json');
  await fs.writeFile(jwksPath, JSON.stringify({ keys: [jwk] }), 'utf8');

  try {
    const verifier = createOidcVerifier({
      jwksPath,
      issuer: 'https://keycloak.internal/realms/plant',
      audience: 'ahtml-gateway'
    });

    const now = Math.floor(Date.now() / 1000);
    const validClaims = {
      iss: 'https://keycloak.internal/realms/plant',
      aud: 'ahtml-gateway',
      sub: 'user-42',
      preferred_username: 'ali.yilmaz@tupras.local',
      exp: now + 300,
      nbf: now - 10
    };

    // 1. Geçerli RS256 JWT
    const validToken = signRs256Jwt({ alg: 'RS256', typ: 'JWT', kid: 'plant-key-1' }, validClaims, privateKey);
    const okRes = await verifier.verifyJwt(validToken, { nowSec: now });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.actor, 'ali.yilmaz@tupras.local');

    // 2. Bozuk imza
    const tampered = validToken.slice(0, -4) + 'AAAA';
    const badSig = await verifier.verifyJwt(tampered, { nowSec: now });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.reason, 'invalid_jwt_signature');

    // 3. Süresi dolmuş exp
    const expiredToken = signRs256Jwt(
      { alg: 'RS256', typ: 'JWT', kid: 'plant-key-1' },
      { ...validClaims, exp: now - 100 },
      privateKey
    );
    const expRes = await verifier.verifyJwt(expiredToken, { nowSec: now });
    assert.equal(expRes.ok, false);
    assert.equal(expRes.reason, 'token_expired');

    // 4. alg: "none" saldırısı
    const algNoneToken = `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(JSON.stringify(validClaims))}.sig`;
    const noneRes = await verifier.verifyJwt(algNoneToken, { nowSec: now });
    assert.equal(noneRes.ok, false);
    assert.equal(noneRes.reason, 'unsupported_alg');

    // 5. alg: "HS256" algoritma karmaşası saldırısı
    const hsToken = `${b64url(JSON.stringify({ alg: 'HS256', kid: 'plant-key-1' }))}.${b64url(JSON.stringify(validClaims))}.sig`;
    const hsRes = await verifier.verifyJwt(hsToken, { nowSec: now });
    assert.equal(hsRes.ok, false);
    assert.equal(hsRes.reason, 'unsupported_alg');

    // 6. Yanlış iss
    const wrongIss = signRs256Jwt(
      { alg: 'RS256', typ: 'JWT', kid: 'plant-key-1' },
      { ...validClaims, iss: 'https://evil.idp/realms/fake' },
      privateKey
    );
    assert.equal((await verifier.verifyJwt(wrongIss, { nowSec: now })).reason, 'invalid_issuer');

    // 7. Yanlış aud
    const wrongAud = signRs256Jwt(
      { alg: 'RS256', typ: 'JWT', kid: 'plant-key-1' },
      { ...validClaims, aud: 'other-service' },
      privateKey
    );
    assert.equal((await verifier.verifyJwt(wrongAud, { nowSec: now })).reason, 'invalid_audience');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Gateway AUTH_MODE=oidc: eksik/bozuk JWT 401 döner, X-Forwarded-User sahteciliğini yoksayar ve HITL aktörünü JWT\'ye bağlar', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'oidc-gw-1', use: 'sig', alg: 'RS256' };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahtml-oidc-gw-'));
  const jwksPath = path.join(tmpDir, 'jwks.json');
  await fs.writeFile(jwksPath, JSON.stringify({ keys: [jwk] }), 'utf8');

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
                    id: 'call_oidc_1',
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
                  baslik: 'OIDC Onaylı Güncelleme',
                  icerik: '104 numaralı fatura Ödendi olarak kaydedildi.',
                  kaynak: '#satis-tablosu'
                }
              })
            }
          }
        ]
      }
    ]);
  };

  const toolFetchImpl = async (_url, init) => {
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
    authMode: 'oidc',
    oidcJwksPath: jwksPath,
    oidcIssuer: 'https://sso.beartell.local',
    oidcAudience: 'ahtml-gateway',
    approvalSecret: 'oidc-test-hmac-secret',
    llmFetchImpl,
    toolFetchImpl
  });

  try {
    const now = Math.floor(Date.now() / 1000);
    const tokenOpA = signRs256Jwt(
      { alg: 'RS256', kid: 'oidc-gw-1' },
      {
        iss: 'https://sso.beartell.local',
        aud: 'ahtml-gateway',
        sub: 'op-a',
        preferred_username: 'muhendis.a@tupras.local',
        exp: now + 300
      },
      privateKey
    );
    const tokenOpB = signRs256Jwt(
      { alg: 'RS256', kid: 'oidc-gw-1' },
      {
        iss: 'https://sso.beartell.local',
        aud: 'ahtml-gateway',
        sub: 'op-b',
        preferred_username: 'muhendis.b@tupras.local',
        exp: now + 300
      },
      privateKey
    );

    // 1. Bearer token olmadan çağrı -> 401 Unauthorized
    const unauth = await invokeGatewayStreaming(gateway, {
      url: '/cproc/fatura-analiz',
      headers: { 'x-forwarded-user': 'spoofed-admin@evil.local' },
      body: { tx_id: 'tx_unauth', inputs: { soru: 'Özetle' }, context: {}, templates: ['ozet-karti'] }
    });
    assert.equal(unauth.statusCode, 401);

    // 2. Bozuk imzalı token -> 401 Unauthorized
    const badAuth = await invokeGatewayStreaming(gateway, {
      url: '/cproc/fatura-analiz',
      headers: { authorization: `Bearer ${tokenOpA.slice(0, -4)}XXXX` },
      body: { tx_id: 'tx_badauth', inputs: { soru: 'Özetle' }, context: {}, templates: ['ozet-karti'] }
    });
    assert.equal(badAuth.statusCode, 401);

    // 3. Mühendis A başlatır (spoofed X-Forwarded-User yoksayılır); Mühendis B onaylayamaz (403); Mühendis A onaylar (200)
    const decisions = {};
    const txRes = await invokeGatewayStreaming(gateway, {
      url: '/cproc/fatura-analiz',
      headers: {
        authorization: `Bearer ${tokenOpA}`,
        'x-forwarded-user': 'spoofed-header@evil.local'
      },
      body: {
        tx_id: 'tx_oidc_hitl',
        inputs: { soru: '104 numaralı faturayı Ödendi yap' },
        context: {},
        templates: ['ozet-karti']
      },
      onSseEvent: (ev, data) => {
        if (ev !== 'approval-required') return;
        void (async () => {
          // Eksik JWT ile karar -> 401
          decisions.noJwt = await invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            body: { call_id: data.call_id, decision: 'approve', approval_token: data.approval_token }
          });

          // Farklı operatör (Mühendis B) geçerli JWT ile onaylamaya çalışır -> 403
          decisions.wrongUser = await invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            headers: { authorization: `Bearer ${tokenOpB}` },
            body: { call_id: data.call_id, decision: 'approve', approval_token: data.approval_token }
          });

          // Doğru operatör (Mühendis A) geçerli JWT ile onaylar -> 200
          decisions.validUser = await invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            headers: { authorization: `Bearer ${tokenOpA}` },
            body: { call_id: data.call_id, decision: 'approve', approval_token: data.approval_token }
          });
        })();
      }
    });

    assert.equal(decisions.noJwt.statusCode, 401);
    assert.equal(decisions.wrongUser.statusCode, 403);
    assert.equal(decisions.validUser.statusCode, 200);
    assert.ok(txRes.rawBody.includes('event: commit'));

    const auditEntry = gateway.auditLog.recent(5).find(e => e.tx_id === 'tx_oidc_hitl');
    assert.equal(auditEntry.actor, 'muhendis.a@tupras.local');
    assert.equal(auditEntry.approvals[0].approved_by, 'muhendis.a@tupras.local');
    assert.equal(auditEntry.approvals[0].approval_verified, true);
  } finally {
    await gateway.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
