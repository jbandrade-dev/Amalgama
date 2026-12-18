import type { Node, Edge } from '@xyflow/react';
import type {
  BoardWorkspace,
  NoteNodeData,
  TerminalNodeData,
  WebChatPreset,
} from '../types';

export const DEFAULT_WEB_CHAT_PRESETS: WebChatPreset[] = [
  { id: 'claude', label: 'Claude', url: 'https://claude.ai' },
  { id: 'chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com' },
  { id: 'gemini', label: 'Gemini', url: 'https://gemini.google.com' },
  { id: 'grok', label: 'Grok', url: 'https://grok.com' },
  { id: 'perplexity', label: 'Perplexity', url: 'https://www.perplexity.ai' },
];

export function createInitialStarterNodes(cwd: string, branch: string): Node[] {
  const term1Id = 'term_starter_primary';
  const term2Id = 'term_starter_secondary';
  const noteId = 'note_starter_guide';

  const term1Data: TerminalNodeData = {
    id: term1Id,
    title: 'Primary Agent · PowerShell',
    shell: 'powershell',
    cwd,
    branch,
    isWorktree: false,
    state: 'RESTING',
    stateReason: 'Ready',
    lastLines: [],
  };

  const term2Data: TerminalNodeData = {
    id: term2Id,
    title: 'Linux Agent · WSL2',
    shell: 'wsl',
    cwd,
    branch,
    isWorktree: false,
    state: 'RESTING',
    stateReason: 'Ready',
    lastLines: [],
  };

  const noteData: NoteNodeData = {
    id: noteId,
    title: 'Mission Brief & Shortcuts',
    content:
      '• Ctrl+K abre a Command Palette\n• Roda do mouse dentro do terminal rola o histórico (sem dar zoom no canvas)\n• Clique em "Needs You" no dock inferior para focar agentes aguardando confirmação\n• Ative Git Worktree ao criar um agente para isolar branches em paralelo',
    tone: 'blue',
  };

  return [
    {
      id: term1Id,
      type: 'terminalNode',
      dragHandle: '.node-drag-handle',
      position: { x: 60, y: 70 },
      style: { width: 600, height: 400 },
      data: term1Data,
    },
    {
      id: term2Id,
      type: 'terminalNode',
      dragHandle: '.node-drag-handle',
      position: { x: 700, y: 70 },
      style: { width: 600, height: 400 },
      data: term2Data,
    },
    {
      id: noteId,
      type: 'noteNode',
      dragHandle: '.node-drag-handle',
      position: { x: 60, y: 500 },
      style: { width: 460, height: 220 },
      data: noteData,
    },
  ];
}

export function computeAgentCounts(nodes: Node[]) {
  let workingCount = 0;
  let needsYouCount = 0;
  let restingCount = 0;
  for (const n of nodes) {
    if (n.type === 'terminalNode') {
      const d = n.data as unknown as TerminalNodeData;
      if (d.state === 'WORKING') workingCount++;
      else if (d.state === 'NEEDS_YOU') needsYouCount++;
      else if (d.state === 'RESTING') restingCount++;
    }
  }
  return { workingCount, needsYouCount, restingCount };
}

export function computeGlobalAgentCounts(boards: BoardWorkspace[]) {
  let globalWorkingCount = 0;
  let globalNeedsYouCount = 0;
  let globalRestingCount = 0;
  for (const b of boards) {
    for (const n of b.nodes || []) {
      if (n.type === 'terminalNode') {
        const d = n.data as unknown as TerminalNodeData;
        if (d.state === 'WORKING') globalWorkingCount++;
        else if (d.state === 'NEEDS_YOU') globalNeedsYouCount++;
        else if (d.state === 'RESTING') globalRestingCount++;
      }
    }
  }
  return { globalWorkingCount, globalNeedsYouCount, globalRestingCount };
}

/** Writes the active board's nodes/edges/cwd back into `boards`. */
export function syncBoards(
  state: { boards: BoardWorkspace[]; activeBoardId: string; edges: Edge[]; projectCwd: string },
  nextNodes: Node[],
  nextEdges?: Edge[],
  nextCwd?: string
): BoardWorkspace[] {
  const edgesToUse = nextEdges ?? state.edges;
  const cwdToUse = nextCwd ?? state.projectCwd;
  return state.boards.map((b) =>
    b.id === state.activeBoardId ? { ...b, nodes: nextNodes, edges: edgesToUse, cwd: cwdToUse } : b
  );
}
