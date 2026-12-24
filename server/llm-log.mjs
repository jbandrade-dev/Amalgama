// Minimal JSON-line logger for the LLM gateway. No dependencies. Never throws.

const SENSITIVE_KEY = /authorization|api[-_]?key|token|secret|password|cookie/i;
const MAX_DEPTH = 4;
const RESERVED = new Set(['time', 'level', 'msg', 'component']);

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

// Returns a copy with sensitive values replaced. Past MAX_DEPTH the subtree is
// dropped entirely, so a secret cannot survive there, and cycles cannot recurse.
function redactValue(value, depth) {
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (depth > MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redactValue(value[key], depth + 1);
  }
  return out;
}

export function redact(fields) {
  if (!isPlainObject(fields)) return {};
  return redactValue(fields, 0);
}

function stringifySafe(value) {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'function' || typeof v === 'symbol') return String(v);
    return v;
  });
}

export function createLogger({ stream = process.stderr, now = () => new Date() } = {}) {
  function write(level, msg, fields) {
    try {
      let time = '';
      try {
        time = now().toISOString();
      } catch {
        time = '';
      }
      const line = { time, level, msg: String(msg), component: 'llm-gateway' };
      const safe = redact(fields);
      for (const key of Object.keys(safe)) {
        if (!RESERVED.has(key)) line[key] = safe[key];
      }
      let text;
      try {
        text = stringifySafe(line);
      } catch {
        text = JSON.stringify({ time, level, msg: String(msg), component: 'llm-gateway', logError: 'unserializable fields' });
      }
      stream.write(`${text}\n`);
    } catch {
      // Logging must never break a request.
    }
  }

  return {
    info: (msg, fields) => write('INFO', msg, fields),
    warn: (msg, fields) => write('WARN', msg, fields),
    error: (msg, fields) => write('ERROR', msg, fields),
  };
}
