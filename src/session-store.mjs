// src/session-store.mjs — RFC-0001 D-V-C-R İşlemsel Oturum Belleği (memory="session")

/**
 * Yalnızca `commit` aşamasına ulaşan işlemleri saklayan, TTL ve kayan pencere
 * (sliding window) sınırlı sıfır bağımlılıklı oturum bellek deposu.
 * Rollback veya yarım kalan işlemler belleğe asla yazılmaz.
 */
export function createSessionStore({
  maxTurns = 6,
  ttlMs = 30 * 60 * 1000,
  maxSessions = 500,
  now = () => Date.now()
} = {}) {
  const sessions = new Map(); // key -> { messages: [], updatedAt: number }

  function makeKey(procId, sessionId) {
    return `${procId}::${sessionId}`;
  }

  function pruneExpired() {
    const t = now();
    for (const [key, entry] of sessions.entries()) {
      if (t - entry.updatedAt > ttlMs) {
        sessions.delete(key);
      }
    }
  }

  function enforceCapacity() {
    while (sessions.size > maxSessions) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  }

  return {
    /**
     * Belirtilen prosedür + oturum için geçmiş mesajları döndürür (kopya).
     */
    getHistory(procId, sessionId) {
      if (!procId || !sessionId) return [];
      const key = makeKey(procId, sessionId);
      const entry = sessions.get(key);
      if (!entry) return [];
      if (now() - entry.updatedAt > ttlMs) {
        sessions.delete(key);
        return [];
      }
      return entry.messages.map(m => ({ ...m }));
    },

    /**
     * Başarıyla `commit` olmuş bir kullanıcı-ajan turunu oturum belleğine işler.
     */
    commitTurn(procId, sessionId, { userMessage, assistantSummary }) {
      if (!procId || !sessionId) return;
      pruneExpired();

      const key = makeKey(procId, sessionId);
      const existing = sessions.get(key) || { messages: [], updatedAt: now() };
      const nextMessages = [
        ...existing.messages,
        { role: 'user', content: String(userMessage) },
        { role: 'assistant', content: String(assistantSummary) }
      ];

      const maxMessages = maxTurns * 2;
      const trimmed = nextMessages.length > maxMessages
        ? nextMessages.slice(nextMessages.length - maxMessages)
        : nextMessages;

      // LRU sırasını güncellemek için silip tekrar ekle
      sessions.delete(key);
      sessions.set(key, { messages: trimmed, updatedAt: now() });
      enforceCapacity();
    },

    clear(procId, sessionId) {
      if (!procId || !sessionId) return false;
      return sessions.delete(makeKey(procId, sessionId));
    },

    size() {
      pruneExpired();
      return sessions.size;
    }
  };
}
