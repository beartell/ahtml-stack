// test/partial-commit.test.mjs — RFC-0001 v0.3 partial-commit Semantiği ve X-Idempotency-Key Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createGatewayServer } from '../src/gateway.mjs';
import { createReferenceMcpHandler } from '../src/mcp-client.mjs';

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

test('partial-commit: yazma aracı yürütüldükten sonra LLM özet adımı çökerse rollback değil partial-commit yayınlanır', async () => {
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
                    id: 'call_write_1',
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
    // Hop 2: yazma sonrası LLM 500 hatası döndürüyor
    return new Response('Upstream LLM timeout', { status: 500 });
  };

  let gateway;
  const toolFetchImpl = async (url, init) => {
    const parsedUrl = new URL(url);
    const res = await invokeGatewayStreaming(gateway, {
      method: init.method || 'POST',
      url: parsedUrl.pathname + parsedUrl.search,
      headers: Object.fromEntries(
        Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
      ),
      body: init.body
    });
    return new Response(res.rawBody, {
      status: res.statusCode,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true,
    deferSchemaOnTools: false,
    approvalSecret: 'partial-commit-secret',
    llmFetchImpl,
    toolFetchImpl
  });

  try {
    const seenEvents = [];
    await invokeGatewayStreaming(gateway, {
      url: '/cproc/fatura-analiz',
      body: {
        tx_id: 'tx_partial_1',
        inputs: { soru: '104 numaralı faturayı Ödendi yap' },
        context: {},
        templates: ['ozet-karti']
      },
      onSseEvent: (ev, data) => {
        seenEvents.push({ ev, data });
        if (ev === 'approval-required') {
          void invokeGatewayStreaming(gateway, {
            url: `/cproc/tx/${data.tx_id}/decision`,
            body: {
              call_id: data.call_id,
              decision: 'approve',
              approval_token: data.approval_token
            }
          });
        }
      }
    });

    // Gerçek SQLite kaydı güncellenmiş olmalı
    assert.equal(gateway.recordStore.get('104')?.durum, 'Ödendi');

    // SSE olayı rollback DEĞİL, partial-commit olmalı
    const partialEvent = seenEvents.find(e => e.ev === 'partial-commit');
    const rollbackEvent = seenEvents.find(e => e.ev === 'rollback');
    assert.equal(rollbackEvent, undefined, 'Yazma aracı başarıyla işlendikten sonra rollback yayınlanmamalı');
    assert.ok(partialEvent, 'partial-commit olayı yayınlanmalı');
    assert.equal(partialEvent.data.mutated, true);
    assert.equal(partialEvent.data.executed_calls.length, 1);
    assert.equal(partialEvent.data.executed_calls[0].idempotency_key, 'tx_partial_1:call_write_1');

    const auditEntry = gateway.auditLog.recent(5).find(e => e.tx_id === 'tx_partial_1');
    assert.equal(auditEntry.outcome, 'partial-commit');
    assert.equal(auditEntry.executed_calls.length, 1);
  } finally {
    await gateway.close();
  }
});

test('HTTP X-Idempotency-Key: aynı anahtarla iki kez gelen SAP POST çağrısı tek kayıt oluşturur', async () => {
  const gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true
  });

  try {
    const beforeCount = gateway.showcaseStores.sap.list().length;
    const payload = {
      ekipman: 'P-402A',
      islem_tipi: 'IW31 Acil İş Emri',
      oncelik: 'Kritik',
      aciklama: 'Pompa titreşim alarmı kontrolü'
    };

    const first = await invokeGatewayStreaming(gateway, {
      method: 'POST',
      url: '/internal/sap/orders',
      headers: {
        'content-type': 'application/json',
        'x-idempotency-key': 'tx_sap_idem:call_1'
      },
      body: payload
    });
    const second = await invokeGatewayStreaming(gateway, {
      method: 'POST',
      url: '/internal/sap/orders',
      headers: {
        'content-type': 'application/json',
        'x-idempotency-key': 'tx_sap_idem:call_1'
      },
      body: payload
    });

    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.deepEqual(JSON.parse(second.rawBody), JSON.parse(first.rawBody));
    assert.equal(
      gateway.showcaseStores.sap.list().length,
      beforeCount + 1,
      'Aynı X-Idempotency-Key ikinci kez yeni satır eklememeli'
    );
  } finally {
    await gateway.close();
  }
});

test('MCP _meta.idempotencyKey: aynı anahtarla iki kez çağrılan write aracı tek kez çalışır', async () => {
  let execCount = 0;
  const mcpHandler = createReferenceMcpHandler({
    tools: [
      {
        name: 'create_sap_order',
        description: 'SAP iş emri oluşturur',
        inputSchema: { type: 'object', properties: { equipment: { type: 'string' } } },
        execute: async args => {
          execCount++;
          return { ok: true, order_id: `PM-${execCount}`, equipment: args.equipment };
        }
      }
    ]
  });

  const rpcReq = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'create_sap_order',
      arguments: { equipment: 'P-402A' },
      _meta: { idempotencyKey: 'tx_mcp_1:call_9' }
    }
  };

  const first = await mcpHandler(rpcReq);
  const second = await mcpHandler({ ...rpcReq, id: 2 });

  assert.equal(execCount, 1, 'Aynı idempotencyKey ile ikinci MCP çağrısı aracı tekrar yürütmemeli');
  assert.deepEqual(second.result, first.result);
});
