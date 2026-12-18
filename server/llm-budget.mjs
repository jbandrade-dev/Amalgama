// Per-session sliding-window budget for the LLM gateway. Pure logic: the clock is injectable.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
export const BUDGET_WARN_RATIO = 0.8;
const MAX_SESSIONS = 500;
const SWEEP_EVERY = 64;

export const BUDGET_DIMENSIONS = {
  requestsPerMinute: { windowMs: MINUTE_MS, unit: 'requests' },
  tokensPerHour: { windowMs: HOUR_MS, unit: 'tokens' },
  tokensPerDay: { windowMs: DAY_MS, unit: 'tokens' },
};

export function createBudgetTracker(options = {}) {
  const now = options.now || (() => Date.now());
  // sessionId -> { requests: number[] (timestamps), tokens: {t, n}[], last: number }
  const sessions = new Map();
  let ops = 0;

  function prune(s, t) {
    let i = 0;
    while (i < s.requests.length && s.requests[i] <= t - MINUTE_MS) i++;
    if (i > 0) s.requests.splice(0, i);
    let j = 0;
    while (j < s.tokens.length && s.tokens[j].t <= t - DAY_MS) j++;
    if (j > 0) s.tokens.splice(0, j);
  }

  function sweep(t) {
    for (const [id, s] of sessions) {
      prune(s, t);
      if (s.requests.length === 0 && s.tokens.length === 0) sessions.delete(id);
    }
    if (sessions.size > MAX_SESSIONS) {
      // Evict least recently active sessions first
      const sorted = [...sessions.entries()].sort((a, b) => a[1].last - b[1].last);
      for (const [id] of sorted.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(id);
    }
  }

  function touch(sessionId, t) {
    if (++ops % SWEEP_EVERY === 0) sweep(t);
    let s = sessions.get(sessionId);
    if (!s) {
      s = { requests: [], tokens: [], last: t };
      sessions.set(sessionId, s);
    }
    s.last = t;
    prune(s, t);
    return s;
  }

  function usageOf(s, t) {
    let tokensHour = 0;
    let tokensDay = 0;
    for (const e of s.tokens) {
      tokensDay += e.n;
      if (e.t > t - HOUR_MS) tokensHour += e.n;
    }
    return { requestsPerMinute: s.requests.length, tokensPerHour: tokensHour, tokensPerDay: tokensDay };
  }

  // Seconds until the window frees enough room to drop below `limit`.
  function retryAfterMs(s, dim, used, limit, t) {
    const { windowMs } = BUDGET_DIMENSIONS[dim];
    if (dim === 'requestsPerMinute') {
      const idx = used - limit; // index of the entry whose expiry brings usage under the limit
      const ts = s.requests[Math.min(idx, s.requests.length - 1)];
      return Math.max(0, ts + windowMs - t);
    }
    let remaining = used;
    for (const e of s.tokens) {
      if (e.t <= t - windowMs) continue;
      remaining -= e.n;
      if (remaining < limit) return Math.max(0, e.t + windowMs - t);
    }
    return windowMs;
  }

  function remainingOf(usage, limits) {
    const out = {};
    for (const dim of Object.keys(BUDGET_DIMENSIONS)) {
      const limit = limits?.[dim];
      out[dim] = Number.isFinite(limit) && limit !== null ? Math.max(0, limit - usage[dim]) : null;
    }
    return out;
  }

  return {
    // Checks the limits and, when allowed, counts the request. Tokens are debited later via debit().
    admit(sessionId, limits) {
      const t = now();
      const s = touch(sessionId, t);
      const usage = usageOf(s, t);
      for (const dim of Object.keys(BUDGET_DIMENSIONS)) {
        const limit = limits?.[dim];
        if (limit === null || limit === undefined) continue;
        if (usage[dim] >= limit) {
          return {
            allowed: false,
            dimension: dim,
            limit,
            used: usage[dim],
            retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs(s, dim, usage[dim], limit, t) / 1000)),
            remaining: remainingOf(usage, limits),
          };
        }
      }
      s.requests.push(t);
      usage.requestsPerMinute += 1;
      return { allowed: true, remaining: remainingOf(usage, limits) };
    },

    debit(sessionId, tokens) {
      const n = Number(tokens);
      if (!Number.isFinite(n) || n <= 0) return;
      const t = now();
      touch(sessionId, t).tokens.push({ t, n: Math.floor(n) });
    },

    remaining(sessionId, limits) {
      const t = now();
      const s = sessions.get(sessionId);
      if (!s) return remainingOf({ requestsPerMinute: 0, tokensPerHour: 0, tokensPerDay: 0 }, limits);
      prune(s, t);
      return remainingOf(usageOf(s, t), limits);
    },

    snapshot(limits) {
      const t = now();
      sweep(t);
      const out = [];
      const warnings = [];
      for (const [sessionId, s] of sessions) {
        const usage = usageOf(s, t);
        const percent = {};
        for (const dim of Object.keys(BUDGET_DIMENSIONS)) {
          const limit = limits?.[dim];
          if (limit === null || limit === undefined || !(limit > 0)) {
            percent[dim] = null;
            continue;
          }
          percent[dim] = Number(((usage[dim] / limit) * 100).toFixed(1));
          if (usage[dim] / limit >= BUDGET_WARN_RATIO) {
            warnings.push({
              sessionId,
              dimension: dim,
              percent: percent[dim],
              message: `Session ${sessionId} used ${percent[dim]}% of ${dim}`,
            });
          }
        }
        out.push({
          sessionId,
          requestsLastMinute: usage.requestsPerMinute,
          tokensLastHour: usage.tokensPerHour,
          tokensLastDay: usage.tokensPerDay,
          percent,
        });
      }
      return { sessions: out, warnings };
    },

    sessionCount: () => sessions.size,
    sweep: () => sweep(now()),
  };
}
