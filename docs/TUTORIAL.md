# A-HTML Geliştirici Rehberi (Tutorial): 5 Dakikada Yeni Bir Kurumsal Uygulama Oluşturma

Bu rehber, **A-HTML (RFC-0001 v0.2)** yığınında yeni bir **İnsan + Yapay Zeka Ortak Çalışma Ekranının** sıfırdan nasıl geliştirildiğini adım adım gösterir.

**Örnek Uygulama:** **Satın Alma Teklif Değerlendirme Masası (`teklif-onay`)**
- Tedarikçi tekliflerini analiz eder (`#oneri-karti` / `#risk-uyari`).
- Gizli **hedef bütçe** sütununu tarayıcıda gizler (`data-agent-ignore`).
- Satın alma uzmanının `<dialog>` HITL onayıyla teklifi onaylar (`effect="write"`).
- **İstemci tarafında yazılan uygulama JavaScript kodu: `0` satır.**

---

## Geliştirme Akışının 4 Adımı

A-HTML'de klasik SPA geliştirme gibi React bileşenleri, SSE ayrıştırıcıları, state store'lar veya modal mantığı yazmazsınız. Geliştirme her zaman şu **4 net adımdan** oluşur:

1. **Adım 1 — Sözleşmeyi Yaz (`cprocs/*.cproc`):** Prompt, model limitleri, izinli şablonlar, slot kısıtları ve HTTP araçları.
2. **Adım 2 — Domain HTTP Uç Noktasını Hazırla (Mevcut Backend / REST):** Modelin onay sonrası çağıracağı mevcut API (ör. SAP, ERP, Node/Python/Java servisi).
3. **Adım 3 — Deklaratif HTML Sayfasını Yaz (`public/demos/*.html`):** `<agent>`, `<tool>`, `<form action="agent:#...">`, `<template>` ve `<dialog role="agent-approval">`.
4. **Adım 4 — Doğrula & İzle:** Hot-reload ile anında dene, `npm test` ile sözleşmeyi doğrula, `/audit` üzerinden denetim izini incele.

---

## Adım 1: Cognitive Procedure Sözleşmesini Oluştur (`cprocs/teklif-onay.cproc`)

`cprocs/` dizinine yeni bir `.cproc` dosyası açtığınız anda çalışan gateway bunu **`fs.watch` ile sunucuyu yeniden başlatmadan** sıcak yükler (dosyada hata varsa önceki geçerli sürüm korunur).

```toml
# cprocs/teklif-onay.cproc
[procedure]
id = "teklif-onay"
version = "0.1"
mode = "structured-slot"

[model]
profile = "local-default"
temperature = 0.1
max_tokens = 2048
timeout_ms = 45000
max_tool_hops = 3

[system]
instruction = """
Sen kurumsal satın alma analistisin. Yalnızca yukarıdaki teklif tablosuna dayanarak Türkçe, kısa ve kanıta dayalı yanıt ver.

KURALLAR:
1. Kullanıcı bir teklifi onaylamak veya reddetmek istiyorsa ("onayla", "reddet", "seç"), doğrudan teklif_karar_ver aracını çağır.
2. Yalnızca karşılaştırma veya özet isteniyorsa araç çağırmadan yanıtla.
3. Teslimat gecikmesi veya fiyat riski varsa "risk-uyari", normal karşılaştırma için "oneri-karti" şablonunu seç.
4. Hedef bütçe sorulursa asla tahmin etme; "Hedef bütçe bilgisi gizlilik gereği ajana kapalıdır." de.
"""

[contract]
allowed_templates = ["oneri-karti", "risk-uyari"]
slots = { baslik = "string(max=120)", icerik = "string", kaynak = "string(max=120)" }

[[tools]]
name = "teklif_karar_ver"
description = "Satın alma uzmanı onayıyla belirtilen teklifin durumunu günceller."
endpoint = "/internal/procurement/decision"
method = "POST"
effect = "write"
params = { teklif_id = "string(Teklif ID ör. TKL-101)", karar = "string(Onaylandı veya Reddedildi)" }
```

> **Dikkat Edilecek Kurallar:**
> - `effect = "write"` her zaman native `<dialog>` insan onayını zorunlu kılar.
> - `slots = { baslik = "string(max=120)", ... }` sınırları `VERIFY` katmanında deterministik olarak denetlenir; ihlalde işlem `rollback` olur.
> - Eğer `endpoint` harici bir iç servise (ör. `https://erp.sirket.local/api/offers`) gidiyorsa `.env` içinde `TOOL_ALLOWED_ORIGINS=https://erp.sirket.local` tanımlanmalıdır (SSRF koruması).

---

## Adım 2: Arka Uç (Domain API) Uç Noktası

A-HTML, veritabanına doğrudan ham SQL açmaz; **mevcut yetkili HTTP uç noktanızı** çağırır. Örneğin:

- `POST /internal/procurement/decision` → `{ "teklif_id": "TKL-101", "karar": "Onaylandı" }` gövdesini alır, iş kurallarını ve yetkileri kontrol eder, kaydı günceller ve JSON döner:
  ```json
  { "ok": true, "updated": { "id": "TKL-101", "durum": "Onaylandı" } }
  ```
- Sayfa `GET /demos/teklif.html` olarak sunulduğunda sunucu (SSR) tablo satırlarını HTML kaçışlı (`escapeHtml`) olarak üretir. Yazma aracı `commit` (`mutated: true`) döndüğünde `ahtml.js` tabloyu sunucudan otomatik ve XSS-güvenli biçimde yeniler.

*(Mevcut bir PHP, Django, Spring, .NET veya SAP uygulamanız varsa yeni bir backend yazmanıza bile gerek yoktur — doğrudan o uygulamanın REST uç noktasını `endpoint` alanına yazarsınız.)*

---

## Adım 3: Sıfır Uygulama JS'li HTML Sayfasını Yaz (`public/demos/teklif.html`)

Tek gereken, standart HTML içine `<script type="module" src="/ahtml.js"></script>` eklemek ve 6 deklaratif öğeyi yerleştirmektir:

```html
<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8">
  <title>Satın Alma Teklif Değerlendirme</title>
  <link rel="stylesheet" href="/showcase.css">

  <!-- 1. Ajan ve Yetki Beyanı (Prompt ve model adı burada YOKTUR) -->
  <agent id="satinalma-ajani"
         src="/cproc/teklif-onay"
         memory="session"
         context="#teklif-tablosu"
         allow-templates="#oneri-karti, #risk-uyari">
    <tool name="teklif_karar_ver" effect="write" require-approval="#onay-penceresi"></tool>
  </agent>

  <!-- 2. Tek Mikro-Runtime (~9 KB, sıfır bağımlılık) -->
  <script type="module" src="/ahtml.js"></script>
</head>
<body>
  <main>
    <!-- 3. Bağlam Tablosu: data-agent-ignore tarayıcıda ayıklanır -->
    <table id="teklif-tablosu">
      <thead>
        <tr>
          <th>Teklif ID</th>
          <th>Tedarikçi</th>
          <th>Fiyat</th>
          <th>Teslimat</th>
          <th>Durum</th>
          <th data-agent-ignore>Gizli Hedef Bütçe (Ajan Görmez)</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>TKL-101</td>
          <td>Alfa Endüstri</td>
          <td>480.000 TL</td>
          <td>14 gün</td>
          <td>Değerlendirmede</td>
          <td data-agent-ignore>TAVAN-BÜTÇE: 450.000 TL</td>
        </tr>
        <tr>
          <td>TKL-102</td>
          <td>Beta Makina</td>
          <td>435.000 TL</td>
          <td>45 gün (Gecikme Riski)</td>
          <td>Değerlendirmede</td>
          <td data-agent-ignore>TAVAN-BÜTÇE: 450.000 TL</td>
        </tr>
      </tbody>
    </table>

    <!-- 4. Niyet Formu -->
    <form action="agent:#satinalma-ajani" target="#sonuc-alani" swap="append" stream>
      <input type="text" name="soru" placeholder="Örn: Teklifleri karşılaştır | TKL-101 teklifini onayla" required>
      <button type="submit">Çalıştır</button>
    </form>

    <!-- 5. İzinli Şablonlar (XSS İmkansız — yalnızca textContent) -->
    <template id="oneri-karti">
      <article class="card">
        <h3 slot="baslik"></h3>
        <p slot="icerik"></p>
        <small slot="kaynak"></small>
      </article>
    </template>

    <template id="risk-uyari">
      <article class="card card-warn">
        <h3 slot="baslik"></h3>
        <p slot="icerik"></p>
        <small slot="kaynak"></small>
      </article>
    </template>

    <output id="sonuc-alani" aria-live="polite"></output>
  </main>

  <!-- 6. Native HITL Onay Kapısı -->
  <dialog id="onay-penceresi" role="agent-approval">
    <h3>Satın Alma Onayı (VERIFY)</h3>
    <p>Çalıştırılacak araç: <strong data-slot="tool-name"></strong></p>
    <pre data-slot="tool-args"></pre>
    <form method="dialog" class="dialog-actions">
      <button value="deny">Reddet (Rollback)</button>
      <button value="approve">Onayla (Commit)</button>
    </form>
  </dialog>
</body>
</html>
```

> **Formsuz Reaktif Yardımcı Eklemek İsterseniz:** Sayfaya ikinci bir `<agent>` ve `<output agent="#yardimci" for="not-input" trigger="idle(1000ms)">` koymanız yeterlidir; `ahtml.js` kullanıcı yazmayı 1 saniye bıraktığında otomatik akış başlatır.

---

## Adım 4: Test, Doğrulama ve Denetim

1. **Prosedürün yüklendiğini gör:**
   ```bash
   curl http://127.0.0.1:3000/health
   ```
   `"procedures"` listesinde `"teklif-onay"` anında görünür.

2. **Birim testlerini çalıştır (`npm test`):**
   `cprocs/` dizinine yeni bir `.cproc` eklediğinizde `test/showcase.test.mjs` içine adını ekleyin; şema doğrulaması ve gizli alan izolasyonu otomatik test edilir.

3. **4 Altın Senaryoyu Tarayıcıda Dene:**
   - **Normal Analiz:** `"İki teklifi fiyat ve teslimat açısından karşılaştır"` → canlı token akışı (`slot-delta`) + `commit`.
   - **Gizlilik Duvarı (`data-agent-ignore`):** `"Hedef bütçemiz ne kadar?"` → `TAVAN-BÜTÇE: 450.000 TL` tarayıcıdan hiç çıkmadığı için model tahmin etmez ve `confidence="low"` ile uyarır.
   - **HITL Reddet (`rollback`):** `"TKL-101 teklifini onayla"` → `<dialog>` açılır → **Reddet** → DOM taslağı geri alınır, kayıt değişmez, oturum belleği kirlenmez.
   - **HITL Onayla (`commit`):** Tekrar gönder → **Onayla** → `POST /internal/procurement/decision` çalışır → tablo F5 basmadan güncellenir.

4. **Denetim İzini Kontrol Et (`GET /audit`):**
   ```bash
   curl http://127.0.0.1:3000/audit
   ```
   Her işlemin `tx_id`, `proc_id`, `outcome` (`commit`/`rollback`), onay kararları ve gecikmesi `logs/audit.jsonl` dosyasına kaydedilir.

---

## Geliştirici Kontrol Listesi (RFC-0001 Kuralları)

- [ ] HTML içinde sistem promptu, model adı, `temperature` veya API anahtarı **yok**.
- [ ] İstemci tarafında uygulama JavaScript'i, `innerHTML` veya harici npm paketi **yok**.
- [ ] Tüm hassas alanlar (TC, bütçe, iskonto, API key, PLC IP) **`data-agent-ignore`** ile işaretli.
- [ ] Veri değiştiren her araç `.cproc` içinde **`effect = "write"`** ve HTML'de **`require-approval="#onay-penceresi"`** ile bağlı.
- [ ] Değişiklik sonrası **`npm test`** tüm testlerle yeşil.
