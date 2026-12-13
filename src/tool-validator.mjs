// src/tool-validator.mjs — RFC-0001 v0.3 Araç Argümanı JSON Schema Ön-Doğrulayıcı (sıfır bağımlılık)

function matchesType(value, expectedType) {
  switch (expectedType) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && !Number.isNaN(value) && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return true;
  }
}

function validateNode(value, schema, fieldPath, errors) {
  if (!schema || typeof schema !== 'object') return;

  if (schema.type && !matchesType(value, schema.type)) {
    errors.push(`${fieldPath}: beklenen tip '${schema.type}', gelen '${Array.isArray(value) ? 'array' : typeof value}'`);
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${fieldPath}: izin verilen değerler [${schema.enum.join(', ')}] dışında ('${value}')`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${fieldPath}: en az ${schema.minLength} karakter olmalıdır (${value.length})`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${fieldPath}: en fazla ${schema.maxLength} karakter olmalıdır (${value.length})`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${fieldPath}: en az ${schema.minimum} olmalıdır (${value})`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${fieldPath}: en fazla ${schema.maximum} olmalıdır (${value})`);
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];

    for (const reqKey of required) {
      const val = value[reqKey];
      const isMissing =
        !Object.prototype.hasOwnProperty.call(value, reqKey) ||
        val === undefined ||
        val === null ||
        (typeof val === 'string' && val.trim() === '' && props[reqKey]?.type === 'string');
      if (isMissing) {
        errors.push(`${fieldPath}.${reqKey}: zorunlu alan eksik`);
      }
    }

    if (schema.additionalProperties === false) {
      for (const actualKey of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, actualKey)) {
          errors.push(`${fieldPath}.${actualKey}: tanımsız ek alan yasak`);
        }
      }
    }

    for (const [k, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, k) && value[k] !== undefined) {
        validateNode(value[k], propSchema, `${fieldPath}.${k}`, errors);
      }
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      validateNode(value[i], schema.items, `${fieldPath}[${i}]`, errors);
    }
  }
}

/**
 * LLM'in ürettiği araç argümanlarını `.cproc` JSON Schema tanımına göre doğrular.
 * @returns {{ ok: true } | { ok: false, errors: string[] }}
 */
export function validateToolArgs(args, parametersSchema) {
  const schema = parametersSchema && typeof parametersSchema === 'object'
    ? parametersSchema
    : { type: 'object', properties: {}, required: [] };

  const errors = [];
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, errors: ['args: JSON nesnesi olmalıdır'] };
  }

  validateNode(args, schema, 'args', errors);
  return errors.length ? { ok: false, errors } : { ok: true };
}
