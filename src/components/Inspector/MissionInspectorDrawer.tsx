import React, { Suspense, lazy, useEffect, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Badge } from '@astryxdesign/core/Badge';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Token } from '@astryxdesign/core/Token';
import { Divider } from '@astryxdesign/core/Divider';
import { List, ListItem } from '@astryxdesign/core/List';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { TabList, Tab } from '@astryxdesign/core/TabList';
import { Switch } from '@astryxdesign/core/Switch';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Banner } from '@astryxdesign/core/Banner';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Bell,
  BellRing,
  Check,
  Copy,
  Cpu,
  Crosshair,
  Database,
  Download,
  FileText,
  GitBranch,
  Globe,
  KeyRound,
  LogIn,
  LogOut,
  Plug,
  Plus,
  Send,
  ShieldCheck,
  Terminal,
  Trash2,
  Webhook,
} from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';
import { ErrorBoundary } from '../System/ErrorBoundary';
import { LazyFallback } from '../System/LazyFallback';
import type {
  EvidenceSource,
  HooksStatusResponse,
  NtfyConfig,
  NtfyTestResult,
  TerminalNodeData,
  WebChatAuthEntry,
  WebChatPreset,
} from '../../types';

const PlanReviewPanel = lazy(() =>
  import('./PlanReviewPanel').then((m) => ({ default: m.PlanReviewPanel }))
);
const MCPACPPanel = lazy(() => import('./MCPACPPanel').then((m) => ({ default: m.MCPACPPanel })));
const SecuritySandboxPanel = lazy(() =>
  import('./SecuritySandboxPanel').then((m) => ({ default: m.SecuritySandboxPanel }))
);
const DataBackupPanel = lazy(() =>
  import('./DataBackupPanel').then((m) => ({ default: m.DataBackupPanel }))
);

type InspectorTab = 'inbox' | 'plans' | 'mcp' | 'sandbox' | 'workspace' | 'accounts' | 'data';

function formatAge(ts?: number): string {
  if (!ts || ts <= 0) return 'agora';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 5) return 'agora';
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

function evidenceLabel(src?: EvidenceSource): { label: string; color: 'green' | 'blue' | 'orange' | 'gray' } {
  switch (src) {
    case 'hook':
      return { label: 'Hook', color: 'green' };
    case 'osc_title':
      return { label: 'OSC', color: 'blue' };
    case 'pty_heuristic':
      return { label: 'Heuristic', color: 'orange' };
    case 'operator':
      return { label: 'Operator', color: 'gray' };
    case 'exit':
      return { label: 'Exit', color: 'gray' };
    default:
      return { label: 'System', color: 'gray' };
  }
}

export const MissionInspectorDrawer: React.FC = () => {
  const isOpen = useCanvasStore((s) => s.isInspectorOpen);
  const setOpen = useCanvasStore((s) => s.setInspectorOpen);
  const boards = useCanvasStore((s) => s.boards);
  const activeBoardId = useCanvasStore((s) => s.activeBoardId);
  const focusNodeAcrossBoards = useCanvasStore((s) => s.focusNodeAcrossBoards);
  const globalNeedsYouCount = useCanvasStore((s) => s.globalNeedsYouCount);
  const plans = useCanvasStore((s) => s.plans);
  const projectCwd = useCanvasStore((s) => s.projectCwd);
  const gitStatus = useCanvasStore((s) => s.gitStatus);
  const setGitStatus = useCanvasStore((s) => s.setGitStatus);
  const systemInfo = useCanvasStore((s) => s.systemInfo);
  const engineHealth = useCanvasStore((s) => s.engineHealth);
  const addTerminalNode = useCanvasStore((s) => s.addTerminalNode);
  const webChatPresets = useCanvasStore((s) => s.webChatPresets);
  const openOrSwitchWebChat = useCanvasStore((s) => s.openOrSwitchWebChat);
  const setNewAgentModalOpen = useCanvasStore((s) => s.setNewAgentModalOpen);

  const { fitView } = useReactFlow();
  const showToast = useToast();
  const isElectron = Boolean(typeof window !== 'undefined' && window.electronAPI?.isElectron);

  const [activeTab, setActiveTab] = useState<InspectorTab>('inbox');
  const [approvingNodeId, setApprovingNodeId] = useState<string | null>(null);
  const [removingPath, setRemovingPath] = useState<string | null>(null);
  const [hooksStatus, setHooksStatus] = useState<HooksStatusResponse | null>(null);
  const [installingHook, setInstallingHook] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<Record<string, WebChatAuthEntry>>({});
  const [signingInId, setSigningInId] = useState<string | null>(null);

  const [ntfyEnabled, setNtfyEnabled] = useState(false);
  const [ntfyServerUrl, setNtfyServerUrl] = useState('https://ntfy.sh');
  const [ntfyTopic, setNtfyTopic] = useState('');
  const [ntfyToken, setNtfyToken] = useState('');
  const [ntfyCooldown, setNtfyCooldown] = useState('45');
  const [ntfyOnNeedsYou, setNtfyOnNeedsYou] = useState(true);
  const [ntfyOnExit, setNtfyOnExit] = useState(false);
  const [ntfyError, setNtfyError] = useState<string | null>(null);
  const [ntfySaving, setNtfySaving] = useState(false);
  const [ntfyTesting, setNtfyTesting] = useState(false);
  const [ntfyTestResult, setNtfyTestResult] = useState<NtfyTestResult | null>(null);

  const applyNtfyConfig = (cfg: NtfyConfig) => {
    setNtfyEnabled(Boolean(cfg.enabled));
    setNtfyServerUrl(cfg.serverUrl || 'https://ntfy.sh');
    setNtfyTopic(cfg.topic || '');
    setNtfyToken(cfg.token || '');
    setNtfyCooldown(String(cfg.cooldownSec ?? 45));
    setNtfyOnNeedsYou(Boolean(cfg.notifyOnNeedsYou));
    setNtfyOnExit(Boolean(cfg.notifyOnExit));
  };

  const loadNtfyConfig = () => {
    setNtfyError(null);
    ptySocket
      .getNtfyConfig()
      .then((cfg) => applyNtfyConfig(cfg))
      .catch((err: any) => {
        setNtfyError(err?.message || 'Não foi possível carregar configuração de alertas ntfy.');
      });
  };

  const refreshAuthStatus = () => {
    if (!isElectron || !window.electronAPI?.getWebChatAuthStatus) return;
    window.electronAPI
      .getWebChatAuthStatus(webChatPresets)
      .then((res) => setAuthStatus(res || {}))
      .catch(() => {
        /* ignore */
      });
  };

  useEffect(() => {
    if (!isOpen) return;
    ptySocket
      .fetchHooksStatus()
      .then((res) => setHooksStatus(res))
      .catch(() => {
        /* ignore offline */
      });
    refreshAuthStatus();
    loadNtfyConfig();
  }, [isOpen, webChatPresets]);

  const handleSaveNtfy = async () => {
    setNtfySaving(true);
    setNtfyError(null);
    try {
      const parsedCooldown = Math.max(5, parseInt(ntfyCooldown, 10) || 45);
      const saved = await ptySocket.saveNtfyConfig({
        enabled: ntfyEnabled,
        serverUrl: ntfyServerUrl.trim(),
        topic: ntfyTopic.trim(),
        token: ntfyToken.trim(),
        notifyOnNeedsYou: ntfyOnNeedsYou,
        notifyOnExit: ntfyOnExit,
        cooldownSec: parsedCooldown,
      });
      applyNtfyConfig(saved);
      showToast({
        body: 'Configuração de alertas ntfy salva.',
        uniqueID: 'ntfy-saved',
      });
    } catch (err: any) {
      setNtfyError(err?.message || 'Erro ao salvar configuração ntfy.');
    } finally {
      setNtfySaving(false);
    }
  };

  const handleTestNtfy = async () => {
    setNtfyTesting(true);
    setNtfyError(null);
    setNtfyTestResult(null);
    try {
      const parsedCooldown = Math.max(5, parseInt(ntfyCooldown, 10) || 45);
      const res = await ptySocket.testNtfyAlert({
        enabled: true,
        serverUrl: ntfyServerUrl.trim(),
        topic: ntfyTopic.trim(),
        token: ntfyToken.trim(),
        notifyOnNeedsYou: ntfyOnNeedsYou,
        notifyOnExit: ntfyOnExit,
        cooldownSec: parsedCooldown,
      });
      setNtfyTestResult(res);
    } catch (err: any) {
      setNtfyError(err?.message || 'Falha ao enviar notificação de teste ntfy.');
    } finally {
      setNtfyTesting(false);
    }
  };

  const handleSignInWebChat = async (preset: WebChatPreset) => {
    if (!isElectron || !window.electronAPI?.openAuthWindow) {
      showToast({
        body: 'Abra pelo app desktop (npm run app) para fazer login centralizado com sessão persistente.',
        uniqueID: 'auth-electron-only',
      });
      return;
    }
    setSigningInId(preset.id);
    try {
      await window.electronAPI.openAuthWindow(preset.url, preset.label);
      refreshAuthStatus();
      showToast({
        body: `Sessão de ${preset.label} atualizada e compartilhada com todos os cards.`,
        uniqueID: `auth-ok-${preset.id}`,
      });
    } finally {
      setSigningInId(null);
    }
  };

  const handleClearWebChatSession = async (preset: WebChatPreset) => {
    if (!isElectron || !window.electronAPI?.clearWebChatSession) return;
    await window.electronAPI.clearWebChatSession(preset.url);
    refreshAuthStatus();
    showToast({
      body: `Sessão de ${preset.label} limpa.`,
      uniqueID: `auth-cleared-${preset.id}`,
    });
  };

  const handleInstallHook = async (agentId: string, label: string) => {
    setInstallingHook(agentId);
    try {
      const updated = await ptySocket.installAgentHook(agentId);
      setHooksStatus(updated);
      showToast({
        body: `Hook nativo instalado para ${label}.`,
        uniqueID: `hook-installed-${agentId}`,
      });
    } catch (err: any) {
      showToast({
        body: err?.message || `Erro ao instalar hook de ${label}`,
        type: 'error',
        uniqueID: `hook-err-${agentId}`,
      });
    } finally {
      setInstallingHook(null);
    }
  };

  const handleCopySnippet = async (label: string, snippet: string) => {
    try {
      await navigator.clipboard.writeText(snippet);
      showToast({
        body: `Snippet de hook (${label}) copiado.`,
        uniqueID: `hook-copy-${label}`,
      });
    } catch {
      showToast({
        body: 'Não foi possível copiar para a área de transferência.',
        type: 'error',
        uniqueID: 'hook-copy-err',
      });
    }
  };

  const allTerminalEntries = boards.flatMap((board) =>
    board.nodes
      .filter((n) => n.type === 'terminalNode')
      .map((node) => ({
        board,
        node,
        data: node.data as unknown as TerminalNodeData,
      }))
  );

  const needyEntries = allTerminalEntries.filter((entry) => entry.data.state === 'NEEDS_YOU');

  const jumpToAgentAcrossBoards = (boardId: string, nodeId: string) => {
    focusNodeAcrossBoards(boardId, nodeId);
    setTimeout(() => {
      fitView({ nodes: [{ id: nodeId }], duration: 400, padding: 0.18 });
    }, 80);
    setOpen(false);
  };

  const handleApproveAttention = async (
    nodeId: string,
    data: TerminalNodeData
  ) => {
    if (!data.attentionId) {
      showToast({
        body: 'Este alerta não possui attentionId ativo para aprovação segura. Foque o card para responder manualmente.',
        type: 'error',
        uniqueID: `att-missing-${nodeId}`,
      });
      return;
    }
    setApprovingNodeId(nodeId);
    try {
      const res = await ptySocket.approveAttention(
        nodeId,
        data.incarnationId,
        data.attentionId,
        'y\r'
      );
      if (!res.ok) {
        const msg =
          res.reason === 'stale_attention'
            ? 'Prompt mudou ou já foi respondido (stale attention) — foque o card para conferir.'
            : res.reason === 'stale_incarnation'
              ? 'Sessão foi reiniciada (stale incarnation) — foque o card.'
              : res.reason === 'offline'
                ? 'Backend offline — comando bloqueado para evitar duplicação.'
                : `Aprovação recusada pelo backend (${res.reason || 'erro'}).`;
        showToast({
          body: msg,
          type: 'error',
          uniqueID: `att-nack-${nodeId}`,
        });
        return;
      }
      showToast({
        body: `Aprovação direcionada enviada para ${data.title}.`,
        uniqueID: `att-ok-${nodeId}`,
      });
    } finally {
      setApprovingNodeId(null);
    }
  };

  const handleRemoveWorktree = async (wtPath: string) => {
    setRemovingPath(wtPath);
    try {
      await ptySocket.removeWorktree(projectCwd, wtPath);
      const refreshed = await ptySocket.fetchGitStatus(projectCwd);
      setGitStatus(refreshed);
      showToast({ body: 'Worktree removida com sucesso.', uniqueID: 'wt-removed' });
    } catch (err: any) {
      showToast({
        body: err?.message || 'Erro ao remover worktree',
        type: 'error',
        uniqueID: 'wt-remove-err',
      });
    } finally {
      setRemovingPath(null);
    }
  };

  return (
    <Drawer
      isOpen={isOpen}
      onOpenChange={setOpen}
      label="Mission Control & Global Inbox"
      width={580}
    >
      <Layout
        header={
          <DrawerHeader
            title="Mission Control"
            subtitle="Attention Inbox multi-board, Plan Canvas, Worktrees e Alertas"
            onOpenChange={setOpen}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={4}>
              <TabList
                value={activeTab}
                onChange={(val) => setActiveTab(val as InspectorTab)}
                size="sm"
                hasDivider
              >
                <Tab
                  value="inbox"
                  label="Inbox"
                  icon={<Bell className="w-3.5 h-3.5" />}
                  endContent={
                    globalNeedsYouCount > 0 ? (
                      <Badge variant="warning" label={`${globalNeedsYouCount}`} />
                    ) : undefined
                  }
                />
                <Tab
                  value="plans"
                  label="Plans"
                  icon={<FileText className="w-3.5 h-3.5" />}
                  endContent={
                    plans.length > 0 ? (
                      <Badge variant="neutral" label={`${plans.length}`} />
                    ) : undefined
                  }
                />
                <Tab
                  value="mcp"
                  label="MCP/ACP"
                  icon={<Plug className="w-3.5 h-3.5" />}
                />
                <Tab
                  value="sandbox"
                  label="Sandbox"
                  icon={<ShieldCheck className="w-3.5 h-3.5" />}
                />
                <Tab
                  value="workspace"
                  label="Git"
                  icon={<GitBranch className="w-3.5 h-3.5" />}
                />
                <Tab
                  value="accounts"
                  label="Alerts"
                  icon={<BellRing className="w-3.5 h-3.5" />}
                />
                <Tab
                  value="data"
                  label="Dados"
                  icon={<Database className="w-3.5 h-3.5" />}
                />
              </TabList>

              {activeTab === 'inbox' && (
                <VStack gap={4}>
                  {/* Pending Attention Queue across all boards */}
                  <VStack gap={2}>
                    <HStack hAlign="between" vAlign="center">
                      <HStack gap={2} vAlign="center">
                        <Heading level={4}>Atenção Pendente</Heading>
                        {needyEntries.length > 0 && (
                          <Badge variant="warning" label={`${needyEntries.length}`} />
                        )}
                      </HStack>
                      <Token
                        size="sm"
                        color="gray"
                        label="Alt+N p/ saltar"
                      />
                    </HStack>

                    {needyEntries.length > 0 ? (
                      <VStack gap={2}>
                        {needyEntries.map(({ board, node, data }) => {
                          const ev = evidenceLabel(data.evidenceSource);
                          return (
                            <VStack
                              key={node.id}
                              gap={2}
                              padding={3}
                              className="rounded-xl border border-border bg-surface"
                            >
                              <HStack hAlign="between" vAlign="center" gap={2}>
                                <HStack gap={2} vAlign="center">
                                  <StatusDot
                                    variant="warning"
                                    label="NEEDS_YOU"
                                    isPulsing
                                  />
                                  <Text size="sm" weight="semibold">
                                    {data.title}
                                  </Text>
                                </HStack>
                                <HStack gap={1} vAlign="center">
                                  <Token size="sm" color="gray" label={board.name} />
                                  <Token size="sm" color={ev.color} label={ev.label} />
                                </HStack>
                              </HStack>

                              <HStack hAlign="between" vAlign="center" gap={2}>
                                <Text size="xsm" color="secondary">
                                  {data.stateReason || 'Aguardando confirmação do operador'} · há{' '}
                                  {formatAge(data.evidenceUpdatedAt)}
                                </Text>
                              </HStack>

                              <HStack hAlign="end" gap={1.5}>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  label="Focus"
                                  icon={<Crosshair className="w-3.5 h-3.5" />}
                                  onClick={() => jumpToAgentAcrossBoards(board.id, node.id)}
                                />
                                <Button
                                  size="sm"
                                  variant="primary"
                                  label="Approve"
                                  isLoading={approvingNodeId === node.id}
                                  isDisabled={!data.attentionId}
                                  icon={<Check className="w-3.5 h-3.5" />}
                                  onClick={() => handleApproveAttention(node.id, data)}
                                />
                              </HStack>
                            </VStack>
                          );
                        })}
                      </VStack>
                    ) : (
                      <EmptyState
                        isCompact
                        title="Nenhum agente aguardando aprovação"
                        description="Prompts de permissão e solicitações de revisão de todos os boards aparecerão aqui."
                      />
                    )}
                  </VStack>

                  <Divider />

                  {/* All Active Agents across all boards */}
                  <VStack gap={2}>
                    <HStack hAlign="between" vAlign="center">
                      <HStack gap={2} vAlign="center">
                        <Heading level={4}>Todos os Agentes</Heading>
                        <Badge variant="neutral" label={`${allTerminalEntries.length}`} />
                      </HStack>
                      <Button
                        size="sm"
                        variant="primary"
                        label="New Agent"
                        icon={<Plus className="w-3.5 h-3.5" />}
                        onClick={() => {
                          setOpen(false);
                          setNewAgentModalOpen(true);
                        }}
                      />
                    </HStack>

                    {allTerminalEntries.length > 0 ? (
                      <List density="balanced" hasDividers>
                        {allTerminalEntries.map(({ board, node, data }) => {
                          const dotVariant =
                            data.state === 'NEEDS_YOU'
                              ? 'warning'
                              : data.state === 'WORKING'
                                ? 'success'
                                : data.state === 'EXITED'
                                  ? 'error'
                                  : 'neutral';
                          const ev = evidenceLabel(data.evidenceSource);
                          const isCurrentBoard = board.id === activeBoardId;
                          return (
                            <ListItem
                              key={node.id}
                              label={data.title}
                              description={`${board.name}${isCurrentBoard ? ' (atual)' : ''} · ${data.shell.toUpperCase()} · ${data.branch || 'main'}${data.stateReason ? ` · ${data.stateReason}` : ''}`}
                              startContent={
                                <StatusDot
                                  variant={dotVariant}
                                  label={data.state}
                                  isPulsing={
                                    data.state === 'NEEDS_YOU' || data.state === 'WORKING'
                                  }
                                />
                              }
                              endContent={
                                <HStack gap={1} vAlign="center">
                                  <Token size="sm" color={ev.color} label={ev.label} />
                                  {data.state === 'NEEDS_YOU' && (
                                    <IconButton
                                      size="sm"
                                      variant="primary"
                                      label="Approve target prompt"
                                      tooltip="Aprovar apenas este prompt"
                                      isLoading={approvingNodeId === node.id}
                                      isDisabled={!data.attentionId}
                                      icon={<Check className="w-3.5 h-3.5" />}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleApproveAttention(node.id, data);
                                      }}
                                    />
                                  )}
                                  <IconButton
                                    size="sm"
                                    variant="ghost"
                                    label="Focus on canvas"
                                    tooltip="Ir para este card"
                                    icon={<Crosshair className="w-3.5 h-3.5" />}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      jumpToAgentAcrossBoards(board.id, node.id);
                                    }}
                                  />
                                </HStack>
                              }
                              onClick={() => jumpToAgentAcrossBoards(board.id, node.id)}
                            />
                          );
                        })}
                      </List>
                    ) : (
                      <EmptyState
                        isCompact
                        title="No active agents"
                        description="Crie um terminal para começar a orquestrar seus agentes."
                      />
                    )}
                  </VStack>
                </VStack>
              )}

              {activeTab === 'plans' && (
                <ErrorBoundary name="Plans">
                  <Suspense fallback={<LazyFallback />}>
                    <PlanReviewPanel />
                  </Suspense>
                </ErrorBoundary>
              )}

              {activeTab === 'mcp' && (
                <ErrorBoundary name="MCP / ACP">
                  <Suspense fallback={<LazyFallback />}>
                    <MCPACPPanel />
                  </Suspense>
                </ErrorBoundary>
              )}

              {activeTab === 'sandbox' && (
                <ErrorBoundary name="Sandbox">
                  <Suspense fallback={<LazyFallback />}>
                    <SecuritySandboxPanel />
                  </Suspense>
                </ErrorBoundary>
              )}

              {activeTab === 'data' && (
                <ErrorBoundary name="Dados">
                  <Suspense fallback={<LazyFallback />}>
                    <DataBackupPanel />
                  </Suspense>
                </ErrorBoundary>
              )}

              {activeTab === 'workspace' && (
                <VStack gap={4}>
                  {/* Git Worktrees Section */}
                  <VStack gap={2}>
                    <HStack hAlign="between" vAlign="center">
                      <Heading level={4}>Git Worktrees</Heading>
                      {gitStatus?.isGitRepo ? (
                        <Token size="sm" color="green" label={gitStatus.branch} />
                      ) : (
                        <Token size="sm" color="gray" label="Not a Git Repo" />
                      )}
                    </HStack>

                    {gitStatus?.isGitRepo && gitStatus.worktrees.length > 0 ? (
                      <List density="compact" hasDividers>
                        {gitStatus.worktrees.map((wt) => {
                          const isMain = wt.path.toLowerCase() === projectCwd.toLowerCase();
                          return (
                            <ListItem
                              key={wt.path}
                              label={wt.branch}
                              description={wt.path}
                              startContent={<GitBranch className="w-4 h-4 text-accent" />}
                              endContent={
                                <HStack gap={1} vAlign="center">
                                  <IconButton
                                    size="sm"
                                    variant="secondary"
                                    label="Open terminal in worktree"
                                    tooltip="Spawn agent in this worktree"
                                    icon={<Terminal className="w-3.5 h-3.5" />}
                                    onClick={() => {
                                      addTerminalNode({
                                        title: `Agent · ${wt.branch}`,
                                        cwd: wt.path,
                                        branch: wt.branch,
                                        isWorktree: !isMain,
                                      });
                                      setOpen(false);
                                    }}
                                  />
                                  {!isMain && (
                                    <IconButton
                                      size="sm"
                                      variant="destructive"
                                      label="Remove worktree"
                                      tooltip="Delete worktree"
                                      isLoading={removingPath === wt.path}
                                      icon={<Trash2 className="w-3.5 h-3.5" />}
                                      onClick={() => handleRemoveWorktree(wt.path)}
                                    />
                                  )}
                                </HStack>
                              }
                            />
                          );
                        })}
                      </List>
                    ) : (
                      <Text size="sm" color="secondary">
                        Ative "Isolate in Dedicated Git Worktree" ao criar um agente para gerar branches paralelas isoladas.
                      </Text>
                    )}
                  </VStack>

                  <Divider />

                  {/* Native Agent Hooks Section */}
                  <VStack gap={2}>
                    <HStack hAlign="between" vAlign="center">
                      <HStack gap={2} vAlign="center">
                        <Webhook className="w-4 h-4 text-accent" />
                        <Heading level={4}>Native Agent Hooks</Heading>
                      </HStack>
                      <Token size="sm" color="blue" label="canvas-engine.exe hook" />
                    </HStack>

                    <Text size="xsm" color="secondary">
                      Receba alertas instantâneos de permissão e conclusão de turno diretamente do Claude Code e Codex CLI sem depender apenas de regex.
                    </Text>

                    {hooksStatus?.agents && hooksStatus.agents.length > 0 ? (
                      <List density="compact" hasDividers>
                        {hooksStatus.agents.map((agent) => (
                          <ListItem
                            key={agent.id}
                            label={agent.label}
                            description={agent.configPath}
                            startContent={
                              <StatusDot
                                variant={agent.installed ? 'success' : 'neutral'}
                                label={agent.installed ? 'Installed' : 'Not installed'}
                              />
                            }
                            endContent={
                              <HStack gap={1} vAlign="center">
                                <IconButton
                                  size="sm"
                                  variant="ghost"
                                  label={`Copy ${agent.label} hook snippet`}
                                  tooltip="Copiar snippet manual"
                                  icon={<Copy className="w-3.5 h-3.5" />}
                                  onClick={() => handleCopySnippet(agent.label, agent.snippet)}
                                />
                                <Button
                                  size="sm"
                                  variant={agent.installed ? 'secondary' : 'primary'}
                                  label={agent.installed ? 'Installed' : 'Install'}
                                  isLoading={installingHook === agent.id}
                                  isDisabled={agent.installed}
                                  icon={
                                    agent.installed ? (
                                      <Check className="w-3.5 h-3.5" />
                                    ) : (
                                      <Download className="w-3.5 h-3.5" />
                                    )
                                  }
                                  onClick={() => handleInstallHook(agent.id, agent.label)}
                                />
                              </HStack>
                            }
                          />
                        ))}
                      </List>
                    ) : (
                      <Text size="xsm" color="secondary">
                        Conecte o motor Go local para inspecionar e instalar hooks nativos.
                      </Text>
                    )}
                  </VStack>
                </VStack>
              )}

              {activeTab === 'accounts' && (
                <VStack gap={4}>
                  {/* ntfy Push Alerts Section */}
                  <VStack gap={2}>
                    <HStack hAlign="between" vAlign="center">
                      <HStack gap={2} vAlign="center">
                        <BellRing className="w-4 h-4 text-accent" />
                        <Heading level={4}>ntfy Push Alerts</Heading>
                      </HStack>
                      <Token
                        size="sm"
                        color={ntfyEnabled ? 'green' : 'gray'}
                        label={ntfyEnabled ? 'Ativo' : 'Desativado'}
                      />
                    </HStack>

                    <Text size="xsm" color="secondary">
                      Receba notificações no celular ou desktop via servidor ntfy quando um agente precisar de aprovação ou encerrar.
                    </Text>

                    {ntfyError && (
                      <Banner
                        status="error"
                        title="Erro na configuração ntfy"
                        description={ntfyError}
                        endContent={
                          <Button
                            size="sm"
                            variant="secondary"
                            label="Recarregar"
                            onClick={loadNtfyConfig}
                          />
                        }
                      />
                    )}

                    {ntfyTestResult && (
                      <Banner
                        status={ntfyTestResult.ok ? 'success' : 'error'}
                        title={ntfyTestResult.ok ? 'Push de teste enviado' : 'Falha no envio de teste'}
                        description={ntfyTestResult.message}
                      />
                    )}

                    <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
                      <Switch
                        label="Ativar notificações push (ntfy)"
                        description="Dispara alertas respeitando cooldown por sessão"
                        value={ntfyEnabled}
                        onChange={setNtfyEnabled}
                        labelSpacing="spread"
                        width="100%"
                      />

                      <TextInput
                        label="Server URL"
                        size="sm"
                        placeholder="https://ntfy.sh"
                        value={ntfyServerUrl}
                        onChange={setNtfyServerUrl}
                      />

                      <HStack gap={2}>
                        <VStack gap={0} className="flex-1 min-w-0">
                          <TextInput
                            label="Topic"
                            size="sm"
                            placeholder="canvas-infinity-alerts"
                            value={ntfyTopic}
                            onChange={setNtfyTopic}
                          />
                        </VStack>
                        <VStack gap={0} className="w-28">
                          <TextInput
                            label="Cooldown (s)"
                            size="sm"
                            placeholder="45"
                            value={ntfyCooldown}
                            onChange={setNtfyCooldown}
                          />
                        </VStack>
                      </HStack>

                      <TextInput
                        label="Bearer Token"
                        size="sm"
                        placeholder="Opcional (preserva máscara)"
                        description="Nunca exibido em texto puro após salvo; mantenha a máscara para preservar"
                        value={ntfyToken}
                        onChange={setNtfyToken}
                      />

                      <Switch
                        label="Notificar quando agente pedir atenção (NEEDS_YOU)"
                        value={ntfyOnNeedsYou}
                        onChange={setNtfyOnNeedsYou}
                        labelSpacing="spread"
                        width="100%"
                      />

                      <Switch
                        label="Notificar quando terminal encerrar (EXITED)"
                        value={ntfyOnExit}
                        onChange={setNtfyOnExit}
                        labelSpacing="spread"
                        width="100%"
                      />

                      <HStack hAlign="end" gap={2}>
                        <Button
                          size="sm"
                          variant="secondary"
                          label="Testar Push"
                          isLoading={ntfyTesting}
                          icon={<Send className="w-3.5 h-3.5" />}
                          onClick={handleTestNtfy}
                        />
                        <Button
                          size="sm"
                          variant="primary"
                          label="Salvar Alertas"
                          isLoading={ntfySaving}
                          icon={<Check className="w-3.5 h-3.5" />}
                          onClick={handleSaveNtfy}
                        />
                      </HStack>
                    </VStack>
                  </VStack>

                  <Divider />

                  {/* Centralized Web Chat Accounts & Sessions */}
                  <VStack gap={2}>
                    <HStack hAlign="between" vAlign="center">
                      <HStack gap={2} vAlign="center">
                        <KeyRound className="w-4 h-4 text-accent" />
                        <Heading level={4}>Web Chat Accounts</Heading>
                      </HStack>
                      <Token
                        size="sm"
                        color={isElectron ? 'green' : 'gray'}
                        label={isElectron ? 'Persistent Session' : 'Desktop App Only'}
                      />
                    </HStack>

                    <Text size="xsm" color="secondary">
                      Faça login uma única vez em janela dedicada — todas as sessões ficam salvas e sincronizadas com os cards WebView no canvas.
                    </Text>

                    <List density="compact" hasDividers>
                      {webChatPresets.map((preset) => {
                        const entry = authStatus[preset.id];
                        const isConnected = Boolean(entry?.connected);
                        return (
                          <ListItem
                            key={preset.id}
                            label={preset.label}
                            description={
                              isElectron
                                ? isConnected
                                  ? `Conectado · ${preset.url}`
                                  : `Não logado · ${preset.url}`
                                : preset.url
                            }
                            startContent={
                              <StatusDot
                                variant={isConnected ? 'success' : 'neutral'}
                                label={isConnected ? 'Connected' : 'Not signed in'}
                              />
                            }
                            endContent={
                              <HStack gap={1} vAlign="center">
                                <IconButton
                                  size="sm"
                                  variant="ghost"
                                  label={`Open ${preset.label} on canvas`}
                                  tooltip="Abrir no card do canvas"
                                  icon={<Globe className="w-3.5 h-3.5" />}
                                  onClick={() => {
                                    const nid = openOrSwitchWebChat(preset);
                                    setOpen(false);
                                    setTimeout(
                                      () =>
                                        fitView({ nodes: [{ id: nid }], duration: 360, padding: 0.16 }),
                                      60
                                    );
                                  }}
                                />
                                {isElectron && isConnected && (
                                  <IconButton
                                    size="sm"
                                    variant="ghost"
                                    label={`Clear ${preset.label} session`}
                                    tooltip="Sair / limpar cookies"
                                    icon={<LogOut className="w-3.5 h-3.5" />}
                                    onClick={() => handleClearWebChatSession(preset)}
                                  />
                                )}
                                <Button
                                  size="sm"
                                  variant={isConnected ? 'secondary' : 'primary'}
                                  label={isConnected ? 'Manage' : 'Sign In'}
                                  isLoading={signingInId === preset.id}
                                  icon={<LogIn className="w-3.5 h-3.5" />}
                                  onClick={() => handleSignInWebChat(preset)}
                                />
                              </HStack>
                            }
                          />
                        );
                      })}
                    </List>
                  </VStack>

                  <Divider />

                  {/* Go ConPTY Engine Diagnostics */}
                  <VStack gap={2}>
                    <HStack gap={2} vAlign="center">
                      <Cpu className="w-4 h-4 text-accent" />
                      <Heading level={4}>Engine & Host Security</Heading>
                    </HStack>

                    <VStack gap={1.5} padding={3} className="rounded-xl border border-border bg-surface">
                      <HStack hAlign="between">
                        <Text size="xsm" color="secondary">Backend Runtime</Text>
                        <Text size="xsm" weight="semibold">
                          {engineHealth?.goVersion || systemInfo?.goVersion || 'Go ConPTY'} · Win32 JobObject
                        </Text>
                      </HStack>
                      <HStack hAlign="between">
                        <Text size="xsm" color="secondary">Network & Auth</Text>
                        <Token size="sm" color="green" label="127.0.0.1 + CSRF Token" />
                      </HStack>
                      {engineHealth && (
                        <HStack hAlign="between">
                          <Text size="xsm" color="secondary">Memory / Goroutines</Text>
                          <Text size="xsm" hasTabularNumbers>
                            {engineHealth.heapAllocMB.toFixed(1)} MB · {engineHealth.goroutines} goroutines
                          </Text>
                        </HStack>
                      )}
                    </VStack>

                    {systemInfo?.tools && (
                      <HStack gap={1.5} wrap="wrap">
                        {systemInfo.tools.map((t) => (
                          <Token
                            key={t.id}
                            size="sm"
                            color={t.available ? 'green' : 'gray'}
                            label={`${t.label}: ${t.available ? 'Ready' : 'Not in PATH'}`}
                          />
                        ))}
                      </HStack>
                    )}
                  </VStack>
                </VStack>
              )}
            </VStack>
          </LayoutContent>
        }
      />
    </Drawer>
  );
};
