import React, { useEffect, useState } from 'react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextInput } from '@astryxdesign/core/TextInput';
import { List, ListItem } from '@astryxdesign/core/List';
import { Badge } from '@astryxdesign/core/Badge';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { useToast } from '@astryxdesign/core/Toast';
import { Folder, FolderGit2, ArrowUp, HardDrive, Check } from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';
import type { BrowseResponse } from '../../types';

export const FolderBrowserModal: React.FC = () => {
  const isOpen = useCanvasStore((s) => s.isFolderBrowserOpen);
  const setOpen = useCanvasStore((s) => s.setFolderBrowserOpen);
  const projectCwd = useCanvasStore((s) => s.projectCwd);
  const setProjectCwd = useCanvasStore((s) => s.setProjectCwd);

  const showToast = useToast();

  const [browseData, setBrowseData] = useState<BrowseResponse | null>(null);
  const [pathInput, setPathInput] = useState(projectCwd);
  const [isLoading, setIsLoading] = useState(false);

  const loadPath = async (target?: string) => {
    setIsLoading(true);
    try {
      const res = await ptySocket.browseDirectory(target);
      setBrowseData(res);
      setPathInput(res.currentPath);
    } catch (err: any) {
      showToast({
        body: err?.message || 'Não foi possível ler o diretório',
        type: 'error',
        uniqueID: 'browse-err',
      });
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadPath(projectCwd);
    }
  }, [isOpen, projectCwd]);

  const handleSelectCurrent = async () => {
    if (!browseData) return;
    await setProjectCwd(browseData.currentPath);
    showToast({
      body: ` Diretório ativo: ${browseData.currentPath}`,
      uniqueID: 'cwd-updated',
    });
    setOpen(false);
  };

  return (
    <Dialog isOpen={isOpen} onOpenChange={setOpen} width={580} purpose="form">
      <Layout
        header={
          <DialogHeader
            title="Select Project Repository"
            subtitle="Escolha a pasta raiz onde os novos terminais e Git worktrees serão iniciados"
            onOpenChange={setOpen}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              <HStack gap={2} vAlign="end">
                <HStack className="flex-1" vAlign="center">
                  <TextInput
                    label="Path"
                    isLabelHidden
                    width="100%"
                    value={pathInput}
                    onChange={setPathInput}
                    onEnter={() => loadPath(pathInput)}
                  />
                </HStack>
                <IconButton
                  label="Parent folder"
                  tooltip="Go up one folder"
                  variant="secondary"
                  isDisabled={!browseData?.parentPath || isLoading}
                  icon={<ArrowUp className="w-4 h-4" />}
                  onClick={() => browseData?.parentPath && loadPath(browseData.parentPath)}
                />
                <Button
                  label="Go"
                  variant="secondary"
                  isLoading={isLoading}
                  onClick={() => loadPath(pathInput)}
                />
              </HStack>

              {browseData && browseData.drives.length > 0 && (
                <HStack gap={1.5} wrap="wrap" vAlign="center">
                  {browseData.drives.map((drv) => (
                    <Button
                      key={drv}
                      size="sm"
                      variant={browseData.currentPath.startsWith(drv) ? 'primary' : 'secondary'}
                      label={drv}
                      icon={<HardDrive className="w-3.5 h-3.5" />}
                      onClick={() => loadPath(drv)}
                    />
                  ))}
                  {browseData.isGitRepo && <Badge variant="success" label="Git Repository" />}
                </HStack>
              )}

              <VStack
                gap={0}
                isScrollable
                height={280}
                className="rounded-xl border border-border bg-surface"
              >
                {browseData && browseData.directories.length > 0 ? (
                  <List density="compact" hasDividers>
                    {browseData.directories.map((dir) => (
                      <ListItem
                        key={dir.path}
                        label={dir.name}
                        startContent={
                          dir.isGitRepo ? (
                            <FolderGit2 className="w-4 h-4 text-accent" />
                          ) : (
                            <Folder className="w-4 h-4 text-secondary" />
                          )
                        }
                        endContent={
                          dir.isGitRepo ? <Badge variant="info" label="Git" /> : undefined
                        }
                        onClick={() => loadPath(dir.path)}
                      />
                    ))}
                  </List>
                ) : (
                  <EmptyState
                    isCompact
                    title="No subfolders"
                    description="Esta pasta não possui subdiretórios visíveis."
                  />
                )}
              </VStack>
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button variant="ghost" label="Cancel" onClick={() => setOpen(false)} />
              <Button
                variant="primary"
                label="Use This Folder"
                icon={<Check className="w-4 h-4" />}
                onClick={handleSelectCurrent}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
};
