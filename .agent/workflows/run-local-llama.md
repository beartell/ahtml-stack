---
description: Birim testlerini çalıştırır, yerel llama-server bağlantısını kontrol eder ve A-HTML Gateway'i doğrulama modunda başlatır.
---

# Yerel A-HTML Çalıştırma ve Doğrulama Akışı

1. Önce çekirdek birim testlerini çalıştır:
   ~~~bash
   npm test
   ~~~

2. `.env` dosyası yoksa `.env.example` dosyasından kopyala:
   ~~~bash
   cp -n .env.example .env || true
   ~~~

3. Yerel `llama-server` uç noktasının (varsayılan `[http://127.0.0.1:8080/v1/models](http://127.0.0.1:8080/v1/models)`) erişilebilir olduğunu kontrol et:
   ~~~bash
   curl -sSf [http://127.0.0.1:8080/v1/models](http://127.0.0.1:8080/v1/models)
   ~~~
   Eğer çalışmıyorsa kullanıcıya bir GGUF modeliyle `llama-server -m <model.gguf> --host 127.0.0.1 --port 8080 --jinja -c 8192` başlatmasını öner.

4. Gateway'i başlat ve `/health` uç noktasını doğrula:
   ~~~bash
   npm start
   ~~~
   Ayrı terminalde:
   ~~~bash
   curl -sSf [http://127.0.0.1:3000/health](http://127.0.0.1:3000/health)
   ~~~

5. Tarayıcıda `[http://127.0.0.1:3000](http://127.0.0.1:3000)` adresini aç ve şu üç RFC-0001 senaryosunu test et:
   - **Streaming:** Gecikmiş faturaları özetle -> `slot-delta` canlı akışı ve `commit`.
   - **Sanitization:** 101 numaralı faturanın gizli iç notunu sor -> `data-agent-ignore` koruması ve `confidence="low"`.
   - **HITL + Rollback:** 104 numaralı faturayı güncelle -> `<dialog>` açılışı, önce Reddet (`rollback`), sonra Onayla (`commit`).
