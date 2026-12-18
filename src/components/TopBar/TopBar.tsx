import React, { useEffect, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Token } from '@astryxdesign/core/Token';
import { Kbd } from '@astryxdesign/core/Kbd';
import { useToast } from '@astryxdesign/core/Toast';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuDivider,
} from '@astryxdesign/core/DropdownMenu';
import {
  Layers,
  Plus,
  FolderGit2,
  GitBranch,
  Palette,
  Search,
  Maximize,
  LayoutGrid,
  PanelRightOpen,
  Trash2,
  Sun,
  Moon,
  Cpu,
} from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import type { ThemeSlug } from '../../astryx-themes';

const THEME_LABELS: Record<ThemeSlug, string> = {
  gothic: 'Gothic Noir (Dark)',
  neutral: 'Neutral Studio',
  stone: 'Warm Stone',
  matcha: 'Matcha Botanical',
};

export const TopBar: React.FC = () => {
  const boards = useCanvasStore((s) => s.boards);
  const activeBoardId = useCanvasStore((s) => s.activeBoardId);
  const switchBoard = useCanvasStore((s) => s.switchBoard);
  const createBoard = useCanvasStore((s) => s.createBoard);
  const deleteBoard = useCanvasStore((s) => s.deleteBoard);

  const projectCwd = useCanvasStore((s) => s.projectCwd);
  const setProjectCwd = useCanvasStore((s) => s.setProjectCwd);
  const gitStatus = useCanvasStore((s) => s.gitStatus);
  const isPTYConnected = useCanvasStore((s) => s.isPTYConnected);
  const connectionState = useCanvasStore((s) => s.connectionState);
  const engineHealth = useCanvasStore((s) => s.engineHealth);
  const nodes = useCanvasStore((s) => s.nodes);
  const [confirmDeleteBoardOpen, setConfirmDeleteBoardOpen] = useState(false);

  const themeSlug = useCanvasStore((s) => s.themeSlug);
  const colorMode = useCanvasStore((s) => s.colorMode);
  const setThemeSlug = useCanvasStore((s) => s.setThemeSlug);
  const setColorMode = useCanvasStore((s) => s.setColorMode);

  const setFolderBrowserOpen = useCanvasStore((s) => s.setFolderBrowserOpen);
  const setCommandPaletteOpen = useCanvasStore((s) => s.setCommandPaletteOpen);
  const setInspectorOpen = useCanvasStore((s) => s.setInspectorOpen);
  const setLLMControlOpen = useCanvasStore((s) => s.setLLMControlOpen);
  const llmProviders = useCanvasStore((s) => s.llmProviders);
  const autoArrangeGrid = useCanvasStore((s) => s.autoArrangeGrid);
  const storageQuotaExceeded = useCanvasStore((s) => s.storageQuotaExceeded);
  const showToast = useToast();

  useEffect(() => {
    if (!storageQuotaExceeded) return;
    showToast({
      body: 'Armazenamento local cheio: o cache do navegador não está sendo salvo. O estado continua gravado no motor.',
      type: 'error',
      uniqueID: 'storage-quota',
    });
  }, [storageQuotaExceeded, showToast]);

  const { fitView } = useReactFlow();

  const handleChooseDirectory = async () => {
    if (window.electronAPI?.openDirectory) {
      const chosen = await window.electronAPI.openDirectory();
      if (chosen) {
        await setProjectCwd(chosen);
      }
      return;
    }
    setFolderBrowserOpen(true);
  };

  const folderShortName = projectCwd.split(/[\\/]/).filter(Boolean).pop() || projectCwd;

  return (
    <HStack
      gap={3}
      paddingInline={3}
      paddingBlock={1.5}
      hAlign="between"
      vAlign="center"
      className="border-b border-border bg-surface z-20 select-none electron-drag"
    >
      {/* Brand + Multi-Board Workspace Tabs */}
      <HStack gap={3} vAlign="center" className="electron-no-drag shrink-0">
        <HStack gap={2} vAlign="center" className="shrink-0">
          <Layers className="w-5 h-5 text-accent" />
          <Text weight="bold" size="sm">
            Canvas Infinity
          </Text>
        </HStack>

        {boards.length > 0 && (
          <HStack gap={1} vAlign="center" className="shrink-0">
            <HStack gap={1} vAlign="center" className="hidden lg:flex shrink-0">
              <SegmentedControl
                size="sm"
                label="Active workspace board"
                value={activeBoardId}
                onChange={(val) => switchBoard(val)}
              >
                {boards.map((b) => (
                  <SegmentedControlItem key={b.id} value={b.id} label={b.name} />
                ))}
              </SegmentedControl>

              <IconButton
                size="sm"
                variant="ghost"
                label="New workspace board"
                tooltip="Create new board"
                icon={<Plus className="w-3.5 h-3.5" />}
                onClick={() => createBoard()}
              />

              {boards.length > 1 && (
                <IconButton
                  size="sm"
                  variant="ghost"
                  label="Delete current board"
                  tooltip="Close active board"
                  icon={<Trash2 className="w-3.5 h-3.5" />}
                  onClick={() => {
                    const hasTerms = nodes.some((n) => n.type === 'terminalNode');
                    if (hasTerms) {
                      setConfirmDeleteBoardOpen(true);
                    } else {
                      deleteBoard(activeBoardId);
                    }
                  }}
                />
              )}
            </HStack>

            <HStack className="flex lg:hidden shrink-0" vAlign="center">
              <DropdownMenu
                alignment="start"
                button={{
                  label: boards.find((b) => b.id === activeBoardId)?.name || 'Boards',
                  variant: 'secondary',
                  size: 'sm',
                }}
              >
                {boards.map((b) => (
                  <DropdownMenuItem
                    key={b.id}
                    label={b.name}
                    description={b.id === activeBoardId ? 'Board ativo' : `${b.nodes.length} cards`}
                    onClick={() => switchBoard(b.id)}
                  />
                ))}
                <DropdownMenuDivider />
                <DropdownMenuItem
                  icon={<Plus className="w-3.5 h-3.5" />}
                  label="New Workspace Board"
                  onClick={() => createBoard()}
                />
                {boards.length > 1 && (
                  <DropdownMenuItem
                    icon={<Trash2 className="w-3.5 h-3.5" />}
                    label="Delete Active Board"
                    onClick={() => {
                      const hasTerms = nodes.some((n) => n.type === 'terminalNode');
                      if (hasTerms) {
                        setConfirmDeleteBoardOpen(true);
                      } else {
                        deleteBoard(activeBoardId);
                      }
                    }}
                  />
                )}
              </DropdownMenu>
            </HStack>
          </HStack>
        )}
      </HStack>

      {/* Center: Repository & Git Status */}
      <HStack gap={2} vAlign="center" className="electron-no-drag">
        <Button
          size="sm"
          variant="secondary"
          label={folderShortName}
          tooltip={projectCwd}
          icon={<FolderGit2 className="w-4 h-4" />}
          onClick={handleChooseDirectory}
        />

        {gitStatus?.isGitRepo && (
          <Token
            size="sm"
            color={gitStatus.dirtyFiles > 0 ? 'orange' : 'green'}
            icon={<GitBranch className="w-3 h-3" />}
            label={
              gitStatus.dirtyFiles > 0
                ? `${gitStatus.branch} · ${gitStatus.dirtyFiles} modified`
                : gitStatus.branch
            }
            onClick={() => setInspectorOpen(true)}
          />
        )}
      </HStack>

      {/* Right: Command Palette, Theme, Engine Telemetry, Inspector */}
      <HStack gap={1.5} vAlign="center" className="electron-no-drag shrink-0">
        <Button
          size="sm"
          variant="secondary"
          label="Commands"
          icon={<Search className="w-3.5 h-3.5" />}
          onClick={() => setCommandPaletteOpen(true)}
        >
          <HStack gap={1.5} vAlign="center">
            <Text size="xsm" weight="medium">
              Commands
            </Text>
            <Kbd keys="Ctrl+K" />
          </HStack>
        </Button>

        <DropdownMenu
          alignment="end"
          button={{
            label: THEME_LABELS[themeSlug].split(' ')[0],
            variant: 'ghost',
            size: 'sm',
            icon: <Palette className="w-3.5 h-3.5" />,
          }}
        >
          <DropdownMenuItem
            label="Gothic Noir"
            description="Signature dark editorial theme"
            onClick={() => setThemeSlug('gothic')}
          />
          <DropdownMenuItem
            label="Neutral Studio"
            description="Minimal clean grays"
            onClick={() => setThemeSlug('neutral')}
          />
          <DropdownMenuItem
            label="Warm Stone"
            description="Handcrafted slate & sandstone"
            onClick={() => setThemeSlug('stone')}
          />
          <DropdownMenuItem
            label="Matcha Botanical"
            description="Calm organic greens"
            onClick={() => setThemeSlug('matcha')}
          />
          <DropdownMenuDivider />
          <DropdownMenuItem
            icon={colorMode === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            label={colorMode === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            isDisabled={themeSlug === 'gothic'}
            description={themeSlug === 'gothic' ? 'Gothic is dark-only' : 'Toggle surface appearance'}
            onClick={() => setColorMode(colorMode === 'dark' ? 'light' : 'dark')}
          />
        </DropdownMenu>

        <IconButton
          size="sm"
          variant="ghost"
          label="Arrange grid"
          tooltip="Auto-arrange cards in clean grid"
          icon={<LayoutGrid className="w-4 h-4" />}
          onClick={() => {
            autoArrangeGrid();
            setTimeout(() => fitView({ duration: 380, padding: 0.18 }), 60);
          }}
        />

        <IconButton
          size="sm"
          variant="ghost"
          label="Fit all nodes"
          tooltip="Fit workspace into viewport"
          icon={<Maximize className="w-4 h-4" />}
          onClick={() => fitView({ duration: 380, padding: 0.18 })}
        />

        <HStack
          gap={1.5}
          paddingInline={2}
          paddingBlock={1}
          vAlign="center"
          className="rounded-full border border-border hidden xl:flex"
        >
          <StatusDot
            variant={
              connectionState === 'connected'
                ? 'success'
                : connectionState === 'reconnecting' || connectionState === 'connecting'
                  ? 'warning'
                  : 'error'
            }
            label={
              connectionState === 'connected'
                ? 'Go Engine Online'
                : connectionState === 'reconnecting'
                  ? 'Reconnecting'
                  : connectionState === 'connecting'
                    ? 'Connecting'
                    : 'Offline'
            }
            isPulsing={!isPTYConnected}
          />
          <Text size="xsm" type="supporting" hasTabularNumbers>
            {connectionState === 'connected'
              ? `Go${engineHealth ? ` · ${engineHealth.heapAllocMB.toFixed(1)}MB` : ''}`
              : connectionState === 'reconnecting'
                ? 'Reconnecting…'
                : connectionState === 'connecting'
                  ? 'Connecting…'
                  : 'Offline'}
          </Text>
        </HStack>

        <Button
          size="sm"
          variant="secondary"
          label={
            llmProviders.filter((p) => p.enabled !== false).length > 0
              ? `LLM Gateway (${llmProviders.filter((p) => p.enabled !== false).length})`
              : 'LLM Gateway'
          }
          icon={<Cpu className="w-4 h-4" />}
          onClick={() => setLLMControlOpen(true)}
        />

        <Button
          size="sm"
          variant="secondary"
          label="Mission Control"
          icon={<PanelRightOpen className="w-4 h-4" />}
          onClick={() => setInspectorOpen(true)}
        />
      </HStack>

      <AlertDialog
        isOpen={confirmDeleteBoardOpen}
        onOpenChange={setConfirmDeleteBoardOpen}
        title="Fechar board ativo?"
        description="Este board possui terminais de agentes vinculados. Ao fechá-lo, os processos ConPTY desses cards serão encerrados."
        actionLabel="Encerrar e Fechar Board"
        cancelLabel="Cancelar"
        onAction={() => deleteBoard(activeBoardId)}
      />
    </HStack>
  );
};
