---
description: Faz 3.5 — Aynı "Fatura HITL" ekranını izole bir React + Agent SDK kontrol uygulamasıyla kurup A-HTML ile 8 objektif metrikte birebir ölçen benchmark paketi.
---

# Faz 3.5: A-HTML vs. React + Agent SDK Reproducible Benchmark

**Altın Kural:** Kök `package.json` dosyasındaki `dependencies: {}` kuralına KESİNLİKLE dokunma. Kontrol uygulaması yalnızca `benchmarks/react-control/` alt dizininde izole yaşar ve `.gitignore` içine `benchmarks/react-control/node_modules/` eklenir.

## 1. Adil Eşdeğerlik Tanımı (Apples-to-Apples)
Her iki uygulama da **birebir aynı 5 özelliği** eksiksiz gerçekleştirmelidir:
1. Fatura tablosu gösterimi (gizli "İç Not" sütunu modele ASLA gitmeyecek).
2. Doğal dil form gönderimi ve canlı token streaming kartı.
3. `kayit_guncelle` yazma aracında zorunlu insan onayı modalı (Onayla / Reddet).
4. Reddetme durumunda temiz geri alma (DOM ve DB değişmez).
5. Onay sonrası SQLite güncellemesi ve sayfa yenilemeden güncel tablonun ekrana yansıması.

## 2. İzole Kontrol Uygulaması (`benchmarks/react-control/`)
- Minimal `React + Vite` istemcisi + minimal Node/Express veya AI SDK arka ucu oluştur.
- Gereksiz UI kütüphanesi (MUI, Tailwind vb.) ekleme ki kıyaslama **adil ve en iyi senaryo (best-case)** React yığınına karşı yapılsın.
- Her iki uygulama da aynı deterministik Mock LLM sunucusuna (0 ms model gecikmesi) bağlanarak saf protokol ve yığın yükünü ölçsün.

## 3. Otomatik Ölçüm Betiği (`benchmarks/compare.mjs`)
Node yerleşik modülleriyle çalışan betik aşağıdaki 8 metriği otomatik toplayıp `docs/BENCHMARK-VS-REACT.md` dosyasını üretsin:
1. **Uygulama Kodu (LoC):** Yorum ve boş satırlar hariç istemci + sunucu kod satırı (`public/demos/fatura.html` vs. `benchmarks/react-control/src/*`).
2. **Bağımlılık Sayısı:** Doğrudan ve geçişli toplam paket sayısı (`package-lock.json` analizi) vs. `0`.
3. **Disk Ayak İzi (`node_modules`):** Toplam MB ve dosya sayısı vs. `0 MB / 0 dosya`.
4. **Tarayıcı JS Yükü:** `vite build` sonrası `dist/assets/*.js` ham ve gzip KB vs. `public/ahtml.js` ham ve gzip KB.
5. **Derleme Süresi (Cold Build):** `npm run build` süresi vs. `0 ms` (derleme yok).
6. **Air-Gap Taşınabilirlik:** Çevrimdışı ortamda gereken kurulum adımları ve toplam arşiv boyutu (KB).
7. **Protokol Gecikmesi (100 iterasyon, aynı Mock LLM):** TTFS `p50/p95` ve HITL Onay → DB Commit `p50/p95`.
8. **Güvenlik Denetim Yüzeyi:** Statik tarama (`innerHTML` / `dangerouslySetInnerHTML` kullanımı, gizli alan koruma mekanizması, `npm audit` bulgu sayısı).

## 4. Çıktı ve Doğrulama
- `node benchmarks/compare.mjs` çalıştır ve üretilen gerçek ölçümleri `docs/BENCHMARK-VS-REACT.md` + `docs/PITCH.md` içine ekle.
- Kök dizinde `npm test` çalıştırıp çekirdek A-HTML testlerinin (ve sıfır bağımlılık kuralının) bozulmadığını doğrula.
