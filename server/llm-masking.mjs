import fs from 'node:fs';
import path from 'node:path';

const TRIVIAL_VALUES = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  'development',
  'production',
  'staging',
  'test',
]);

const BUILTIN_SECRET_DETECTORS = [
  { category: 'anthropic_key', regex: /\bsk-ant-(?:api\d+-)?[A-Za-z0-9_-]{12,}/g },
  { category: 'openai_key', regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g },
  { category: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{20,}/g },
  { category: 'github_pat', regex: /\bgithub_pat_[A-Za-z0-9_]{16,}/g },
  { category: 'github_token', regex: /\bgh[pousr]_[A-Za-z0-9]{16,}/g },
  { category: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { category: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g },
];

const PLACEHOLDER_PREFIX = '__CANVAS_SECRET_';

export function loadWorkspaceEnvSecrets(rootDir, minLength = 8) {
  const candidates = ['.env', '.env.local'];
  const values = new Set();

  for (const filename of candidates) {
    const fullPath = path.join(rootDir, filename);
    if (!fs.existsSync(fullPath)) continue;
    let content = '';
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eqIdx = cleaned.indexOf('=');
      if (eqIdx <= 0) continue;

      let val = cleaned.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      } else {
        const inlineComment = val.indexOf(' #');
        if (inlineComment !== -1) val = val.slice(0, inlineComment).trim();
      }

      if (!val || val.length < minLength) continue;
      const lower = val.toLowerCase();
      if (TRIVIAL_VALUES.has(lower)) continue;
      if (/^\d{1,5}$/.test(val)) continue;
      if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(val)) continue;

      values.add(val);
    }
  }

  return Array.from(values).sort((a, b) => b.length - a.length);
}

function getTrailingPartialPlaceholderIndex(text) {
  if (!text) return text.length;
  const maxCheck = Math.min(text.length, 40);
  const startWindow = text.length - maxCheck;

  for (let i = startWindow; i < text.length; i++) {
    if (text[i] !== '_') continue;
    const suffix = text.slice(i);
    if (
      PLACEHOLDER_PREFIX.startsWith(suffix) ||
      /^__CANVAS_SECRET_\d*_?$/.test(suffix)
    ) {
      return i;
    }
  }
  return text.length;
}

export class PrivacyMaskingRuntime {
  constructor(rootDir) {
    this.rootDir = path.resolve(rootDir || process.cwd());
    this.maskedSecretsTotal = 0;
  }

  inspectConfig(maskConfig = {}) {
    const minLen = Number(maskConfig.minSecretLength || 8);
    const envSecrets = maskConfig.protectEnv !== false
      ? loadWorkspaceEnvSecrets(this.rootDir, minLen)
      : [];
    return {
      detectedEnvCount: envSecrets.length,
      maskedSecretsTotal: this.maskedSecretsTotal,
    };
  }

  createMaskSession(maskConfig = {}) {
    if (!maskConfig || !maskConfig.enabled) {
      return {
        maskText: (text) => text,
        maskJson: (payload) => ({ payload, maskedCount: 0, categories: [] }),
        unmaskText: (text) => text,
        unmaskJson: (obj) => obj,
        createStreamUnmasker: () => ({
          push: (chunk) => chunk,
          flush: () => '',
        }),
      };
    }

    const minLen = Number(maskConfig.minSecretLength || 8);
    const envSecrets = maskConfig.protectEnv !== false
      ? loadWorkspaceEnvSecrets(this.rootDir, minLen)
      : [];

    const extraRegexes = [];
    for (const pat of Array.isArray(maskConfig.extraPatterns) ? maskConfig.extraPatterns : []) {
      try {
        if (pat && typeof pat === 'string') {
          extraRegexes.push(new RegExp(pat, 'g'));
        }
      } catch {
        // Ignore invalid custom pattern
      }
    }

    const secretToPlaceholder = new Map();
    const placeholderToSecret = new Map();
    const categories = new Set();
    let seq = 0;

    const getOrAssignPlaceholder = (secret, category) => {
      let placeholder = secretToPlaceholder.get(secret);
      if (!placeholder) {
        seq++;
        placeholder = `${PLACEHOLDER_PREFIX}${seq}__`;
        secretToPlaceholder.set(secret, placeholder);
        placeholderToSecret.set(placeholder, secret);
        this.maskedSecretsTotal++;
      }
      if (category) categories.add(category);
      return placeholder;
    };

    const maskText = (input) => {
      if (typeof input !== 'string' || !input) return input;
      let out = input;

      // 1. Replace exact workspace .env secrets first (longest first)
      for (const secret of envSecrets) {
        if (out.includes(secret)) {
          const placeholder = getOrAssignPlaceholder(secret, 'env_secret');
          out = out.split(secret).join(placeholder);
        }
      }

      // 2. Replace built-in regex secret detectors
      for (const { category, regex } of BUILTIN_SECRET_DETECTORS) {
        regex.lastIndex = 0;
        out = out.replace(regex, (match) => {
          if (match.startsWith(PLACEHOLDER_PREFIX)) return match;
          return getOrAssignPlaceholder(match, category);
        });
      }

      // 3. Replace custom user regex patterns
      for (const re of extraRegexes) {
        re.lastIndex = 0;
        out = out.replace(re, (match) => {
          if (!match || match.startsWith(PLACEHOLDER_PREFIX)) return match;
          return getOrAssignPlaceholder(match, 'custom_pattern');
        });
      }

      return out;
    };

    const walkMask = (node) => {
      if (typeof node === 'string') return maskText(node);
      if (Array.isArray(node)) return node.map(walkMask);
      if (node && typeof node === 'object') {
        const clone = {};
        for (const [k, v] of Object.entries(node)) {
          clone[k] = walkMask(v);
        }
        return clone;
      }
      return node;
    };

    const unmaskText = (input) => {
      if (typeof input !== 'string' || !input || placeholderToSecret.size === 0) return input;
      return input.replace(/__CANVAS_SECRET_\d+__/g, (ph) => placeholderToSecret.get(ph) ?? ph);
    };

    const walkUnmask = (node) => {
      if (typeof node === 'string') return unmaskText(node);
      if (Array.isArray(node)) return node.map(walkUnmask);
      if (node && typeof node === 'object') {
        const clone = {};
        for (const [k, v] of Object.entries(node)) {
          clone[k] = walkUnmask(v);
        }
        return clone;
      }
      return node;
    };

    const createStreamUnmasker = () => {
      let pending = '';
      return {
        push(chunk) {
          if (typeof chunk !== 'string') return '';
          if (placeholderToSecret.size === 0 && !pending) return chunk;
          const combined = unmaskText(pending + chunk);
          const cutIdx = getTrailingPartialPlaceholderIndex(combined);
          pending = combined.slice(cutIdx);
          return combined.slice(0, cutIdx);
        },
        flush() {
          if (!pending) return '';
          const out = unmaskText(pending);
          pending = '';
          return out;
        },
      };
    };

    return {
      maskText,
      maskJson: (payload) => {
        const maskedPayload = walkMask(payload);
        return {
          payload: maskedPayload,
          maskedCount: secretToPlaceholder.size,
          categories: Array.from(categories),
        };
      },
      unmaskText,
      unmaskJson: (payload) => walkUnmask(payload),
      createStreamUnmasker,
    };
  }
}
