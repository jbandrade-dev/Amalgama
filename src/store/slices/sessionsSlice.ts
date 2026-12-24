import type { Node } from '@xyflow/react';
import type { TerminalNodeData } from '../../types';
import { computeAgentCounts, computeGlobalAgentCounts, syncBoards } from '../helpers';
import type { Slice, SessionsSlice } from '../types';

export const createSessionsSlice: Slice<SessionsSlice> = (set, get) => {
  const syncActiveBoard = (nextNodes: Node[]) => syncBoards(get(), nextNodes);

  return {
    updateTerminalState: (id, state, reason, lastLines, pid, meta) => {
      const s = get();
      let changed = false;
      const updateNode = (node: Node): Node => {
        if (node.id !== id || node.type !== 'terminalNode') return node;
        const prev = node.data as unknown as TerminalNodeData;
        const nextLines = lastLines ?? prev.lastLines;
        const nextPid = pid ?? prev.pid;
        const nextReason = reason ?? prev.stateReason;
        const nextInc = meta?.incarnationId ?? prev.incarnationId;
        const nextEnvInjected = meta?.envInjected ?? prev.envInjected;
        const nextIsoProfile = meta?.isolationProfileId ?? prev.isolationProfileId;
        const nextVaultCount = meta?.vaultSecretsInjected ?? prev.vaultSecretsInjected;
        const nextLifecycle = meta?.lifecycle ?? (state === 'EXITED' ? 'exited' : 'running');
        const nextSource = meta?.evidenceSource ?? prev.evidenceSource;
        const nextEvidenceAt = meta?.evidenceUpdatedAt ?? prev.evidenceUpdatedAt;
        const nextLastOut = meta?.lastOutputAt ?? prev.lastOutputAt;
        const nextAttentionId =
          state === 'NEEDS_YOU' ? (meta?.attentionId ?? prev.attentionId) : undefined;

        if (
          prev.state === state &&
          prev.stateReason === nextReason &&
          prev.pid === nextPid &&
          prev.lastLines === nextLines &&
          prev.incarnationId === nextInc &&
          prev.envInjected === nextEnvInjected &&
          prev.isolationProfileId === nextIsoProfile &&
          prev.vaultSecretsInjected === nextVaultCount &&
          prev.lifecycle === nextLifecycle &&
          prev.evidenceSource === nextSource &&
          prev.evidenceUpdatedAt === nextEvidenceAt &&
          prev.lastOutputAt === nextLastOut &&
          prev.attentionId === nextAttentionId &&
          !prev.lastError
        ) {
          return node;
        }
        changed = true;
        return {
          ...node,
          data: {
            ...prev,
            state,
            stateReason: nextReason,
            lastLines: nextLines,
            pid: nextPid,
            incarnationId: nextInc,
            envInjected: nextEnvInjected,
            isolationProfileId: nextIsoProfile,
            vaultSecretsInjected: nextVaultCount,
            lifecycle: nextLifecycle,
            evidenceSource: nextSource,
            evidenceUpdatedAt: nextEvidenceAt,
            lastOutputAt: nextLastOut,
            attentionId: nextAttentionId,
            lastError: undefined,
          } satisfies TerminalNodeData,
        };
      };

      const nextBoards = s.boards.map((b) => ({
        ...b,
        nodes: (b.nodes || []).map(updateNode),
      }));

      if (!changed) return;
      const activeBoard = nextBoards.find((b) => b.id === s.activeBoardId);
      const nextActiveNodes = activeBoard ? activeBoard.nodes : s.nodes.map(updateNode);
      const counts = computeAgentCounts(nextActiveNodes);
      const globalCounts = computeGlobalAgentCounts(nextBoards);
      set({
        nodes: nextActiveNodes,
        boards: nextBoards,
        ...counts,
        ...globalCounts,
      });
    },

    updateTerminalLines: (id, lastLines) => {
      const s = get();
      let changed = false;
      const updateNode = (node: Node): Node => {
        if (node.id !== id || node.type !== 'terminalNode') return node;
        const prev = node.data as unknown as TerminalNodeData;
        changed = true;
        return {
          ...node,
          data: {
            ...prev,
            lastLines,
            lastOutputAt: Date.now(),
          } satisfies TerminalNodeData,
        };
      };
      const nextBoards = s.boards.map((b) => ({
        ...b,
        nodes: (b.nodes || []).map(updateNode),
      }));
      if (!changed) return;
      const activeBoard = nextBoards.find((b) => b.id === s.activeBoardId);
      set({
        nodes: activeBoard ? activeBoard.nodes : s.nodes.map(updateNode),
        boards: nextBoards,
      });
    },

    setTerminalError: (id, message) => {
      const s = get();
      let changed = false;
      const updateNode = (node: Node): Node => {
        if (node.id !== id || node.type !== 'terminalNode') return node;
        const prev = node.data as unknown as TerminalNodeData;
        changed = true;
        return {
          ...node,
          data: {
            ...prev,
            lifecycle: 'error',
            lastError: message,
            stateReason: message,
          } satisfies TerminalNodeData,
        };
      };
      const nextBoards = s.boards.map((b) => ({
        ...b,
        nodes: (b.nodes || []).map(updateNode),
      }));
      if (!changed) return;
      const activeBoard = nextBoards.find((b) => b.id === s.activeBoardId);
      set({
        nodes: activeBoard ? activeBoard.nodes : s.nodes.map(updateNode),
        boards: nextBoards,
      });
    },

    updateTerminalUrls: (id, urls) => {
      const s = get();
      let changed = false;
      const nextNodes = s.nodes.map((node) => {
        if (node.id === id && node.type === 'terminalNode') {
          const prev = node.data as unknown as TerminalNodeData;
          const prevStr = JSON.stringify(prev.advertisedUrls || []);
          const nextStr = JSON.stringify(urls || []);
          if (prevStr === nextStr) {
            return node;
          }
          changed = true;
          return {
            ...node,
            data: {
              ...prev,
              advertisedUrls: urls,
            } satisfies TerminalNodeData,
          };
        }
        return node;
      });
      if (!changed) return;
      const updatedBoards = syncActiveBoard(nextNodes);
      set({ nodes: nextNodes, boards: updatedBoards });
    },
  };
};
