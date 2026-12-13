// src/domain-stores.mjs — SQLite (node:sqlite) Destekli Demo Showcase Dikey Domain Depoları (sıfır bağımlılık)
import { escapeHtml } from './verify.mjs';
import { openDatabase } from './sqlite-db.mjs';

const CLINICAL_INITIAL = [
  { id: 'ORD-201', ilac_veya_tetkik: 'Varfarin 5 mg (1x1)', tur: 'Mevcut İlaç', durum: 'Aktif', not_gizli: 'TC: 12345678901' },
  { id: 'ORD-202', ilac_veya_tetkik: 'Metformin 1000 mg (2x1)', tur: 'Mevcut İlaç', durum: 'Aktif', not_gizli: 'Tel: 0532-000-0000' },
  { id: 'ORD-203', ilac_veya_tetkik: 'INR Kontrol Tetkiki', tur: 'Laboratuvar', durum: 'Planlandı', not_gizli: 'Adres: Kadıköy/İstanbul' }
];

const DEVOPS_INITIAL = [
  { id: 'payment-api', ortam: 'prod-eu', hata_orani: '14.2%', gecikme_ms: 1840, durum: 'Degraded', secret_gizli: 'STRIPE_KEY=sk_live_999' },
  { id: 'auth-service', ortam: 'prod-eu', hata_orani: '0.1%', gecikme_ms: 42, durum: 'Healthy', secret_gizli: 'JWT_SECRET=topsecret42' },
  { id: 'search-worker', ortam: 'prod-eu', hata_orani: '0.4%', gecikme_ms: 115, durum: 'Healthy', secret_gizli: 'ES_TOKEN=tok_abc123' }
];

const CLAIMS_INITIAL = [
  { id: 'CLM-501', kategori: 'Fiş / Gider', aciklama: 'Ofis kırtasiye alışverişi', tutar: '1.450 TL', durum: 'Onaylandı', gizli: 'VERGİ-DAİRESİ-İÇ-NOT' }
];

const LEGAL_INITIAL = [
  { id: 'MD-4', madde: 'Madde 4 — Sorumluluk Sınırı', risk: 'Yüksek', durum: 'İnceleniyor', gizli: 'MÜVEKKİL-TAVAN-BÜTÇE: 250K' },
  { id: 'MD-7', madde: 'Madde 7 — Fesih Bildirim Süresi', risk: 'Orta', durum: 'Beklemede', gizli: 'İÇ-AVUKAT-NOTU: ESNEK' }
];

const CRM_INITIAL = [
  { id: 'SIP-8841', musteri: 'Selin Kaya', urun: 'Kablosuz Kulaklık Pro', tutar: '3.200 TL', durum: 'Teslim Edildi', gizli: 'KART: ****-4821 | FRAUD: 0.04' },
  { id: 'SIP-8845', musteri: 'Murat Demir', urun: 'Mekanik Klavye', tutar: '2.750 TL', durum: 'Kargoda', gizli: 'KART: ****-9104 | FRAUD: 0.12' }
];

const SAP_INITIAL = [
  { id: 'PM-4101', ekipman: 'P-204A Ham Petrol Pompası', telemetri: 'Titreşim 9.8 mm/s (Eşik: 4.5) · 118°C', oncelik: 'Kritik', durum: 'Poleposition Alarmı', gizli: 'TEDARİKÇİ-İSKONTO: %22 | SÖZLEŞME-CEZA: 50K' },
  { id: 'PM-4102', ekipman: 'K-102 Gaz Kompresörü', telemetri: 'Basınç Normal · 68°C', oncelik: 'Normal', durum: 'Planlı Bakım', gizli: 'PERSONEL-SİCİL: 90412' },
  { id: 'MM-7704', ekipman: 'Mekanik Salmastra Yedek (MS-204)', telemetri: 'Depo Stok: 1 adet (Min: 3)', oncelik: 'Yüksek', durum: 'Stok Kritik', gizli: 'BİRİM-MALİYET-SIRRI: 4.800 EUR' }
];

const SOC_INITIAL = [
  { id: 'INC-901', kaynak: 'Poleposition OT-IDS', hedef: 'HMI-Unit-03 (Rafineri Ünite-3)', bulgu: 'Yetkisiz Modbus TCP yazma girişimi (192 paket/dk)', siddet: 'Kritik', durum: 'Açık', gizli: 'PLC_IP=10.44.8.19 | FW_TOKEN=fw_live_8831' },
  { id: 'INC-902', kaynak: 'SIEM / Active Directory', hedef: 'svc_contractor_07', bulgu: 'Mesai dışı VPN + 14 başarısız MFA denemesi', siddet: 'Yüksek', durum: 'İnceleniyor', gizli: 'HASH=sha256:9f82a... | VPN_PSK=secret99' }
];

function stripKey(row, secretKey) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === secretKey) continue;
    if (k === 'updated_at' && !v) continue;
    out[k] = v;
  }
  return out;
}

export function createShowcaseStores({ db: sharedDb = null, dbPath = ':memory:' } = {}) {
  const ownsDb = !sharedDb;
  const db = sharedDb || openDatabase(dbPath);

  function seedIfEmpty(table, rows, insertSql, mapParams) {
    const cnt = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get()?.cnt || 0);
    if (cnt > 0) return;
    const stmt = db.prepare(insertSql);
    for (const r of rows) stmt.run(...mapParams(r));
  }

  function seedAllIfEmpty() {
    seedIfEmpty(
      'clinical_orders',
      CLINICAL_INITIAL,
      'INSERT INTO clinical_orders (id, ilac_veya_tetkik, tur, durum, not_gizli, updated_at) VALUES (?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.ilac_veya_tetkik, r.tur, r.durum, r.not_gizli]
    );
    seedIfEmpty(
      'devops_services',
      DEVOPS_INITIAL,
      'INSERT INTO devops_services (id, ortam, hata_orani, gecikme_ms, durum, secret_gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.ortam, r.hata_orani, r.gecikme_ms, r.durum, r.secret_gizli]
    );
    seedIfEmpty(
      'claims',
      CLAIMS_INITIAL,
      'INSERT INTO claims (id, kategori, aciklama, tutar, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.kategori, r.aciklama, r.tutar, r.durum, r.gizli]
    );
    seedIfEmpty(
      'legal_notes',
      LEGAL_INITIAL,
      'INSERT INTO legal_notes (id, madde, risk, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.madde, r.risk, r.durum, r.gizli]
    );
    seedIfEmpty(
      'crm_orders',
      CRM_INITIAL,
      'INSERT INTO crm_orders (id, musteri, urun, tutar, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.musteri, r.urun, r.tutar, r.durum, r.gizli]
    );
    seedIfEmpty(
      'sap_orders',
      SAP_INITIAL,
      'INSERT INTO sap_orders (id, ekipman, telemetri, oncelik, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.ekipman, r.telemetri, r.oncelik, r.durum, r.gizli]
    );
    seedIfEmpty(
      'soc_incidents',
      SOC_INITIAL,
      'INSERT INTO soc_incidents (id, kaynak, hedef, bulgu, siddet, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
      r => [r.id, r.kaynak, r.hedef, r.bulgu, r.siddet, r.durum, r.gizli]
    );
  }

  seedAllIfEmpty();

  return {
    clinical: {
      list: () => db.prepare('SELECT * FROM clinical_orders ORDER BY rowid').all().map(r => stripKey(r, 'not_gizli')),
      listWithSecrets: () => db.prepare('SELECT * FROM clinical_orders ORDER BY rowid').all().map(r => ({ ...r, not: r.not_gizli })),
      addOrder({ ilac_veya_tetkik, tur = 'Yeni İstem', durum = 'Onaylandı' }) {
        const name = String(ilac_veya_tetkik || '').trim();
        if (!name) return { ok: false, code: 400, error: 'ilac_veya_tetkik alanı zorunludur' };
        const cnt = Number(db.prepare('SELECT COUNT(*) AS cnt FROM clinical_orders').get()?.cnt || 0);
        const id = `ORD-${200 + cnt + 1}`;
        const ts = new Date().toISOString();
        db.prepare(
          'INSERT INTO clinical_orders (id, ilac_veya_tetkik, tur, durum, not_gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(id, name, String(tur), String(durum), 'KVKK-KORUMALI', ts);
        const created = stripKey(db.prepare('SELECT * FROM clinical_orders WHERE id = ?').get(id), 'not_gizli');
        return { ok: true, code: 200, created };
      },
      renderRowsHtml: () =>
        db
          .prepare('SELECT * FROM clinical_orders ORDER BY rowid')
          .all()
          .map(
            r =>
              `        <tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.ilac_veya_tetkik)}</td><td>${escapeHtml(r.tur)}</td><td>${escapeHtml(r.durum)}</td><td data-agent-ignore>${escapeHtml(r.not_gizli)}</td></tr>`
          )
          .join('\n')
    },

    devops: {
      list: () => db.prepare('SELECT * FROM devops_services ORDER BY rowid').all().map(r => stripKey(r, 'secret_gizli')),
      listWithSecrets: () => db.prepare('SELECT * FROM devops_services ORDER BY rowid').all().map(r => ({ ...r, secret: r.secret_gizli })),
      action({ service_id, aksiyon }) {
        const sid = String(service_id || '').trim();
        const act = String(aksiyon || '').trim();
        if (!sid || !act) return { ok: false, code: 400, error: 'service_id ve aksiyon zorunludur' };
        const svc = db.prepare('SELECT * FROM devops_services WHERE id = ?').get(sid);
        if (!svc) return { ok: false, code: 404, error: `Servis bulunamadı: ${sid}` };
        const previous = { id: svc.id, durum: svc.durum, hata_orani: svc.hata_orani };
        const ts = new Date().toISOString();
        db.prepare('UPDATE devops_services SET durum = ?, hata_orani = ?, gecikme_ms = ?, updated_at = ? WHERE id = ?').run(
          `Recovered (${act})`,
          '0.2%',
          58,
          ts,
          sid
        );
        const updated = stripKey(db.prepare('SELECT * FROM devops_services WHERE id = ?').get(sid), 'secret_gizli');
        return { ok: true, code: 200, previous, updated };
      },
      renderRowsHtml: () =>
        db
          .prepare('SELECT * FROM devops_services ORDER BY rowid')
          .all()
          .map(
            r =>
              `        <tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.ortam)}</td><td>${escapeHtml(r.hata_orani)}</td><td>${escapeHtml(r.gecikme_ms)} ms</td><td>${escapeHtml(r.durum)}</td><td data-agent-ignore>${escapeHtml(r.secret_gizli)}</td></tr>`
          )
          .join('\n')
    },

    claims: {
      list: () => db.prepare('SELECT * FROM claims ORDER BY rowid').all().map(r => stripKey(r, 'gizli')),
      listWithSecrets: () => db.prepare('SELECT * FROM claims ORDER BY rowid').all().map(r => ({ ...r })),
      create({ kategori, aciklama, tutar = 'Belirtilmedi' }) {
        const desc = String(aciklama || '').trim();
        if (!desc) return { ok: false, code: 400, error: 'aciklama alanı zorunludur' };
        const cnt = Number(db.prepare('SELECT COUNT(*) AS cnt FROM claims').get()?.cnt || 0);
        const id = `CLM-${500 + cnt + 1}`;
        const ts = new Date().toISOString();
        db.prepare(
          'INSERT INTO claims (id, kategori, aciklama, tutar, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(id, String(kategori || 'Görsel İnceleme'), desc, String(tutar || 'Belirtilmedi'), 'Kayıt Açıldı', 'İÇ-EKSPERTİZ-KODU', ts);
        const created = stripKey(db.prepare('SELECT * FROM claims WHERE id = ?').get(id), 'gizli');
        return { ok: true, code: 200, created };
      },
      renderRowsHtml: () =>
        db
          .prepare('SELECT * FROM claims ORDER BY rowid')
          .all()
          .map(
            r =>
              `        <tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.kategori)}</td><td>${escapeHtml(r.aciklama)}</td><td>${escapeHtml(r.tutar)}</td><td>${escapeHtml(r.durum)}</td><td data-agent-ignore>${escapeHtml(r.gizli)}</td></tr>`
          )
          .join('\n')
    },

    legal: {
      list: () => db.prepare('SELECT * FROM legal_notes ORDER BY rowid').all().map(r => stripKey(r, 'gizli')),
      listWithSecrets: () => db.prepare('SELECT * FROM legal_notes ORDER BY rowid').all().map(r => ({ ...r })),
      addRevision({ madde_id, oneri, risk = 'Orta' }) {
        const mid = String(madde_id || '').trim();
        const note = String(oneri || '').trim();
        if (!mid || !note) return { ok: false, code: 400, error: 'madde_id ve oneri zorunludur' };
        const ts = new Date().toISOString();
        const durumText = `Revize İşlendi: ${note.slice(0, 60)}`;
        const existing = db.prepare('SELECT * FROM legal_notes WHERE id = ?').get(mid);
        if (existing) {
          db.prepare('UPDATE legal_notes SET risk = ?, durum = ?, updated_at = ? WHERE id = ?').run(
            String(risk),
            durumText,
            ts,
            mid
          );
          const updated = stripKey(db.prepare('SELECT * FROM legal_notes WHERE id = ?').get(mid), 'gizli');
          return { ok: true, code: 200, updated };
        }
        db.prepare(
          'INSERT INTO legal_notes (id, madde, risk, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(mid, mid, String(risk), durumText, 'MÜVEKKİL-GİZLİ', ts);
        const created = stripKey(db.prepare('SELECT * FROM legal_notes WHERE id = ?').get(mid), 'gizli');
        return { ok: true, code: 200, created };
      },
      renderRowsHtml: () =>
        db
          .prepare('SELECT * FROM legal_notes ORDER BY rowid')
          .all()
          .map(
            r =>
              `        <tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.madde)}</td><td>${escapeHtml(r.risk)}</td><td>${escapeHtml(r.durum)}</td><td data-agent-ignore>${escapeHtml(r.gizli)}</td></tr>`
          )
          .join('\n')
    },

    crm: {
      list: () => db.prepare('SELECT * FROM crm_orders ORDER BY rowid').all().map(r => stripKey(r, 'gizli')),
      listWithSecrets: () => db.prepare('SELECT * FROM crm_orders ORDER BY rowid').all().map(r => ({ ...r })),
      processRefund({ order_id, islem }) {
        const oid = String(order_id || '').trim();
        const act = String(islem || '').trim();
        if (!oid || !act) return { ok: false, code: 400, error: 'order_id ve islem zorunludur' };
        const ord = db.prepare('SELECT * FROM crm_orders WHERE id = ?').get(oid);
        if (!ord) return { ok: false, code: 404, error: `Sipariş bulunamadı: ${oid}` };
        const previous = { id: ord.id, durum: ord.durum };
        const ts = new Date().toISOString();
        db.prepare('UPDATE crm_orders SET durum = ?, updated_at = ? WHERE id = ?').run(act, ts, oid);
        const updated = stripKey(db.prepare('SELECT * FROM crm_orders WHERE id = ?').get(oid), 'gizli');
        return { ok: true, code: 200, previous, updated };
      },
      renderRowsHtml: () =>
        db
          .prepare('SELECT * FROM crm_orders ORDER BY rowid')
          .all()
          .map(
            r =>
              `        <tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.musteri)}</td><td>${escapeHtml(r.urun)}</td><td>${escapeHtml(r.tutar)}</td><td>${escapeHtml(r.durum)}</td><td data-agent-ignore>${escapeHtml(r.gizli)}</td></tr>`
          )
          .join('\n')
    },

    sap: {
      list: () => db.prepare('SELECT * FROM sap_orders ORDER BY rowid').all().map(r => stripKey(r, 'gizli')),
      listWithSecrets: () => db.prepare('SELECT * FROM sap_orders ORDER BY rowid').all().map(r => ({ ...r })),
      createOrder({ ekipman, islem_tipi = 'IW31 Acil İş Emri', oncelik = 'Kritik', aciklama = '' }) {
        const eq = String(ekipman || '').trim();
        if (!eq) return { ok: false, code: 400, error: 'ekipman alanı zorunludur' };
        const cnt = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sap_orders').get()?.cnt || 0);
        const prefix = String(islem_tipi).toUpperCase().includes('ME51N') ? 'MM' : 'PM';
        const id = `${prefix}-${4100 + cnt + 1}`;
        const ts = new Date().toISOString();
        db.prepare(
          'INSERT INTO sap_orders (id, ekipman, telemetri, oncelik, durum, gizli, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(id, eq, String(aciklama || islem_tipi), String(oncelik), `SAP Kaydı Açıldı (${islem_tipi})`, 'SAP-GİZLİ-MALİYET-MERKEZİ', ts);
        const created = stripKey(db.prepare('SELECT * FROM sap_orders WHERE id = ?').get(id), 'gizli');
        return { ok: true, code: 200, created };
      },
      renderRowsHtml: () =>
        db
          .prepare('SELECT * FROM sap_orders ORDER BY rowid')
          .all()
          .map(
            r =>
              `        <tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.ekipman)}</td><td>${escapeHtml(r.telemetri)}</td><td>${escapeHtml(r.oncelik)}</td><td>${escapeHtml(r.durum)}</td><td data-agent-ignore>${escapeHtml(r.gizli)}</td></tr>`
          )
          .join('\n')
    },

    soc: {
      list: () => db.prepare('SELECT * FROM soc_incidents ORDER BY rowid').all().map(r => stripKey(r, 'gizli')),
      listWithSecrets: () => db.prepare('SELECT * FROM soc_incidents ORDER BY rowid').all().map(r => ({ ...r })),
      contain({ incident_id, mudahale }) {
        const iid = String(incident_id || '').trim();
        const act = String(mudahale || '').trim();
        if (!iid || !act) return { ok: false, code: 400, error: 'incident_id ve mudahale zorunludur' };
        const inc = db.prepare('SELECT * FROM soc_incidents WHERE id = ?').get(iid);
        if (!inc) return { ok: false, code: 404, error: `SOC olayı bulunamadı: ${iid}` };
        const previous = { id: inc.id, durum: inc.durum };
        const ts = new Date().toISOString();
        db.prepare('UPDATE soc_incidents SET durum = ?, updated_at = ? WHERE id = ?').run(
          `Müdahale Uygulandı (${act})`,
          ts,
          iid
        );
        const updated = stripKey(db.prepare('SELECT * FROM soc_incidents WHERE id = ?').get(iid), 'gizli');
        return { ok: true, code: 200, previous, updated };
      },
      renderRowsHtml: () =>
        db
          .prepare('SELECT * FROM soc_incidents ORDER BY rowid')
          .all()
          .map(
            r =>
              `        <tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.kaynak)}</td><td>${escapeHtml(r.hedef)}</td><td>${escapeHtml(r.bulgu)}</td><td>${escapeHtml(r.siddet)}</td><td>${escapeHtml(r.durum)}</td><td data-agent-ignore>${escapeHtml(r.gizli)}</td></tr>`
          )
          .join('\n')
    },

    resetAll() {
      db.exec('BEGIN');
      try {
        for (const t of ['clinical_orders', 'devops_services', 'claims', 'legal_notes', 'crm_orders', 'sap_orders', 'soc_incidents']) {
          db.exec(`DELETE FROM ${t}`);
        }
        seedAllIfEmpty();
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    close() {
      if (ownsDb) db.close();
    }
  };
}
