import React, { useMemo, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { VStack } from '@astryxdesign/core/VStack';
import { TextInput } from '@astryxdesign/core/TextInput';
import { List, ListItem } from '@astryxdesign/core/List';
import { Kbd } from '@astryxdesign/core/Kbd';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import {
  Search,
  Terminal,
  Globe,
  StickyNote,
  LayoutGrid,
  Maximize,
  FolderGit2,
  Palette,
  Crosshair,
  Plus,
  AppWindow,
  MessageSquare,
  Cpu,
  Code2,
  Workflow,
} from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import type { TerminalNodeData } from '../../types';

interface PaletteAction {
  id: string;
  label: string;
  description: string;
  shortcut?: string;
  icon: React.ReactNode;
  run: () => void;
}

export const WorkspaceCommandPalette: React.FC = () => {
  const isOpen = useCanvasStore((s) => s.isCommandPaletteOpen);
  const setOpen = useCanvasStore((s) => s.setCommandPaletteOpen);

  const nodes = useCanvasStore((s) => s.nodes);
  const addTerminalNode = useCanvasStore((s) => s.addTerminalNode);
  const addWebPreviewNode = useCanvasStore((s) => s.addWebPreviewNode);
  const addWindowMirrorNode = useCanvasStore((s) => s.addWindowMirrorNode);
  const addNoteNode = useCanvasStore((s) => s.addNoteNode);
  const addCodeNode = useCanvasStore((s) => s.addCodeNode);
  const addDiagramNode = useCanvasStore((s) => s.addDiagramNode);
  const webChatPresets = useCanvasStore((s) => s.webChatPresets);
  const openOrSwitchWebChat = useCanvasStore((s) => s.openOrSwitchWebChat);
  const autoArrangeGrid = useCanvasStore((s) => s.autoArrangeGrid);
  const createBoard = useCanvasStore((s) => s.createBoard);
  const setNewAgentModalOpen = useCanvasStore((s) => s.setNewAgentModalOpen);
  const setFolderBrowserOpen = useCanvasStore((s) => s.setFolderBrowserOpen);
  const setInspectorOpen = useCanvasStore((s) => s.setInspectorOpen);
  const setLLMControlOpen = useCanvasStore((s) => s.setLLMControlOpen);
  const setThemeSlug = useCanvasStore((s) => s.setThemeSlug);
  const setSelectedNodeId = useCanvasStore((s) => s.setSelectedNodeId);

  const { fitView } = useReactFlow();
  const [query, setQuery] = useState('');

  const actions = useMemo<PaletteAction[]>(() => {
    const base: PaletteAction[] = [
      {
        id: 'open-llm-control-center',
        label: 'Open LLM Control Center (Providers, Routes, Usage, Privacy)',
        description: 'Configurar chaves API, grupos de failover, telemetria e masking no gateway local',
        icon: <Cpu className="w-4 h-4 text-accent" />,
        run: () => setLLMControlOpen(true),
      },
      {
        id: 'new-agent-modal',
        label: 'New AI Agent (Custom / Git Worktree)…',
        description: 'Abrir configurador completo de terminal e branch isolada',
        icon: <Plus className="w-4 h-4 text-accent" />,
        run: () => setNewAgentModalOpen(true),
      },
      {
        id: 'quick-ps',
        label: 'Quick Spawn: PowerShell Agent',
        description: 'Criar terminal Windows PowerShell imediatamente no canvas',
        icon: <Terminal className="w-4 h-4 text-accent" />,
        run: () => addTerminalNode({ shell: 'powershell' }),
      },
      {
        id: 'quick-wsl',
        label: 'Quick Spawn: WSL2 Ubuntu Agent',
        description: 'Criar terminal Linux WSL2 imediatamente no canvas',
        icon: <Terminal className="w-4 h-4 text-accent" />,
        run: () => addTerminalNode({ shell: 'wsl' }),
      },
      {
        id: 'add-preview',
        label: 'Add Live Browser / Web Preview Card',
        description: 'Abrir navegador para localhost ou chats web',
        icon: <Globe className="w-4 h-4 text-accent" />,
        run: () => addWebPreviewNode(),
      },
      {
        id: 'add-window-mirror',
        label: 'Mirror Desktop App Window (Miniatura ao Vivo)',
        description: 'Exibir Claude Desktop, Codex Desktop ou outra janela Windows no canvas',
        icon: <AppWindow className="w-4 h-4 text-accent" />,
        run: () => addWindowMirrorNode(),
      },
      ...webChatPresets.map((preset) => ({
        id: `webchat-${preset.id}`,
        label: `Open Web Chat: ${preset.label}`,
        description: preset.url,
        icon: <MessageSquare className="w-4 h-4 text-accent" />,
        run: () => {
          const nid = openOrSwitchWebChat(preset);
          setTimeout(() => fitView({ nodes: [{ id: nid }], duration: 360, padding: 0.16 }), 60);
        },
      })),
      {
        id: 'add-note',
        label: 'Add Mission Spec Note',
        description: 'Criar nota de contexto ou arquitetura no quadro',
        icon: <StickyNote className="w-4 h-4 text-accent" />,
        run: () => addNoteNode(),
      },
      {
        id: 'add-code-editor',
        label: 'Add Code Editor Card (CodeMirror 6)',
        description: 'Abrir editor de código e arquivos do workspace no canvas',
        icon: <Code2 className="w-4 h-4 text-accent" />,
        run: () => {
          const nid = addCodeNode();
          setTimeout(() => fitView({ nodes: [{ id: nid }], duration: 360, padding: 0.16 }), 60);
        },
      },
      {
        id: 'add-diagram',
        label: 'Add Architecture Diagram Card (Mermaid)',
        description: 'Criar card visual de fluxograma, sequência ou máquina de estados',
        icon: <Workflow className="w-4 h-4 text-accent" />,
        run: () => {
          const nid = addDiagramNode();
          setTimeout(() => fitView({ nodes: [{ id: nid }], duration: 360, padding: 0.16 }), 60);
        },
      },
      {
        id: 'arrange-grid',
        label: 'Auto-Arrange Cards in Clean Grid',
        description: 'Organizar todos os terminais e previews automaticamente',
        icon: <LayoutGrid className="w-4 h-4 text-secondary" />,
        run: () => {
          autoArrangeGrid();
          setTimeout(() => fitView({ duration: 380, padding: 0.18 }), 60);
        },
      },
      {
        id: 'fit-view',
        label: 'Fit Entire Board in Viewport',
        description: 'Enquadrar todos os agentes na tela',
        icon: <Maximize className="w-4 h-4 text-secondary" />,
        run: () => fitView({ duration: 380, padding: 0.18 }),
      },
      {
        id: 'browse-folder',
        label: 'Switch Project Repository Folder…',
        description: 'Navegar pelos discos do Windows e escolher repositório Git',
        icon: <FolderGit2 className="w-4 h-4 text-secondary" />,
        run: () => setFolderBrowserOpen(true),
      },
      {
        id: 'open-inspector',
        label: 'Open Mission Control & Worktrees Drawer',
        description: 'Inspecionar agentes, worktrees e telemetria Go',
        icon: <Crosshair className="w-4 h-4 text-secondary" />,
        run: () => setInspectorOpen(true),
      },
      {
        id: 'new-board',
        label: 'Create New Workspace Tab',
        description: 'Abrir um novo quadro infinito independente',
        icon: <Plus className="w-4 h-4 text-secondary" />,
        run: () => createBoard(),
      },
      {
        id: 'theme-gothic',
        label: 'Theme: Gothic Noir (Dark)',
        description: 'Aplicar tema escuro editorial Astryx Gothic',
        icon: <Palette className="w-4 h-4 text-secondary" />,
        run: () => setThemeSlug('gothic'),
      },
      {
        id: 'theme-neutral',
        label: 'Theme: Neutral Studio',
        description: 'Aplicar tema minimalista Astryx Neutral',
        icon: <Palette className="w-4 h-4 text-secondary" />,
        run: () => setThemeSlug('neutral'),
      },
      {
        id: 'theme-stone',
        label: 'Theme: Warm Stone',
        description: 'Aplicar tema Astryx Stone',
        icon: <Palette className="w-4 h-4 text-secondary" />,
        run: () => setThemeSlug('stone'),
      },
      {
        id: 'theme-matcha',
        label: 'Theme: Matcha Botanical',
        description: 'Aplicar tema Astryx Matcha',
        icon: <Palette className="w-4 h-4 text-secondary" />,
        run: () => setThemeSlug('matcha'),
      },
    ];

    const agentItems: PaletteAction[] = nodes
      .filter((n) => n.type === 'terminalNode')
      .map((n) => {
        const d = n.data as unknown as TerminalNodeData;
        return {
          id: `jump-${n.id}`,
          label: `Jump to Agent: ${d.title}`,
          description: `${d.state} · ${d.shell.toUpperCase()} · ${d.branch || 'main'}`,
          icon: <Crosshair className="w-4 h-4 text-accent" />,
          run: () => {
            setSelectedNodeId(n.id);
            fitView({ nodes: [{ id: n.id }], duration: 400, padding: 0.18 });
          },
        };
      });

    return [...agentItems, ...base];
  }, [
    nodes,
    addTerminalNode,
    addWebPreviewNode,
    addWindowMirrorNode,
    addNoteNode,
    addCodeNode,
    addDiagramNode,
    webChatPresets,
    openOrSwitchWebChat,
    autoArrangeGrid,
    createBoard,
    fitView,
    setFolderBrowserOpen,
    setInspectorOpen,
    setLLMControlOpen,
    setNewAgentModalOpen,
    setSelectedNodeId,
    setThemeSlug,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) || a.description.toLowerCase().includes(q)
    );
  }, [actions, query]);

  const execute = (act: PaletteAction) => {
    setOpen(false);
    setQuery('');
    act.run();
  };

  return (
    <Dialog isOpen={isOpen} onOpenChange={setOpen} width={580} purpose="info">
      <Layout
        header={
          <DialogHeader
            title="Command Palette"
            subtitle="Acesso rápido a agentes, layouts, worktrees e temas Astryx"
            onOpenChange={setOpen}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              <TextInput
                label="Search commands"
                isLabelHidden
                hasAutoFocus
                hasClear
                startIcon={<Search className="w-4 h-4" />}
                placeholder="Busque comandos, agentes, temas (Enter executa o primeiro)..."
                value={query}
                onChange={setQuery}
                onEnter={() => {
                  if (filtered.length > 0) {
                    execute(filtered[0]);
                  }
                }}
              />

              <VStack gap={0} isScrollable height={320} className="rounded-xl border border-border">
                {filtered.length > 0 ? (
                  <List density="compact" hasDividers>
                    {filtered.map((item) => (
                      <ListItem
                        key={item.id}
                        label={item.label}
                        description={item.description}
                        startContent={item.icon}
                        endContent={item.shortcut ? <Kbd keys={item.shortcut} /> : undefined}
                        onClick={() => execute(item)}
                      />
                    ))}
                  </List>
                ) : (
                  <EmptyState
                    isCompact
                    title="Nenhum comando encontrado"
                    description="Tente buscar por agent, wsl, grid, theme ou worktree."
                  />
                )}
              </VStack>
            </VStack>
          </LayoutContent>
        }
      />
    </Dialog>
  );
};
