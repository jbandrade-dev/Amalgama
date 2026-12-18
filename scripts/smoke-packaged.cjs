// Smoke test of the packaged engine: starts resources/engine/canvas-engine.exe
// straight from the electron-builder output (npm run pack:win), on free ports
// and a temporary data dir, waits for READY and checks /api/health and `/`.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const rootDir = path.resolve(__dirname, '..');
const resources = path.join(rootDir, 'dist-electron', 'win-unpacked', 'resources');
const exe = path.join(resources, 'engine', 'canvas-engine.exe');
const gatewayScript = path.join(resources, 'server', 'llm-gateway.mjs');

function fail(msg) {
  console.error(`smoke-packaged: FAIL: ${msg}`);
  process.exitCode = 1;
}

async function get(port, p) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(5000) });
  return { status: res.status, type: res.headers.get('content-type') || '', body: await res.text() };
}

async function main() {
  for (const f of [exe, gatewayScript]) {
    if (!fs.existsSync(f)) return fail(`missing ${f}`);
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-smoke-'));
  const nonce = crypto.randomBytes(16).toString('hex');
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      PTY_HOST: '127.0.0.1',
      PTY_PORT: '0',
      LLM_GATEWAY_PORT: '0',
      CANVAS_DATA_DIR: dataDir,
      CANVAS_ENGINE_NONCE: nonce,
      CANVAS_NODE_PATH: process.execPath,
      CANVAS_GATEWAY_SCRIPT: gatewayScript,
    },
  });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no READY line in 20 s')), 20000);
      child.on('error', reject);
      exited.then((code) => reject(new Error(`engine exited early (code ${code})`)));
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        console.log(`engine: ${line}`);
        const m = /^CANVAS_ENGINE_READY port=(\d+) gatewayPort=(\d+)\s*$/.exec(line);
        if (m) {
          clearTimeout(timer);
          resolve({ port: Number(m[1]), gatewayPort: Number(m[2]) });
        }
      });
    });
    const health = await get(ready.port, '/api/health');
    if (health.status !== 200) throw new Error(`/api/health status ${health.status}`);
    if (JSON.parse(health.body).nonce !== nonce) throw new Error('nonce mismatch on /api/health');
    const index = await get(ready.port, '/');
    if (index.status !== 200 || !/text\/html/i.test(index.type) || !/<html/i.test(index.body)) {
      throw new Error(`/ did not return HTML (status ${index.status}, ${index.type})`);
    }
    console.log(`smoke-packaged: OK (port ${ready.port})`);
  } catch (err) {
    fail(err.message);
  } finally {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
}

main();
