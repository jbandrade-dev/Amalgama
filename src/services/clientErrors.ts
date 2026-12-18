// Reports frontend errors to POST /api/client-errors. The reporter must never throw
// and must never report its own failures (no loops).

import { ptySocket } from './ptySocket';

export type ClientErrorSource = 'error' | 'unhandledrejection' | 'boundary';

export interface ClientErrorPayload {
  message: string;
  stack?: string;
  source: ClientErrorSource;
  component?: string;
  url: string;
  ts: number;
}

const MAX_PER_MINUTE = 10;
const WINDOW_MS = 60_000;
const MAX_MESSAGE = 2000;
const MAX_STACK = 8000;

let sentTimes: number[] = [];
let installed = false;
let sending = false;

function httpBase(): string {
  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    return 'http://127.0.0.1:4578';
  }
  return '';
}

function allowed(now: number): boolean {
  sentTimes = sentTimes.filter((t) => now - t < WINDOW_MS);
  if (sentTimes.length >= MAX_PER_MINUTE) return false;
  sentTimes.push(now);
  return true;
}

function describe(value: unknown): { message: string; stack?: string } {
  if (value instanceof Error) return { message: value.message || String(value), stack: value.stack };
  if (typeof value === 'string') return { message: value };
  try {
    return { message: JSON.stringify(value) ?? String(value) };
  } catch {
    return { message: String(value) };
  }
}

async function send(payload: ClientErrorPayload): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  try {
    // Electron hands the token over IPC; in browser mode the socket holds it after bootstrap.
    const token = ptySocket.getToken() || (await window.electronAPI?.getSessionToken?.());
    if (token) headers['X-Session-Token'] = token;
  } catch {
    // no token available
  }
  // A 404 (endpoint not deployed yet) or any other status is ignored on purpose.
  await fetch(`${httpBase()}/api/client-errors`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    keepalive: true,
  });
}

export function reportClientError(
  error: unknown,
  source: ClientErrorSource,
  component?: string
): void {
  try {
    if (sending) return;
    const now = Date.now();
    if (!allowed(now)) return;
    const { message, stack } = describe(error);
    const payload: ClientErrorPayload = {
      message: message.slice(0, MAX_MESSAGE),
      source,
      // Origin and path only: the query string may carry a token.
      url: window.location.origin + window.location.pathname,
      ts: now,
    };
    if (stack) payload.stack = stack.slice(0, MAX_STACK);
    if (component) payload.component = component;
    sending = true;
    send(payload)
      .catch(() => {})
      .finally(() => {
        sending = false;
      });
  } catch {
    sending = false;
  }
}

export function initClientErrors(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('error', (e) => {
    reportClientError(e.error ?? e.message, 'error');
  });
  window.addEventListener('unhandledrejection', (e) => {
    reportClientError(e.reason, 'unhandledrejection');
  });
}
