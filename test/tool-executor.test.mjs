// test/tool-executor.test.mjs — HTTP araç yürütücüsü ve kayıt deposu birim testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeHttpTool } from '../src/tool-executor.mjs';
import { createRecordStore } from '../src/record-store.mjs';
import { parseFallbackToolCall } from '../src/gateway.mjs';

test('POST aracı JSON gövdesiyle göreli endpoint üzerinden yürütülür', async () => {
  let captured = null;
  const fakeFetch = async (url, init) => {
    captured = { url: url.href, method: init.method, headers: init.headers, body: init.body };
    return new Response(JSON.stringify({ ok: true, id: '104' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const res = await executeHttpTool(
    { name: 'kayit_guncelle', endpoint: '/internal/records', method: 'POST' },
    { id: '104', status: 'İşaretlendi' },
    { baseOrigin: 'http://127.0.0.1:4123', fetchImpl: fakeFetch }
  );

  assert.equal(captured.url, 'http://127.0.0.1:4123/internal/records');
  assert.equal(captured.method, 'POST');
  assert.equal(captured.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(captured.body), { id: '104', status: 'İşaretlendi' });
  assert.equal(res.ok, true);
  assert.equal(res._meta.status, 200);
});

test('GET aracı yol parametresini doldurur ve kalan parametreleri query string yapar', async () => {
  let capturedUrl = null;
  const fakeFetch = async (url, init) => {
    capturedUrl = url.href;
    assert.equal(init.body, undefined);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await executeHttpTool(
    { name: 'kayit_getir', endpoint: 'https://api.example.test/records/{id}', method: 'GET' },
    { id: '104', detay: 'tam' },
    { allowedOrigins: ['https://api.example.test'], fetchImpl: fakeFetch }
  );

  assert.equal(capturedUrl, 'https://api.example.test/records/104?detay=tam');
});

test('SSRF koruması izinli olmayan harici veya metadata kökenlerini engeller', async () => {
  let called = false;
  const fakeFetch = async () => {
    called = true;
    return new Response('{}', { status: 200 });
  };

  await assert.rejects(
    () =>
      executeHttpTool(
        { name: 'ssrf_deneme', endpoint: 'http://169.254.169.254/latest/meta-data/', method: 'GET' },
        {},
        { baseOrigin: 'http://127.0.0.1:3000', fetchImpl: fakeFetch }
      ),
    /SSRF engellendi/
  );
  assert.equal(called, false, 'Engellenen istek ağa hiç çıkmamalı');
});

test('HTTP 4xx/5xx yanıtlarında açıklayıcı hata fırlatır', async () => {
  const fakeFetch = async () =>
    new Response(JSON.stringify({ ok: false, error: 'Kayıt yok' }), { status: 404 });

  await assert.rejects(
    () =>
      executeHttpTool(
        { name: 'kayit_guncelle', endpoint: '/internal/records', method: 'POST' },
        { id: '999', status: 'Ödendi' },
        { fetchImpl: fakeFetch }
      ),
    /Araç HTTP hatası \(kayit_guncelle POST 404\): Kayıt yok/
  );
});

test('recordStore kayıtları günceller, eksik kayıtta 404 döner ve sıfırlanabilir', () => {
  const store = createRecordStore();
  assert.equal(store.list().length, 3);
  assert.equal(store.get('104')?.durum, 'Gecikmiş');

  const ok = store.update('104', 'İşaretlendi');
  assert.equal(ok.ok, true);
  assert.equal(ok.previous.durum, 'Gecikmiş');
  assert.equal(ok.updated.durum, 'İşaretlendi');
  assert.equal(store.get('104')?.durum, 'İşaretlendi');

  const missing = store.update('999', 'Ödendi');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 404);

  const invalid = store.update('', '');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 400);

  store.reset();
  assert.equal(store.get('104')?.durum, 'Gecikmiş');
});

test('parseFallbackToolCall yalnızca tanımlı araç adlarını ayrıştırır', () => {
  const tools = [{ name: 'kayit_guncelle' }];
  const parsed = parseFallbackToolCall('kayit_guncelle(id="109", status="Ödendi")', tools);
  assert.equal(parsed?.length, 1);
  assert.equal(parsed[0].function.name, 'kayit_guncelle');
  assert.deepEqual(JSON.parse(parsed[0].function.arguments), { id: '109', status: 'Ödendi' });

  // Tanımsız araç veya normal cümle ayrıştırılmamalı
  assert.equal(parseFallbackToolCall('bilinmeyen(id="1")', tools), null);
  assert.equal(parseFallbackToolCall('101 nolu faturanın tutarı 18500 TL.', tools), null);
});
