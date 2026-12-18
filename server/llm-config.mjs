import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createLogger } from './llm-log.mjs';

const log = createLogger();

export const CONFIG_FILENAME = '.canvas-infinity-llm.json';

// Secrets at rest: same envelope format as backend/secretbox.go
// ("enc:v1:" + base64(nonce(12) || ciphertext || tag), AES-256-GCM). The master
// key arrives from the Go engine in LLM_CONFIG_KEY (base64, 32 bytes).
export const SECRET_PREFIX = 'enc:v1:';
const SECRET_FIELDS = ['apiKey'];

export function sealSecret(plain, key, nonce = crypto.randomBytes(12)) {
  if (!plain) return '';
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return SECRET_PREFIX + Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
}

// Returns { plain, wasPlain }. Throws a clear error for tampered or wrong-key values.
export function openSecret(value, key) {
  if (typeof value !== 'string' || !value.startsWith(SECRET_PREFIX)) {
    return { plain: value, wasPlain: true };
  }
  if (!key) throw new Error('stored secret is encrypted but no master key is available');
  const raw = Buffer.from(value.slice(SECRET_PREFIX.length), 'base64');
  if (raw.length < 12 + 16) throw new Error('stored secret is truncated or malformed');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
    return { plain: plain.toString('utf8'), wasPlain: false };
  } catch {
    throw new Error('stored secret cannot be decrypted (tampered or wrong key)');
  }
}

export function loadMasterKey(env = process.env) {
  const b64 = String(env.LLM_CONFIG_KEY || '').trim();
  if (!b64) return null;
  const key = Buffer.from(b64, 'base64');
  return key.length === 32 ? key : null;
}

export const VALID_PROVIDER_TYPES = new Set([
  'openai',
  'anthropic',
  'gemini',
  'openai-compatible',
  'ollama',
  'magpie',
]);

export const DEFAULT_BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  'openai-compatible': 'https://openrouter.ai/api/v1',
  ollama: 'http://127.0.0.1:11434/v1',
  magpie: 'http://127.0.0.1:3425/v1',
};

export function createDefaultConfig() {
  return {
    version: 1,
    defaultRoute: '',
    providers: [],
    routes: [],
    masking: {
      enabled: false,
      protectEnv: true,
      extraPatterns: [],
      minSecretLength: 8,
    },
    budget: {
      enabled: false,
      requestsPerMinute: null,
      tokensPerHour: null,
      tokensPerDay: null,
    },
  };
}

export function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••';
  const prefix = trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return `${prefix}...${suffix}`;
}

export function isMaskedPlaceholder(value) {
  if (!value || typeof value !== 'string') return false;
  return value === '••••' || /^[a-zA-Z0-9_-]{1,5}\.\.\.[a-zA-Z0-9_-]{2,6}$/.test(value.trim());
}

export function slugifyId(input, fallbackPrefix = 'item') {
  const slug = String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `${fallbackPrefix}-${crypto.randomBytes(3).toString('hex')}`;
}

export function normalizeBaseUrl(type, baseUrl) {
  const raw = String(baseUrl || DEFAULT_BASE_URLS[type] || '').trim();
  return raw.replace(/\/+$/, '');
}

function sameBaseUrl(a, b) {
  const norm = (v) => String(v || '').trim().replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

// keyOnNewBaseUrl: what to do when the saved API key would be reused for a
// different baseUrl. 'throw' (save) refuses; 'drop' (connection test) sends no key.
export function sanitizeProviderInput(input, existing = null, { keyOnNewBaseUrl = 'throw' } = {}) {
  const type = VALID_PROVIDER_TYPES.has(input?.type)
    ? input.type
    : existing?.type || 'openai-compatible';
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name) {
    throw new Error('Provider name is required');
  }
  const id = String(input?.id ?? existing?.id ?? slugifyId(name, 'prov')).trim();
  const baseUrl = normalizeBaseUrl(type, input?.baseUrl ?? existing?.baseUrl);

  let apiKey = existing?.apiKey ?? '';
  if (Object.prototype.hasOwnProperty.call(input || {}, 'apiKey')) {
    const incoming = String(input.apiKey ?? '').trim();
    if (incoming === '') {
      apiKey = '';
    } else if (existing && isMaskedPlaceholder(incoming) && incoming === maskApiKey(existing.apiKey)) {
      apiKey = existing.apiKey;
    } else if (!existing || !isMaskedPlaceholder(incoming)) {
      apiKey = incoming;
    }
  }
  // The saved key may only go to the server it was saved for.
  if (existing?.apiKey && apiKey === existing.apiKey && !sameBaseUrl(baseUrl, existing.baseUrl)) {
    if (keyOnNewBaseUrl === 'drop') {
      apiKey = '';
    } else {
      throw new Error('API key must be re-entered when the provider baseUrl changes');
    }
  }

  const rawModels = Array.isArray(input?.models)
    ? input.models
    : typeof input?.models === 'string'
      ? input.models.split(/[,\n]/)
      : existing?.models || [];
  const models = Array.from(
    new Set(rawModels.map((m) => String(m).trim()).filter(Boolean))
  );

  const now = new Date().toISOString();
  return {
    id,
    name,
    type,
    baseUrl,
    apiKey,
    models,
    enabled: input?.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

export function sanitizeRouteInput(input, existing = null) {
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name) {
    throw new Error('Route name is required');
  }
  const id = String(input?.id ?? existing?.id ?? slugifyId(name, 'route')).trim();
  const rawTargets = Array.isArray(input?.targets) ? input.targets : existing?.targets || [];
  const targets = rawTargets
    .map((t) => ({
      providerId: String(t?.providerId || '').trim(),
      model: String(t?.model || '').trim(),
    }))
    .filter((t) => t.providerId);

  const now = new Date().toISOString();
  return {
    id,
    name,
    description: String(input?.description ?? existing?.description ?? '').trim(),
    enabled: input?.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true,
    targets,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

export function sanitizeMaskingConfig(input, existing) {
  const base = existing || createDefaultConfig().masking;
  const rawPatterns = Array.isArray(input?.extraPatterns)
    ? input.extraPatterns
    : typeof input?.extraPatterns === 'string'
      ? input.extraPatterns.split(/\r?\n/)
      : base.extraPatterns;

  const extraPatterns = [];
  for (const raw of rawPatterns) {
    const p = String(raw).trim();
    if (!p) continue;
    // Validate regex upfront so runtime masking never crashes
    new RegExp(p);
    extraPatterns.push(p);
  }

  const minLen = Number(input?.minSecretLength ?? base.minSecretLength ?? 8);
  return {
    enabled: input?.enabled !== undefined ? Boolean(input.enabled) : Boolean(base.enabled),
    protectEnv: input?.protectEnv !== undefined ? Boolean(input.protectEnv) : Boolean(base.protectEnv),
    extraPatterns: Array.from(new Set(extraPatterns)),
    minSecretLength: Number.isFinite(minLen) && minLen >= 4 ? Math.min(64, Math.floor(minLen)) : 8,
  };
}

function sanitizeBudgetLimit(value, fallback, name) {
  if (value === undefined) return fallback ?? null;
  if (value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`budget.${name} must be a positive number or null`);
  }
  return Math.floor(n);
}

export function sanitizeBudgetConfig(input, existing) {
  const base = existing || createDefaultConfig().budget;
  return {
    enabled: input?.enabled !== undefined ? Boolean(input.enabled) : Boolean(base.enabled),
    requestsPerMinute: sanitizeBudgetLimit(input?.requestsPerMinute, base.requestsPerMinute, 'requestsPerMinute'),
    tokensPerHour: sanitizeBudgetLimit(input?.tokensPerHour, base.tokensPerHour, 'tokensPerHour'),
    tokensPerDay: sanitizeBudgetLimit(input?.tokensPerDay, base.tokensPerDay, 'tokensPerDay'),
  };
}

export function redactProvider(provider) {
  return {
    id: provider.id,
    name: provider.name,
    type: provider.type,
    baseUrl: provider.baseUrl,
    apiKey: maskApiKey(provider.apiKey),
    hasApiKey: Boolean(provider.apiKey),
    models: Array.isArray(provider.models) ? [...provider.models] : [],
    enabled: Boolean(provider.enabled),
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  };
}

export function redactConfig(config) {
  return {
    version: config.version || 1,
    defaultRoute: config.defaultRoute || '',
    providers: (config.providers || []).map(redactProvider),
    routes: (config.routes || []).map((r) => ({ ...r, targets: [...(r.targets || [])] })),
    masking: sanitizeMaskingConfig(config.masking),
    budget: sanitizeBudgetConfig(config.budget),
  };
}

export class LLMConfigStore {
  constructor(rootDir) {
    // LLM_DATA_DIR (set by the Go engine) wins; fall back to the given root.
    this.rootDir = path.resolve(process.env.LLM_DATA_DIR || rootDir || process.cwd());
    this.filePath = path.join(this.rootDir, CONFIG_FILENAME);
    this.masterKey = loadMasterKey();
    this.warnedNoKey = false;
    this.config = this.load();
  }

  warnNoKey() {
    if (this.warnedNoKey) return;
    this.warnedNoKey = true;
    log.warn('LLM_CONFIG_KEY missing or invalid; provider keys are stored in plain text', { file: CONFIG_FILENAME });
  }

  // Decrypts secret fields in place. Returns true when plain text was found
  // and should be rewritten encrypted.
  openSecrets(providers) {
    let needsMigration = false;
    for (const p of providers) {
      if (!p || typeof p !== 'object') continue;
      for (const field of SECRET_FIELDS) {
        const v = p[field];
        if (typeof v !== 'string' || !v) continue;
        try {
          const { plain, wasPlain } = openSecret(v, this.masterKey);
          p[field] = plain;
          if (wasPlain) needsMigration = true;
        } catch (err) {
          // Treat as absent but keep the stored value so a later save does not destroy it.
          log.error('provider secret unreadable', { provider: p.id, field, error: err.message });
          Object.defineProperty(p, `_sealed_${field}`, { value: v, enumerable: false, writable: true });
          p[field] = '';
        }
      }
    }
    return needsMigration && Boolean(this.masterKey);
  }

  sealedConfig() {
    const providers = this.config.providers.map((p) => {
      const out = { ...p };
      for (const field of SECRET_FIELDS) {
        if (out[field]) {
          if (this.masterKey) out[field] = sealSecret(out[field], this.masterKey);
          else this.warnNoKey();
        } else if (p[`_sealed_${field}`]) {
          out[field] = p[`_sealed_${field}`];
        }
      }
      return out;
    });
    return { ...this.config, providers };
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        return createDefaultConfig();
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const defaults = createDefaultConfig();
      const providers = Array.isArray(parsed.providers) ? parsed.providers : [];
      const migrate = this.openSecrets(providers);
      const loaded = {
        version: parsed.version || 1,
        defaultRoute: typeof parsed.defaultRoute === 'string' ? parsed.defaultRoute : '',
        providers,
        routes: Array.isArray(parsed.routes) ? parsed.routes : [],
        masking: sanitizeMaskingConfig(parsed.masking, defaults.masking),
        budget: sanitizeBudgetConfig(parsed.budget, defaults.budget),
      };
      if (migrate) {
        this.config = loaded;
        try {
          this.save();
          log.info('provider keys migrated to encrypted storage', { file: CONFIG_FILENAME });
        } catch (err) {
          log.error('could not encrypt provider keys yet', { error: err.message });
        }
      } else if (!this.masterKey && providers.some((p) => p && SECRET_FIELDS.some((f) => p[f]))) {
        this.warnNoKey();
      }
      return loaded;
    } catch (err) {
      if (err instanceof SyntaxError) {
        // Do not silently start empty: keep the unreadable file for recovery.
        try {
          const quarantined = `${this.filePath}.corrupt-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')}`;
          fs.renameSync(this.filePath, quarantined);
          log.warn('config file is invalid JSON; moved aside', { file: CONFIG_FILENAME, quarantined });
        } catch {
          // ignore
        }
      }
      return createDefaultConfig();
    }
  }

  save() {
    fs.mkdirSync(this.rootDir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    const payload = JSON.stringify(this.sealedConfig(), null, 2) + '\n';
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod quirks on Windows filesystems
    }
  }

  getRawConfig() {
    return this.config;
  }

  getRedactedConfig() {
    return redactConfig(this.config);
  }

  listProviders() {
    return this.config.providers.map(redactProvider);
  }

  getProviderRaw(id) {
    return this.config.providers.find((p) => p.id === id) || null;
  }

  upsertProvider(input, isCreate = false) {
    const existingIndex = this.config.providers.findIndex((p) => p.id === input?.id);
    if (isCreate && existingIndex !== -1) {
      throw new Error(`Provider '${input.id}' already exists`);
    }
    const existing = existingIndex !== -1 ? this.config.providers[existingIndex] : null;
    const saved = sanitizeProviderInput(input, existing);
    const conflictIdx = this.config.providers.findIndex(
      (p, idx) => p.id === saved.id && idx !== existingIndex
    );
    if (conflictIdx !== -1) {
      throw new Error(`Provider '${saved.id}' already exists`);
    }
    if (existingIndex !== -1) {
      this.config.providers[existingIndex] = saved;
    } else {
      this.config.providers.push(saved);
    }
    this.save();
    return redactProvider(saved);
  }

  deleteProvider(id) {
    const before = this.config.providers.length;
    this.config.providers = this.config.providers.filter((p) => p.id !== id);
    if (this.config.providers.length === before) {
      return false;
    }
    // Remove deleted provider references from routes
    this.config.routes = this.config.routes.map((r) => ({
      ...r,
      targets: (r.targets || []).filter((t) => t.providerId !== id),
    }));
    this.save();
    return true;
  }

  listRoutes() {
    return {
      defaultRoute: this.config.defaultRoute || '',
      routes: this.config.routes.map((r) => ({ ...r, targets: [...(r.targets || [])] })),
    };
  }

  upsertRoute(input, isCreate = false) {
    const existingIndex = this.config.routes.findIndex((r) => r.id === input?.id);
    if (isCreate && existingIndex !== -1) {
      throw new Error(`Route '${input.id}' already exists`);
    }
    const existing = existingIndex !== -1 ? this.config.routes[existingIndex] : null;
    const saved = sanitizeRouteInput(input, existing);
    const conflictIdx = this.config.routes.findIndex(
      (r, idx) => r.id === saved.id && idx !== existingIndex
    );
    if (conflictIdx !== -1) {
      throw new Error(`Route '${saved.id}' already exists`);
    }
    if (existingIndex !== -1) {
      this.config.routes[existingIndex] = saved;
    } else {
      this.config.routes.push(saved);
    }
    if (input?.setAsDefault || input?.isDefault || !this.config.defaultRoute) {
      this.config.defaultRoute = saved.id;
    }
    this.save();
    return saved;
  }

  setDefaultRoute(routeId) {
    if (routeId && !this.config.routes.some((r) => r.id === routeId)) {
      throw new Error(`Route '${routeId}' not found`);
    }
    this.config.defaultRoute = routeId || '';
    this.save();
    return this.config.defaultRoute;
  }

  deleteRoute(id) {
    const before = this.config.routes.length;
    this.config.routes = this.config.routes.filter((r) => r.id !== id);
    if (this.config.routes.length === before) {
      return false;
    }
    if (this.config.defaultRoute === id) {
      this.config.defaultRoute = this.config.routes[0]?.id || '';
    }
    this.save();
    return true;
  }

  getMasking() {
    return sanitizeMaskingConfig(this.config.masking);
  }

  updateMasking(input) {
    this.config.masking = sanitizeMaskingConfig(input, this.config.masking);
    this.save();
    return this.config.masking;
  }

  getBudget() {
    return sanitizeBudgetConfig(this.config.budget);
  }

  updateBudget(input) {
    this.config.budget = sanitizeBudgetConfig(input, this.config.budget);
    this.save();
    return this.config.budget;
  }
}

export async function testProviderConnection(input, store = null) {
  const existing = input?.id && store ? store.getProviderRaw(input.id) : null;
  const provider = sanitizeProviderInput(
    { name: input?.name || existing?.name || 'Test Provider', ...input },
    existing,
    { keyOnNewBaseUrl: 'drop' }
  );
  const started = Date.now();

  try {
    let url = '';
    const headers = { Accept: 'application/json' };

    if (provider.type === 'anthropic') {
      const root = provider.baseUrl.replace(/\/v1$/, '');
      url = `${root}/v1/models`;
      if (provider.apiKey) headers['x-api-key'] = provider.apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else if (provider.type === 'gemini') {
      const root = provider.baseUrl.replace(/\/v1beta$/, '');
      url = `${root}/v1beta/models`;
      if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey;
    } else if (provider.type === 'ollama') {
      const root = provider.baseUrl.replace(/\/v1$/, '');
      url = `${root}/api/tags`;
    } else if (provider.type === 'magpie') {
      const root = provider.baseUrl.replace(/\/v1$/, '');
      url = `${root}/v1/models`;
      if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    } else {
      const base = provider.baseUrl.endsWith('/v1') || provider.baseUrl.includes('/v1')
        ? provider.baseUrl
        : `${provider.baseUrl}/v1`;
      url = `${base}/models`;
      if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    }

    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(5000),
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        models: [],
        message: json?.error?.message || json?.error || `HTTP ${res.status}`,
      };
    }

    let models = [];
    if (Array.isArray(json?.data)) {
      models = json.data.map((m) => m.id || m.name).filter(Boolean);
    } else if (Array.isArray(json?.models)) {
      models = json.models.map((m) => (typeof m === 'string' ? m : m.name || m.id)).filter(Boolean);
    }

    return {
      ok: true,
      status: res.status,
      latencyMs,
      models,
      message: `Connected (${models.length} models discovered)`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      models: [],
      message: err?.name === 'TimeoutError' ? 'Connection timed out (5s)' : String(err?.message || err),
    };
  }
}

export async function discoverLocalServices(endpoints = {}) {
  const ollamaUrl = endpoints.ollamaUrl || 'http://127.0.0.1:11434/api/tags';
  const magpieUrl = endpoints.magpieUrl || 'http://127.0.0.1:3425/api/hello';
  const timeoutMs = Number(endpoints.timeoutMs || 600);

  const checkOllama = async () => {
    const started = Date.now();
    try {
      const res = await fetch(ollamaUrl, { signal: AbortSignal.timeout(timeoutMs) });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        return { found: false, url: 'http://127.0.0.1:11434/v1', status: res.status, latencyMs, models: [] };
      }
      const data = await res.json();
      const models = Array.isArray(data?.models)
        ? data.models.map((m) => m.name || m.model).filter(Boolean)
        : [];
      return {
        found: true,
        url: 'http://127.0.0.1:11434/v1',
        status: res.status,
        latencyMs,
        models,
      };
    } catch (err) {
      return {
        found: false,
        url: 'http://127.0.0.1:11434/v1',
        status: 0,
        latencyMs: Date.now() - started,
        models: [],
        error: String(err?.message || err),
      };
    }
  };

  const checkMagpie = async () => {
    const started = Date.now();
    try {
      const res = await fetch(magpieUrl, { signal: AbortSignal.timeout(timeoutMs) });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        return { found: false, url: 'http://127.0.0.1:3425/v1', status: res.status, latencyMs, models: [] };
      }
      let data = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }
      const models = Array.isArray(data?.models)
        ? data.models.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean)
        : [];
      return {
        found: true,
        url: 'http://127.0.0.1:3425/v1',
        status: res.status,
        latencyMs,
        version: data?.version || undefined,
        models,
      };
    } catch (err) {
      return {
        found: false,
        url: 'http://127.0.0.1:3425/v1',
        status: 0,
        latencyMs: Date.now() - started,
        models: [],
        error: String(err?.message || err),
      };
    }
  };

  const [ollama, magpie] = await Promise.all([checkOllama(), checkMagpie()]);
  return { ollama, magpie };
}
