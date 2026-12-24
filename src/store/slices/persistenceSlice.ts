import type { Slice, PersistenceSlice } from '../types';
import type { BoardWorkspace, TerminalNodeData } from '../../types';
import { ptySocket } from '../../services/ptySocket';
import {
  buildPersistedState,
  commitLocalState,
  persistSoon,
  resolveHydrationSource,
} from '../persistence';
import {
  DEFAULT_WEB_CHAT_PRESETS,
  computeAgentCounts,
  computeGlobalAgentCounts,
  createInitialStarterNodes,
} from '../helpers';


export const createPersistenceSlice: Slice<PersistenceSlice> = (set, get) => {
  const schedulePersist = () => persistSoon(get);

  return {
    storageQuotaExceeded: false,

    hydrateFromBootstrap: (saved, defaultCwd, system, git) => {
      const source = resolveHydrationSource(saved);

      if (source && Array.isArray(source.boards) && source.boards.length > 0) {
        const sanitizedBoards = source.boards.map((b) => ({
          ...b,
          nodes: (b.nodes || []).map((n) => ({
            ...n,
            dragHandle: '.node-drag-handle',
          })),
        }));
        const active =
          sanitizedBoards.find((b) => b.id === source.activeBoardId) || sanitizedBoards[0];
        const counts = computeAgentCounts(active.nodes);
        const globalCounts = computeGlobalAgentCounts(sanitizedBoards);
        set({
          boards: sanitizedBoards,
          activeBoardId: active.id,
          nodes: active.nodes,
          edges: active.edges || [],
          projectCwd: active.cwd || defaultCwd,
          themeSlug: source.themeSlug || 'neutral',
          colorMode: source.colorMode || 'dark',
          webChatPresets:
            Array.isArray(source.webChatPresets) && source.webChatPresets.length > 0
              ? source.webChatPresets
              : DEFAULT_WEB_CHAT_PRESETS,
          plans: Array.isArray(source.plans) ? source.plans : [],
          bootstrapped: true,
          systemInfo: system,
          gitStatus: git,
          ...counts,
          ...globalCounts,
        });
        return;
      }

      const starterNodes = createInitialStarterNodes(defaultCwd, git.branch || 'main');
      const initialBoard: BoardWorkspace = {
        id: 'board_main',
        name: 'Workspace 1',
        cwd: defaultCwd,
        nodes: starterNodes,
        edges: [],
        createdAt: Date.now(),
      };
      const counts = computeAgentCounts(starterNodes);
      const globalCounts = computeGlobalAgentCounts([initialBoard]);
      set({
        boards: [initialBoard],
        activeBoardId: initialBoard.id,
        nodes: starterNodes,
        edges: [],
        projectCwd: defaultCwd,
        bootstrapped: true,
        systemInfo: system,
        gitStatus: git,
        ...counts,
        ...globalCounts,
      });
      schedulePersist();
    },

    applyExternalCanvasSync: (incoming) => {
      if (!incoming?.boards || incoming.boards.length === 0) return;
      const s = get();
      const liveTerminalById = new Map<string, TerminalNodeData>();
      for (const board of s.boards) {
        for (const n of board.nodes || []) {
          if (n.type === 'terminalNode') {
            liveTerminalById.set(n.id, n.data as unknown as TerminalNodeData);
          }
        }
      }

      const mergedBoards: BoardWorkspace[] = incoming.boards.map((b) => ({
        ...b,
        nodes: (b.nodes || []).map((n) => {
          if (n.type !== 'terminalNode') return n;
          const live = liveTerminalById.get(n.id);
          if (!live) return n;
          const incomingData = n.data as unknown as TerminalNodeData;
          return {
            ...n,
            data: {
              ...incomingData,
              pid: live.pid,
              incarnationId: live.incarnationId,
              envInjected: live.envInjected,
              attentionId: live.attentionId,
              lastLines: live.lastLines,
              advertisedUrls: live.advertisedUrls,
              state: live.state,
              stateReason: live.stateReason,
              lifecycle: live.lifecycle,
              evidenceSource: live.evidenceSource,
              evidenceUpdatedAt: live.evidenceUpdatedAt,
              lastOutputAt: live.lastOutputAt,
              lastError: live.lastError,
            },
          };
        }),
      }));

      const targetBoard =
        mergedBoards.find((b) => b.id === s.activeBoardId) ||
        mergedBoards.find((b) => b.id === incoming.activeBoardId) ||
        mergedBoards[0];

      const counts = computeAgentCounts(targetBoard.nodes || []);
      const globalCounts = computeGlobalAgentCounts(mergedBoards);

      set({
        boards: mergedBoards,
        activeBoardId: targetBoard.id,
        nodes: targetBoard.nodes || [],
        edges: targetBoard.edges || [],
        plans: incoming.plans ?? s.plans,
        ...counts,
        ...globalCounts,
      });

      // Mirror to localStorage only; avoid scheduling PUT /api/boards echo loop back to backend
      commitLocalState(
        buildPersistedState({
          ...s,
          activeBoardId: targetBoard.id,
          boards: mergedBoards,
          plans: incoming.plans ?? s.plans,
        }),
        { get, set }
      );
    },

    persistState: () => {
      const s = get();
      if (s.boards.length === 0) return;
      const payload = buildPersistedState(s);
      commitLocalState(payload, { get, set });
      ptySocket.saveBoardsState(payload).catch(() => {});
    },
  };
};
