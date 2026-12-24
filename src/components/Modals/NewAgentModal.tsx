import React, { useEffect, useState } from 'react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Button } from '@astryxdesign/core/Button';
import { SelectableCard } from '@astryxdesign/core/SelectableCard';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { Banner } from '@astryxdesign/core/Banner';
import { useToast } from '@astryxdesign/core/Toast';
import { Plus, Terminal, Laptop } from 'lucide-react';
import type { IsolationProfile, ShellType } from '../../types';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';

export const NewAgentModal: React.FC = () => {
  const isOpen = useCanvasStore((s) => s.isNewAgentModalOpen);
  const setOpen = useCanvasStore((s) => s.setNewAgentModalOpen);
  const projectCwd = useCanvasStore((s) => s.projectCwd);
  const systemInfo = useCanvasStore((s) => s.systemInfo);
  const gitStatus = useCanvasStore((s) => s.gitStatus);
  const setGitStatus = useCanvasStore((s) => s.setGitStatus);
  const addTerminalNode = useCanvasStore((s) => s.addTerminalNode);
  const llmProviders = useCanvasStore((s) => s.llmProviders);
  const llmRoutes = useCanvasStore((s) => s.llmRoutes);
  const llmDefaultRoute = useCanvasStore((s) => s.llmDefaultRoute);
  const refreshLLMConfig = useCanvasStore((s) => s.refreshLLMConfig);
  const setLLMControlOpen = useCanvasStore((s) => s.setLLMControlOpen);

  const showToast = useToast();

  const [title, setTitle] = useState('');
  const [shell, setShell] = useState<ShellType>('powershell');
  const [startupPreset, setStartupPreset] = useState<string>('none');
  const [selectedLLMRoute, setSelectedLLMRoute] = useState<string>('__system__');
  const [isolationProfiles, setIsolationProfiles] = useState<IsolationProfile[]>([]);
  const [selectedIsolationId, setSelectedIsolationId] = useState<string>('__none__');
  const [injectVaultSecrets, setInjectVaultSecrets] = useState(false);
  const [useWorktree, setUseWorktree] = useState(false);
  const [branchName, setBranchName] = useState('');
  const [copyEnvFiles, setCopyEnvFiles] = useState(true);
  const [runSetupHook, setRunSetupHook] = useState(false);
  const [setupCommand, setSetupCommand] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setRunSetupHook(Boolean(gitStatus?.hasSetupHook));
      refreshLLMConfig().catch(() => {});
      setSelectedLLMRoute(llmDefaultRoute || '__system__');
      ptySocket
        .listIsolationProfiles()
        .then((res) => setIsolationProfiles(res.profiles || []))
        .catch(() => {});
    }
  }, [isOpen, gitStatus?.hasSetupHook, llmDefaultRoute, refreshLLMConfig]);

  const llmRouteOptions = React.useMemo(() => {
    const opts: Array<{ value: string; label: string; description?: string }> = [
      {
        value: '__system__',
        label: 'System / Native Env (Direct)',
        description: 'Usa variáveis locais da máquina sem injetar gateway',
      },
    ];
    for (const r of llmRoutes) {
      if (r.enabled === false) continue;
      opts.push({
        value: r.id,
        label: `${r.name} (Route · ${r.targets.length} alvo${r.targets.length === 1 ? '' : 's'})`,
        description: r.id === llmDefaultRoute ? 'Rota padrão do gateway' : undefined,
      });
    }
    for (const p of llmProviders) {
      if (p.enabled === false) continue;
      for (const m of p.models || []) {
        opts.push({
          value: `${p.id}/${m}`,
          label: `${p.name} · ${m}`,
          description: `Direto via gateway (${p.type})`,
        });
      }
    }
    return opts;
  }, [llmRoutes, llmProviders, llmDefaultRoute]);

  const availableShells = systemInfo?.shells?.filter((sh) => sh.available) || [
    { id: 'powershell' as ShellType, label: 'Windows PowerShell', available: true },
    { id: 'wsl' as ShellType, label: 'WSL2 (Ubuntu Linux)', available: true },
  ];

  const handleSpawn = async () => {
    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      let targetCwd = projectCwd;
      let targetBranch = gitStatus?.branch || 'main';

      if (useWorktree) {
        const cleanBranch =
          branchName.trim() || `feat/agent-${Date.now().toString().slice(-4)}`;
        const wt = await ptySocket.createWorktree(projectCwd, cleanBranch, {
          copyEnvFiles,
          runSetupHook: runSetupHook || Boolean(setupCommand.trim()),
          setupCommand: setupCommand.trim() || undefined,
        });
        targetCwd = wt.path;
        targetBranch = wt.branch;
        const refreshedGit = await ptySocket.fetchGitStatus(projectCwd);
        setGitStatus(refreshedGit);

        const parts: string[] = [`Git worktree criada em ${wt.branch}`];
        if (wt.setup?.copiedFiles && wt.setup.copiedFiles.length > 0) {
          parts.push(`copiados: ${wt.setup.copiedFiles.join(', ')}`);
        }
        if (wt.setup?.hookRan) {
          parts.push(
            wt.setup.hookSuccess
              ? 'setup hook concluído'
              : `setup hook falhou: ${wt.setup.hookError || 'erro'}`
          );
        }

        showToast({
          body: parts.join(' · '),
          type: wt.setup?.hookRan && !wt.setup.hookSuccess ? 'error' : undefined,
          uniqueID: 'wt-created',
        });
      }

      const startupCmd = startupPreset !== 'none' ? startupPreset : undefined;
      const effectiveRoute = selectedLLMRoute !== '__system__' ? selectedLLMRoute : undefined;
      const effectiveProfile =
        selectedIsolationId !== '__none__' ? selectedIsolationId : undefined;

      addTerminalNode({
        title:
          title.trim() ||
          (useWorktree
            ? `Agent · ${targetBranch}`
            : `Agent · ${shell.toUpperCase()}`),
        shell,
        cwd: targetCwd,
        branch: targetBranch,
        isWorktree: useWorktree,
        startupCommand: startupCmd,
        llmRoute: effectiveRoute,
        isolationProfileId: effectiveProfile,
        injectVaultSecrets,
      });

      setTitle('');
      setBranchName('');
      setSetupCommand('');
      setUseWorktree(false);
      setInjectVaultSecrets(false);
      setOpen(false);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Falha ao iniciar agente');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={setOpen}
      width={500}
      purpose="form"
    >
      <Layout
        header={
          <DialogHeader
            title="Spawn AI Terminal Agent"
            subtitle="Sessão ConPTY isolada gerenciada pelo motor nativo em Go"
            onOpenChange={setOpen}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={4}>
              {errorMsg && (
                <Banner
                  status="error"
                  title="Falha ao iniciar agente"
                  description={errorMsg}
                />
              )}

              <TextInput
                label="Agent Name"
                placeholder="ex: Claude Refactor Auth, Backend Tests, API Runner..."
                value={title}
                onChange={setTitle}
              />

              <VStack gap={1.5}>
                <Text size="sm" weight="medium">
                  Shell Runtime
                </Text>
                <HStack gap={2} wrap="wrap">
                  {availableShells.map((sh) => (
                    <SelectableCard
                      key={sh.id}
                      label={sh.label}
                      isSelected={shell === sh.id}
                      onChange={() => setShell(sh.id)}
                      padding={2}
                      width="48%"
                    >
                      <HStack gap={2} vAlign="center">
                        {sh.id === 'wsl' ? (
                          <Terminal className="w-4 h-4 text-accent shrink-0" />
                        ) : (
                          <Laptop className="w-4 h-4 text-accent shrink-0" />
                        )}
                        <VStack gap={0}>
                          <Text size="sm" weight="semibold">
                            {sh.id.toUpperCase()}
                          </Text>
                          <Text size="xsm" type="supporting" color="secondary" maxLines={1}>
                            {sh.label}
                          </Text>
                        </VStack>
                      </HStack>
                    </SelectableCard>
                  ))}
                </HStack>
              </VStack>

              <Selector
                label="Auto-Start Command (Optional)"
                value={startupPreset}
                onChange={(v) => setStartupPreset(v || 'none')}
                options={[
                  { value: 'none', label: 'Interactive Shell Only (No command)' },
                  { value: 'claude', label: 'Claude Code CLI (claude)' },
                  { value: 'gemini', label: 'Gemini CLI (gemini)' },
                  { value: 'codex', label: 'Codex CLI (codex)' },
                  { value: 'git status -sb', label: 'Git Status Summary' },
                ]}
              />

              <VStack gap={1.5}>
                <Selector
                  label="LLM Gateway Route (Optional)"
                  description="Injeta OPENAI_BASE_URL, ANTHROPIC_BASE_URL e GOOGLE_GEMINI_BASE_URL apontando para o gateway local"
                  value={selectedLLMRoute}
                  onChange={(v) => setSelectedLLMRoute(v || '__system__')}
                  options={llmRouteOptions}
                />
                <HStack hAlign="end">
                  <Button
                    size="sm"
                    variant="ghost"
                    label="Configurar rotas no LLM Control Center"
                    onClick={() => {
                      setOpen(false);
                      setLLMControlOpen(true);
                    }}
                  />
                </HStack>
              </VStack>

              <VStack gap={2}>
                <Selector
                  label="Isolation Profile (Optional)"
                  description="Define políticas de runtime, GitProxy e injeção automática do OpenBao"
                  value={selectedIsolationId}
                  onChange={(v) => {
                    const next = v || '__none__';
                    setSelectedIsolationId(next);
                    const matched = isolationProfiles.find((p) => p.id === next);
                    if (matched) {
                      setInjectVaultSecrets(Boolean(matched.injectVaultSecrets));
                    }
                  }}
                  options={[
                    { value: '__none__', label: 'Default Host / Worktree' },
                    ...isolationProfiles.map((p) => ({
                      value: p.id,
                      label: `${p.name} (${p.runtime})`,
                      description: `Network: ${p.networkPolicy}${p.injectVaultSecrets ? ' · OpenBao' : ''}`,
                    })),
                  ]}
                />
                <Text size="sm" color="secondary">
                  Ainda sem efeito: o terminal roda no host.
                </Text>
                <Switch
                  label="Inject OpenBao Vault Secrets"
                  description="Injeta apenas em memória na inicialização do ConPTY quando o Vault estiver ativo"
                  value={injectVaultSecrets}
                  onChange={setInjectVaultSecrets}
                  labelSpacing="spread"
                  width="100%"
                />
              </VStack>

              {gitStatus?.isGitRepo && (
                <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
                  <Switch
                    label="Isolate in Dedicated Git Worktree"
                    description="Cria uma pasta e branch separada para que este agente edite arquivos sem conflito"
                    value={useWorktree}
                    onChange={setUseWorktree}
                    labelSpacing="spread"
                    width="100%"
                  />

                  {useWorktree && (
                    <VStack gap={3} paddingBlock={1}>
                      <TextInput
                        label="Worktree Branch Name"
                        placeholder="feat/agent-refactor"
                        value={branchName}
                        onChange={setBranchName}
                        onEnter={handleSpawn}
                      />

                      <Switch
                        label="Copy local .env files"
                        description={
                          gitStatus.localEnvFiles && gitStatus.localEnvFiles.length > 0
                            ? `Detectados na raiz: ${gitStatus.localEnvFiles.join(', ')}`
                            : 'Copia .env / .env.local da raiz para o novo worktree sem sobrescrever arquivos rastreados'
                        }
                        value={copyEnvFiles}
                        onChange={setCopyEnvFiles}
                        labelSpacing="spread"
                        width="100%"
                      />

                      <Switch
                        label="Run worktree setup hook"
                        description={
                          gitStatus.hasSetupHook
                            ? 'Executa .canvas-infinity/setup.ps1 com CANVAS_ROOT_REPO e CANVAS_WORKTREE_PATH'
                            : 'Opcional: execute um comando de setup (ou crie .canvas-infinity/setup.ps1)'
                        }
                        value={runSetupHook}
                        onChange={setRunSetupHook}
                        labelSpacing="spread"
                        width="100%"
                      />

                      {gitStatus.hasSetupHook && (
                        <HStack gap={1.5} vAlign="center">
                          <Token size="sm" color="green" label=".canvas-infinity/setup.ps1 detected" />
                        </HStack>
                      )}

                      {runSetupHook && (
                        <TextInput
                          label="Custom Setup Command (Optional)"
                          placeholder={
                            gitStatus.hasSetupHook
                              ? 'Deixe vazio para usar .canvas-infinity/setup.ps1'
                              : 'ex: npm ci --prefer-offline'
                          }
                          value={setupCommand}
                          onChange={setSetupCommand}
                        />
                      )}
                    </VStack>
                  )}
                </VStack>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button
                variant="ghost"
                label="Cancel"
                onClick={() => setOpen(false)}
              />
              <Button
                variant="primary"
                label="Spawn Agent"
                isLoading={isSubmitting}
                icon={<Plus className="w-4 h-4" />}
                onClick={handleSpawn}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
};
