// test/verify-audit.test.mjs — Deterministik VERIFY, SSR XSS koruması ve Audit Log testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseSlotConstraint, verifyContractOutput, renderInvoiceRowsHtml } from '../src/verify.mjs';
import { createAuditLogger } from '../src/audit-log.mjs';

test('parseSlotConstraint min ve max sınırlarını ayrıştırır', () => {
  assert.deepEqual(parseSlotConstraint('string'), { type: 'string', min: null, max: null });
  assert.deepEqual(parseSlotConstraint('string(max=80)'), { type: 'string', min: null, max: 80 });
  assert.deepEqual(parseSlotConstraint('string(min=3, max=120)'), { type: 'string', min: 3, max: 120 });
});

test('verifyContractOutput şablon, slot ve uzunluk kısıtlarını deterministik olarak denetler', () => {
  const opts = {
    allowedTemplates: ['ozet-karti', 'uyari-karti'],
    slotSpecs: { baslik: 'string(min=2, max=10)', icerik: 'string' }
  };

  // Geçerli
  assert.deepEqual(
    verifyContractOutput(
      { template: 'uyari-karti', confidence: 'low', slots: { baslik: 'Uyarı', icerik: 'Detay' } },
      opts
    ),
    { ok: true }
  );

  // max ihlali
  const tooLong = verifyContractOutput(
    { template: 'ozet-karti', confidence: 'high', slots: { baslik: '12345678901', icerik: 'Detay' } },
    opts
  );
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.reason, /slot_max_violation:baslik/);

  // min ihlali
  const tooShort = verifyContractOutput(
    { template: 'ozet-karti', confidence: 'high', slots: { baslik: 'A', icerik: 'Detay' } },
    opts
  );
  assert.equal(tooShort.ok, false);
  assert.match(tooShort.reason, /slot_min_violation:baslik/);

  // İzinsiz şablon
  const badTpl = verifyContractOutput(
    { template: 'kotu', confidence: 'high', slots: { baslik: 'Test', icerik: 'Detay' } },
    opts
  );
  assert.equal(badTpl.ok, false);
  assert.match(badTpl.reason, /unauthorized_template/);

  // Tanımsız ek slot
  const extraSlot = verifyContractOutput(
    { template: 'ozet-karti', confidence: 'high', slots: { baslik: 'Test', icerik: 'Detay', xss: '1' } },
    opts
  );
  assert.equal(extraSlot.ok, false);
  assert.match(extraSlot.reason, /undeclared_slot:xss/);
});

test('renderInvoiceRowsHtml HTML karakterlerini güvenle kaçırır ve data-agent-ignore korur', () => {
  const html = renderInvoiceRowsHtml([
    { id: '104', musteri: 'Kuzey <script>alert(1)</script>', tutar: 42000, durum: 'İşaretlendi', ic_not: 'GİZLİ' }
  ]);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<td data-agent-ignore>GİZLİ</td>'));
});

test('auditLogger olayları JSONL dosyasına yazar ve bellekten en yenileri döndürür', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ahtml-audit-'));
  const filePath = path.join(tmpDir, 'audit.jsonl');

  try {
    const logger = createAuditLogger({ filePath, maxInMemory: 3 });
    logger.record({ tx_id: 'tx_1', outcome: 'commit' });
    logger.record({ tx_id: 'tx_2', outcome: 'rollback', reason: 'user_denied' });
    logger.record({ tx_id: 'tx_3', outcome: 'commit' });
    logger.record({ tx_id: 'tx_4', outcome: 'commit' });

    assert.equal(logger.count(), 3);
    assert.deepEqual(
      logger.recent(2).map(e => e.tx_id),
      ['tx_4', 'tx_3']
    );

    await logger.flush();
    const lines = (await fsp.readFile(filePath, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 4);
    assert.equal(JSON.parse(lines[1]).reason, 'user_denied');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
