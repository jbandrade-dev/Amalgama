import type { StateCreator } from 'zustand';
import type { Node, Edge, NodeChange, EdgeChange } from '@xyflow/react';
import type { ThemeSlug } from '../astryx-themes';
import type {
  AdvertisedURL,
  AgentState,
  BoardWorkspace,
  CodeLanguage,
  CodeNodeData,
  ConnectionState,
  DiagramNodeData,
  EngineHealth,
  GitRepoStatus,
  LLMMaskingConfig,
  LLMProviderConfig,
  LLMRouteConfig,
  NoteNodeData,
  PersistedAppState,
  PlanArtifact,
  ShellType,
  SystemInfo,
  TerminalNodeData,
  WebChatPreset,
  WebPreviewNodeData,
  WindowMirrorNodeData,
} from '../types';
import type { StatusEventMeta } from '../services/ptySocket';

export interface BoardsSlice {
  boards: BoardWorkspace[];
  activeBoardId: string;
  nodes: Node[];
  edges: Edge[];
  selectedNodeId: string | null;
  projectCwd: string;
  workingCount: number;
  needsYouCount: number;
  restingCount: number;
  globalWorkingCount: number;
  globalNeedsYouCount: number;
  globalRestingCount: number;
  switchBoard: (boardId: string) => void;
  createBoard: (name?: string) => void;
  deleteBoard: (boardId: string) => void;
  setProjectCwd: (cwd: string) => Promise<void>;
  focusNodeAcrossBoards: (boardId: string, nodeId: string) => void;
}

export interface PreferencesSlice {
  themeSlug: ThemeSlug;
  colorMode: 'dark' | 'light';
  webChatPresets: WebChatPreset[];
  isInspectorOpen: boolean;
  isCommandPaletteOpen: boolean;
  isFolderBrowserOpen: boolean;
  isNewAgentModalOpen: boolean;
  isLLMControlOpen: boolean;
  llmProviders: LLMProviderConfig[];
  llmRoutes: LLMRouteConfig[];
  llmDefaultRoute: string;
  llmMasking: LLMMaskingConfig;
  setThemeSlug: (slug: ThemeSlug) => void;
  setColorMode: (mode: 'dark' | 'light') => void;
  setInspectorOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setFolderBrowserOpen: (open: boolean) => void;
  setNewAgentModalOpen: (open: boolean) => void;
  setLLMControlOpen: (open: boolean) => void;
  refreshLLMConfig: () => Promise<void>;
  setNodeLLMRoute: (id: string, llmRoute: string) => void;
  addWebChatPreset: (label: string, url: string) => void;
  removeWebChatPreset: (id: string) => void;
}

export interface RuntimeSlice {
  isPTYConnected: boolean;
  connectionState: ConnectionState;
  bootstrapped: boolean;
  systemInfo: SystemInfo | null;
  gitStatus: GitRepoStatus | null;
  engineHealth: EngineHealth | null;
  isCompactZoom: boolean;
  zoomPercent: number;
  setPTYConnected: (connected: boolean) => void;
  setConnectionState: (state: ConnectionState) => void;
  setGitStatus: (git: GitRepoStatus) => void;
  setEngineHealth: (health: EngineHealth) => void;
  updateViewportZoom: (zoom: number) => void;
}

export interface PlansSlice {
  plans: PlanArtifact[];
  createPlan: (title: string, nodeId?: string) => string;
  updatePlanSection: (planId: string, sectionId: string, title: string, content: string) => void;
  addPlanSection: (planId: string, title: string, content?: string) => void;
  addPlanComment: (planId: string, sectionId: string, body: string) => void;
  approvePlanRevision: (planId: string) => void;
  deletePlan: (planId: string) => void;
  createHandoffNoteFromPlan: (planId: string) => string | null;
}

export interface PersistenceSlice {
  /** True while the browser refuses localStorage writes (quota exceeded). */
  storageQuotaExceeded: boolean;
  hydrateFromBootstrap: (
    saved: PersistedAppState | null,
    defaultCwd: string,
    system: SystemInfo,
    git: GitRepoStatus
  ) => void;
  applyExternalCanvasSync: (incoming: PersistedAppState) => void;
  persistState: () => void;
}

export interface NodesSlice {
  onNodesChange: (changes: NodeChange[]) => void;
  onEdgesChange: (changes: EdgeChange[]) => void;
  setSelectedNodeId: (id: string | null) => void;

  addTerminalNode: (params?: {
    shell?: ShellType;
    title?: string;
    cwd?: string;
    branch?: string;
    isWorktree?: boolean;
    startupCommand?: string;
    llmRoute?: string;
    isolationProfileId?: string;
    injectVaultSecrets?: boolean;
    x?: number;
    y?: number;
  }) => string;

  addWebPreviewNode: (params?: {
    url?: string;
    title?: string;
    x?: number;
    y?: number;
  }) => string;

  addNoteNode: (params?: {
    title?: string;
    content?: string;
    tone?: NoteNodeData['tone'];
    x?: number;
    y?: number;
  }) => string;

  addCodeNode: (params?: {
    title?: string;
    language?: CodeLanguage;
    code?: string;
    filePath?: string;
    x?: number;
    y?: number;
  }) => string;

  addDiagramNode: (params?: {
    title?: string;
    code?: string;
    viewMode?: DiagramNodeData['viewMode'];
    x?: number;
    y?: number;
  }) => string;

  addWindowMirrorNode: (params?: {
    hwnd?: string;
    title?: string;
    processName?: string;
    x?: number;
    y?: number;
  }) => string;

  openOrFocusPreviewForUrl: (url: string, sourceNodeId?: string) => string;
  openOrSwitchWebChat: (preset: WebChatPreset) => string;
  removeNode: (id: string) => void;
  detachNode: (id: string) => void;
  updateNodeData: (
    id: string,
    partial: Partial<
      | TerminalNodeData
      | WebPreviewNodeData
      | NoteNodeData
      | CodeNodeData
      | DiagramNodeData
      | WindowMirrorNodeData
    >
  ) => void;
  autoArrangeGrid: () => void;
}

export interface SessionsSlice {
  updateTerminalState: (
    id: string,
    state: AgentState,
    reason?: string,
    lastLines?: string[],
    pid?: number,
    meta?: StatusEventMeta
  ) => void;
  updateTerminalLines: (id: string, lastLines: string[]) => void;
  setTerminalError: (id: string, message: string) => void;
  updateTerminalUrls: (id: string, urls: AdvertisedURL[]) => void;
}

export type CanvasState = BoardsSlice &
  PreferencesSlice &
  RuntimeSlice &
  PlansSlice &
  PersistenceSlice &
  NodesSlice &
  SessionsSlice;

export type Slice<T> = StateCreator<CanvasState, [], [], T>;
