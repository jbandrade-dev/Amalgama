import React, { useEffect, useRef } from 'react';
import { NodeResizer, useReactFlow } from '@xyflow/react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Token } from '@astryxdesign/core/Token';
import { IconButton } from '@astryxdesign/core/IconButton';
import { DropdownMenu, DropdownMenuItem, DropdownMenuDivider } from '@astryxdesign/core/DropdownMenu';
import {
  Terminal as TerminalIcon,
  RotateCcw,
  RefreshCw,
  X,
  GitBranch,
  Sparkles,
  Maximize2,
  Eraser,
  Globe,
  Cpu,
} from 'lucide-react';
import type { TerminalNodeData } from '../../types';
import { ptySocket } from '../../services/ptySocket';
import { useCanvasStore } from '../../store/canvasStore';

export const TerminalNode: React.FC<any> = ({ id, data, selected }) => {
  const nodeData = data as TerminalNodeData;
  const terminalHostRef = useRef<HTMLElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const incarnationIdRef = useRef<string | undefined>(nodeData.incarnationId);
  incarnationIdRef.current = nodeData.incarnationId;

  const isCompactZoom = useCanvasStore((s) => s.isCompactZoom);
  const removeNode = useCanvasStore((s) => s.removeNode);
  const detachNode = useCanvasStore((s) => s.detachNode);
  const updateTerminalState = useCanvasStore((s) => s.updateTerminalState);
  const updateTerminalUrls = useCanvasStore((s) => s.updateTerminalUrls);
  const openOrFocusPreviewForUrl = useCanvasStore((s) => s.openOrFocusPreviewForUrl);
  const llmRoutes = useCanvasStore((s) => s.llmRoutes);
  const llmProviders = useCanvasStore((s) => s.llmProviders);
  const setNodeLLMRoute = useCanvasStore((s) => s.setNodeLLMRoute);
  const setLLMControlOpen = useCanvasStore((s) => s.setLLMControlOpen);
  const { fitView } = useReactFlow();

  // Mount Xterm ONCE per node lifetime so zooming out never destroys TUI buffers
  useEffect(() => {
    const container = terminalHostRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"Cascadia Mono", Consolas, "Fira Code", monospace',
      fontSize: 13,
      lineHeight: 1.24,
      theme: {
        background: '#0b0d13',
        foreground: '#e2e8f0',
        cursor: '#38bdf8',
        selectionBackground: '#334155',
        black: '#0f172a',
        red: '#ef4444',
        green: '#10b981',
        yellow: '#f59e0b',
        blue: '#3b82f6',
        magenta: '#d946ef',
        cyan: '#06b6d4',
        white: '#f8fafc',
        brightBlack: '#64748b',
        brightRed: '#f87171',
        brightGreen: '#34d399',
        brightYellow: '#fbbf24',
        brightBlue: '#60a5fa',
        brightMagenta: '#e879f9',
        brightCyan: '#22d3ee',
        brightWhite: '#ffffff',
      },
      allowTransparency: false,
      scrollback: 6000,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);

    try {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => webglAddon.dispose());
      term.loadAddon(webglAddon);
    } catch {
      // Canvas/DOM fallback works automatically
    }

    xtermRef.current = term;
    fitAddonRef.current = fitAddon;

    const unsubOutput = ptySocket.onOutput(id, (chunk, isHistory) => {
      if (isHistory) {
        term.reset();
      }
      term.write(chunk);
    });

    const unsubStatus = ptySocket.onStatus(id, (state, reason, lastLines, pid, meta) => {
      updateTerminalState(id, state, reason, lastLines, pid, meta);
    });

    const unsubUrls = ptySocket.onUrls(id, (urls) => {
      updateTerminalUrls(id, urls);
    });

    const dataDisposable = term.onData((inputData) => {
      ptySocket.write(id, inputData, incarnationIdRef.current);
    });

    const spawnTimer = setTimeout(() => {
      try {
        fitAddon.fit();
      } catch {
        // ignore layout race
      }
      ptySocket.spawn(
        id,
        nodeData.shell,
        nodeData.cwd,
        term.cols || 80,
        term.rows || 24,
        false,
        nodeData.llmRoute,
        nodeData.startupCommand,
        nodeData.isolationProfileId,
        nodeData.injectVaultSecrets
      );
    }, 50);

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!fitAddonRef.current || !xtermRef.current) return;
        if (container.clientWidth < 40 || container.clientHeight < 40) return;
        try {
          fitAddonRef.current.fit();
          ptySocket.resize(id, xtermRef.current.cols, xtermRef.current.rows);
        } catch {
          // ignore transient resize error
        }
      }, 40);
    });

    resizeObserver.observe(container);

    return () => {
      clearTimeout(spawnTimer);
      if (resizeTimer) clearTimeout(resizeTimer);
      dataDisposable.dispose();
      unsubOutput();
      unsubStatus();
      unsubUrls();
      resizeObserver.disconnect();
      ptySocket.markTerminalUnmounted(id);
      term.dispose();
      xtermRef.current = null;
    };
  }, [id, nodeData.shell, nodeData.cwd]);

  // Refit when returning from compact LOD zoom
  useEffect(() => {
    if (!isCompactZoom && fitAddonRef.current && xtermRef.current) {
      const t = setTimeout(() => {
        try {
          fitAddonRef.current?.fit();
          if (xtermRef.current) {
            ptySocket.resize(id, xtermRef.current.cols, xtermRef.current.rows);
          }
        } catch {
          // ignore
        }
      }, 40);
      return () => clearTimeout(t);
    }
  }, [id, isCompactZoom]);

  const handleRestart = () => {
    xtermRef.current?.reset();
    ptySocket.spawn(
      id,
      nodeData.shell,
      nodeData.cwd,
      xtermRef.current?.cols || 80,
      xtermRef.current?.rows || 24,
      true,
      nodeData.llmRoute,
      nodeData.startupCommand,
      nodeData.isolationProfileId,
      nodeData.injectVaultSecrets
    );
  };

  const handleClear = () => {
    xtermRef.current?.clear();
  };

  const handleFocusNode = () => {
    fitView({ nodes: [{ id }], duration: 380, padding: 0.16 });
  };

  const sendCommand = (cmd: string) => {
    ptySocket.write(id, `${cmd}\r`);
  };

  const handleOpenPreview = (url: string) => {
    const previewId = openOrFocusPreviewForUrl(url, id);
    setTimeout(() => {
      fitView({ nodes: [{ id: previewId }], duration: 380, padding: 0.16 });
    }, 60);
  };

  const advertisedUrls = nodeData.advertisedUrls || [];
  const primaryUrl = advertisedUrls[0];

  const stateConfig = (() => {
    switch (nodeData.state) {
      case 'WORKING':
        return {
          dot: 'success' as const,
          badge: 'success' as const,
          label: 'Working',
          pulse: true,
          shellClass: 'canvas-node-working',
        };
      case 'NEEDS_YOU':
        return {
          dot: 'warning' as const,
          badge: 'warning' as const,
          label: 'Needs You',
          pulse: true,
          shellClass: 'canvas-node-needs-you',
        };
      case 'EXITED':
        return {
          dot: 'error' as const,
          badge: 'error' as const,
          label: 'Exited',
          pulse: false,
          shellClass: '',
        };
      default:
        return {
          dot: 'neutral' as const,
          badge: 'neutral' as const,
          label: 'Resting',
          pulse: false,
          shellClass: '',
        };
    }
  })();

  const outerClasses = [
    'canvas-node-shell w-full h-full overflow-hidden',
    stateConfig.shellClass,
    selected ? 'canvas-node-selected' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const lines = nodeData.lastLines || [];

  return (
    <VStack
      gap={0}
      width="100%"
      height="100%"
      className={outerClasses}
      role="group"
      aria-label={`${nodeData.title}, ${stateConfig.label}`}
    >
      <NodeResizer
        isVisible={selected}
        minWidth={440}
        minHeight={280}
      />

      {/* Drag Handle Header */}
      <HStack
        gap={2}
        paddingInline={3}
        paddingBlock={1.5}
        hAlign="between"
        vAlign="center"
        className="node-drag-handle cursor-grab active:cursor-grabbing border-b border-border bg-surface select-none"
      >
        <HStack gap={2} vAlign="center" className="min-w-0 flex-1">
          <StatusDot
            variant={stateConfig.dot}
            label={stateConfig.label}
            isPulsing={stateConfig.pulse}
          />
          <TerminalIcon className="w-4 h-4 text-secondary shrink-0" />
          <Text weight="semibold" size="sm" maxLines={1}>
            {nodeData.title}
          </Text>
        </HStack>

        <HStack gap={1.5} vAlign="center" className="nodrag shrink-0">
          {primaryUrl && (
            <Button
              size="sm"
              variant="secondary"
              label={`Preview :${primaryUrl.port}`}
              icon={<Globe className="w-3.5 h-3.5" />}
              onClick={() => handleOpenPreview(primaryUrl.url)}
            />
          )}

          <HStack className="shrink-0" vAlign="center">
            <Badge variant={stateConfig.badge} label={stateConfig.label} />
          </HStack>

          {nodeData.llmRoute && (
            <Token
              size="sm"
              color={nodeData.envInjected === false ? 'orange' : 'blue'}
              icon={<Cpu className="w-3 h-3" />}
              label={
                nodeData.envInjected === false
                  ? `${nodeData.llmRoute} · Reiniciar PTY`
                  : nodeData.llmRoute
              }
              onClick={() =>
                nodeData.envInjected === false ? handleRestart() : setLLMControlOpen(true)
              }
            />
          )}

          {Boolean(nodeData.vaultSecretsInjected && nodeData.vaultSecretsInjected > 0) && (
            <Token
              size="sm"
              color="green"
              label={`Vault · ${nodeData.vaultSecretsInjected}`}
            />
          )}

          <HStack gap={1} vAlign="center" className="shrink-0 px-2 py-0.5 rounded-md border border-border">
            <GitBranch className="w-3 h-3 text-accent shrink-0" />
            <Text size="xsm" type="code">
              {nodeData.branch || 'main'}
            </Text>
          </HStack>

          <DropdownMenu
            alignment="end"
            button={{
              label: 'Actions',
              variant: 'secondary',
              size: 'sm',
              icon: <Sparkles className="w-3.5 h-3.5" />,
            }}
          >
            <DropdownMenuItem
              label="Launch Claude Code"
              description="Start claude CLI in this PTY"
              onClick={() => sendCommand('claude')}
            />
            <DropdownMenuItem
              label="Launch Gemini CLI"
              description="Start gemini CLI in this PTY"
              onClick={() => sendCommand('gemini')}
            />
            <DropdownMenuItem
              label="Launch Codex CLI"
              description="Start codex CLI in this PTY"
              onClick={() => sendCommand('codex')}
            />
            {advertisedUrls.length > 0 && (
              <>
                <DropdownMenuDivider />
                {advertisedUrls.map((u) => (
                  <DropdownMenuItem
                    key={u.port}
                    icon={<Globe className="w-4 h-4" />}
                    label={`Open Preview :${u.port}`}
                    description={u.url}
                    onClick={() => handleOpenPreview(u.url)}
                  />
                ))}
              </>
            )}
            <DropdownMenuDivider />
            <DropdownMenuItem
              icon={<Cpu className="w-4 h-4" />}
              label="LLM Route: System Direct"
              description={!nodeData.llmRoute ? 'Ativo (sem injeção)' : 'Desvincular rota do gateway'}
              onClick={() => setNodeLLMRoute(id, '')}
            />
            {llmRoutes
              .filter((r) => r.enabled !== false)
              .map((r) => (
                <DropdownMenuItem
                  key={`route-${r.id}`}
                  icon={<Cpu className="w-4 h-4" />}
                  label={`LLM Route: ${r.name}`}
                  description={
                    nodeData.llmRoute === r.id
                      ? 'Ativo neste card'
                      : `${r.targets.length} alvos configurados`
                  }
                  onClick={() => setNodeLLMRoute(id, r.id)}
                />
              ))}
            {llmProviders
              .filter((p) => p.enabled !== false)
              .flatMap((p) =>
                (p.models || []).slice(0, 2).map((m) => {
                  const key = `${p.id}/${m}`;
                  return (
                    <DropdownMenuItem
                      key={`prov-${key}`}
                      icon={<Cpu className="w-4 h-4" />}
                      label={`LLM: ${p.name} · ${m}`}
                      description={nodeData.llmRoute === key ? 'Ativo neste card' : 'Modelo direto'}
                      onClick={() => setNodeLLMRoute(id, key)}
                    />
                  );
                })
              )}
            <DropdownMenuItem
              icon={<Sparkles className="w-4 h-4" />}
              label="Open LLM Control Center..."
              onClick={() => setLLMControlOpen(true)}
            />
            <DropdownMenuDivider />
            <DropdownMenuItem
              label="Git Status"
              description="Inspect branch & modified files"
              onClick={() => sendCommand('git status -sb')}
            />
            <DropdownMenuItem
              icon={<Eraser className="w-4 h-4" />}
              label="Clear Screen"
              onClick={handleClear}
            />
            <DropdownMenuItem
              icon={<RefreshCw className="w-4 h-4" />}
              label="Restart PTY Process"
              onClick={handleRestart}
            />
            <DropdownMenuItem
              icon={<X className="w-4 h-4" />}
              label="Detach Card (Keep PTY Running)"
              description="Remove o card do board sem encerrar o processo no backend"
              onClick={() => detachNode(id)}
            />
          </DropdownMenu>

          <IconButton
            size="sm"
            variant="ghost"
            label="Focus terminal"
            tooltip="Zoom to this terminal"
            icon={<Maximize2 className="w-3.5 h-3.5" />}
            onClick={handleFocusNode}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Close agent"
            tooltip="Terminate PTY & close card"
            icon={<X className="w-3.5 h-3.5" />}
            onClick={() => removeNode(id)}
          />
        </HStack>
      </HStack>

      {/* Non-destructive LOD Snapshot Overlay when zoomed far out (< 50%) */}
      {nodeData.lastError && (
        <Banner
          status="error"
          container="section"
          title="Falha na sessão do terminal"
          description={nodeData.lastError}
          endContent={
            <Button size="sm" variant="secondary" label="Retry" onClick={handleRestart} />
          }
        />
      )}
      {isCompactZoom && (
        <VStack
          gap={2}
          padding={4}
          vAlign="between"
          width="100%"
          height="100%"
          className="bg-surface select-none"
        >
          <VStack gap={1.5}>
            <HStack hAlign="between" vAlign="center">
              <Text type="code" size="xsm" color="secondary" maxLines={1}>
                {nodeData.cwd}
              </Text>
              {nodeData.pid ? (
                <Text type="supporting" size="xsm" hasTabularNumbers>
                  PID {nodeData.pid}
                </Text>
              ) : null}
            </HStack>
            {nodeData.stateReason ? (
              <Text size="sm" weight="medium" color={nodeData.state === 'NEEDS_YOU' ? 'accent' : 'primary'} maxLines={1}>
                {nodeData.stateReason}
              </Text>
            ) : null}
          </VStack>

          <VStack
            gap={0.5}
            padding={2}
            className="rounded-lg border border-border canvas-terminal-surface overflow-hidden"
          >
            {lines.length > 0 ? (
              lines.slice(-4).map((ln, idx) => (
                <Text key={idx} type="code" size="xsm" maxLines={1} color="secondary">
                  {ln}
                </Text>
              ))
            ) : (
              <Text type="supporting" size="xsm" color="secondary">
                Ready at prompt — zoom in to type
              </Text>
            )}
          </VStack>

          <HStack hAlign="between" vAlign="center">
            <Text type="supporting" size="xsm" color="secondary">
              LOD Snapshot Mode (60 FPS)
            </Text>
            <RotateCcw className="w-3.5 h-3.5 text-secondary" />
          </HStack>
        </VStack>
      )}

      {/* Persistent Xterm Mount Surface (nodrag + nowheel prevents canvas hijack!) */}
      <VStack
        ref={terminalHostRef}
        gap={0}
        width="100%"
        height="100%"
        className={
          isCompactZoom
            ? 'hidden'
            : 'flex-1 min-h-0 w-full canvas-terminal-surface nodrag nowheel cursor-text select-text'
        }
      />
    </VStack>
  );
};
