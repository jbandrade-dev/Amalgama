import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '../../types';
import {
  RECONNECT_DELAY_MS,
  ReconnectController,
  WS_CONNECTING,
  WS_OPEN,
  type SocketLike,
} from './reconnect';

class FakeSocket implements SocketLike {
  readyState = WS_CONNECTING;
  sent: string[] = [];
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  send(d: string) {
    this.sent.push(d);
  }
  open() {
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }
  close(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function setup(opts: { bootstrapFails?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const states: ConnectionState[] = [];
  const calls = { open: 0, close: 0, reset: 0, error: 0, messages: [] as unknown[] };
  const ctl: ReconnectController = new ReconnectController({
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    bootstrap: () => {
      if (opts.bootstrapFails) return Promise.reject(new Error('down'));
      ctl.setToken('tok');
      ctl.connect();
      return Promise.resolve();
    },
    onState: (s) => states.push(s),
    onOpen: () => calls.open++,
    onMessage: (d) => calls.messages.push(d),
    onClose: () => calls.close++,
    onError: () => calls.error++,
    onTokenReset: () => calls.reset++,
  });
  return { ctl, sockets, states, calls };
}

describe('ReconnectController', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('connects with a token, reports connected and resets failures', () => {
    const { ctl, sockets, states, calls } = setup();
    ctl.setToken('tok');
    ctl.connect();
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    expect(states).toEqual(['connected']);
    expect(calls.open).toBe(1);
    expect(ctl.failures).toBe(0);
    expect(ctl.isOpen).toBe(true);
  });

  it('does not open a second socket while one is open or connecting', () => {
    const { ctl, sockets } = setup();
    ctl.setToken('tok');
    ctl.connect();
    ctl.connect();
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    ctl.connect();
    expect(sockets).toHaveLength(1);
  });

  it('goes reconnecting, then offline after two failures, retrying every delay', () => {
    const { ctl, sockets, states } = setup();
    ctl.setToken('tok');
    ctl.connect();
    sockets[0].open();
    sockets[0].close(1001);
    expect(states.at(-1)).toBe('reconnecting');
    expect(ctl.hasPendingRetry).toBe(true);

    vi.advanceTimersByTime(RECONNECT_DELAY_MS - 1);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    sockets[1].close(1001);
    expect(states.at(-1)).toBe('offline');
    vi.advanceTimersByTime(RECONNECT_DELAY_MS);
    expect(sockets).toHaveLength(3);

    sockets[2].open();
    expect(states.at(-1)).toBe('connected');
    expect(ctl.failures).toBe(0);
    expect(ctl.hasPendingRetry).toBe(false);
  });

  it('schedules a single retry even if close fires repeatedly', () => {
    const { ctl, sockets } = setup();
    ctl.setToken('tok');
    ctl.connect();
    ctl.scheduleReconnect();
    ctl.scheduleReconnect();
    sockets[0].close(1001);
    vi.advanceTimersByTime(RECONNECT_DELAY_MS);
    expect(sockets).toHaveLength(2);
  });

  it('drops the token on 1006/1008 so the next attempt re-bootstraps', () => {
    const { ctl, sockets, calls } = setup();
    ctl.setToken('tok');
    ctl.connect();
    sockets[0].open();
    sockets[0].close(1006);
    expect(ctl.token).toBe('');
    expect(calls.reset).toBe(1);
    vi.advanceTimersByTime(RECONNECT_DELAY_MS);
    // bootstrap stub restored the token and opened a new socket
    expect(ctl.token).toBe('tok');
    expect(sockets).toHaveLength(2);
  });

  it('keeps the token on ordinary close codes', () => {
    const { ctl, sockets, calls } = setup();
    ctl.setToken('tok');
    ctl.connect();
    sockets[0].close(1000);
    expect(ctl.token).toBe('tok');
    expect(calls.reset).toBe(0);
  });

  it('counts failed bootstraps and retries until offline', async () => {
    const { ctl, states } = setup({ bootstrapFails: true });
    ctl.connect();
    expect(states).toEqual([]); // already 'connecting'
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(states.at(-1)).toBe('offline');
    expect(ctl.failures).toBe(2);
  });

  it('sendIfOpen only sends on an open socket', () => {
    const { ctl, sockets } = setup();
    expect(ctl.sendIfOpen('x')).toBe(false);
    ctl.setToken('tok');
    ctl.connect();
    expect(ctl.sendIfOpen('x')).toBe(false);
    sockets[0].open();
    expect(ctl.sendIfOpen('x')).toBe(true);
    expect(sockets[0].sent).toEqual(['x']);
  });

  it('forwards messages and errors to the handlers', () => {
    const { ctl, sockets, calls } = setup();
    ctl.setToken('tok');
    ctl.connect();
    sockets[0].onmessage?.({ data: 'hello' });
    sockets[0].onerror?.({});
    expect(calls.messages).toEqual(['hello']);
    expect(calls.error).toBe(1);
  });
});
