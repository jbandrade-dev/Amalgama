import type { Node, Edge } from '@xyflow/react';
import type { BoardWorkspace, TerminalNodeData } from '../../types';
import { ptySocket } from '../../services/ptySocket';
import { persistSoon } from '../persistence';
import { computeAgentCounts, computeGlobalAgentCounts, syncBoards } from '../helpers';
import type { Slice, BoardsSlice } from '../types';

export const createBoardsSlice: Slice<BoardsSlice> = (set, get) => {
  const syncActiveBoard = (nextNodes: Node[], nextEdges?: Edge[], nextCwd?: string) =>
    syncBoards(get(), nextNodes, nextEdges, nextCwd);
  const schedulePersist = () => persistSoon(get);

  return {
    boards: [],
    activeBoardId: 'board_main',
    nodes: [],
    edges: [],
    selectedNodeId: null,
    projectCwd: 'D:\\jotabdev\\canvas-infinity',
    workingCount: 0,
    needsYouCount: 0,
    restingCount: 0,
    globalWorkingCount: 0,
    globalNeedsYouCount: 0,
    globalRestingCount: 0,

    switchBoard: (boardId) => {
      const s = get();
      if (boardId === s.activeBoardId) return;
      const target = s.boards.find((b) => b.id === boardId);
      if (!target) return;
      const nextBoards = s.boards;
      const counts = computeAgentCounts(target.nodes);
      const globalCounts = computeGlobalAgentCounts(nextBoards);
      set({
        activeBoardId: target.id,
        nodes: target.nodes,
        edges: target.edges,
        projectCwd: target.cwd,
        selectedNodeId: null,
        ...counts,
        ...globalCounts,
      });
      ptySocket.fetchGitStatus(target.cwd).then((git) => set({ gitStatus: git })).catch(() => {});
      schedulePersist();
    },

    focusNodeAcrossBoards: (boardId, nodeId) => {
      const s = get();
      if (boardId !== s.activeBoardId) {
        const target = s.boards.find((b) => b.id === boardId);
        if (!target) return;
        const counts = computeAgentCounts(target.nodes);
        set({
          activeBoardId: target.id,
          nodes: target.nodes,
          edges: target.edges,
          projectCwd: target.cwd,
          selectedNodeId: nodeId,
          ...counts,
        });
        ptySocket.fetchGitStatus(target.cwd).then((git) => set({ gitStatus: git })).catch(() => {});
        schedulePersist();
        return;
      }
      set({ selectedNodeId: nodeId });
    },

    createBoard: (name) => {
      const s = get();
      const idx = s.boards.length + 1;
      const id = `board_${Date.now()}`;
      const branch = s.gitStatus?.branch || 'main';
      const starterTermId = `term_${Date.now()}`;
      const starterNode: Node = {
        id: starterTermId,
        type: 'terminalNode',
        dragHandle: '.node-drag-handle',
        position: { x: 80, y: 80 },
        style: { width: 600, height: 400 },
        data: {
          id: starterTermId,
          title: `Agent 1 · ${name || `Workspace ${idx}`}`,
          shell: 'powershell',
          cwd: s.projectCwd,
          branch,
          isWorktree: false,
          state: 'RESTING',
          stateReason: 'Ready',
          lastLines: [],
        } satisfies TerminalNodeData,
      };
      const newBoard: BoardWorkspace = {
        id,
        name: name || `Workspace ${idx}`,
        cwd: s.projectCwd,
        nodes: [starterNode],
        edges: [],
        createdAt: Date.now(),
      };
      const counts = computeAgentCounts(newBoard.nodes);
      set({
        boards: [...s.boards, newBoard],
        activeBoardId: id,
        nodes: newBoard.nodes,
        edges: [],
        selectedNodeId: starterTermId,
        ...counts,
      });
      schedulePersist();
    },

    deleteBoard: (boardId) => {
      const s = get();
      if (s.boards.length <= 1) return;
      const target = s.boards.find((b) => b.id === boardId);
      if (target) {
        target.nodes.forEach((n) => {
          if (n.type === 'terminalNode') {
            ptySocket.kill(n.id);
          }
        });
      }
      const remaining = s.boards.filter((b) => b.id !== boardId);
      const nextActive =
        s.activeBoardId === boardId
          ? remaining[0]
          : remaining.find((b) => b.id === s.activeBoardId) || remaining[0];
      const counts = computeAgentCounts(nextActive.nodes);
      set({
        boards: remaining,
        activeBoardId: nextActive.id,
        nodes: nextActive.nodes,
        edges: nextActive.edges,
        projectCwd: nextActive.cwd,
        selectedNodeId: null,
        ...counts,
      });
      schedulePersist();
    },

    setProjectCwd: async (cwd) => {
      const s = get();
      const updatedBoards = syncActiveBoard(s.nodes, s.edges, cwd);
      set({ projectCwd: cwd, boards: updatedBoards });
      try {
        const git = await ptySocket.fetchGitStatus(cwd);
        set({ gitStatus: git });
      } catch {
        // ignore
      }
      schedulePersist();
    },
  };
};
