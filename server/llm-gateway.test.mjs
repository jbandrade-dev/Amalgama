import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LLMConfigStore, CONFIG_FILENAME, maskApiKey } from './llm-config.mjs';
import {
  createGatewayServer,
  sessionGatewaySecret,
  openaiRequestToAnthropic,
  anthropicRequestToOpenai,
  extractCacheTokens,
} from './llm-gateway.mjs';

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

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-llm-test-'));
}

test('LLMConfigStore persists atomically, masks keys, and preserves secret on redacted update', () => {
  const dir = makeTempDir();
  try {
    const store = new LLMConfigStore(dir);
    const created = store.upsertProvider(
      {
        id: 'openai-main',
        name: 'OpenAI Main',
        type: 'openai',
        apiKey: 'sk-proj-secret-abcdef1234',
        models: ['gpt-4o', 'o3-mini'],
      },
      true
    );

    assert.equal(created.apiKey, 'sk-...1234');
    assert.equal(created.hasApiKey, true);
    assert.equal(maskApiKey('short'), '••••');

    // Update name while passing back masked placeholder — raw key must stay intact
    const updated = store.upsertProvider({
      id: 'openai-main',
      name: 'OpenAI Renamed',
      apiKey: 'sk-...1234',
    });
    assert.equal(updated.name, 'OpenAI Renamed');
    assert.equal(store.getProviderRaw('openai-main').apiKey, 'sk-proj-secret-abcdef1234');

    // Reload from disk and verify atomic file exists
    const reloaded = new LLMConfigStore(dir);
    assert.equal(reloaded.getProviderRaw('openai-main').apiKey, 'sk-proj-secret-abcdef1234');
    assert.equal(fs.existsSync(path.join(dir, CONFIG_FILENAME)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway HTTP CRUD, key redaction, auth, and local Ollama/Magpie auto-discovery', async () => {
  const dir = makeTempDir();
  const token = '0123456789abcdef0123456789abcdef';

  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }, { name: 'llama3.2:3b' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  const mockMagpie = http.createServer((req, res) => {
    if (req.url === '/api/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.9.0', models: ['claude-sonnet-4'] }));
      return;
    }
    res.writeHead(404).end();
  });

  const ollamaBase = await listenServer(mockOllama);
  const magpieBase = await listenServer(mockMagpie);
  const { server } = createGatewayServer({
    rootDir: dir,
    token,
    discoverEndpoints: {
      ollamaUrl: `${ollamaBase}/api/tags`,
      magpieUrl: `${magpieBase}/api/hello`,
      timeoutMs: 600,
    },
  });
  const gwUrl = await listenServer(server);

  try {
    // Unauthorized management request rejected
    const unauth = await fetch(`${gwUrl}/api/llm/providers`);
    assert.equal(unauth.status, 401);

    // Local discovery finds mock Ollama & Magpie
    const discRes = await fetch(`${gwUrl}/api/llm/discover`, {
      headers: { 'X-Session-Token': token },
    });
    assert.equal(discRes.status, 200);
    const disc = await discRes.json();
    assert.equal(disc.ollama.found, true);
    assert.deepEqual(disc.ollama.models, ['qwen2.5-coder:7b', 'llama3.2:3b']);
    assert.equal(disc.magpie.found, true);
    assert.equal(disc.magpie.version, '0.9.0');

    // Create provider
    const createProv = await fetch(`${gwUrl}/api/llm/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        id: 'anth',
        name: 'Anthropic',
        type: 'anthropic',
        apiKey: 'sk-ant-api03-verysecret9876',
        models: ['claude-sonnet-4-5'],
      }),
    });
    assert.equal(createProv.status, 201);
    const createdBody = await createProv.json();
    assert.equal(createdBody.provider.apiKey, 'sk-...9876');

    // Create route
    const createRoute = await fetch(`${gwUrl}/api/llm/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        id: 'coding-fast',
        name: 'Coding Fast',
        targets: [{ providerId: 'anth', model: 'claude-sonnet-4-5' }],
      }),
    });
    assert.equal(createRoute.status, 201);

    // /v1/models requires session gateway key and lists both route and provider/model
    const badModels = await fetch(`${gwUrl}/v1/models`);
    assert.equal(badModels.status, 401);

    const sessionKey = `cv-term-1.${sessionGatewaySecret(token, 'term-1')}`;
    const modelsRes = await fetch(`${gwUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${sessionKey}` },
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    assert.ok(modelsJson.data.some((m) => m.id === 'coding-fast'));
    assert.ok(modelsJson.data.some((m) => m.id === 'anth/claude-sonnet-4-5'));
  } finally {
    await closeServer(server);
    await closeServer(mockOllama);
    await closeServer(mockMagpie);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway SSE passthrough, failover on 429, cooldown, and usage telemetry', async () => {
  const dir = makeTempDir();
  const token = 'abcdef0123456789abcdef0123456789';
  let primaryCalls = 0;

  const primaryMock = http.createServer((req, res) => {
    primaryCalls++;
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ error: { message: 'rate limit' } }));
  });

  const backupMock = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: { content: 'backup!' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
    }
    res.writeHead(404).end();
  });

  const primaryUrl = await listenServer(primaryMock);
  const backupUrl = await listenServer(backupMock);

  const { server } = createGatewayServer({ rootDir: dir, token, cooldownMs: 5000 });
  const gwUrl = await listenServer(server);

  try {
    const headers = { 'Content-Type': 'application/json', 'X-Session-Token': token };
    await fetch(`${gwUrl}/api/llm/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'primary',
        name: 'Primary OAI',
        type: 'openai-compatible',
        baseUrl: `${primaryUrl}/v1`,
        apiKey: 'sk-primary-1234',
        models: ['gpt-4o-mini'],
      }),
    });
    await fetch(`${gwUrl}/api/llm/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'backup',
        name: 'Backup OAI',
        type: 'openai-compatible',
        baseUrl: `${backupUrl}/v1`,
        apiKey: 'sk-backup-5678',
        models: ['gpt-4o-mini'],
      }),
    });
    await fetch(`${gwUrl}/api/llm/routes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'coding-fast',
        name: 'Coding Fast',
        targets: [
          { providerId: 'primary', model: 'gpt-4o-mini' },
          { providerId: 'backup', model: 'gpt-4o-mini' },
        ],
      }),
    });

    const sessionKey = `cv-card-77.${sessionGatewaySecret(token, 'card-77')}`;
    // Request 1: primary returns 429 -> automatic failover to backup SSE
    const sseRes1 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionKey}` },
      body: JSON.stringify({
        model: 'coding-fast',
        stream: true,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    assert.equal(sseRes1.status, 200);
    assert.equal(sseRes1.headers.get('x-canvas-llm-provider'), 'backup');
    assert.equal(sseRes1.headers.get('x-canvas-llm-failover'), 'true');
    const sseText1 = await sseRes1.text();
    assert.match(sseText1, /Hello /);
    assert.match(sseText1, /backup!/);
    assert.match(sseText1, /\[DONE\]/);

    // Request 2 while primary is in cooldown -> skips primary directly!
    const sseRes2 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionKey}` },
      body: JSON.stringify({
        model: 'coding-fast',
        stream: true,
        messages: [{ role: 'user', content: 'Again' }],
      }),
    });
    assert.equal(sseRes2.status, 200);
    await sseRes2.text();
    assert.equal(primaryCalls, 1);

    // Check usage ring buffer
    const usageRes = await fetch(`${gwUrl}/api/llm/usage`, {
      headers: { 'X-Session-Token': token },
    });
    const usage = await usageRes.json();
    assert.equal(usage.entries.length, 2);
    assert.equal(usage.stats.failoverCount, 1);
    assert.equal(usage.entries[1].sessionId, 'card-77');
    assert.equal(usage.entries[1].providerId, 'backup');
    assert.equal(usage.entries[1].totalTokens, 14);
  } finally {
    await closeServer(server);
    await closeServer(primaryMock);
    await closeServer(backupMock);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway translates cleanly OpenAI <-> Anthropic for JSON, tool calls, and SSE streams', async () => {
  const dir = makeTempDir();
  const token = 'fedcba9876543210fedcba9876543210';

  const mockAnthropic = http.createServer(async (req, res) => {
    if (req.url !== '/v1/messages') return res.writeHead(404).end();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(req.headers['x-api-key'], 'sk-ant-real-key-0001');
    assert.equal(body.system, 'Be brief');

    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s1","usage":{"input_tokens":8}}}\n\n'
      );
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Streamed from Claude"}}\n\n'
      );
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n'
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_123',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [
          { type: 'text', text: 'Checking files' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'README.md' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 12, output_tokens: 18 },
      })
    );
  });

  const mockOpenAI = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(body.messages[0].role, 'system');

    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'c1',
          choices: [{ index: 0, delta: { content: 'Pong ' }, finish_reason: null }],
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'c1',
          choices: [{ index: 0, delta: { content: 'from OpenAI' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
        })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-99',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Translated OK' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
      })
    );
  });

  const anthUrl = await listenServer(mockAnthropic);
  const oaiUrl = await listenServer(mockOpenAI);
  const { server } = createGatewayServer({ rootDir: dir, token });
  const gwUrl = await listenServer(server);

  try {
    const mgmtHeaders = { 'Content-Type': 'application/json', 'X-Session-Token': token };
    await fetch(`${gwUrl}/api/llm/providers`, {
      method: 'POST',
      headers: mgmtHeaders,
      body: JSON.stringify({
        id: 'anth-mock',
        name: 'Anthropic Mock',
        type: 'anthropic',
        baseUrl: anthUrl,
        apiKey: 'sk-ant-real-key-0001',
        models: ['claude-sonnet-4'],
      }),
    });
    await fetch(`${gwUrl}/api/llm/providers`, {
      method: 'POST',
      headers: mgmtHeaders,
      body: JSON.stringify({
        id: 'oai-mock',
        name: 'OpenAI Mock',
        type: 'openai',
        baseUrl: `${oaiUrl}/v1`,
        apiKey: 'sk-oai-real-key-0002',
        models: ['gpt-4o'],
      }),
    });

    const sessionKey = `cv-t2.${sessionGatewaySecret(token, 't2')}`;

    // 1. OpenAI JSON + tool_calls -> Anthropic
    const oaiToAnth = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionKey}` },
      body: JSON.stringify({
        model: 'anth-mock/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'Be brief' },
          { role: 'user', content: 'Read readme' },
        ],
        tools: [
          {
            type: 'function',
            function: { name: 'read_file', parameters: { type: 'object' } },
          },
        ],
      }),
    });
    assert.equal(oaiToAnth.status, 200);
    const oaiJson = await oaiToAnth.json();
    assert.equal(oaiJson.choices[0].finish_reason, 'tool_calls');
    assert.equal(oaiJson.choices[0].message.tool_calls[0].function.name, 'read_file');
    assert.equal(oaiJson.usage.total_tokens, 30);

    // 2. OpenAI SSE -> Anthropic SSE
    const oaiToAnthSse = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionKey}` },
      body: JSON.stringify({
        model: 'anth-mock/claude-sonnet-4',
        stream: true,
        messages: [
          { role: 'system', content: 'Be brief' },
          { role: 'user', content: 'Stream' },
        ],
      }),
    });
    const oaiSseText = await oaiToAnthSse.text();
    assert.match(oaiSseText, /Streamed from Claude/);
    assert.match(oaiSseText, /\[DONE\]/);

    // 3. Anthropic JSON -> OpenAI
    const anthToOai = await fetch(`${gwUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': sessionKey },
      body: JSON.stringify({
        model: 'oai-mock/gpt-4o',
        system: 'Short answer',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    });
    assert.equal(anthToOai.status, 200);
    const anthJson = await anthToOai.json();
    assert.equal(anthJson.type, 'message');
    assert.equal(anthJson.content[0].text, 'Translated OK');
    assert.equal(anthJson.usage.output_tokens, 3);

    // 4. Anthropic SSE -> OpenAI SSE
    const anthToOaiSse = await fetch(`${gwUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': sessionKey },
      body: JSON.stringify({
        model: 'oai-mock/gpt-4o',
        system: 'Short answer',
        max_tokens: 100,
        stream: true,
        messages: [{ role: 'user', content: 'Ping' }],
      }),
    });
    const anthSseText = await anthToOaiSse.text();
    assert.match(anthSseText, /event: message_start/);
    assert.match(anthSseText, /Pong /);
    assert.match(anthSseText, /from OpenAI/);
    assert.match(anthSseText, /event: message_stop/);
  } finally {
    await closeServer(server);
    await closeServer(mockAnthropic);
    await closeServer(mockOpenAI);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const EPH = { type: 'ephemeral' };

test('prompt caching: OpenAI-format request keeps cache_control when translated to Anthropic', () => {
  const out = openaiRequestToAnthropic(
    {
      model: 'x',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Long rules', cache_control: EPH }, { type: 'text', text: 'tail' }] },
        { role: 'user', content: [{ type: 'text', text: 'Big doc', cache_control: EPH }] },
        { role: 'assistant', content: 'ack' },
        { role: 'user', content: 'question', cache_control: EPH },
      ],
      tools: [
        { type: 'function', function: { name: 'a', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'b', parameters: { type: 'object' } }, cache_control: EPH },
      ],
    },
    'claude-x'
  );
  assert.deepEqual(out.system, [
    { type: 'text', text: 'Long rules', cache_control: EPH },
    { type: 'text', text: 'tail' },
  ]);
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: 'Big doc', cache_control: EPH }]);
  assert.equal(out.messages[1].content, 'ack');
  assert.deepEqual(out.messages[2].content, [{ type: 'text', text: 'question', cache_control: EPH }]);
  assert.equal(out.tools[0].cache_control, undefined);
  assert.deepEqual(out.tools[1].cache_control, EPH);
});

test('prompt caching: without markers the Anthropic payload is unchanged (system stays a string)', () => {
  const out = openaiRequestToAnthropic(
    { messages: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: 'hi' }] },
    'm'
  );
  assert.equal(out.system, 'Be brief');
  assert.equal(out.messages[0].content, 'hi');
});

test('prompt caching: Anthropic -> OpenAI translation drops cache_control (OpenAI caches automatically)', () => {
  const out = anthropicRequestToOpenai(
    {
      system: [{ type: 'text', text: 'sys', cache_control: EPH }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: EPH }] }],
      tools: [{ name: 't', input_schema: { type: 'object' }, cache_control: EPH }],
    },
    'gpt'
  );
  assert.equal(JSON.stringify(out).includes('cache_control'), false);
  assert.equal(out.messages[0].content, 'sys');
});

test('extractCacheTokens reads Anthropic, OpenAI and Gemini shapes', () => {
  assert.deepEqual(extractCacheTokens({ cache_read_input_tokens: 5, cache_creation_input_tokens: 7 }), {
    cacheReadTokens: 5,
    cacheCreationTokens: 7,
  });
  assert.equal(extractCacheTokens({ prompt_tokens_details: { cached_tokens: 9 } }).cacheReadTokens, 9);
  assert.equal(extractCacheTokens({ input_tokens_details: { cached_tokens: 4 } }).cacheReadTokens, 4);
  assert.equal(extractCacheTokens({}, { cachedContentTokenCount: 3 }).cacheReadTokens, 3);
  assert.deepEqual(extractCacheTokens(undefined), { cacheReadTokens: 0, cacheCreationTokens: 0 });
});

test('prompt caching end to end: per-path cache_control behavior and cache token accounting', async () => {
  const dir = makeTempDir();
  const token = '11112222333344445555666677778888';
  const seen = {};
  const mk = (name, respond) =>
    http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seen[name] = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      respond(req, res, seen[name]);
    });
  const json = (res, data) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const anth = mk('anth', (req, res, body) => {
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":3,"cache_read_input_tokens":100,"cache_creation_input_tokens":40}}}\n\n'
      );
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n'
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      return res.end();
    }
    json(res, {
      id: 'm1',
      type: 'message',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 200, cache_creation_input_tokens: 50 },
    });
  });
  const oai = mk('oai', (req, res) =>
    json(res, {
      id: 'c',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34, prompt_tokens_details: { cached_tokens: 20 } },
    })
  );
  const gem = mk('gem', (req, res) =>
    json(res, {
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10, cachedContentTokenCount: 6 },
    })
  );
  const anthUrl = await listenServer(anth);
  const oaiUrl = await listenServer(oai);
  const gemUrl = await listenServer(gem);
  const store = new LLMConfigStore(dir);
  store.upsertProvider({ id: 'anth', name: 'A', type: 'anthropic', baseUrl: anthUrl, apiKey: 'k1', models: ['claude-x'] }, true);
  store.upsertProvider({ id: 'oai', name: 'O', type: 'openai', baseUrl: `${oaiUrl}/v1`, apiKey: 'k2', models: ['gpt-x'] }, true);
  store.upsertProvider({ id: 'gem', name: 'G', type: 'gemini', baseUrl: gemUrl, apiKey: 'k3', models: ['gemini-x'] }, true);
  const { server, getUsageSnapshot } = createGatewayServer({ store, token });
  const gw = await listenServer(server);
  const h = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const post = (p, body) => fetch(`${gw}${p}`, { method: 'POST', headers: h, body: JSON.stringify(body) });

  const anthBody = {
    max_tokens: 100,
    system: [{ type: 'text', text: 'sys', cache_control: EPH }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: EPH }] }],
    tools: [{ name: 't', description: 'd', input_schema: { type: 'object' }, cache_control: EPH }],
  };
  const oaiBody = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'sys', cache_control: EPH }] },
      { role: 'user', content: [{ type: 'text', text: 'hi', cache_control: EPH }] },
    ],
    tools: [{ type: 'function', function: { name: 't', parameters: { type: 'object' } }, cache_control: EPH }],
  };

  try {
    // Anthropic -> Anthropic passthrough: preserved in system, messages, tools
    let r = await post('/v1/messages', { model: 'anth/claude-x', ...anthBody });
    assert.equal(r.status, 200);
    await r.text();
    assert.deepEqual(seen.anth.system[0].cache_control, EPH);
    assert.deepEqual(seen.anth.messages[0].content[0].cache_control, EPH);
    assert.deepEqual(seen.anth.tools[0].cache_control, EPH);

    // OpenAI chat -> Anthropic: preserved (fixed); response exposes cached tokens
    r = await post('/v1/chat/completions', { model: 'anth/claude-x', ...oaiBody });
    const oaiResp = await r.json();
    assert.deepEqual(seen.anth.system[0].cache_control, EPH);
    assert.deepEqual(seen.anth.messages[0].content[0].cache_control, EPH);
    assert.deepEqual(seen.anth.tools[0].cache_control, EPH);
    assert.equal(oaiResp.usage.prompt_tokens_details.cached_tokens, 200);

    // Responses API -> Anthropic: flattened to plain text, there is nothing to carry
    r = await post('/v1/responses', { model: 'anth/claude-x', instructions: 'sys', input: 'hi' });
    await r.text();
    assert.equal(JSON.stringify(seen.anth).includes('cache_control'), false);

    // Anthropic stream: cache tokens captured from message_start
    r = await post('/v1/messages', { model: 'anth/claude-x', stream: true, ...anthBody });
    await r.text();

    // Anthropic -> OpenAI provider: dropped on purpose
    r = await post('/v1/messages', { model: 'oai/gpt-x', ...anthBody });
    await r.text();
    assert.equal(JSON.stringify(seen.oai).includes('cache_control'), false);

    // Anthropic -> Gemini and OpenAI -> Gemini: dropped on purpose
    r = await post('/v1/messages', { model: 'gem/gemini-x', ...anthBody });
    await r.text();
    assert.equal(JSON.stringify(seen.gem).includes('cache_control'), false);
    r = await post('/v1/chat/completions', { model: 'gem/gemini-x', ...oaiBody });
    await r.text();
    assert.equal(JSON.stringify(seen.gem).includes('cache_control'), false);

    // OpenAI -> OpenAI-compatible passthrough: forwarded untouched (OpenRouter-style upstreams use it)
    r = await post('/v1/chat/completions', { model: 'oai/gpt-x', ...oaiBody });
    await r.text();
    assert.deepEqual(seen.oai.messages[1].content[0].cache_control, EPH);

    const usage = getUsageSnapshot();
    const byProv = (id) => usage.entries.filter((e) => e.providerId === id);
    const anthEntries = byProv('anth');
    assert.equal(anthEntries.length, 4);
    // newest first: stream entry is the 1st; non-stream entries carry 200/50
    assert.equal(anthEntries[0].cacheReadTokens, 100);
    assert.equal(anthEntries[0].cacheCreationTokens, 40);
    assert.equal(anthEntries[1].cacheReadTokens, 200);
    assert.equal(anthEntries[1].cacheCreationTokens, 50);
    assert.equal(byProv('oai')[0].cacheReadTokens, 20);
    assert.equal(byProv('gem')[0].cacheReadTokens, 6);
    assert.equal(byProv('gem')[0].cacheCreationTokens, 0);
    assert.equal(usage.stats.cacheReadTokens, 100 + 200 * 3 + 20 * 2 + 6 * 2 + 0);
  } finally {
    await closeServer(server);
    await closeServer(anth);
    await closeServer(oai);
    await closeServer(gem);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
