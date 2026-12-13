// src/record-store.mjs — SQLite (node:sqlite) Destekli Referans Fatura Kayıt Deposu (sıfır bağımlılık)
import { openDatabase } from './sqlite-db.mjs';

const DEFAULT_RECORDS = [
  { id: '101', musteri: 'Anadolu Lojistik', tutar: 18500, durum: 'Ödendi', ic_not: 'GİZLİ-KOD-99' },
  { id: '104', musteri: 'Kuzey Enerji', tutar: 42000, durum: 'Gecikmiş', ic_not: 'ÖZEL-İSKONTO' },
  { id: '109', musteri: 'Başkent Makina', tutar: 12750, durum: 'Gecikmiş', ic_not: 'ARAMA-BEKLENİYOR' }
];

function normalizePublic(row) {
  const pub = {
    id: row.id,
    musteri: row.musteri,
    tutar: row.tutar,
    durum: row.durum
  };
  if (row.updated_at) pub.updated_at = row.updated_at;
  return pub;
}

function normalizeWithNotes(row) {
  const rec = {
    id: row.id,
    musteri: row.musteri,
    tutar: row.tutar,
    durum: row.durum,
    ic_not: row.ic_not
  };
  if (row.updated_at) rec.updated_at = row.updated_at;
  return rec;
}

export function createRecordStore(arg = undefined) {
  const isOpts = arg && !Array.isArray(arg) && typeof arg === 'object';
  const initialRecords = Array.isArray(arg) ? arg : (arg?.initialRecords || DEFAULT_RECORDS);
  const ownsDb = !(isOpts && arg.db);
  const db = isOpts && arg.db ? arg.db : openDatabase(isOpts && arg.dbPath ? arg.dbPath : ':memory:');

  const stmtCount = db.prepare('SELECT COUNT(*) AS cnt FROM invoices');
  const stmtAll = db.prepare('SELECT id, musteri, tutar, durum, ic_not, updated_at FROM invoices ORDER BY id');
  const stmtGet = db.prepare('SELECT id, musteri, tutar, durum, ic_not, updated_at FROM invoices WHERE id = ?');
  const stmtInsert = db.prepare(
    'INSERT INTO invoices (id, musteri, tutar, durum, ic_not, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const stmtUpdate = db.prepare('UPDATE invoices SET durum = ?, updated_at = ? WHERE id = ?');
  const stmtClear = db.prepare('DELETE FROM invoices');

  function seed() {
    for (const rec of initialRecords) {
      stmtInsert.run(
        String(rec.id),
        String(rec.musteri),
        Number(rec.tutar),
        String(rec.durum),
        String(rec.ic_not || ''),
        rec.updated_at || null
      );
    }
  }

  function reset() {
    db.exec('BEGIN');
    try {
      stmtClear.run();
      seed();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (Number(stmtCount.get()?.cnt || 0) === 0) {
    seed();
  }

  return {
    list() {
      return stmtAll.all().map(normalizePublic);
    },
    listWithNotes() {
      return stmtAll.all().map(normalizeWithNotes);
    },
    get(id) {
      const row = stmtGet.get(String(id));
      return row ? normalizePublic(row) : null;
    },
    update(id, status) {
      const key = String(id ?? '').trim();
      const nextStatus = String(status ?? '').trim();
      if (!key || !nextStatus) {
        return { ok: false, code: 400, error: 'id ve status alanları zorunludur' };
      }
      const existing = stmtGet.get(key);
      if (!existing) {
        return { ok: false, code: 404, error: `Fatura kaydı bulunamadı: ${key}` };
      }
      const previous = normalizePublic(existing);
      const updatedAt = new Date().toISOString();
      stmtUpdate.run(nextStatus, updatedAt, key);
      const updated = normalizePublic(stmtGet.get(key));
      return { ok: true, code: 200, previous, updated };
    },
    reset,
    close() {
      if (ownsDb) db.close();
    }
  };
}
