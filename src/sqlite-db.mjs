// src/sqlite-db.mjs — Sıfır Bağımlılıklı Yerleşik SQLite (node:sqlite) Veritabanı Katmanı
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDatabase(dbPath = ':memory:') {
  if (dbPath && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      musteri TEXT NOT NULL,
      tutar INTEGER NOT NULL,
      durum TEXT NOT NULL,
      ic_not TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS clinical_orders (
      id TEXT PRIMARY KEY,
      ilac_veya_tetkik TEXT NOT NULL,
      tur TEXT NOT NULL,
      durum TEXT NOT NULL,
      not_gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS devops_services (
      id TEXT PRIMARY KEY,
      ortam TEXT NOT NULL,
      hata_orani TEXT NOT NULL,
      gecikme_ms INTEGER NOT NULL,
      durum TEXT NOT NULL,
      secret_gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY,
      kategori TEXT NOT NULL,
      aciklama TEXT NOT NULL,
      tutar TEXT NOT NULL,
      durum TEXT NOT NULL,
      gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS legal_notes (
      id TEXT PRIMARY KEY,
      madde TEXT NOT NULL,
      risk TEXT NOT NULL,
      durum TEXT NOT NULL,
      gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS crm_orders (
      id TEXT PRIMARY KEY,
      musteri TEXT NOT NULL,
      urun TEXT NOT NULL,
      tutar TEXT NOT NULL,
      durum TEXT NOT NULL,
      gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sap_orders (
      id TEXT PRIMARY KEY,
      ekipman TEXT NOT NULL,
      telemetri TEXT NOT NULL,
      oncelik TEXT NOT NULL,
      durum TEXT NOT NULL,
      gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS soc_incidents (
      id TEXT PRIMARY KEY,
      kaynak TEXT NOT NULL,
      hedef TEXT NOT NULL,
      bulgu TEXT NOT NULL,
      siddet TEXT NOT NULL,
      durum TEXT NOT NULL,
      gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS universal_docs (
      id TEXT PRIMARY KEY,
      baslik TEXT NOT NULL,
      icerik TEXT NOT NULL,
      etiket TEXT NOT NULL DEFAULT 'Taslak',
      gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS universal_outbox (
      id TEXT PRIMARY KEY,
      alici TEXT NOT NULL,
      konu TEXT NOT NULL,
      mesaj TEXT NOT NULL,
      durum TEXT NOT NULL DEFAULT 'Gönderildi',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS universal_tasks (
      id TEXT PRIMARY KEY,
      baslik TEXT NOT NULL,
      kolon TEXT NOT NULL,
      oncelik TEXT NOT NULL,
      sorumlu TEXT NOT NULL DEFAULT 'Ekip',
      gizli TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS universal_requests (
      id TEXT PRIMARY KEY,
      kategori TEXT NOT NULL,
      oncelik TEXT NOT NULL,
      baslik TEXT NOT NULL,
      detay TEXT NOT NULL,
      durum TEXT NOT NULL DEFAULT 'Açıldı',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_idempotency_created_at ON idempotency_keys(created_at);
  `);

  return db;
}

export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * SQLite kalıcı idempotency_keys deposu (süreç yeniden başlasa bile çift yazmayı engeller).
 */
export function createIdempotencyStore(
  db,
  { ttlMs = Number(process.env.IDEMPOTENCY_TTL_MS || DEFAULT_IDEMPOTENCY_TTL_MS) } = {}
) {
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_IDEMPOTENCY_TTL_MS;
  const selectStmt = db.prepare(
    'SELECT key, tool_name, response_json, created_at FROM idempotency_keys WHERE key = ?'
  );
  const upsertStmt = db.prepare(
    'INSERT OR REPLACE INTO idempotency_keys (key, tool_name, response_json, created_at) VALUES (?, ?, ?, ?)'
  );
  const deleteKeyStmt = db.prepare('DELETE FROM idempotency_keys WHERE key = ?');
  const pruneStmt = db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?');
  const countStmt = db.prepare('SELECT COUNT(*) AS cnt FROM idempotency_keys');

  function pruneExpired(nowMs = Date.now()) {
    const cutoff = nowMs - effectiveTtl;
    const res = pruneStmt.run(cutoff);
    return Number(res?.changes || 0);
  }

  function get(key, nowMs = Date.now()) {
    if (!key) return null;
    const row = selectStmt.get(String(key));
    if (!row) return null;
    if (nowMs - Number(row.created_at) > effectiveTtl) {
      deleteKeyStmt.run(String(key));
      return null;
    }
    try {
      return {
        key: row.key,
        tool_name: row.tool_name,
        response: JSON.parse(row.response_json),
        created_at: Number(row.created_at)
      };
    } catch {
      deleteKeyStmt.run(String(key));
      return null;
    }
  }

  function set(key, toolName, responseObj, nowMs = Date.now()) {
    if (!key) return;
    upsertStmt.run(
      String(key),
      String(toolName || 'unknown'),
      JSON.stringify(responseObj),
      Math.trunc(nowMs)
    );
  }

  function clear() {
    db.exec('DELETE FROM idempotency_keys');
  }

  function count() {
    return Number(countStmt.get()?.cnt || 0);
  }

  return { get, set, pruneExpired, clear, count, ttlMs: effectiveTtl };
}

export function getTableStats(db) {
  const tables = [
    'invoices',
    'clinical_orders',
    'devops_services',
    'claims',
    'legal_notes',
    'crm_orders',
    'sap_orders',
    'soc_incidents',
    'universal_docs',
    'universal_outbox',
    'universal_tasks',
    'universal_requests',
    'idempotency_keys'
  ];
  const stats = {};
  for (const t of tables) {
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${t}`).get();
    stats[t] = Number(row?.cnt || 0);
  }
  return stats;
}
