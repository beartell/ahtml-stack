// benchmarks/react-control/server.mjs — Eşdeğer Minimal React + Express + SQLite Kontrol Sunucusu
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SEED_INVOICES = [
  { id: '101', musteri: 'Anadolu Lojistik', tutar: 18500, durum: 'Ödendi', ic_not: 'GİZLİ-KOD-99' },
  { id: '104', musteri: 'Kuzey Enerji', tutar: 42000, durum: 'Gecikmiş', ic_not: 'ÖZEL-İSKONTO' },
  { id: '109', musteri: 'Başkent Makina', tutar: 12750, durum: 'Gecikmiş', ic_not: 'ARAMA-BEKLENİYOR' }
];

function createInvoiceDb(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      musteri TEXT NOT NULL,
      tutar INTEGER NOT NULL,
      durum TEXT NOT NULL,
      ic_not TEXT NOT NULL
    )
  `);

  function reset() {
    db.exec('DELETE FROM invoices');
    const stmt = db.prepare(
      'INSERT INTO invoices (id, musteri, tutar, durum, ic_not) VALUES (?, ?, ?, ?, ?)'
    );
    for (const r of SEED_INVOICES) {
      stmt.run(r.id, r.musteri, r.tutar, r.durum, r.ic_not);
    }
  }

  if (Number(db.prepare('SELECT COUNT(*) AS cnt FROM invoices').get().cnt) === 0) {
    reset();
  }

  return {
    db,
    list: () => db.prepare('SELECT id, musteri, tutar, durum, ic_not FROM invoices ORDER BY id').all(),
    get: id => db.prepare('SELECT id, musteri, tutar, durum FROM invoices WHERE id = ?').get(String(id)),
    updateStatus(id, status) {
      const existing = db.prepare('SELECT id, durum FROM invoices WHERE id = ?').get(String(id));
      if (!existing) return { ok: false, error: 'Kayıt bulunamadı' };
      db.prepare('UPDATE invoices SET durum = ? WHERE id = ?').run(String(status), String(id));
      return {
        ok: true,
        record: db.prepare('SELECT id, musteri, tutar, durum FROM invoices WHERE id = ?').get(String(id))
      };
    },
    reset,
    close: () => db.close()
  };
}

function sendSSE(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function consumeLlmStream(llmBaseUrl, llmModel, messages, tools, onContentChunk, signal) {
  const res = await fetch(`${llmBaseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: llmModel,
      stream: true,
      messages,
      ...(tools?.length ? { tools } : {})
    }),
    signal
  });
  if (!res.ok || !res.body) throw new Error(`LLM HTTP ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  const toolCallsByIdx = new Map();

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      const frame = JSON.parse(payload);
      const delta = frame.choices?.[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        content += delta.content;
        if (onContentChunk) onContentChunk(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolCallsByIdx.has(idx)) {
            toolCallsByIdx.set(idx, {
              id: tc.id || `call_${idx}`,
              type: 'function',
              function: { name: '', arguments: '' }
            });
          }
          const cur = toolCallsByIdx.get(idx);
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        }
      }
    }
  }

  return {
    role: 'assistant',
    content: content || null,
    tool_calls: Array.from(toolCallsByIdx.values())
  };
}

export function createReactControlServer(options = {}) {
  const port = options.port ?? Number(process.env.REACT_CONTROL_PORT || 3001);
  const llmBaseUrl = options.llmBaseUrl ?? (process.env.LLM_BASE_URL || 'http://127.0.0.1:9931/v1');
  const llmModel = options.llmModel ?? (process.env.LLM_MODEL || 'mock-fast');
  const dbPath = options.dbPath ?? ':memory:';
  const silent = options.silent ?? false;

  const store = createInvoiceDb(dbPath);
  const pendingApprovals = new Map();
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const distDir = path.join(__dirname, 'dist');
  app.use(express.static(distDir));

  app.get('/api/invoices', (_req, res) => {
    res.json({ ok: true, invoices: store.list() });
  });

  app.post('/api/invoices/reset', (_req, res) => {
    store.reset();
    res.json({ ok: true });
  });

  app.post('/api/tx/:txId/decision', (req, res) => {
    const pending = pendingApprovals.get(req.params.txId);
    const { call_id, decision } = req.body || {};
    if (!pending || pending.callId !== call_id) {
      return res.status(404).json({ ok: false, error: 'Aktif onay bulunamadı' });
    }
    pending.resolve(decision === 'approve' ? 'approve' : 'deny');
    return res.status(200).json({ ok: true });
  });

  app.post('/api/analyze', async (req, res) => {
    const { tx_id: txId = `rx_${Date.now()}`, soru = '', invoices = [] } = req.body || {};

    // Gizli ic_not alanı sunucu tarafında da şemadan arındırılır
    const safeContext = Array.isArray(invoices)
      ? invoices.map(({ id, musteri, tutar, durum }) => ({ id, musteri, tutar, durum }))
      : [];

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    const tools = [
      {
        type: 'function',
        function: {
          name: 'kayit_guncelle',
          description: 'Fatura durumunu günceller',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              status: { type: 'string' }
            },
            required: ['id', 'status']
          }
        }
      }
    ];

    const messages = [
      {
        role: 'system',
        content: 'Faturaları analiz et. JSON döndür: {"template":"ozet-karti","slots":{"baslik":"...","icerik":"...","kaynak":"..."}}'
      },
      {
        role: 'user',
        content: `${soru}\nBağlam: ${JSON.stringify(safeContext)}`
      }
    ];

    let mutated = false;
    try {
      sendSSE(res, 'state', { tx_id: txId, state: 'thinking' });

      for (let hop = 0; hop < 3; hop++) {
        let emittedFirstDelta = false;
        const msg = await consumeLlmStream(
          llmBaseUrl,
          llmModel,
          messages,
          tools,
          chunk => {
            if (!emittedFirstDelta && chunk.trim().startsWith('{')) {
              emittedFirstDelta = true;
            }
          },
          controller.signal
        );

        if (msg.tool_calls?.length) {
          messages.push(msg);
          for (const call of msg.tool_calls) {
            const args = JSON.parse(call.function.arguments || '{}');
            const approvalPromise = new Promise(resolve => {
              const timer = setTimeout(() => {
                pendingApprovals.delete(txId);
                resolve('deny');
              }, 30000);
              pendingApprovals.set(txId, {
                callId: call.id,
                resolve: decision => {
                  clearTimeout(timer);
                  pendingApprovals.delete(txId);
                  resolve(decision);
                }
              });
            });

            sendSSE(res, 'approval-required', {
              tx_id: txId,
              call_id: call.id,
              tool: call.function.name,
              args
            });

            const decision = await approvalPromise;
            if (decision !== 'approve') {
              sendSSE(res, 'rollback', { tx_id: txId, reason: 'user_denied' });
              res.end();
              return;
            }

            const upd = store.updateStatus(args.id, args.status);
            if (!upd.ok) throw new Error(upd.error);
            mutated = true;
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(upd)
            });
          }
          continue;
        }

        const parsed = JSON.parse(msg.content || '{}');
        const tpl = parsed.template || 'ozet-karti';
        for (const [slot, val] of Object.entries(parsed.slots || {})) {
          sendSSE(res, 'slot-delta', { tx_id: txId, template: tpl, slot, chunk: String(val) });
        }
        sendSSE(res, 'commit', { tx_id: txId, mutated });
        res.end();
        return;
      }

      sendSSE(res, 'rollback', { tx_id: txId, reason: 'max_hops' });
      res.end();
    } catch (err) {
      if (!controller.signal.aborted) {
        sendSSE(res, 'rollback', { tx_id: txId, reason: err.message });
      }
      res.end();
    }
  });

  const server = http.createServer(app);

  async function start() {
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const origin = `http://127.0.0.1:${actualPort}`;
    if (!silent) console.log(`React kontrol sunucusu -> ${origin}`);
    return { origin, port: actualPort };
  }

  async function close() {
    await new Promise(resolve => (server.listening ? server.close(() => resolve()) : resolve()));
    store.close();
  }

  return { app, server, store, start, close };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const srv = createReactControlServer();
  await srv.start();
}
