// test/enterprise-controls.test.mjs — Çoklu model profili, SSO kimlik ve SIEM webhook testleri
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveModelProfile, extractRequestActor } from '../src/gateway.mjs';
import { createAuditLogger } from '../src/audit-log.mjs';

test('resolveModelProfile .cproc profiline göre özel model ve BearHive URL çözümler, yoksa varsayılana düşer', () => {
  const env = {
    LLM_PROFILE_FAST_MODEL: 'lfm-2b-fast',
    LLM_PROFILE_REASONING_BASE_URL: 'https://bearhive.internal/v1',
    LLM_PROFILE_REASONING_MODEL: 'bearhive/qwen-32b',
    LLM_PROFILE_REASONING_API_KEY: 'bh-secret',
    LLM_PROFILE_REASONING_DEFER_SCHEMA_ON_TOOLS: '0'
  };

  const fastCfg = resolveModelProfile(
    { model_profile: 'fast', model: 'default-model' },
    { defaultBaseUrl: 'http://localhost:9931/v1', defaultModel: 'default-model', defaultDeferSchema: true, env }
  );
  assert.equal(fastCfg.model, 'lfm-2b-fast');
  assert.equal(fastCfg.baseUrl, 'http://localhost:9931/v1');
  assert.equal(fastCfg.deferSchemaOnTools, true);

  const reasoningCfg = resolveModelProfile(
    { model_profile: 'reasoning', model: 'default-model' },
    { defaultBaseUrl: 'http://localhost:9931/v1', defaultModel: 'default-model', defaultDeferSchema: true, env }
  );
  assert.equal(reasoningCfg.baseUrl, 'https://bearhive.internal/v1');
  assert.equal(reasoningCfg.model, 'bearhive/qwen-32b');
  assert.equal(reasoningCfg.apiKey, 'bh-secret');
  assert.equal(reasoningCfg.deferSchemaOnTools, false);

  // Tanımsız profil -> varsayılan
  const visionCfg = resolveModelProfile(
    { model_profile: 'vision', model: 'gemma-4' },
    { defaultBaseUrl: 'http://localhost:9931/v1', defaultModel: 'gemma-4', defaultDeferSchema: true, env }
  );
  assert.equal(visionCfg.model, 'gemma-4');
  assert.equal(visionCfg.baseUrl, 'http://localhost:9931/v1');
});

test('extractRequestActor kurumsal SSO başlıklarını okur, temizler ve yoksa anonymous döner', () => {
  assert.equal(
    extractRequestActor({ headers: { 'x-forwarded-user': 'ahmet.yilmaz@tupras.com.tr' } }),
    'ahmet.yilmaz@tupras.com.tr'
  );
  assert.equal(
    extractRequestActor({ headers: { 'x-auth-request-user': 'soc_analist\r\ninjected' } }),
    'soc_analistinjected'
  );
  assert.equal(extractRequestActor({ headers: {} }), 'anonymous');
});

test('auditLogger SIEM webhook gönderir ve webhook hatasında ana işlemi düşürmez', async () => {
  const received = [];
  const fakeFetch = async (url, init) => {
    received.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return new Response('OK', { status: 200 });
  };

  const logger = createAuditLogger({
    filePath: null,
    webhookUrl: 'https://siem.internal/audit',
    webhookToken: 'tok_123',
    fetchImpl: fakeFetch
  });

  logger.record({
    tx_id: 'tx_ent_1',
    proc_id: 'sap-bakim',
    actor: 'muhendis@socar.com',
    approvals: [{ tool: 'sap_is_emri_ac', decision: 'approve', approved_by: 'sef@socar.com' }],
    outcome: 'commit'
  });
  await logger.flush();

  assert.equal(received.length, 1);
  assert.equal(received[0].url, 'https://siem.internal/audit');
  assert.equal(received[0].auth, 'Bearer tok_123');
  assert.equal(received[0].body.actor, 'muhendis@socar.com');
  assert.equal(received[0].body.approvals[0].approved_by, 'sef@socar.com');

  // Webhook hata verse bile record/flush fırlatmamalı
  const failingLogger = createAuditLogger({
    filePath: null,
    webhookUrl: 'https://siem.down/audit',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    }
  });
  failingLogger.record({ tx_id: 'tx_ent_2', outcome: 'rollback' });
  await failingLogger.flush();
  assert.equal(failingLogger.count(), 1);
});
