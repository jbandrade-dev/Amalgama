import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LLMConfigStore, CONFIG_FILENAME, sealSecret, openSecret } from './llm-config.mjs';

// Same vector as backend/secretbox_test.go: key 0x00..0x1f, nonce 0xa0..0xab.
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const NONCE = Buffer.from(Array.from({ length: 12 }, (_, i) => 0xa0 + i));
const VECTOR = 'enc:v1:oKGio6Slpqeoqaqrkn0PWWi9Y9MXAKriNUkJt0KVFHPnEpKBMDVsNCLT';
const VALUE = 'test-value-123';

function withEnv(key, fn) {
  const prev = process.env.LLM_CONFIG_KEY;
  if (key) process.env.LLM_CONFIG_KEY = key.toString('base64');
  else delete process.env.LLM_CONFIG_KEY;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.LLM_CONFIG_KEY;
    else process.env.LLM_CONFIG_KEY = prev;
  }
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llm-crypto-'));

test('interop vector matches the Go side', () => {
  assert.equal(sealSecret(VALUE, KEY, NONCE), VECTOR);
  assert.deepEqual(openSecret(VECTOR, KEY), { plain: VALUE, wasPlain: false });
});

test('plain value passes through as wasPlain', () => {
  assert.deepEqual(openSecret(VALUE, KEY), { plain: VALUE, wasPlain: true });
});

test('tampered value gives a clear error', () => {
  const bad = VECTOR.slice(0, -4) + 'AAAA';
  assert.throws(() => openSecret(bad, KEY), /cannot be decrypted/);
  assert.throws(() => openSecret('enc:v1:AAAA', KEY), /truncated/);
  assert.throws(() => openSecret(VECTOR, null), /no master key/);
});

test('store encrypts at rest and reads back', () => {
  const dir = tmp();
  withEnv(KEY, () => {
    const s = new LLMConfigStore(dir);
    s.upsertProvider({ id: 'p1', name: 'P1', type: 'openai', apiKey: VALUE }, true);
    const onDisk = fs.readFileSync(path.join(dir, CONFIG_FILENAME), 'utf8');
    assert.ok(!onDisk.includes(VALUE));
    assert.ok(onDisk.includes('enc:v1:'));
    assert.equal(new LLMConfigStore(dir).getProviderRaw('p1').apiKey, VALUE);
  });
});

test('plain text file is migrated on first load', () => {
  const dir = tmp();
  const file = path.join(dir, CONFIG_FILENAME);
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: [{ id: 'p1', name: 'P1', type: 'openai', apiKey: VALUE }] }));
  withEnv(KEY, () => {
    assert.equal(new LLMConfigStore(dir).getProviderRaw('p1').apiKey, VALUE);
  });
  const onDisk = fs.readFileSync(file, 'utf8');
  assert.ok(!onDisk.includes(VALUE));
  assert.ok(onDisk.includes('enc:v1:'));
});

test('wrong key: key treated as absent, file keeps ciphertext', () => {
  const dir = tmp();
  const file = path.join(dir, CONFIG_FILENAME);
  withEnv(KEY, () => new LLMConfigStore(dir).upsertProvider({ id: 'p1', name: 'P1', type: 'openai', apiKey: VALUE }, true));
  withEnv(Buffer.alloc(32, 7), () => {
    const s = new LLMConfigStore(dir);
    s.upsertProvider({ id: 'p2', name: 'P2', type: 'openai' }, true);
    assert.equal(s.getProviderRaw('p1').apiKey, '');
  });
  assert.equal(withEnv(KEY, () => new LLMConfigStore(dir).getProviderRaw('p1').apiKey), VALUE);
  assert.ok(fs.readFileSync(file, 'utf8').includes('enc:v1:'));
});

test('without a key: plain text is kept', () => {
  const dir = tmp();
  withEnv(null, () => {
    const s = new LLMConfigStore(dir);
    s.upsertProvider({ id: 'p1', name: 'P1', type: 'openai', apiKey: VALUE }, true);
    assert.ok(fs.readFileSync(path.join(dir, CONFIG_FILENAME), 'utf8').includes(VALUE));
  });
});
