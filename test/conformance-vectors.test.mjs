// test/conformance-vectors.test.mjs — Dil-Bağımsız DVCR Conformance JSON Vektör Testleri (Node Referans)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IncrementalSlotParser } from '../src/slot-parser.mjs';
import { redactPayload } from '../src/dlp.mjs';
import { canonicalJson, hashArgs, signApproval, verifyApproval } from '../src/approval-crypto.mjs';
import { validateToolArgs } from '../src/tool-validator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_DIR = path.resolve(__dirname, '..', 'conformance', 'vectors');

function readVector(name) {
  return JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, name), 'utf8'));
}

test('TCK Vector: slot-parser.json', () => {
  const vec = readVector('slot-parser.json');
  for (const c of vec.cases) {
    const slots = {};
    let deltaCount = 0;
    let detectedTemplate = null;
    const parser = new IncrementalSlotParser({
      allowedTemplates: c.allowed_templates,
      allowedSlots: c.allowed_slots,
      onSlotDelta: ({ template, slot, chunk }) => {
        detectedTemplate = template;
        deltaCount++;
        slots[slot] = (slots[slot] || '') + chunk;
      }
    });

    if (c.expect_error) {
      assert.throws(() => {
        for (const chunk of c.chunks) parser.feed(chunk);
      }, `case=${c.name}`);
      if (c.expect_delta_count !== undefined) {
        assert.equal(deltaCount, c.expect_delta_count, `case=${c.name}`);
      }
    } else {
      for (const chunk of c.chunks) parser.feed(chunk);
      assert.equal(detectedTemplate, c.expect_template, `case=${c.name}`);
      assert.deepEqual(slots, c.expect_slots, `case=${c.name}`);
    }
  }
});

test('TCK Vector: dlp.json', () => {
  const vec = readVector('dlp.json');
  for (const c of vec.cases) {
    const before = JSON.stringify(c.input);
    const res = redactPayload(c.input, c.policy);
    assert.equal(JSON.stringify(c.input), before, `input mutated in ${c.name}`);
    assert.deepEqual(res.redacted, c.expect_redacted, `redacted mismatch in ${c.name}`);
    assert.deepEqual(res.hits, c.expect_hits, `hits mismatch in ${c.name}`);
  }
});

test('TCK Vector: approval-hmac.json', () => {
  const vec = readVector('approval-hmac.json');
  assert.equal(canonicalJson(vec.args), vec.expect_canonical_json);
  assert.equal(hashArgs(vec.args), vec.expect_args_sha256);

  const token = signApproval(vec.context, vec.secret);
  assert.equal(token, vec.expect_approval_token);

  for (const vc of vec.verify_cases) {
    const res = verifyApproval(
      {
        ...vec.context,
        token,
        ...vc.override,
        nowMs: vc.now_ms
      },
      vec.secret
    );
    assert.equal(res.ok, vc.expect_ok, `case=${vc.name}`);
    if (vc.expect_reason) {
      assert.equal(res.reason, vc.expect_reason, `case=${vc.name}`);
    }
  }
});

test('TCK Vector: tool-validator.json', () => {
  const vec = readVector('tool-validator.json');
  for (const c of vec.cases) {
    const res = validateToolArgs(c.args, vec.schema);
    assert.equal(res.ok, c.expect_ok, `case=${c.name}`);
    if (!c.expect_ok && Array.isArray(c.expect_error_fields)) {
      for (const field of c.expect_error_fields) {
        assert.ok(
          res.errors.some(e => e.includes(field)),
          `case=${c.name}: missing error for ${field} in ${JSON.stringify(res.errors)}`
        );
      }
    }
  }
});
