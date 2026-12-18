import React, { useEffect, useState } from 'react';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Badge } from '@astryxdesign/core/Badge';
import { Token } from '@astryxdesign/core/Token';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Switch } from '@astryxdesign/core/Switch';
import { Divider } from '@astryxdesign/core/Divider';
import { Banner } from '@astryxdesign/core/Banner';
import { List, ListItem } from '@astryxdesign/core/List';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Bot,
  Check,
  Copy,
  Globe,
  Play,
  Plug,
  Send,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';
import type {
  ACPAdapterInfo,
  ACPSessionSnapshot,
  AgentBrowserStatus,
  MCPConfigInfo,
} from '../../types';

function safetyTokenColor(safety: string): 'gray' | 'blue' | 'purple' | 'green' {
  switch (safety) {
    case 'Visual Write':
      return 'blue';
    case 'Plan Proposal':
      return 'purple';
    case 'Loopback Browser':
      return 'green';
    default:
      return 'gray';
  }
}

export const MCPACPPanel: React.FC = () => {
  const projectCwd = useCanvasStore((s) => s.projectCwd);
  const showToast = useToast();

  const [mcpConfig, setMcpConfig] = useState<MCPConfigInfo | null>(null);
  const [adapters, setAdapters] = useState<ACPAdapterInfo[]>([]);
  const [sessions, setSessions] = useState<ACPSessionSnapshot[]>([]);
  const [browserStatus, setBrowserStatus] = useState<AgentBrowserStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedAdapterId, setSelectedAdapterId] = useState<string>('claude-acp');
  const [customCommand, setCustomCommand] = useState('');
  const [customArgs, setCustomArgs] = useState('');
  const [acpCwd, setAcpCwd] = useState(projectCwd);
  const [attachCanvasMcp, setAttachCanvasMcp] = useState(true);
  const [isStartingAcp, setIsStartingAcp] = useState(false);

  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
  const [busySessionId, setBusySessionId] = useState<string | null>(null);

  useEffect(() => {
    setAcpCwd(projectCwd);
  }, [projectCwd]);

  const loadAll = async () => {
    setLoadError(null);
    try {
      const [cfgRes, adaptersRes, sessionsRes, browserRes] = await Promise.all([
        ptySocket.getMCPConfig(),
        ptySocket.listACPAdapters(),
        ptySocket.listACPSessions(),
        ptySocket.getAgentBrowserStatus(),
      ]);
      setMcpConfig(cfgRes);
      setAdapters(adaptersRes.adapters || []);
      setSessions(sessionsRes.sessions || []);
      setBrowserStatus(browserRes);
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao consultar MCP / ACP / Agent Browser no motor Go.');
    }
  };

  useEffect(() => {
    loadAll();
    const unsub = ptySocket.onACPEvent((evt) => {
      if (!evt?.session) return;
      const updated = evt.session as ACPSessionSnapshot;
      setSessions((prev) => {
        const exists = prev.some((s) => s.id === updated.id);
        return exists ? prev.map((s) => (s.id === updated.id ? updated : s)) : [updated, ...prev];
      });
    });
    return () => {
      unsub();
    };
  }, []);

  const handleCopyMcpSnippet = async () => {
    if (!mcpConfig) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(mcpConfig.clientSnippet, null, 2));
      showToast({ body: 'Config JSON do Canvas MCP copiada.', uniqueID: 'mcp-cfg-copy' });
    } catch {
      showToast({ body: 'Falha ao copiar JSON.', type: 'error', uniqueID: 'mcp-cfg-err' });
    }
  };

  const handleStartACPSession = async () => {
    setIsStartingAcp(true);
    setLoadError(null);
    try {
      const isCustom = selectedAdapterId === 'custom';
      const argsList = isCustom
        ? customArgs
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = await ptySocket.startACPSession({
        adapterId: isCustom ? 'custom' : selectedAdapterId,
        command: isCustom ? customCommand.trim() : undefined,
        args: argsList,
        cwd: acpCwd.trim() || projectCwd,
        attachCanvasMcp,
      });
      if (res.session) {
        setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
      }
      showToast({ body: 'Sessão ACP iniciada e conectada via JSON-RPC.', uniqueID: 'acp-started' });
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao iniciar sessão ACP.');
    } finally {
      setIsStartingAcp(false);
    }
  };

  const handleSendPrompt = async (sessionId: string) => {
    const prompt = (promptDrafts[sessionId] || '').trim();
    if (!prompt) return;
    setBusySessionId(sessionId);
    try {
      const res = await ptySocket.promptACPSession(sessionId, prompt);
      if (res.session) {
        setSessions((prev) => prev.map((s) => (s.id === sessionId ? res.session : s)));
      }
      setPromptDrafts((prev) => ({ ...prev, [sessionId]: '' }));
    } catch (err: any) {
      showToast({
        body: err?.message || 'Falha ao enviar prompt ACP',
        type: 'error',
        uniqueID: `acp-prompt-err-${sessionId}`,
      });
    } finally {
      setBusySessionId(null);
    }
  };

  const handlePermissionDecision = async (
    sessionId: string,
    permissionId: string,
    optionId: string,
    approved: boolean
  ) => {
    setBusySessionId(sessionId);
    try {
      const res = await ptySocket.respondACPPermission(sessionId, permissionId, optionId, approved);
      if (!res.ok) {
        showToast({
          body:
            res.reason === 'stale_permission'
              ? 'Pedido de permissão já expirou ou foi respondido (stale_permission).'
              : `Falha ao responder permissão (${res.reason || 'erro'}).`,
          type: 'error',
          uniqueID: `acp-perm-err-${sessionId}`,
        });
      }
    } finally {
      setBusySessionId(null);
    }
  };

  const handleCancelTurn = async (sessionId: string) => {
    await ptySocket.cancelACPSession(sessionId).catch(() => {});
  };

  const handleCloseSession = async (sessionId: string) => {
    await ptySocket.closeACPSession(sessionId).catch(() => {});
    setSessions((prev) => prev.filter((s) => s.id !== sessionId));
  };

  const adapterOptions = [
    ...adapters.map((a) => ({
      value: a.id,
      label: `${a.label}${a.available ? ' (Ready)' : ' (Not in PATH)'}`,
      description: `${a.command} ${a.args.join(' ')}`.trim(),
    })),
    {
      value: 'custom',
      label: 'Custom ACP Command…',
      description: 'Especificar executável ACP customizado em stdio JSON-RPC',
    },
  ];

  return (
    <VStack gap={4}>
      {loadError && (
        <Banner
          status="error"
          title="Erro de comunicação MCP / ACP"
          description={loadError}
          endContent={
            <Button size="sm" variant="secondary" label="Retry" onClick={loadAll} />
          }
        />
      )}

      {/* 1. Canvas MCP Server */}
      <VStack gap={2}>
        <HStack hAlign="between" vAlign="center">
          <HStack gap={2} vAlign="center">
            <Plug className="w-4 h-4 text-accent" />
            <Heading level={4}>Canvas MCP Server</Heading>
            {mcpConfig?.tools && (
              <Badge variant="neutral" label={`${mcpConfig.tools.length}`} />
            )}
          </HStack>
          <Button
            size="sm"
            variant="secondary"
            label="Copiar Config JSON"
            icon={<Copy className="w-3.5 h-3.5" />}
            onClick={handleCopyMcpSnippet}
          />
        </HStack>

        <Text size="xsm" color="secondary">
          Permite que agentes externos leiam/criem cards visuais, diagramas e propostas de plano no canvas sem autoridade de shell.
        </Text>

        {mcpConfig && (
          <HStack gap={1.5} wrap="wrap">
            <Token size="sm" color="blue" label={mcpConfig.endpoint} />
            <Token size="sm" color="gray" label={mcpConfig.stdioScript} />
          </HStack>
        )}

        {mcpConfig?.tools && (
          <List density="compact" hasDividers>
            {mcpConfig.tools.map((t) => (
              <ListItem
                key={t.name}
                label={t.name}
                description={t.description}
                endContent={
                  <Token size="sm" color={safetyTokenColor(t.safety)} label={t.safety} />
                }
              />
            ))}
          </List>
        )}
      </VStack>

      <Divider />

      {/* 2. ACP Structured Agents */}
      <VStack gap={2}>
        <HStack hAlign="between" vAlign="center">
          <HStack gap={2} vAlign="center">
            <Bot className="w-4 h-4 text-accent" />
            <Heading level={4}>ACP Structured Agents</Heading>
            {sessions.length > 0 && <Badge variant="neutral" label={`${sessions.length}`} />}
          </HStack>
          <Token size="sm" color="blue" label="JSON-RPC 2.0 stdio" />
        </HStack>

        {adapters.length > 0 && (
          <HStack gap={1.5} wrap="wrap">
            {adapters.map((a) => (
              <Token
                key={a.id}
                size="sm"
                color={a.available ? 'green' : 'gray'}
                label={`${a.label}: ${a.available ? 'Ready' : 'Not in PATH'}`}
              />
            ))}
          </HStack>
        )}

        <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
          <Selector
            label="ACP Adapter"
            size="sm"
            value={selectedAdapterId}
            onChange={(val) => val && setSelectedAdapterId(val)}
            options={adapterOptions}
          />

          {selectedAdapterId === 'custom' && (
            <HStack gap={2}>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Executable"
                  size="sm"
                  placeholder="ex: node"
                  value={customCommand}
                  onChange={setCustomCommand}
                />
              </VStack>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Args"
                  size="sm"
                  placeholder="ex: my-acp-agent.mjs"
                  value={customArgs}
                  onChange={setCustomArgs}
                />
              </VStack>
            </HStack>
          )}

          <TextInput
            label="Workspace CWD"
            size="sm"
            value={acpCwd}
            onChange={setAcpCwd}
          />

          <Switch
            label="Anexar Canvas MCP na sessão ACP"
            value={attachCanvasMcp}
            onChange={setAttachCanvasMcp}
            labelSpacing="spread"
            width="100%"
          />

          <HStack hAlign="end">
            <Button
              size="sm"
              variant="primary"
              label="Start ACP"
              isLoading={isStartingAcp}
              icon={<Play className="w-3.5 h-3.5" />}
              onClick={handleStartACPSession}
            />
          </HStack>
        </VStack>

        {sessions.length > 0 ? (
          <VStack gap={2}>
            {sessions.map((sess) => {
              const dotVariant =
                sess.state === 'NEEDS_YOU'
                  ? 'warning'
                  : sess.state === 'WORKING'
                    ? 'success'
                    : sess.state === 'EXITED'
                      ? 'error'
                      : 'neutral';
              const recentEvents = (sess.events || []).slice(-5);

              return (
                <VStack
                  key={sess.id}
                  gap={2}
                  padding={3}
                  className="rounded-xl border border-border bg-surface"
                >
                  <HStack hAlign="between" vAlign="center" gap={2}>
                    <HStack gap={2} vAlign="center">
                      <StatusDot
                        variant={dotVariant}
                        label={sess.state}
                        isPulsing={sess.state === 'NEEDS_YOU' || sess.state === 'WORKING'}
                      />
                      <Text size="sm" weight="semibold">
                        {sess.adapterId}
                      </Text>
                      {sess.pid > 0 && (
                        <Token size="sm" color="gray" label={`PID ${sess.pid}`} />
                      )}
                    </HStack>
                    <HStack gap={1} vAlign="center">
                      <IconButton
                        size="sm"
                        variant="ghost"
                        label="Cancelar turno ACP"
                        tooltip="Enviar session/cancel"
                        icon={<Square className="w-3.5 h-3.5" />}
                        onClick={() => handleCancelTurn(sess.id)}
                      />
                      <IconButton
                        size="sm"
                        variant="ghost"
                        label="Encerrar sessão ACP"
                        tooltip="Fechar sessão"
                        icon={<X className="w-3.5 h-3.5" />}
                        onClick={() => handleCloseSession(sess.id)}
                      />
                    </HStack>
                  </HStack>

                  <Text size="xsm" color="secondary">
                    {sess.stateReason}
                  </Text>

                  {sess.pendingPermission && (
                    <Banner
                      status="warning"
                      title={sess.pendingPermission.title}
                      description={
                        sess.pendingPermission.command ||
                        `Permissão ID: ${sess.pendingPermission.permissionId}`
                      }
                      endContent={
                        <HStack gap={1} vAlign="center">
                          <Button
                            size="sm"
                            variant="primary"
                            label="Allow"
                            isLoading={busySessionId === sess.id}
                            icon={<Check className="w-3.5 h-3.5" />}
                            onClick={() =>
                              handlePermissionDecision(
                                sess.id,
                                sess.pendingPermission!.permissionId,
                                sess.pendingPermission!.options?.find((o) =>
                                  o.kind.toLowerCase().includes('allow')
                                )?.optionId || '',
                                true
                              )
                            }
                          />
                          <Button
                            size="sm"
                            variant="secondary"
                            label="Deny"
                            isLoading={busySessionId === sess.id}
                            icon={<ShieldAlert className="w-3.5 h-3.5" />}
                            onClick={() =>
                              handlePermissionDecision(
                                sess.id,
                                sess.pendingPermission!.permissionId,
                                sess.pendingPermission!.options?.find((o) =>
                                  o.kind.toLowerCase().includes('reject')
                                )?.optionId || '',
                                false
                              )
                            }
                          />
                        </HStack>
                      }
                    />
                  )}

                  {recentEvents.length > 0 && (
                    <List density="compact" hasDividers>
                      {recentEvents.map((ev) => (
                        <ListItem
                          key={ev.id}
                          label={ev.text}
                          startContent={<Token size="sm" color="gray" label={ev.kind} />}
                        />
                      ))}
                    </List>
                  )}

                  <HStack gap={1.5} vAlign="center">
                    <VStack gap={0} className="flex-1 min-w-0">
                      <TextInput
                        label="Prompt ACP"
                        isLabelHidden
                        size="sm"
                        placeholder="Enviar prompt estruturado para esta sessão ACP..."
                        value={promptDrafts[sess.id] || ''}
                        onChange={(val) =>
                          setPromptDrafts((prev) => ({ ...prev, [sess.id]: val }))
                        }
                        onEnter={() => handleSendPrompt(sess.id)}
                      />
                    </VStack>
                    <Button
                      size="sm"
                      variant="primary"
                      label="Send"
                      isLoading={busySessionId === sess.id}
                      isDisabled={sess.state === 'EXITED'}
                      icon={<Send className="w-3.5 h-3.5" />}
                      onClick={() => handleSendPrompt(sess.id)}
                    />
                  </HStack>
                </VStack>
              );
            })}
          </VStack>
        ) : (
          <EmptyState
            isCompact
            title="Nenhuma sessão ACP ativa"
            description="Selecione um adapter ACP compatível acima para iniciar comunicação estruturada por JSON-RPC."
          />
        )}
      </VStack>

      <Divider />

      {/* 3. Agent Browser Bridge */}
      <VStack gap={2}>
        <HStack hAlign="between" vAlign="center">
          <HStack gap={2} vAlign="center">
            <Globe className="w-4 h-4 text-accent" />
            <Heading level={4}>Agent Browser Bridge</Heading>
          </HStack>
          <Token size="sm" color="green" label="Loopback Only" />
        </HStack>

        <Text size="xsm" color="secondary">
          Captura refs @eN de cards WebPreview em localhost/127.0.0.1 ou delega ao CLI externo `agent-browser` quando instalado.
        </Text>

        {browserStatus && (
          <HStack gap={1.5} wrap="wrap">
            <Token
              size="sm"
              color={browserStatus.cliAvailable ? 'green' : 'gray'}
              label={browserStatus.cliAvailable ? 'agent-browser CLI: Ready' : 'CLI: Not in PATH'}
            />
            <Token size="sm" color="blue" label={`Mode: ${browserStatus.bridgeMode}`} />
          </HStack>
        )}
      </VStack>
    </VStack>
  );
};
