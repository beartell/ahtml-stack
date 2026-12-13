---
description: Faz 3 — RFC-0001 v0.3 Kurumsal Sertleştirme (partial-commit + Idempotency, Sunucu DLP, Kriptografik HMAC HITL Onayı, Araç Argümanı Ön-Doğrulama + 1-Hop Onarım)
---

# Faz 3: RFC-0001 v0.3 Kurumsal Sertleştirme (Enterprise Hardening)

Bu iş akışı, IEC 62443 / ISO 27001 / KVKK denetimleri ve kritik altyapı (SAP PM/MM, OT/IT SOC, EHR) gereksinimleri için 4 sıfır-bağımlılıklı sertleştirme katmanı ekler.

**Değiştirilemez Sınırlar:** `package.json` `dependencies: {}` kalır (yalnızca Node yerleşik `node:crypto` vb. kullanılır). `public/ahtml.js` içinde `innerHTML` kullanılmaz. Her adımda mevcut 32/32 test yeşil kalmalıdır.

---

## Görev 1: `partial-commit` ve `X-Idempotency-Key` (Kısmi Etki Güvenliği)

1. `src/tool-executor.mjs` ve `src/mcp-client.mjs`:
   - `effect === "write"` araç çağrılarında deterministik idempotency anahtarı ekle:
     - HTTP REST: `X-Idempotency-Key: ${txId}:${callId}` başlığı.
     - MCP JSON-RPC `tools/call`: `params._meta.idempotencyKey = "${txId}:${callId}"`.
   - Referans `/internal/mcp` ve iç domain uç noktalarında son 1000 `X-Idempotency-Key` için bellek içi dedup haritası tut; aynı anahtar tekrar gelirse ikinci kez kayıt açma, ilk sonucu dön.

2. `src/gateway.mjs`:
   - Her işlemde başarıyla yürütülen yazma araçlarını `executedWrites` dizisinde takip et.
   - `catch` bloğunda: Eğer `executedWrites.length > 0` ise `event: rollback` YERİNE `event: partial-commit` yayınla:
     - Payload: `{ tx_id, mutated: true, executed_calls: executedWrites, reason: err.message }`.
   - `logs/audit.jsonl` kaydına `outcome: "partial-commit"` olarak işle.

3. `public/ahtml.js`:
   - `partial-commit` olayını işle: yarım kalmış taslağı temizle, `targetEl.dataset.agentState = "partial-commit"` yap, ancak `data.mutated === true` olduğu için SSR tablo yenilemesini (`DOMParser` + `replaceChildren`) yine de tetikle.

---

## Görev 2: Sunucu Tarafı DLP / Redaksiyon Filtresi (`src/dlp.mjs`)

1. Sıfır bağımlılıklı `src/dlp.mjs` modülünü oluştur:
   - `redactPayload(value, policy)` fonksiyonu `user_inputs` ve `untrusted_dom_context` ağacını özyinelemeli tarar, ham veriyi değiştirmeden redakte edilmiş kopya + özet rapor (`{ redacted, hits: { ruleName: count } }`) döner.
   - Yerleşik deterministik kurallar:
     - `tr_tckn`: 11 haneli sayı + resmi TCKN 10. ve 11. basamak mod-10 doğrulaması -> `[REDACTED:TCKN]`
     - `iban`: `TR` + 24 rakam (boşluklu veya bitişik) -> `[REDACTED:IBAN]`
     - `secret_token`: `Bearer ...`, `sk-...`, `ghp_...`, 3 parçalı JWT (`eyJ...`) -> `[REDACTED:SECRET]`
     - `private_ip`: `10.x.x.x`, `172.16-31.x.x`, `192.168.x.x` (yalnızca `.cproc` içinde etkinse) -> `[REDACTED:PRIVATE_IP]`
     - `credit_card`: 13–19 hane + Luhn algoritması doğrulamalı -> `[REDACTED:CARD]`
2. `src/cproc-loader.mjs`:
   - Opsiyonel `[dlp]` bölümünü destekle (`enabled = true`, `rules = ["tr_tckn", "iban", "secret_token", "credit_card"]`). Tanımsızsa varsayılan güvenli set (`["secret_token", "credit_card", "tr_tckn"]`) aktif olsun.
3. `src/gateway.mjs` & `src/audit-log.mjs`:
   - LLM'e mesajlar oluşturulmadan hemen önce `redactPayload` çalıştır.
   - Audit kaydına yalnızca `dlp_redactions: { rule: count }` ekle (maskelenen ham değeri ASLA loglama).

---

## Görev 3: Kriptografik HITL Onay İmzası (`approval_token` + `args_sha256`)

1. Node yerleşik `node:crypto` (`createHmac`, `createHash`, `randomBytes`, `timingSafeEqual`) kullanarak `src/approval-crypto.mjs` oluştur:
   - `canonicalJson(obj)`: anahtarları alfabetik sıralayan deterministik JSON serileştirici.
   - `hashArgs(args)`: `sha256` hex özeti (`args_sha256`).
   - `signApproval({ txId, callId, tool, argsHash, actor, expiresAt }, secret)` ve sabit zamanlı `verifyApproval(...)`.
   - Gizli anahtar: `process.env.APPROVAL_HMAC_SECRET || randomBytes(32).toString('hex')` (process ömrü boyunca sabit).
2. `src/gateway.mjs`:
   - `event: approval-required` içine `approval_token`, `args_sha256` ve `expires_at` ekle.
   - `POST /cproc/tx/{txId}/decision` ucunda:
     - Aynı-köken doğrulaması (`Origin` mevcutsa sunucu kökeniyle eşleşmeli; farklı köken -> `403`).
     - İstek gövdesindeki `approval_token` + mevcut SSO aktörü + süre dolumu + `call_id` sabit zamanlı HMAC ile doğrulanmalı; uyuşmazsa `403` dön ve onayı kabul etme.
   - `logs/audit.jsonl` kaydına `args_sha256`, `approved_by`, `approval_verified: true` alanlarını ekle.
3. `public/ahtml.js`:
   - `approval-required` olayından gelen `approval_token` değerini yalnızca bellekte tutup `POST /cproc/tx/{txId}/decision` gövdesinde geri gönder (DOM'a veya `localStorage`'a yazma).

---

## Görev 4: Araç Argümanı Ön-Doğrulama ve 1-Hop Otomatik Onarım (`src/tool-validator.mjs`)

1. Sıfır bağımlılıklı `src/tool-validator.mjs` oluştur:
   - `validateToolArgs(args, parametersSchema)` -> `{ ok: true }` veya `{ ok: false, errors: [...] }`.
   - Desteklenen JSON Schema alt kümesi: `required`, `type` (`string | number | integer | boolean | object | array`), `enum`, `minLength`, `maxLength`, `minimum`, `maximum`, `additionalProperties: false`.
2. `src/gateway.mjs`:
   - Model `tool_call` döndüğünde (hem native hem `parseFallbackToolCall`), `<dialog>` onayına veya araç yürütücüsüne gitmeden önce `validateToolArgs` çalıştır.
   - Geçersizse: Yazma aracını ÇALIŞTIRMA, `<dialog>` AÇMA; `max_tool_hops` bütçesi içinde modele `role: "tool"` mesajıyla deterministik hata listesi dön (`{ ok: false, validation_errors: [...] }`) ve modelin tek turda argümanı düzeltmesine izin ver.
   - Onarım sonrası hâlâ geçersizse veya hop bütçesi dolduysa güvenli `rollback` ile kapat.

---

## Görev 5: Birim Testleri, RFC-0001 v0.3 Güncellemesi ve Doğrulama

1. Yeni test dosyaları ekle (`node:test`):
   - `test/dlp.test.mjs`: geçerli/geçersiz TCKN checksum, IBAN, Luhn kredi kartı, JWT/Bearer, private IP, audit'e ham veri sızmama testi.
   - `test/approval-crypto.test.mjs`: geçerli HMAC, değiştirilmiş argüman reddi, süresi geçmiş token reddi, farklı aktör reddi, farklı `Origin` 403 testi.
   - `test/tool-validator.test.mjs`: eksik zorunlu alan, yanlış tip, `enum` dışı değer ve 1-hop onarım mock LLM entegrasyon testi.
   - `test/partial-commit.test.mjs`: `effect="write"` başarılı olduktan sonra özet aşaması hata verince `partial-commit` + `mutated: true` yayınlanması ve `X-Idempotency-Key` tekrar çağrısında mükerrer kayıt oluşmaması.
2. `docs/RFC-0001.md` dosyasını `v0.3` bölüm ekleriyle güncelle (`partial-commit`, `[dlp]`, HMAC HITL sözleşmesi, araç ön-doğrulama).
3. `npm test` ve `npm run bench` çalıştır; tüm testlerin yeşil olduğunu ve `dependencies: {}` kuralının bozulmadığını doğrula.
