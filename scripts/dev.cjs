const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const rootDir = path.resolve(__dirname, '..');
const backendDir = path.join(rootDir, 'backend');
const exePath = path.join(backendDir, 'canvas-engine.exe');

console.log('⚡ Compiling Go 1.26 ConPTY Engine...');
const buildRes = spawnSync('go', ['build', '-o', 'canvas-engine.exe', '.'], {
  cwd: backendDir,
  stdio: 'inherit',
});

if (buildRes.status !== 0 || !fs.existsSync(exePath)) {
  console.error('❌ Failed to compile Go backend.');
  process.exit(1);
}

console.log('🚀 Starting Go ConPTY Engine (127.0.0.1:4578) + Vite 8 Frontend (localhost:5173)...');

const goEngine = spawn(exePath, [], {
  cwd: rootDir,
  stdio: 'inherit',
  env: { ...process.env, PTY_HOST: '127.0.0.1', PTY_PORT: '4578', CANVAS_ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:5173' },
});

const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
const vite = spawn(process.execPath, [viteBin], {
  cwd: rootDir,
  stdio: 'inherit',
  env: process.env,
});

function cleanup() {
  try { goEngine.kill(); } catch {}
  try { vite.kill(); } catch {}
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
