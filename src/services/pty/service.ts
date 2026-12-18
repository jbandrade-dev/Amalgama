import type {
  AdvertisedURL,
  AgentState,
  BootstrapResponse,
  BrowserActionResult,
  ConnectionState,
  PersistedAppState,
  SessionSnapshot,
  ShellType,
} from '../../types';
import { createAgentApi } from './httpApiAgents';
import { createAuthedFetch, createHttpApi } from './httpApi';
import {
  approveAttentionMessage,
  browserBridgeResponseMessage,
  formatSpawnWarning,
  inputMessage,
  killMessage,
  newRequestId,
  parseServerMessage,
  resizeMessage,
  resolveHttpBase,
  setLLMRouteMessage,
  spawnMessage,
  statusMeta,
  buildWsUrl,
  type ExitListener,
  type InitSessionsListener,
  type OutputListener,
  type ServerMessage,
  type StatusEventMeta,
  type StatusListener,
  type UrlsListener,
} from './protocol';
import { ReconnectController } from './reconnect';

type GlobalStatusListener = (
  id: string,
  state: AgentState,
  reason?: string,
  lastLines?: string[],
  pid?: number,
  meta?: StatusEventMeta
) => void;

/** Registers `cb` under `id` and returns the unsubscribe function. */
function addKeyed<T>(map: Map<string, Set<T>>, id: string, cb: T): () => void {
  let set = map.get(id);
  if (!set) {
    set = new Set();
    map.set(id, set);
  }
  set.add(cb);
  return () => {
    map.get(id)?.delete(cb);
  };
}

function addSet<T>(set: Set<T>, cb: T): () => void {
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

class PtySocketService {
  private isConnected = false;
  private outboundControlQueue = new Map<string, string>();
  private hydratedSessions = new Set<string>();
  private pendingAcks = new Map<string, (res: { ok: boolean; reason?: string }) => void>();

  private outputListeners = new Map<string, Set<OutputListener>>();
  private statusListeners = new Map<string, Set<StatusListener>>();
  private urlsListeners = new Map<string, Set<UrlsListener>>();
  private exitListeners = new Map<string, Set<ExitListener>>();
  private globalStatusListeners = new Set<GlobalStatusListener>();
  private globalLinesListeners = new Set<(id: string, lastLines: string[]) => void>();
  private globalErrorListeners = new Set<(id: string, message: string) => void>();
  private globalUrlsListeners = new Set<(id: string, urls: AdvertisedURL[]) => void>();
  private initListeners = new Set<InitSessionsListener>();
  private connectionChangeListeners = new Set<(connected: boolean) => void>();
  private connectionStateListeners = new Set<(state: ConnectionState) => void>();
  private canvasSyncListeners = new Set<(state: PersistedAppState, reason: string) => void>();
  private acpEventListeners = new Set<(evt: any) => void>();
  private browserBridgeListeners = new Set<(req: any) => void>();

  private readonly link = new ReconnectController({
    createSocket: (token) => new WebSocket(buildWsUrl(token)),
    bootstrap: () => this.bootstrap(),
    onState: (state) => this.connectionStateListeners.forEach((cb) => cb(state)),
    onOpen: () => {
      this.isConnected = true;
      this.notifyConnection(true);
      this.flushControlQueue();
    },
    onMessage: (data) => {
      const msg = parseServerMessage(data);
      if (!msg) {
        console.error('[Go Engine WS] Parse error:', data);
        return;
      }
      try {
        this.handleMessage(msg);
      } catch (err) {
        console.error('[Go Engine WS] Parse error:', err);
      }
    },
    onClose: () => {
      this.isConnected = false;
      this.notifyConnection(false);
      this.failPendingAcks('disconnected');
    },
    onError: () => {
      this.isConnected = false;
      this.notifyConnection(false);
    },
    // Token may have rotated if the engine restarted; the next connect re-bootstraps.
    onTokenReset: () => this.hydratedSessions.clear(),
  });

  /** Session token for callers that talk to the engine outside this class. */
  public getToken(): string {
    return this.link.token;
  }

  public async bootstrap(cwd?: string): Promise<BootstrapResponse> {
    const base = resolveHttpBase();
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    const res = await fetch(`${base}/api/bootstrap${qs}`);
    if (!res.ok) {
      throw new Error(`Bootstrap failed (${res.status})`);
    }
    const data = (await res.json()) as BootstrapResponse;
    // The engine omits the token when Electron supplied it; ask Electron then.
    let token = data.token;
    if (!token && typeof window !== 'undefined' && window.electronAPI?.getSessionToken) {
      token = (await window.electronAPI.getSessionToken()) ?? '';
    }
    if (!token) {
      throw new Error('Bootstrap did not provide a session token');
    }
    this.link.setToken(token);
    this.connect();
    return data;
  }

  public connect() {
    this.link.connect();
  }

  private failPendingAcks(reason: string) {
    for (const [reqId, resolve] of this.pendingAcks.entries()) {
      this.pendingAcks.delete(reqId);
      resolve({ ok: false, reason });
    }
  }

  private flushControlQueue() {
    if (!this.link.isOpen) return;
    for (const serialized of this.outboundControlQueue.values()) {
      this.link.sendIfOpen(serialized);
    }
    this.outboundControlQueue.clear();
  }

  private notifyConnection(connected: boolean) {
    this.connectionChangeListeners.forEach((cb) => cb(connected));
  }

  public onConnectionChange(cb: (connected: boolean) => void) {
    this.connectionChangeListeners.add(cb);
    cb(this.isConnected);
    return () => {
      this.connectionChangeListeners.delete(cb);
    };
  }

  public onConnectionStateChange(cb: (state: ConnectionState) => void) {
    this.connectionStateListeners.add(cb);
    cb(this.link.connectionState);
    return () => {
      this.connectionStateListeners.delete(cb);
    };
  }

  public onGlobalLines(cb: (id: string, lastLines: string[]) => void) {
    return addSet(this.globalLinesListeners, cb);
  }

  public onGlobalError(cb: (id: string, message: string) => void) {
    return addSet(this.globalErrorListeners, cb);
  }

  public onCanvasSync(cb: (state: PersistedAppState, reason: string) => void) {
    return addSet(this.canvasSyncListeners, cb);
  }

  public onACPEvent(cb: (evt: any) => void) {
    return addSet(this.acpEventListeners, cb);
  }

  public onBrowserBridgeRequest(cb: (req: any) => void) {
    return addSet(this.browserBridgeListeners, cb);
  }

  public sendBrowserBridgeResponse(requestId: string, result?: BrowserActionResult, error?: string) {
    this.sendLiveOnly(browserBridgeResponseMessage(requestId, result, error));
  }

  public onInitSessions(cb: InitSessionsListener) {
    return addSet(this.initListeners, cb);
  }

  /** Emits status, URLs and history for one session snapshot (init / spawned). */
  private applySnapshot(snap: SessionSnapshot) {
    this.emitStatus(snap.id, snap.state, snap.stateReason, snap.lastLines, snap.pid, statusMeta(snap));
    if (Array.isArray(snap.advertisedUrls) && snap.advertisedUrls.length > 0) {
      this.emitUrls(snap.id, snap.advertisedUrls);
    }
    if (snap.history && !this.hydratedSessions.has(snap.id)) {
      const listeners = this.outputListeners.get(snap.id);
      if (listeners && listeners.size > 0) {
        this.hydratedSessions.add(snap.id);
        listeners.forEach((cb) => cb(snap.history!, true));
      }
    }
  }

  private handleMessage(msg: ServerMessage) {
    const { type } = msg;
    const id = msg.id as string;

    if (type === 'init' && Array.isArray(msg.sessions)) {
      const sessions = msg.sessions as SessionSnapshot[];
      this.initListeners.forEach((cb) => cb(sessions));
      for (const snap of sessions) this.applySnapshot(snap);
      return;
    }

    if (type === 'spawned' && msg.session) {
      const snap = msg.session as SessionSnapshot;
      this.applySnapshot(snap);
      // Non-fatal spawn warnings (vault/isolation) go straight into the terminal.
      const warnings = (msg as { warnings?: string[] }).warnings ?? [];
      if (warnings.length > 0) {
        const listeners = this.outputListeners.get(snap.id);
        listeners?.forEach((cb) => warnings.forEach((w) => cb(formatSpawnWarning(w))));
      }
      return;
    }

    if (type === 'error' && id) {
      const errText = String(msg.error || 'Unknown backend error');
      this.globalErrorListeners.forEach((cb) => cb(id, errText));
      return;
    }

    if (type === 'canvas_sync' && msg.state) {
      const reason = String(msg.reason || 'sync');
      this.canvasSyncListeners.forEach((cb) => cb(msg.state as PersistedAppState, reason));
      return;
    }

    if (type === 'acp_event') {
      this.acpEventListeners.forEach((cb) => cb(msg));
      return;
    }

    if (type === 'browser_bridge_req' && msg.requestId) {
      this.browserBridgeListeners.forEach((cb) => cb(msg));
      return;
    }

    if ((type === 'ack' || type === 'nack') && msg.requestId) {
      const resolve = this.pendingAcks.get(String(msg.requestId));
      if (resolve) {
        this.pendingAcks.delete(String(msg.requestId));
        resolve({ ok: type === 'ack', reason: msg.reason ? String(msg.reason) : undefined });
      }
      return;
    }

    if (type === 'urls' && Array.isArray(msg.urls)) {
      this.emitUrls(id, msg.urls as AdvertisedURL[]);
      return;
    }

    if (type === 'output') {
      this.hydratedSessions.add(id);
      this.outputListeners.get(id)?.forEach((cb) => cb(msg.data, false));
      if (Array.isArray(msg.lastLines)) {
        this.globalLinesListeners.forEach((cb) => cb(id, msg.lastLines));
      }
      return;
    }

    if (type === 'status') {
      this.emitStatus(id, msg.state, msg.reason, msg.lastLines, msg.pid, statusMeta(msg));
      return;
    }

    if (type === 'exit') {
      this.hydratedSessions.delete(id);
      this.exitListeners.get(id)?.forEach((cb) => cb(msg.exitCode ?? 0));
    }
  }

  private emitStatus(
    id: string,
    state: AgentState,
    reason?: string,
    lastLines?: string[],
    pid?: number,
    meta?: StatusEventMeta
  ) {
    this.statusListeners.get(id)?.forEach((cb) => cb(state, reason, lastLines, pid, meta));
    this.globalStatusListeners.forEach((cb) => cb(id, state, reason, lastLines, pid, meta));
  }

  private emitUrls(id: string, urls: AdvertisedURL[]) {
    this.urlsListeners.get(id)?.forEach((cb) => cb(urls));
    this.globalUrlsListeners.forEach((cb) => cb(id, urls));
  }

  private sendLiveOnly(obj: object): boolean {
    if (this.link.sendIfOpen(JSON.stringify(obj))) return true;
    this.connect();
    return false;
  }

  private sendQueuedControl(queueKey: string, obj: object) {
    const serialized = JSON.stringify(obj);
    if (!this.link.sendIfOpen(serialized)) {
      this.outboundControlQueue.set(queueKey, serialized);
      this.connect();
    }
  }

  public spawn(
    id: string,
    shell: ShellType,
    cwd?: string,
    cols: number = 80,
    rows: number = 24,
    forceRestart: boolean = false,
    llmRoute?: string,
    startupCommand?: string,
    isolationProfileId?: string,
    injectVaultSecrets?: boolean
  ) {
    if (forceRestart) {
      this.hydratedSessions.delete(id);
    }
    this.sendQueuedControl(
      `spawn:${id}`,
      spawnMessage({
        id,
        shell,
        cwd,
        cols,
        rows,
        forceRestart,
        llmRoute,
        startupCommand,
        isolationProfileId,
        injectVaultSecrets,
      })
    );
  }

  public setSessionLLMRoute(id: string, llmRoute: string) {
    this.sendQueuedControl(`route:${id}`, setLLMRouteMessage(id, llmRoute));
  }

  public markTerminalUnmounted(id: string) {
    this.hydratedSessions.delete(id);
  }

  public write(id: string, data: string, incarnationId?: string): boolean {
    return this.sendLiveOnly(inputMessage(id, data, incarnationId));
  }

  public approveAttention(
    id: string,
    incarnationId: string | undefined,
    attentionId: string,
    payload: string = 'y\r'
  ): Promise<{ ok: boolean; reason?: string }> {
    if (!this.link.isOpen) {
      this.connect();
      return Promise.resolve({ ok: false, reason: 'offline' });
    }
    const requestId = newRequestId('att');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingAcks.delete(requestId)) {
          resolve({ ok: false, reason: 'timeout' });
        }
      }, 4000);
      this.pendingAcks.set(requestId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.link.sendIfOpen(
        JSON.stringify(approveAttentionMessage(requestId, id, incarnationId, attentionId, payload))
      );
    });
  }

  public resize(id: string, cols: number, rows: number) {
    this.link.sendIfOpen(JSON.stringify(resizeMessage(id, cols, rows)));
  }

  public kill(id: string) {
    this.hydratedSessions.delete(id);
    this.outboundControlQueue.delete(`spawn:${id}`);
    this.sendLiveOnly(killMessage(id));
  }

  public onOutput(id: string, cb: OutputListener) {
    return addKeyed(this.outputListeners, id, cb);
  }

  public onStatus(id: string, cb: StatusListener) {
    return addKeyed(this.statusListeners, id, cb);
  }

  public onGlobalStatus(cb: GlobalStatusListener) {
    return addSet(this.globalStatusListeners, cb);
  }

  public onUrls(id: string, cb: UrlsListener) {
    return addKeyed(this.urlsListeners, id, cb);
  }

  public onGlobalUrls(cb: (id: string, urls: AdvertisedURL[]) => void) {
    return addSet(this.globalUrlsListeners, cb);
  }

  public onExit(id: string, cb: ExitListener) {
    return addKeyed(this.exitListeners, id, cb);
  }
}

const socketService = new PtySocketService();
const httpCtx = {
  getToken: () => socketService.getToken(),
  ensureToken: async () => {
    if (!socketService.getToken()) await socketService.bootstrap();
  },
};
const authedFetch = createAuthedFetch(httpCtx);

// REST methods are mixed onto the service so callers keep using `ptySocket.*`.
export const ptySocket = Object.assign(
  socketService,
  createHttpApi(httpCtx, authedFetch),
  createAgentApi(authedFetch)
);
