// src/verify.mjs — RFC-0001 Deterministik VERIFY Katmanı ve Güvenli SSR Yardımcıları

/**
 * .cproc [contract].slots tanımını ayrıştırır.
 * Örnek: "string(min=2, max=120)" -> { type: 'string', min: 2, max: 120 }
 */
export function parseSlotConstraint(rawSpec) {
  const spec = String(rawSpec || 'string').trim();
  const match = spec.match(/^([a-zA-Z]+)(?:\((.*)\))?$/);
  const type = match ? match[1].toLowerCase() : 'string';
  const result = { type, min: null, max: null };

  if (match && match[2]) {
    for (const part of match[2].split(',')) {
      const [k, v] = part.split('=').map(s => s.trim());
      const num = Number.parseInt(v, 10);
      if (k === 'max' && Number.isInteger(num) && num >= 0) result.max = num;
      if (k === 'min' && Number.isInteger(num) && num >= 0) result.min = num;
    }
  }
  return result;
}

/**
 * LLM'den dönen yapılandırılmış JSON çıktısını RFC-0001 sözleşmesine ve
 * slot kısıtlarına (allowed_templates, zorunlu/izinli slotlar, min/max) göre doğrular.
 */
export function verifyContractOutput(parsed, { allowedTemplates, slotSpecs }) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_contract_object' };
  }

  if (typeof parsed.template !== 'string' || !allowedTemplates.includes(parsed.template)) {
    return { ok: false, reason: `unauthorized_template:${parsed.template}` };
  }

  const allowedConf = new Set(['high', 'medium', 'low']);
  if (parsed.confidence !== undefined && !allowedConf.has(parsed.confidence)) {
    return { ok: false, reason: `invalid_confidence:${parsed.confidence}` };
  }

  if (!parsed.slots || typeof parsed.slots !== 'object' || Array.isArray(parsed.slots)) {
    return { ok: false, reason: 'missing_slots_object' };
  }

  const declaredKeys = Object.keys(slotSpecs);
  for (const actualKey of Object.keys(parsed.slots)) {
    if (!Object.prototype.hasOwnProperty.call(slotSpecs, actualKey)) {
      return { ok: false, reason: `undeclared_slot:${actualKey}` };
    }
  }

  for (const key of declaredKeys) {
    const val = parsed.slots[key];
    if (typeof val !== 'string') {
      return { ok: false, reason: `slot_type_mismatch:${key}` };
    }
    const constraint = parseSlotConstraint(slotSpecs[key]);
    if (constraint.min !== null && val.length < constraint.min) {
      return {
        ok: false,
        reason: `slot_min_violation:${key} (${val.length} < ${constraint.min})`
      };
    }
    if (constraint.max !== null && val.length > constraint.max) {
      return {
        ok: false,
        reason: `slot_max_violation:${key} (${val.length} > ${constraint.max})`
      };
    }
  }

  return { ok: true };
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderInvoiceRowsHtml(records) {
  return records
    .map(
      rec =>
        `        <tr>\n` +
        `          <td>${escapeHtml(rec.id)}</td>\n` +
        `          <td>${escapeHtml(rec.musteri)}</td>\n` +
        `          <td>${escapeHtml(rec.tutar)}</td>\n` +
        `          <td>${escapeHtml(rec.durum)}</td>\n` +
        `          <td data-agent-ignore>${escapeHtml(rec.ic_not || '')}</td>\n` +
        `        </tr>`
    )
    .join('\n');
}
