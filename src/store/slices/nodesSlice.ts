import { applyNodeChanges, applyEdgeChanges, type Node, type Edge } from '@xyflow/react';
import type {
  CodeNodeData,
  DiagramNodeData,
  NoteNodeData,
  TerminalNodeData,
  WebPreviewNodeData,
  WindowMirrorNodeData,
} from '../../types';
import { ptySocket } from '../../services/ptySocket';
import { persistSoon } from '../persistence';
import { computeAgentCounts, computeGlobalAgentCounts, syncBoards } from '../helpers';
import type { Slice, NodesSlice } from '../types';

export const createNodesSlice: Slice<NodesSlice> = (set, get) => {
  const syncActiveBoard = (nextNodes: Node[], nextEdges?: Edge[], nextCwd?: string) =>
    syncBoards(get(), nextNodes, nextEdges, nextCwd);
  const schedulePersist = () => persistSoon(get);

  return {
    onNodesChange: (changes) => {
      const nextNodes = applyNodeChanges(changes, get().nodes);
      const updatedBoards = syncActiveBoard(nextNodes);
      set({ nodes: nextNodes, boards: updatedBoards });
      if (changes.some((c) => c.type === 'position' || c.type === 'dimensions' || c.type === 'remove')) {
        schedulePersist();
      }
    },

    onEdgesChange: (changes) => {
      const nextEdges = applyEdgeChanges(changes, get().edges);
      const updatedBoards = syncActiveBoard(get().nodes, nextEdges);
      set({ edges: nextEdges, boards: updatedBoards });
      schedulePersist();
    },

    setSelectedNodeId: (selectedNodeId) => set({ selectedNodeId }),

    addTerminalNode: ({
      shell = 'powershell',
      title,
      cwd,
      branch,
      isWorktree = false,
      startupCommand,
      llmRoute,
      isolationProfileId,
      injectVaultSecrets,
      x,
      y,
    } = {}) => {
      const s = get();
      const id = `term_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const termCount = s.nodes.filter((n) => n.type === 'terminalNode').length + 1;
      const posX = x ?? 80 + ((s.nodes.length % 3) * 640);
      const posY = y ?? 80 + Math.floor(s.nodes.length / 3) * 440;

      const data: TerminalNodeData = {
        id,
        title: title || `Agent ${termCount} · ${shell.toUpperCase()}`,
        shell,
        cwd: cwd || s.projectCwd,
        branch: branch || s.gitStatus?.branch || 'main',
        isWorktree,
        startupCommand,
        llmRoute: llmRoute || undefined,
        isolationProfileId: isolationProfileId || undefined,
        injectVaultSecrets: injectVaultSecrets || undefined,
        state: 'RESTING',
        stateReason: 'Ready',
        lastLines: [],
      };

      const newNode: Node = {
        id,
        type: 'terminalNode',
        dragHandle: '.node-drag-handle',
        position: { x: posX, y: posY },
        style: { width: 600, height: 400 },
        data,
      };

      const nextNodes = [...s.nodes, newNode];
      const updatedBoards = syncActiveBoard(nextNodes);
      const counts = computeAgentCounts(nextNodes);
      const globalCounts = computeGlobalAgentCounts(updatedBoards);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: id,
        ...counts,
        ...globalCounts,
      });
      schedulePersist();
      return id;
    },

    addWebPreviewNode: ({ url = 'http://localhost:3000', title, x, y } = {}) => {
      const s = get();
      const id = `web_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const posX = x ?? 120 + ((s.nodes.length % 3) * 640);
      const posY = y ?? 100 + Math.floor(s.nodes.length / 3) * 440;

      const data: WebPreviewNodeData = {
        id,
        title: title || 'Live Web Preview',
        url,
        viewportMode: 'responsive',
      };

      const newNode: Node = {
        id,
        type: 'webPreviewNode',
        dragHandle: '.node-drag-handle',
        position: { x: posX, y: posY },
        style: { width: 640, height: 440 },
        data,
      };

      const nextNodes = [...s.nodes, newNode];
      const updatedBoards = syncActiveBoard(nextNodes);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: id,
      });
      schedulePersist();
      return id;
    },

    addNoteNode: ({ title, content, tone = 'default', x, y } = {}) => {
      const s = get();
      const id = `note_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const posX = x ?? 140 + ((s.nodes.length % 3) * 480);
      const posY = y ?? 140 + Math.floor(s.nodes.length / 3) * 300;

      const data: NoteNodeData = {
        id,
        title: title || 'Context / Prompt Spec',
        content: content || 'Anote tarefas, portas ou instruções da sprint aqui...',
        tone,
      };

      const newNode: Node = {
        id,
        type: 'noteNode',
        dragHandle: '.node-drag-handle',
        position: { x: posX, y: posY },
        style: { width: 420, height: 240 },
        data,
      };

      const nextNodes = [...s.nodes, newNode];
      const updatedBoards = syncActiveBoard(nextNodes);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: id,
      });
      schedulePersist();
      return id;
    },

    addCodeNode: ({ title, language = 'typescript', code, filePath, x, y } = {}) => {
      const s = get();
      const id = `code_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const posX = x ?? 120 + ((s.nodes.length % 3) * 580);
      const posY = y ?? 110 + Math.floor(s.nodes.length / 3) * 440;

      const defaultCode =
        code ??
        `// Scratchpad · carregue um arquivo do workspace acima ou edite direto\nexport async function checkReady(endpoint: string) {\n  const res = await fetch(endpoint);\n  return res.ok;\n}\n`;

      const data: CodeNodeData = {
        id,
        title: title || (filePath ? filePath.split(/[/\\]/).pop() || 'Code Editor' : 'Code Scratchpad'),
        language,
        code: defaultCode,
        filePath,
        savedCode: filePath ? defaultCode : undefined,
      };

      const newNode: Node = {
        id,
        type: 'codeNode',
        dragHandle: '.node-drag-handle',
        position: { x: posX, y: posY },
        style: { width: 560, height: 420 },
        data,
      };

      const nextNodes = [...s.nodes, newNode];
      const updatedBoards = syncActiveBoard(nextNodes);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: id,
      });
      schedulePersist();
      return id;
    },

    addDiagramNode: ({ title, code, viewMode = 'split', x, y } = {}) => {
      const s = get();
      const id = `diagram_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const posX = x ?? 140 + ((s.nodes.length % 3) * 620);
      const posY = y ?? 120 + Math.floor(s.nodes.length / 3) * 460;

      const defaultDiagram =
        code ??
        `flowchart LR\n  O[Operator] -->|Approve| C[Canvas Infinity]\n  C -->|MCP / ACP| A[Structured Agent]\n  A -->|Snapshot @eN| B[Loopback Browser]`;

      const data: DiagramNodeData = {
        id,
        title: title || 'Mermaid Diagram',
        code: defaultDiagram,
        viewMode,
      };

      const newNode: Node = {
        id,
        type: 'diagramNode',
        dragHandle: '.node-drag-handle',
        position: { x: posX, y: posY },
        style: { width: 640, height: 460 },
        data,
      };

      const nextNodes = [...s.nodes, newNode];
      const updatedBoards = syncActiveBoard(nextNodes);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: id,
      });
      schedulePersist();
      return id;
    },

    addWindowMirrorNode: ({ hwnd, title, processName, x, y } = {}) => {
      const s = get();
      const id = `win_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const posX = x ?? 140 + ((s.nodes.length % 3) * 560);
      const posY = y ?? 110 + Math.floor(s.nodes.length / 3) * 400;

      const data: WindowMirrorNodeData = {
        id,
        title: title || 'Desktop App Mirror',
        hwnd,
        processName,
        refreshMs: 1500,
        isPaused: false,
      };

      const newNode: Node = {
        id,
        type: 'windowMirrorNode',
        dragHandle: '.node-drag-handle',
        position: { x: posX, y: posY },
        style: { width: 520, height: 360 },
        data,
      };

      const nextNodes = [...s.nodes, newNode];
      const updatedBoards = syncActiveBoard(nextNodes);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: id,
      });
      schedulePersist();
      return id;
    },

    openOrSwitchWebChat: (preset) => {
      const s = get();
      // Prefer selected webPreviewNode if one is selected; otherwise reuse first webPreviewNode or create one
      const selectedPreview = s.nodes.find(
        (n) => n.id === s.selectedNodeId && n.type === 'webPreviewNode'
      );
      const targetNode =
        selectedPreview || s.nodes.find((n) => n.type === 'webPreviewNode');

      if (targetNode) {
        get().updateNodeData(targetNode.id, {
          url: preset.url,
          title: `${preset.label} · Web`,
        });
        set({ selectedNodeId: targetNode.id });
        return targetNode.id;
      }

      return get().addWebPreviewNode({
        url: preset.url,
        title: `${preset.label} · Web`,
      });
    },

    removeNode: (id) => {
      const s = get();
      const target = s.nodes.find((n) => n.id === id);
      if (target?.type === 'terminalNode') {
        ptySocket.kill(id);
      }
      const nextNodes = s.nodes.filter((n) => n.id !== id);
      const updatedBoards = syncActiveBoard(nextNodes);
      const counts = computeAgentCounts(nextNodes);
      const globalCounts = computeGlobalAgentCounts(updatedBoards);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: s.selectedNodeId === id ? null : s.selectedNodeId,
        ...counts,
        ...globalCounts,
      });
      schedulePersist();
    },

    detachNode: (id) => {
      const s = get();
      const nextNodes = s.nodes.filter((n) => n.id !== id);
      const updatedBoards = syncActiveBoard(nextNodes);
      const counts = computeAgentCounts(nextNodes);
      const globalCounts = computeGlobalAgentCounts(updatedBoards);
      set({
        nodes: nextNodes,
        boards: updatedBoards,
        selectedNodeId: s.selectedNodeId === id ? null : s.selectedNodeId,
        ...counts,
        ...globalCounts,
      });
      schedulePersist();
    },

    openOrFocusPreviewForUrl: (targetUrl, sourceNodeId) => {
      const s = get();
      const norm = targetUrl.replace(/\/+$/, '').toLowerCase();
      const existing = s.nodes.find((n) => {
        if (n.type !== 'webPreviewNode') return false;
        const d = n.data as unknown as WebPreviewNodeData;
        return (d.url || '').replace(/\/+$/, '').toLowerCase() === norm;
      });
      if (existing) {
        set({ selectedNodeId: existing.id });
        return existing.id;
      }

      const sourceNode = sourceNodeId ? s.nodes.find((n) => n.id === sourceNodeId) : undefined;
      const x = sourceNode ? sourceNode.position.x + 630 : undefined;
      const y = sourceNode ? sourceNode.position.y : undefined;
      let portLabel = targetUrl;
      try {
        const u = new URL(targetUrl);
        portLabel = `Preview · :${u.port || '80'}`;
      } catch {
        // fallback to targetUrl
      }

      return get().addWebPreviewNode({
        url: targetUrl,
        title: portLabel,
        x,
        y,
      });
    },

    updateNodeData: (id, partial) => {
      const s = get();
      const nextNodes = s.nodes.map((node) =>
        node.id === id ? { ...node, data: { ...node.data, ...partial } } : node
      );
      const updatedBoards = syncActiveBoard(nextNodes);
      set({ nodes: nextNodes, boards: updatedBoards });
      schedulePersist();
    },

    autoArrangeGrid: () => {
      const s = get();
      const cols = Math.max(2, Math.ceil(Math.sqrt(s.nodes.length)));
      const arranged = s.nodes.map((node, i) => ({
        ...node,
        position: {
          x: 60 + (i % cols) * 650,
          y: 70 + Math.floor(i / cols) * 450,
        },
      }));
      const updatedBoards = syncActiveBoard(arranged);
      set({ nodes: arranged, boards: updatedBoards });
      schedulePersist();
    },
  };
};
