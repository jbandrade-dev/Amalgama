import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
    // On Windows kill() ends only the engine; its children (ACP adapter,
    // shells) keep the temp dir as cwd and rmSync fails with EBUSY.
    // taskkill /T ends the whole tree.
    if (process.platform === 'win32' && proc.pid) {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill();
    }
  });
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const STDIO_SCRIPT = path.join(REPO_ROOT, 'server', 'canvas-mcp-stdio.mjs');
const ENGINE_EXE = path.join(REPO_ROOT, 'backend', 'canvas-engine.exe');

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

function sendLineAndWaitResponse(child, payloadStr) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for stdio response. Buffer: ${buffer}`));
    }, 5000);

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        cleanup();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(new Error(`Invalid JSON from stdio bridge: ${line} (${err.message})`));
        }
      }
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      child.off('error', onError);
    };

    child.stdout.on('data', onData);
    child.on('error', onError);
    child.stdin.write(payloadStr + '\n');
  });
}

test('canvas-mcp-stdio forwards JSON-RPC requests with Bearer auth and handles parse errors', async () => {
  const seenAuth = [];
  const mockServer = http.createServer(async (req, res) => {
    if (req.url === '/mcp' && req.method === 'POST') {
      seenAuth.push(req.headers.authorization || '');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.setHeader('Content-Type', 'application/json');
      if (body.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-mcp' } },
          })
        );
        return;
      }
      if (body.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'canvas_list_boards' }] },
          })
        );
        return;
      }
      if (body.method === 'tools/call') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `called:${body.params?.name}` }] },
          })
        );
        return;
      }
    }
    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const child = spawn(process.execPath, [STDIO_SCRIPT], {
    env: {
      ...process.env,
      CANVAS_MCP_URL: `http://127.0.0.1:${port}/mcp`,
      CANVAS_SESSION_TOKEN: 'test-stdio-token-123',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const initRes = await sendLineAndWaitResponse(
      child,
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    );
    assert.equal(initRes.result.protocolVersion, '2025-03-26');

    const listRes = await sendLineAndWaitResponse(
      child,
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    );
    assert.equal(listRes.result.tools[0].name, 'canvas_list_boards');

    const callRes = await sendLineAndWaitResponse(
      child,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'canvas_list_boards', arguments: {} },
      })
    );
    assert.equal(callRes.result.content[0].text, 'called:canvas_list_boards');

    const parseErrRes = await sendLineAndWaitResponse(child, '{not-valid-json');
    assert.equal(parseErrRes.error.code, -32700);

    assert.equal(seenAuth.length, 3);
    for (const h of seenAuth) {
      assert.equal(h, 'Bearer test-stdio-token-123');
    }
  } finally {
    child.kill();
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

function isAppControlBlockedError(err) {
  return (
    err?.code === 'EPERM' ||
    err?.code === 'EACCES' ||
    err?.code === 'UNKNOWN' ||
    err?.errno === -4094
  );
}

test('canvas-engine.exe live Wave 2 HTTP/MCP/ACP/Browser/WorkspaceFile contracts', async (t) => {
  if (!fs.existsSync(ENGINE_EXE)) {
    t.skip('backend/canvas-engine.exe not built yet');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-wave2-'));
  const port = await getFreePort();
  const llmPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Write a self-contained mock ACP adapter script inside tempDir
  const mockAcpPath = path.join(tempDir, 'mock-acp.mjs');
  fs.writeFileSync(
    mockAcpPath,
    `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let pendingPromptId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'remote_mock_1' } }) + '\\n');
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'remote_mock_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Inspecting project...' } } }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 777,
      method: 'session/request_permission',
      params: {
        sessionId: 'remote_mock_1',
        toolCall: { title: 'Run verification test', toolName: 'bash', rawInput: { command: 'echo ok' } },
        options: [
          { optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
        ]
      }
    }) + '\\n');
    return;
  }
  if (msg.id === 777 && msg.result) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`,
    'utf8'
  );

  // Local loopback mock page for Agent Browser snapshot test
  const mockPageSrv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<html><head><title>Wave2 Loopback Target</title></head><body><a href="/home">Home</a><button>Deploy</button></body></html>');
  });
  await new Promise((resolve) => mockPageSrv.listen(0, '127.0.0.1', resolve));
  const mockPagePort = mockPageSrv.address().port;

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
    await new Promise((resolve) => mockPageSrv.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (isAppControlBlockedError(err)) {
      t.skip(`Windows App Control blocked spawning canvas-engine.exe (${err.code}/${err.errno})`);
      return;
    }
    throw err;
  }

  let spawnBlocked = false;
  proc.on('error', (err) => {
    if (isAppControlBlockedError(err)) {
      spawnBlocked = true;
    }
  });

  try {
    // Wait until /api/bootstrap responds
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

    const headers = {
      'Content-Type': 'application/json',
      'X-Session-Token': boot.token,
    };

    // 1. /api/mcp/config -> 9 tools
    const cfgRes = await fetch(`${baseUrl}/api/mcp/config`, { headers });
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.tools.length, 9);

    // 2. POST /mcp initialize, tools/list, create codeNode + diagramNode, deny terminalNode, propose plan
    const callMcp = async (method, params, id) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${boot.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    const mcpInit = await callMcp('initialize', {}, 1);
    assert.equal(mcpInit.result.protocolVersion, '2025-03-26');

    const mcpTools = await callMcp('tools/list', {}, 2);
    assert.equal(mcpTools.result.tools.length, 9);

    const createCode = await callMcp(
      'tools/call',
      { name: 'canvas_create_card', arguments: { type: 'codeNode', title: 'Sample', code: 'const x = 1;' } },
      3
    );
    assert.notEqual(createCode.result.isError, true);

    const createDiag = await callMcp(
      'tools/call',
      { name: 'canvas_create_card', arguments: { type: 'diagramNode', title: 'Flow' } },
      4
    );
    assert.notEqual(createDiag.result.isError, true);

    const denyTerm = await callMcp(
      'tools/call',
      { name: 'canvas_create_card', arguments: { type: 'terminalNode', title: 'Shell' } },
      5
    );
    assert.equal(denyTerm.result.isError, true);

    const proposePlan = await callMcp(
      'tools/call',
      {
        name: 'canvas_propose_plan',
        arguments: { title: 'Wave 2 Verify Plan', sections: [{ title: 'Goal', content: 'Verify contracts' }] },
      },
      6
    );
    assert.equal(proposePlan.result.structuredContent.plan.revision, 1);

    // 3. ACP adapters + mock ACP lifecycle (prompt -> permission -> stale guard -> approve -> complete -> delete)
    const adaptersRes = await fetch(`${baseUrl}/api/acp/adapters`, { headers });
    assert.equal(adaptersRes.status, 200);
    const adaptersJson = await adaptersRes.json();
    assert.ok(adaptersJson.adapters.length >= 4);

    const startAcpRes = await fetch(`${baseUrl}/api/acp/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        adapterId: 'mock-acp',
        command: process.execPath,
        args: [mockAcpPath],
        cwd: tempDir,
        attachCanvasMcp: true,
      }),
    });
    assert.equal(startAcpRes.status, 200);
    const { session: acpSess } = await startAcpRes.json();
    assert.equal(acpSess.remoteSessionId, 'remote_mock_1');

    const promptRes = await fetch(`${baseUrl}/api/acp/sessions/${acpSess.id}/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'Run test suite' }),
    });
    assert.equal(promptRes.status, 200);

    // Poll until pendingPermission appears
    let permissionId = '';
    for (let i = 0; i < 30; i++) {
      const listRes = await fetch(`${baseUrl}/api/acp/sessions`, { headers });
      const { sessions } = await listRes.json();
      const found = sessions.find((s) => s.id === acpSess.id);
      if (found?.pendingPermission?.permissionId) {
        permissionId = found.pendingPermission.permissionId;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(permissionId, 'Expected ACP pendingPermission');

    const stalePermRes = await fetch(`${baseUrl}/api/acp/sessions/${acpSess.id}/permission`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ permissionId: 'perm_wrong', optionId: 'allow_once', approved: true }),
    });
    assert.equal(stalePermRes.status, 409);

    const approvePermRes = await fetch(`${baseUrl}/api/acp/sessions/${acpSess.id}/permission`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ permissionId, optionId: 'allow_once', approved: true }),
    });
    assert.equal(approvePermRes.status, 200);

    // Wait for turn completion -> RESTING
    let finalState = '';
    for (let i = 0; i < 30; i++) {
      const listRes = await fetch(`${baseUrl}/api/acp/sessions`, { headers });
      const { sessions } = await listRes.json();
      const found = sessions.find((s) => s.id === acpSess.id);
      if (found?.state === 'RESTING') {
        finalState = found.state;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(finalState, 'RESTING');

    const delAcpRes = await fetch(`${baseUrl}/api/acp/sessions/${acpSess.id}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delAcpRes.status, 200);

    // 4. Agent Browser loopback policy & snapshot
    const brStatusRes = await fetch(`${baseUrl}/api/browser/status`, { headers });
    assert.equal(brStatusRes.status, 200);
    const brStatus = await brStatusRes.json();
    assert.equal(brStatus.loopbackOnly, true);

    const brBlockedRes = await fetch(`${baseUrl}/api/browser/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'http', action: 'snapshot', url: 'https://example.com' }),
    });
    assert.equal(brBlockedRes.status, 400);

    const brOkRes = await fetch(`${baseUrl}/api/browser/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'http', action: 'snapshot', url: `http://127.0.0.1:${mockPagePort}` }),
    });
    assert.equal(brOkRes.status, 200);
    const brOk = await brOkRes.json();
    assert.equal(brOk.title, 'Wave2 Loopback Target');
    assert.equal(brOk.elements.length, 2);

    // 5. Workspace File API + traversal/secret rejection
    const putFile = await fetch(`${baseUrl}/api/fs/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ path: 'notes/demo.ts', content: 'export const wave = 2;\n' }),
    });
    assert.equal(putFile.status, 200);

    const getFile = await fetch(`${baseUrl}/api/fs/file?path=${encodeURIComponent('notes/demo.ts')}`, {
      headers,
    });
    assert.equal(getFile.status, 200);
    const filePayload = await getFile.json();
    assert.equal(filePayload.content, 'export const wave = 2;\n');

    const travRes = await fetch(`${baseUrl}/api/fs/file?path=${encodeURIComponent('../escape.txt')}`, {
      headers,
    });
    assert.equal(travRes.status, 400);

    const envRes = await fetch(`${baseUrl}/api/fs/file?path=${encodeURIComponent('.env')}`, { headers });
    assert.equal(envRes.status, 400);
  } finally {
    await stopEngine(proc);
    await new Promise((resolve) => mockPageSrv.close(resolve));
    removeTempDir(tempDir);
  }
});
