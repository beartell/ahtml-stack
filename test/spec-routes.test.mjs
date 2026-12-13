// test/spec-routes.test.mjs — RFC-0001 v0.4 /spec ve /RFC-0001.txt Rota Doğrulama Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createGatewayServer } from '../src/gateway.mjs';

async function invokeGet(gateway, url) {
  const req = Readable.from([]);
  req.method = 'GET';
  req.url = url;
  req.headers = { host: '127.0.0.1:3000' };

  let statusCode = 200;
  let headers = {};
  const chunks = [];

  await new Promise(resolve => {
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
        return res;
      },
      setHeader(k, v) {
        headers[k.toLowerCase()] = v;
      },
      write(chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return true;
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        resolve();
      }
    };
    gateway.handleHttpRequest(req, res).catch(() => resolve());
  });

  return { statusCode, headers, body: Buffer.concat(chunks).toString('utf8') };
}

test('GET /spec: public/spec.html dosyasını text/html; charset=utf-8 olarak sunar', async () => {
  const gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true
  });

  try {
    const res = await invokeGet(gateway, '/spec');
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.ok(res.body.includes('RFC-0001'));
    assert.ok(res.body.includes('Beartell'));
  } finally {
    await gateway.close();
  }
});

test('GET /RFC-0001.txt: 16 sayfalık \\f ayırıcılı Beartell RFC-0001 v0.4 metnini text/plain olarak sunar', async () => {
  const gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true
  });

  try {
    const res = await invokeGet(gateway, '/RFC-0001.txt');
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
    assert.ok(res.body.includes('Beartell'));
    assert.ok(res.body.includes('v0.4'));
    assert.ok(res.body.includes('[Page 1]'));
    assert.ok(res.body.includes('[Page 16]'));

    const pages = res.body.split('\f');
    assert.equal(pages.length, 16, 'RFC-0001.txt tam 16 sayfa (15 \\f ayırıcı) içermelidir');
  } finally {
    await gateway.close();
  }
});
