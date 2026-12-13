---
trigger: always_on
description: RFC-0001 A-HTML ve Cognitive Web Stack çekirdek tasarım aksiyomları, güvenlik kuralları ve yasaklı sınırlar (Non-Goals).
---

# A-HTML Çalışma Alanı Kuralları (RFC-0001)

Bu projede kod üretirken veya mimari öneride bulunurken aşağıdaki kurallara kesin olarak uy:

1. **Sıfır Harici Paket (Zero-Dependency):**
   - `npm install` gerektiren hiçbir kütüphane (Express, Fastify, React, TOML paketi, Zod vb.) ekleme.
   - Sunucu tarafında yalnızca Node 20+ yerleşik modüllerini (`node:http`, `node:fs/promises`, `node:path`, `node:url`, `node:test`), istemcide yalnızca standart Web API'lerini kullan.

2. **XSS ve DOM Güvenliği:**
   - `public/ahtml.js` içinde kesinlikle `innerHTML` veya dinamik `<script>` enjeksiyonu kullanma.
   - Model çıktısı yalnızca önceden izinli `<template>` klonlarındaki `[slot]` / `[data-slot]` elemanlarına `textContent` ile yazılır.
   - DOM bağlamı toplanırken `script`, `style`, `input[type="password"]` ve `[data-agent-ignore]` düğümleri her zaman dışlanır.

3. **D-V-C-R İşlem Bütünlüğü:**
   - `effect="write"` araçları mutlaka `approval-required` SSE olayı yayınlayarak insan onayı (`approve`) beklemelidir. Zaman aşımı veya reddetme durumunda işlem `rollback` ile kapatılmalıdır.
   - Yarım kalan JSON, ağ kopması veya yetkisiz şablon durumunda `commit` gönderilmez; taslak DOM geri alınır.

4. **Yasaklı Sınırlar (Non-Goals):**
   - HTML içine akış kontrol etiketleri (`<if>`, `<for>`, `<switch>`) ekleme.
   - HTML niteliklerine model hiperparametreleri (`temperature`, `api-key`, sistem promptu) koyma.
   - İstemci tarafında sanal DOM veya küresel state kütüphanesi yazma.

5. **Doğrulama:**
   - `src/` veya `public/` altında yapılan her değişiklikten sonra `npm test` komutunu çalıştırıp tüm testlerin geçtiğini doğrula.
