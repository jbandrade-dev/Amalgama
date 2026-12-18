const { spawn, spawnSync } = require('child_process');
const path = require('path');
const http = require('http');
const os = require('os');

const rootDir = path.resolve(__dirname, '..');
const backendDir = path.join(rootDir, 'backend');
// Same dev profile as electron/main.cjs: never touch the installed app's data.
const devDataDir =
  process.env.CANVAS_DATA_DIR ||
  path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'CanvasInfinity-dev');
const exePath = path.join(backendDir, 'canvas-engine.exe');

console.log('⚡ Compiling Go 1.26 ConPTY Engine...');
const buildRes = spawnSync('go', ['build', '-o', 'canvas-engine.exe', '.'], {
  cwd: backendDir,
  stdio: 'inherit',
});

if (buildRes.status !== 0) {
  console.error('❌ Failed to compile Go backend.');
  process.exit(1);
}

const goEngine = spawn(exePath, [], {
  cwd: rootDir,
  stdio: 'inherit',
  env: { ...process.env, PTY_HOST: '127.0.0.1', PTY_PORT: '4578', CANVAS_DATA_DIR: devDataDir, CANVAS_ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:5173' },
});

const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
const vite = spawn(process.execPath, [viteBin], {
  cwd: rootDir,
  stdio: 'inherit',
  env: process.env,
});

let electronProcess = null;

function waitForVite(callback) {
  const check = () => {
    const req = http.get('http://localhost:5173', () => callback());
    req.on('error', () => setTimeout(check, 350));
    req.setTimeout(800, () => {
      req.destroy();
      setTimeout(check, 350);
    });
  };
  check();
}

waitForVite(() => {
  console.log('⚡ Launching Electron Desktop Shell...');
  const electronCli = path.join(rootDir, 'node_modules', 'electron', 'cli.js');
  electronProcess = spawn(process.execPath, [electronCli, '.'], {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'development',
      VITE_DEV_SERVER_URL: 'http://localhost:5173',
    },
  });

  electronProcess.on('exit', cleanup);
});

function cleanup() {
  try { if (electronProcess) electronProcess.kill(); } catch {}
  try { goEngine.kill(); } catch {}
  try { vite.kill(); } catch {}
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
