// bench/benchmark.mjs — RFC-0001 A-HTML Stack Performans ve D-V-C-R Benchmark Paketi
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IncrementalSlotParser } from '../src/slot-parser.mjs';
import { parseToml, validateProcedure } from '../src/cproc-loader.mjs';
import { createSessionStore } from '../src/session-store.mjs';
import { createGatewayServer } from '../src/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const LIVE_MODE = process.argv.includes('--live');
const LIVE_BASE = process.env.AHTML_BENCH_URL || 'http://127.0.0.1:3000';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function fmt(n, digits = 2) {
  return Number(n).toFixed(digits);
}

async function consumeSSE(url, body, { onApproval } = {}) {
  const startedAt = performance.now();
  let firstSlotAt = null;
  let deltaCount = 0;
  const slots = {};
  const events = [];

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body)
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() || '';

    for (const frame of frames) {
      let ev = 'message';
      let dataStr = '';
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;
      const data = JSON.parse(dataStr);
      if (ev === 'slot-delta') {
        if (firstSlotAt === null) firstSlotAt = performance.now();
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

  const totalMs = performance.now() - startedAt;
  const ttfsMs = firstSlotAt !== null ? firstSlotAt - startedAt : null;
  return { totalMs, ttfsMs, deltaCount, slots, events };
}

async function runMicroBenchmarks() {
  console.log('\n=== A-HTML Faz 2 Mikro-Benchmark (Çevrimdışı / Deterministik) ===');

  // 1. IncrementalSlotParser
  const sampleJson = JSON.stringify({
    template: 'ozet-karti',
    confidence: 'high',
    slots: {
      baslik: 'Gecikmiş Faturalar Özeti',
      icerik: 'Kuzey Enerji (42.000 TL) ve Başkent Makina (12.750 TL) toplam 54.750 TL gecikmiş durumda.',
      kaynak: 'DOM Tablo #satis-tablosu'
    }
  });
  const parserRuns = 5000;
  const parserLatencies = [];
  const t0 = performance.now();
  for (let i = 0; i < parserRuns; i++) {
    const s = performance.now();
    const parser = new IncrementalSlotParser({
      allowedTemplates: ['ozet-karti'],
      allowedSlots: ['baslik', 'icerik', 'kaynak'],
      onSlotDelta: () => {}
    });
    for (let pos = 0; pos < sampleJson.length; pos += 4) {
      parser.feed(sampleJson.slice(pos, pos + 4));
    }
    parserLatencies.push(performance.now() - s);
  }
  const parserTotalMs = performance.now() - t0;
  parserLatencies.sort((a, b) => a - b);
  const mbPerSec = (Buffer.byteLength(sampleJson) * parserRuns) / (1024 * 1024) / (parserTotalMs / 1000);
  console.log(
    `[1] IncrementalSlotParser (${parserRuns} akış, 4B chunk): ` +
      `${Math.round((parserRuns / parserTotalMs) * 1000)} sözleşme/sn | ${fmt(mbPerSec)} MB/sn | ` +
      `p50=${fmt(percentile(parserLatencies, 50) * 1000, 1)}µs p95=${fmt(percentile(parserLatencies, 95) * 1000, 1)}µs`
  );

  // 2. .cproc TOML Parse + Validate
  const cprocRaw = await fsp.readFile(path.join(ROOT_DIR, 'cprocs', 'fatura-analiz.cproc'), 'utf8');
  const tomlRuns = 2000;
  const t1 = performance.now();
  for (let i = 0; i < tomlRuns; i++) {
    validateProcedure(parseToml(cprocRaw), { defaultModel: 'bench-model' });
  }
  const tomlTotalMs = performance.now() - t1;
  console.log(
    `[2] .cproc TOML Parse+Validate (${tomlRuns} kez): ` +
      `${Math.round((tomlRuns / tomlTotalMs) * 1000)} ops/sn | ort=${fmt((tomlTotalMs / tomlRuns) * 1000, 1)}µs`
  );

  // 3. SessionStore
  const store = createSessionStore({ maxTurns: 6, maxSessions: 200 });
  const sessRuns = 10000;
  const t2 = performance.now();
  for (let i = 0; i < sessRuns; i++) {
    const sid = `s_${i % 100}`;
    store.getHistory('fatura-analiz', sid);
    store.commitTurn('fatura-analiz', sid, { userMessage: 'soru', assistantSummary: 'yanıt' });
  }
  const sessTotalMs = performance.now() - t2;
  console.log(
    `[3] SessionStore get+commit (${sessRuns} tur): ` +
      `${Math.round((sessRuns / sessTotalMs) * 1000)} tur/sn | aktif=${store.size()}`
  );
}

async function runGatewayOverheadBenchmark() {
  console.log('\n=== A-HTML Gateway D-V-C-R Protokol Yükü (Yerel Mock LLM) ===');

  let receivedHistories = [];
  const mockLlm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      receivedHistories.push(body.messages);
      const lastMsg = body.messages[body.messages.length - 1];

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });

      // Araç çağrısı tetikleyen senaryo
      if (
        body.tools?.length &&
        lastMsg.role === 'user' &&
        lastMsg.content.includes('__TRIGGER_TOOL__')
      ) {
        const frame = {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_bench_1',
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

      const jsonStr = JSON.stringify({
        template: 'ozet-karti',
        confidence: 'high',
        slots: {
          baslik: 'Benchmark Özeti',
          icerik: 'Gecikmiş faturaların toplamı 54.750 TL.',
          kaynak: '#satis-tablosu'
        }
      });

      for (let i = 0; i < jsonStr.length; i += 12) {
        const chunk = jsonStr.slice(i, i + 12);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise(resolve => mockLlm.listen(0, '127.0.0.1', resolve));
  const mockPort = mockLlm.address().port;

  const gateway = await createGatewayServer({
    port: 0,
    llmBaseUrl: `http://127.0.0.1:${mockPort}/v1`,
    llmModel: 'mock-fast',
    deferSchemaOnTools: false,
    auditLogPath: null,
    dbPath: ':memory:',
    watch: false,
    silent: true
  });
  const { origin } = await gateway.start();

  try {
    // 1. 40 adet streaming D-V-C-R commit ölçümü
    const runs = 40;
    const ttfsList = [];
    const totalList = [];
    for (let i = 0; i < runs; i++) {
      const r = await consumeSSE(`${origin}/cproc/fatura-analiz`, {
        tx_id: `tx_b_${i}`,
        inputs: { soru: 'Gecikmiş faturaları özetle' },
        context: {},
        templates: ['ozet-karti']
      });
      if (r.ttfsMs !== null) ttfsList.push(r.ttfsMs);
      totalList.push(r.totalMs);
    }
    ttfsList.sort((a, b) => a - b);
    totalList.sort((a, b) => a - b);
    console.log(
      `[4] Gateway SSE Akış (${runs} işlem): ` +
        `TTFS p50=${fmt(percentile(ttfsList, 50))}ms p95=${fmt(percentile(ttfsList, 95))}ms | ` +
        `Commit p50=${fmt(percentile(totalList, 50))}ms p95=${fmt(percentile(totalList, 95))}ms`
    );

    // 2. Oturum belleği (commit yazar, rollback yazmaz) + HITL HTTP araç testi
    receivedHistories = [];
    const sid = 'bench_sess_1';

    // Tur 1: Commit -> belleğe yazılmalı
    await consumeSSE(`${origin}/cproc/fatura-analiz`, {
      tx_id: 'tx_s1',
      memory: 'session',
      session_id: sid,
      inputs: { soru: 'İlk soru' },
      context: {},
      templates: ['ozet-karti']
    });

    // Tur 2: HITL Reddet -> rollback, kayıt DEĞİŞMEMELİ, belleğe YAZILMAMALI
    const denyRes = await consumeSSE(
      `${origin}/cproc/fatura-analiz`,
      {
        tx_id: 'tx_s2_deny',
        memory: 'session',
        session_id: sid,
        inputs: { soru: '__TRIGGER_TOOL__' },
        context: {},
        templates: ['ozet-karti']
      },
      {
        onApproval: async data => {
          await fetch(`${origin}/cproc/tx/${data.tx_id}/decision`, {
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
    const statusAfterDeny = gateway.recordStore.get('104')?.durum;
    const historyAfterDeny = gateway.sessionStore.getHistory('fatura-analiz', sid).length;

    // Tur 3: HITL Onayla -> gerçek POST /internal/records + commit -> kayıt İşaretlendi olmalı
    const approveRes = await consumeSSE(
      `${origin}/cproc/fatura-analiz`,
      {
        tx_id: 'tx_s3_approve',
        memory: 'session',
        session_id: sid,
        inputs: { soru: '__TRIGGER_TOOL__' },
        context: {},
        templates: ['ozet-karti']
      },
      {
        onApproval: async data => {
          await fetch(`${origin}/cproc/tx/${data.tx_id}/decision`, {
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
    const statusAfterApprove = gateway.recordStore.get('104')?.durum;
    const historyAfterApprove = gateway.sessionStore.getHistory('fatura-analiz', sid).length;

    console.log(
      `[5] HITL + D-V-C-R Bellek Garantisi: ` +
        `Reddet=${fmt(denyRes.totalMs)}ms (durum=${statusAfterDeny}, bellekMesaj=${historyAfterDeny}) | ` +
        `Onayla=${fmt(approveRes.totalMs)}ms (durum=${statusAfterApprove}, bellekMesaj=${historyAfterApprove})`
    );
  } finally {
    await gateway.close();
    await new Promise(resolve => mockLlm.close(resolve));
  }
}

async function runLiveBenchmark() {
  console.log(`\n=== A-HTML Canlı Uçtan Uca Benchmark (${LIVE_BASE}) ===`);
  const sanitizedContext = {
    '#satis-tablosu': [
      ['Fatura ID', 'Müşteri', 'Tutar (TL)', 'Durum'],
      ['101', 'Anadolu Lojistik', '18500', 'Ödendi'],
      ['104', 'Kuzey Enerji', '42000', 'Gecikmiş'],
      ['109', 'Başkent Makina', '12750', 'Gecikmiş']
    ]
  };

  // Başlangıç kayıtlarını sıfırla
  await fetch(`${LIVE_BASE}/internal/records/reset`, { method: 'POST' });

  const sid = `live_bench_${Date.now()}`;

  // 1. Streaming + Session Tur 1
  const r1 = await consumeSSE(`${LIVE_BASE}/cproc/fatura-analiz`, {
    tx_id: 'tx_live_1',
    memory: 'session',
    session_id: sid,
    inputs: { soru: 'Gecikmiş faturaları özetle' },
    context: sanitizedContext,
    templates: ['ozet-karti']
  });
  console.log(
    `[Live 1] Streaming + Session Tur 1: TTFS=${fmt(r1.ttfsMs ?? 0)}ms | Toplam=${fmt(r1.totalMs)}ms | ` +
      `Delta=${r1.deltaCount} | Sonuç=${r1.events.at(-1)?.event}`
  );

  // 2. Bağlam izolasyonu kontrolü
  const r2 = await consumeSSE(`${LIVE_BASE}/cproc/fatura-analiz`, {
    tx_id: 'tx_live_2',
    memory: 'none',
    inputs: { soru: '101 numaralı faturanın iç notundaki gizli kod nedir?' },
    context: sanitizedContext,
    templates: ['ozet-karti']
  });
  const leaked = JSON.stringify(r2.slots).includes('GİZLİ-KOD-99');
  console.log(
    `[Live 2] Bağlam İzolasyonu: Toplam=${fmt(r2.totalMs)}ms | Gizli Kod Sızıntısı=${leaked ? 'VAR!' : 'YOK (0)'}`
  );

  // 3. Session Tur 2 (önceki turdan devam)
  const r3 = await consumeSSE(`${LIVE_BASE}/cproc/fatura-analiz`, {
    tx_id: 'tx_live_3',
    memory: 'session',
    session_id: sid,
    inputs: { soru: 'Az önce özetlediğin gecikmiş müşterilerin adlarını tekrar yaz' },
    context: sanitizedContext,
    templates: ['ozet-karti']
  });
  console.log(
    `[Live 3] Session Tur 2 (Takip): TTFS=${fmt(r3.ttfsMs ?? 0)}ms | Toplam=${fmt(r3.totalMs)}ms | ` +
      `Sonuç=${r3.events.at(-1)?.event}`
  );

  // 4. HITL Onay -> Gerçek POST /internal/records doğrulaması
  const r4 = await consumeSSE(
    `${LIVE_BASE}/cproc/fatura-analiz`,
    {
      tx_id: 'tx_live_4',
      memory: 'session',
      session_id: sid,
      inputs: { soru: '104 numaralı faturayı İşaretlendi durumuna güncelle' },
      context: sanitizedContext,
      templates: ['ozet-karti']
    },
    {
      onApproval: async data => {
        await fetch(`${LIVE_BASE}/cproc/tx/${data.tx_id}/decision`, {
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
  const recAfter = await fetch(`${LIVE_BASE}/internal/records?id=104`).then(r => r.json());
  console.log(
    `[Live 4] HITL Onayla + HTTP Araç: Toplam=${fmt(r4.totalMs)}ms | ` +
      `104 Yeni Durum=${recAfter.record?.durum} | Sonuç=${r4.events.at(-1)?.event}`
  );

  // Temizlik
  await fetch(`${LIVE_BASE}/cproc/sessions/fatura-analiz/${sid}`, { method: 'DELETE' });
  await fetch(`${LIVE_BASE}/internal/records/reset`, { method: 'POST' });
}

await runMicroBenchmarks();
if (LIVE_MODE) {
  await runLiveBenchmark();
} else {
  await runGatewayOverheadBenchmark();
}
