// test/idempotency-sqlite.test.mjs — RFC-0001 v0.4 SQLite Kalıcı idempotency_keys Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { openDatabase, createIdempotencyStore } from '../src/sqlite-db.mjs';
import { executeHttpTool } from '../src/tool-executor.mjs';
import { createGatewayServer } from '../src/gateway.mjs';

async function invokeGateway(gateway, { method = 'POST', url, headers = {}, body }) {
  const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : '';
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:3000', ...headers };

  let statusCode = 200;
  let rawBody = '';

  await new Promise(resolve => {
    const res = {
      writeHead(code) {
        statusCode = code;
        return res;
      },
      setHeader() {},
      write(chunk) {
        rawBody += String(chunk);
        return true;
      },
      end(chunk) {
        if (chunk) rawBody += String(chunk);
        resolve();
      }
    };
    gateway.handleHttpRequest(req, res).catch(() => resolve());
  });

  return { statusCode, rawBody };
}

test('SQLite idempotency_keys: süreç/DB yeniden başlatıldıktan sonra aynı X-Idempotency-Key HTTP ve MCP çift kaydını engeller', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahtml-idem-'));
  const dbPath = path.join(tmpDir, 'pilot.db');

  try {
    // 1. Oturum (Süreç 1): HTTP POST ve MCP tools/call yazma işlemleri
    const gw1 = await createGatewayServer({
      dbPath,
      auditLogPath: null,
      watch: false,
      silent: true
    });

    const sapBefore = gw1.showcaseStores.sap.list().length;
    const httpPayload = {
      ekipman: 'K-201B Kompresör',
      islem_tipi: 'IW31 Acil İş Emri',
      oncelik: 'Kritik',
      aciklama: 'Rulman sıcaklığı 94C'
    };

    const httpFirst = await invokeGateway(gw1, {
      url: '/internal/sap/orders',
      headers: {
        'content-type': 'application/json',
        'x-idempotency-key': 'tx_restart_http:call_1'
      },
      body: httpPayload
    });
    assert.equal(httpFirst.statusCode, 200);

    const mcpRpc = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'sap_iw31_create_order',
        arguments: {
          ekipman: 'P-405A Pompa',
          islem_tipi: 'IW31 Acil İş Emri',
          oncelik: 'Yüksek',
          aciklama: 'Kavitasyon alarmı'
        },
        _meta: { idempotencyKey: 'tx_restart_mcp:call_2' }
      }
    };

    const mcpFirst = await invokeGateway(gw1, {
      url: '/internal/mcp',
      headers: { 'content-type': 'application/json' },
      body: mcpRpc
    });
    assert.equal(mcpFirst.statusCode, 200);
    assert.equal(gw1.showcaseStores.sap.list().length, sapBefore + 2);

    // Gateway 1 ve SQLite bağlantısını tamamen kapat (süreç yeniden başlatma simülasyonu)
    await gw1.close();

    // 2. Oturum (Süreç 2): Aynı SQLite dosyasıyla yeni gateway başlat
    const gw2 = await createGatewayServer({
      dbPath,
      auditLogPath: null,
      watch: false,
      silent: true
    });

    try {
      // Aynı HTTP X-Idempotency-Key tekrar gönderilir -> yeni satır AÇILMAMALI
      const httpReplay = await invokeGateway(gw2, {
        url: '/internal/sap/orders',
        headers: {
          'content-type': 'application/json',
          'x-idempotency-key': 'tx_restart_http:call_1'
        },
        body: httpPayload
      });
      assert.equal(httpReplay.statusCode, 200);
      assert.deepEqual(JSON.parse(httpReplay.rawBody), JSON.parse(httpFirst.rawBody));

      // Aynı MCP _meta.idempotencyKey tekrar gönderilir -> yeni satır AÇILMAMALI
      const mcpReplay = await invokeGateway(gw2, {
        url: '/internal/mcp',
        headers: { 'content-type': 'application/json' },
        body: { ...mcpRpc, id: 2 }
      });
      assert.equal(mcpReplay.statusCode, 200);
      assert.deepEqual(JSON.parse(mcpReplay.rawBody).result, JSON.parse(mcpFirst.rawBody).result);

      assert.equal(
        gw2.showcaseStores.sap.list().length,
        sapBefore + 2,
        'Süreç yeniden başladıktan sonra aynı idempotency anahtarları yeni kayıt açmamalı'
      );
    } finally {
      await gw2.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createIdempotencyStore: 24 saatlik TTL aşımında eski anahtarları temizler ve executeHttpTool replay döner', async () => {
  const db = openDatabase(':memory:');
  try {
    const store = createIdempotencyStore(db, { ttlMs: 10_000 });
    const t0 = 1_700_000_000_000;
    store.set('k_old', 'sap_create_order', { ok: true, id: 'PM-1' }, t0);
    store.set('k_fresh', 'sap_create_order', { ok: true, id: 'PM-2' }, t0 + 8_000);

    const pruned = store.pruneExpired(t0 + 12_000);
    assert.equal(pruned, 1);
    assert.equal(store.get('k_old', t0 + 12_000), null);
    assert.deepEqual(store.get('k_fresh', t0 + 12_000)?.response, { ok: true, id: 'PM-2' });

    // executeHttpTool kalıcı idempotencyStore ile ikinci çağrıda harici fetch yapmamalı
    let fetchCalls = 0;
    const mockFetch = async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ ok: true, created: 'PM-99' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    const tool = { name: 'sap_create', effect: 'write', method: 'POST', endpoint: '/internal/sap/orders' };

    const r1 = await executeHttpTool(tool, { ekipman: 'P-1' }, {
      idempotencyKey: 'tx_http_tool:1',
      idempotencyStore: store,
      fetchImpl: mockFetch
    });
    const r2 = await executeHttpTool(tool, { ekipman: 'P-1' }, {
      idempotencyKey: 'tx_http_tool:1',
      idempotencyStore: store,
      fetchImpl: mockFetch
    });

    assert.equal(fetchCalls, 1);
    assert.equal(r1.created, 'PM-99');
    assert.equal(r2.created, 'PM-99');
    assert.equal(r2._meta.idempotent_replay, true);
  } finally {
    db.close();
  }
});
