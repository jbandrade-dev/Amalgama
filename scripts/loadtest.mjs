#!/usr/bin/env node
// Load test for the Canvas Infinity engine: N PTY sessions emitting output at a
// target rate, plus latency probes, health sampling and engine RSS/CPU.
// Node 22 globals only (fetch, WebSocket). --browser needs Playwright to be resolvable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const HELP = `Usage: node scripts/loadtest.mjs [options]
  --base <url>       engine URL (default http://127.0.0.1:4578)
  --sessions <n>     load sessions (default 50)
  --rate-kb <n>      total target output in KiB/s across sessions (default 1024)
  --duration <s>     measurement window in seconds (default 30)
  --warmup <s>       seconds between starting generators and measuring (default 3)
  --probes <n>       latency probe sessions (default 3)
  --pid <pid>        engine PID: samples RSS/CPU/fds from /proc (Linux only)
  --browser          open the UI with Playwright and measure FPS during the window
  --gen-cmd <cmd>    shell command each session runs; placeholders {bytes} {ms}
  --out <file>       write the JSON result here
  --label <text>     free label stored in the result
Exit codes: 0 ok, 1 setup/runtime error, 2 unexpected disconnect or session exit.`;

function parseArgs(argv) {
  const o = {
    base: 'http://127.0.0.1:4578', sessions: 50, rateKb: 1024, duration: 30, warmup: 3,
    probes: 3, pid: 0, browser: false, genCmd: '', out: '', label: '',
  };
  const num = (k, v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`invalid value for ${k}: ${v}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '--base': o.base = next().replace(/\/+$/, ''); break;
      case '--sessions': o.sessions = num(a, next()); break;
      case '--rate-kb': o.rateKb = num(a, next()); break;
      case '--duration': o.duration = num(a, next()); break;
      case '--warmup': o.warmup = num(a, next()); break;
      case '--probes': o.probes = num(a, next()); break;
      case '--pid': o.pid = num(a, next()); break;
      case '--browser': o.browser = true; break;
      case '--gen-cmd': o.genCmd = next(); break;
      case '--out': o.out = next(); break;
      case '--label': o.label = next(); break;
      case '-h': case '--help': console.log(HELP); process.exit(0); break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  return {
    count: s.length, p50: r2(percentile(s, 50)), p95: r2(percentile(s, 95)),
    p99: r2(percentile(s, 99)), max: r2(s.length ? s[s.length - 1] : null),
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

// Default generator: a node one-liner that writes `{bytes}` bytes every `{ms}` ms,
// each tick starting with a ~S<seq>~ marker so gaps in the stream can be counted.
// It avoids double quotes inside so it survives bash, cmd and PowerShell.
const GEN_JS =
  "let n=0;const f=('x'.repeat(78)+'\\n').repeat(Math.ceil({bytes}/80));" +
  "setInterval(()=>process.stdout.write('~S'+(++n)+'~\\n'+f),{ms})";
export function buildGenCommand(template, bytesPerTick, tickMs) {
  const t = template || `node -e "${GEN_JS}"`;
  return t.replaceAll('{bytes}', String(Math.max(1, Math.round(bytesPerTick)))).replaceAll('{ms}', String(tickMs));
}

class Session {
  constructor(id, kind) {
    this.id = id; this.kind = kind;
    this.bytes = 0; this.msgs = 0; this.lastSeq = 0; this.gaps = 0; this.tail = '';
    this.incarnationId = ''; this.exited = false;
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  const errors = [];
  const sessions = new Map();
  const opened = [];
  let ws = null;
  let measuring = false;
  let closing = false;
  let unexpectedDisconnect = false;
  let closeInfo = null;
  const pendingReq = new Map();
  let reqN = 0;
  const probeWaiters = new Map(); // marker -> {t0, session}
  const probeLat = [];
  let probeSent = 0;
  let probeTimeouts = 0;
  const spawnLimitHits = { rate: 0, ceiling: 0 };
  let ceiling = null;
  const unexpectedExits = [];
  let totalBytesWindow = 0;
  let totalMsgsWindow = 0;
  const health = { lat: [], errors: 0, status429: 0, heap: [], goroutines: [], sessionsMax: 0, sessionsAfter: null };
  const proc = { rss: [], cpu: [], fds: [], available: false };
  let browserCtx = null;

  // --- token like the page does ---
  const bootRes = await fetch(`${o.base}/api/bootstrap`, {
    headers: { 'Sec-Fetch-Site': 'same-origin', Origin: o.base },
  });
  if (!bootRes.ok) throw new Error(`bootstrap failed (${bootRes.status})`);
  const boot = await bootRes.json();
  if (!boot.token) throw new Error('bootstrap gave no token (is CANVAS_UI_TOKEN set, or is the Origin not allowed?)');
  const token = boot.token;
  const engineOS = boot.system?.os || boot.system?.platform || null;

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }
  function request(obj, timeoutMs = 15000) {
    const requestId = `lt-${++reqN}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingReq.delete(requestId);
        resolve({ type: 'timeout' });
      }, timeoutMs);
      pendingReq.set(requestId, (m) => { clearTimeout(timer); resolve(m); });
      send({ ...obj, requestId });
    });
  }

  function onMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { return; }
    if (msg.requestId && pendingReq.has(msg.requestId) &&
        (msg.type === 'spawned' || msg.type === 'error' || msg.type === 'nack' || msg.type === 'ack')) {
      const cb = pendingReq.get(msg.requestId);
      pendingReq.delete(msg.requestId);
      cb(msg);
      return;
    }
    if (msg.type === 'output') {
      const s = sessions.get(msg.id);
      if (!s) return;
      const data = typeof msg.data === 'string' ? msg.data : '';
      if (measuring) { s.bytes += Buffer.byteLength(data); s.msgs++; totalBytesWindow += Buffer.byteLength(data); totalMsgsWindow++; }
      if (s.kind === 'load') {
        const buf = s.tail + data;
        const re = /~S(\d+)~/g;
        let m;
        while ((m = re.exec(buf))) {
          const seq = Number(m[1]);
          if (seq > s.lastSeq) {
            if (measuring && s.lastSeq > 0 && seq > s.lastSeq + 1) s.gaps += seq - s.lastSeq - 1;
            s.lastSeq = seq;
          }
        }
        s.tail = buf.slice(-16);
      } else if (probeWaiters.size) {
        for (const [marker, w] of probeWaiters) {
          if (w.session === s && data.includes(marker)) {
            probeLat.push(now() - w.t0);
            probeWaiters.delete(marker);
          }
        }
      }
    } else if (msg.type === 'exit') {
      const s = sessions.get(msg.id);
      if (s && !closing) { s.exited = true; unexpectedExits.push({ id: msg.id, exitCode: msg.exitCode }); }
    }
  }

  async function connect() {
    await new Promise((resolve, reject) => {
      const url = `${o.base.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}`;
      ws = new WebSocket(url);
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('websocket error while connecting'));
      ws.onmessage = (ev) => onMessage(ev.data);
      ws.onclose = (ev) => {
        closeInfo = { code: ev.code, reason: ev.reason || '' };
        if (!closing) unexpectedDisconnect = true;
      };
    });
  }

  async function openSession(kind) {
    const id = `loadtest-${process.pid}-${kind}-${opened.length + 1}`;
    for (let attempt = 0; attempt < 120; attempt++) {
      if (unexpectedDisconnect) return false;
      const res = await request({ type: 'spawn', id, shell: '', cwd: '', cols: 120, rows: 30 });
      if (res.type === 'spawned') {
        const s = new Session(id, kind);
        s.incarnationId = res.session?.incarnationId || '';
        sessions.set(id, s);
        opened.push(id);
        return true;
      }
      const err = String(res.error || res.reason || res.type);
      if (/too many terminal spawns/i.test(err)) { spawnLimitHits.rate++; await sleep(1100); continue; }
      const lim = /session limit reached \((\d+)\)/i.exec(err);
      if (lim) { spawnLimitHits.ceiling++; ceiling = Number(lim[1]); return false; }
      errors.push(`spawn ${id}: ${err}`);
      return false;
    }
    errors.push(`spawn ${id}: gave up after repeated rate limiting`);
    return false;
  }

  async function killAll() {
    closing = true;
    if (ws && ws.readyState === WebSocket.OPEN) {
      for (const id of opened) send({ type: 'kill', id });
      await sleep(500);
    } else if (opened.length) {
      // Connection lost: reconnect once just to kill what we opened.
      try {
        closing = false;
        await connect();
        closing = true;
        for (const id of opened) send({ type: 'kill', id });
        await sleep(500);
      } catch (e) { errors.push(`cleanup could not reconnect: ${e.message}`); }
    }
    try { ws?.close(); } catch { /* ignore */ }
  }

  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    await killAll();
    try { await browserCtx?.browser.close(); } catch { /* ignore */ }
  }
  let interrupted = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      if (interrupted) process.exit(130);
      interrupted = true;
      console.error(`\n${sig}: closing sessions...`);
      await cleanup();
      process.exit(130);
    });
  }

  // --- optional browser ---
  async function startBrowser() {
    let chromium;
    try {
      const require = createRequire(import.meta.url);
      ({ chromium } = require('playwright'));
    } catch (e) {
      throw new Error(`--browser needs Playwright (${e.message})`);
    }
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
    await page.goto(`${o.base}/`, { waitUntil: 'load' });
    await page.waitForTimeout(3000);
    await page.evaluate(() => {
      window.__ltDeltas = [];
      window.__ltRun = false;
      let last = performance.now();
      const tick = (t) => {
        if (window.__ltRun) window.__ltDeltas.push(t - last);
        last = t;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    browserCtx = { browser, page, pageErrors };
  }
  async function browserSet(run) {
    if (!browserCtx) return;
    await browserCtx.page.evaluate((r) => { if (r) window.__ltDeltas = []; window.__ltRun = r; }, run);
  }
  async function browserCollect() {
    if (!browserCtx) return null;
    const deltas = await browserCtx.page.evaluate(() => window.__ltDeltas);
    const nodeInfo = await browserCtx.page.evaluate(() => ({
      xtermRows: document.querySelectorAll('.xterm').length,
      heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
    }));
    const fps = deltas.filter((d) => d > 0).map((d) => 1000 / d).sort((a, b) => a - b);
    const mean = deltas.length ? 1000 / (deltas.reduce((a, b) => a + b, 0) / deltas.length) : null;
    const sortedDeltas = [...deltas].sort((a, b) => a - b);
    return {
      frames: deltas.length, fpsMean: r2(mean), fpsP5: r2(percentile(fps, 5)),
      frameMsP95: r2(percentile(sortedDeltas, 95)), frameMsMax: r2(sortedDeltas[sortedDeltas.length - 1] ?? null),
      xtermInstances: nodeInfo.xtermRows, pageHeapMB: nodeInfo.heapMB, pageErrors: browserCtx.pageErrors,
    };
  }

  // --- /proc sampling ---
  const clk = 100;
  let lastCpu = null;
  function sampleProc(dtSec) {
    if (!o.pid) return;
    try {
      const stat = fs.readFileSync(`/proc/${o.pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(f[11]) + Number(f[12]);
      const status = fs.readFileSync(`/proc/${o.pid}/status`, 'utf8');
      const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] || 0);
      proc.available = true;
      proc.rss.push(rssKb / 1024);
      if (lastCpu != null && dtSec > 0) proc.cpu.push(((ticks - lastCpu) / clk / dtSec) * 100);
      lastCpu = ticks;
      try { proc.fds.push(fs.readdirSync(`/proc/${o.pid}/fd`).length); } catch { /* ignore */ }
    } catch { /* process gone or no /proc */ }
  }

  let healthTimer = null;
  let healthBusy = false;
  let lastSample = now();
  async function sampleHealth() {
    if (healthBusy) return;
    healthBusy = true;
    const t0 = now();
    try {
      const res = await fetch(`${o.base}/api/health`);
      const dt = now() - t0;
      if (res.status === 429) health.status429++;
      else if (!res.ok) health.errors++;
      else {
        const j = await res.json();
        health.lat.push(dt);
        if (typeof j.heapAllocMB === 'number') health.heap.push(j.heapAllocMB);
        if (typeof j.goroutines === 'number') health.goroutines.push(j.goroutines);
        if (typeof j.sessions === 'number') health.sessionsMax = Math.max(health.sessionsMax, j.sessions);
      }
    } catch { health.errors++; }
    healthBusy = false;
    const t = now();
    sampleProc((t - lastSample) / 1000);
    lastSample = t;
  }

  let exitCode = 0;
  let results = null;
  try {
    await connect();
    if (o.browser) await startBrowser();

    // Phase 1: open sessions (idle shells).
    const tOpen = now();
    const probeSessions = [];
    for (let i = 0; i < o.probes; i++) {
      if (await openSession('probe')) probeSessions.push(sessions.get(opened[opened.length - 1]));
    }
    let loadOpened = 0;
    for (let i = 0; i < o.sessions; i++) {
      if (ceiling != null) break;
      if (await openSession('load')) loadOpened++; else if (ceiling != null || unexpectedDisconnect) break;
    }
    const openMs = now() - tOpen;
    if (loadOpened === 0 && o.sessions > 0) throw new Error(`no load session could be opened: ${errors.join('; ') || 'unknown'}`);

    // Phase 2: start generators on all load sessions at once.
    const loadSessions = [...sessions.values()].filter((s) => s.kind === 'load');
    const tickMs = 50;
    const perSessionBps = (o.rateKb * 1024) / Math.max(1, loadSessions.length);
    const bytesPerTick = (perSessionBps * tickMs) / 1000;
    const cmd = buildGenCommand(o.genCmd, bytesPerTick, tickMs);
    for (const s of loadSessions) send({ type: 'input', id: s.id, incarnationId: s.incarnationId, data: `${cmd}\r` });
    await sleep(o.warmup * 1000);

    // Phase 3: measure.
    lastSample = now();
    healthTimer = setInterval(sampleHealth, 1000);
    const probeTimer = setInterval(() => {
      for (const ps of probeSessions) {
        if (ps.exited) continue;
        const n = ++probeSent;
        const marker = `LTP${n}END`;
        probeWaiters.set(marker, { t0: now(), session: ps });
        send({ type: 'input', id: ps.id, incarnationId: ps.incarnationId, data: `printf '%s%s\\n' LTP ${n}END\r` });
        setTimeout(() => {
          if (probeWaiters.delete(marker)) probeTimeouts++;
        }, 5000);
      }
    }, 500);
    await browserSet(true);
    measuring = true;
    const tMeasure = now();
    await sleep(o.duration * 1000);
    measuring = false;
    const measureSec = (now() - tMeasure) / 1000;
    await browserSet(false);
    clearInterval(probeTimer);
    clearInterval(healthTimer);
    const browserRes = await browserCollect();
    await sleep(5200); // let pending probes resolve or time out
    await sampleHealth();
    const sessionsBeforeCleanup = health.sessionsMax;

    const received = totalBytesWindow / 1024 / measureSec;
    const gaps = loadSessions.reduce((a, s) => a + s.gaps, 0);
    results = {
      sessionsRequested: o.sessions,
      sessionsOpened: loadOpened,
      probesOpened: probeSessions.length,
      sessionCeiling: ceiling,
      spawnRateLimitHits: spawnLimitHits.rate,
      openPhaseSec: r2(openMs / 1000),
      targetKiBps: o.rateKb,
      measuredSec: r2(measureSec),
      throughputKiBps: r2(received),
      throughputRatio: r2(received / o.rateKb),
      wsMessagesPerSec: r2(totalMsgsWindow / measureSec),
      lostTicks: gaps,
      unexpectedDisconnect,
      closeInfo,
      unexpectedExits: unexpectedExits.length,
      probeLatencyMs: { ...stats(probeLat), sent: probeSent, timeouts: probeTimeouts },
      healthLatencyMs: { ...stats(health.lat), errors: health.errors, http429: health.status429 },
      engineReportedHeapMB: { max: r2(Math.max(0, ...health.heap)), goroutinesMax: Math.max(0, ...health.goroutines) },
      engineProcess: proc.available ? {
        rssMBMax: r2(Math.max(...proc.rss)), rssMBMean: r2(proc.rss.reduce((a, b) => a + b, 0) / proc.rss.length),
        cpuPercentMean: r2(proc.cpu.length ? proc.cpu.reduce((a, b) => a + b, 0) / proc.cpu.length : null),
        cpuPercentMax: r2(proc.cpu.length ? Math.max(...proc.cpu) : null),
        fdsMax: proc.fds.length ? Math.max(...proc.fds) : null,
      } : null,
      browser: browserRes,
      engineSessionsSeen: sessionsBeforeCleanup,
      errors,
    };
    if (unexpectedDisconnect || unexpectedExits.length) exitCode = 2;
  } catch (e) {
    errors.push(String(e.message || e));
    console.error(`loadtest error: ${e.message || e}`);
    exitCode = 1;
  } finally {
    clearInterval(healthTimer);
    await cleanup();
    // Verify cleanup through /api/health.
    try {
      const j = await (await fetch(`${o.base}/api/health`)).json();
      health.sessionsAfter = j.sessions;
    } catch { /* ignore */ }
  }

  const report = {
    label: o.label,
    date: startedAt.toISOString(),
    host: { platform: `${os.platform()}-${os.arch()}`, cpus: os.cpus().length, node: process.version, engineOS },
    params: {
      sessions: o.sessions, rateKb: o.rateKb, duration: o.duration, warmup: o.warmup, probes: o.probes,
      browser: o.browser, pid: o.pid || null, base: o.base, genCmd: o.genCmd || 'default',
    },
    results: results ? { ...results, sessionsAfterCleanup: health.sessionsAfter } : { errors },
  };
  const text = JSON.stringify(report, null, 2);
  if (o.out) {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    fs.writeFileSync(o.out, text + '\n');
  }
  console.log(text);
  if (results && health.sessionsAfter != null && health.sessionsAfter > 0) {
    console.error(`warning: engine still reports ${health.sessionsAfter} session(s) after cleanup`);
  }
  process.exit(exitCode);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('loadtest.mjs')) {
  main().catch((e) => { console.error(e.message || e); process.exit(1); });
}
