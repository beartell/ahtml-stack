// test/slot-parser.test.mjs — Node yerleşik test koşucusu (sıfır bağımlılık)
import test from 'node:test';
import assert from 'node:assert/strict';
import { IncrementalSlotParser } from '../src/slot-parser.mjs';

test('parçalı JSON token akışında kaçış dizilerini ve unicode karakterleri doğru çözer', () => {
  const collected = { baslik: '', icerik: '', kaynak: '' };
  const parser = new IncrementalSlotParser({
    allowedTemplates: ['ozet-karti'],
    allowedSlots: ['baslik', 'icerik', 'kaynak'],
    onSlotDelta: ({ template, slot, chunk }) => {
      assert.equal(template, 'ozet-karti');
      collected[slot] += chunk;
    }
  });

  const payload =
    '{"template":"ozet-karti","confidence":"high","slots":{"baslik":"Gecikmi\\u015f \\"104\\"","icerik":"Sat\\u0131r 1\\nSat\\u0131r 2","kaynak":"Tablo"}}';

  // 2 karakterlik yapay parçalara bölerek chunk sınırlarını zorla
  for (let i = 0; i < payload.length; i += 2) {
    parser.feed(payload.slice(i, i + 2));
  }

  assert.equal(parser.template, 'ozet-karti');
  assert.equal(parser.confidence, 'high');
  assert.equal(collected.baslik, 'Gecikmiş "104"');
  assert.equal(collected.icerik, 'Satır 1\nSatır 2');
  assert.equal(collected.kaynak, 'Tablo');
});

test('slots alanı template alanından önce gelse bile template doğrulanınca tamponu boşaltır', () => {
  const events = [];
  const parser = new IncrementalSlotParser({
    allowedTemplates: ['ozet-karti'],
    allowedSlots: ['baslik'],
    onSlotDelta: ev => events.push(ev)
  });

  parser.feed('{"slots":{"baslik":"Merhaba"},');
  assert.equal(events.length, 0, 'template doğrulanmadan delta yayılmamalı');

  parser.feed('"template":"ozet-karti","confidence":"low"}');
  assert.equal(events.length, 1);
  assert.equal(events[0].template, 'ozet-karti');
  assert.equal(events[0].chunk, 'Merhaba');
  assert.equal(parser.confidence, 'low');
});

test('izinsiz şablon geldiğinde hata fırlatır ve delta yaymaz', () => {
  const events = [];
  const parser = new IncrementalSlotParser({
    allowedTemplates: ['ozet-karti'],
    allowedSlots: ['baslik'],
    onSlotDelta: ev => events.push(ev)
  });

  parser.feed('{"slots":{"baslik":"XSS"},');
  assert.throws(
    () => parser.feed('"template":"kotu-sablon"}'),
    /İzinsiz şablon/
  );
  assert.equal(events.length, 0);
});
