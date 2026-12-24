import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

// Starts the real engine and checks that live responses and WebSocket frames
// match docs/api/openapi.yaml and docs/api/ws-protocol.schema.json.

const require = createRequire(import.meta.url);
const { loadOpenApi, resolveWsSchema } = require('../scripts/api-contract.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ENGINE_EXE = path.join(REPO_ROOT, 'backend', 'canvas-engine.exe');

// Wait for the engine to exit before deleting its directories: on Windows the
// process tree releases its handles a moment after kill() returns.
async function stopEngine(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill();
  });
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function isAppControlBlockedError(err) {
  return err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'UNKNOWN' || err?.errno === -4094;
}

// ---- contract helpers ------------------------------------------------------

const openapi = loadOpenApi();
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ $id: 'openapi', components: openapi.components });
ajv.addSchema({ ...resolveWsSchema(), $id: 'ws' });

// Points `#/...` references at the registered OpenAPI document.
function absolute(node) {
  if (Array.isArray(node)) return node.map(absolute);
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [k, k === '$ref' && typeof v === 'string' && v.startsWith('#/') ? `openapi${v}` : absolute(v)])
  );
}

const compiled = new Map();
function validatorFor(schema) {
  const key = JSON.stringify(schema);
  if (!compiled.has(key)) compiled.set(key, ajv.compile(absolute(schema)));
  return compiled.get(key);
}

function resolveRef(node) {
  while (node && node.$ref) {
    node = node.$ref.replace(/^#\//, '').split('/').reduce((acc, part) => acc[part], openapi);
  }
  return node;
}

const specRoutes = Object.keys(openapi.paths).map((p) => ({
  template: p,
  re: new RegExp(`^${p.replace(/\{[^}]+\}/g, '[^/]+')}$`),
}));

function findSpecPath(urlPath) {
  const exact = specRoutes.find((r) => r.template === urlPath);
  return exact ?? specRoutes.find((r) => r.re.test(urlPath));
}

function formatErrors(errors) {
  return JSON.stringify(errors?.slice(0, 5), null, 1);
}

function assertMatches(schemaName, value, label) {
  const validate = ajv.getSchema(`openapi#/components/schemas/${schemaName}`) ?? validatorFor({ $ref: `#/components/schemas/${schemaName}` });
  assert.ok(validate(value), `${label}: does not match ${schemaName}: ${formatErrors(validate.errors)}`);
}

// ---- the test ---------------------------------------------------------------

test('canvas-engine live responses and WebSocket frames match docs/api', async (t) => {
  if (!fs.existsSync(ENGINE_EXE)) {
    t.skip('backend/canvas-engine.exe not built yet');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-api-contract-'));
  const port = await getFreePort();
  const llmPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  let proc;
  try {
    proc = spawn(ENGINE_EXE, [], {
      cwd: tempDir,
      env: {
        ...process.env,
        PTY_HOST: '127.0.0.1',
        PTY_PORT: String(port),
        LLM_GATEWAY_PORT: String(llmPort),
        // Keep the engine away from the real per-user data directory.
        CANVAS_DATA_DIR: path.join(tempDir, 'canvas-data'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    removeTempDir(tempDir);
    if (isAppControlBlockedError(err)) {
      t.skip(`Windows App Control blocked spawning canvas-engine.exe (${err.code}/${err.errno})`);
      return;
    }
    throw err;
  }

  let spawnBlocked = false;
  proc.on('error', (err) => {
    if (isAppControlBlockedError(err)) spawnBlocked = true;
  });
  // Drain output so the pipes never fill.
  proc.stdout.resume();
  proc.stderr.resume();

  try {
    let boot = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !spawnBlocked) {
      try {
        const res = await fetch(`${baseUrl}/api/bootstrap`, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
        if (res.ok) {
          boot = await res.json();
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    if (spawnBlocked) {
      t.skip('Windows App Control blocked running canvas-engine.exe');
      return;
    }
    assert.ok(boot?.token, 'Expected bootstrap token from canvas-engine.exe');
    const token = boot.token;

    // Calls the engine and checks status, content type and body against the
    // operation documented for this method and path.
    async function call(method, urlPath, { body, auth = true, headers = {}, expectStatus } = {}) {
      const pathname = urlPath.split('?')[0];
      const route = findSpecPath(pathname);
      assert.ok(route, `${method} ${pathname} is not in openapi.yaml`);
      const operation = openapi.paths[route.template][method.toLowerCase()];
      assert.ok(operation, `${method} ${route.template} is not documented`);

      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(auth ? { 'X-Session-Token': token } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      const text = await res.text();
      const label = `${method} ${urlPath} -> ${res.status}`;

      if (expectStatus !== undefined) assert.equal(res.status, expectStatus, `${label}: ${text}`);
      assert.ok(operation.responses[String(res.status)], `${label}: status not documented (${text.slice(0, 200)})`);
      assert.match(res.headers.get('x-request-id') ?? '', /^[A-Za-z0-9_-]{8,64}$/, `${label}: X-Request-Id`);

      const response = resolveRef(operation.responses[String(res.status)]);
      const mime = (res.headers.get('content-type') ?? '').split(';')[0].trim();
      let json;
      if (mime === 'application/json') json = JSON.parse(text);
      if (response.content) {
        assert.ok(mime in response.content, `${label}: content type ${mime || '(none)'} is not documented`);
        const schema = response.content[mime].schema;
        if (schema && json !== undefined) {
          const validate = validatorFor(schema);
          assert.ok(validate(json), `${label}: body does not match schema: ${formatErrors(validate.errors)}\n${text.slice(0, 400)}`);
        }
      } else {
        assert.equal(text, '', `${label}: documented as having no body`);
      }
      return { res, json, text };
    }

    await t.test('core', async () => {
      await call('GET', '/health', { auth: false, expectStatus: 200 });
      await call('GET', '/api/health', { auth: false, expectStatus: 200 });
      const { json } = await call('GET', `/api/bootstrap?cwd=${encodeURIComponent(tempDir)}`, {
        auth: false,
        headers: { 'Sec-Fetch-Site': 'same-origin' },
        expectStatus: 200,
      });
      assert.equal(json.token, token);
      assert.equal(json.savedState, null);
    });

    await t.test('request id is echoed and auth failures are plain text', async () => {
      const res = await fetch(`${baseUrl}/api/health`, { headers: { 'X-Request-Id': 'contract-test-0001' } });
      assert.equal(res.headers.get('x-request-id'), 'contract-test-0001');
      const denied = await fetch(`${baseUrl}/api/boards`);
      assert.equal(denied.status, 401);
      assert.match(denied.headers.get('content-type') ?? '', /^text\/plain/);
      const { json } = await call('GET', '/api/fs/file?path=missing.txt', { expectStatus: 404 });
      assert.deepEqual(Object.keys(json).sort(), ['code', 'error']);
      assert.equal(json.code, 'not_found');
    });

    await t.test('workspace and git', async () => {
      await call('GET', `/api/fs/browse?path=${encodeURIComponent(tempDir)}`, { expectStatus: 200 });
      await call('PUT', '/api/fs/file', { body: { path: 'notes/a.txt', content: 'hello' }, expectStatus: 200 });
      const { json } = await call('GET', '/api/fs/file?path=notes/a.txt', { expectStatus: 200 });
      assert.equal(json.content, 'hello');
      await call('GET', `/api/git/status?path=${encodeURIComponent(tempDir)}`, { expectStatus: 200 });
      await call('POST', '/api/git/worktrees', { body: {}, expectStatus: 400 });
      await call('DELETE', '/api/git/worktrees', { body: {}, expectStatus: 400 });
    });

    await t.test('boards', async () => {
      const first = await call('GET', '/api/boards', { expectStatus: 200 });
      assert.equal(first.json.savedState, null);
      await call('PUT', '/api/boards', { body: '[]', expectStatus: 400 });
      const state = { version: 1, activeBoardId: 'b1', boards: [{ id: 'b1', name: 'Main', nodes: [], edges: [] }] };
      await call('PUT', '/api/boards', { body: state, expectStatus: 200 });
      const saved = await call('GET', '/api/boards', { expectStatus: 200 });
      assert.deepEqual(saved.json.savedState, state);
      const exported = await call('GET', '/api/boards/export', { expectStatus: 200 });
      assert.match(exported.res.headers.get('content-disposition') ?? '', /attachment; filename="canvas-boards-\d{8}\.json"/);
      await call('POST', '/api/boards/import', { body: exported.json, expectStatus: 200 });
      await call('POST', '/api/boards/import', { body: { boards: 'nope' }, expectStatus: 400 });
    });

    await t.test('hooks, alerts, vault and git guard', async () => {
      await call('GET', '/api/hooks/status', { expectStatus: 200 });
      await call('POST', '/api/hooks/install', { body: { agent: 'no-such-agent' }, expectStatus: 400 });
      await call('POST', '/api/hooks/claude', { body: { hook_event_name: 'Stop' }, expectStatus: 400 });
      const hook = await call('POST', '/api/hooks/claude', {
        body: { hook_event_name: 'Notification', notification_type: 'permission_prompt' },
        headers: { 'X-Canvas-Session-Id': 'unknown-session' },
        expectStatus: 200,
      });
      assert.equal(hook.json.ok, true);
      await call('GET', '/api/alerts/ntfy', { expectStatus: 200 });
      await call('POST', '/api/alerts/ntfy/test', {
        body: { serverUrl: 'http://127.0.0.1:9', topic: 'contract-test' },
        expectStatus: 200,
      });
      await call('GET', '/api/vault/config', { expectStatus: 200 });
      await call('POST', '/api/vault/test', { body: { address: 'http://127.0.0.1:9' }, expectStatus: 200 });
      await call('GET', '/api/git/guard', { expectStatus: 200 });
      await call('POST', '/api/git/guard/evaluate', { body: { branch: 'main', forcePush: true }, expectStatus: 200 });
      await call('POST', '/api/git/guard/approve', { body: '{nope', expectStatus: 400 });
      const grant = await call('POST', '/api/git/guard/approve', { body: { branch: 'main', reason: 'contract test', ttlSec: 60 }, expectStatus: 200 });
      assert.equal(grant.json.grant.branch, 'main');
    });

    await t.test('desktop, mcp, acp and browser', async () => {
      await call('GET', '/api/windows', { expectStatus: 200 });
      await call('GET', '/api/windows/not-a-handle/thumbnail', { expectStatus: 400 });
      await call('GET', '/api/mcp/config', { expectStatus: 200 });
      const init = await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize' }, expectStatus: 200 });
      assert.equal(init.json.result.protocolVersion, '2025-03-26');
      const bad = await call('POST', '/mcp', { body: '{nope', expectStatus: 400 });
      assert.equal(bad.json.error.code, -32700);
      await call('GET', '/api/acp/adapters', { expectStatus: 200 });
      await call('GET', '/api/acp/sessions', { expectStatus: 200 });
      await call('POST', '/api/acp/sessions', { body: { command: 'no-such-adapter-binary' } });
      await call('DELETE', '/api/acp/sessions/unknown', { expectStatus: 200 });
      await call('GET', '/api/browser/status', { expectStatus: 200 });
      await call('POST', '/api/browser/action', { body: { action: 'open', url: 'https://example.com' }, expectStatus: 400 });
    });

    await t.test('isolation and session ledger', async () => {
      await call('GET', '/api/isolation/runtimes', { expectStatus: 200 });
      const created = await call('POST', '/api/isolation/profiles', {
        body: { name: 'contract', runtime: 'none', networkPolicy: 'loopback-only' },
        expectStatus: 200,
      });
      await call('GET', '/api/isolation/profiles', { expectStatus: 200 });
      await call('DELETE', `/api/isolation/profiles?id=${encodeURIComponent(created.json.profile.id)}`, { expectStatus: 200 });
      await call('DELETE', '/api/isolation/profiles?id=missing', { expectStatus: 404 });

      const cp = await call('POST', '/api/sessions/ledger/checkpoint', {
        body: { title: 'Contract', kind: 'pty', cwd: tempDir, label: 'first', summary: 'checkpoint' },
        expectStatus: 200,
      });
      await call('GET', '/api/sessions/ledger', { expectStatus: 200 });
      const fork = await call('POST', `/api/sessions/ledger/${cp.json.record.id}/fork`, {
        body: { createWorktree: false, checkpointId: cp.json.checkpoint.id },
        expectStatus: 200,
      });
      await call('DELETE', `/api/sessions/ledger/${fork.json.record.id}`, { expectStatus: 200 });
      await call('DELETE', '/api/sessions/ledger/missing', { expectStatus: 404 });
    });

    await t.test('client errors and backups', async () => {
      await call('POST', '/api/client-errors', { body: { source: 'error', message: 'contract test', url: 'http://127.0.0.1/?token=x' }, expectStatus: 204 });
      await call('POST', '/api/client-errors', { body: { source: 'bogus' }, expectStatus: 400 });
      const created = await call('POST', '/api/backups', { expectStatus: 200 });
      const list = await call('GET', '/api/backups', { expectStatus: 200 });
      assert.ok(list.json.backups.some((b) => b.name === created.json.backup.name));
      await call('POST', '/api/backups/restore', { body: { name: 'no-such.zip' }, expectStatus: 400 });
      await call('POST', '/api/backups/restore', { body: { name: created.json.backup.name }, expectStatus: 200 });
      const cancelled = await call('DELETE', '/api/backups/restore', { expectStatus: 200 });
      assert.equal(cancelled.json.cancelled, true);
    });

    await t.test('websocket frames match ws-protocol.schema.json', async () => {
      const validateServer = ajv.compile({ $ref: 'ws#/$defs/ServerMessage' });
      const validateClient = ajv.compile({ $ref: 'ws#/$defs/ClientMessage' });
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
      const received = [];
      const waiters = [];
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        assert.ok(validateServer(msg), `server frame ${msg.type} invalid: ${formatErrors(validateServer.errors)}`);
        received.push(msg);
        for (const w of [...waiters]) w();
      });
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error('websocket failed to open')), { once: true });
      });
      const waitFor = (pred, label) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 5000);
          const check = () => {
            const hit = received.find(pred);
            if (hit) {
              clearTimeout(timer);
              waiters.splice(waiters.indexOf(check), 1);
              resolve(hit);
            }
          };
          waiters.push(check);
          check();
        });
      const send = (msg) => {
        assert.ok(validateClient(msg), `client frame ${msg.type} invalid: ${formatErrors(validateClient.errors)}`);
        ws.send(JSON.stringify(msg));
      };

      try {
        assert.equal(received[0]?.type ?? (await waitFor(() => true, 'first frame')).type, 'init');
        send({ type: 'ping' });
        await waitFor((m) => m.type === 'pong', 'pong');

        const spawned = await (async () => {
          send({ type: 'spawn', requestId: 'req-spawn-1', id: 'contract-term', cwd: tempDir, cols: 80, rows: 24 });
          return waitFor((m) => (m.type === 'spawned' || m.type === 'error') && m.requestId === 'req-spawn-1', 'spawned');
        })();
        if (spawned.type === 'spawned') {
          send({ type: 'input', id: 'contract-term', data: 'echo contract-ok\r' });
          send({ type: 'resize', id: 'contract-term', cols: 100, rows: 30 });
          await waitFor((m) => m.type === 'output' && m.id === 'contract-term', 'output');
          send({ type: 'input', id: 'contract-term', incarnationId: 'stale', data: 'x' });
          await waitFor((m) => m.type === 'nack' && m.id === 'contract-term', 'nack for a stale incarnation');
          send({ type: 'kill', id: 'contract-term' });
          // A kill is not guaranteed to produce an `exit` frame; the ping/pong
          // round trip shows the socket still delivers valid frames after it.
          send({ type: 'ping' });
          await waitFor((m) => m.type === 'pong' && received.filter((x) => x.type === 'pong').length >= 2, 'pong after kill');
        }
      } finally {
        ws.close();
      }
    });
  } finally {
    await stopEngine(proc);
    removeTempDir(tempDir);
  }
});
