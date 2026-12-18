import type { Node, Edge } from '@xyflow/react';
import type { ThemeSlug } from '../astryx-themes';

export type AgentState = 'WORKING' | 'NEEDS_YOU' | 'RESTING' | 'EXITED';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export type EvidenceSource =
  | 'hook'
  | 'osc_title'
  | 'pty_heuristic'
  | 'operator'
  | 'exit'
  | 'system';

export type ShellType = 'powershell' | 'pwsh' | 'wsl' | 'cmd' | 'bash';

export interface AdvertisedURL {
  url: string;
  port: number;
}

export interface TerminalNodeData extends Record<string, unknown> {
  id: string;
  incarnationId?: string;
  title: string;
  shell: ShellType;
  cwd: string;
  branch?: string;
  isWorktree?: boolean;
  startupCommand?: string;
  llmRoute?: string;
  isolationProfileId?: string;
  injectVaultSecrets?: boolean;
  vaultSecretsInjected?: number;
  envInjected?: boolean;
  state: AgentState;
  stateReason?: string;
  lifecycle?: 'starting' | 'running' | 'exited' | 'error';
  evidenceSource?: EvidenceSource;
  evidenceUpdatedAt?: number;
  lastOutputAt?: number;
  attentionId?: string;
  lastError?: string;
  pid?: number;
  lastLines?: string[];
  advertisedUrls?: AdvertisedURL[];
}

export interface WebChatPreset {
  id: string;
  label: string;
  url: string;
}

export interface WebPreviewNodeData extends Record<string, unknown> {
  id: string;
  title: string;
  url: string;
  viewportMode?: 'responsive' | 'desktop' | 'mobile';
}

export interface DesktopWindowInfo {
  hwnd: string;
  title: string;
  processName: string;
  pid: number;
  width: number;
  height: number;
  minimized: boolean;
  priority: boolean;
}

export interface WindowMirrorNodeData extends Record<string, unknown> {
  id: string;
  title: string;
  hwnd?: string;
  processName?: string;
  refreshMs?: number;
  isPaused?: boolean;
}

export interface NoteNodeData extends Record<string, unknown> {
  id: string;
  title: string;
  content: string;
  tone?: 'default' | 'blue' | 'orange' | 'green' | 'purple';
}

export type CodeLanguage =
  | 'typescript'
  | 'javascript'
  | 'json'
  | 'markdown'
  | 'python'
  | 'text';

export interface CodeNodeData extends Record<string, unknown> {
  id: string;
  title: string;
  language: CodeLanguage;
  code: string;
  filePath?: string;
  savedCode?: string;
  lastSavedAt?: number;
}

export interface DiagramNodeData extends Record<string, unknown> {
  id: string;
  title: string;
  code: string;
  viewMode?: 'split' | 'preview' | 'code';
}

export interface WorkspaceFilePayload {
  path: string;
  relativePath: string;
  content: string;
  size: number;
  updatedAt: number;
}

export interface MCPToolDescriptor {
  name: string;
  description: string;
  safety: string;
  inputSchema: Record<string, unknown>;
}

export interface MCPConfigInfo {
  endpoint: string;
  stdioScript: string;
  tools: MCPToolDescriptor[];
  clientSnippet: Record<string, unknown>;
}

export interface ACPAdapterInfo {
  id: string;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  resolvedPath?: string;
}

export interface ACPPermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface ACPPermissionRequest {
  permissionId: string;
  title: string;
  toolName?: string;
  command?: string;
  options: ACPPermissionOption[];
  requestedAt: number;
}

export interface ACPEventEntry {
  id: string;
  kind: string;
  title?: string;
  text: string;
  ts: number;
}

export interface ACPSessionSnapshot {
  id: string;
  adapterId: string;
  command: string;
  args: string[];
  cwd: string;
  state: AgentState;
  stateReason: string;
  remoteSessionId?: string;
  pid: number;
  events: ACPEventEntry[];
  pendingPermission?: ACPPermissionRequest;
  createdAt: number;
  updatedAt: number;
}

export interface AgentBrowserStatus {
  cliAvailable: boolean;
  cliPath?: string;
  bridgeMode: string;
  loopbackOnly: boolean;
}

export interface BrowserSnapshotElement {
  ref: string;
  role: string;
  name: string;
  href?: string;
  inputType?: string;
}

export interface BrowserActionResult {
  ok: boolean;
  source: string;
  url?: string;
  title?: string;
  elements: BrowserSnapshotElement[];
  rawText?: string;
  message?: string;
  error?: string;
}

export interface BoardWorkspace {
  id: string;
  name: string;
  cwd: string;
  nodes: Node[];
  edges: Edge[];
  createdAt: number;
}

export interface ShellInfo {
  id: ShellType;
  label: string;
  available: boolean;
}

export interface ToolInfo {
  id: string;
  label: string;
  command: string;
  available: boolean;
}

export interface SystemInfo {
  os: string;
  arch: string;
  goVersion: string;
  cpus: number;
  defaultCwd: string;
  shells: ShellInfo[];
  tools: ToolInfo[];
  startedAt: number;
}

export interface WorktreeCreateOptions {
  copyEnvFiles?: boolean;
  runSetupHook?: boolean;
  setupCommand?: string;
}

export interface WorktreeSetupResult {
  copiedFiles?: string[];
  hookRan: boolean;
  hookScript?: string;
  hookSuccess: boolean;
  hookOutput?: string;
  hookError?: string;
}

export interface GitWorktreeInfo {
  path: string;
  head: string;
  branch: string;
  bare: boolean;
  setup?: WorktreeSetupResult;
}

export interface GitRepoStatus {
  path: string;
  isGitRepo: boolean;
  branch: string;
  dirtyFiles: number;
  worktrees: GitWorktreeInfo[];
  hasSetupHook?: boolean;
  setupHookPath?: string;
  localEnvFiles?: string[];
}

export interface DirEntryItem {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface BrowseResponse {
  currentPath: string;
  parentPath: string;
  drives: string[];
  directories: DirEntryItem[];
  isGitRepo: boolean;
}

export interface SessionSnapshot {
  id: string;
  incarnationId?: string;
  created?: boolean;
  shell: ShellType;
  cwd: string;
  state: AgentState;
  stateReason: string;
  lifecycle?: 'running' | 'exited';
  evidenceSource?: EvidenceSource;
  evidenceUpdatedAt?: number;
  lastOutputAt?: number;
  attentionId?: string;
  title?: string;
  agent?: string;
  llmRoute?: string;
  isolationProfileId?: string;
  vaultSecretsInjected?: number;
  envInjected?: boolean;
  advertisedUrls?: AdvertisedURL[];
  pid: number;
  history?: string;
  lastLines: string[];
  createdAt: number;
  bytesProcessed: number;
}

export interface HookAgentStatus {
  id: string;
  label: string;
  configPath: string;
  installed: boolean;
  snippet: string;
}

export interface HooksStatusResponse {
  executablePath: string;
  agents: HookAgentStatus[];
}

export interface EngineHealth {
  status: string;
  engine: string;
  goVersion: string;
  sessions: number;
  goroutines: number;
  heapAllocMB: number;
  uptimeMillis: number;
}

export interface PersistedAppState {
  version: number;
  activeBoardId: string;
  themeSlug: ThemeSlug;
  colorMode: 'dark' | 'light';
  boards: BoardWorkspace[];
  webChatPresets?: WebChatPreset[];
  plans?: PlanArtifact[];
}

export interface BootstrapResponse {
  /** Absent when the Electron shell supplies the token over IPC. */
  token?: string;
  system: SystemInfo;
  git: GitRepoStatus;
  savedState: PersistedAppState | null;
  activeSessions: SessionSnapshot[];
}

export interface WebChatAuthEntry {
  connected: boolean;
  cookieCount: number;
}

export interface ElectronAPI {
  isElectron: boolean;
  openDirectory: () => Promise<string | null>;
  getInitialCwd: () => Promise<string>;
  /** Engine UI token, when this Electron app started the engine. */
  getSessionToken?: () => Promise<string | null>;
  getWebChatAuthStatus?: (
    presets: WebChatPreset[]
  ) => Promise<Record<string, WebChatAuthEntry>>;
  openAuthWindow?: (url: string, title?: string) => Promise<{ ok: boolean }>;
  clearWebChatSession?: (url: string) => Promise<{ ok: boolean }>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export type LLMProviderType =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openai-compatible'
  | 'ollama'
  | 'magpie';

export interface LLMProviderConfig {
  id: string;
  name: string;
  type: LLMProviderType;
  baseUrl: string;
  apiKey: string;
  hasApiKey?: boolean;
  models: string[];
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface LLMRouteTarget {
  providerId: string;
  model: string;
}

export interface LLMRouteConfig {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  targets: LLMRouteTarget[];
  createdAt?: string;
  updatedAt?: string;
}

export interface LLMMaskingConfig {
  enabled: boolean;
  protectEnv: boolean;
  extraPatterns: string[];
  minSecretLength: number;
  detectedEnvCount?: number;
  maskedSecretsTotal?: number;
}

export interface LLMTestResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  models: string[];
  message: string;
}

export interface LLMDiscoveryServiceInfo {
  found: boolean;
  url: string;
  status: number;
  latencyMs: number;
  version?: string;
  models: string[];
  error?: string;
}

export interface LLMDiscoveryResult {
  ollama: LLMDiscoveryServiceInfo;
  magpie: LLMDiscoveryServiceInfo;
}

export interface LLMUsageEntry {
  id: string;
  timestamp: string;
  sessionId: string;
  route: string;
  requestedModel: string;
  providerId: string;
  providerName: string;
  model: string;
  protocol: string;
  failover: boolean;
  status: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  maskedSecrets: number;
  error?: string;
}

export interface LLMUsageStats {
  totalRequests: number;
  failoverCount: number;
  failoverRate: number;
  errorCount: number;
  avgLatencyMs: number;
  totalTokens: number;
  totalMaskedSecrets: number;
}

export interface LLMUsageResponse {
  entries: LLMUsageEntry[];
  stats: LLMUsageStats;
}

export interface NtfyConfig {
  enabled: boolean;
  serverUrl: string;
  topic: string;
  token?: string;
  hasToken?: boolean;
  notifyOnNeedsYou: boolean;
  notifyOnExit: boolean;
  cooldownSec: number;
}

export interface NtfyTestResult {
  ok: boolean;
  status: number;
  message: string;
}

export interface PlanComment {
  id: string;
  sectionId: string;
  author: 'operator' | 'agent';
  body: string;
  createdAt: number;
}

export interface PlanSection {
  id: string;
  title: string;
  content: string;
}

export interface PlanApproval {
  revision: number;
  approvedAt: number;
}

export interface PlanArtifact {
  id: string;
  title: string;
  boardId: string;
  nodeId?: string;
  revision: number;
  sections: PlanSection[];
  comments: PlanComment[];
  approval: PlanApproval | null;
  supersededApproval?: PlanApproval | null;
  updatedAt: number;
}

export interface IsolationRuntimeInfo {
  id: string;
  label: string;
  isolationLevel:
    | 'microvm'
    | 'system-container'
    | 'oci-container'
    | 'linux-subsystem'
    | 'filesystem-only'
    | 'none';
  available: boolean;
  binaryPath?: string;
  supportsCheckpoint: boolean;
  supportsLiveFork: boolean;
  supportsDiskBranch: boolean;
  notes: string;
  enforced?: boolean;
}

export interface IsolationProfile {
  id: string;
  name: string;
  runtime: string;
  image?: string;
  networkPolicy: 'loopback-only' | 'restricted' | 'host';
  readOnlyRoot: boolean;
  gitProxyEnabled: boolean;
  injectVaultSecrets: boolean;
  cpuLimit?: number;
  memoryLimitMB?: number;
  pidsLimit?: number;
  createdAt?: number;
}

export interface SessionCheckpoint {
  id: string;
  label: string;
  summary: string;
  gitBranch?: string;
  gitHead?: string;
  lastLines?: string[];
  createdAt: number;
}

export interface SessionRecord {
  id: string;
  sourceSessionId?: string;
  parentId?: string;
  forkedFromCheckpointId?: string;
  title: string;
  kind: 'pty' | 'acp' | string;
  cwd: string;
  branch?: string;
  isolationProfileId?: string;
  llmRoute?: string;
  handoffPrompt?: string;
  checkpoints: SessionCheckpoint[];
  createdAt: number;
  updatedAt: number;
}

export interface VaultSecretMapping {
  id: string;
  envVar: string;
  secretPath: string;
  secretKey: string;
  enabled: boolean;
}

export interface OpenBaoConfig {
  enabled: boolean;
  address: string;
  namespace?: string;
  mountPath: string;
  token?: string;
  hasToken?: boolean;
  mappings: VaultSecretMapping[];
}

export interface OpenBaoTestResult {
  ok: boolean;
  status: number;
  resolvedKeys: number;
  message: string;
}

export interface GitGuardGrant {
  id: string;
  branch: string;
  reason: string;
  expiresAt: number;
  used: boolean;
}

export interface GitGuardAuditEntry {
  id: string;
  ts: number;
  branch: string;
  forcePush: boolean;
  allowed: boolean;
  reason: string;
  rule: string;
}

export interface GitGuardConfig {
  enabled: boolean;
  protectedBranches: string[];
  blockForcePush: boolean;
  blockSecretPatterns: boolean;
  grants: GitGuardGrant[];
  auditLog: GitGuardAuditEntry[];
  hookInstalled?: boolean;
}

export interface GitGuardDecision {
  allowed: boolean;
  rule: string;
  reason: string;
  grantId?: string;
}

// LLM gateway session budget and cache-token telemetry.
export interface LLMBudgetConfig {
  enabled: boolean;
  requestsPerMinute: number | null;
  tokensPerHour: number | null;
  tokensPerDay: number | null;
}

export type LLMBudgetDimension = 'requestsPerMinute' | 'tokensPerHour' | 'tokensPerDay';

export interface LLMBudgetSessionUsage {
  sessionId: string;
  requestsLastMinute: number;
  tokensLastHour: number;
  tokensLastDay: number;
  percent: Record<LLMBudgetDimension, number | null>;
}

export interface LLMBudgetWarning {
  sessionId: string;
  dimension: LLMBudgetDimension;
  percent: number;
  message: string;
}

export interface LLMBudgetSnapshot extends LLMBudgetConfig {
  sessions: LLMBudgetSessionUsage[];
  warnings: LLMBudgetWarning[];
}

// Declaration merging: new optional fields on the existing usage types.
export interface LLMUsageEntry {
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface LLMUsageStats {
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface LLMUsageResponse {
  budget?: LLMBudgetSnapshot;
}
