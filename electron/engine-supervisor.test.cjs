// Tests the supervisor against a fake engine (a Node script), no Go needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEngineSupervisor } = require('./engine-supervisor.cjs');

const FAKE = `
const http = require('http');
const mode = process.env.FAKE_MODE || 'ok';
const nonce = mode === 'badnonce' ? 'wrong' : process.env.CANVAS_ENGINE_NONCE;
if (process.env.FAKE_LOG) require('fs').appendFileSync(process.env.FAKE_LOG, process.env.PTY_PORT + ' ' + process.env.LLM_GATEWAY_PORT + '\\n');
if (mode === 'noready') { setInterval(() => {}, 1000); return; }
const srv = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ status: 'ok', nonce }));
});
srv.listen(0, '127.0.0.1', () => {
  console.log('some log line');
  console.log('CANVAS_ENGINE_READY port=' + srv.address().port + ' gatewayPort=4999');
  if (mode === 'crashafter') setTimeout(() => process.exit(3), 100);
});
process.on('SIGTERM', () => process.exit(0));
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-test-'));
const fakePath = path.join(dir, 'fake-engine.cjs');
fs.writeFileSync(fakePath, FAKE);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function make(mode, extra = {}) {
  return createEngineSupervisor({
    command: process.execPath,
    args: [fakePath],
    env: { FAKE_MODE: mode },
    readyTimeoutMs: 500,
    backoffInitialMs: 20,
    backoffMaxMs: 80,
    stableMs: 60000,
    killTimeoutMs: 1000,
    ...extra,
  });
}

test('start resolves with ports, asks for port 0 and stop waits for exit', async () => {
  const logFile = path.join(dir, 'ports.log');
  const sup = make('ok', { env: { FAKE_MODE: 'ok', FAKE_LOG: logFile } });
  const events = [];
  sup.on('ready', (e) => events.push(e));
  const info = await sup.start();
  assert.ok(info.port > 0);
  assert.equal(info.gatewayPort, 4999);
  assert.deepEqual(events, [info]);
  assert.deepEqual(sup.getCurrent(), info);
  assert.equal(fs.readFileSync(logFile, 'utf8').trim(), '0 0');
  const exited = new Promise((r) => sup.once('exit', r));
  await sup.stop();
  const ev = await exited;
  assert.equal(ev.expected, true);
  assert.equal(sup.getCurrent(), null);
});

test('wrong nonce is rejected and ends in fatal', async () => {
  let msg = '';
  const sup = make('badnonce', { maxStartFailures: 2, onFatal: (m) => (msg = m) });
  await assert.rejects(sup.start(), /nonce/);
  await sup.stop();
  assert.match(msg, /nonce/);
});

test('READY timeout ends in fatal', async () => {
  let msg = '';
  const sup = make('noready', { readyTimeoutMs: 150, maxStartFailures: 2, onFatal: (m) => (msg = m) });
  await assert.rejects(sup.start(), /READY/);
  await sup.stop();
  assert.ok(msg);
});

test('missing executable is fatal at once', async () => {
  let called = 0;
  const sup = createEngineSupervisor({ command: path.join(dir, 'nope.exe'), onFatal: () => called++ });
  await assert.rejects(sup.start(), /cannot start/);
  await sup.stop();
  assert.equal(called, 1);
});

test('restarts after a crash with growing backoff', async () => {
  const sup = make('crashafter');
  const readies = [];
  const exitTimes = [];
  sup.on('ready', () => readies.push(Date.now()));
  sup.on('exit', () => exitTimes.push(Date.now()));
  await sup.start();
  await new Promise((resolve) => {
    sup.on('ready', () => readies.length >= 3 && resolve());
  });
  await sup.stop();
  assert.ok(readies.length >= 3);
  // Gap between exit and next ready: 1st >= 20 ms, 2nd >= 40 ms.
  assert.ok(readies[1] - exitTimes[0] >= 15);
  assert.ok(readies[2] - exitTimes[1] >= 35);
});

test('stop during backoff cancels the restart', async () => {
  const sup = make('crashafter', { backoffInitialMs: 300 });
  await sup.start();
  await new Promise((r) => sup.once('exit', r));
  let readyAgain = false;
  sup.on('ready', () => (readyAgain = true));
  await sup.stop();
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(readyAgain, false);
});
