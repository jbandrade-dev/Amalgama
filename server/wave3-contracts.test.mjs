import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGitPushPolicy } from './git-guard-eval.mjs';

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
const ENGINE_EXE = path.join(REPO_ROOT, 'backend', 'canvas-engine.exe');

function isAppControlBlockedError(err) {
  return (
    err?.code === 'EPERM' ||
    err?.code === 'EACCES' ||
    err?.code === 'UNKNOWN' ||
    err?.errno === -4094
  );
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

test('GitProxy evaluateGitPushPolicy enforces protected branches, grants, force-push, and secret detection', () => {
  const now = 1_700_000_000_000;
  const baseCfg = {
    enabled: true,
    protectedBranches: ['main', 'release/*'],
    blockForcePush: true,
    blockSecretPatterns: true,
    grants: [
      { id: 'g_valid', branch: 'main', reason: 'hotfix', expiresAt: now + 60_000, used: false },
      { id: 'g_expired', branch: 'release/v1', reason: 'old', expiresAt: now - 1000, used: false },
    ],
  };

  // Protected branch with expired grant only -> blocked
  const dExp = evaluateGitPushPolicy(baseCfg, { branch: 'release/v1', forcePush: false }, now);
  assert.equal(dExp.allowed, false);
  assert.equal(dExp.rule, 'protected_branch_blocked');

  // Protected branch with active single-use grant -> allowed & consumed
  const dGrant = evaluateGitPushPolicy(baseCfg, { branch: 'main', forcePush: false }, now);
  assert.equal(dGrant.allowed, true);
  assert.equal(dGrant.rule, 'grant_consumed');
  assert.equal(dGrant.grantId, 'g_valid');

  // Second push using updatedConfig must be blocked because grant was consumed
  const dReused = evaluateGitPushPolicy(dGrant.updatedConfig, { branch: 'main', forcePush: false }, now + 1000);
  assert.equal(dReused.allowed, false);
  assert.equal(dReused.rule, 'protected_branch_blocked');

  // Force push -> blocked
  const dForce = evaluateGitPushPolicy(baseCfg, { branch: 'feat/ui', forcePush: true }, now);
  assert.equal(dForce.allowed, false);
  assert.equal(dForce.rule, 'force_push_blocked');

  // Secret leaks -> blocked with zero raw secret echo
  const secretSamples = [
    ['anthropic_key', 'sk-ant-api03-verysecretvalue99999'],
    ['github_token', 'ghp_1234567890abcdef1234567890abcdef1234'],
    ['private_key_header', '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA'],
  ];
  for (const [ruleName, rawSecret] of secretSamples) {
    const dec = evaluateGitPushPolicy(
      baseCfg,
      { branch: 'feat/clean', forcePush: false, diffSample: `+const x = "${rawSecret}";` },
      now
    );
    assert.equal(dec.allowed, false);
    assert.equal(dec.rule, `secret_leak_blocked:${ruleName}`);
    assert.equal(dec.reason.includes(rawSecret), false);
  }

  // Clean feature branch -> allowed
  const dOk = evaluateGitPushPolicy(baseCfg, { branch: 'feat/wave3', forcePush: false, diffSample: '+console.log(1);' }, now);
  assert.equal(dOk.allowed, true);
  assert.equal(dOk.rule, 'allow');
});

test('OpenBao mock KV v2 server health and secret resolution contract', async () => {
  const seenTokens = [];
  const srv = http.createServer((req, res) => {
    seenTokens.push(req.headers['x-vault-token'] || '');
    if (req.url === '/v1/sys/health') {
      res.statusCode = req.headers['x-vault-token'] === 'hvs.demo9999' ? 200 : 403;
      res.end('{}');
      return;
    }
    if (req.url === '/v1/secret/data/canvas/prod') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: { data: { DB_PASS: 'vault_resolved_secret_abc' } },
        })
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();

  try {
    const hRes = await fetch(`http://127.0.0.1:${port}/v1/sys/health`, {
      headers: { 'X-Vault-Token': 'hvs.demo9999' },
    });
    assert.equal(hRes.status, 200);

    const kvRes = await fetch(`http://127.0.0.1:${port}/v1/secret/data/canvas/prod`, {
      headers: { 'X-Vault-Token': 'hvs.demo9999' },
    });
    assert.equal(kvRes.status, 200);
    const kvJson = await kvRes.json();
    assert.equal(kvJson.data.data.DB_PASS, 'vault_resolved_secret_abc');
    assert.equal(seenTokens.every((t) => t === 'hvs.demo9999'), true);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('canvas-engine.exe live Wave 3 HTTP/Isolation/SessionLedger/Vault/GitGuard contracts', async (t) => {
  if (!fs.existsSync(ENGINE_EXE)) {
    t.skip('backend/canvas-engine.exe not built yet');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-wave3-'));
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
    assert.ok(boot?.token);

    const headers = {
      'Content-Type': 'application/json',
      'X-Session-Token': boot.token,
    };

    // Isolation
    const rtRes = await fetch(`${baseUrl}/api/isolation/runtimes`, { headers });
    assert.equal(rtRes.status, 200);
    const rtJson = await rtRes.json();
    assert.ok(rtJson.runtimes.length >= 5);

    const profRes = await fetch(`${baseUrl}/api/isolation/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Wave3 Audit', runtime: 'worktree-local', networkPolicy: 'loopback-only' }),
    });
    assert.equal(profRes.status, 200);

    // Session Ledger checkpoint & fork
    const cpRes = await fetch(`${baseUrl}/api/sessions/ledger/checkpoint`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Agent 1', label: 'Base CP', summary: 'Ready' }),
    });
    assert.equal(cpRes.status, 200);
    const { record } = await cpRes.json();
    const forkRes = await fetch(`${baseUrl}/api/sessions/ledger/${record.id}/fork`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ createWorktree: false }),
    });
    assert.equal(forkRes.status, 200);

    // Vault redaction
    const vRes = await fetch(`${baseUrl}/api/vault/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        enabled: true,
        address: 'http://127.0.0.1:8200',
        mountPath: 'secret',
        token: 'hvs.secretvalue8888',
        mappings: [],
      }),
    });
    assert.equal(vRes.status, 200);
    const vJson = await vRes.json();
    assert.equal(vJson.hasToken, true);
    assert.equal(vJson.token, 'hvs...8888');

    // GitGuard evaluate + approve
    const gBlocked = await fetch(`${baseUrl}/api/git/guard/evaluate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ branch: 'main', forcePush: false }),
    });
    assert.equal((await gBlocked.json()).allowed, false);

    const gApp = await fetch(`${baseUrl}/api/git/guard/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ branch: 'main', reason: 'test', ttlSec: 120 }),
    });
    assert.equal(gApp.status, 200);
  } finally {
    await stopEngine(proc);
    removeTempDir(tempDir);
  }
});
