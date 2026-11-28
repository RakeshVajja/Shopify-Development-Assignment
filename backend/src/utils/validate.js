/**
 * Small hand-rolled validators (avoids a schema-library dependency).
 * Each helper pushes a `{ field, message }` into `errors` when invalid.
 */
import { validationError } from './errors.js';

const MONEY_RE = /^\d{1,9}(\.\d{1,2})?$/;

export class Validator {
  constructor(input) {
    this.input = input ?? {};
    this.errors = [];
  }

  error(field, message) {
    this.errors.push({ field, message });
  }

  string(field, value, { required = false, max = 255, allowEmpty = false } = {}) {
    if (value === undefined || value === null) {
      if (required) this.error(field, 'is required');
      return;
    }
    if (typeof value !== 'string') return this.error(field, 'must be a string');
    if (!allowEmpty && value.trim() === '') return this.error(field, 'must not be empty');
    if (value.length > max) this.error(field, `must be at most ${max} characters`);
  }

  money(field, value, { required = false, nullable = false } = {}) {
    if (value === undefined) {
      if (required) this.error(field, 'is required');
      return;
    }
    if (value === null) {
      if (!nullable) this.error(field, 'must not be null');
      return;
    }
    const s = typeof value === 'number' ? String(value) : value;
    if (typeof s !== 'string' || !MONEY_RE.test(s)) this.error(field, 'must be a non-negative amount with up to 2 decimals, e.g. "499.00"');
  }

  int(field, value, { required = false, min = -1e9, max = 1e9, nullable = false } = {}) {
    if (value === undefined) {
      if (required) this.error(field, 'is required');
      return;
    }
    if (value === null && nullable) return;
    if (!Number.isInteger(value)) return this.error(field, 'must be an integer');
    if (value < min || value > max) this.error(field, `must be between ${min} and ${max}`);
  }

  oneOf(field, value, allowed, { required = false } = {}) {
    if (value === undefined || value === null) {
      if (required) this.error(field, 'is required');
      return;
    }
    if (!allowed.includes(value)) this.error(field, `must be one of: ${allowed.join(', ')}`);
  }

  stringArray(field, value, { max = 250, itemMax = 255 } = {}) {
    if (value === undefined) return;
    if (!Array.isArray(value)) return this.error(field, 'must be an array of strings');
    if (value.length > max) this.error(field, `must contain at most ${max} items`);
    value.forEach((v, i) => {
      if (typeof v !== 'string' || v.trim() === '' || v.length > itemMax) this.error(`${field}[${i}]`, 'must be a non-empty string');
    });
  }

  gid(field, value, type, { required = false } = {}) {
    if (value === undefined || value === null) {
      if (required) this.error(field, 'is required');
      return;
    }
    if (toGid(type, value) === null) this.error(field, `must be a ${type} ID (numeric or gid://shopify/${type}/<id>)`);
  }

  throwIfInvalid() {
    if (this.errors.length) throw validationError(this.errors);
  }
}

/** Accept "123" / 123 / "gid://shopify/Product/123" and return the GID, or null. */
export function toGid(type, value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return `gid://shopify/${type}/${value}`;
  if (typeof value !== 'string') return null;
  if (/^\d+$/.test(value)) return `gid://shopify/${type}/${value}`;
  const m = new RegExp(`^gid://shopify/${type}/(\\d+)$`).exec(value);
  return m ? value : null;
}

export function legacyId(gid) {
  const m = /\/(\d+)$/.exec(gid ?? '');
  return m ? m[1] : null;
}

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
