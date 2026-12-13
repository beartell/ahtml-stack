// test/session-store.test.mjs — RFC-0001 memory="session" birim testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionStore } from '../src/session-store.mjs';

test('commitTurn geçmişi sırayla saklar ve maxTurns kayan penceresini uygular', () => {
  const store = createSessionStore({ maxTurns: 2, ttlMs: 60_000 });

  store.commitTurn('fatura-analiz', 's1', { userMessage: 'soru 1', assistantSummary: 'yanıt 1' });
  store.commitTurn('fatura-analiz', 's1', { userMessage: 'soru 2', assistantSummary: 'yanıt 2' });
  store.commitTurn('fatura-analiz', 's1', { userMessage: 'soru 3', assistantSummary: 'yanıt 3' });

  const history = store.getHistory('fatura-analiz', 's1');
  assert.equal(history.length, 4);
  assert.deepEqual(
    history.map(m => m.content),
    ['soru 2', 'yanıt 2', 'soru 3', 'yanıt 3']
  );
});

test('prosedür ve oturum anahtarları birbirinden yalıtılır', () => {
  const store = createSessionStore();
  store.commitTurn('proc-a', 'sess-1', { userMessage: 'A1', assistantSummary: 'R1' });
  store.commitTurn('proc-b', 'sess-1', { userMessage: 'B1', assistantSummary: 'R2' });
  store.commitTurn('proc-a', 'sess-2', { userMessage: 'A2', assistantSummary: 'R3' });

  assert.equal(store.getHistory('proc-a', 'sess-1')[0].content, 'A1');
  assert.equal(store.getHistory('proc-b', 'sess-1')[0].content, 'B1');
  assert.equal(store.getHistory('proc-a', 'sess-2')[0].content, 'A2');
  assert.equal(store.size(), 3);

  assert.equal(store.clear('proc-a', 'sess-1'), true);
  assert.deepEqual(store.getHistory('proc-a', 'sess-1'), []);
  assert.equal(store.size(), 2);
});

test('TTL süresi dolan oturumlar otomatik olarak temizlenir', () => {
  let clock = 1000;
  const store = createSessionStore({ ttlMs: 5000, now: () => clock });

  store.commitTurn('fatura-analiz', 's1', { userMessage: 'merhaba', assistantSummary: 'selam' });
  assert.equal(store.getHistory('fatura-analiz', 's1').length, 2);

  clock += 5001;
  assert.deepEqual(store.getHistory('fatura-analiz', 's1'), []);
  assert.equal(store.size(), 0);
});

test('maxSessions kapasitesi aşıldığında en eski oturum düşürülür', () => {
  const store = createSessionStore({ maxSessions: 2 });
  store.commitTurn('p', 's1', { userMessage: '1', assistantSummary: 'r1' });
  store.commitTurn('p', 's2', { userMessage: '2', assistantSummary: 'r2' });
  store.commitTurn('p', 's3', { userMessage: '3', assistantSummary: 'r3' });

  assert.equal(store.size(), 2);
  assert.deepEqual(store.getHistory('p', 's1'), []);
  assert.equal(store.getHistory('p', 's2').length, 2);
  assert.equal(store.getHistory('p', 's3').length, 2);
});
