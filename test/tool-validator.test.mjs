// test/tool-validator.test.mjs — RFC-0001 v0.3 Araç Argümanı Ön-Doğrulama ve 1-Hop Onarım Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { validateToolArgs } from '../src/tool-validator.mjs';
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

test('validateToolArgs: required, type, enum, uzunluk, sayısal sınırlar ve additionalProperties kurallarını denetler', () => {
  const schema = {
    type: 'object',
    required: ['id', 'priority', 'count'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 2, maxLength: 10 },
      priority: { type: 'string', enum: ['P1', 'P2', 'P3'] },
      count: { type: 'integer', minimum: 1, maximum: 100 },
      dry_run: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'string' } }
    }
  };

  assert.deepEqual(
    validateToolArgs({ id: '104', priority: 'P1', count: 5, dry_run: true, tags: ['sap'] }, schema),
    { ok: true }
  );

  // Eksik zorunlu alan + yanlış enum + kesirli integer + yasak ek alan
  const bad = validateToolArgs(
    { id: '1', priority: 'P9', count: 1.5, extra: 'nope' },
    schema
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some(e => e.includes('args.id')));
  assert.ok(bad.errors.some(e => e.includes('args.priority')));
  assert.ok(bad.errors.some(e => e.includes('args.count')));
  assert.ok(bad.errors.some(e => e.includes('args.extra')));

  const missing = validateToolArgs({ id: '104' }, schema);
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some(e => e.includes('args.priority')));
  assert.ok(missing.errors.some(e => e.includes('args.count')));
});

test('Gateway 1-hop onarım: geçersiz araç argümanında dialog açmaz, hatayı LLM\'e besler ve onarılan çağrıyı onaylayıp commit eder', async () => {
  const llmRequests = [];
  let hop = 0;
  const llmFetchImpl = async (_url, init) => {
    const reqBody = JSON.parse(init.body);
    llmRequests.push(reqBody);
    hop++;

    // Hop 1: eksik zorunlu 'status' alanı -> doğrulamadan geçmemeli
    if (hop === 1) {
      return makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_bad_1',
                    type: 'function',
                    function: {
                      name: 'kayit_guncelle',
                      arguments: JSON.stringify({ id: '104' })
                    }
                  }
                ]
              }
            }
          ]
        }
      ]);
    }

    // Hop 2: onarılmış argümanlar
    if (hop === 2) {
      return makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_fixed_2',
                    type: 'function',
                    function: {
                      name: 'kayit_guncelle',
                      arguments: JSON.stringify({ id: '104', status: 'İşaretlendi' })
                    }
                  }
                ]
              }
            }
          ]
        }
      ]);
    }

    // Hop 3: nihai özet
    return makeSseResponse([
      {
        choices: [
          {
            delta: {
              content: JSON.stringify({
                template: 'ozet-karti',
                confidence: 'high',
                slots: {
                  baslik: 'Onarılan İşlem Tamam',
                  icerik: '104 numaralı fatura İşaretlendi durumuna güncellendi.',
                  kaynak: '#satis-tablosu'
                }
              })
            }
          }
        ]
      }
    ]);
  };

  let toolExecutionCount = 0;
  const toolFetchImpl = async (_url, init) => {
    toolExecutionCount++;
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true, record: body }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true,
    deferSchemaOnTools: false,
    approvalSecret: 'repair-test-secret',
    llmFetchImpl,
    toolFetchImpl
  });

  try {
    const approvalCallIds = [];
    const txRes = await invokeGatewayStreaming(gateway, {
      url: '/cproc/fatura-analiz',
      body: {
        tx_id: 'tx_repair_1',
        inputs: { soru: '104 numaralı faturayı İşaretlendi yap' },
        context: {},
        templates: ['ozet-karti']
      },
      onSseEvent: (ev, data) => {
        if (ev === 'approval-required') {
          approvalCallIds.push(data.call_id);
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

    assert.ok(txRes.rawBody.includes('event: commit'));
    // İlk geçersiz çağrı için ASLA approval-required açılmamalı
    assert.deepEqual(approvalCallIds, ['call_fixed_2']);
    assert.equal(toolExecutionCount, 1);

    // 2. LLM çağrısında role:'tool' içinde validation_errors geri beslenmiş olmalı
    const repairToolMsg = llmRequests[1].messages.find(
      m => m.role === 'tool' && m.tool_call_id === 'call_bad_1'
    );
    assert.ok(repairToolMsg, 'Doğrulama hatası LLM\'e role=tool mesajı olarak geri beslenmeli');
    const parsedErr = JSON.parse(repairToolMsg.content);
    assert.equal(parsedErr.ok, false);
    assert.ok(Array.isArray(parsedErr.validation_errors) && parsedErr.validation_errors.length > 0);
  } finally {
    await gateway.close();
  }
});

test('Gateway onarım sınırı: tüm hop\'larda geçersiz argüman gelirse araç yürütülmez ve rollback olur', async () => {
  const llmFetchImpl = async () =>
    makeSseResponse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_always_bad',
                  type: 'function',
                  function: {
                    name: 'kayit_guncelle',
                    arguments: JSON.stringify({ id: '104' }) // status hep eksik
                  }
                }
              ]
            }
          }
        ]
      }
    ]);

  let toolExecuted = false;
  const toolFetchImpl = async () => {
    toolExecuted = true;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const gateway = await createGatewayServer({
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true,
    deferSchemaOnTools: false,
    llmFetchImpl,
    toolFetchImpl
  });

  try {
    let approvalOpened = false;
    const txRes = await invokeGatewayStreaming(gateway, {
      url: '/cproc/fatura-analiz',
      body: {
        tx_id: 'tx_repair_fail',
        inputs: { soru: '104 numaralı faturayı güncelle' },
        context: {},
        templates: ['ozet-karti']
      },
      onSseEvent: ev => {
        if (ev === 'approval-required') approvalOpened = true;
      }
    });

    assert.equal(approvalOpened, false);
    assert.equal(toolExecuted, false);
    assert.ok(txRes.rawBody.includes('event: rollback'));
  } finally {
    await gateway.close();
  }
});
