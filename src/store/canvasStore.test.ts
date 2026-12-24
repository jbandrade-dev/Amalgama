import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The store only touches the network through ptySocket; replace it entirely.
vi.mock('../services/ptySocket', () => ({
  ptySocket: {
    kill: vi.fn(),
    saveBoardsState: vi.fn(() => Promise.resolve()),
    fetchGitStatus: vi.fn(() => Promise.resolve({ branch: 'main' })),
    listLLMProviders: vi.fn(() => Promise.resolve([])),
    listLLMRoutes: vi.fn(() => Promise.resolve({ routes: [], defaultRoute: '' })),
    getLLMMasking: vi.fn(() => Promise.resolve({})),
    setSessionLLMRoute: vi.fn(),
  },
}));

import { ptySocket } from '../services/ptySocket';
import { useCanvasStore } from './canvasStore';
import type { GitRepoStatus, PersistedAppState, SystemInfo } from '../types';

const STORAGE_KEY = 'canvas_infinity_v2_state';

function makeLocalStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  };
}

function bootstrap() {
  useCanvasStore
    .getState()
    .hydrateFromBootstrap(
      null,
      '/work',
      {} as SystemInfo,
      { branch: 'main' } as GitRepoStatus
    );
}

describe('canvasStore', () => {
  let storage: ReturnType<typeof makeLocalStorage>;

  beforeEach(() => {
    vi.useFakeTimers();
    storage = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);
    useCanvasStore.setState({ boards: [], nodes: [], edges: [], plans: [], selectedNodeId: null });
    bootstrap();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('bootstraps one default board with the starter nodes', () => {
    const s = useCanvasStore.getState();
    expect(s.boards).toHaveLength(1);
    expect(s.activeBoardId).toBe('board_main');
    expect(s.nodes).toHaveLength(3);
    expect(s.restingCount).toBe(2);
    expect(s.bootstrapped).toBe(true);
  });

  it('createBoard adds a board with one terminal and makes it active', () => {
    useCanvasStore.getState().createBoard('Docs');
    const s = useCanvasStore.getState();
    expect(s.boards).toHaveLength(2);
    const created = s.boards[1];
    expect(created.name).toBe('Docs');
    expect(s.activeBoardId).toBe(created.id);
    expect(s.nodes).toHaveLength(1);
    expect(s.nodes[0].type).toBe('terminalNode');
    expect(s.selectedNodeId).toBe(s.nodes[0].id);
  });

  it('switchBoard changes the active board and ignores unknown ids', () => {
    const st = useCanvasStore.getState();
    st.createBoard('Second');
    const second = useCanvasStore.getState().activeBoardId;
    useCanvasStore.getState().switchBoard('board_main');
    expect(useCanvasStore.getState().activeBoardId).toBe('board_main');
    expect(useCanvasStore.getState().nodes).toHaveLength(3);
    useCanvasStore.getState().switchBoard('does_not_exist');
    expect(useCanvasStore.getState().activeBoardId).toBe('board_main');
    useCanvasStore.getState().switchBoard(second);
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
  });

  it('deleteBoard kills its terminals and falls back to a remaining board', () => {
    useCanvasStore.getState().createBoard('Temp');
    const temp = useCanvasStore.getState();
    const tempId = temp.activeBoardId;
    const tempTerm = temp.nodes[0].id;
    useCanvasStore.getState().deleteBoard(tempId);
    const s = useCanvasStore.getState();
    expect(s.boards.map((b) => b.id)).toEqual(['board_main']);
    expect(s.activeBoardId).toBe('board_main');
    expect(ptySocket.kill).toHaveBeenCalledWith(tempTerm);
  });

  it('deleteBoard refuses to remove the last board', () => {
    useCanvasStore.getState().deleteBoard('board_main');
    expect(useCanvasStore.getState().boards).toHaveLength(1);
    expect(ptySocket.kill).not.toHaveBeenCalled();
  });

  it('addNoteNode adds a node to the active board and returns its id', () => {
    const id = useCanvasStore.getState().addNoteNode({ title: 'Hello', content: 'x' });
    const s = useCanvasStore.getState();
    expect(s.nodes.some((n) => n.id === id && n.type === 'noteNode')).toBe(true);
    expect(s.boards[0].nodes.some((n) => n.id === id)).toBe(true);
    expect(s.selectedNodeId).toBe(id);
  });

  it('removeNode drops the node, clears selection and kills terminals only', () => {
    const noteId = useCanvasStore.getState().addNoteNode();
    useCanvasStore.getState().removeNode(noteId);
    expect(useCanvasStore.getState().nodes.some((n) => n.id === noteId)).toBe(false);
    expect(useCanvasStore.getState().selectedNodeId).toBeNull();
    expect(ptySocket.kill).not.toHaveBeenCalled();

    useCanvasStore.getState().removeNode('term_starter_primary');
    const s = useCanvasStore.getState();
    expect(s.nodes.some((n) => n.id === 'term_starter_primary')).toBe(false);
    expect(s.restingCount).toBe(1);
    expect(ptySocket.kill).toHaveBeenCalledWith('term_starter_primary');
  });

  it('persistState writes a version 2 payload to localStorage and the backend', () => {
    useCanvasStore.getState().persistState();
    const saved = JSON.parse(storage.getItem(STORAGE_KEY)!) as PersistedAppState;
    expect(saved.version).toBe(2);
    expect(saved.activeBoardId).toBe('board_main');
    expect(saved.boards).toHaveLength(1);
    expect(Object.keys(saved).sort()).toEqual(
      ['activeBoardId', 'boards', 'colorMode', 'plans', 'themeSlug', 'version', 'webChatPresets'].sort()
    );
    expect(ptySocket.saveBoardsState).toHaveBeenCalledWith(saved);
  });

  it('mutations schedule a debounced persist', () => {
    const spy = vi.mocked(ptySocket.saveBoardsState);
    useCanvasStore.getState().addNoteNode();
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(600);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
