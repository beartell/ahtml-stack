// test/mcp-client.test.mjs — Sıfır bağımlılıklı MCP Streamable HTTP istemci & işleyici testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeMcpTool, listMcpTools, createReferenceMcpHandler } from '../src/mcp-client.mjs';
import { loadProcedureFile, validateProcedure } from '../src/cproc-loader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CPROCS_DIR = path.resolve(__dirname, '..', 'cprocs');

test('executeMcpTool JSON-RPC 2.0 tools/call gönderir ve referans MCP işleyicisiyle uçtan uca çalışır', async () => {
  const handler = createReferenceMcpHandler({
    serverName: 'test-mcp',
    tools: [
      {
        name: 'sap_iw31_create_order',
        description: 'IW31 iş emri açar',
        effect: 'write',
        execute: async args => ({ ok: true, order_id: 'PM-9001', received: args })
      }
    ]
  });

  const fakeFetch = async (_url, init) => {
    const rpcReq = JSON.parse(init.body);
    const rpcRes = await handler(rpcReq);
    return new Response(JSON.stringify(rpcRes), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const tools = await listMcpTools('/internal/mcp', { fetchImpl: fakeFetch });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'sap_iw31_create_order');
  assert.equal(tools[0].annotations.readOnlyHint, false);

  const out = await executeMcpTool(
    { name: 'sap_is_emri_ac', transport: 'mcp', endpoint: '/internal/mcp', mcp_tool: 'sap_iw31_create_order' },
    { ekipman: 'P-204A', oncelik: 'Kritik' },
    { fetchImpl: fakeFetch }
  );

  assert.equal(out.ok, true);
  assert.equal(out.order_id, 'PM-9001');
  assert.deepEqual(out.received, { ekipman: 'P-204A', oncelik: 'Kritik' });
  assert.equal(out._meta.transport, 'mcp');
  assert.equal(out._meta.mcp_tool, 'sap_iw31_create_order');
});

test('executeMcpTool text/event-stream (SSE) sarılı MCP JSON-RPC yanıtını çözer', async () => {
  const sseBody =
    'event: message\n' +
    'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"ok\\":true,\\"count\\":3}"}]}}\n\n';

  const fakeFetch = async () =>
    new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

  const out = await executeMcpTool(
    { name: 'okuma', transport: 'mcp', endpoint: '/internal/mcp', mcp_tool: 'read_items' },
    {},
    { fetchImpl: fakeFetch }
  );

  assert.equal(out.ok, true);
  assert.equal(out.count, 3);
  assert.equal(out._meta.transport, 'mcp');
});

test('MCP istemcisi SSRF izinli olmayan kökenleri ve araç hatalarını engeller', async () => {
  let called = false;
  const fakeFetch = async () => {
    called = true;
    return new Response('{}', { status: 200 });
  };

  await assert.rejects(
    () =>
      executeMcpTool(
        { name: 'bad_mcp', transport: 'mcp', endpoint: 'http://169.254.169.254/mcp' },
        {},
        { baseOrigin: 'http://127.0.0.1:3000', fetchImpl: fakeFetch }
      ),
    /SSRF engellendi/
  );
  assert.equal(called, false);

  const errFetch = async () =>
    new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Yetkisiz SAP rolü' }] } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  await assert.rejects(
    () =>
      executeMcpTool(
        { name: 'sap_write', transport: 'mcp', endpoint: '/internal/mcp' },
        {},
        { fetchImpl: errFetch }
      ),
    /MCP araç uygulama hatası.*Yetkisiz SAP rolü/
  );
});

test('cproc-loader transport="mcp" ve mcp_tool alanlarını doğrular, geçersiz transport reddeder', async () => {
  const sapProc = await loadProcedureFile(path.join(CPROCS_DIR, 'sap-bakim.cproc'));
  assert.equal(sapProc.tools[0].transport, 'mcp');
  assert.equal(sapProc.tools[0].mcp_tool, 'poleposition_telemetry_read');
  assert.equal(sapProc.tools[1].transport, 'mcp');
  assert.equal(sapProc.tools[1].mcp_tool, 'sap_iw31_create_order');
  assert.equal(sapProc.tools[1].effect, 'write');

  assert.throws(
    () =>
      validateProcedure({
        procedure: { id: 'bad-transport' },
        model: { max_tokens: 512, timeout_ms: 10000, max_tool_hops: 2 },
        system: { instruction: 'Test' },
        contract: { allowed_templates: ['kart'], slots: { baslik: 'string' } },
        tools: [
          { name: 't1', description: 'd', endpoint: '/x', effect: 'read', transport: 'grpc' }
        ]
      }),
    /desteklenmeyen transport/
  );
});
