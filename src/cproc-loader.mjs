// src/cproc-loader.mjs — RFC-0001 Sıfır Bağımlılıklı .cproc TOML Yükleyici ve Hot-Reload
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_DLP_RULES, ALL_DLP_RULES } from './dlp.mjs';

/**
 * RFC-0001 .cproc dosyaları için sıfır bağımlılıklı minimal TOML ayrıştırıcısı.
 * Desteklenen yapılar:
 * - Yorumlar (# ...)
 * - Bölümler ([section], [a.b]) ve tablo dizileri ([[tools]])
 * - Anahtar = değer atamaları (bare / tırnaklı anahtar)
 * - Çok satırlı metinler ("""...""" ve '''...''')
 * - Tek satırlı metinler ("..." kaçış dizileriyle ve '...')
 * - Sayılar (tam / ondalıklı), mantıksal değerler (true / false)
 * - Diziler (["a", "b"], çok satırlı dahil)
 * - Satır içi tablolar ({ k = "v", ... })
 */
export function parseToml(input) {
  if (typeof input !== 'string') {
    throw new Error('TOML girdisi metin olmalıdır');
  }

  let pos = 0;
  let line = 1;
  const len = input.length;

  const peek = (offset = 0) => input[pos + offset];
  const eof = () => pos >= len;

  function fail(message) {
    throw new Error(`TOML sözdizimi hatası (satır ${line}): ${message}`);
  }

  function advance() {
    const ch = input[pos++];
    if (ch === '\n') line++;
    return ch;
  }

  function skipHorizontalWhitespace() {
    while (!eof()) {
      const ch = peek();
      if (ch === ' ' || ch === '\t') advance();
      else break;
    }
  }

  function skipComment() {
    if (peek() === '#') {
      while (!eof() && peek() !== '\n') advance();
    }
  }

  function skipWhitespaceAndComments() {
    while (!eof()) {
      const ch = peek();
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        advance();
      } else if (ch === '#') {
        skipComment();
      } else {
        break;
      }
    }
  }

  function expectLineEnd() {
    skipHorizontalWhitespace();
    skipComment();
    if (eof()) return;
    if (peek() === '\r') advance();
    if (peek() === '\n') {
      advance();
      return;
    }
    fail(`Satır sonu bekleniyordu, '${peek()}' bulundu`);
  }

  function parseEscapeSequence() {
    if (eof()) fail('Tamamlanmamış kaçış dizisi');
    const esc = advance();
    switch (esc) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      case '"': return '"';
      case '\\': return '\\';
      case 'u': {
        const hex = input.slice(pos, pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail(`Geçersiz unicode kaçışı: \\u${hex}`);
        pos += 4;
        return String.fromCharCode(parseInt(hex, 16));
      }
      default:
        fail(`Desteklenmeyen kaçış dizisi: \\${esc}`);
    }
  }

  function parseBasicString() {
    // """ multiline check
    if (input.startsWith('"""', pos)) {
      pos += 3;
      if (peek() === '\r' && peek(1) === '\n') {
        pos += 2;
        line++;
      } else if (peek() === '\n') {
        advance();
      }
      let out = '';
      while (!eof()) {
        if (input.startsWith('"""', pos)) {
          pos += 3;
          return out;
        }
        const ch = advance();
        if (ch === '\\') {
          // Satır sonu kaçışı (line-ending backslash)
          if (peek() === '\r' || peek() === '\n' || peek() === ' ' || peek() === '\t') {
            let look = pos;
            while (look < len && (input[look] === ' ' || input[look] === '\t')) look++;
            if (input[look] === '\r' || input[look] === '\n') {
              while (!eof() && (peek() === ' ' || peek() === '\t' || peek() === '\r' || peek() === '\n')) {
                advance();
              }
              continue;
            }
          }
          out += parseEscapeSequence();
        } else {
          out += ch;
        }
      }
      fail('Kapatılmamış çok satırlı metin (""")');
    }

    // Tek satırlı "..."
    advance(); // opening "
    let out = '';
    while (!eof()) {
      const ch = advance();
      if (ch === '"') return out;
      if (ch === '\n' || ch === '\r') fail('Kapatılmamış metin dizesi');
      if (ch === '\\') out += parseEscapeSequence();
      else out += ch;
    }
    fail('Kapatılmamış metin dizesi');
  }

  function parseLiteralString() {
    if (input.startsWith("'''", pos)) {
      pos += 3;
      if (peek() === '\r' && peek(1) === '\n') {
        pos += 2;
        line++;
      } else if (peek() === '\n') {
        advance();
      }
      let out = '';
      while (!eof()) {
        if (input.startsWith("'''", pos)) {
          pos += 3;
          return out;
        }
        out += advance();
      }
      fail("Kapatılmamış çok satırlı literal metin (''')");
    }

    advance(); // opening '
    let out = '';
    while (!eof()) {
      const ch = advance();
      if (ch === "'") return out;
      if (ch === '\n' || ch === '\r') fail('Kapatılmamış literal metin');
      out += ch;
    }
    fail('Kapatılmamış literal metin');
  }

  function parseKeySegment() {
    skipHorizontalWhitespace();
    const ch = peek();
    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    let key = '';
    while (!eof() && /[A-Za-z0-9_-]/.test(peek())) {
      key += advance();
    }
    if (!key) fail('Geçerli bir anahtar bekleniyordu');
    return key;
  }

  function parseKeyPath() {
    const parts = [parseKeySegment()];
    while (true) {
      skipHorizontalWhitespace();
      if (peek() === '.') {
        advance();
        parts.push(parseKeySegment());
      } else {
        break;
      }
    }
    return parts;
  }

  function parseArray() {
    advance(); // [
    const arr = [];
    while (true) {
      skipWhitespaceAndComments();
      if (eof()) fail('Kapatılmamış dizi ([)');
      if (peek() === ']') {
        advance();
        return arr;
      }
      arr.push(parseValue());
      skipWhitespaceAndComments();
      if (eof()) fail('Kapatılmamış dizi ([)');
      if (peek() === ',') {
        advance();
        continue;
      }
      if (peek() === ']') {
        advance();
        return arr;
      }
      fail(`Dizi içinde ',' veya ']' bekleniyordu, '${peek()}' bulundu`);
    }
  }

  function parseInlineTable() {
    advance(); // {
    const obj = {};
    skipHorizontalWhitespace();
    if (peek() === '}') {
      advance();
      return obj;
    }
    while (true) {
      skipHorizontalWhitespace();
      if (eof()) fail('Kapatılmamış satır içi tablo ({)');
      const keyParts = parseKeyPath();
      skipHorizontalWhitespace();
      if (peek() !== '=') fail("Satır içi tabloda '=' bekleniyordu");
      advance();
      skipHorizontalWhitespace();
      const val = parseValue();
      setNestedKey(obj, keyParts, val);
      skipHorizontalWhitespace();
      if (eof()) fail('Kapatılmamış satır içi tablo ({)');
      if (peek() === ',') {
        advance();
        skipHorizontalWhitespace();
        if (peek() === '}') {
          advance();
          return obj;
        }
        continue;
      }
      if (peek() === '}') {
        advance();
        return obj;
      }
      fail(`Satır içi tabloda ',' veya '}' bekleniyordu, '${peek()}' bulundu`);
    }
  }

  function parseValue() {
    skipHorizontalWhitespace();
    if (eof()) fail('Değer bekleniyordu');
    const ch = peek();

    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    if (ch === '[') return parseArray();
    if (ch === '{') return parseInlineTable();

    // Bare token: boolean veya sayı
    let token = '';
    while (!eof() && !/[\s,\]\}#]/.test(peek())) {
      token += advance();
    }

    if (token === 'true') return true;
    if (token === 'false') return false;

    const cleanNum = token.replace(/_/g, '');
    if (/^[+-]?\d+$/.test(cleanNum)) {
      return Number.parseInt(cleanNum, 10);
    }
    if (/^[+-]?(?:\d+\.\d+|\d+(?:\.\d+)?[eE][+-]?\d+)$/.test(cleanNum)) {
      return Number.parseFloat(cleanNum);
    }

    fail(`Geçersiz değer: '${token}'`);
  }

  function setNestedKey(target, parts, value) {
    let cur = target;
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i];
      if (cur[k] === undefined) {
        cur[k] = {};
      } else if (typeof cur[k] !== 'object' || cur[k] === null || Array.isArray(cur[k])) {
        fail(`'${k}' anahtarı zaten tablo olmayan bir değerle tanımlı`);
      }
      cur = cur[k];
    }
    const last = parts[parts.length - 1];
    if (Object.prototype.hasOwnProperty.call(cur, last)) {
      fail(`Yinelenen anahtar: '${parts.join('.')}'`);
    }
    cur[last] = value;
  }

  function navigateSection(rootObj, parts, isArrayTable) {
    let cur = rootObj;
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i];
      if (cur[k] === undefined) {
        cur[k] = {};
      } else if (Array.isArray(cur[k])) {
        cur = cur[k][cur[k].length - 1];
        continue;
      } else if (typeof cur[k] !== 'object' || cur[k] === null) {
        fail(`'${k}' bölümü çakışıyor`);
      }
      cur = cur[k];
    }

    const last = parts[parts.length - 1];
    if (isArrayTable) {
      if (cur[last] === undefined) {
        cur[last] = [];
      } else if (!Array.isArray(cur[last])) {
        fail(`'${last}' zaten tablo dizisi olarak tanımlı değil`);
      }
      const item = {};
      cur[last].push(item);
      return item;
    }

    if (cur[last] === undefined) {
      cur[last] = {};
    } else if (typeof cur[last] !== 'object' || cur[last] === null || Array.isArray(cur[last])) {
      fail(`'${last}' bölümü zaten başka bir türle tanımlı`);
    }
    return cur[last];
  }

  const root = {};
  let currentTable = root;

  while (true) {
    skipWhitespaceAndComments();
    if (eof()) break;

    if (peek() === '[') {
      advance();
      const isArrayTable = peek() === '[';
      if (isArrayTable) advance();

      const headerParts = parseKeyPath();
      skipHorizontalWhitespace();

      if (peek() !== ']') fail("Bölüm başlığında ']' bekleniyordu");
      advance();
      if (isArrayTable) {
        if (peek() !== ']') fail("Tablo dizisi başlığında ']]' bekleniyordu");
        advance();
      }
      expectLineEnd();
      currentTable = navigateSection(root, headerParts, isArrayTable);
      continue;
    }

    const keyParts = parseKeyPath();
    skipHorizontalWhitespace();
    if (peek() !== '=') fail(`'${keyParts.join('.')}' sonrası '=' bekleniyordu`);
    advance();
    const val = parseValue();
    expectLineEnd();
    setNestedKey(currentTable, keyParts, val);
  }

  return root;
}

const VALID_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_TRANSPORTS = new Set(['http', 'mcp']);
const VALID_PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

function parseParamSpec(rawSpec) {
  const spec = String(rawSpec).trim();
  const match = spec.match(/^([a-zA-Z]+)(?:\((.*)\))?$/);
  const type = match && VALID_PARAM_TYPES.has(match[1].toLowerCase())
    ? match[1].toLowerCase()
    : 'string';

  const prop = { type };
  if (match && match[2]) {
    const meta = match[2].trim();
    const descMatch = meta.match(/(?:^|,\s*)desc=([^,]+)/);
    if (descMatch) {
      prop.description = descMatch[1].trim();
    } else if (!meta.includes('=')) {
      prop.description = meta;
    }
  }
  return prop;
}

function buildToolParameters(toolRaw) {
  const paramsObj = toolRaw.params ?? toolRaw.parameters;
  if (!paramsObj || typeof paramsObj !== 'object' || Array.isArray(paramsObj)) {
    return { type: 'object', properties: {}, required: [] };
  }

  // Zaten tam JSON Schema objesi verilmişse doğrudan koru
  if (paramsObj.type === 'object' && paramsObj.properties && typeof paramsObj.properties === 'object') {
    return paramsObj;
  }

  const properties = {};
  for (const [key, spec] of Object.entries(paramsObj)) {
    properties[key] = parseParamSpec(spec);
  }

  const required = Array.isArray(toolRaw.required)
    ? toolRaw.required.filter(k => typeof k === 'string' && Object.prototype.hasOwnProperty.call(properties, k))
    : Object.keys(properties);

  return { type: 'object', properties, required };
}

function isValidEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return false;
  const trimmed = endpoint.trim();
  if (trimmed.startsWith('/')) return true;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Ayrıştırılmış TOML nesnesini RFC-0001 Cognitive Procedure sözleşmesine göre doğrular.
 */
export function validateProcedure(raw, { defaultModel = 'local-model', sourceFile = null } = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Geçersiz .cproc içeriği');
  }

  const id = raw.procedure?.id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error('Zorunlu alan geçersiz veya eksik: procedure.id');
  }

  const version = typeof raw.procedure?.version === 'string' ? raw.procedure.version : '0.1';
  const mode = typeof raw.procedure?.mode === 'string' ? raw.procedure.mode : 'structured-slot';

  const modelSec = raw.model;
  if (!modelSec || typeof modelSec !== 'object') {
    throw new Error(`[${id}] Zorunlu bölüm eksik: [model]`);
  }

  const maxTokens = modelSec.max_tokens;
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new Error(`[${id}] Zorunlu alan geçersiz: model.max_tokens pozitif tam sayı olmalıdır`);
  }

  const timeoutMs = modelSec.timeout_ms;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`[${id}] Zorunlu alan geçersiz: model.timeout_ms pozitif tam sayı olmalıdır`);
  }

  const maxToolHops = modelSec.max_tool_hops;
  if (!Number.isInteger(maxToolHops) || maxToolHops < 1) {
    throw new Error(`[${id}] Zorunlu alan geçersiz: model.max_tool_hops >= 1 tam sayı olmalıdır`);
  }

  const temperature = modelSec.temperature ?? 0.2;
  if (typeof temperature !== 'number' || Number.isNaN(temperature) || temperature < 0 || temperature > 2) {
    throw new Error(`[${id}] Geçersiz model.temperature (0-2 arası sayı olmalıdır)`);
  }

  const instruction = raw.system?.instruction?.trim();
  if (!instruction) {
    throw new Error(`[${id}] Zorunlu alan eksik: system.instruction`);
  }

  const allowedTemplates = raw.contract?.allowed_templates;
  if (
    !Array.isArray(allowedTemplates) ||
    allowedTemplates.length === 0 ||
    !allowedTemplates.every(t => typeof t === 'string' && t.trim().length > 0)
  ) {
    throw new Error(`[${id}] Zorunlu alan geçersiz: contract.allowed_templates boş olmayan metin dizisi olmalıdır`);
  }

  const slots = raw.contract?.slots;
  if (
    !slots ||
    typeof slots !== 'object' ||
    Array.isArray(slots) ||
    Object.keys(slots).length === 0 ||
    !Object.values(slots).every(v => typeof v === 'string' && v.trim().length > 0)
  ) {
    throw new Error(`[${id}] Zorunlu alan geçersiz: contract.slots en az bir slot tanımı içermelidir`);
  }

  const tools = [];
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      throw new Error(`[${id}] [[tools]] bir tablo dizisi olmalıdır`);
    }
    for (const t of raw.tools) {
      if (!t || typeof t !== 'object') {
        throw new Error(`[${id}] Geçersiz araç tanımı`);
      }
      if (typeof t.name !== 'string' || !t.name.trim()) {
        throw new Error(`[${id}] Araçta zorunlu 'name' alanı eksik`);
      }
      if (typeof t.description !== 'string' || !t.description.trim()) {
        throw new Error(`[${id}] '${t.name}' aracında zorunlu 'description' alanı eksik`);
      }
      if (t.effect !== 'read' && t.effect !== 'write') {
        throw new Error(`[${id}] '${t.name}' aracında effect yalnızca 'read' veya 'write' olabilir`);
      }
      if (!isValidEndpoint(t.endpoint)) {
        throw new Error(`[${id}] '${t.name}' aracında geçersiz endpoint: ${t.endpoint}`);
      }
      const transport = String(t.transport || 'http').trim().toLowerCase();
      if (!VALID_TRANSPORTS.has(transport)) {
        throw new Error(`[${id}] '${t.name}' aracında desteklenmeyen transport: ${transport}`);
      }
      const method = (t.method || 'POST').toUpperCase();
      if (!VALID_HTTP_METHODS.has(method)) {
        throw new Error(`[${id}] '${t.name}' aracında desteklenmeyen HTTP metodu: ${method}`);
      }

      tools.push({
        name: t.name.trim(),
        description: t.description.trim(),
        effect: t.effect,
        transport,
        ...(transport === 'mcp'
          ? { mcp_tool: typeof t.mcp_tool === 'string' && t.mcp_tool.trim() ? t.mcp_tool.trim() : t.name.trim() }
          : {}),
        endpoint: t.endpoint.trim(),
        method,
        parameters: buildToolParameters(t)
      });
    }
  }

  const dlpRaw = raw.dlp;
  let dlp = { enabled: true, rules: [...DEFAULT_DLP_RULES] };
  if (dlpRaw !== undefined) {
    if (!dlpRaw || typeof dlpRaw !== 'object' || Array.isArray(dlpRaw)) {
      throw new Error(`[${id}] [dlp] geçerli bir bölüm olmalıdır`);
    }
    const enabled = dlpRaw.enabled === undefined ? true : dlpRaw.enabled;
    if (typeof enabled !== 'boolean') {
      throw new Error(`[${id}] dlp.enabled boolean olmalıdır`);
    }
    let rules = [...DEFAULT_DLP_RULES];
    if (dlpRaw.rules !== undefined) {
      if (!Array.isArray(dlpRaw.rules)) {
        throw new Error(`[${id}] dlp.rules metin dizisi olmalıdır`);
      }
      for (const r of dlpRaw.rules) {
        if (typeof r !== 'string' || !ALL_DLP_RULES.has(r)) {
          throw new Error(`[${id}] Desteklenmeyen DLP kuralı: ${r}`);
        }
      }
      rules = [...dlpRaw.rules];
    }
    dlp = { enabled, rules };
  }

  const modelProfile = typeof modelSec.profile === 'string' ? modelSec.profile : 'local-default';
  const resolvedModel =
    typeof modelSec.name === 'string' && modelSec.name.trim()
      ? modelSec.name.trim()
      : defaultModel;

  return {
    id,
    version,
    mode,
    model_profile: modelProfile,
    model: resolvedModel,
    temperature,
    max_tokens: maxTokens,
    timeout_ms: timeoutMs,
    max_tool_hops: maxToolHops,
    instruction,
    allowed_templates: allowedTemplates.map(t => t.trim()),
    slots: { ...slots },
    tools,
    dlp,
    source_file: sourceFile
  };
}

/**
 * Tek bir .cproc dosyasını diskten okuyup ayrıştırır ve doğrular.
 */
export async function loadProcedureFile(filePath, options = {}) {
  const content = await fsp.readFile(filePath, 'utf8');
  const parsed = parseToml(content);
  return validateProcedure(parsed, { ...options, sourceFile: filePath });
}

/**
 * cprocs/ dizinindeki tüm .cproc dosyalarını yükleyen ve fs.watch ile sıcak
 * yeniden yükleyen (hot-reload) kayıt defteri oluşturur.
 * Hatalı dosya kaydında önceki geçerli sürüm korunur.
 */
export async function createProcedureRegistry({
  dir,
  defaultModel = 'local-model',
  watch = true,
  debounceMs = 60,
  onReload = null,
  onRemove = null,
  onError = null
}) {
  const procedures = new Map(); // id -> procedure
  const fileToId = new Map();   // absPath -> id
  const timers = new Map();     // absPath -> Timeout
  let watcher = null;

  async function reloadFile(filePath) {
    const absPath = path.resolve(filePath);
    try {
      const proc = await loadProcedureFile(absPath, { defaultModel });
      const prevId = fileToId.get(absPath);
      if (prevId && prevId !== proc.id) {
        procedures.delete(prevId);
      }
      procedures.set(proc.id, proc);
      fileToId.set(absPath, proc.id);
      onReload?.(proc, absPath);
      return proc;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const prevId = fileToId.get(absPath);
        if (prevId) {
          procedures.delete(prevId);
          fileToId.delete(absPath);
          onRemove?.(prevId, absPath);
        }
        return null;
      }
      // Hatalı dosyada önceki geçerli sürümü koru
      onError?.(absPath, err);
      return null;
    }
  }

  async function loadAll() {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      onError?.(dir, err);
      return;
    }
    const cprocFiles = entries
      .filter(e => e.isFile() && e.name.endsWith('.cproc'))
      .map(e => path.join(dir, e.name))
      .sort();

    for (const file of cprocFiles) {
      await reloadFile(file);
    }
  }

  await loadAll();

  if (watch && fs.existsSync(dir)) {
    watcher = fs.watch(dir, (_eventType, filename) => {
      if (!filename || !filename.endsWith('.cproc')) return;
      const absPath = path.resolve(dir, filename);
      clearTimeout(timers.get(absPath));
      timers.set(
        absPath,
        setTimeout(() => {
          timers.delete(absPath);
          reloadFile(absPath);
        }, debounceMs)
      );
    });
  }

  return {
    get: id => procedures.get(id),
    list: () => Array.from(procedures.keys()),
    entries: () => Array.from(procedures.entries()),
    reloadFile,
    loadAll,
    close: () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      if (watcher) {
        watcher.close();
        watcher = null;
      }
    }
  };
}
