import React, { useState, useEffect, useRef } from 'react';
import { useReactFlow } from '@xyflow/react';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Text } from '@astryxdesign/core/Text';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuDivider,
} from '@astryxdesign/core/DropdownMenu';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Mic,
  Radio,
  Plus,
  Globe,
  StickyNote,
  Send,
  Terminal,
  AppWindow,
  MessageSquare,
  Code2,
  Workflow,
} from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';
import type { TerminalNodeData } from '../../types';

export const BottomDock: React.FC = () => {
  const boards = useCanvasStore((s) => s.boards);
  const nodes = useCanvasStore((s) => s.nodes);
  const selectedNodeId = useCanvasStore((s) => s.selectedNodeId);
  const connectionState = useCanvasStore((s) => s.connectionState);
  const workingCount = useCanvasStore((s) => s.workingCount);
  const needsYouCount = useCanvasStore((s) => s.needsYouCount);
  const restingCount = useCanvasStore((s) => s.restingCount);
  const globalNeedsYouCount = useCanvasStore((s) => s.globalNeedsYouCount);
  const zoomPercent = useCanvasStore((s) => s.zoomPercent);

  const setNewAgentModalOpen = useCanvasStore((s) => s.setNewAgentModalOpen);
  const addWebPreviewNode = useCanvasStore((s) => s.addWebPreviewNode);
  const addWindowMirrorNode = useCanvasStore((s) => s.addWindowMirrorNode);
  const addNoteNode = useCanvasStore((s) => s.addNoteNode);
  const addCodeNode = useCanvasStore((s) => s.addCodeNode);
  const addDiagramNode = useCanvasStore((s) => s.addDiagramNode);
  const webChatPresets = useCanvasStore((s) => s.webChatPresets);
  const openOrSwitchWebChat = useCanvasStore((s) => s.openOrSwitchWebChat);
  const setSelectedNodeId = useCanvasStore((s) => s.setSelectedNodeId);
  const focusNodeAcrossBoards = useCanvasStore((s) => s.focusNodeAcrossBoards);

  const { fitView } = useReactFlow();
  const showToast = useToast();

  const [inputCommand, setInputCommand] = useState('');
  const [targetScope, setTargetScope] = useState<'active' | 'all'>('active');
  const [isListening, setIsListening] = useState(false);
  const [recognition, setRecognition] = useState<any>(null);
  const [needsYouAnnouncement, setNeedsYouAnnouncement] = useState('');
  const prevGlobalNeedsYouRef = useRef(globalNeedsYouCount);

  // Announce only when the NEEDS_YOU count grows
  useEffect(() => {
    if (globalNeedsYouCount > prevGlobalNeedsYouRef.current) {
      setNeedsYouAnnouncement(
        globalNeedsYouCount === 1
          ? '1 agente aguardando você'
          : `${globalNeedsYouCount} agentes aguardando você`
      );
    } else if (globalNeedsYouCount < prevGlobalNeedsYouRef.current) {
      // Clear so the same count is announced again next time it is reached.
      setNeedsYouAnnouncement('');
    }
    prevGlobalNeedsYouRef.current = globalNeedsYouCount;
  }, [globalNeedsYouCount]);

  useEffect(() => {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) return;
    const rec = new SpeechRecognition();
    rec.continuous = false;
    rec.interimResults = false;
    rec.lang = 'pt-BR';

    rec.onresult = (event: any) => {
      const transcript = event.results?.[0]?.[0]?.transcript;
      if (transcript) {
        setInputCommand((prev) => (prev ? `${prev} ${transcript}` : transcript));
      }
      setIsListening(false);
    };
    rec.onerror = () => setIsListening(false);
    rec.onend = () => setIsListening(false);
    setRecognition(rec);
  }, []);

  const terminalNodes = nodes.filter((n) => n.type === 'terminalNode');

  const resolveActiveTerminal = () => {
    if (selectedNodeId) {
      const sel = terminalNodes.find((n) => n.id === selectedNodeId);
      if (sel) return sel;
    }
    const needy = terminalNodes.find(
      (n) => (n.data as unknown as TerminalNodeData).state === 'NEEDS_YOU'
    );
    if (needy) return needy;
    return terminalNodes[0] || null;
  };

  const resolvePendingAttentionTarget = () => {
    const active = resolveActiveTerminal();
    if (active) {
      const ad = active.data as unknown as TerminalNodeData;
      if (ad.state === 'NEEDS_YOU' && ad.attentionId) {
        return { node: active, data: ad };
      }
    }
    const needyInBoard = terminalNodes.find((n) => {
      const d = n.data as unknown as TerminalNodeData;
      return d.state === 'NEEDS_YOU' && Boolean(d.attentionId);
    });
    if (needyInBoard) {
      return { node: needyInBoard, data: needyInBoard.data as unknown as TerminalNodeData };
    }
    return null;
  };

  const dispatchInput = (payload: string) => {
    if (connectionState !== 'connected') {
      showToast({
        body: 'Backend offline ou reconectando — comando bloqueado para evitar duplicação.',
        type: 'error',
        uniqueID: 'cmd-offline',
      });
      return;
    }

    if (targetScope === 'all') {
      if (terminalNodes.length === 0) {
        showToast({ body: 'Nenhum agente aberto no board atual.', uniqueID: 'no-agent' });
        return;
      }
      let sent = 0;
      terminalNodes.forEach((n) => {
        const d = n.data as unknown as TerminalNodeData;
        if (ptySocket.write(n.id, payload, d.incarnationId)) sent++;
      });
      showToast({
        body: `Comando enviado para ${sent}/${terminalNodes.length} agentes em paralelo.`,
        uniqueID: 'broadcast-sent',
      });
      return;
    }

    const target = resolveActiveTerminal();
    if (!target) {
      showToast({ body: 'Crie um agente de terminal primeiro.', uniqueID: 'no-agent' });
      return;
    }
    const td = target.data as unknown as TerminalNodeData;
    ptySocket.write(target.id, payload, td.incarnationId);
  };

  const handleTargetedApprove = async () => {
    const pending = resolvePendingAttentionTarget();
    if (!pending || !pending.data.attentionId) {
      showToast({
        body: 'Nenhum pedido NEEDS_YOU pendente com attentionId válido.',
        uniqueID: 'no-pending-att',
      });
      return;
    }
    const res = await ptySocket.approveAttention(
      pending.node.id,
      pending.data.incarnationId,
      pending.data.attentionId,
      'y\r'
    );
    if (!res.ok) {
      showToast({
        body:
          res.reason === 'stale_attention' || res.reason === 'stale_incarnation'
            ? 'Pedido já expirou ou o agente mudou de estado — nada foi enviado.'
            : `Não foi possível aprovar (${res.reason || 'erro'})`,
        type: 'error',
        uniqueID: 'approve-nack',
      });
    }
  };

  const handleSendCommand = () => {
    const trimmed = inputCommand.trim();
    if (!trimmed) return;
    dispatchInput(`${trimmed}\r`);
    setInputCommand('');
  };

  const handleJumpToNeedy = () => {
    const localNeedy = terminalNodes.find(
      (n) => (n.data as unknown as TerminalNodeData).state === 'NEEDS_YOU'
    );
    if (localNeedy) {
      setSelectedNodeId(localNeedy.id);
      fitView({ nodes: [{ id: localNeedy.id }], duration: 420, padding: 0.18 });
      return;
    }
    for (const board of boards) {
      const remoteNeedy = (board.nodes || []).find(
        (n) =>
          n.type === 'terminalNode' &&
          (n.data as unknown as TerminalNodeData).state === 'NEEDS_YOU'
      );
      if (remoteNeedy) {
        focusNodeAcrossBoards(board.id, remoteNeedy.id);
        setTimeout(() => fitView({ nodes: [{ id: remoteNeedy.id }], duration: 420, padding: 0.18 }), 80);
        return;
      }
    }
  };

  const toggleVoice = () => {
    if (!recognition) {
      showToast({
        body: 'Ditado de voz requer Chrome/Edge/Electron com permissão de microfone.',
        uniqueID: 'voice-unsupported',
      });
      return;
    }
    if (isListening) {
      recognition.stop();
      setIsListening(false);
    } else {
      try {
        recognition.start();
        setIsListening(true);
      } catch {
        setIsListening(false);
      }
    }
  };

  const activeTarget = resolveActiveTerminal();
  const activeTitle = activeTarget
    ? (activeTarget.data as unknown as TerminalNodeData).title
    : 'No agent';

  return (
    <VStack
      gap={2}
      hAlign="center"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 w-11/12 max-w-5xl pointer-events-none select-none"
    >
      <VisuallyHidden as="div" aria-live="polite">
        {needsYouAnnouncement}
      </VisuallyHidden>

      {/* Symvibe Status Pill ("Who is working, who is resting, who needs you") */}
      <HStack className="pointer-events-auto">
        <Card elevation="med" padding={1}>
          <HStack gap={3} paddingInline={2} vAlign="center">
            <HStack gap={1.5} vAlign="center">
              <StatusDot variant="success" label="Working" isPulsing={workingCount > 0} />
              <Text size="xsm" weight="medium" hasTabularNumbers>
                {workingCount} Working
              </Text>
            </HStack>

            <Button
              size="sm"
              variant={globalNeedsYouCount > 0 ? 'primary' : 'ghost'}
              isDisabled={globalNeedsYouCount === 0}
              label={
                globalNeedsYouCount > needsYouCount
                  ? `${globalNeedsYouCount} Needs You (Global)`
                  : `${globalNeedsYouCount} Needs You`
              }
              tooltip={
                globalNeedsYouCount > 0
                  ? 'Saltar para agente aguardando input em qualquer board (Alt+N)'
                  : 'All agents autonomous'
              }
              icon={
                <StatusDot
                  variant={globalNeedsYouCount > 0 ? 'warning' : 'neutral'}
                  label="Needs You"
                  isPulsing={globalNeedsYouCount > 0}
                />
              }
              onClick={handleJumpToNeedy}
            />

            <HStack gap={1.5} vAlign="center">
              <StatusDot variant="neutral" label="Resting" />
              <Text size="xsm" color="secondary" hasTabularNumbers>
                {restingCount} Resting
              </Text>
            </HStack>

            <Text size="xsm" type="supporting" color="secondary" hasTabularNumbers>
              Zoom {zoomPercent}%
            </Text>
          </HStack>
        </Card>
      </HStack>

      {/* Main Command Composer & Node Launcher Dock */}
      <HStack width="100%" className="pointer-events-auto">
        <Card elevation="high" padding={2} width="100%">
        <HStack gap={2} vAlign="center" width="100%">
          <IconButton
            size="md"
            variant={isListening ? 'destructive' : 'secondary'}
            label={isListening ? 'Stop voice dictation' : 'Push-to-talk voice'}
            tooltip={isListening ? 'Ouvindo… clique para parar' : 'Comando por voz (PT-BR)'}
            icon={isListening ? <Radio className="w-4 h-4 animate-spin" /> : <Mic className="w-4 h-4" />}
            onClick={toggleVoice}
          />

          <HStack className="hidden md:flex shrink-0" vAlign="center">
            <SegmentedControl
              size="sm"
              label="Command target"
              value={targetScope}
              onChange={(v) => setTargetScope(v as 'active' | 'all')}
            >
              <SegmentedControlItem value="active" label="Active" />
              <SegmentedControlItem value="all" label="All" />
            </SegmentedControl>
          </HStack>

          <HStack className="flex-1 min-w-0" vAlign="center">
            <TextInput
              label="Command input"
              isLabelHidden
              size="md"
              width="100%"
              startIcon={<Terminal className="w-4 h-4" />}
              value={inputCommand}
              onChange={(val) => setInputCommand(val)}
              onEnter={handleSendCommand}
              placeholder={
                targetScope === 'all'
                  ? `Broadcast to all ${terminalNodes.length} agents…`
                  : `Send to ${activeTitle} (e.g. claude, git status, y)…`
              }
            />
          </HStack>

          {inputCommand.trim().length > 0 && (
            <IconButton
              size="md"
              variant="primary"
              label="Send command"
              icon={<Send className="w-4 h-4" />}
              onClick={handleSendCommand}
            />
          )}

          <HStack gap={1} vAlign="center" className="hidden xl:flex shrink-0">
            <Button
              size="sm"
              variant="secondary"
              label="[y]"
              isDisabled={targetScope === 'all' || !resolvePendingAttentionTarget()}
              tooltip={
                targetScope === 'all'
                  ? 'Desabilitado no modo All para evitar aprovação em lote cega'
                  : 'Aprovar pedido pendente com ID específico (y + Enter)'
              }
              onClick={handleTargetedApprove}
            />
            <Button
              size="sm"
              variant="ghost"
              label="Ctrl+C"
              tooltip="Send SIGINT interrupt"
              onClick={() => dispatchInput('\x03')}
            />
          </HStack>

          <HStack gap={1.5} vAlign="center" className="shrink-0">
            <Button
              size="md"
              variant="primary"
              label="New Agent"
              icon={<Plus className="w-4 h-4" />}
              onClick={() => setNewAgentModalOpen(true)}
            />
            <DropdownMenu
              alignment="end"
              button={{
                label: 'Web Chats',
                variant: 'secondary',
                size: 'md',
                icon: <Globe className="w-4 h-4" />,
              }}
            >
              {webChatPresets.map((preset) => (
                <DropdownMenuItem
                  key={preset.id}
                  icon={<MessageSquare className="w-4 h-4" />}
                  label={preset.label}
                  description={preset.url}
                  onClick={() => {
                    const nodeId = openOrSwitchWebChat(preset);
                    setTimeout(() => fitView({ nodes: [{ id: nodeId }], duration: 360, padding: 0.16 }), 60);
                  }}
                />
              ))}
              <DropdownMenuDivider />
              <DropdownMenuItem
                icon={<Globe className="w-4 h-4" />}
                label="New Browser / Localhost Card"
                description="Abrir novo navegador em http://localhost:3000"
                onClick={() => addWebPreviewNode()}
              />
            </DropdownMenu>
            <IconButton
              size="md"
              variant="secondary"
              label="Mirror desktop app"
              tooltip="Espelhar janela desktop em miniatura (Claude/Codex Desktop)"
              icon={<AppWindow className="w-4 h-4" />}
              onClick={() => {
                const winId = addWindowMirrorNode();
                setTimeout(() => fitView({ nodes: [{ id: winId }], duration: 360, padding: 0.16 }), 60);
              }}
            />
            <IconButton
              size="md"
              variant="secondary"
              label="New code editor"
              tooltip="Novo card de código (CodeMirror 6)"
              icon={<Code2 className="w-4 h-4" />}
              onClick={() => {
                const cid = addCodeNode();
                setTimeout(() => fitView({ nodes: [{ id: cid }], duration: 360, padding: 0.16 }), 60);
              }}
            />
            <IconButton
              size="md"
              variant="secondary"
              label="New diagram card"
              tooltip="Novo diagrama de arquitetura (Mermaid)"
              icon={<Workflow className="w-4 h-4" />}
              onClick={() => {
                const did = addDiagramNode();
                setTimeout(() => fitView({ nodes: [{ id: did }], duration: 360, padding: 0.16 }), 60);
              }}
            />
            <IconButton
              size="md"
              variant="secondary"
              label="Add spec note"
              tooltip="Add prompt/architecture note card"
              icon={<StickyNote className="w-4 h-4" />}
              onClick={() => addNoteNode()}
            />
          </HStack>
        </HStack>
        </Card>
      </HStack>
    </VStack>
  );
};
