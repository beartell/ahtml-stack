// test/cproc-loader.test.mjs — .cproc TOML yükleyici ve hot-reload birim testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseToml,
  validateProcedure,
  loadProcedureFile,
  createProcedureRegistry
} from '../src/cproc-loader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CPROCS_DIR = path.resolve(__dirname, '..', 'cprocs');

test('cprocs/fatura-analiz.cproc ve hizli-yorum.cproc dosyalarını eksiksiz ayrıştırır ve doğrular', async () => {
  const filePath = path.join(CPROCS_DIR, 'fatura-analiz.cproc');
  const proc = await loadProcedureFile(filePath, { defaultModel: 'test-model' });

  assert.equal(proc.id, 'fatura-analiz');
  assert.equal(proc.version, '0.3');
  assert.equal(proc.mode, 'structured-slot');
  assert.equal(proc.model_profile, 'local-default');
  assert.equal(proc.model, 'test-model');
  assert.equal(proc.temperature, 0.1);
  assert.equal(proc.max_tokens, 1024);
  assert.equal(proc.timeout_ms, 45000);
  assert.equal(proc.max_tool_hops, 3);
  assert.match(proc.instruction, /veri analistisin/);
  assert.deepEqual(proc.allowed_templates, ['ozet-karti', 'uyari-karti']);
  assert.deepEqual(proc.slots, {
    baslik: 'string(max=120)',
    icerik: 'string',
    kaynak: 'string(max=120)'
  });

  assert.equal(proc.tools.length, 2);
  assert.equal(proc.tools[0].name, 'kayit_sorgula');
  assert.equal(proc.tools[0].effect, 'read');
  assert.equal(proc.tools[0].method, 'GET');
  assert.equal(proc.tools[0].endpoint, '/internal/records');
  assert.deepEqual(proc.tools[0].parameters.required, []);

  assert.equal(proc.tools[1].name, 'kayit_guncelle');
  assert.equal(proc.tools[1].effect, 'write');
  assert.equal(proc.tools[1].method, 'POST');
  assert.equal(proc.tools[1].endpoint, '/internal/records');
  assert.deepEqual(proc.tools[1].parameters.required, ['id', 'status']);
  assert.equal(proc.tools[1].parameters.properties.id.type, 'string');
  assert.equal(proc.tools[1].parameters.properties.status.type, 'string');

  const quickProc = await loadProcedureFile(path.join(CPROCS_DIR, 'hizli-yorum.cproc'));
  assert.equal(quickProc.id, 'hizli-yorum');
  assert.deepEqual(quickProc.allowed_templates, ['ipucu-karti']);
  assert.equal(quickProc.tools.length, 0);
});

test('parseToml çoklu [[tools]], yorumlar, kaçış dizileri ve satır içi tabloları doğru çözer', () => {
  const sample = `
# Üst yorum
[procedure]
id = "rapor-ozet" # satır sonu yorumu
active = true

[system]
instruction = """
Satır 1 # tırnak içi diyez yorum değildir
Satır 2 \\"alıntı\\" \\u00fc
"""

[contract]
allowed_templates = [
  "kart-a",
  "kart-b",
]
slots = { baslik = "string(max=80)", icerik = "string" }

[[tools]]
name = "okuma_araci"
description = "Veri okur"
endpoint = "/internal/read"
method = "GET"
effect = "read"

[[tools]]
name = "yazma_araci"
description = "Veri yazar"
endpoint = "https://api.example.com/write"
method = "PUT"
effect = "write"
params = { id = "integer", onay = "boolean" }
`;

  const parsed = parseToml(sample);
  assert.equal(parsed.procedure.id, 'rapor-ozet');
  assert.equal(parsed.procedure.active, true);
  assert.match(parsed.system.instruction, /# tırnak içi diyez yorum değildir/);
  assert.match(parsed.system.instruction, /"alıntı" ü/);
  assert.deepEqual(parsed.contract.allowed_templates, ['kart-a', 'kart-b']);
  assert.equal(parsed.tools.length, 2);
  assert.equal(parsed.tools[0].method, 'GET');
  assert.equal(parsed.tools[1].params.id, 'integer');
});

test('eksik zorunlu alan veya geçersiz sözleşme durumunda doğrulama hatası fırlatır', () => {
  const validBase = () => ({
    procedure: { id: 'test-proc' },
    model: { max_tokens: 512, timeout_ms: 10000, max_tool_hops: 2, temperature: 0.1 },
    system: { instruction: 'Kısa yanıt ver.' },
    contract: { allowed_templates: ['kart'], slots: { baslik: 'string' } }
  });

  // Eksik id
  const noId = validBase();
  delete noId.procedure.id;
  assert.throws(() => validateProcedure(noId), /procedure\.id/);

  // Eksik allowed_templates
  const noTemplates = validBase();
  noTemplates.contract.allowed_templates = [];
  assert.throws(() => validateProcedure(noTemplates), /allowed_templates/);

  // Eksik slots
  const noSlots = validBase();
  noSlots.contract.slots = {};
  assert.throws(() => validateProcedure(noSlots), /slots/);

  // Geçersiz max_tokens
  const badTokens = validBase();
  badTokens.model.max_tokens = 0;
  assert.throws(() => validateProcedure(badTokens), /max_tokens/);

  // Geçersiz timeout_ms
  const badTimeout = validBase();
  badTimeout.model.timeout_ms = -100;
  assert.throws(() => validateProcedure(badTimeout), /timeout_ms/);

  // Geçersiz max_tool_hops
  const badHops = validBase();
  badHops.model.max_tool_hops = 0;
  assert.throws(() => validateProcedure(badHops), /max_tool_hops/);

  // Geçersiz araç effect
  const badTool = validBase();
  badTool.tools = [
    { name: 'sil', description: 'Sil', endpoint: '/del', effect: 'admin' }
  ];
  assert.throws(() => validateProcedure(badTool), /effect/);

  // Geçersiz araç endpoint
  const badEndpoint = validBase();
  badEndpoint.tools = [
    { name: 'sil', description: 'Sil', endpoint: '[http://broken](http://broken)', effect: 'write' }
  ];
  assert.throws(() => validateProcedure(badEndpoint), /endpoint/);
});

test('bozuk TOML sözdiziminde satır bilgili hata fırlatır', () => {
  assert.throws(() => parseToml('[procedure\nid = "x"'), /satır 1/);
  assert.throws(() => parseToml('a = "kapanmamış'), /Kapatılmamış/);
  assert.throws(() => parseToml('a = 1\na = 2'), /Yinelenen anahtar/);
  assert.throws(() => parseToml('slots = { a = "1"'), /Kapatılmamış/);
});

test('hot-reload geçerli değişikliği yükler, hatalı kayıtta önceki geçerli sürümü korur', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ahtml-cproc-'));
  const filePath = path.join(tmpDir, 'demo.cproc');

  const validV1 = `
[procedure]
id = "demo"
version = "0.1"

[model]
max_tokens = 256
timeout_ms = 10000
max_tool_hops = 2

[system]
instruction = "Sürüm 1"

[contract]
allowed_templates = ["kart"]
slots = { baslik = "string" }
`;

  const validV2 = validV1.replace('version = "0.1"', 'version = "0.2"').replace('Sürüm 1', 'Sürüm 2');
  const brokenV3 = '[procedure]\nid = "demo"\n[model]\nmax_tokens = "BOZUK';

  await fsp.writeFile(filePath, validV1, 'utf8');

  const reloaded = [];
  const errors = [];
  const registry = await createProcedureRegistry({
    dir: tmpDir,
    defaultModel: 'local-test',
    watch: true,
    debounceMs: 25,
    onReload: proc => reloaded.push(proc.version),
    onError: (_fp, err) => errors.push(err.message)
  });

  try {
    assert.equal(registry.get('demo')?.version, '0.1');
    assert.equal(registry.get('demo')?.instruction, 'Sürüm 1');

    // Geçerli güncelleme -> sıcak yüklenmeli
    await fsp.writeFile(filePath, validV2, 'utf8');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(registry.get('demo')?.version, '0.2');
    assert.equal(registry.get('demo')?.instruction, 'Sürüm 2');

    // Hatalı kayıt -> önceki geçerli sürüm (0.2) korunmalı
    await fsp.writeFile(filePath, brokenV3, 'utf8');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(registry.get('demo')?.version, '0.2');
    assert.equal(registry.get('demo')?.instruction, 'Sürüm 2');
    assert.ok(errors.length >= 1, 'Hatalı dosya için onError tetiklenmeli');

    // Dosya silinirse prosedür kayıt defterinden kaldırılmalı
    await fsp.unlink(filePath);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(registry.get('demo'), undefined);
  } finally {
    registry.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
