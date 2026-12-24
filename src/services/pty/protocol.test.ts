import { describe, expect, it } from 'vitest';
import {
  approveAttentionMessage,
  buildWsUrl,
  formatSpawnWarning,
  inputMessage,
  parseServerMessage,
  resizeMessage,
  resolveHttpBase,
  resolveWsBase,
  spawnMessage,
  statusMeta,
} from './protocol';

describe('protocol', () => {
  it('parses JSON objects and rejects everything else', () => {
    expect(parseServerMessage('{"type":"output","id":"a"}')).toEqual({ type: 'output', id: 'a' });
    expect(parseServerMessage('not json')).toBeNull();
    expect(parseServerMessage('42')).toBeNull();
    expect(parseServerMessage('null')).toBeNull();
    expect(parseServerMessage(new ArrayBuffer(1))).toBeNull();
  });

  it('resolves bases from the page location', () => {
    expect(resolveHttpBase({ protocol: 'http:', host: 'h:1' })).toBe('');
    expect(resolveHttpBase({ protocol: 'file:', host: '' })).toBe('http://127.0.0.1:4578');
    expect(resolveHttpBase(null)).toBe('http://127.0.0.1:4578');
    expect(resolveWsBase({ protocol: 'https:', host: 'h:1' })).toBe('wss://h:1');
    expect(resolveWsBase({ protocol: 'http:', host: 'h:1' })).toBe('ws://h:1');
    expect(resolveWsBase({ protocol: 'file:', host: '' })).toBe('ws://127.0.0.1:4578');
    expect(buildWsUrl('a b', { protocol: 'http:', host: 'h:1' })).toBe('ws://h:1/ws?token=a%20b');
  });

  it('builds spawn messages with clamped size and optional fields only when set', () => {
    const m = spawnMessage({ id: 't1', shell: 'wsl', cols: 2, rows: 1.4 }, 'req');
    expect(m).toEqual({
      type: 'spawn',
      requestId: 'req',
      id: 't1',
      shell: 'wsl',
      cwd: undefined,
      cols: 10,
      rows: 5,
      forceRestart: false,
    });
    const full = spawnMessage(
      {
        id: 't2',
        shell: 'powershell',
        llmRoute: 'r',
        startupCommand: 'ls',
        isolationProfileId: 'p',
        injectVaultSecrets: true,
        forceRestart: true,
      },
      'req'
    );
    expect(full).toMatchObject({
      cols: 80,
      rows: 24,
      forceRestart: true,
      llmRoute: 'r',
      startupCommand: 'ls',
      isolationProfileId: 'p',
      injectVaultSecrets: true,
    });
  });

  it('builds input, resize and approve messages', () => {
    expect(inputMessage('a', 'x')).toEqual({ type: 'input', id: 'a', data: 'x' });
    expect(inputMessage('a', 'x', 'inc')).toEqual({
      type: 'input',
      id: 'a',
      data: 'x',
      incarnationId: 'inc',
    });
    expect(resizeMessage('a', 3, 2)).toEqual({ type: 'resize', id: 'a', cols: 10, rows: 5 });
    expect(approveAttentionMessage('r', 'a', undefined, 'att', 'y\r')).toEqual({
      type: 'approve_attention',
      requestId: 'r',
      id: 'a',
      incarnationId: '',
      attentionId: 'att',
      data: 'y\r',
    });
  });

  it('extracts status metadata and formats spawn warnings', () => {
    const meta = statusMeta({ incarnationId: 'i', lifecycle: 'running', attentionId: 'x', pid: 7 });
    expect(meta.incarnationId).toBe('i');
    expect(meta.lifecycle).toBe('running');
    expect(meta.attentionId).toBe('x');
    expect(Object.keys(meta)).not.toContain('pid');
    expect(formatSpawnWarning('careful')).toBe('\x1b[33m[Canvas] careful\x1b[0m\r\n');
  });
});
