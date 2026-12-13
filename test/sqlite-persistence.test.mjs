// test/sqlite-persistence.test.mjs — Yerleşik node:sqlite kalıcılık (restart-safe) birim testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, getTableStats } from '../src/sqlite-db.mjs';
import { createRecordStore } from '../src/record-store.mjs';
import { createShowcaseStores } from '../src/domain-stores.mjs';

test('SQLite veritabanı değişiklikleri kapatıp yeniden açıldığında (restart) diskten korunur', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ahtml-sqlite-'));
  const dbPath = path.join(tmpDir, 'test.db');

  try {
    // 1. Oturum: yazma işlemleri yap ve veritabanını kapat
    const db1 = openDatabase(dbPath);
    const records1 = createRecordStore({ db: db1 });
    const showcase1 = createShowcaseStores({ db: db1 });

    assert.equal(records1.update('109', 'Ödendi').ok, true);
    assert.equal(showcase1.sap.createOrder({ ekipman: 'P-204A Pompa', islem_tipi: 'IW31 Acil İş Emri' }).ok, true);
    assert.equal(showcase1.soc.contain({ incident_id: 'INC-902', mudahale: 'Hesap Kilitlendi' }).ok, true);

    const stats1 = getTableStats(db1);
    assert.equal(stats1.invoices, 3);
    assert.equal(stats1.sap_orders, 4);
    db1.close();

    // 2. Oturum: aynı SQLite dosyasını yeniden aç ve kalıcılığı doğrula
    const db2 = openDatabase(dbPath);
    const records2 = createRecordStore({ db: db2 });
    const showcase2 = createShowcaseStores({ db: db2 });

    assert.equal(records2.get('109')?.durum, 'Ödendi', 'Fatura güncellemesi diskte kalıcı olmalı');
    assert.equal(showcase2.sap.list().length, 4, 'Yeni SAP PM kaydı diskte kalıcı olmalı');
    assert.match(showcase2.soc.list().find(i => i.id === 'INC-902')?.durum || '', /Hesap Kilitlendi/);

    // Sıfırlama kontrolü
    records2.reset();
    showcase2.resetAll();
    assert.equal(records2.get('109')?.durum, 'Gecikmiş');
    assert.equal(showcase2.sap.list().length, 3);
    db2.close();
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
