// src/audit-log.mjs — RFC-0001 D-V-C-R İşlem Denetim İzi (JSONL + SIEM/OTel Webhook, sıfır bağımlılık)
import fsp from 'node:fs/promises';
import path from 'node:path';

export function createAuditLogger({
  filePath = null,
  webhookUrl = null,
  webhookToken = null,
  maxInMemory = 200,
  fetchImpl = fetch
} = {}) {
  const entries = [];
  let dirEnsured = false;
  let writeQueue = Promise.resolve();
  const pendingWebhooks = new Set();

  function enqueueWrite(line) {
    if (!filePath) return;
    writeQueue = writeQueue
      .then(async () => {
        if (!dirEnsured) {
          await fsp.mkdir(path.dirname(filePath), { recursive: true });
          dirEnsured = true;
        }
        await fsp.appendFile(filePath, line, 'utf8');
      })
      .catch(() => {
        // Denetim dosyası yazılamazsa ana işlemi düşürme
      });
  }

  function dispatchWebhook(entry) {
    if (!webhookUrl) return;
    const headers = { 'Content-Type': 'application/json' };
    if (webhookToken) headers.Authorization = `Bearer ${webhookToken}`;

    const job = Promise.resolve()
      .then(() =>
        fetchImpl(webhookUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(entry),
          signal: AbortSignal.timeout(5000)
        })
      )
      .catch(() => {
        // SIEM / Webhook ulaşılamazsa ana kullanıcı işlemini asla düşürme
      })
      .finally(() => {
        pendingWebhooks.delete(job);
      });

    pendingWebhooks.add(job);
  }

  return {
    record(event) {
      const entry = {
        timestamp: new Date().toISOString(),
        ...event
      };
      entries.push(entry);
      if (entries.length > maxInMemory) {
        entries.splice(0, entries.length - maxInMemory);
      }
      enqueueWrite(`${JSON.stringify(entry)}\n`);
      dispatchWebhook(entry);
      return entry;
    },

    async flush() {
      await writeQueue;
      if (pendingWebhooks.size) {
        await Promise.allSettled(Array.from(pendingWebhooks));
      }
    },

    recent(limit = 20) {
      const n = Math.max(1, Math.min(maxInMemory, Number(limit) || 20));
      return entries.slice(-n).reverse();
    },

    count() {
      return entries.length;
    }
  };
}
