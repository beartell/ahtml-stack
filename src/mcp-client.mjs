// src/mcp-client.mjs — RFC-0001 Sıfır Bağımlılıklı MCP Streamable HTTP (JSON-RPC 2.0) İstemcisi ve Referans İşleyici

const MCP_PROTOCOL_VERSION = '2025-03-26';

/**
 * SSRF koruması: MCP sunucu uç noktasının izinli kökenler (same-origin veya allowedOrigins)
 * içinde olduğunu doğrular.
 */
function resolveAndGuardMcpUrl(endpoint, baseOrigin, allowedOrigins, toolName) {
  const url = endpoint.startsWith('/') ? new URL(endpoint, baseOrigin) : new URL(endpoint);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`SSRF engellendi (${toolName}): desteklenmeyen protokol ${url.protocol}`);
  }

  const allowSet = new Set([new URL(baseOrigin).origin]);
  let allowAll = false;
  if (Array.isArray(allowedOrigins)) {
    for (const raw of allowedOrigins) {
      const item = String(raw || '').trim();
      if (!item) continue;
      if (item === '*') {
        allowAll = true;
      } else {
        try {
          allowSet.add(new URL(item).origin);
        } catch {
          // geçersiz kökeni yoksay
        }
      }
    }
  }

  if (!allowAll && !allowSet.has(url.origin)) {
    throw new Error(`SSRF engellendi (${toolName}): izinli olmayan MCP hedef kökeni ${url.origin}`);
  }

  return url;
}

/**
 * MCP Streamable HTTP yanıtını ayrıştırır (hem doğrudan application/json hem text/event-stream destekler).
 */
function parseMcpResponseBody(rawText, contentType = '') {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  if (contentType.includes('text/event-stream') || trimmed.startsWith('data:') || trimmed.startsWith('event:')) {
    let lastJson = null;
    for (const frame of trimmed.split(/\r?\n\r?\n/)) {
      const dataLines = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) {
        const joined = dataLines.join('\n');
        if (joined && joined !== '[DONE]') {
          lastJson = JSON.parse(joined);
        }
      }
    }
    return lastJson;
  }

  return JSON.parse(trimmed);
}

/**
 * Tek bir MCP JSON-RPC 2.0 çağrısı gönderir.
 */
export async function callMcpRpc(
  endpoint,
  method,
  params = {},
  {
    toolName = 'mcp',
    baseOrigin = 'http://127.0.0.1:3000',
    allowedOrigins = null,
    extraHeaders = null,
    timeoutMs = 15000,
    signal,
    sessionId = null,
    rpcId = 1,
    fetchImpl = fetch
  } = {}
) {
  const url = resolveAndGuardMcpUrl(endpoint, baseOrigin, allowedOrigins, toolName);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    ...(extraHeaders || {})
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const combinedSignal = AbortSignal.any(signals);

  const startedAt = performance.now();
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
    signal: combinedSignal
  });
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`MCP HTTP hatası (${toolName} ${res.status}): ${rawText.slice(0, 160)}`);
  }

  const parsed = parseMcpResponseBody(rawText, res.headers?.get?.('content-type') || '');
  if (!parsed) {
    throw new Error(`MCP boş yanıt döndü (${toolName})`);
  }
  if (parsed.error) {
    const msg = parsed.error.message || JSON.stringify(parsed.error);
    throw new Error(`MCP JSON-RPC hatası (${toolName} [${parsed.error.code ?? 'err'}]): ${msg}`);
  }

  return {
    result: parsed.result,
    sessionId: res.headers?.get?.('mcp-session-id') || sessionId,
    status: res.status,
    durationMs
  };
}

/**
 * MCP sunucusundaki araç listesini keşfeder (tools/list).
 */
export async function listMcpTools(endpoint, options = {}) {
  const { result } = await callMcpRpc(endpoint, 'tools/list', {}, { ...options, toolName: 'mcp:tools/list' });
  return Array.isArray(result?.tools) ? result.tools : [];
}

/**
 * .cproc [[tools]] (transport = "mcp") tanımını MCP tools/call üzerinden yürütür.
 */
export async function executeMcpTool(
  tool,
  args = {},
  {
    baseOrigin = 'http://127.0.0.1:3000',
    allowedOrigins = null,
    extraHeaders = null,
    idempotencyKey = null,
    timeoutMs = 15000,
    signal,
    fetchImpl = fetch
  } = {}
) {
  if (!tool?.endpoint) {
    throw new Error(`MCP araç endpoint tanımı eksik: ${tool?.name || 'bilinmeyen'}`);
  }

  const remoteName = tool.mcp_tool || tool.name;
  const rpcParams = { name: remoteName, arguments: args || {} };
  const mergedHeaders = { ...(extraHeaders || {}) };
  if (tool.effect === 'write' && idempotencyKey) {
    rpcParams._meta = { idempotencyKey: String(idempotencyKey) };
    mergedHeaders['X-Idempotency-Key'] = String(idempotencyKey);
  }

  const { result, status, durationMs } = await callMcpRpc(
    tool.endpoint,
    'tools/call',
    rpcParams,
    {
      toolName: tool.name,
      baseOrigin,
      allowedOrigins,
      extraHeaders: mergedHeaders,
      timeoutMs,
      signal,
      fetchImpl
    }
  );

  const textParts = Array.isArray(result?.content)
    ? result.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text)
    : [];
  const combinedText = textParts.join('\n').trim();

  if (result?.isError) {
    throw new Error(`MCP araç uygulama hatası (${tool.name}): ${combinedText || 'bilinmeyen hata'}`);
  }

  let data = result?.structuredContent ?? null;
  if (data === null && combinedText) {
    try {
      data = JSON.parse(combinedText);
    } catch {
      data = { text: combinedText };
    }
  }

  const basePayload = data && typeof data === 'object' ? data : { ok: true, result };
  return {
    ...basePayload,
    _meta: {
      transport: 'mcp',
      mcp_tool: remoteName,
      status,
      duration_ms: durationMs
    }
  };
}

/**
 * Sıfır bağımlılıklı referans MCP Streamable HTTP (JSON-RPC 2.0) sunucu işleyicisi.
 * Gateway içinde `/internal/mcp` uç noktasında veya birim testlerinde kullanılabilir.
 */
export function createReferenceMcpHandler({
  serverName = 'ahtml-reference-mcp',
  version = '0.5.0',
  tools = [],
  idempotencyStore = null,
  maxIdempotencyCache = 1000
} = {}) {
  const toolMap = new Map(tools.map(t => [t.name, t]));
  const idempotencyCache = new Map(); // idempotencyStore verilmezse bellek içi yedek

  function getCachedMcpResult(cacheKey) {
    if (!cacheKey) return null;
    if (idempotencyStore) {
      const hit = idempotencyStore.get(cacheKey);
      return hit?.response || null;
    }
    return idempotencyCache.get(cacheKey) || null;
  }

  function cacheIdempotentResult(cacheKey, toolName, resultObj) {
    if (!cacheKey) return;
    if (idempotencyStore) {
      idempotencyStore.set(cacheKey, toolName, resultObj);
      return;
    }
    if (idempotencyCache.size >= maxIdempotencyCache) {
      const oldest = idempotencyCache.keys().next().value;
      if (oldest !== undefined) idempotencyCache.delete(oldest);
    }
    idempotencyCache.set(cacheKey, resultObj);
  }

  return async function handleJsonRpc(rpc) {
    if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: rpc?.id ?? null,
        error: { code: -32600, message: 'Geçersiz JSON-RPC 2.0 isteği' }
      };
    }

    const id = rpc.id ?? null;

    if (rpc.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version }
        }
      };
    }

    if (rpc.method === 'notifications/initialized') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (rpc.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: Array.from(toolMap.values()).map(t => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema || { type: 'object', properties: {} },
            annotations: { readOnlyHint: t.effect === 'read' }
          }))
        }
      };
    }

    if (rpc.method === 'tools/call') {
      const name = rpc.params?.name;
      const args = rpc.params?.arguments || {};
      const idempotencyKey = rpc.params?._meta?.idempotencyKey;
      const tool = toolMap.get(name);
      if (!tool) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Bilinmeyen MCP aracı: ${name}` }
        };
      }

      const cacheKey = idempotencyKey ? `mcp::${name}::${idempotencyKey}` : null;
      const cachedResult = getCachedMcpResult(cacheKey);
      if (cachedResult) {
        return {
          jsonrpc: '2.0',
          id,
          result: cachedResult
        };
      }

      try {
        const out = await tool.execute(args);
        const isErr = out && out.ok === false;
        const rpcResult = {
          isError: Boolean(isErr),
          content: [{ type: 'text', text: JSON.stringify(out) }],
          structuredContent: out
        };
        if (cacheKey && !isErr) {
          cacheIdempotentResult(cacheKey, name, rpcResult);
        }
        return { jsonrpc: '2.0', id, result: rpcResult };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err.message }]
          }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Desteklenmeyen MCP metodu: ${rpc.method}` }
    };
  };
}
