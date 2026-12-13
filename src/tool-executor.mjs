// src/tool-executor.mjs — RFC-0001 Gerçek HTTP Araç Yürütücüsü (sıfır bağımlılık)

/**
 * URL şablonundaki `{param}` yer tutucularını args değerleriyle doldurur.
 * Kullanılan anahtarları döner ki GET sorgu parametrelerinde yinelenmesin.
 */
function interpolateEndpoint(endpoint, args, baseOrigin) {
  const usedKeys = new Set();
  const interpolated = endpoint.replace(/\{([a-zA-Z0-9_-]+)\}/g, (match, key) => {
    if (args && Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined && args[key] !== null) {
      usedKeys.add(key);
      return encodeURIComponent(String(args[key]));
    }
    return match;
  });

  const url = interpolated.startsWith('/')
    ? new URL(interpolated, baseOrigin)
    : new URL(interpolated);

  return { url, usedKeys };
}

/**
 * Bir .cproc [[tools]] tanımını gerçek HTTP uç noktasına yönlendirir.
 * - SSRF koruması: yalnızca same-origin (baseOrigin) veya allowedOrigins listesindeki hedeflere izin verir
 * - GET / DELETE: kalan parametreler query string olarak eklenir
 * - POST / PUT / PATCH: parametreler JSON gövdesi olarak gönderilir
 */
export async function executeHttpTool(
  tool,
  args = {},
  {
    baseOrigin = 'http://127.0.0.1:3000',
    allowedOrigins = null,
    extraHeaders = null,
    idempotencyKey = null,
    idempotencyStore = null,
    timeoutMs = 15000,
    signal,
    fetchImpl = fetch
  } = {}
) {
  if (!tool?.endpoint) {
    throw new Error(`Araç endpoint tanımı eksik: ${tool?.name || 'bilinmeyen'}`);
  }

  const { url, usedKeys } = interpolateEndpoint(tool.endpoint, args, baseOrigin);

  // SSRF koruması: izinli hedef köken (origin) denetimi
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`SSRF engellendi (${tool.name}): desteklenmeyen protokol ${url.protocol}`);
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
    throw new Error(`SSRF engellendi (${tool.name}): izinli olmayan hedef köken ${url.origin}`);
  }
  const method = (tool.method || 'POST').toUpperCase();
  const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
  if (tool.effect === 'write' && idempotencyKey) {
    headers['X-Idempotency-Key'] = String(idempotencyKey);
  }
  let body;

  if (method === 'GET' || method === 'DELETE') {
    for (const [k, v] of Object.entries(args || {})) {
      if (usedKeys.has(k)) continue;
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(args || {});
  }

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const combinedSignal = AbortSignal.any(signals);

  const storeKey =
    tool.effect === 'write' && idempotencyKey && idempotencyStore
      ? `http-tool::${tool.name}::${String(idempotencyKey)}`
      : null;
  if (storeKey) {
    const cached = idempotencyStore.get(storeKey);
    if (cached?.response) {
      return {
        ...cached.response,
        _meta: {
          ...(cached.response._meta || {}),
          idempotent_replay: true
        }
      };
    }
  }

  const startedAt = performance.now();
  const res = await fetchImpl(url, { method, headers, body, signal: combinedSignal });
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

  const rawText = await res.text();
  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const detail = parsed?.error || rawText.slice(0, 160) || res.statusText;
    throw new Error(`Araç HTTP hatası (${tool.name} ${method} ${res.status}): ${detail}`);
  }

  const resultObj =
    parsed !== null && typeof parsed === 'object'
      ? { ...parsed, _meta: { method, status: res.status, duration_ms: durationMs } }
      : {
          ok: true,
          status: res.status,
          body: rawText,
          _meta: { method, status: res.status, duration_ms: durationMs }
        };

  if (storeKey) {
    idempotencyStore.set(storeKey, tool.name, resultObj);
  }
  return resultObj;
}
