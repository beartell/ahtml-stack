// test/universal-demos.test.mjs — Genel Amaçlı (Tablosuz) A-HTML + DVCR Demoları ve Headless CLI Testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcedureRegistry } from '../src/cproc-loader.mjs';
import { createUniversalStores } from '../src/universal-stores.mjs';
import { createGatewayServer } from '../src/gateway.mjs';
import { runDvcrCli } from '../examples/dvcr-cli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CPROCS_DIR = path.join(ROOT_DIR, 'cprocs');
const DEMOS_DIR = path.join(ROOT_DIR, 'public', 'demos');

const UNIVERSAL_PROCS = [
  'belge-asistan',
  'belge-oneri',
  'eposta-yanit',
  'kanban-asistan',
  'form-asistan',
  'bilgi-arama'
];

const UNIVERSAL_HTML_PAGES = [
  'belge.html',
  'gelen-kutusu.html',
  'kanban.html',
  'akilli-form.html',
  'bilgi-arama.html'
];

test('6 genel amaçlı (tablosuz) .cproc sözleşmesi hatasız yüklenir ve doğrulanır', async () => {
  const errors = [];
  const registry = await createProcedureRegistry({
    dir: CPROCS_DIR,
    defaultModel: 'test-model',
    watch: false,
    onError: (fp, err) => errors.push(`${fp}: ${err.message}`)
  });
  try {
    assert.deepEqual(errors, [], `Hatalı .cproc olmamalı: ${errors.join('; ')}`);
    const loaded = registry.list();
    for (const id of UNIVERSAL_PROCS) {
      assert.ok(loaded.includes(id), `Eksik universal prosedür: ${id}`);
    }
  } finally {
    registry.close();
  }
});

test('5 genel amaçlı demo HTML sayfası sıfır <table> ve sıfır uygulama <script> içerir', async () => {
  for (const page of UNIVERSAL_HTML_PAGES) {
    const html = await fs.readFile(path.join(DEMOS_DIR, page), 'utf8');
    assert.ok(!/<table\b/i.test(html), `${page} içinde <table> olmamalı (tablosuz desen)`);
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    assert.equal(scripts.length, 1, `${page} yalnızca ahtml.js script etiketini içermeli`);
    assert.ok(scripts[0].includes('src="/ahtml.js"'), `${page} harici uygulama JS içermemeli`);
  }
});

test('createUniversalStores gizli alanları gizler, XSS kaçışı uygular ve tablosuz SSR üretir', () => {
  const stores = createUniversalStores();
  try {
    // Docs
    assert.equal(stores.docs.list()[0].gizli, undefined);
    const dRes = stores.docs.save({ baslik: 'Yeni <script>x</script>', icerik: 'Temiz metin', etiket: 'Taslak' });
    assert.equal(dRes.ok, true);
    const docHtml = stores.docs.renderCardsHtml();
    assert.ok(!docHtml.includes('<script>'));
    assert.ok(docHtml.includes('data-agent-ignore'));

    // Outbox
    const oRes = stores.outbox.send({ alici: 'test@example.com', konu: 'Merhaba', mesaj: 'Onaylı yanıt' });
    assert.equal(oRes.ok, true);
    assert.ok(stores.outbox.renderCardsHtml().includes('Onaylı yanıt'));

    // Kanban
    assert.equal(stores.tasks.list()[0].gizli, undefined);
    const kUpd = stores.tasks.upsert({ task_id: 'TSK-102', kolon: 'Tamamlandı' });
    assert.equal(kUpd.ok, true);
    assert.equal(kUpd.action, 'updated');
    assert.equal(kUpd.task.kolon, 'Tamamlandı');
    const kAdd = stores.tasks.upsert({ baslik: 'Performans <b>testi</b>', kolon: 'Yapılacak', oncelik: 'Yüksek' });
    assert.equal(kAdd.ok, true);
    assert.equal(kAdd.action, 'created');
    const boardHtml = stores.tasks.renderBoardHtml();
    assert.ok(!boardHtml.includes('<b>'));
    assert.ok(boardHtml.includes('Yapılacak') && boardHtml.includes('Devam Ediyor') && boardHtml.includes('Tamamlandı'));

    // Requests
    const rRes = stores.requests.create({
      kategori: 'İdari İşler',
      oncelik: 'Yüksek',
      baslik: 'Toplantı odası ikramı',
      detay: '12 kişilik çay/kahve'
    });
    assert.equal(rRes.ok, true);
    assert.ok(stores.requests.renderCardsHtml().includes('Toplantı odası ikramı'));

    stores.resetAll();
    assert.equal(stores.tasks.list().find(t => t.id === 'TSK-102').kolon, 'Devam Ediyor');
  } finally {
    stores.close();
  }
});

function makeInProcessFetch(gateway) {
  return async (urlStr, init = {}) => {
    const u = new URL(urlStr);
    const bodyStr = init.body ? String(init.body) : '';
    const req = Readable.from(bodyStr ? [Buffer.from(bodyStr)] : []);
    req.method = init.method || 'GET';
    req.url = u.pathname + u.search;
    req.headers = { host: u.host };
    for (const [k, v] of Object.entries(init.headers || {})) {
      req.headers[k.toLowerCase()] = v;
    }

    let statusCode = 200;
    let resHeaders = {};
    let resolveHeaders;
    const headersReady = new Promise(r => (resolveHeaders = r));
    let streamCtrl;
    let closed = false;
    const bodyStream = new ReadableStream({
      start(c) {
        streamCtrl = c;
      }
    });

    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        resHeaders = hdrs;
        resolveHeaders();
        return res;
      },
      write(chunk) {
        resolveHeaders();
        if (!closed && chunk) streamCtrl.enqueue(Buffer.from(chunk));
        return true;
      },
      end(chunk) {
        resolveHeaders();
        if (chunk && !closed) streamCtrl.enqueue(Buffer.from(chunk));
        if (!closed) {
          closed = true;
          streamCtrl.close();
        }
      }
    };

    gateway.handleHttpRequest(req, res).catch(err => {
      resolveHeaders();
      if (!closed) {
        closed = true;
        streamCtrl.error(err);
      }
    });

    await headersReady;
    return new Response(bodyStream, { status: statusCode, headers: resHeaders });
  };
}

test('Headless CLI (examples/dvcr-cli.mjs) tarayıcı olmadan Kanban yazma + HMAC HITL onayını uçtan uca tamamlar', async () => {
  let gw;
  const mockFetch = async (urlStr, init = {}) => {
    const u = new URL(String(urlStr));
    if (u.pathname.endsWith('/chat/completions')) {
      const body = JSON.parse(String(init.body || '{}'));
      const hasToolMsg = (body.messages || []).some(m => m.role === 'tool');
      const sse = !hasToolMsg
        ? `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_cli_1',
                      type: 'function',
                      function: {
                        name: 'gorev_guncelle_veya_ekle',
                        arguments: JSON.stringify({ task_id: 'TSK-102', kolon: 'Tamamlandı' })
                      }
                    }
                  ]
                }
              }
            ]
          })}\n\ndata: [DONE]\n\n`
        : `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    template: 'pano-karti',
                    slots: {
                      baslik: 'TSK-102 Güncellendi',
                      icerik: 'Kart Tamamlandı kolonuna taşındı.',
                      ozet: 'CLI üzerinden HITL onaylı güncelleme'
                    }
                  })
                }
              }
            ]
          })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    // Dahili araç çağrılarını doğrudan gateway'in kendi handler'ına yönlendir
    return makeInProcessFetch(gw)(urlStr, init);
  };

  gw = await createGatewayServer({
    port: 3000,
    llmBaseUrl: 'http://mock-llm.local/v1',
    llmModel: 'mock-cli',
    deferSchemaOnTools: false,
    llmFetchImpl: mockFetch,
    toolFetchImpl: mockFetch,
    dbPath: ':memory:',
    auditLogPath: null,
    watch: false,
    silent: true
  });

  try {
    const gwFetch = makeInProcessFetch(gw);
    const res = await runDvcrCli({
      cproc: 'kanban-asistan',
      intent: "TSK-102'yi Tamamlandı yap",
      url: 'http://127.0.0.1:3000',
      actor: 'cli-tester@beartell.com',
      bearer: '',
      context: {},
      templates: ['pano-karti', 'uyari-karti'],
      autoDecision: 'approve',
      fetchImpl: gwFetch
    });
    assert.equal(res?.event, 'commit');
    assert.equal(res?.data?.mutated, true);

    // SQLite'taki Kanban kartı gerçekten güncellendi mi ve SSR sayfasında görünüyor mu?
    const updated = gw.universalStores.tasks.list().find(t => t.id === 'TSK-102');
    assert.equal(updated.kolon, 'Tamamlandı');
    for (const p of ['/demos/kanban.html', '/demos/belge.html', '/demos/gelen-kutusu.html', '/demos/akilli-form.html']) {
      const htmlRes = await gwFetch(`http://127.0.0.1:3000${p}`);
      assert.equal(htmlRes.status, 200, `${p} 200 dönmeli`);
      const html = await htmlRes.text();
      assert.ok(html.includes('SSR_ROWS_START'), `${p} SSR içeriği taşımalı`);
    }
  } finally {
    await gw.close();
  }
});
