// Supervises the Go engine: starts it on free ports with a random nonce, waits
// for its READY line, confirms the nonce on /api/health and restarts it when it
// dies. It does not depend on the `electron` module, so `node --test` can run it.
//
// Engine contract:
//   stdout: one line `CANVAS_ENGINE_READY port=<n> gatewayPort=<n>`
//   GET /api/health returns JSON with `nonce` equal to CANVAS_ENGINE_NONCE.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const readline = require('readline');

const READY_RE = /^CANVAS_ENGINE_READY port=(\d+) gatewayPort=(\d+)\s*$/;

const DEFAULTS = {
  readyTimeoutMs: 20000,
  healthTimeoutMs: 3000,
  backoffInitialMs: 1000,
  backoffMaxMs: 30000,
  // The backoff goes back to its start after the engine stayed up this long.
  stableMs: 60000,
  // Failures before READY in a row that make the supervisor give up.
  maxStartFailures: 5,
  killTimeoutMs: 5000,
};

// Ends the engine and the processes it started (gateway, terminals). On
// Windows child.kill() would leave them behind, so taskkill walks the tree.
function defaultKillTree(child, force) {
  if (process.platform === 'win32' && child.pid) {
    try {
      const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      k.on('error', () => {});
      return;
    } catch {}
  }
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch {}
}

function fetchHealth(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
        if (body.length > 65536) req.destroy(new Error('health body too large'));
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`health status ${res.statusCode}`));
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('health is not JSON'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('health timeout')));
    req.on('error', reject);
  });
}

/**
 * @param {object} opts
 * @param {string} opts.command engine executable
 * @param {string[]} [opts.args]
 * @param {string} [opts.cwd]
 * @param {object} [opts.env] extra environment for the engine
 * @param {(msg: string) => void} [opts.onFatal] called once when the supervisor gives up
 * @param {(msg: string) => void} [opts.log]
 * Timing options (see DEFAULTS) are injectable for tests.
 */
function createEngineSupervisor(opts) {
  const cfg = { ...DEFAULTS, ...opts };
  const log = cfg.log || (() => {});
  const killTree = cfg.killTree || defaultKillTree;
  const emitter = new EventEmitter();

  let child = null;
  let stopping = false;
  let fatal = false;
  let restartTimer = null;
  let stableTimer = null;
  let restartCount = 0; // restarts in a row, drives the backoff
  let startFailures = 0; // attempts in a row that never reached READY
  let current = null; // { port, gatewayPort } of the live engine
  let firstReady = null; // { resolve, reject } for start()
  let exitWaiters = [];

  function giveUp(message) {
    if (fatal) return;
    fatal = true;
    log(`fatal: ${message}`);
    if (cfg.onFatal) {
      try {
        cfg.onFatal(message);
      } catch {}
    }
    emitter.emit('fatal', new Error(message));
    if (firstReady) {
      firstReady.reject(new Error(message));
      firstReady = null;
    }
  }

  function scheduleRestart() {
    if (stopping || fatal) return;
    const delay = Math.min(cfg.backoffInitialMs * 2 ** restartCount, cfg.backoffMaxMs);
    restartCount += 1;
    log(`restarting engine in ${delay} ms`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      launch();
    }, delay);
  }

  function launch() {
    if (stopping || fatal) return;
    const nonce = crypto.randomBytes(16).toString('hex');
    let proc;
    try {
      proc = spawn(cfg.command, cfg.args || [], {
        cwd: cfg.cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(cfg.env || {}),
          PTY_PORT: '0',
          LLM_GATEWAY_PORT: '0',
          CANVAS_ENGINE_NONCE: nonce,
        },
      });
    } catch (err) {
      giveUp(`cannot start the engine: ${err.message}`);
      return;
    }
    child = proc;
    let ready = false;
    let settled = false; // READY handled (ok or failed) for this attempt
    let spawnFailed = false;

    const failAttempt = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      log(`engine start failed: ${reason}`);
      startFailures += 1;
      if (startFailures >= cfg.maxStartFailures) {
        giveUp(`the engine did not start after ${startFailures} attempts (${reason})`);
      }
      // Kill it; the exit handler schedules the retry.
      killTree(proc, false);
    };

    const readyTimer = setTimeout(() => failAttempt('no READY line in time'), cfg.readyTimeoutMs);

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const m = READY_RE.exec(line);
      if (!m || settled) {
        if (!m) log(`engine: ${line}`);
        return;
      }
      const port = Number(m[1]);
      const gatewayPort = Number(m[2]);
      settled = true;
      clearTimeout(readyTimer);
      fetchHealth(port, cfg.healthTimeoutMs).then(
        (health) => {
          if (child !== proc) return; // already replaced or stopped
          if (!health || health.nonce !== nonce) {
            settled = false;
            failAttempt('nonce mismatch on /api/health');
            return;
          }
          ready = true;
          startFailures = 0;
          current = { port, gatewayPort };
          stableTimer = setTimeout(() => {
            restartCount = 0;
          }, cfg.stableMs);
          log(`engine ready on port ${port}`);
          emitter.emit('ready', { port, gatewayPort });
          if (firstReady) {
            firstReady.resolve({ port, gatewayPort });
            firstReady = null;
          }
        },
        (err) => {
          if (child !== proc) return;
          settled = false;
          failAttempt(`health check failed: ${err.message}`);
        }
      );
    });
    proc.stderr.on('data', (d) => log(`engine stderr: ${String(d).trimEnd()}`));

    proc.on('error', (err) => {
      spawnFailed = true;
      clearTimeout(readyTimer);
      // No process exists, so no 'exit' event will come.
      if (child === proc && !proc.pid) child = null;
      giveUp(`cannot start the engine: ${err.message}`);
    });

    proc.on('exit', (code, signal) => {
      clearTimeout(readyTimer);
      clearTimeout(stableTimer);
      stableTimer = null;
      rl.close();
      if (child === proc) child = null;
      current = null;
      const waiters = exitWaiters;
      exitWaiters = [];
      waiters.forEach((w) => w());
      if (spawnFailed) return;
      if (!ready && !settled) {
        // Died before printing READY.
        settled = true;
        startFailures += 1;
        log(`engine exited before READY (code ${code}, signal ${signal})`);
        if (startFailures >= cfg.maxStartFailures) {
          giveUp(`the engine exited ${startFailures} times before starting (code ${code})`);
        }
      }
      emitter.emit('exit', { code, signal, expected: stopping });
      scheduleRestart();
    });
  }

  emitter.start = function start() {
    if (child || firstReady) return Promise.reject(new Error('already started'));
    stopping = false;
    fatal = false;
    return new Promise((resolve, reject) => {
      firstReady = { resolve, reject };
      launch();
    });
  };

  emitter.stop = function stop() {
    stopping = true;
    clearTimeout(restartTimer);
    restartTimer = null;
    clearTimeout(stableTimer);
    if (firstReady) {
      firstReady.reject(new Error('stopped'));
      firstReady = null;
    }
    const proc = child;
    if (!proc) return Promise.resolve();
    return new Promise((resolve) => {
      const forceTimer = setTimeout(() => killTree(proc, true), cfg.killTimeoutMs);
      exitWaiters.push(() => {
        clearTimeout(forceTimer);
        resolve();
      });
      killTree(proc, false);
    });
  };

  emitter.getCurrent = () => current;
  return emitter;
}

module.exports = { createEngineSupervisor, READY_RE, DEFAULTS };
