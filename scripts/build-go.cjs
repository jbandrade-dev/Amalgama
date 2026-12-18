// Builds the Go engine, injecting version (package.json) and short git commit.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const backendDir = path.join(rootDir, 'backend');
const { version } = require(path.join(rootDir, 'package.json'));

let commit = 'unknown';
const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: rootDir, encoding: 'utf8' });
if (git.status === 0 && git.stdout.trim()) commit = git.stdout.trim();

// Embed the built frontend (go:embed in backend/webembed.go) when dist/ exists.
// The folder is emptied first; .placeholder stays so a plain `go build` works.
const distDir = path.join(rootDir, 'dist');
const embedDir = path.join(backendDir, 'webdist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  fs.mkdirSync(embedDir, { recursive: true });
  for (const name of fs.readdirSync(embedDir)) {
    if (name !== '.placeholder') fs.rmSync(path.join(embedDir, name), { recursive: true, force: true });
  }
  fs.cpSync(distDir, embedDir, { recursive: true });
  console.log('build-go: embedded dist/ into backend/webdist/');
}

const out = process.argv[2] || 'canvas-engine.exe';
const ldflags = `-X main.version=${version} -X main.commit=${commit}`;
const res = spawnSync('go', ['build', '-trimpath', '-ldflags', ldflags, '-o', out, '.'], { cwd: backendDir, stdio: 'inherit' });
process.exit(res.status === null ? 1 : res.status);
