# A-HTML & DVCR — Gmail Side Panel Extension (Chrome / Edge Manifest V3)

Gerçek **Gmail (`https://mail.google.com`)** üzerinde çalışan **sıfır bağımlılıklı A-HTML & DVCR Yan Panel eklentisi**.

- **Doğal MV3 CSP Uyumluluğu:** `ahtml.js` içinde sıfır `eval` ve sıfır `innerHTML` bulunduğu için Chrome Manifest V3 katı güvenlik politikasını tek satır değişiklik olmadan geçer.
- **5 Kurallı DLP Koruması:** E-posta içeriğindeki TCKN, kredi kartı, IBAN, JWT/API anahtarı ve iç IP adresleri yerel/uzak LLM'e gitmeden DVCR tarafından maskelenir.
- **Kriptografik HITL Kilidi:** Yapay zeka kendi başına Gmail taslağı kaydedemez veya e-posta gönderemez; kullanıcı `<dialog role="agent-approval">` üzerinden HMAC-SHA256 onay vermeden yazma aracı çalışmaz.

---

## 30 Saniyede Kurulum (Google Cloud / OAuth Gerektirmeden)

1. Yerel DVCR sunucusunu Chrome eklenti kökenine izin vererek başlatın:
   ```bash
   TRUSTED_CLIENT_ORIGINS="chrome-extension://*" npm start
   ```
2. Chrome veya Edge'de `chrome://extensions` adresini açın.
3. Sağ üstten **Geliştirici Modu (Developer mode)** anahtarını açın.
4. **Paketlenmemiş öğe yükle (Load unpacked)** butonuna tıklayıp bu klasörü seçin:
   ```text
   integrations/gmail-extension
   ```
5. `https://mail.google.com` üzerinde herhangi bir e-postayı açın ve tarayıcı araç çubuğundaki **A-HTML & DVCR** simgesine tıklayın!
   - **Gmail'den Oku:** Açık e-postayı güvenli bağlama çeker.
   - **DVCR ile Çalıştır:** Yerel LLM'iniz (`llama.cpp` / Gemma 4) ile taslak üretir; çok turlu oturumda ("kısalt", "İngilizceye çevir") inceltir.
   - **Gmail Yanıt Kutusuna Aktar:** Üretilen yanıtı doğrudan Gmail'in kendi Yanıtla kutusuna yerleştirir.

---

## Gerçek Gmail Draft / Send API Modu (Opsiyonel)

Doğrudan Gmail **Taslaklar (Drafts)** klasörüne yazmak veya **Gmail API üzerinden gerçek e-posta göndermek** için `.env` dosyanıza OAuth2 belirtecinizi ekleyin (harici Google SDK gerekmez):

```dotenv
TRUSTED_CLIENT_ORIGINS=chrome-extension://*

# Seçenek A — Hızlı test (Google OAuth Playground'dan tek erişim belirteci):
GMAIL_ACCESS_TOKEN=ya29.a0...

# Seçenek B — Kalıcı OAuth2 otomatik yenileme:
# GMAIL_CLIENT_ID=...
# GMAIL_CLIENT_SECRET=...
# GMAIL_REFRESH_TOKEN=...
```

Gerekli kapsamlar: `https://www.googleapis.com/auth/gmail.compose` (taslak + gönderim).
