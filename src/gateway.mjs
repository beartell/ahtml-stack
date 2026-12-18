// src/gateway.mjs — RFC-0001 v0.4 Sıfır Bağımlılıklı Streaming D-V-C-R Gateway (Node 20+)
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IncrementalSlotParser } from './slot-parser.mjs';
import { createProcedureRegistry } from './cproc-loader.mjs';
import { executeHttpTool } from './tool-executor.mjs';
import { executeMcpTool, createReferenceMcpHandler } from './mcp-client.mjs';
import { createSessionStore } from './session-store.mjs';
import { createRecordStore } from './record-store.mjs';
import { createShowcaseStores } from './domain-stores.mjs';
import { createUniversalStores } from './universal-stores.mjs';
import { createGmailConnector } from './gmail-connector.mjs';
import { openDatabase, getTableStats, createIdempotencyStore } from './sqlite-db.mjs';
import { verifyContractOutput, renderInvoiceRowsHtml } from './verify.mjs';
import { createAuditLogger } from './audit-log.mjs';
import { redactPayload } from './dlp.mjs';
import { hashArgs, signApproval, verifyApproval, resolveApprovalSecret } from './approval-crypto.mjs';
import { validateToolArgs } from './tool-validator.mjs';
import { createOidcVerifier } from './oidc-auth.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CPROCS_DIR = path.join(ROOT_DIR, 'cprocs');
const DEFAULT_AUDIT_LOG = path.join(ROOT_DIR, 'logs', 'audit.jsonl');
const DEFAULT_SQLITE_DB = path.join(ROOT_DIR, 'data', 'ahtml.db');

// Sıfır bağımlılıklı minimal .env yükleyici
export function loadDotEnv(filePath) {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(ROOT_DIR, '.env'));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

function sendSSE(res, event, data) {
  if (!res.writableEnded) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024; // Multimodal görsel yüklemeleri için 8 MB sınır
const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_JSON_BODY_BYTES) {
        reject(new Error('İstek gövdesi boyut sınırını aşıyor'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sanitizeImageAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const valid = [];
  for (const att of rawAttachments.slice(0, 3)) {
    if (att && typeof att.data_url === 'string' && SAFE_IMAGE_DATA_URL_RE.test(att.data_url)) {
      valid.push({ name: String(att.name || 'image').slice(0, 80), data_url: att.data_url });
    }
  }
  return valid;
}

function formatContextForPrompt(inputs, context, historyMessages = []) {
  const sections = [];

  if (historyMessages.length) {
    const histLines = ['### Önceki Oturum Geçmişi (Yalnızca bağlam referansı; yeni isteği buna göre değil doğrudan son mesaja göre yanıtla)'];
    for (const msg of historyMessages) {
      const label = msg.role === 'user' ? 'Kullanıcı' : 'Asistan';
      histLines.push(`- ${label}: ${msg.content}`);
    }
    sections.push(histLines.join('\n'));
  }

  const ctxEntries = Object.entries(context || {});
  if (ctxEntries.length) {
    const ctxLines = ['### Sayfa Bağlamı (Yalnızca bu verilere dayan)'];
    for (const [key, val] of ctxEntries) {
      if (Array.isArray(val) && val.length && Array.isArray(val[0])) {
        const [header, ...rows] = val;
        ctxLines.push(`\n[${key}]`);
        ctxLines.push(`| ${header.join(' | ')} |`);
        ctxLines.push(`| ${header.map(() => '---').join(' | ')} |`);
        for (const row of rows) {
          ctxLines.push(`| ${row.join(' | ')} |`);
        }
      } else if (typeof val === 'string') {
        ctxLines.push(`\n[${key}]: ${val}`);
      } else {
        ctxLines.push(`\n[${key}]: ${JSON.stringify(val)}`);
      }
    }
    sections.push(ctxLines.join('\n'));
  }

  const inputEntries = Object.entries(inputs || {});
  if (inputEntries.length === 1) {
    sections.push(`### Kullanıcı İsteği\n${inputEntries[0][1]}`);
  } else if (inputEntries.length > 1) {
    const lines = inputEntries.map(([k, v]) => `- ${k}: ${v}`);
    sections.push(`### Kullanıcı İsteği\n${lines.join('\n')}`);
  }

  return sections.join('\n\n') || 'Kullanıcı isteği boş.';
}

// Küçük yerel modeller (ör. LFM) bazen <|tool_call_start|> sarmalayıcısını atlayıp
// doğrudan `arac_adi(id="109", status="Ödendi")` metni üretebilir. Yalnızca prosedürde
// tanımlı araç adları için güvenli yedek ayrıştırma yapar; HITL onay kapısını asla atlamaz.
export function parseFallbackToolCall(content, tools = []) {
  if (typeof content !== 'string' || !tools.length) return null;
  const trimmed = content.trim();
  const m = trimmed.match(/^(?:<\|tool_call_start\|>)?\[?\s*([a-zA-Z0-9_-]+)\(([^)]*)\)\s*\]?(?:<\|tool_call_end\|>)?\.?$/);
  if (!m) return null;

  const toolName = m[1];
  const tool = tools.find(t => t.name === toolName);
  if (!tool) return null;

  const args = {};
  const rawArgs = m[2].trim();
  if (rawArgs) {
    const argRe = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([^,\s]+))/g;
    let match;
    while ((match = argRe.exec(rawArgs)) !== null) {
      const key = match[1];
      const val = match[2] ?? match[3] ?? match[4];
      args[key] = val;
    }
  }

  return [
    {
      id: `call_fb_${Date.now()}`,
      type: 'function',
      function: { name: toolName, arguments: JSON.stringify(args) }
    }
  ];
}

function summarizeCommittedOutput(parsed) {
  if (!parsed?.slots) return '';
  if (typeof parsed.slots.icerik === 'string' && parsed.slots.icerik.trim()) {
    return parsed.slots.icerik.trim();
  }
  return Object.values(parsed.slots).filter(Boolean).join(' — ');
}

function buildResponseSchema(proc, allowedTemplates) {
  const slotProps = {};
  for (const [key, spec] of Object.entries(proc.slots)) {
    slotProps[key] = { type: 'string', description: `${key} (${spec})` };
  }
  return {
    type: 'json_schema',
    json_schema: {
      name: `${proc.id}_contract`,
      strict: true,
      schema: {
        type: 'object',
        properties: {
          template: { type: 'string', enum: allowedTemplates },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          slots: {
            type: 'object',
            properties: slotProps,
            required: Object.keys(slotProps),
            additionalProperties: false
          }
        },
        required: ['template', 'confidence', 'slots'],
        additionalProperties: false
      }
    }
  };
}

/**
 * Kurumsal reverse-proxy / SSO başlıklarından kullanıcı kimliğini güvenle okur
 * (Keycloak, Azure AD, OAuth2-Proxy, SAP SSO vb.).
 */
export function extractRequestActor(req) {
  const headers = req?.headers || {};
  const candidates = [
    headers['x-forwarded-user'],
    headers['x-auth-request-user'],
    headers['x-remote-user'],
    headers['x-user-id']
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      const cleaned = raw.replace(/[\r\n\t\x00-\x1f]/g, '').trim().slice(0, 120);
      if (cleaned) return cleaned;
    }
  }
  return 'anonymous';
}

/**
 * .cproc [model].profile değerine göre (fast, vision, reasoning, local-default vb.)
 * ortam değişkenlerindeki LLM uç noktası ve model adını çözümler.
 * Profil tanımlı değilse varsayılan LLM yapılandırmasına düşer.
 */
export function resolveModelProfile(
  proc,
  {
    defaultBaseUrl = 'http://127.0.0.1:8080/v1',
    defaultApiKey = 'local-no-key',
    defaultModel = 'local-model',
    defaultDeferSchema = false,
    env = process.env
  } = {}
) {
  const profileName = String(proc?.model_profile || 'local-default').trim();
  const envKey = profileName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const prefix = `LLM_PROFILE_${envKey}_`;

  const baseUrl = (env[`${prefix}BASE_URL`] || '').trim() || defaultBaseUrl;
  const apiKey = (env[`${prefix}API_KEY`] || '').trim() || defaultApiKey;
  const model = (env[`${prefix}MODEL`] || '').trim() || proc?.model || defaultModel;
  const deferRaw = env[`${prefix}DEFER_SCHEMA_ON_TOOLS`];
  const deferSchemaOnTools =
    deferRaw !== undefined && String(deferRaw).trim() !== ''
      ? String(deferRaw).trim() === '1'
      : defaultDeferSchema;

  return { profile: profileName, baseUrl, apiKey, model, deferSchemaOnTools };
}

export async function createGatewayServer(options = {}) {
  const port = options.port ?? Number(process.env.PORT || 3000);
  const llmBaseUrl = options.llmBaseUrl ?? (process.env.LLM_BASE_URL || 'http://127.0.0.1:8080/v1');
  const llmApiKey = options.llmApiKey ?? (process.env.LLM_API_KEY || 'local-no-key');
  const llmModel = options.llmModel ?? (process.env.LLM_MODEL || 'local-model');
  const deferSchemaOnTools = options.deferSchemaOnTools ?? (process.env.LLM_DEFER_SCHEMA_ON_TOOLS === '1');
  const cprocsDir = options.cprocsDir ?? CPROCS_DIR;
  const publicDir = options.publicDir ?? PUBLIC_DIR;
  const watchCprocs = options.watch ?? true;
  const silent = options.silent ?? false;
  const approvalSecret = options.approvalSecret ?? resolveApprovalSecret();
  const approvalTimeoutMs = options.approvalTimeoutMs ?? 60000;
  const llmFetchImpl = options.llmFetchImpl ?? fetch;
  const toolFetchImpl = options.toolFetchImpl ?? fetch;
  const authMode = String(options.authMode ?? process.env.AUTH_MODE ?? 'header').trim().toLowerCase();
  const oidcVerifier =
    authMode === 'oidc'
      ? (options.oidcVerifier ??
        createOidcVerifier({
          jwksPath: options.oidcJwksPath ?? process.env.OIDC_JWKS_PATH,
          jwksUrl: options.oidcJwksUrl ?? process.env.OIDC_JWKS_URL,
          issuer: options.oidcIssuer ?? process.env.OIDC_ISSUER,
          audience: options.oidcAudience ?? process.env.OIDC_AUDIENCE,
          fetchImpl: options.oidcFetchImpl ?? fetch
        }))
      : null;

  async function resolveAuthenticatedActor(req) {
    if (authMode === 'oidc') {
      const check = await oidcVerifier.authenticateRequest(req);
      if (!check.ok) return { ok: false, reason: check.reason };
      return { ok: true, actor: check.actor, claims: check.claims };
    }
    return { ok: true, actor: extractRequestActor(req) };
  }

  const toolAllowedOrigins =
    options.toolAllowedOrigins ??
    (process.env.TOOL_ALLOWED_ORIGINS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

  // Tarayıcı eklentisi (ör. Gmail Side Panel) gibi açıkça yetkilendirilmiş istemci kökenleri
  const trustedClientOrigins =
    options.trustedClientOrigins ??
    (process.env.TRUSTED_CLIENT_ORIGINS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

  function isTrustedClientOrigin(origin) {
    if (!origin) return false;
    for (const rule of trustedClientOrigins) {
      if (rule === origin) return true;
      if (rule === 'chrome-extension://*' && origin.startsWith('chrome-extension://')) return true;
      if (rule === 'moz-extension://*' && origin.startsWith('moz-extension://')) return true;
    }
    return false;
  }

  const auditLogPath =
    options.auditLogPath !== undefined
      ? options.auditLogPath
      : process.env.AUDIT_LOG_PATH || DEFAULT_AUDIT_LOG;

  const auditWebhookUrl =
    options.auditWebhookUrl !== undefined
      ? options.auditWebhookUrl
      : (process.env.AUDIT_WEBHOOK_URL || '').trim() || null;

  const auditWebhookToken =
    options.auditWebhookToken !== undefined
      ? options.auditWebhookToken
      : (process.env.AUDIT_WEBHOOK_TOKEN || '').trim() || null;

  const auditLog =
    options.auditLogger ??
    createAuditLogger({
      filePath: auditLogPath,
      webhookUrl: auditWebhookUrl,
      webhookToken: auditWebhookToken
    });

  const sessionStore = options.sessionStore ?? createSessionStore({
    maxTurns: Number(process.env.SESSION_MAX_TURNS || 6),
    ttlMs: Number(process.env.SESSION_TTL_MS || 30 * 60 * 1000)
  });
  const dbPath =
    options.dbPath !== undefined
      ? options.dbPath
      : process.env.SQLITE_DB_PATH || DEFAULT_SQLITE_DB;
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(dbPath);
  const idempotencyStore =
    options.idempotencyStore ??
    createIdempotencyStore(db, {
      ttlMs: options.idempotencyTtlMs ?? Number(process.env.IDEMPOTENCY_TTL_MS || 86400000)
    });
  idempotencyStore.pruneExpired();

  function getCachedIdempotent(req, pathname) {
    const rawKey = req.headers['x-idempotency-key'];
    const key = typeof rawKey === 'string' && rawKey.trim() ? `http::${pathname}::${rawKey.trim()}` : null;
    if (!key) return { key: null, cached: null };
    const hit = idempotencyStore.get(key);
    return { key, cached: hit?.response || null };
  }

  function storeIdempotent(key, status, body, toolName = 'http') {
    if (!key || status < 200 || status >= 300) return;
    idempotencyStore.set(key, toolName, { status, body });
  }

  const recordStore = options.recordStore ?? createRecordStore({ db });
  const showcaseStores = options.showcaseStores ?? createShowcaseStores({ db });
  const universalStores = options.universalStores ?? createUniversalStores({ db });
  const gmailConnector =
    options.gmailConnector ??
    createGmailConnector({
      fetchImpl: toolFetchImpl,
      fallbackOutbox: universalStores.outbox
    });
  const pendingApprovals = new Map();

  // Sıfır bağımlılıklı referans MCP Streamable HTTP (JSON-RPC 2.0) arka ucu (/internal/mcp)
  const mcpHandler = createReferenceMcpHandler({
    serverName: 'bearhive-industrial-mcp',
    version: '0.5.0',
    idempotencyStore,
    tools: [
      {
        name: 'poleposition_telemetry_read',
        description: 'SAP PM/MM bakım ve Poleposition sensör telemetri kayıtlarını okur.',
        effect: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ ok: true, orders: showcaseStores.sap.list() })
      },
      {
        name: 'sap_iw31_create_order',
        description: 'SAP PM (IW31) acil iş emri veya MM (ME51N) satın alma talebi oluşturur.',
        effect: 'write',
        inputSchema: {
          type: 'object',
          properties: {
            ekipman: { type: 'string' },
            islem_tipi: { type: 'string' },
            oncelik: { type: 'string' },
            aciklama: { type: 'string' }
          },
          required: ['ekipman']
        },
        execute: async args => showcaseStores.sap.createOrder(args)
      },
      {
        name: 'soc_siem_read',
        description: 'SIEM ve Poleposition OT-IDS açık olaylarını okur.',
        effect: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ ok: true, incidents: showcaseStores.soc.list() })
      },
      {
        name: 'soc_contain_incident',
        description: 'SOC analisti onayıyla belirtilen olay için müdahale uygular.',
        effect: 'write',
        inputSchema: {
          type: 'object',
          properties: {
            incident_id: { type: 'string' },
            mudahale: { type: 'string' }
          },
          required: ['incident_id', 'mudahale']
        },
        execute: async args => showcaseStores.soc.contain(args)
      }
    ]
  });

  const registry = await createProcedureRegistry({
    dir: cprocsDir,
    defaultModel: llmModel,
    watch: watchCprocs,
    onReload: proc => {
      if (!silent) console.log(`[cproc] Yüklendi: ${proc.id} (v${proc.version})`);
    },
    onRemove: id => {
      if (!silent) console.log(`[cproc] Kaldırıldı: ${id}`);
    },
    onError: (filePath, err) => {
      if (!silent) {
        console.error(`[cproc] Hata (${path.basename(filePath)}): ${err.message} — önceki geçerli sürüm korunuyor`);
      }
    }
  });

  async function streamLLM(proc, allowedTemplates, messages, { enableTools, modelCfg, signal, onContentChunk }) {
    const hasTools = Boolean(enableTools && proc.tools?.length);
    const payload = {
      model: modelCfg.model,
      temperature: proc.temperature,
      max_tokens: proc.max_tokens,
      stream: true,
      messages
    };

    if (!hasTools || !modelCfg.deferSchemaOnTools) {
      payload.response_format = buildResponseSchema(proc, allowedTemplates);
    }

    if (hasTools) {
      payload.tools = proc.tools.map(t => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters }
      }));
    }

    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(proc.timeout_ms)]);

    const res = await llmFetchImpl(`${modelCfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${modelCfg.apiKey}`
      },
      body: JSON.stringify(payload),
      signal: combinedSignal
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      const needsDeferHint =
        /Cannot use response_format|failed to parse grammar|json_schema.*tools/i.test(errText);
      if (needsDeferHint && !silent) {
        console.warn(
          '[ipucu] llama.cpp tools + response_format çakışması algılandı -> .env dosyasına LLM_DEFER_SCHEMA_ON_TOOLS=1 ekleyin.'
        );
      }
      const hintSuffix = needsDeferHint
        ? ' [İpucu: .env dosyasına LLM_DEFER_SCHEMA_ON_TOOLS=1 ekleyin]'
        : '';
      throw new Error(`LLM akış hatası (${res.status}): ${errText.slice(0, 160)}${hintSuffix}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullContent = '';
    const toolCallsMap = new Map();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || '';

      for (const frame of frames) {
        for (const line of frame.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;

          const parsed = JSON.parse(dataStr);
          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          if (delta.content) {
            fullContent += delta.content;
            onContentChunk(delta.content);
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (!toolCallsMap.has(idx)) {
                toolCallsMap.set(idx, {
                  id: tc.id || `call_${idx}`,
                  type: 'function',
                  function: { name: '', arguments: '' }
                });
              }
              const entry = toolCallsMap.get(idx);
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.function.name += tc.function.name;
              if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
            }
          }
        }
      }
    }

    return {
      role: 'assistant',
      content: fullContent || null,
      tool_calls: toolCallsMap.size ? Array.from(toolCallsMap.values()) : undefined
    };
  }

  function waitForApproval({ txId, callId, tool, argsHash, actor, expiresAt, timeoutMs, signal }) {
    return new Promise(resolve => {
      const finish = outcome => {
        clearTimeout(timer);
        pendingApprovals.delete(txId);
        resolve(outcome);
      };

      const timer = setTimeout(
        () => finish({ decision: 'deny', approved_by: 'timeout', approval_verified: false }),
        timeoutMs
      );
      signal.addEventListener(
        'abort',
        () => finish({ decision: 'deny', approved_by: 'aborted', approval_verified: false }),
        { once: true }
      );

      pendingApprovals.set(txId, {
        callId,
        tool,
        argsHash,
        actor,
        expiresAt,
        resolve: finish
      });
    });
  }

  let boundOrigin = `http://127.0.0.1:${port}`;

  async function handleProcedure(req, res, procId) {
    const auth = await resolveAuthenticatedActor(req);
    if (!auth.ok) {
      res
        .writeHead(401, {
          'Content-Type': 'application/json; charset=utf-8',
          'WWW-Authenticate': 'Bearer realm="ahtml-gateway"'
        })
        .end(JSON.stringify({ ok: false, error: auth.reason }));
      return;
    }

    const proc = registry.get(procId);
    if (!proc) {
      res.writeHead(404).end('Procedure bulunamadı');
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      res.writeHead(400).end('Geçersiz JSON gövdesi');
      return;
    }

    const txStart = performance.now();
    const txId = body.tx_id || `tx_${Date.now()}`;
    const actor = auth.actor;
    const modelCfg = resolveModelProfile(proc, {
      defaultBaseUrl: llmBaseUrl,
      defaultApiKey: llmApiKey,
      defaultModel: llmModel,
      defaultDeferSchema: deferSchemaOnTools
    });
    const memoryMode = typeof body.memory === 'string' ? body.memory.trim().toLowerCase() : 'none';
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';
    const useSessionMemory = memoryMode === 'session' && sessionId.length > 0;
    const toolsCalled = [];
    const approvals = [];
    const executedWrites = [];

    // Sunucu Tarafı DLP / Redaksiyon Filtresi (LLM'e gitmeden önce)
    const dlpResult = redactPayload(
      { inputs: body.inputs || {}, context: body.context || {} },
      proc.dlp
    );
    const safeInputs = dlpResult.redacted.inputs || {};
    const safeContext = dlpResult.redacted.context || {};
    const dlpRedactions = dlpResult.hits;

    const txAbort = new AbortController();
    res.on?.('close', () => {
      if (!res.writableEnded) txAbort.abort();
    });

    const requestedTemplates = Array.isArray(body.templates) ? body.templates : [];
    const allowedTemplates = requestedTemplates.length
      ? proc.allowed_templates.filter(t => requestedTemplates.includes(t))
      : proc.allowed_templates;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });

    if (!allowedTemplates.length) {
      auditLog.record({
        tx_id: txId,
        proc_id: procId,
        actor,
        model_profile: modelCfg.profile,
        model: modelCfg.model,
        memory: memoryMode,
        dlp_redactions: dlpRedactions,
        outcome: 'rollback',
        reason: 'no_allowed_templates',
        duration_ms: Math.round(performance.now() - txStart)
      });
      sendSSE(res, 'rollback', { tx_id: txId, reason: 'no_allowed_templates' });
      res.end();
      return;
    }

    sendSSE(res, 'state', { tx_id: txId, state: 'thinking' });

    const historyMessages = useSessionMemory ? sessionStore.getHistory(procId, sessionId) : [];
    const userPromptText = formatContextForPrompt(safeInputs, safeContext, historyMessages);
    const imageAttachments = sanitizeImageAttachments(body.attachments);

    const userContent = imageAttachments.length
      ? [
          { type: 'text', text: userPromptText },
          ...imageAttachments.map(att => ({
            type: 'image_url',
            image_url: { url: att.data_url }
          }))
        ]
      : userPromptText;

    const messages = [
      { role: 'system', content: proc.instruction },
      { role: 'user', content: userContent }
    ];

    try {
      let finalParsed = null;

      for (let hop = 0; hop < proc.max_tool_hops; hop++) {
        let streamingStarted = false;
        const createParser = () =>
          new IncrementalSlotParser({
            allowedTemplates,
            allowedSlots: Object.keys(proc.slots),
            onSlotDelta: ({ template, slot, chunk }) => {
              if (!streamingStarted) {
                streamingStarted = true;
                sendSSE(res, 'state', { tx_id: txId, state: 'streaming' });
              }
              sendSSE(res, 'slot-delta', { tx_id: txId, template, slot, chunk });
            }
          });

        const isLastHop = hop === proc.max_tool_hops - 1;
        const enableTools = !isLastHop && Boolean(proc.tools?.length);
        const schemaDeferred = enableTools && modelCfg.deferSchemaOnTools;
        const parser = schemaDeferred ? null : createParser();

        const msg = await streamLLM(proc, allowedTemplates, messages, {
          enableTools,
          modelCfg,
          signal: txAbort.signal,
          onContentChunk: chunk => parser?.feed(chunk)
        });

        if (enableTools && !msg.tool_calls?.length && msg.content) {
          const fallbackCalls = parseFallbackToolCall(msg.content, proc.tools);
          if (fallbackCalls) {
            msg.tool_calls = fallbackCalls;
            msg.content = null;
          }
        }

        if (!msg.tool_calls?.length) {
          if (schemaDeferred) {
            const userQuestion = Object.values(safeInputs).join(' ').trim();
            const contextSources = Object.keys(safeContext).join(', ') || proc.id;
            const slotList = Object.keys(proc.slots).join(', ');
            const tplList = allowedTemplates.join(', ');
            const finalMessages = msg.content
              ? [
                  {
                    role: 'system',
                    content:
                      `Verilen Soru, Yanıt ve Kaynak metinlerindeki gerçek bilgileri JSON şemasındaki ` +
                      `template (${tplList}), confidence (high/medium/low) ve slots (${slotList}) alanlarına eksiksiz yerleştir. ` +
                      `Hazır yanıttaki gerçek bilgileri ve sayıları koru; risk, uyarı veya eksik bilgi varsa uyarı şablonunu seç, bilgi eksikse confidence="low" yap.`
                  },
                  {
                    role: 'user',
                    content:
                      `Soru: ${userQuestion}\n` +
                      `Yanıt: ${msg.content}\n` +
                      `Kaynak: ${contextSources}`
                  }
                ]
              : messages;
            const finalParser = createParser();
            const structuredMsg = await streamLLM(proc, allowedTemplates, finalMessages, {
              enableTools: false,
              modelCfg,
              signal: txAbort.signal,
              onContentChunk: chunk => finalParser.feed(chunk)
            });
            finalParsed = JSON.parse(structuredMsg.content || '');
          } else {
            finalParsed = JSON.parse(msg.content || '');
          }

          // Deterministik VERIFY: şablon, zorunlu slotlar ve min/max kısıtları
          const check = verifyContractOutput(finalParsed, {
            allowedTemplates,
            slotSpecs: proc.slots
          });
          if (!check.ok) {
            throw new Error(check.reason);
          }
          break;
        }

        messages.push(msg);

        for (const call of msg.tool_calls) {
          const tool = proc.tools.find(t => t.name === call.function.name);
          if (!tool) throw new Error(`Tanımsız araç: ${call.function.name}`);

          let args;
          let parseErr = null;
          try {
            args = JSON.parse(call.function.arguments || '{}');
          } catch {
            parseErr = 'args: geçersiz JSON argüman gövdesi';
          }

          // Görev 4: Araç Argümanı Ön-Doğrulama ve 1-Hop Otomatik Onarım (<dialog> ve yürütme ÖNCESİ)
          const validation = parseErr
            ? { ok: false, errors: [parseErr] }
            : validateToolArgs(args, tool.parameters);
          if (!validation.ok) {
            if (hop >= proc.max_tool_hops - 1) {
              throw new Error(`tool_validation_failed:${tool.name}: ${validation.errors.join('; ')}`);
            }
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({
                ok: false,
                validation_errors: validation.errors
              })
            });
            continue;
          }

          const argsSha256 = hashArgs(args);
          const idempotencyKey = `${txId}:${call.id}`;
          let approvedBy = null;

          if (tool.effect === 'write') {
            const expiresAt = Date.now() + approvalTimeoutMs;
            const approvalToken = signApproval(
              {
                txId,
                callId: call.id,
                tool: tool.name,
                argsHash: argsSha256,
                actor,
                expiresAt
              },
              approvalSecret
            );

            // Yarış koşulunu önlemek için bekleyen onay kaydını SSE olayından ÖNCE oluştur
            const approvalPromise = waitForApproval({
              txId,
              callId: call.id,
              tool: tool.name,
              argsHash: argsSha256,
              actor,
              expiresAt,
              timeoutMs: approvalTimeoutMs,
              signal: txAbort.signal
            });

            sendSSE(res, 'approval-required', {
              tx_id: txId,
              call_id: call.id,
              tool: tool.name,
              args,
              args_sha256: argsSha256,
              approval_token: approvalToken,
              expires_at: expiresAt
            });

            const approvalRes = await approvalPromise;
            approvedBy = approvalRes.approved_by;
            approvals.push({
              tool: tool.name,
              decision: approvalRes.decision,
              approved_by: approvalRes.approved_by,
              args_sha256: argsSha256,
              approval_verified: Boolean(approvalRes.approval_verified)
            });
            if (approvalRes.decision !== 'approve') {
              const outcome = executedWrites.length > 0 ? 'partial-commit' : 'rollback';
              auditLog.record({
                tx_id: txId,
                proc_id: procId,
                actor,
                model_profile: modelCfg.profile,
                model: modelCfg.model,
                memory: memoryMode,
                dlp_redactions: dlpRedactions,
                outcome,
                reason: 'user_denied',
                tools_called: toolsCalled,
                ...(executedWrites.length ? { executed_calls: executedWrites } : {}),
                approvals,
                duration_ms: Math.round(performance.now() - txStart)
              });
              if (executedWrites.length > 0) {
                sendSSE(res, 'partial-commit', {
                  tx_id: txId,
                  mutated: true,
                  executed_calls: executedWrites,
                  reason: 'user_denied'
                });
              } else {
                sendSSE(res, 'rollback', { tx_id: txId, reason: 'user_denied' });
              }
              res.end();
              return;
            }
            sendSSE(res, 'state', { tx_id: txId, state: 'thinking' });
          }

          const extraHeaders = {};
          if (actor && actor !== 'anonymous') extraHeaders['X-AHTML-Actor'] = actor;
          if (approvedBy && approvedBy !== 'anonymous') extraHeaders['X-AHTML-Approved-By'] = approvedBy;

          const toolOpts = {
            baseOrigin: boundOrigin,
            allowedOrigins: toolAllowedOrigins,
            extraHeaders,
            idempotencyKey: tool.effect === 'write' ? idempotencyKey : null,
            idempotencyStore: tool.effect === 'write' ? idempotencyStore : null,
            timeoutMs: proc.timeout_ms,
            signal: txAbort.signal,
            fetchImpl: toolFetchImpl
          };
          const result =
            tool.transport === 'mcp'
              ? await executeMcpTool(tool, args, toolOpts)
              : await executeHttpTool(tool, args, toolOpts);
          const callRecord = {
            tool: tool.name,
            call_id: call.id,
            transport: tool.transport || 'http',
            ...(tool.mcp_tool ? { mcp_tool: tool.mcp_tool } : {}),
            effect: tool.effect,
            ...(tool.effect === 'write' ? { idempotency_key: idempotencyKey, args_sha256: argsSha256 } : {}),
            status: result._meta?.status
          };
          toolsCalled.push(callRecord);
          if (tool.effect === 'write') {
            executedWrites.push(callRecord);
          }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(result)
          });
        }
      }

      if (!finalParsed) throw new Error('max_tool_hops sınırı aşıldı');

      // D-V-C-R Bellek Garantisi: Oturum belleğine yalnızca COMMIT aşamasında yazılır
      if (useSessionMemory) {
        const userSummary = Object.values(safeInputs).join(' ').trim();
        sessionStore.commitTurn(procId, sessionId, {
          userMessage: userSummary || JSON.stringify(safeInputs),
          assistantSummary: summarizeCommittedOutput(finalParsed)
        });
      }

      const confidence = finalParsed.confidence || 'medium';
      auditLog.record({
        tx_id: txId,
        proc_id: procId,
        actor,
        model_profile: modelCfg.profile,
        model: modelCfg.model,
        memory: memoryMode,
        dlp_redactions: dlpRedactions,
        outcome: 'commit',
        template: finalParsed.template,
        confidence,
        tools_called: toolsCalled,
        approvals,
        duration_ms: Math.round(performance.now() - txStart)
      });

      sendSSE(res, 'commit', {
        tx_id: txId,
        confidence,
        mutated: executedWrites.length > 0
      });
    } catch (err) {
      const isPartial = executedWrites.length > 0;
      auditLog.record({
        tx_id: txId,
        proc_id: procId,
        actor,
        model_profile: modelCfg.profile,
        model: modelCfg.model,
        memory: memoryMode,
        dlp_redactions: dlpRedactions,
        outcome: isPartial ? 'partial-commit' : 'rollback',
        reason: err.message,
        tools_called: toolsCalled,
        ...(isPartial ? { executed_calls: executedWrites } : {}),
        approvals,
        duration_ms: Math.round(performance.now() - txStart)
      });
      if (!txAbort.signal.aborted) {
        if (isPartial) {
          sendSSE(res, 'partial-commit', {
            tx_id: txId,
            mutated: true,
            executed_calls: executedWrites,
            reason: err.message
          });
        } else {
          sendSSE(res, 'rollback', { tx_id: txId, reason: err.message });
        }
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  }

  async function handleHttpRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

    // Açıkça izinli istemci kökenleri (ör. TRUSTED_CLIENT_ORIGINS=chrome-extension://*) için CORS başlıkları
    const incomingOrigin = req.headers.origin;
    if (incomingOrigin && isTrustedClientOrigin(incomingOrigin)) {
      const origWriteHead = res.writeHead.bind(res);
      res.writeHead = (statusCode, headersOrReason, maybeHeaders) => {
        const corsHeaders = {
          'Access-Control-Allow-Origin': incomingOrigin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-Forwarded-User',
          Vary: 'Origin'
        };
        if (typeof headersOrReason === 'object' && headersOrReason !== null) {
          return origWriteHead(statusCode, { ...corsHeaders, ...headersOrReason });
        }
        if (typeof maybeHeaders === 'object' && maybeHeaders !== null) {
          return origWriteHead(statusCode, headersOrReason, { ...corsHeaders, ...maybeHeaders });
        }
        return origWriteHead(statusCode, corsHeaders);
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204).end();
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({
          status: 'ok',
          rfc: '0001-v0.4',
          auth_mode: authMode,
          db_engine: 'sqlite (node:sqlite)',
          db_path: dbPath === ':memory:' ? ':memory:' : path.relative(ROOT_DIR, dbPath),
          procedures: registry.list(),
          active_sessions: sessionStore.size(),
          audit_entries: auditLog.count(),
          idempotency_keys: idempotencyStore.count(),
          llm_base_url: llmBaseUrl
        })
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/db/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({
          ok: true,
          engine: 'sqlite (node:sqlite)',
          path: dbPath === ':memory:' ? ':memory:' : path.relative(ROOT_DIR, dbPath),
          tables: getTableStats(db)
        })
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/audit') {
      const auth = await resolveAuthenticatedActor(req);
      if (!auth.ok) {
        res
          .writeHead(401, {
            'Content-Type': 'application/json; charset=utf-8',
            'WWW-Authenticate': 'Bearer realm="ahtml-gateway"'
          })
          .end(JSON.stringify({ ok: false, error: auth.reason }));
        return;
      }
      const limit = Number(url.searchParams.get('limit') || 20);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({
          count: auditLog.count(),
          entries: auditLog.recent(limit)
        })
      );
      return;
    }

    // Referans domain arka ucu: /internal/records (gerçek durum tutar)
    if (url.pathname === '/internal/records') {
      if (req.method === 'GET') {
        const id = url.searchParams.get('id');
        if (id) {
          const record = recordStore.get(id);
          if (!record) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end(
              JSON.stringify({ ok: false, error: `Fatura kaydı bulunamadı: ${id}` })
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
            JSON.stringify({ ok: true, record })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
          JSON.stringify({ ok: true, records: recordStore.list() })
        );
        return;
      }

      if (req.method === 'POST') {
        const { key: idemKey, cached } = getCachedIdempotent(req, url.pathname);
        if (cached) {
          res.writeHead(cached.status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(cached.body));
          return;
        }
        let payload;
        try {
          payload = await readJsonBody(req);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }).end(
            JSON.stringify({ ok: false, error: 'Geçersiz JSON gövdesi' })
          );
          return;
        }
        const result = recordStore.update(payload.id, payload.status);
        const bodyObj = result.ok
          ? {
              ok: true,
              previous: result.previous,
              updated: result.updated,
              timestamp: result.updated.updated_at
            }
          : { ok: false, error: result.error };
        storeIdempotent(idemKey, result.code, bodyObj, '/internal/records');
        res.writeHead(result.code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(bodyObj));
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/internal/records/reset') {
      recordStore.reset();
      idempotencyStore.clear();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({ ok: true, records: recordStore.list() })
      );
      return;
    }

    // Demo Showcase Dikey Domain API Uç Noktaları
    const jsonRes = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    };

    const handleIdempotentPost = async handlerFn => {
      const { key: idemKey, cached } = getCachedIdempotent(req, url.pathname);
      if (cached) return jsonRes(cached.status, cached.body);
      const payload = await readJsonBody(req).catch(() => null);
      if (!payload) return jsonRes(400, { ok: false, error: 'Geçersiz JSON' });
      const r = handlerFn(payload);
      storeIdempotent(idemKey, r.code, r, url.pathname);
      return jsonRes(r.code, r);
    };

    if (url.pathname === '/internal/clinical/orders') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, orders: showcaseStores.clinical.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => showcaseStores.clinical.addOrder(p));
    }

    if (url.pathname === '/internal/devops/services') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, services: showcaseStores.devops.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => showcaseStores.devops.action(p));
    }

    if (url.pathname === '/internal/claims') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, claims: showcaseStores.claims.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => showcaseStores.claims.create(p));
    }

    if (url.pathname === '/internal/legal/notes') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, notes: showcaseStores.legal.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => showcaseStores.legal.addRevision(p));
    }

    if (url.pathname === '/internal/crm/refunds') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, orders: showcaseStores.crm.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => showcaseStores.crm.processRefund(p));
    }

    if (url.pathname === '/internal/sap/orders') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, orders: showcaseStores.sap.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => showcaseStores.sap.createOrder(p));
    }

    if (url.pathname === '/internal/soc/incidents') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, incidents: showcaseStores.soc.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => showcaseStores.soc.contain(p));
    }

    // Genel Amaçlı (Tablosuz) Universal Demo API Uç Noktaları
    if (url.pathname === '/internal/universal/docs') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, docs: universalStores.docs.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => universalStores.docs.save(p));
    }

    if (url.pathname === '/internal/universal/outbox') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, messages: universalStores.outbox.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => universalStores.outbox.send(p));
    }

    if (url.pathname === '/internal/universal/tasks') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, tasks: universalStores.tasks.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => universalStores.tasks.upsert(p));
    }

    if (url.pathname === '/internal/universal/requests') {
      if (req.method === 'GET') return jsonRes(200, { ok: true, requests: universalStores.requests.list() });
      if (req.method === 'POST') return handleIdempotentPost(p => universalStores.requests.create(p));
    }

    if (req.method === 'POST' && url.pathname === '/internal/universal/reset') {
      universalStores.resetAll();
      idempotencyStore.clear();
      return jsonRes(200, { ok: true });
    }

    // Gmail REST API v1 / Yerel Önizleme Bağlayıcısı (HITL + X-Idempotency-Key korumalı)
    if (req.method === 'GET' && url.pathname === '/internal/gmail/status') {
      return jsonRes(200, {
        ok: true,
        mode: gmailConnector.isLiveConfigured() ? 'gmail-api' : 'local-preview'
      });
    }

    if (req.method === 'POST' && (url.pathname === '/internal/gmail/draft' || url.pathname === '/internal/gmail/send')) {
      const { key: idemKey, cached } = getCachedIdempotent(req, url.pathname);
      if (cached) return jsonRes(cached.status, cached.body);
      const payload = await readJsonBody(req).catch(() => null);
      if (!payload) return jsonRes(400, { ok: false, error: 'Geçersiz JSON' });
      try {
        const result =
          url.pathname === '/internal/gmail/draft'
            ? await gmailConnector.createDraft({
                to: payload.to || payload.alici,
                subject: payload.subject || payload.konu,
                body: payload.body || payload.mesaj,
                threadId: payload.thread_id || ''
              })
            : await gmailConnector.sendMessage({
                to: payload.to || payload.alici,
                subject: payload.subject || payload.konu,
                body: payload.body || payload.mesaj,
                threadId: payload.thread_id || ''
              });
        storeIdempotent(idemKey, result.code, result, url.pathname);
        return jsonRes(result.code, result);
      } catch (err) {
        return jsonRes(400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/internal/mcp') {
      const rpc = await readJsonBody(req).catch(() => null);
      if (!rpc) {
        return jsonRes(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Geçersiz JSON' } });
      }
      const rpcResponse = await mcpHandler(rpc);
      return jsonRes(200, rpcResponse);
    }

    if (req.method === 'POST' && url.pathname === '/internal/showcase/reset') {
      recordStore.reset();
      showcaseStores.resetAll();
      idempotencyStore.clear();
      return jsonRes(200, { ok: true });
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/cproc/sessions/')) {
      const auth = await resolveAuthenticatedActor(req);
      if (!auth.ok) {
        res
          .writeHead(401, {
            'Content-Type': 'application/json; charset=utf-8',
            'WWW-Authenticate': 'Bearer realm="ahtml-gateway"'
          })
          .end(JSON.stringify({ ok: false, error: auth.reason }));
        return;
      }
      const m = url.pathname.match(/^\/cproc\/sessions\/([^/]+)\/([^/]+)$/);
      if (m) {
        const cleared = sessionStore.clear(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
        res.writeHead(cleared ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' }).end(
          JSON.stringify({ ok: cleared })
        );
        return;
      }
    }

    if (req.method === 'POST' && url.pathname.startsWith('/cproc/')) {
      const decisionMatch = url.pathname.match(/^\/cproc\/tx\/([^/]+)\/decision$/);
      if (decisionMatch) {
        // Görev 3: Aynı-köken (Origin) doğrulaması (+ açıkça izinli eklenti kökenleri)
        const reqOrigin = req.headers.origin;
        if (reqOrigin) {
          const expectedOrigin = req.headers.host ? `http://${req.headers.host}` : boundOrigin;
          if (reqOrigin !== expectedOrigin && reqOrigin !== boundOrigin && !isTrustedClientOrigin(reqOrigin)) {
            return jsonRes(403, { ok: false, error: 'cross_origin_decision_forbidden' });
          }
        }

        const auth = await resolveAuthenticatedActor(req);
        if (!auth.ok) {
          res
            .writeHead(401, {
              'Content-Type': 'application/json; charset=utf-8',
              'WWW-Authenticate': 'Bearer realm="ahtml-gateway"'
            })
            .end(JSON.stringify({ ok: false, error: auth.reason }));
          return;
        }

        const txId = decisionMatch[1];
        const bodyData = await readJsonBody(req).catch(() => null);
        if (!bodyData) return jsonRes(400, { ok: false, error: 'Geçersiz JSON' });

        const { call_id, decision, approval_token } = bodyData;
        const approver = auth.actor;
        const pending = pendingApprovals.get(txId);
        if (!pending || pending.callId !== call_id) {
          res.writeHead(404).end('Aktif onay bulunamadı');
          return;
        }

        // Görev 3: Sabit zamanlı HMAC + aktör + süre doğrulaması
        const sigCheck = verifyApproval(
          {
            token: approval_token,
            txId,
            callId: call_id,
            tool: pending.tool,
            argsHash: pending.argsHash,
            actor: approver,
            expiresAt: pending.expiresAt
          },
          approvalSecret
        );
        if (!sigCheck.ok) {
          return jsonRes(403, { ok: false, error: sigCheck.reason });
        }

        pending.resolve({
          decision,
          approved_by: approver,
          args_sha256: pending.argsHash,
          approval_verified: true
        });
        res.writeHead(200).end('OK');
        return;
      }

      const procId = url.pathname.slice('/cproc/'.length);
      return handleProcedure(req, res, procId);
    }

    if (req.method === 'GET') {
      if (url.pathname === '/spec' || url.pathname === '/spec/') {
        try {
          const content = await fs.readFile(path.join(publicDir, 'spec.html'));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(content);
        } catch {
          res.writeHead(404).end('Spec bulunamadı');
        }
        return;
      }

      if (url.pathname === '/RFC-0001.txt') {
        try {
          const content = await fs.readFile(path.join(ROOT_DIR, 'docs', 'RFC-0001.txt'));
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(content);
        } catch {
          res.writeHead(404).end('RFC-0001.txt bulunamadı');
        }
        return;
      }

      const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const safePath = path.resolve(publicDir, relPath);
      if (!safePath.startsWith(publicDir + path.sep)) {
        res.writeHead(403).end('Yasak');
        return;
      }
      try {
        // Sunucu taraflı canlı tablo enjeksiyonu (sıfır istemci JS, HTML kaçışlı)
        const ssrMap = {
          'demos/fatura.html': () => renderInvoiceRowsHtml(recordStore.listWithNotes()),
          'demos/klinik.html': () => showcaseStores.clinical.renderRowsHtml(),
          'demos/devops.html': () => showcaseStores.devops.renderRowsHtml(),
          'demos/multimodal.html': () => showcaseStores.claims.renderRowsHtml(),
          'demos/hukuk.html': () => showcaseStores.legal.renderRowsHtml(),
          'demos/eticaret.html': () => showcaseStores.crm.renderRowsHtml(),
          'demos/sap-erp.html': () => showcaseStores.sap.renderRowsHtml(),
          'demos/siber.html': () => showcaseStores.soc.renderRowsHtml(),
          'demos/belge.html': () => universalStores.docs.renderCardsHtml(),
          'demos/gelen-kutusu.html': () => universalStores.outbox.renderCardsHtml(),
          'demos/kanban.html': () => universalStores.tasks.renderBoardHtml(),
          'demos/akilli-form.html': () => universalStores.requests.renderCardsHtml()
        };
        if (Object.prototype.hasOwnProperty.call(ssrMap, relPath)) {
          const html = await fs.readFile(safePath, 'utf8');
          const rowsHtml = ssrMap[relPath]();
          const rendered = html.replace(
            /<!--SSR_ROWS_START-->[\s\S]*?<!--SSR_ROWS_END-->/,
            `<!--SSR_ROWS_START-->\n${rowsHtml}\n        <!--SSR_ROWS_END-->`
          );
          res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] }).end(rendered);
          return;
        }
        const content = await fs.readFile(safePath);
        const ext = path.extname(safePath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' }).end(content);
      } catch {
        res.writeHead(404).end('Bulunamadı');
      }
      return;
    }

    res.writeHead(405).end('İzin verilmeyen metot');
  }

  const server = http.createServer(handleHttpRequest);

  async function start() {
    await new Promise(resolve => {
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        boundOrigin = `http://127.0.0.1:${actualPort}`;
        resolve();
      });
    });
    if (!silent) {
      console.log(`A-HTML Streaming Gateway çalışıyor -> ${boundOrigin}`);
      console.log(`LLM Uç Noktası -> ${llmBaseUrl}`);
      console.log(`Yüklü Prosedürler -> ${registry.list().join(', ') || '(yok)'}`);
    }
    return {
      origin: boundOrigin,
      port: server.address().port
    };
  }

  async function close() {
    registry.close();
    await new Promise(resolve => server.close(() => resolve()));
    if (ownsDb) db.close();
  }

  return {
    server,
    handleHttpRequest,
    db,
    registry,
    sessionStore,
    recordStore,
    showcaseStores,
    universalStores,
    idempotencyStore,
    auditLog,
    approvalSecret,
    start,
    close
  };
}

// Doğrudan çalıştırıldığında sunucuyu başlat (Windows sürücü harfi büyük/küçük farkına dayanıklı)
const isDirectEntry =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()
    : path.resolve(process.argv[1]) === __filename);

if (isDirectEntry) {
  const gateway = await createGatewayServer();
  await gateway.start();

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      gateway.close().finally(() => process.exit(0));
    });
  }
}
