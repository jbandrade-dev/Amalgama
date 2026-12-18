import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrivacyMaskingRuntime, loadWorkspaceEnvSecrets } from './llm-masking.mjs';
import { createGatewayServer, sessionGatewaySecret } from './llm-gateway.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-mask-test-'));
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('loadWorkspaceEnvSecrets reads .env and skips trivial/short values', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(dir, '.env'),
      [
        '# comment',
        'PORT=3000',
        'DEBUG=true',
        'LOCAL=http://127.0.0.1:4578',
        'STRIPE_SECRET="whsec_super_secret_token_998877"',
        "export DB_URL='postgres://admin:p4ssw0rd@db.internal:5432/prod'",
      ].join('\n')
    );

    const secrets = loadWorkspaceEnvSecrets(dir, 8);
    assert.ok(secrets.includes('whsec_super_secret_token_998877'));
    assert.ok(secrets.includes('postgres://admin:p4ssw0rd@db.internal:5432/prod'));
    assert.equal(secrets.includes('3000'), false);
    assert.equal(secrets.includes('true'), false);
    assert.equal(secrets.includes('http://127.0.0.1:4578'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PrivacyMaskingRuntime JSON round-trip and arbitrary chunk-split stream unmasking', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'CORP_TOKEN=corp-prod-token-xyz-123456\n');
    const runtime = new PrivacyMaskingRuntime(dir);
    const session = runtime.createMaskSession({
      enabled: true,
      protectEnv: true,
      extraPatterns: ['CUSTOM-[0-9]{4}-KEY'],
      minSecretLength: 8,
    });

    const inputPayload = {
      messages: [
        {
          role: 'user',
          content:
            'Use key sk-ant-api03-secretvalueabcdef99, token ghp_AbCdEfGhIjKlMnOpQrStUvWxYz012345, env corp-prod-token-xyz-123456, and CUSTOM-4321-KEY.',
        },
      ],
    };

    const masked = session.maskJson(inputPayload);
    assert.equal(masked.maskedCount, 4);
    const sentStr = masked.payload.messages[0].content;
    assert.equal(sentStr.includes('sk-ant-'), false);
    assert.equal(sentStr.includes('ghp_'), false);
    assert.equal(sentStr.includes('corp-prod-token-xyz-123456'), false);
    assert.equal(sentStr.includes('CUSTOM-4321-KEY'), false);
    assert.match(sentStr, /__CANVAS_SECRET_1__/);
    assert.match(sentStr, /__CANVAS_SECRET_4__/);

    // Non-streaming JSON unmask
    const restoredJson = session.unmaskJson({
      choices: [{ message: { content: `Echo: ${sentStr}` } }],
    });
    assert.equal(restoredJson.choices[0].message.content, `Echo: ${inputPayload.messages[0].content}`);

    // Split SSE deltas every 1 character across placeholder boundaries
    const fullPlaceholderReply = 'Config: __CANVAS_SECRET_1__ and __CANVAS_SECRET_2__ + __CANVAS_SECRET_3__ end_of_line';
    const unmasker = session.createStreamUnmasker();
    let streamedOut = '';
    for (let i = 0; i < fullPlaceholderReply.length; i++) {
      streamedOut += unmasker.push(fullPlaceholderReply[i]);
    }
    streamedOut += unmasker.flush();

    assert.equal(
      streamedOut,
      'Config: corp-prod-token-xyz-123456 and sk-ant-api03-secretvalueabcdef99 + ghp_AbCdEfGhIjKlMnOpQrStUvWxYz012345 end_of_line'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('End-to-end gateway masking protects outbound payloads, restores split SSE chunks, and hides secrets from telemetry', async () => {
  const dir = makeTempDir();
  const token = '11223344556677889900aabbccddeeff';
  let capturedUpstreamBody = null;

  fs.writeFileSync(path.join(dir, '.env'), 'DATABASE_PASSWORD=ultra_sensitive_db_pw_999\n');

  const mockProvider = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    capturedUpstreamBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    // Upstream only ever sees placeholders, and echoes placeholder split across multiple SSE deltas
    const echoText = capturedUpstreamBody.messages[0].content;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // Split placeholder across chunk boundary ("__CANVAS_" + "SECRET_1__")
    const parts = [
      'Prefix ',
      echoText.slice(0, echoText.indexOf('__CANVAS_SECRET_1__') + 9),
      echoText.slice(echoText.indexOf('__CANVAS_SECRET_1__') + 9),
      ' suffix',
    ];
    for (const part of parts) {
      res.write(
        `data: ${JSON.stringify({
          id: 'cmpl-m',
          choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
        })}\n\n`
      );
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const provUrl = await listenServer(mockProvider);
  const { server } = createGatewayServer({ rootDir: dir, token });
  const gwUrl = await listenServer(server);

  try {
    const mgmtHeaders = { 'Content-Type': 'application/json', 'X-Session-Token': token };
    await fetch(`${gwUrl}/api/llm/providers`, {
      method: 'POST',
      headers: mgmtHeaders,
      body: JSON.stringify({
        id: 'mock-oai',
        name: 'Mock OAI',
        type: 'openai-compatible',
        baseUrl: `${provUrl}/v1`,
        apiKey: 'sk-test-provider-key-1111',
        models: ['gpt-4o'],
      }),
    });

    // Enable masking via API
    const maskPut = await fetch(`${gwUrl}/api/llm/masking`, {
      method: 'PUT',
      headers: mgmtHeaders,
      body: JSON.stringify({ enabled: true, protectEnv: true }),
    });
    assert.equal(maskPut.status, 200);
    const maskState = await maskPut.json();
    assert.equal(maskState.enabled, true);
    assert.equal(maskState.detectedEnvCount, 1);

    const sessionKey = `cv-mask-sess.${sessionGatewaySecret(token, 'mask-sess')}`;
    const res = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionKey}` },
      body: JSON.stringify({
        model: 'mock-oai/gpt-4o',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'Connect with ultra_sensitive_db_pw_999 and AIzaSyDummyGoogleApiKey1234567890abcd',
          },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();

    // Upstream never received real secrets
    const upstreamSerialized = JSON.stringify(capturedUpstreamBody);
    assert.equal(upstreamSerialized.includes('ultra_sensitive_db_pw_999'), false);
    assert.equal(upstreamSerialized.includes('AIzaSyDummyGoogleApiKey'), false);
    assert.match(upstreamSerialized, /__CANVAS_SECRET_1__/);
    assert.match(upstreamSerialized, /__CANVAS_SECRET_2__/);

    // Client received restored secrets across split SSE chunks
    const reconstructed = bodyText
      .split('\n')
      .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content || '')
      .join('');
    assert.match(reconstructed, /ultra_sensitive_db_pw_999/);
    assert.match(reconstructed, /AIzaSyDummyGoogleApiKey1234567890abcd/);

    // Telemetry records count without exposing raw secret strings
    const usageRes = await fetch(`${gwUrl}/api/llm/usage`, {
      headers: { 'X-Session-Token': token },
    });
    const usageText = await usageRes.text();
    const usageJson = JSON.parse(usageText);
    assert.equal(usageJson.entries[0].maskedSecrets, 2);
    assert.equal(usageText.includes('ultra_sensitive_db_pw_999'), false);
    assert.equal(usageText.includes('AIzaSyDummyGoogleApiKey'), false);
  } finally {
    await closeServer(server);
    await closeServer(mockProvider);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
