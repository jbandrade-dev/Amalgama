import React, { useCallback, useEffect, useRef, useState } from 'react';
import { NodeResizer, useReactFlow } from '@xyflow/react';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { IconButton } from '@astryxdesign/core/IconButton';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuDivider,
} from '@astryxdesign/core/DropdownMenu';
import { useToast } from '@astryxdesign/core/Toast';
import {
  AppWindow,
  ExternalLink,
  Maximize2,
  Pause,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import type { DesktopWindowInfo, WindowMirrorNodeData } from '../../types';
import { ptySocket } from '../../services/ptySocket';
import { useCanvasStore } from '../../store/canvasStore';

export const WindowMirrorNode: React.FC<any> = ({ id, data, selected }) => {
  const nodeData = data as WindowMirrorNodeData;
  const isCompactZoom = useCanvasStore((s) => s.isCompactZoom);
  const removeNode = useCanvasStore((s) => s.removeNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const { fitView } = useReactFlow();
  const showToast = useToast();

  const [availableWindows, setAvailableWindows] = useState<DesktopWindowInfo[]>([]);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isClosed, setIsClosed] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string>('');
  const thumbUrlRef = useRef<string | null>(null);

  const isPaused = Boolean(nodeData.isPaused);
  const refreshMs = nodeData.refreshMs || 1500;

  const refreshWindowList = useCallback(async () => {
    try {
      const list = await ptySocket.listDesktopWindows();
      setAvailableWindows(list);
    } catch {
      // ignore offline tick
    }
  }, []);

  useEffect(() => {
    refreshWindowList();
  }, [refreshWindowList]);

  const captureOnce = useCallback(async () => {
    if (!nodeData.hwnd) return;
    try {
      const res = await ptySocket.fetchWindowThumbnail(nodeData.hwnd);
      if (res.notFound) {
        setIsClosed(true);
        return;
      }
      setIsClosed(false);
      setIsMinimized(res.minimized);
      if (res.blob) {
        const nextUrl = URL.createObjectURL(res.blob);
        if (thumbUrlRef.current) {
          URL.revokeObjectURL(thumbUrlRef.current);
        }
        thumbUrlRef.current = nextUrl;
        setThumbUrl(nextUrl);
        setLastUpdated(new Date().toLocaleTimeString());
      }
    } catch {
      // keep previous thumbnail frame cleanly
    }
  }, [nodeData.hwnd]);

  useEffect(() => {
    return () => {
      if (thumbUrlRef.current) {
        URL.revokeObjectURL(thumbUrlRef.current);
        thumbUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!nodeData.hwnd || isPaused || isCompactZoom) return;
    captureOnce();
    const timer = setInterval(captureOnce, refreshMs);
    return () => clearInterval(timer);
  }, [nodeData.hwnd, isPaused, isCompactZoom, refreshMs, captureOnce]);

  const handleSelectWindow = (win: DesktopWindowInfo) => {
    setIsClosed(false);
    setIsMinimized(win.minimized);
    updateNodeData(id, {
      hwnd: win.hwnd,
      title: win.title,
      processName: win.processName,
      isPaused: false,
    });
  };

  const handleFocusApp = async () => {
    if (!nodeData.hwnd) return;
    try {
      await ptySocket.focusDesktopWindow(nodeData.hwnd);
      setIsMinimized(false);
      setTimeout(captureOnce, 280);
    } catch (err: any) {
      showToast({
        body: err?.message || 'Não foi possível focar a janela no Windows.',
        type: 'error',
        uniqueID: 'win-focus-err',
      });
    }
  };

  const statusConfig = (() => {
    if (!nodeData.hwnd) {
      return { dot: 'neutral' as const, badge: 'neutral' as const, label: 'Select App', pulse: false };
    }
    if (isClosed) {
      return { dot: 'error' as const, badge: 'error' as const, label: 'Closed', pulse: false };
    }
    if (isMinimized) {
      return { dot: 'warning' as const, badge: 'warning' as const, label: 'Minimized', pulse: false };
    }
    if (isPaused) {
      return { dot: 'neutral' as const, badge: 'neutral' as const, label: 'Paused', pulse: false };
    }
    return { dot: 'success' as const, badge: 'success' as const, label: 'Live', pulse: true };
  })();

  const outerClasses = [
    'canvas-node-shell w-full h-full overflow-hidden',
    selected ? 'canvas-node-selected' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <VStack gap={0} width="100%" height="100%" className={outerClasses}>
      <NodeResizer isVisible={selected} minWidth={380} minHeight={260} />

      {/* Drag Handle Header (consistent with TerminalNode & WebPreviewNode) */}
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
            variant={statusConfig.dot}
            label={statusConfig.label}
            isPulsing={statusConfig.pulse}
          />
          <AppWindow className="w-4 h-4 text-accent shrink-0" />
          <Text weight="semibold" size="sm" maxLines={1}>
            {nodeData.title || 'Desktop App Mirror'}
          </Text>
        </HStack>

        <HStack gap={1} vAlign="center" className="nodrag shrink-0">
          <Badge variant={statusConfig.badge} label={statusConfig.label} />

          <DropdownMenu
            alignment="end"
            button={{
              label: nodeData.processName || 'Pick App',
              variant: 'secondary',
              size: 'sm',
            }}
          >
            <DropdownMenuItem
              icon={<RefreshCw className="w-4 h-4" />}
              label="Refresh Windows List"
              description="Atualizar janelas abertas no Windows"
              onClick={refreshWindowList}
            />
            <DropdownMenuDivider />
            {availableWindows.length > 0 ? (
              availableWindows.slice(0, 18).map((win) => (
                <DropdownMenuItem
                  key={win.hwnd}
                  label={win.title.length > 44 ? `${win.title.slice(0, 44)}…` : win.title}
                  description={`${win.processName || 'app'}${win.minimized ? ' · Minimized' : ''}`}
                  onClick={() => handleSelectWindow(win)}
                />
              ))
            ) : (
              <DropdownMenuItem
                label="No open desktop windows found"
                onClick={refreshWindowList}
              />
            )}
          </DropdownMenu>

          {nodeData.hwnd && (
            <>
              <IconButton
                size="sm"
                variant="ghost"
                label={isPaused ? 'Resume live capture' : 'Pause live capture'}
                tooltip={isPaused ? 'Retomar miniatura ao vivo' : 'Pausar captura'}
                icon={isPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                onClick={() => updateNodeData(id, { isPaused: !isPaused })}
              />
              <Button
                size="sm"
                variant="primary"
                label="Focus"
                icon={<ExternalLink className="w-3.5 h-3.5" />}
                onClick={handleFocusApp}
              />
            </>
          )}

          <IconButton
            size="sm"
            variant="ghost"
            label="Focus card"
            tooltip="Centralizar card"
            icon={<Maximize2 className="w-3.5 h-3.5" />}
            onClick={() => fitView({ nodes: [{ id }], duration: 380, padding: 0.16 })}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Close mirror"
            tooltip="Fechar miniatura"
            icon={<X className="w-3.5 h-3.5" />}
            onClick={() => removeNode(id)}
          />
        </HStack>
      </HStack>

      {/* Body: Live Thumbnail or Compact LOD / Picker */}
      {isCompactZoom ? (
        <VStack
          gap={2}
          padding={4}
          hAlign="center"
          vAlign="center"
          width="100%"
          height="100%"
          className="bg-surface select-none"
        >
          <AppWindow className="w-7 h-7 text-accent" />
          <Text weight="semibold" maxLines={1}>
            {nodeData.title || 'Desktop App Mirror'}
          </Text>
          <Text size="xsm" color="secondary">
            {nodeData.processName || 'Win32 PrintWindow'} · {statusConfig.label}
          </Text>
        </VStack>
      ) : !nodeData.hwnd ? (
        <VStack
          gap={3}
          padding={5}
          hAlign="center"
          vAlign="center"
          width="100%"
          height="100%"
          className="flex-1 min-h-0 bg-surface nodrag"
        >
          <EmptyState
            isCompact
            title="Espelhar App Desktop em Miniatura"
            description="Escolha Claude Desktop, Codex Desktop, VS Code ou qualquer janela aberta no menu 'Pick App' acima. Clique na miniatura para trazer a janela real à frente."
          />
          <Button
            size="sm"
            variant="secondary"
            label="Atualizar Lista de Janelas"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={refreshWindowList}
          />
        </VStack>
      ) : (
        <VStack
          gap={0}
          width="100%"
          height="100%"
          className="flex-1 min-h-0 bg-background nodrag nowheel overflow-hidden relative"
        >
          {thumbUrl ? (
            <VStack
              gap={0}
              width="100%"
              height="100%"
              hAlign="center"
              vAlign="center"
              className="flex-1 min-h-0 cursor-pointer overflow-hidden"
              onClick={handleFocusApp}
            >
              <img
                src={thumbUrl}
                alt={nodeData.title}
                draggable={false}
                className="w-full h-full object-contain select-none"
              />
            </VStack>
          ) : (
            <VStack
              gap={2}
              padding={4}
              hAlign="center"
              vAlign="center"
              width="100%"
              height="100%"
              className="flex-1 min-h-0"
            >
              <Text size="sm" color="secondary">
                {isMinimized
                  ? 'Janela minimizada no Windows — clique em Focus para restaurar.'
                  : isClosed
                    ? 'A janela selecionada foi fechada. Escolha outra em Pick App.'
                    : 'Capturando miniatura ao vivo…'}
              </Text>
            </VStack>
          )}

          <HStack
            gap={2}
            paddingInline={3}
            paddingBlock={1}
            hAlign="between"
            vAlign="center"
            className="border-t border-border bg-surface select-none"
          >
            <Text size="xsm" color="secondary" maxLines={1}>
              {isMinimized
                ? 'Minimizada (último frame mantido) · Clique na imagem para restaurar'
                : 'Clique na miniatura para focar a janela real no Windows'}
            </Text>
            {lastUpdated && (
              <Text size="xsm" type="supporting" color="secondary" hasTabularNumbers>
                {lastUpdated}
              </Text>
            )}
          </HStack>
        </VStack>
      )}
    </VStack>
  );
};
