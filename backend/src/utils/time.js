/** Time helpers. Canonical storage is always UTC ISO-8601 (`...Z`). */

export function toUtcIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function nowUtc() {
  return new Date().toISOString();
}

const IST_FORMAT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/** Display-only conversion (used in CSV export). Never stored. */
export function formatIst(utcIso) {
  if (!utcIso) return '';
  return `${IST_FORMAT.format(new Date(utcIso))} IST`;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
