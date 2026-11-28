/**
 * Minimal structured logger with secret redaction.
 *
 * Any key that looks like a credential is replaced before the line is written,
 * so an accidental `logger.info('x', { headers })` cannot leak a token.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const SENSITIVE_KEY = /(token|secret|password|authorization|hmac|client_secret|access[-_]?token|cookie)/i;

let threshold = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;
if (process.env.NODE_ENV === 'test') threshold = LEVELS.silent;

export function redact(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1);
  }
  return out;
}

function write(level, message, meta) {
  if (LEVELS[level] < threshold) return;
  const line = { time: new Date().toISOString(), level, message };
  if (meta !== undefined) {
    line.meta = meta instanceof Error ? { name: meta.name, message: meta.message } : redact(meta);
  }
  const text = JSON.stringify(line);
  if (level === 'error' || level === 'warn') console.error(text);
  else console.log(text);
}

export const logger = {
  debug: (m, meta) => write('debug', m, meta),
  info: (m, meta) => write('info', m, meta),
  warn: (m, meta) => write('warn', m, meta),
  error: (m, meta) => write('error', m, meta),
  setLevel(level) {
    if (level in LEVELS) threshold = LEVELS[level];
  },
};
