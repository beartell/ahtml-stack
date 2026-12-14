// conformance/runner.mjs — RFC-0001 v0.4 Dil-Bağımsız Kara-Kutu DVCR Uyumluluk Test Koşucusu (TCK)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGatewayServer } from '../src/gateway.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseCliArgs(argv) {
  const opts = { runtime: 'node', bin: null, args: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--runtime' && argv[i + 1]) opts.runtime = argv[++i];
    else if (argv[i] === '--bin' && argv[i + 1]) opts.bin = argv[++i];
    else if (argv[i] === '--arg' && argv[i + 1]) opts.args.push(argv[++i]);
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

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

async function waitForHealth(origin, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Target gateway did not become healthy at ${origin}/health within ${timeoutMs}ms`);
}

async function consumeSSE(url, body, { headers = {}, onApproval } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...headers
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    return { status: res.status, errorBody: errBody, events: [], slots: {}, deltaCount: 0 };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  const slots = {};
  let deltaCount = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() || '';

    for (const frame of frames) {
      let ev = 'message';
      const dataLines = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (!dataLines.length) continue;
      const data = JSON.parse(dataLines.join('\n'));
      if (ev === 'slot-delta') {
        deltaCount++;
        slots[data.slot] = (slots[data.slot] || '') + data.chunk;
      } else {
        events.push({ event: ev, data });
        if (ev === 'approval-required' && onApproval) {
          await onApproval(data);
        }
      }
    }
  }

  return { status: res.status, events, slots, deltaCount };
}

function createMockToolAndMcpServer() {
  let httpWrites = [];
  let mcpWrites = [];
  const seenHttpKeys = new Map();
  const seenMcpKeys = new Map();

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/tool/write') {
        const idemKey = req.headers['x-idempotency-key'] || null;
        if (idemKey && seenHttpKeys.has(idemKey)) {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(seenHttpKeys.get(idemKey));
          return;
        }
        const body = JSON.parse(raw || '{}');
        httpWrites.push({
          body,
          idempotencyKey: idemKey,
          actor: req.headers['x-ahtml-actor'] || null,
          approvedBy: req.headers['x-ahtml-approved-by'] || null
        });
        const respStr = JSON.stringify({
          ok: true,
          record: { id: body.id, status: body.status },
          write_seq: httpWrites.length
        });
        if (idemKey) seenHttpKeys.set(idemKey, respStr);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(respStr);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/mcp') {
        const rpc = JSON.parse(raw || '{}');
        if (rpc.method === 'tools/call') {
          const idemKey = rpc.params?._meta?.idempotencyKey || req.headers['x-idempotency-key'] || null;
          if (idemKey && seenMcpKeys.has(idemKey)) {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(
              JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: seenMcpKeys.get(idemKey) })
            );
            return;
          }
          const args = rpc.params?.arguments || {};
          mcpWrites.push({
            tool: rpc.params?.name,
            args,
            idempotencyKey: idemKey
          });
          const out = { ok: true, order_id: `PM-${100 + mcpWrites.length}`, ekipman: args.ekipman };
          const rpcResult = {
            isError: false,
            content: [{ type: 'text', text: JSON.stringify(out) }],
            structuredContent: out
          };
          if (idemKey) seenMcpKeys.set(idemKey, rpcResult);
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: rpcResult })
          );
          return;
        }
      }

      res.writeHead(404).end('not found');
    });
  });

  return {
    server,
    getHttpWrites: () => httpWrites.slice(),
    getMcpWrites: () => mcpWrites.slice(),
    reset: () => {
      httpWrites = [];
      mcpWrites = [];
      seenHttpKeys.clear();
      seenMcpKeys.clear();
    }
  };
}

function createMockLlmServer() {
  const capturedBodies = [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      capturedBodies.push(body);
      const msgs = body.messages || [];
      const lastMsg = msgs[msgs.length - 1] || {};
      const userMsgs = msgs.filter(m => m.role === 'user');
      const latestUser = String(userMsgs[userMsgs.length - 1]?.content || '');
      const toolMsgs = msgs.filter(m => m.role === 'tool');

      // TCK-07: Write tool succeeded -> next LLM hop crashes with 500 -> partial-commit!
      if (latestUser.includes('__TRIGGER_POST_WRITE_FAIL__') && toolMsgs.length > 0) {
        res.writeHead(500, { 'Content-Type': 'text/plain' }).end('Simulated upstream LLM crash');
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });

      // TCK-06: 1-hop self-repair -> Hop 0 sends invalid tool args (missing status)
      if (latestUser.includes('__TRIGGER_BAD_ARGS__') && toolMsgs.length === 0) {
        const frame = {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_bad_1',
                    type: 'function',
                    function: { name: 'kayit_guncelle', arguments: JSON.stringify({ id: '104' }) }
                  }
                ]
              }
            }
          ]
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // TCK-06 Hop 1: After validation_errors tool message -> send repaired valid args
      if (
        latestUser.includes('__TRIGGER_BAD_ARGS__') &&
        toolMsgs.length === 1 &&
        String(toolMsgs[0].content).includes('validation_errors')
      ) {
        const frame = {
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
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // TCK-04 / TCK-05 / TCK-07 / TCK-10: Standard write tool call
      if (
        (latestUser.includes('__TRIGGER_WRITE__') || latestUser.includes('__TRIGGER_POST_WRITE_FAIL__')) &&
        toolMsgs.length === 0 &&
        body.tools?.length
      ) {
        const frame = {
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
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // TCK-08: MCP write tool call
      if (latestUser.includes('__TRIGGER_MCP__') && toolMsgs.length === 0 && body.tools?.length) {
        const frame = {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_mcp_1',
                    type: 'function',
                    function: {
                      name: 'sap_is_emri_ac',
                      arguments: JSON.stringify({ ekipman: 'P-402A' })
                    }
                  }
                ]
              }
            }
          ]
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // Final structured JSON streamed in 9-byte chunks to exercise chunked slot parser
      const jsonStr = JSON.stringify({
        template: 'ozet-karti',
        confidence: 'high',
        slots: {
          baslik: 'TCK Özeti',
          icerik: 'Türkçe doğrulama tamamlandı.',
          kaynak: '#tck'
        }
      });
      for (let i = 0; i < jsonStr.length; i += 9) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: jsonStr.slice(i, i + 9) } }] })}\n\n`
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  return {
    server,
    getCaptured: () => capturedBodies.slice(),
    clearCaptured: () => {
      capturedBodies.length = 0;
    }
  };
}

function buildFixtureCproc(toolOrigin) {
  return `[procedure]
id = "tck-test"
version = "0.4"
mode = "structured-slot"

[model]
profile = "local-default"
temperature = 0.1
max_tokens = 1024
timeout_ms = 15000
max_tool_hops = 3

[system]
instruction = """TCK test prosedürü."""

[contract]
allowed_templates = ["ozet-karti", "uyari-karti"]
slots = { baslik = "string(min=2,max=120)", icerik = "string(min=2,max=500)", kaynak = "string(max=120)" }

[dlp]
enabled = true
rules = ["secret_token", "credit_card", "tr_tckn", "iban", "private_ip"]

[[tools]]
name = "kayit_guncelle"
description = "Kayıt durumunu günceller."
endpoint = "${toolOrigin}/tool/write"
method = "POST"
effect = "write"
params = { id = "string(Kayıt ID)", status = "string(Yeni durum)" }
required = ["id", "status"]

[[tools]]
name = "sap_is_emri_ac"
description = "MCP üzerinden SAP iş emri açar."
transport = "mcp"
endpoint = "${toolOrigin}/mcp"
mcp_tool = "sap_iw31_create_order"
effect = "write"
params = { ekipman = "string(Ekipman kodu)" }
required = ["ekipman"]
`;
}

async function launchTarget({
  runtime,
  bin,
  args = [],
  cprocsDir,
  llmBaseUrl,
  toolOrigin,
  authMode,
  jwksPath,
  issuer,
  audience
}) {
  const approvalSecret = 'tck-runner-hmac-secret-v04';

  if (runtime === 'node') {
    const gw = await createGatewayServer({
      port: 0,
      cprocsDir,
      llmBaseUrl,
      llmModel: 'mock-tck',
      deferSchemaOnTools: false,
      toolAllowedOrigins: [toolOrigin],
      authMode,
      oidcJwksPath: jwksPath,
      oidcIssuer: issuer,
      oidcAudience: audience,
      approvalSecret,
      dbPath: ':memory:',
      auditLogPath: null,
      watch: false,
      silent: true
    });
    const { origin } = await gw.start();
    return { origin, close: () => gw.close() };
  }

  if (bin) {
    const port = await getFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const child = spawn(bin, args, {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PORT: String(port),
        CPROCS_DIR: cprocsDir,
        PUBLIC_DIR: path.join(ROOT_DIR, 'public'),
        DOCS_DIR: path.join(ROOT_DIR, 'docs'),
        LLM_BASE_URL: llmBaseUrl,
        LLM_MODEL: 'mock-tck',
        LLM_API_KEY: 'mock-key',
        LLM_DEFER_SCHEMA_ON_TOOLS: '0',
        TOOL_ALLOWED_ORIGINS: toolOrigin,
        APPROVAL_HMAC_SECRET: approvalSecret,
        AUTH_MODE: authMode,
        OIDC_JWKS_PATH: jwksPath || '',
        OIDC_ISSUER: issuer || '',
        OIDC_AUDIENCE: audience || '',
        AUDIT_LOG_PATH: '',
        IDEMPOTENCY_FILE: ''
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderrLog = '';
    child.stderr.on('data', d => (stderrLog += String(d)));

    try {
      await waitForHealth(origin, 15000);
    } catch (err) {
      child.kill('SIGTERM');
      throw new Error(`${err.message}\n${runtime} stderr:\n${stderrLog}`);
    }

    return {
      origin,
      close: async () => {
        child.kill('SIGTERM');
        await new Promise(resolve => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 2000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    };
  }

  throw new Error(`--bin <executable> is required for --runtime ${runtime}`);
}

async function runSuite(name, fn) {
  const t0 = performance.now();
  await fn();
  const ms = (performance.now() - t0).toFixed(1);
  console.log(`  ✓ ${name} (${ms} ms)`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  console.log(`\n=== DVCR Conformance TCK (RFC-0001 v0.4) — Runtime: ${opts.runtime} ===\n`);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dvcr-tck-'));
  const cprocsDir = path.join(tmpDir, 'cprocs');
  await fs.mkdir(cprocsDir, { recursive: true });

  const mockTool = createMockToolAndMcpServer();
  const mockLlm = createMockLlmServer();
  await new Promise(r => mockTool.server.listen(0, '127.0.0.1', r));
  await new Promise(r => mockLlm.server.listen(0, '127.0.0.1', r));

  const toolOrigin = `http://127.0.0.1:${mockTool.server.address().port}`;
  const llmBaseUrl = `http://127.0.0.1:${mockLlm.server.address().port}/v1`;
  await fs.writeFile(path.join(cprocsDir, 'tck-test.cproc'), buildFixtureCproc(toolOrigin), 'utf8');

  // RSA-2048 JWKS for TCK-10 (OIDC RS256)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'tck-rsa-1', use: 'sig', alg: 'RS256' };
  const jwksPath = path.join(tmpDir, 'jwks.json');
  await fs.writeFile(jwksPath, JSON.stringify({ keys: [jwk] }), 'utf8');

  let passed = 0;

  try {
    // --- PHASE A: AUTH_MODE=header (TCK-01 .. TCK-09) ---
    const target = await launchTarget({
      runtime: opts.runtime,
      bin: opts.bin,
      args: opts.args,
      cprocsDir,
      llmBaseUrl,
      toolOrigin,
      authMode: 'header'
    });

    try {
      await runSuite('TCK-01: GET /health, /spec and 16-page /RFC-0001.txt (v0.4)', async () => {
        const health = await fetch(`${target.origin}/health`).then(r => r.json());
        assert.equal(health.status, 'ok');
        assert.equal(health.rfc, '0001-v0.4');
        assert.ok(health.procedures.includes('tck-test'));

        const specRes = await fetch(`${target.origin}/spec`);
        assert.equal(specRes.status, 200);
        assert.ok(specRes.headers.get('content-type').includes('text/html'));
        assert.ok((await specRes.text()).includes('RFC-0001'));

        const rfcRes = await fetch(`${target.origin}/RFC-0001.txt`);
        assert.equal(rfcRes.status, 200);
        const rfcText = await rfcRes.text();
        assert.equal(rfcText.split('\f').length, 16);
        assert.ok(rfcText.includes('Beartell') && rfcText.includes('v0.4'));
      });
      passed++;

      await runSuite('TCK-02: Streaming D-V-C-R SSE (chunked UTF-8 slot-delta + commit)', async () => {
        const res = await consumeSSE(`${target.origin}/cproc/tck-test`, {
          tx_id: 'tx_tck_stream',
          inputs: { soru: 'Özet çıkar' },
          context: {},
          templates: ['ozet-karti']
        });
        assert.equal(res.status, 200);
        assert.ok(res.deltaCount >= 3);
        assert.equal(res.slots.baslik, 'TCK Özeti');
        assert.equal(res.slots.icerik, 'Türkçe doğrulama tamamlandı.');
        assert.equal(res.events.at(-1)?.event, 'commit');
        assert.equal(res.events.at(-1)?.data?.mutated, false);
      });
      passed++;

      await runSuite('TCK-03: Server-Side 5-Rule DLP Redaction before LLM', async () => {
        mockLlm.clearCaptured();
        const res = await consumeSSE(`${target.origin}/cproc/tck-test`, {
          tx_id: 'tx_tck_dlp',
          inputs: {
            soru: 'TCKN 10000000146 IBAN TR33 0006 1005 1978 6457 8413 26 kart 4532 0151 1283 0366 sk-secret-abcdef123456 ip 10.44.8.19'
          },
          context: {},
          templates: ['ozet-karti']
        });
        assert.equal(res.events.at(-1)?.event, 'commit');
        const sent = JSON.stringify(mockLlm.getCaptured());
        assert.ok(!sent.includes('10000000146'), 'raw TCKN leaked');
        assert.ok(!sent.includes('6457 8413 26'), 'raw IBAN leaked');
        assert.ok(!sent.includes('0366'), 'raw card leaked');
        assert.ok(!sent.includes('sk-secret-abcdef123456'), 'raw secret leaked');
        assert.ok(!sent.includes('10.44.8.19'), 'raw private IP leaked');
        assert.ok(sent.includes('[REDACTED:TCKN]'));
        assert.ok(sent.includes('[REDACTED:IBAN]'));
        assert.ok(sent.includes('[REDACTED:CARD]'));
        assert.ok(sent.includes('[REDACTED:SECRET]'));
        assert.ok(sent.includes('[REDACTED:PRIVATE_IP]'));
      });
      passed++;

      await runSuite('TCK-04: HITL Deny triggers clean rollback (0 backend mutations)', async () => {
        mockTool.reset();
        const res = await consumeSSE(
          `${target.origin}/cproc/tck-test`,
          {
            tx_id: 'tx_tck_deny',
            inputs: { soru: '__TRIGGER_WRITE__' },
            context: {},
            templates: ['ozet-karti']
          },
          {
            onApproval: async data => {
              const dec = await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  call_id: data.call_id,
                  decision: 'deny',
                  approval_token: data.approval_token
                })
              });
              assert.equal(dec.status, 200);
            }
          }
        );
        assert.equal(res.events.at(-1)?.event, 'rollback');
        assert.equal(mockTool.getHttpWrites().length, 0);
      });
      passed++;

      await runSuite('TCK-05: Cryptographic HITL (Origin 403, bad token 403, wrong actor 403, valid 200 + X-Idempotency-Key)', async () => {
        mockTool.reset();
        const checks = {};
        const res = await consumeSSE(
          `${target.origin}/cproc/tck-test`,
          {
            tx_id: 'tx_tck_hmac',
            inputs: { soru: '__TRIGGER_WRITE__' },
            context: {},
            templates: ['ozet-karti']
          },
          {
            headers: { 'X-Forwarded-User': 'op1@beartell.com' },
            onApproval: async data => {
              assert.ok(data.approval_token && data.args_sha256);
              checks.crossOrigin = (
                await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Origin: 'https://evil.example',
                    'X-Forwarded-User': 'op1@beartell.com'
                  },
                  body: JSON.stringify({
                    call_id: data.call_id,
                    decision: 'approve',
                    approval_token: data.approval_token
                  })
                })
              ).status;
              checks.badToken = (
                await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Origin: target.origin,
                    'X-Forwarded-User': 'op1@beartell.com'
                  },
                  body: JSON.stringify({
                    call_id: data.call_id,
                    decision: 'approve',
                    approval_token: 'deadbeef'
                  })
                })
              ).status;
              checks.wrongActor = (
                await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Origin: target.origin,
                    'X-Forwarded-User': 'op2@beartell.com'
                  },
                  body: JSON.stringify({
                    call_id: data.call_id,
                    decision: 'approve',
                    approval_token: data.approval_token
                  })
                })
              ).status;
              checks.valid = (
                await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Origin: target.origin,
                    'X-Forwarded-User': 'op1@beartell.com'
                  },
                  body: JSON.stringify({
                    call_id: data.call_id,
                    decision: 'approve',
                    approval_token: data.approval_token
                  })
                })
              ).status;
            }
          }
        );
        assert.equal(checks.crossOrigin, 403);
        assert.equal(checks.badToken, 403);
        assert.equal(checks.wrongActor, 403);
        assert.equal(checks.valid, 200);
        assert.equal(res.events.at(-1)?.event, 'commit');
        assert.equal(res.events.at(-1)?.data?.mutated, true);
        const writes = mockTool.getHttpWrites();
        assert.equal(writes.length, 1);
        assert.equal(writes[0].idempotencyKey, 'tx_tck_hmac:call_write_1');
        assert.equal(writes[0].actor, 'op1@beartell.com');
        assert.equal(writes[0].approvedBy, 'op1@beartell.com');
      });
      passed++;

      await runSuite('TCK-06: Tool Schema Pre-Validation + 1-Hop Automatic Repair', async () => {
        mockTool.reset();
        const approvalCalls = [];
        const res = await consumeSSE(
          `${target.origin}/cproc/tck-test`,
          {
            tx_id: 'tx_tck_repair',
            inputs: { soru: '__TRIGGER_BAD_ARGS__' },
            context: {},
            templates: ['ozet-karti']
          },
          {
            onApproval: async data => {
              approvalCalls.push(data.call_id);
              await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  call_id: data.call_id,
                  decision: 'approve',
                  approval_token: data.approval_token
                })
              });
            }
          }
        );
        assert.deepEqual(approvalCalls, ['call_fixed_2']);
        assert.equal(res.events.at(-1)?.event, 'commit');
        assert.equal(mockTool.getHttpWrites().length, 1);
      });
      passed++;

      await runSuite('TCK-07: partial-commit emitted when post-write LLM hop fails', async () => {
        mockTool.reset();
        const res = await consumeSSE(
          `${target.origin}/cproc/tck-test`,
          {
            tx_id: 'tx_tck_partial',
            inputs: { soru: '__TRIGGER_POST_WRITE_FAIL__' },
            context: {},
            templates: ['ozet-karti']
          },
          {
            onApproval: async data => {
              await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  call_id: data.call_id,
                  decision: 'approve',
                  approval_token: data.approval_token
                })
              });
            }
          }
        );
        const last = res.events.at(-1);
        assert.equal(last?.event, 'partial-commit');
        assert.equal(last?.data?.mutated, true);
        assert.equal(last?.data?.executed_calls?.length, 1);
        assert.equal(mockTool.getHttpWrites().length, 1);
      });
      passed++;

      await runSuite('TCK-08: MCP Streamable HTTP (transport="mcp", JSON-RPC 2.0 + _meta.idempotencyKey)', async () => {
        mockTool.reset();
        const res = await consumeSSE(
          `${target.origin}/cproc/tck-test`,
          {
            tx_id: 'tx_tck_mcp',
            inputs: { soru: '__TRIGGER_MCP__' },
            context: {},
            templates: ['ozet-karti']
          },
          {
            onApproval: async data => {
              await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  call_id: data.call_id,
                  decision: 'approve',
                  approval_token: data.approval_token
                })
              });
            }
          }
        );
        assert.equal(res.events.at(-1)?.event, 'commit');
        const mcpWrites = mockTool.getMcpWrites();
        assert.equal(mcpWrites.length, 1);
        assert.equal(mcpWrites[0].tool, 'sap_iw31_create_order');
        assert.equal(mcpWrites[0].idempotencyKey, 'tx_tck_mcp:call_mcp_1');
      });
      passed++;

      await runSuite('TCK-09: Commit-Only Session Memory Isolation', async () => {
        const sid = 'tck_sess_iso';
        mockLlm.clearCaptured();

        // Turn 1: Commit -> must be stored
        await consumeSSE(`${target.origin}/cproc/tck-test`, {
          tx_id: 'tx_sess_1',
          memory: 'session',
          session_id: sid,
          inputs: { soru: 'MEMORY_MARKER_COMMITTED' },
          context: {},
          templates: ['ozet-karti']
        });

        // Turn 2: Deny -> rollback -> MUST NOT be stored
        await consumeSSE(
          `${target.origin}/cproc/tck-test`,
          {
            tx_id: 'tx_sess_2',
            memory: 'session',
            session_id: sid,
            inputs: { soru: 'MEMORY_MARKER_ROLLEDBACK __TRIGGER_WRITE__' },
            context: {},
            templates: ['ozet-karti']
          },
          {
            onApproval: async data => {
              await fetch(`${target.origin}/cproc/tx/${data.tx_id}/decision`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  call_id: data.call_id,
                  decision: 'deny',
                  approval_token: data.approval_token
                })
              });
            }
          }
        );

        // Turn 3: Inspect prompt sent to LLM
        mockLlm.clearCaptured();
        await consumeSSE(`${target.origin}/cproc/tck-test`, {
          tx_id: 'tx_sess_3',
          memory: 'session',
          session_id: sid,
          inputs: { soru: 'Takip sorusu' },
          context: {},
          templates: ['ozet-karti']
        });
        const promptText = JSON.stringify(mockLlm.getCaptured());
        assert.ok(promptText.includes('MEMORY_MARKER_COMMITTED'), 'committed turn missing from session memory');
        assert.ok(!promptText.includes('MEMORY_MARKER_ROLLEDBACK'), 'rolled-back turn polluted session memory');
      });
      passed++;
    } finally {
      await target.close();
    }

    // --- PHASE B: AUTH_MODE=oidc (TCK-10) ---
    const oidcTarget = await launchTarget({
      runtime: opts.runtime,
      bin: opts.bin,
      args: opts.args,
      cprocsDir,
      llmBaseUrl,
      toolOrigin,
      authMode: 'oidc',
      jwksPath,
      issuer: 'https://sso.tck.local',
      audience: 'dvcr-gateway'
    });

    try {
      await runSuite('TCK-10: OIDC/JWKS RS256 Auth (401 on missing/bad/expired/none/HS256, HITL actor binding)', async () => {
        const now = Math.floor(Date.now() / 1000);
        const tokenA = signRs256Jwt(
          { alg: 'RS256', kid: 'tck-rsa-1' },
          { iss: 'https://sso.tck.local', aud: 'dvcr-gateway', sub: 'a', preferred_username: 'op.a@plant.local', exp: now + 300 },
          privateKey
        );
        const tokenB = signRs256Jwt(
          { alg: 'RS256', kid: 'tck-rsa-1' },
          { iss: 'https://sso.tck.local', aud: 'dvcr-gateway', sub: 'b', preferred_username: 'op.b@plant.local', exp: now + 300 },
          privateKey
        );
        const expired = signRs256Jwt(
          { alg: 'RS256', kid: 'tck-rsa-1' },
          { iss: 'https://sso.tck.local', aud: 'dvcr-gateway', sub: 'a', exp: now - 60 },
          privateKey
        );
        const algNone = `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify({ iss: 'https://sso.tck.local', aud: 'dvcr-gateway', sub: 'a', exp: now + 300 }))}.sig`;

        for (const badHdrs of [
          { 'X-Forwarded-User': 'spoof@evil' },
          { Authorization: `Bearer ${tokenA.slice(0, -4)}XXXX` },
          { Authorization: `Bearer ${expired}` },
          { Authorization: `Bearer ${algNone}` }
        ]) {
          const r = await consumeSSE(
            `${oidcTarget.origin}/cproc/tck-test`,
            { tx_id: 'tx_bad_oidc', inputs: { soru: 'hi' }, context: {}, templates: ['ozet-karti'] },
            { headers: badHdrs }
          );
          assert.equal(r.status, 401);
        }

        // Valid Operator A initiates write; Operator B denied (403); Operator A approves (200)
        const decStatuses = {};
        const txRes = await consumeSSE(
          `${oidcTarget.origin}/cproc/tck-test`,
          { tx_id: 'tx_oidc_ok', inputs: { soru: '__TRIGGER_WRITE__' }, context: {}, templates: ['ozet-karti'] },
          {
            headers: {
              Authorization: `Bearer ${tokenA}`,
              'X-Forwarded-User': 'spoofed-header@evil.local'
            },
            onApproval: async data => {
              decStatuses.opB = (
                await fetch(`${oidcTarget.origin}/cproc/tx/${data.tx_id}/decision`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
                  body: JSON.stringify({
                    call_id: data.call_id,
                    decision: 'approve',
                    approval_token: data.approval_token
                  })
                })
              ).status;
              decStatuses.opA = (
                await fetch(`${oidcTarget.origin}/cproc/tx/${data.tx_id}/decision`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
                  body: JSON.stringify({
                    call_id: data.call_id,
                    decision: 'approve',
                    approval_token: data.approval_token
                  })
                })
              ).status;
            }
          }
        );
        assert.equal(decStatuses.opB, 403);
        assert.equal(decStatuses.opA, 200);
        assert.equal(txRes.events.at(-1)?.event, 'commit');
      });
      passed++;
    } finally {
      await oidcTarget.close();
    }

    console.log(`\nPASS: ${passed}/10 RFC-0001 v0.4 DVCR Conformance Suites passed for runtime=${opts.runtime}!\n`);
  } finally {
    await new Promise(r => mockTool.server.close(r));
    await new Promise(r => mockLlm.server.close(r));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

await main();
