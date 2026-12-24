#!/usr/bin/env node
// Compare two loadtest JSON files. Exit 1 when a key metric got worse than the tolerance.
// Usage: node scripts/loadtest-compare.mjs <base.json> <new.json> [--tolerance 0.25]
import fs from 'node:fs';

// dir: 'lower' = smaller is better, 'higher' = bigger is better.
// floor: absolute slack so tiny values (1 ms vs 2 ms) do not fail on noise.
export const METRICS = [
  { metric: 'probeLatencyMs.p95', dir: 'lower', floor: 5 },
  { metric: 'probeLatencyMs.p99', dir: 'lower', floor: 10 },
  { metric: 'healthLatencyMs.p95', dir: 'lower', floor: 5 },
  { metric: 'healthLatencyMs.max', dir: 'lower', floor: 20 },
  { metric: 'throughputKiBps', dir: 'higher', floor: 0 },
  { metric: 'lostTicks', dir: 'lower', floor: 0 },
  { metric: 'engineProcess.rssMBMax', dir: 'lower', floor: 10 },
  { metric: 'engineProcess.cpuPercentMean', dir: 'lower', floor: 5 },
  { metric: 'browser.fpsMean', dir: 'higher', floor: 0 },
  { metric: 'browser.fpsP5', dir: 'higher', floor: 0 },
];

const get = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function compare(base, next, tolerance = 0.25) {
  const rows = [];
  for (const m of METRICS) {
    const a = get(base.results, m.metric);
    const b = get(next.results, m.metric);
    if (typeof a !== 'number' || typeof b !== 'number') {
      rows.push({ ...m, a, b, status: 'n/a' });
      continue;
    }
    let worse;
    if (m.dir === 'lower') worse = b > a * (1 + tolerance) + m.floor;
    else worse = b < a * (1 - tolerance) - m.floor;
    const delta = a === 0 ? (b === 0 ? 0 : Infinity) : (b - a) / a;
    rows.push({ ...m, a, b, delta, status: worse ? 'WORSE' : 'ok' });
  }
  // Hard failures independent of tolerance.
  const hard = [];
  if (next.results?.unexpectedDisconnect) hard.push('new run had an unexpected disconnect');
  if (typeof base.results?.sessionsOpened === 'number' && next.results?.sessionsOpened < base.results.sessionsOpened) {
    hard.push(`opened ${next.results.sessionsOpened} sessions, base opened ${base.results.sessionsOpened}`);
  }
  return { rows, hard, failed: rows.some((r) => r.status === 'WORSE') || hard.length > 0 };
}

function main() {
  const args = process.argv.slice(2);
  let tol = 0.25;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tolerance') tol = Number(args[++i]);
    else files.push(args[i]);
  }
  if (files.length !== 2 || !Number.isFinite(tol) || tol < 0) {
    console.error('usage: loadtest-compare.mjs <base.json> <new.json> [--tolerance 0.25]');
    process.exit(64);
  }
  const [base, next] = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  if (base.host?.platform !== next.host?.platform) {
    console.error(`warning: different platforms (${base.host?.platform} vs ${next.host?.platform}); comparison may be meaningless`);
  }
  for (const k of ['sessions', 'rateKb', 'duration', 'browser']) {
    if (base.params?.[k] !== next.params?.[k]) console.error(`warning: param ${k} differs (${base.params?.[k]} vs ${next.params?.[k]})`);
  }
  const { rows, hard, failed } = compare(base, next, tol);
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`${pad('metric', 32)}${pad('base', 12)}${pad('new', 12)}${pad('change', 10)}status`);
  for (const r of rows) {
    const ch = r.delta == null ? '-' : Number.isFinite(r.delta) ? `${(r.delta * 100).toFixed(0)}%` : 'new';
    console.log(`${pad(r.metric, 32)}${pad(r.a ?? '-', 12)}${pad(r.b ?? '-', 12)}${pad(ch, 10)}${r.status}`);
  }
  for (const h of hard) console.log(`FAIL: ${h}`);
  console.log(failed ? `\nResult: WORSE than tolerance ${tol * 100}%` : `\nResult: within tolerance ${tol * 100}%`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1]?.endsWith('loadtest-compare.mjs')) main();
