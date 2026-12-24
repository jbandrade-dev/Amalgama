import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBudgetTracker } from './llm-budget.mjs';
import { LLMConfigStore, sanitizeBudgetConfig } from './llm-config.mjs';
import { createGatewayServer, sessionGatewaySecret } from './llm-gateway.mjs';

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
  );
}
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

test('tracker: sliding request window, retry-after and expiry', () => {
  let t = 1_000_000;
  const tr = createBudgetTracker({ now: () => t });
  const limits = { requestsPerMinute: 2, tokensPerHour: null, tokensPerDay: null };
  assert.equal(tr.admit('a', limits).allowed, true);
  t += 10_000;
  assert.equal(tr.admit('a', limits).allowed, true);
  t += 10_000;
  const blocked = tr.admit('a', limits);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.dimension, 'requestsPerMinute');
  assert.equal(blocked.retryAfterSeconds, 40); // first request expires 60s after t0
  // another session is independent
  assert.equal(tr.admit('b', limits).allowed, true);
  t += 40_001;
  assert.equal(tr.admit('a', limits).allowed, true);
});

test('tracker: token windows (hour and day) and debit', () => {
  let t = 0;
  const tr = createBudgetTracker({ now: () => t });
  const limits = { requestsPerMinute: null, tokensPerHour: 100, tokensPerDay: 150 };
  tr.admit('s', limits);
  tr.debit('s', 100);
  const blockedHour = tr.admit('s', limits);
  assert.equal(blockedHour.allowed, false);
  assert.equal(blockedHour.dimension, 'tokensPerHour');
  assert.equal(blockedHour.retryAfterSeconds, 3600);
  t += 3600_001;
  assert.equal(tr.admit('s', limits).allowed, true);
  tr.debit('s', 60); // hour: 60, day: 160
  t += 1000;
  const blockedDay = tr.admit('s', limits);
  assert.equal(blockedDay.allowed, false);
  assert.equal(blockedDay.dimension, 'tokensPerDay');
  assert.deepEqual(tr.remaining('s', limits), { requestsPerMinute: null, tokensPerHour: 40, tokensPerDay: 0 });
  t += 24 * 3600_000;
  assert.equal(tr.admit('s', limits).allowed, true);
});

test('tracker: snapshot warns at 80% and sweeps idle sessions', () => {
  let t = 0;
  const tr = createBudgetTracker({ now: () => t });
  const limits = { requestsPerMinute: null, tokensPerHour: 100, tokensPerDay: null };
  tr.admit('x', limits);
  tr.debit('x', 79);
  assert.equal(tr.snapshot(limits).warnings.length, 0);
  tr.debit('x', 1);
  const snap = tr.snapshot(limits);
  assert.equal(snap.warnings.length, 1);
  assert.equal(snap.warnings[0].dimension, 'tokensPerHour');
  assert.equal(snap.sessions[0].tokensLastHour, 80);
  assert.equal(snap.sessions[0].percent.tokensPerHour, 80);
  assert.equal(snap.sessions[0].percent.tokensPerDay, null);
  t += 25 * 3600_000;
  tr.sweep();
  assert.equal(tr.sessionCount(), 0);
});

test('tracker: bounds memory with many sessions', () => {
  let t = 0;
  const tr = createBudgetTracker({ now: () => t });
  for (let i = 0; i < 2000; i++) {
    t += 1;
    tr.admit(`s${i}`, { requestsPerMinute: 10 });
  }
  tr.sweep();
  assert.ok(tr.sessionCount() <= 500);
});

test('config: budget defaults off, sanitizes, persists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-budget-'));
  try {
    const store = new LLMConfigStore(dir);
    assert.deepEqual(store.getBudget(), {
      enabled: false,
      requestsPerMinute: null,
      tokensPerHour: null,
      tokensPerDay: null,
    });
    store.updateBudget({ enabled: true, requestsPerMinute: '30.7', tokensPerHour: 1000 });
    const reloaded = new LLMConfigStore(dir);
    assert.deepEqual(reloaded.getBudget(), {
      enabled: true,
      requestsPerMinute: 30,
      tokensPerHour: 1000,
      tokensPerDay: null,
    });
    // partial update keeps other fields; null clears
    assert.equal(sanitizeBudgetConfig({ tokensPerHour: null }, reloaded.getBudget()).tokensPerHour, null);
    assert.equal(sanitizeBudgetConfig({}, reloaded.getBudget()).requestsPerMinute, 30);
    assert.throws(() => sanitizeBudgetConfig({ tokensPerDay: -5 }));
    assert.throws(() => sanitizeBudgetConfig({ tokensPerDay: 'abc' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway: enforces budget with 429, no failover/cooldown, headers, snapshot and API', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-budget-gw-'));
  const token = 'abcdef0123456789abcdef0123456789'; // gitleaks:allow (fake fixture)
  let upstreamCalls = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req); // drain
    upstreamCalls++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'c1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      })
    );
  });
  const upstreamUrl = await listen(upstream);
  let now = 5_000_000;
  const store = new LLMConfigStore(dir);
  store.upsertProvider(
    { id: 'p1', name: 'P1', type: 'openai-compatible', baseUrl: `${upstreamUrl}/v1`, apiKey: 'sk-test-1234', models: ['m'] },
    true
  );
  const { server } = createGatewayServer({ store, token, now: () => now });
  const gw = await listen(server);
  const mgmt = { 'Content-Type': 'application/json', 'X-Session-Token': token };
  const chat = (session) =>
    fetch(`${gw}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer cv-${session}.${sessionGatewaySecret(token, session)}` },
      body: JSON.stringify({ model: 'p1/m', messages: [{ role: 'user', content: 'hi' }] }),
    });

  try {
    // Management API is protected like the other /api/llm/* endpoints
    assert.equal((await fetch(`${gw}/api/llm/budget`)).status, 401);
    assert.equal((await fetch(`${gw}/api/llm/budget`, { method: 'PUT', body: '{}' })).status, 401);
    const initial = await (await fetch(`${gw}/api/llm/budget`, { headers: mgmt })).json();
    assert.equal(initial.enabled, false);
    const bad = await fetch(`${gw}/api/llm/budget`, {
      method: 'PUT',
      headers: mgmt,
      body: JSON.stringify({ tokensPerHour: -1 }),
    });
    assert.equal(bad.status, 400);

    // Disabled by default: no headers, nothing tracked
    const off = await chat('s1');
    assert.equal(off.status, 200);
    assert.equal(off.headers.get('x-canvas-llm-budget-remaining-tokens'), null);
    await off.text();

    const put = await fetch(`${gw}/api/llm/budget`, {
      method: 'PUT',
      headers: mgmt,
      body: JSON.stringify({ enabled: true, requestsPerMinute: 5, tokensPerHour: 50 }),
    });
    assert.equal(put.status, 200);
    assert.equal((await put.json()).tokensPerHour, 50);

    const r1 = await chat('s1');
    assert.equal(r1.status, 200);
    // 30 tokens debited after the response: 20 remain in the hour window
    assert.equal(r1.headers.get('x-canvas-llm-budget-remaining-tokens'), '20');
    assert.equal(r1.headers.get('x-canvas-llm-budget-remaining-requests'), '4');
    await r1.text();
    const r2 = await chat('s1');
    assert.equal(r2.status, 200); // 30 < 50 admitted, takes usage to 60
    await r2.text();
    assert.equal(upstreamCalls, 3);

    const blocked = await chat('s1');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '3600');
    const errBody = await blocked.json();
    assert.equal(errBody.error.code, 'canvas_budget_exceeded');
    assert.equal(errBody.error.dimension, 'tokensPerHour');
    assert.equal(upstreamCalls, 3); // provider never touched

    // Warning at >= 80% (60 of 50 tokens/hour used by s1)
    const mid = await (await fetch(`${gw}/api/llm/usage`, { headers: mgmt })).json();
    assert.ok(mid.budget.warnings.some((w) => w.sessionId === 's1' && w.dimension === 'tokensPerHour'));

    // Another session is not affected
    const other = await chat('s2');
    assert.equal(other.status, 200);
    await other.text();

    // Blocking did not put the provider in cooldown: after the window passes it works again
    now += 3600_001;
    const again = await chat('s1');
    assert.equal(again.status, 200);
    await again.text();

    const usage = await (await fetch(`${gw}/api/llm/usage`, { headers: mgmt })).json();
    const budgetEntries = usage.entries.filter((e) => e.providerId === 'budget');
    assert.equal(budgetEntries.length, 1);
    assert.equal(budgetEntries[0].status, 429);
    assert.equal(budgetEntries[0].sessionId, 's1');
    assert.equal(usage.budget.enabled, true);
    const s1 = usage.budget.sessions.find((s) => s.sessionId === 's1');
    assert.equal(s1.tokensLastHour, 30);
  } finally {
    await close(server);
    await close(upstream);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
