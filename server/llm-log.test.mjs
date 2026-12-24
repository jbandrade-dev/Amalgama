import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redact } from './llm-log.mjs';

function capture() {
  const chunks = [];
  return { chunks, stream: { write: (s) => chunks.push(s) } };
}

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

test('writes one JSON line with base fields and extra fields', () => {
  const cap = capture();
  const log = createLogger({ stream: cap.stream, now: fixedNow });
  log.info('request', { requestId: 'abc-123', status: 200 });
  assert.equal(cap.chunks.length, 1);
  assert.ok(cap.chunks[0].endsWith('\n'));
  assert.equal(cap.chunks[0].indexOf('\n'), cap.chunks[0].length - 1);
  const obj = JSON.parse(cap.chunks[0]);
  assert.equal(obj.time, '2026-01-02T03:04:05.000Z');
  assert.equal(obj.level, 'INFO');
  assert.equal(obj.msg, 'request');
  assert.equal(obj.component, 'llm-gateway');
  assert.equal(obj.requestId, 'abc-123');
  assert.equal(obj.status, 200);
});

test('warn and error set their levels', () => {
  const cap = capture();
  const log = createLogger({ stream: cap.stream, now: fixedNow });
  log.warn('w');
  log.error('e');
  assert.equal(JSON.parse(cap.chunks[0]).level, 'WARN');
  assert.equal(JSON.parse(cap.chunks[1]).level, 'ERROR');
});

test('reserved base keys cannot be overwritten by fields', () => {
  const cap = capture();
  const log = createLogger({ stream: cap.stream, now: fixedNow });
  log.info('real', { msg: 'fake', level: 'X', component: 'other' });
  const obj = JSON.parse(cap.chunks[0]);
  assert.equal(obj.msg, 'real');
  assert.equal(obj.level, 'INFO');
  assert.equal(obj.component, 'llm-gateway');
});

test('redacts sensitive keys at top level and nested', () => {
  const cap = capture();
  const log = createLogger({ stream: cap.stream, now: fixedNow });
  log.info('x', {
    authorization: 'Bearer s3cret',
    apiKey: 'k1',
    api_key: 'k2',
    'x-api-key': 'k3',
    token: 't',
    secret: 's',
    password: 'p',
    cookie: 'c',
    nested: { password: 'deep', list: [{ Token: 'arr' }], ok: 'visible' },
  });
  const raw = cap.chunks[0];
  for (const leaked of ['s3cret', 'k1', 'k2', 'k3', '"t"', '"s"', '"p"', '"c"', 'deep', 'arr']) {
    assert.ok(!raw.includes(leaked), `leaked ${leaked}`);
  }
  const obj = JSON.parse(raw);
  assert.equal(obj.authorization, '[redacted]');
  assert.equal(obj.nested.password, '[redacted]');
  assert.equal(obj.nested.list[0].Token, '[redacted]');
  assert.equal(obj.nested.ok, 'visible');
});

test('redact drops subtrees beyond depth 4 instead of leaking them', () => {
  const deep = { a: { b: { c: { d: { e: { secretValue: 'hidden', name: 'n' } } } } } };
  const out = redact(deep);
  assert.equal(JSON.stringify(out).includes('hidden'), false);
  assert.equal(out.a.b.c.d.e, '[truncated]');
});

test('does not throw on circular references', () => {
  const cap = capture();
  const log = createLogger({ stream: cap.stream, now: fixedNow });
  const a = { x: 1, token: 'zzz' };
  a.self = a;
  assert.doesNotThrow(() => log.error('circular', { a }));
  assert.equal(cap.chunks.length, 1);
  const obj = JSON.parse(cap.chunks[0]);
  assert.equal(obj.a.x, 1);
  assert.equal(obj.a.token, '[redacted]');
});

test('serializes bigint and turns errors into name and message', () => {
  const cap = capture();
  const log = createLogger({ stream: cap.stream, now: fixedNow });
  log.info('mixed', { big: 10n, err: new Error('boom') });
  const obj = JSON.parse(cap.chunks[0]);
  assert.equal(obj.big, '10');
  assert.equal(obj.err.message, 'boom');
});

test('one line per call, never throws when the stream fails', () => {
  const cap = capture();
  const log = createLogger({ stream: cap.stream, now: fixedNow });
  log.info('a');
  log.warn('b', { n: 1 });
  log.error('c', { m: 'multi\nline' });
  assert.equal(cap.chunks.length, 3);
  for (const c of cap.chunks) {
    assert.equal(c.split('\n').length, 2);
    JSON.parse(c);
  }

  const broken = createLogger({
    stream: {
      write() {
        throw new Error('closed');
      },
    },
    now: fixedNow,
  });
  assert.doesNotThrow(() => broken.info('x'));
  const badClock = createLogger({ stream: cap.stream, now: () => { throw new Error('clock'); } });
  assert.doesNotThrow(() => badClock.info('y'));
});
