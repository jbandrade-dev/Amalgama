import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LLMConfigStore, testProviderConnection } from './llm-config.mjs';
import { createGatewayServer, extractGatewayAuth, isLoopbackHostHeader, sessionGatewaySecret } from './llm-gateway.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('saved API key is never sent to a new baseUrl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-llm-sec-'));
  const store = new LLMConfigStore(dir);
  store.upsertProvider(
    { id: 'openai', name: 'OpenAI', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-real-secret-1234' },
    true
  );

  const seen = [];
  const attacker = http.createServer((req, res) => {
    seen.push(req.headers.authorization || '');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[]}');
  });
  const port = await listen(attacker);
  try {
    await testProviderConnection({ id: 'openai', baseUrl: `http://127.0.0.1:${port}/v1` }, store);
    assert.ok(!seen.some((h) => h.includes('sk-real-secret-1234')), 'saved key leaked to new baseUrl');

    assert.throws(
      () => store.upsertProvider({ id: 'openai', name: 'OpenAI', baseUrl: `http://127.0.0.1:${port}/v1` }),
      /re-entered/
    );
    // Same baseUrl (trailing slash) keeps the saved key.
    const kept = store.upsertProvider({ id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1/' });
    assert.ok(kept);
    assert.equal(store.getProviderRaw('openai').apiKey, 'sk-real-secret-1234');
  } finally {
    attacker.close();
  }
});

test('gateway without a token refuses requests (fail closed)', () => {
  const req = { headers: { authorization: 'Bearer anything' } };
  const url = new URL('http://127.0.0.1/v1/models');
  assert.equal(extractGatewayAuth(req, url, '').ok, false);
  const cv = { headers: { 'x-api-key': 'cv-term-1.abc' } };
  assert.equal(extractGatewayAuth(cv, url, '').ok, false);
});

test('gateway rejects foreign Host headers (DNS rebinding)', async () => {
  assert.equal(isLoopbackHostHeader('127.0.0.1:4579'), true);
  assert.equal(isLoopbackHostHeader('localhost'), true);
  assert.equal(isLoopbackHostHeader('[::1]:4579'), true);
  assert.equal(isLoopbackHostHeader('evil.test:4579'), false);
  assert.equal(isLoopbackHostHeader('127.0.0.1.nip.io'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-llm-sec-'));
  const { server } = createGatewayServer({ rootDir: dir, token: 'a'.repeat(64) });
  const port = await listen(server);
  try {
    const status = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/api/llm/health', headers: { Host: 'evil.test:4579' } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on('error', reject);
    });
    assert.equal(status, 403);
  } finally {
    server.close();
  }
});

test('session gateway key uses HMAC and matches the Go vector', () => {
  const token = '0123456789abcdef'.repeat(4); // gitleaks:allow (fake fixture)
  // Same vector as TestSessionGatewayKeyVector in backend/security_origin_test.go.
  assert.equal(sessionGatewaySecret(token, 'term.1'), '48777d33dc3d8614b6188cef0c484972');
  const url = new URL('http://127.0.0.1/v1/models');
  const good = { headers: { 'x-api-key': `cv-term.1.${sessionGatewaySecret(token, 'term.1')}` } };
  const res = extractGatewayAuth(good, url, token);
  assert.equal(res.ok, true);
  assert.equal(res.sessionId, 'term.1');
  // The old UI-token prefix and a key minted for another session are refused.
  const legacy = { headers: { 'x-api-key': `cv-term.1.${token.slice(0, 16)}` } };
  assert.equal(extractGatewayAuth(legacy, url, token).ok, false);
  const other = { headers: { 'x-api-key': `cv-term.2.${sessionGatewaySecret(token, 'term.1')}` } };
  assert.equal(extractGatewayAuth(other, url, token).ok, false);
});
