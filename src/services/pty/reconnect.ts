// Connection lifecycle and retry policy for the engine WebSocket. The socket
// factory, timers and bootstrap call are injected so the policy runs under
// fake timers and a fake socket in tests.

import type { ConnectionState } from '../../types';

export const WS_CONNECTING = 0;
export const WS_OPEN = 1;
export const RECONNECT_DELAY_MS = 1500;
/** Failures before the UI is told the engine is offline instead of reconnecting. */
export const OFFLINE_AFTER_FAILURES = 2;
/** Close codes that mean the session token is stale (engine restarted). */
const TOKEN_RESET_CODES = new Set([1006, 1008]);

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  // `any` event types keep the DOM WebSocket assignable.
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: any) => void) | null;
  onclose: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
}

export interface ReconnectClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ReconnectDeps {
  /** Opens a socket for the token. May throw. */
  createSocket(token: string): SocketLike;
  /** Fetches a fresh token (and must call `controller.setToken`). */
  bootstrap(): Promise<unknown>;
  clock?: ReconnectClock;
  delayMs?: number;
  onState(state: ConnectionState): void;
  onOpen(): void;
  onMessage(data: unknown): void;
  onClose(): void;
  onError(): void;
  /** The token was dropped because the engine probably restarted. */
  onTokenReset(): void;
}

const realClock: ReconnectClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export function stateAfterFailure(failures: number): ConnectionState {
  return failures >= OFFLINE_AFTER_FAILURES ? 'offline' : 'reconnecting';
}

export class ReconnectController {
  token = '';
  socket: SocketLike | null = null;
  failures = 0;
  private timer: unknown = null;
  private state: ConnectionState = 'connecting';
  private readonly clock: ReconnectClock;
  private readonly delayMs: number;

  private readonly deps: ReconnectDeps;

  constructor(deps: ReconnectDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? realClock;
    this.delayMs = deps.delayMs ?? RECONNECT_DELAY_MS;
  }

  get connectionState(): ConnectionState {
    return this.state;
  }

  get isOpen(): boolean {
    return !!this.socket && this.socket.readyState === WS_OPEN;
  }

  get hasPendingRetry(): boolean {
    return this.timer !== null;
  }

  setToken(token: string) {
    this.token = token;
  }

  private setState(next: ConnectionState) {
    if (this.state === next) return;
    this.state = next;
    this.deps.onState(next);
  }

  private registerFailure() {
    this.failures++;
    this.setState(stateAfterFailure(this.failures));
  }

  connect() {
    if (!this.token) {
      this.setState(this.failures >= OFFLINE_AFTER_FAILURES ? 'offline' : 'connecting');
      this.deps.bootstrap().catch(() => {
        this.registerFailure();
        this.scheduleReconnect();
      });
      return;
    }

    if (
      this.socket &&
      (this.socket.readyState === WS_OPEN || this.socket.readyState === WS_CONNECTING)
    ) {
      return;
    }

    try {
      const ws = this.deps.createSocket(this.token);
      this.socket = ws;

      ws.onopen = () => {
        this.failures = 0;
        this.setState('connected');
        this.deps.onOpen();
        if (this.timer !== null) {
          this.clock.clearTimeout(this.timer);
          this.timer = null;
        }
      };
      ws.onmessage = (ev) => this.deps.onMessage(ev.data);
      ws.onclose = (ev) => {
        this.registerFailure();
        this.deps.onClose();
        if (TOKEN_RESET_CODES.has(ev.code)) {
          this.token = '';
          this.deps.onTokenReset();
        }
        this.scheduleReconnect();
      };
      ws.onerror = () => this.deps.onError();
    } catch {
      this.registerFailure();
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.timer !== null) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.connect();
    }, this.delayMs);
  }

  /** Sends only when the socket is open; returns whether it was sent. */
  sendIfOpen(data: string): boolean {
    if (!this.socket || this.socket.readyState !== WS_OPEN) return false;
    this.socket.send(data);
    return true;
  }
}
