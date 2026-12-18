// src/universal-stores.mjs — Genel Amaçlı (Tablosuz) A-HTML + DVCR Demo Depoları (node:sqlite, sıfır bağımlılık)
import { escapeHtml } from './verify.mjs';
import { openDatabase } from './sqlite-db.mjs';

const DOCS_INITIAL = [
  {
    id: 'DOC-101',
    baslik: 'Q2 Ürün Lansman Duyurusu (v1)',
    icerik: 'Yeni nesil arayüz güncellememiz gelecek hafta tüm kullanıcılara açılıyor. Geçiş sırasında kesinti beklenmiyor.',
    etiket: 'Yayın Taslağı',
    gizli: 'İÇ-YAZAR-NOTU: Fiyat artışı henüz kesinleşmedi, dışarıya yazma.'
  }
];

const OUTBOX_INITIAL = [
  {
    id: 'MSG-201',
    alici: 'ayse.yilmaz@musteri.example',
    konu: 'Re: Kurulum Randevusu',
    mesaj: 'Merhaba Ayşe Hanım, Salı 10:30 için çevrim içi kurulum randevunuzu onayladık.',
    durum: 'Gönderildi'
  }
];

const TASKS_INITIAL = [
  {
    id: 'TSK-101',
    baslik: 'Giriş ekranı mobil uyumluluk kontrolü',
    kolon: 'Yapılacak',
    oncelik: 'Yüksek',
    sorumlu: 'Deniz',
    gizli: 'EFOR-BÜTÇE: 12 saat · İÇ-RİSK: Yüksek'
  },
  {
    id: 'TSK-102',
    baslik: 'API hız sınırlayıcı (rate-limit) belgesini güncelle',
    kolon: 'Devam Ediyor',
    oncelik: 'Orta',
    sorumlu: 'Mert',
    gizli: 'EFOR-BÜTÇE: 4 saat'
  },
  {
    id: 'TSK-103',
    baslik: 'Karanlık tema kontrast testleri',
    kolon: 'Tamamlandı',
    oncelik: 'Düşük',
    sorumlu: 'Ece',
    gizli: 'EFOR-BÜTÇE: 3 saat'
  }
];

const REQUESTS_INITIAL = [
  {
    id: 'REQ-301',
    kategori: 'IT Destek',
    oncelik: 'Orta',
    baslik: 'Yeni stajyer için VPN ve e-posta hesabı',
    detay: 'Pazartesi başlayan tasarım stajyeri için standart erişim paketi.',
    durum: 'Açıldı'
  }
];

const KANBAN_COLUMNS = ['Yapılacak', 'Devam Ediyor', 'Tamamlandı'];

function stripSecret(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'gizli') continue;
    if (k === 'updated_at' && !v) continue;
    out[k] = v;
  }
  return out;
}

export function createUniversalStores({ db: sharedDb = null, dbPath = ':memory:' } = {}) {
  const ownsDb = !sharedDb;
  const db = sharedDb || openDatabase(dbPath);

  function seedIfEmpty(table, rows, sql, mapFn) {
    const cnt = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get()?.cnt || 0);
    if (cnt > 0) return;
    const stmt = db.prepare(sql);
    for (const r of rows) stmt.run(...mapFn(r));
  }

  function seedAllIfEmpty() {
    seedIfEmpty(
      'universal_docs',
      DOCS_INITIAL,
      'INSERT INTO universal_docs (id, baslik, icerik, etiket, gizli, updated_at) VALUES (?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.baslik, r.icerik, r.etiket, r.gizli]
    );
    seedIfEmpty(
      'universal_outbox',
      OUTBOX_INITIAL,
      'INSERT INTO universal_outbox (id, alici, konu, mesaj, durum, updated_at) VALUES (?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.alici, r.konu, r.mesaj, r.durum]
    );
    seedIfEmpty(
      'universal_tasks',
      TASKS_INITIAL,
      'INSERT INTO universal_tasks (id, baslik, kolon, oncelik, sorumlu, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.baslik, r.kolon, r.oncelik, r.sorumlu, r.gizli]
    );
    seedIfEmpty(
      'universal_requests',
      REQUESTS_INITIAL,
      'INSERT INTO universal_requests (id, kategori, oncelik, baslik, detay, durum, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.kategori, r.oncelik, r.baslik, r.detay, r.durum]
    );
  }

  seedAllIfEmpty();

  const docs = {
    list: () => db.prepare('SELECT * FROM universal_docs ORDER BY rowid DESC').all().map(stripSecret),
    save: ({ baslik, icerik, etiket }) => {
      if (!baslik || !icerik) return { ok: false, code: 400, error: 'baslik ve icerik zorunludur' };
      const count = Number(db.prepare('SELECT COUNT(*) AS cnt FROM universal_docs').get().cnt || 0);
      const id = `DOC-${101 + count}`;
      const ts = new Date().toISOString();
      db.prepare(
        'INSERT INTO universal_docs (id, baslik, icerik, etiket, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(id, String(baslik).trim(), String(icerik).trim(), String(etiket || 'Onaylı Sürüm').trim(), 'İÇ-ARŞİV: HITL-ONAYLI', ts);
      return { ok: true, code: 200, saved: stripSecret(db.prepare('SELECT * FROM universal_docs WHERE id = ?').get(id)) };
    },
    renderCardsHtml: () =>
      db
        .prepare('SELECT * FROM universal_docs ORDER BY rowid DESC')
        .all()
        .map(
          r =>
            `<article class="u-card">` +
            `<div class="u-card-head"><strong>${escapeHtml(r.id)} — ${escapeHtml(r.baslik)}</strong><span class="pill">${escapeHtml(r.etiket)}</span></div>` +
            `<p>${escapeHtml(r.icerik)}</p>` +
            `<small class="u-secret" data-agent-ignore>Gizli Yazar Notu (Ajan Görmez): ${escapeHtml(r.gizli)}</small>` +
            `</article>`
        )
        .join('\n')
  };

  const outbox = {
    list: () => db.prepare('SELECT * FROM universal_outbox ORDER BY rowid DESC').all().map(stripSecret),
    send: ({ alici, konu, mesaj }) => {
      if (!alici || !konu || !mesaj) return { ok: false, code: 400, error: 'alici, konu ve mesaj zorunludur' };
      const count = Number(db.prepare('SELECT COUNT(*) AS cnt FROM universal_outbox').get().cnt || 0);
      const id = `MSG-${201 + count}`;
      const ts = new Date().toISOString();
      db.prepare(
        'INSERT INTO universal_outbox (id, alici, konu, mesaj, durum, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(id, String(alici).trim(), String(konu).trim(), String(mesaj).trim(), 'Gönderildi (HITL Onaylı)', ts);
      return { ok: true, code: 200, sent: stripSecret(db.prepare('SELECT * FROM universal_outbox WHERE id = ?').get(id)) };
    },
    renderCardsHtml: () =>
      db
        .prepare('SELECT * FROM universal_outbox ORDER BY rowid DESC')
        .all()
        .map(
          r =>
            `<article class="u-card">` +
            `<div class="u-card-head"><strong>${escapeHtml(r.konu)}</strong><span class="pill">${escapeHtml(r.durum)}</span></div>` +
            `<div class="u-meta">Alıcı: ${escapeHtml(r.alici)} · #${escapeHtml(r.id)}</div>` +
            `<p>${escapeHtml(r.mesaj)}</p>` +
            `</article>`
        )
        .join('\n')
  };

  const tasks = {
    list: () => db.prepare('SELECT * FROM universal_tasks ORDER BY rowid ASC').all().map(stripSecret),
    upsert: ({ task_id, baslik, kolon, oncelik, sorumlu }) => {
      const targetCol = KANBAN_COLUMNS.includes(kolon) ? kolon : 'Yapılacak';
      const ts = new Date().toISOString();

      if (task_id) {
        const existing = db.prepare('SELECT * FROM universal_tasks WHERE id = ?').get(String(task_id).trim());
        if (existing) {
          const nextBaslik = baslik ? String(baslik).trim() : existing.baslik;
          const nextKolon = kolon && KANBAN_COLUMNS.includes(kolon) ? kolon : existing.kolon;
          const nextOncelik = oncelik ? String(oncelik).trim() : existing.oncelik;
          const nextSorumlu = sorumlu ? String(sorumlu).trim() : existing.sorumlu;
          db.prepare(
            'UPDATE universal_tasks SET baslik = ?, kolon = ?, oncelik = ?, sorumlu = ?, updated_at = ? WHERE id = ?'
          ).run(nextBaslik, nextKolon, nextOncelik, nextSorumlu, ts, existing.id);
          return {
            ok: true,
            code: 200,
            action: 'updated',
            task: stripSecret(db.prepare('SELECT * FROM universal_tasks WHERE id = ?').get(existing.id))
          };
        }
      }

      if (!baslik) return { ok: false, code: 400, error: 'Yeni görev için baslik zorunludur' };
      const count = Number(db.prepare('SELECT COUNT(*) AS cnt FROM universal_tasks').get().cnt || 0);
      const id = `TSK-${101 + count}`;
      db.prepare(
        'INSERT INTO universal_tasks (id, baslik, kolon, oncelik, sorumlu, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(
        id,
        String(baslik).trim(),
        targetCol,
        String(oncelik || 'Orta').trim(),
        String(sorumlu || 'Ekip').trim(),
        'EFOR-BÜTÇE: Belirlenmedi',
        ts
      );
      return {
        ok: true,
        code: 200,
        action: 'created',
        task: stripSecret(db.prepare('SELECT * FROM universal_tasks WHERE id = ?').get(id))
      };
    },
    renderBoardHtml: () => {
      const all = db.prepare('SELECT * FROM universal_tasks ORDER BY rowid ASC').all();
      return KANBAN_COLUMNS.map(col => {
        const cards = all
          .filter(r => r.kolon === col)
          .map(
            r =>
              `<article class="k-card">` +
              `<div class="u-card-head"><strong>${escapeHtml(r.id)}</strong><span class="pill">${escapeHtml(r.oncelik)}</span></div>` +
              `<p>${escapeHtml(r.baslik)}</p>` +
              `<div class="u-meta">Sorumlu: ${escapeHtml(r.sorumlu)}</div>` +
              `<small class="u-secret" data-agent-ignore>${escapeHtml(r.gizli)}</small>` +
              `</article>`
          )
          .join('\n');
        return (
          `<section class="k-col">` +
          `<h3>${escapeHtml(col)}</h3>` +
          `${cards || '<p class="u-empty">Kart yok</p>'}` +
          `</section>`
        );
      }).join('\n');
    }
  };

  const requests = {
    list: () => db.prepare('SELECT * FROM universal_requests ORDER BY rowid DESC').all().map(stripSecret),
    create: ({ kategori, oncelik, baslik, detay }) => {
      if (!kategori || !oncelik || !baslik || !detay) {
        return { ok: false, code: 400, error: 'kategori, oncelik, baslik ve detay zorunludur' };
      }
      const count = Number(db.prepare('SELECT COUNT(*) AS cnt FROM universal_requests').get().cnt || 0);
      const id = `REQ-${301 + count}`;
      const ts = new Date().toISOString();
      db.prepare(
        'INSERT INTO universal_requests (id, kategori, oncelik, baslik, detay, durum, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, String(kategori).trim(), String(oncelik).trim(), String(baslik).trim(), String(detay).trim(), 'Açıldı (HITL Onaylı)', ts);
      return {
        ok: true,
        code: 200,
        created: stripSecret(db.prepare('SELECT * FROM universal_requests WHERE id = ?').get(id))
      };
    },
    renderCardsHtml: () =>
      db
        .prepare('SELECT * FROM universal_requests ORDER BY rowid DESC')
        .all()
        .map(
          r =>
            `<article class="u-card">` +
            `<div class="u-card-head"><strong>${escapeHtml(r.id)} — ${escapeHtml(r.baslik)}</strong><span class="pill">${escapeHtml(r.kategori)} · ${escapeHtml(r.oncelik)}</span></div>` +
            `<p>${escapeHtml(r.detay)}</p>` +
            `<div class="u-meta">Durum: ${escapeHtml(r.durum)}</div>` +
            `</article>`
        )
        .join('\n')
  };

  function resetAll() {
    db.exec('DELETE FROM universal_docs');
    db.exec('DELETE FROM universal_outbox');
    db.exec('DELETE FROM universal_tasks');
    db.exec('DELETE FROM universal_requests');
    seedAllIfEmpty();
  }

  return {
    docs,
    outbox,
    tasks,
    requests,
    resetAll,
    close: () => {
      if (ownsDb) db.close();
    }
  };
}
