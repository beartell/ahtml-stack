// test/showcase.test.mjs — Tüm Demo Showcase .cproc sözleşmeleri ve dikey depolar için birim testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcedureRegistry } from '../src/cproc-loader.mjs';
import { createShowcaseStores } from '../src/domain-stores.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CPROCS_DIR = path.resolve(__dirname, '..', 'cprocs');

const EXPECTED_PROCS = [
  'fatura-analiz',
  'hizli-yorum',
  'klinik-karar',
  'klinik-etkilesim',
  'devops-runbook',
  'gorsel-analiz',
  'hukuk-sozlesme',
  'destek-triage',
  'destek-politika',
  'sokratik-egitmen',
  'sap-bakim',
  'sap-isg-kontrol',
  'soc-olay'
];

test('cprocs/ altındaki tüm 13 dikey domain sözleşmesi hatasız yüklenir ve doğrulanır', async () => {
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
    for (const id of EXPECTED_PROCS) {
      assert.ok(loaded.includes(id), `Eksik prosedür: ${id}`);
      const proc = registry.get(id);
      assert.ok(proc.allowed_templates.length >= 1);
      assert.ok(Object.keys(proc.slots).length >= 1);
    }
  } finally {
    registry.close();
  }
});

test('showcase dikey depoları gizli alanları API çıktısından ayıklar ve XSS-güvenli SSR üretir', () => {
  const stores = createShowcaseStores();

  // Klinik
  assert.equal(stores.clinical.list()[0].not, undefined, 'KVKK notu API çıktısında olmamalı');
  const cRes = stores.clinical.addOrder({ ilac_veya_tetkik: 'HbA1c <script>', tur: 'Laboratuvar' });
  assert.equal(cRes.ok, true);
  assert.ok(!stores.clinical.renderRowsHtml().includes('<script>'));
  assert.ok(stores.clinical.renderRowsHtml().includes('data-agent-ignore'));

  // DevOps
  assert.equal(stores.devops.list()[0].secret, undefined, 'API secret çıktıda olmamalı');
  const dRes = stores.devops.action({ service_id: 'payment-api', aksiyon: 'rollback' });
  assert.equal(dRes.ok, true);
  assert.match(dRes.updated.durum, /Recovered \(rollback\)/);

  // Multimodal Claims
  const mRes = stores.claims.create({ kategori: 'Fiş', aciklama: 'Yakıt fişi', tutar: '950 TL' });
  assert.equal(mRes.ok, true);
  assert.equal(mRes.created.gizli, undefined);

  // Hukuk
  const lRes = stores.legal.addRevision({ madde_id: 'MD-4', oneri: 'Üst limit eklensin', risk: 'Yüksek' });
  assert.equal(lRes.ok, true);
  assert.equal(stores.legal.list()[0].gizli, undefined);

  // E-Ticaret CRM
  const crmRes = stores.crm.processRefund({ order_id: 'SIP-8841', islem: 'İade Başlatıldı' });
  assert.equal(crmRes.ok, true);
  assert.equal(crmRes.updated.durum, 'İade Başlatıldı');
  assert.equal(stores.crm.list()[0].gizli, undefined);

  // SAP ERP (Kritik Altyapı)
  assert.equal(stores.sap.list()[0].gizli, undefined, 'Tedarikçi iskontosu API çıktısında olmamalı');
  const sapRes = stores.sap.createOrder({ ekipman: 'P-204A <script>', islem_tipi: 'IW31 Acil İş Emri' });
  assert.equal(sapRes.ok, true);
  assert.ok(!stores.sap.renderRowsHtml().includes('<script>'));
  assert.ok(stores.sap.renderRowsHtml().includes('data-agent-ignore'));

  // Cyber Security OT/IT SOC
  assert.equal(stores.soc.list()[0].gizli, undefined, 'PLC IP ve FW token API çıktısında olmamalı');
  const socRes = stores.soc.contain({ incident_id: 'INC-902', mudahale: 'Hesap Kilitlendi' });
  assert.equal(socRes.ok, true);
  assert.match(socRes.updated.durum, /Hesap Kilitlendi/);

  // Reset
  stores.resetAll();
  assert.equal(stores.crm.list()[0].durum, 'Teslim Edildi');
  assert.equal(stores.devops.list()[0].durum, 'Degraded');
  assert.equal(stores.soc.list()[1].durum, 'İnceleniyor');
});
