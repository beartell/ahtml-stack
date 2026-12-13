# A-HTML × Beartell BearHive: Kritik Altyapılar ve Üretim Tesisleri (TÜPRAŞ / SOCAR) Mimari & Kullanım Senaryoları

Bu belge, **RFC-0001 (A-HTML)** deklaratif arayüz ve D-V-C-R işlem katmanının, **Beartell BearHive** (Kurum İçi Yapay Zekâ ve Model Yönetişim Altyapısı) ve **Poleposition** (Endüstriyel Veri & Otonom Koruma Platformu) ile **%100 kapalı ağ (Air-Gap)** ortamında nasıl bütünleştiğini ve rafineri/petrokimya ölçeğindeki tesislerde (**ERP/SAP**, **CRM**, **Legal**, **Cyber Security**) nasıl konumlandırılacağını tanımlar.

---

## 1. Neden BearHive + A-HTML Doğal Bir Eşleşmedir?

TÜPRAŞ, SOCAR, enerji iletim/üretim ve savunma sanayii gibi **kritik altyapılarda** üç sert mimari gerçek vardır:

1. **%100 Kapalı Ağ (Air-Gap) & Sıfır Harici Bağımlılık:** İnternete çıkış, bulut LLM API'si veya yüzlerce npm paketine dayanan ağır SPA zincirleri güvenlik onayından geçmez. Hem **BearHive** hem **A-HTML (`0` npm bağımlılığı, ~9 KB `ahtml.js`)** tamamen kapalı ağda ve tam veri egemenliğiyle çalışır.
2. **Model Yönetişimi + Arayüz Yönetişimi:** BearHive, kurum içinde hangi modellerin güvenlik/kalite onayından geçip servis edileceğini denetler. A-HTML ise bu onaylı modellerin **kullanıcı ekranında neyi görebileceğini (`data-agent-ignore`), neyi çizebileceğini (`<template>` + `textContent`) ve hangi yazma aksiyonlarını tetikleyebileceğini (`<dialog role="agent-approval">`)** deterministik olarak kısıtlar.
3. **Eski/Kurumsal Sistemlere Sıfır Maliyetli Entegrasyon:** Tesislerdeki mevcut SAP Fiori/WebGUI, iç CRM, Hukuk DMS, SIEM/SOC ve **Poleposition** operatör ekranları baştan yazılmadan, yalnızca birkaç deklaratif HTML etiketi ve BearHive onaylı `.cproc` sözleşmeleriyle ajansı hale gelir.

---

## 2. 4 Katmanlı Bütünleşik Mimari (Air-Gap)

```mermaid
flowchart TD
    subgraph L4["Katman 4: Kurumsal Web Yüzeyleri (A-HTML — Sıfır Uygulama JS'i)"]
        U1["SAP / ERP Portalı"]
        U2["B2B CRM & Satış"]
        U3["Hukuk DMS"]
        U4["SOC / SIEM & Poleposition"]
    end

    subgraph L3["Katman 3: A-HTML Cognitive Transaction Gateway (D-V-C-R)"]
        GW["SSE Streaming · IncrementalSlotParser · VERIFY Slot Kısıtları"]
        HITL["Zorunlu HITL Onay Kapısı (effect=write)"]
        SSRF["SSRF Köken Beyaz Listesi (TOOL_ALLOWED_ORIGINS)"]
        AUD["JSONL Denetim İzi -> SIEM / BearHive Audit"]
    end

    subgraph L2["Katman 2: BearHive .cproc Yönetişim & Sözleşme Kayıt Defteri"]
        CP1["sap-bakim.cproc"]
        CP2["b2b-crm.cproc"]
        CP3["enerji-hukuk.cproc"]
        CP4["ot-soc-olay.cproc"]
    end

    subgraph L1["Katman 1: Beartell BearHive (On-Premise / Air-Gap Inference)"]
        BH["BearHive Model Yönetişim Kapısı (Onaylı Yerel LLM / Vision)"]
        PP["Beartell Poleposition (PLC / SCADA / Sensör Telemetrisi)"]
    end

    U1 & U2 & U3 & U4 -->|"HTTPS / SSE + data-agent-ignore"| GW
    GW <-->|"Hot-Reload Sözleşme"| CP1 & CP2 & CP3 & CP4
    GW -->|"OpenAI-uyumlu /v1/chat/completions"| BH
    GW --> HITL --> SSRF
    SSRF -->|"Onaylı İç REST / SAP OData / SIEM"| PP
    GW --> AUD
```

### Entegrasyon Noktaları (Teknik Harita)
- **Inference Bağlantısı:** A-HTML Gateway içindeki `LLM_BASE_URL`, doğrudan kurum içi **BearHive API Gateway** uç noktasına (`https://bearhive.tesis.local/v1`) bağlanır. Model yükseltme veya değiştirme işlemi BearHive üzerinden yapılır; kurumsal ekranlardaki HTML'de tek satır değişmez.
- **Sözleşme Yönetişimi:** Departman bazlı `.cproc` dosyaları BearHive'ın onay/versiyon sürecinden geçer; `cproc-loader.mjs` sıcak yükleme sırasında hatalı sürümü reddedip önceki onaylı sürümü korur.
- **Merkezi Denetim (Audit):** A-HTML'in `audit.jsonl` çıktısı (işlem kimliği, departman prosedürü, çağrılan araç, onaylayan kullanıcı kararı, gecikme) doğrudan BearHive denetim havuzuna ve kurum SIEM'ine (QRadar, Splunk, Wazuh vb.) aktarılır.

---

## 3. Departman Bazlı Kullanım Senaryoları (TÜPRAŞ / SOCAR Ölçeği)

### A. ERP (SAP PM / MM / FI) — Bakım, Yedek Parça ve Finans Masası
- **Bağlam (`context`):** SAP PM açık bakım bildirimleri tablosu + **Poleposition**'dan gelen pompa/kompresör titreşim ve sıcaklık anomalileri.
- **Gizlilik Duvarı (`data-agent-ignore`):** Tedarikçi gizli birim fiyat iskontoları, sözleşme ceza oranları, personel sicil/maaş sütunları tarayıcıda maskelenir.
- **A-HTML Akışı:**
  - `effect="read"` araçları (`sap_ekipman_gecmisi`, `poleposition_anomali_oku`) onaysız çalışarak ekipman kök neden özeti ve kritik yedek parça stok kontrolü üretir (`#bakim-ozeti` / `#kritik-ariza-uyari`).
  - Bakım mühendisi arıza notunu yazarken `trigger="idle(1000ms)"` ile benzer geçmiş arızalar ve İSG (İş Sağlığı & Güvenliği) izin gereksinimleri anlık akar.
  - **Zorunlu HITL (`effect="write"`):** SAP PM'de *Acil Bakım İş Emri (IW31)* açmak veya SAP MM'de *Satın Alma Talebi (ME51N)* oluşturmak mutlaka mühendisin `<dialog role="agent-approval">` onayından geçer; onaylandığında SAP OData/RFC uç noktasına yalnızca SSRF beyaz listesinden çıkılır ve ekran tablosu anında yenilenir.

### B. CRM (B2B Enerji / Petrokimya Satış & Bayi Yönetimi)
- **Bağlam (`context`):** Kurumsal alıcı kontratları (havacılık yakıtı, poliolefin, bitüm, akaryakıt bayileri), aylık çekiş kotaları, sevkiyat ve vade tablosu.
- **Gizlilik Duvarı (`data-agent-ignore`):** İç kâr marjı, rafineri maliyet kırılımı, banka teminat mektubu detayları ve dahili risk notları `data-agent-ignore` ile ajandan izole edilir.
- **A-HTML Akışı:**
  - Satış temsilcisi müşteri toplantısı öncesi `memory="session"` ile kontrat sapmalarını ve gecikmiş sevkiyatları özetler.
  - Teklif/e-posta taslağı yazılırken `trigger="idle(1000ms)"` ile ticari politika ve EPDK fiyatlandırma uyumu (`#politika-uygun` / `#politika-ihlali`) canlı denetlenir.
  - **Zorunlu HITL (`effect="write"`):** Ek çekiş kotası açma, vade uzatma talebi veya kredi blokajı kaldırma yalnızca yetkili yöneticinin `<dialog>` onayıyla CRM/SAP SD'ye yazılır.

### C. Legal (Enerji Hukuku, EPDK / Çevre Mevzuatı & EPC Sözleşmeleri)
- **Bağlam (`context`):** Uluslararası ham petrol tedarik sözleşmeleri, rafineri bakım/EPC yüklenici sözleşmeleri, EPDK/Çevre uyum ekleri.
- **Gizlilik Duvarı (`data-agent-ignore`):** Yönetim kurulu müzakere tavanı, gizli tahkim stratejisi ve ticari sır ekleri tarayıcıdan dışarı çıkmaz.
- **A-HTML Akışı:**
  - Çoklu risk şablonlarıyla (`#dusuk-risk`, `#orta-risk`, `#kritik-madde`) mücbir sebep, uluslararası yaptırım (sanctions), çevre tazminatı ve sınırsız sorumluluk klozları madde madde sınıflandırılır.
  - **Zorunlu HITL (`effect="write"`):** Sözleşme yönetim sistemine (DMS) revize kloz veya uyum onayı işlemek yalnızca hukuk müşavirinin `<dialog>` onayıyla gerçekleşir ve tam denetim izine (`audit.jsonl`) kaydedilir.

### D. Cyber Security (SOC & OT/IT Yakınsama — IEC 62443 / KVKK / EPDK)
- **Bağlam (`context`):** IT SIEM alarmları + **Poleposition** üzerinden gelen OT/SCADA/PLC ağ anomalileri ve erişim kayıtları.
- **Gizlilik Duvarı (`data-agent-ignore`):** Ham kimlik bilgileri, API token'ları, kritik PLC IP/ağ topolojisi ve gizli güvenlik anahtarları `data-agent-ignore` ile ajandan tamamen izole edilir.
- **A-HTML Akışı:**
  - `effect="read"` araçları (`siem_olay_getir`, `ot_anomali_sorgula`) onaysız çalışarak MITRE ATT&CK / ICS eşlemesi ve olay özeti (`#olay-ozeti` / `#kritik-tehdit`) üretir.
  - **Zorunlu HITL (`effect="write"`):** Kritik üretim tesisinde yanlış bir otomatik müdahale (ör. yanlış OT segmentini kesmek) tesisi durdurabilir! Bu nedenle *Firewall Kuralı Uygulama*, *Kullanıcı Hesabı Kilitleme* veya *OT İzolasyon Bileti Açma* aksiyonları **kesinlikle SOC analistinin native `<dialog role="agent-approval">` onayından geçmeden çalışmaz**; reddedildiğinde `rollback` uygulanır ve tüm karar saniyesiyle SIEM/BearHive denetim izine işlenir.

---

## 4. Kurumsal Pilot (PoC) Yol Haritası — 2 Haftada Canlıya Çıkış

1. **Hafta 1 (Kapalı Ağ Kurulumu):** Mevcut BearHive sunucusuna A-HTML Gateway'in (`0` dış bağımlılık, tek Node 20+ binary) bağlanması ve SSRF `TOOL_ALLOWED_ORIGINS` listesinin tanımlanması.
2. **Hafta 1–2 (Departman Sözleşmeleri):** Seçilen 1 veya 2 pilot departman (örn. **SAP PM + Poleposition Bakım** ve **SOC Olay Müdahale**) için `.cproc` sözleşmelerinin BearHive yönetişim onayından geçirilmesi.
3. **Hafta 2 (Sıfır-Migration Arayüz & Denetim Doğrulaması):** Mevcut iç web portalına ~9 KB `ahtml.js` ve `<agent>`/`<template>`/`<dialog>` bloklarının eklenmesi; KVKK/gizli alan sızıntı testi (0 sızıntı) ve `audit.jsonl` → SIEM akışının doğrulanması.
