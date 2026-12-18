import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/clientErrors', () => ({ reportClientError: vi.fn() }));
vi.mock('../services/ptySocket', () => ({
  ptySocket: {
    kill: vi.fn(),
    saveBoardsState: vi.fn(() => Promise.resolve()),
    fetchGitStatus: vi.fn(() => Promise.resolve({ branch: 'main' })),
  },
}));

import { reportClientError } from '../services/clientErrors';
import { useCanvasStore } from './canvasStore';
import {
  LOCAL_STORAGE_KEY,
  PERSIST_DEBOUNCE_MS,
  buildPersistedState,
  cancelPersist,
  commitLocalState,
  isQuotaExceededError,
  persistSoon,
  readLocalState,
  resetQuotaReport,
  resolveHydrationSource,
  writeLocalState,
} from './persistence';
import type { GitRepoStatus, PersistedAppState, SystemInfo } from '../types';

function makeStorage(failWith?: () => unknown) {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (failWith) throw failWith();
      data.set(k, v);
    },
    removeItem: (k: string) => void data.delete(k),
  };
}

const quotaError = () => new DOMException('full', 'QuotaExceededError');

function persisted(name: string): PersistedAppState {
  return {
    version: 2,
    activeBoardId: 'b1',
    themeSlug: 'neutral',
    colorMode: 'dark',
    boards: [{ id: 'b1', name, cwd: '/x', nodes: [], edges: [], createdAt: 1 }],
    webChatPresets: [],
    plans: [],
  };
}

describe('persistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetQuotaReport();
    vi.mocked(reportClientError).mockClear();
  });
  afterEach(() => {
    cancelPersist();
    vi.useRealTimers();
  });

  it('recognises quota errors', () => {
    expect(isQuotaExceededError(quotaError())).toBe(true);
    expect(isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError(new Error('other'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
  });

  it('buildPersistedState keeps the stable key set', () => {
    const p = buildPersistedState({ ...persisted('a'), extra: 1 } as never);
    expect(Object.keys(p).sort()).toEqual(
      ['activeBoardId', 'boards', 'colorMode', 'plans', 'themeSlug', 'version', 'webChatPresets'].sort()
    );
  });

  it('server state wins over localStorage; localStorage is the fallback', () => {
    const storage = makeStorage();
    vi.stubGlobal('localStorage', storage);
    storage.data.set(LOCAL_STORAGE_KEY, JSON.stringify(persisted('local')));
    expect(resolveHydrationSource(persisted('server'))?.boards[0].name).toBe('server');
    expect(resolveHydrationSource(null)?.boards[0].name).toBe('local');
    storage.data.set(LOCAL_STORAGE_KEY, '{broken');
    expect(readLocalState()).toBeNull();
    expect(resolveHydrationSource(null)).toBeNull();
  });

  it('hydrateFromBootstrap uses the server snapshot even when localStorage differs', () => {
    const storage = makeStorage();
    vi.stubGlobal('localStorage', storage);
    storage.data.set(LOCAL_STORAGE_KEY, JSON.stringify(persisted('local')));
    useCanvasStore
      .getState()
      .hydrateFromBootstrap(persisted('server'), '/w', {} as SystemInfo, { branch: 'main' } as GitRepoStatus);
    expect(useCanvasStore.getState().boards[0].name).toBe('server');
  });

  it('debounces autosave by 600 ms and restarts the window on each call', () => {
    const persistState = vi.fn();
    const get = () => ({ persistState });
    persistSoon(get);
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS - 100);
    persistSoon(get);
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS - 1);
    expect(persistState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(persistState).toHaveBeenCalledTimes(1);
  });

  it('writeLocalState distinguishes ok, quota and other errors', () => {
    vi.stubGlobal('localStorage', makeStorage());
    expect(writeLocalState(persisted('a'))).toBe('ok');
    vi.stubGlobal('localStorage', makeStorage(quotaError));
    expect(writeLocalState(persisted('a'))).toBe('quota');
    vi.stubGlobal('localStorage', makeStorage(() => new Error('denied')));
    expect(writeLocalState(persisted('a'))).toBe('error');
  });

  it('commitLocalState flags quota, reports once, and clears the flag after a good write', () => {
    let flag = false;
    const store = {
      get: () => ({ storageQuotaExceeded: flag }),
      set: (p: { storageQuotaExceeded: boolean }) => {
        flag = p.storageQuotaExceeded;
      },
    };
    vi.stubGlobal('localStorage', makeStorage(quotaError));
    commitLocalState(persisted('a'), store);
    commitLocalState(persisted('b'), store);
    commitLocalState(persisted('c'), store);
    expect(flag).toBe(true);
    expect(reportClientError).toHaveBeenCalledTimes(1);

    vi.stubGlobal('localStorage', makeStorage());
    commitLocalState(persisted('d'), store);
    expect(flag).toBe(false);

    // A later quota episode flips the flag again but is not reported again.
    vi.stubGlobal('localStorage', makeStorage(quotaError));
    commitLocalState(persisted('e'), store);
    expect(flag).toBe(true);
    expect(reportClientError).toHaveBeenCalledTimes(1);
  });

  it('persistState sets storageQuotaExceeded in the store and still saves to the engine', () => {
    vi.stubGlobal('localStorage', makeStorage(quotaError));
    useCanvasStore.setState({ storageQuotaExceeded: false });
    useCanvasStore
      .getState()
      .hydrateFromBootstrap(null, '/w', {} as SystemInfo, { branch: 'main' } as GitRepoStatus);
    useCanvasStore.getState().persistState();
    expect(useCanvasStore.getState().storageQuotaExceeded).toBe(true);
    expect(reportClientError).toHaveBeenCalledTimes(1);
    useCanvasStore.getState().persistState();
    expect(reportClientError).toHaveBeenCalledTimes(1);
  });
});
