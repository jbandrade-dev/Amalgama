// Persistence of the canvas state: localStorage mirror, debounced autosave and
// the rule that the engine's saved state wins over localStorage on boot.
// Nothing here imports the store, so it can be tested on its own.

import type { PersistedAppState } from '../types';
import { reportClientError } from '../services/clientErrors';

export const LOCAL_STORAGE_KEY = 'canvas_infinity_v2_state';
export const PERSIST_DEBOUNCE_MS = 600;

export type LocalWriteResult = 'ok' | 'quota' | 'error';

type PersistableState = Omit<PersistedAppState, 'version'>;

/** Snapshot of the fields that make up the saved canvas. Key set is part of the API contract. */
export function buildPersistedState(s: PersistableState): PersistedAppState {
  return {
    version: 2,
    activeBoardId: s.activeBoardId,
    themeSlug: s.themeSlug,
    colorMode: s.colorMode,
    boards: s.boards,
    webChatPresets: s.webChatPresets,
    plans: s.plans,
  };
}

export function readLocalState(): PersistedAppState | null {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as PersistedAppState) : null;
  } catch {
    return null;
  }
}

/** The state saved by the engine wins; localStorage is only the offline fallback. */
export function resolveHydrationSource(saved: PersistedAppState | null): PersistedAppState | null {
  return saved ?? readLocalState();
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014
  );
}

export function writeLocalState(payload: PersistedAppState): LocalWriteResult {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(payload));
    return 'ok';
  } catch (err) {
    return isQuotaExceededError(err) ? 'quota' : 'error';
  }
}

let quotaReported = false;

/** Test hook: forget that the quota error was already reported. */
export function resetQuotaReport() {
  quotaReported = false;
}

interface QuotaFlagStore {
  get: () => { storageQuotaExceeded: boolean };
  set: (patch: { storageQuotaExceeded: boolean }) => void;
}

/**
 * Writes the local mirror and tracks quota problems: the store flag follows the
 * last write, but the server report is sent once per page session.
 */
export function commitLocalState(payload: PersistedAppState, store: QuotaFlagStore): LocalWriteResult {
  const result = writeLocalState(payload);
  if (result === 'quota') {
    if (!store.get().storageQuotaExceeded) store.set({ storageQuotaExceeded: true });
    if (!quotaReported) {
      quotaReported = true;
      reportClientError(
        new Error('localStorage quota exceeded while saving canvas state'),
        'error',
        'persistence'
      );
    }
  } else if (result === 'ok' && store.get().storageQuotaExceeded) {
    store.set({ storageQuotaExceeded: false });
  }
  return result;
}

let saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced autosave; `getState().persistState` is read when the timer fires. */
export function persistSoon(
  getState: () => { persistState: () => void },
  delayMs: number = PERSIST_DEBOUNCE_MS
) {
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    getState().persistState();
  }, delayMs);
}

export function cancelPersist() {
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = null;
}
