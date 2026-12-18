// Pure wire protocol for the engine WebSocket: types, message builders and
// decoders. No sockets, timers or DOM access happen here.

import type {
  AdvertisedURL,
  AgentState,
  BrowserActionResult,
  EvidenceSource,
  SessionSnapshot,
  ShellType,
} from '../../types';

export interface StatusEventMeta {
  incarnationId?: string;
  envInjected?: boolean;
  isolationProfileId?: string;
  vaultSecretsInjected?: number;
  lifecycle?: 'running' | 'exited';
  evidenceSource?: EvidenceSource;
  evidenceUpdatedAt?: number;
  lastOutputAt?: number;
  attentionId?: string;
}

export interface BackupInfo {
  name: string;
  createdAt: number;
  sizeBytes: number;
}

export interface BackupListResponse {
  backups: BackupInfo[];
  dataDir: string;
  retentionDays: number;
  pendingRestore?: string;
}

export interface BackupRestoreResult {
  ok: boolean;
  restored: string[];
  safetyBackup: string;
  restartRequired: boolean;
  pending?: boolean;
}

export type OutputListener = (data: string, isHistory?: boolean) => void;
export type StatusListener = (
  state: AgentState,
  reason?: string,
  lastLines?: string[],
  pid?: number,
  meta?: StatusEventMeta
) => void;
export type UrlsListener = (urls: AdvertisedURL[]) => void;
export type ExitListener = (code: number) => void;
export type InitSessionsListener = (sessions: SessionSnapshot[]) => void;

export const ENGINE_HTTP_FALLBACK = 'http://127.0.0.1:4578';
export const ENGINE_WS_FALLBACK = 'ws://127.0.0.1:4578';

interface LocationLike {
  protocol: string;
  host: string;
}

function currentLocation(): LocationLike | null {
  return typeof window === 'undefined' ? null : window.location;
}

export function resolveHttpBase(loc: LocationLike | null = currentLocation()): string {
  if (!loc) return ENGINE_HTTP_FALLBACK;
  return loc.protocol === 'file:' ? ENGINE_HTTP_FALLBACK : '';
}

export function resolveWsBase(loc: LocationLike | null = currentLocation()): string {
  if (!loc || loc.protocol === 'file:') return ENGINE_WS_FALLBACK;
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}`;
}

export function buildWsUrl(token: string, loc?: LocationLike | null): string {
  return `${resolveWsBase(loc)}/ws?token=${encodeURIComponent(token)}`;
}

// ---- Decoding ------------------------------------------------------------

/** Server message after JSON decoding. Fields are validated where they are used. */
export type ServerMessage = { type?: string; id?: string; [key: string]: any };

export function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== 'string') return null;
  try {
    const msg = JSON.parse(raw);
    return msg && typeof msg === 'object' ? (msg as ServerMessage) : null;
  } catch {
    return null;
  }
}

/** Status metadata carried by a session snapshot or a `status` message. */
export function statusMeta(src: Partial<SessionSnapshot> | ServerMessage): StatusEventMeta {
  return {
    incarnationId: src.incarnationId,
    envInjected: src.envInjected,
    isolationProfileId: src.isolationProfileId,
    vaultSecretsInjected: src.vaultSecretsInjected,
    lifecycle: src.lifecycle,
    evidenceSource: src.evidenceSource,
    evidenceUpdatedAt: src.evidenceUpdatedAt,
    lastOutputAt: src.lastOutputAt,
    attentionId: src.attentionId,
  };
}

export function formatSpawnWarning(text: string): string {
  return `\x1b[33m[Canvas] ${text}\x1b[0m\r\n`;
}

// ---- Encoding ------------------------------------------------------------

export interface SpawnParams {
  id: string;
  shell: ShellType;
  cwd?: string;
  cols?: number;
  rows?: number;
  forceRestart?: boolean;
  llmRoute?: string;
  startupCommand?: string;
  isolationProfileId?: string;
  injectVaultSecrets?: boolean;
}

export const clampCols = (cols: number) => Math.max(10, Math.round(cols));
export const clampRows = (rows: number) => Math.max(5, Math.round(rows));

export function newRequestId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function spawnMessage(p: SpawnParams, requestId = newRequestId('spw')) {
  return {
    type: 'spawn',
    requestId,
    id: p.id,
    shell: p.shell,
    cwd: p.cwd,
    cols: clampCols(p.cols ?? 80),
    rows: clampRows(p.rows ?? 24),
    forceRestart: p.forceRestart ?? false,
    ...(p.llmRoute ? { llmRoute: p.llmRoute } : {}),
    ...(p.startupCommand ? { startupCommand: p.startupCommand } : {}),
    ...(p.isolationProfileId ? { isolationProfileId: p.isolationProfileId } : {}),
    ...(p.injectVaultSecrets ? { injectVaultSecrets: true } : {}),
  };
}

export const setLLMRouteMessage = (id: string, llmRoute: string) => ({
  type: 'set_llm_route',
  id,
  llmRoute,
});

export const inputMessage = (id: string, data: string, incarnationId?: string) => ({
  type: 'input',
  id,
  data,
  ...(incarnationId ? { incarnationId } : {}),
});

export const resizeMessage = (id: string, cols: number, rows: number) => ({
  type: 'resize',
  id,
  cols: clampCols(cols),
  rows: clampRows(rows),
});

export const killMessage = (id: string) => ({ type: 'kill', id });

export const approveAttentionMessage = (
  requestId: string,
  id: string,
  incarnationId: string | undefined,
  attentionId: string,
  data: string
) => ({
  type: 'approve_attention',
  requestId,
  id,
  incarnationId: incarnationId || '',
  attentionId,
  data,
});

export const browserBridgeResponseMessage = (
  requestId: string,
  result?: BrowserActionResult,
  error?: string
) => ({ type: 'browser_bridge_res', requestId, result, error: error || '' });
