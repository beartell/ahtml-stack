---
description: Faz 1.5 — Diskten sıcak yüklenen (hot-reload) sıfır bağımlılıklı TOML .cproc yükleyicisini geliştirme planı.
---

# Faz 1.5: `.cproc` TOML Yükleyici ve Hot-Reload

Hedef: `src/gateway.mjs` içindeki sabit `PROCEDURES` nesnesini kaldırarak `cprocs/*.cproc` dosyalarını dinamik okumak.

1. `src/cproc-loader.mjs` modülünü sıfır bağımlılıkla oluştur:
   - `cprocs/fatura-analiz.cproc` dosyasındaki TOML alt kümesini (`[section]`, `[[array]]`, çok satırlı `"""..."""`, satır içi `{ k = "v" }`, dizi `["a", "b"]`, sayı ve metin) ayrıştıran minimal parser yaz.
   - Her `.cproc` dosyasını RFC-0001 şemasına göre doğrula (`id`, `allowed_templates`, `slots`, `max_tokens`, `timeout_ms`, `max_tool_hops`).
   - `fs.watch` ile `cprocs/` dizinini izleyerek dosya değiştiğinde prosedürü sıcak yeniden yükle (hatalı dosyada önceki geçerli sürümü koru).

2. `test/cproc-loader.test.mjs` birim testlerini ekle (`node:test` ile):
   - `cprocs/fatura-analiz.cproc` dosyasının doğru ayrıştırılması.
   - Eksik zorunlu alan veya geçersiz sözdiziminde güvenli hata yönetimi.

3. `src/gateway.mjs` dosyasını `cproc-loader.mjs` kullanacak şekilde bağla ve `[[tools]]` altındaki HTTP `endpoint` alanını destekle.

4. `npm test` çalıştır ve tüm testlerin yeşil olduğunu doğrula.
