# deploy/Dockerfile — A-HTML Stack (RFC-0001 v0.4) Çevrimdışı / Air-Gap Uyumlu İmaj
# Sıfır harici bağımlılık: npm install KESİNLİKLE çalıştırılmaz.
# Air-Gap iç kayıt defteri için: docker build --build-arg BASE_IMAGE=registry.internal/node:22-slim -f deploy/Dockerfile .

ARG BASE_IMAGE=node:22-slim
FROM ${BASE_IMAGE}

ENV NODE_ENV=production \
    PORT=3000 \
    SQLITE_DB_PATH=/app/data/ahtml.db \
    AUDIT_LOG_PATH=/app/logs/audit.jsonl

WORKDIR /app

# Kök olmayan (non-root) çalışma kullanıcısı ve kalıcı yazma dizinleri
RUN groupadd --system --gid 10001 ahtml \
    && useradd --system --uid 10001 --gid ahtml --home-dir /app --shell /usr/sbin/nologin ahtml \
    && mkdir -p /app/data /app/logs /app/docs \
    && chown -R ahtml:ahtml /app

# Yalnızca çalışma zamanı dosyaları (test, benchmark ve geliştirme dosyaları hariç)
COPY --chown=ahtml:ahtml package.json LICENSE /app/
COPY --chown=ahtml:ahtml src/ /app/src/
COPY --chown=ahtml:ahtml public/ /app/public/
COPY --chown=ahtml:ahtml cprocs/ /app/cprocs/
COPY --chown=ahtml:ahtml docs/RFC-0001.txt /app/docs/RFC-0001.txt

USER ahtml

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/gateway.mjs"]
