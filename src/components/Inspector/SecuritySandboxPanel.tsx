import React, { useEffect, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Badge } from '@astryxdesign/core/Badge';
import { Token } from '@astryxdesign/core/Token';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Switch } from '@astryxdesign/core/Switch';
import { Divider } from '@astryxdesign/core/Divider';
import { Banner } from '@astryxdesign/core/Banner';
import { List, ListItem } from '@astryxdesign/core/List';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Camera,
  Check,
  GitBranch,
  GitFork,
  KeyRound,
  Lock,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';
import type {
  GitGuardConfig,
  GitGuardDecision,
  IsolationProfile,
  IsolationRuntimeInfo,
  OpenBaoConfig,
  OpenBaoTestResult,
  SessionRecord,
  TerminalNodeData,
  VaultSecretMapping,
} from '../../types';

type SandboxSubView = 'isolation' | 'sessions' | 'vault' | 'gitguard';

function isolationTokenColor(
  level: IsolationRuntimeInfo['isolationLevel']
): 'green' | 'blue' | 'orange' | 'gray' {
  switch (level) {
    case 'microvm':
      return 'green';
    case 'system-container':
    case 'oci-container':
      return 'blue';
    case 'linux-subsystem':
    case 'filesystem-only':
      return 'orange';
    default:
      return 'gray';
  }
}

export const SecuritySandboxPanel: React.FC = () => {
  const nodes = useCanvasStore((s) => s.nodes);
  const selectedNodeId = useCanvasStore((s) => s.selectedNodeId);
  const projectCwd = useCanvasStore((s) => s.projectCwd);
  const addTerminalNode = useCanvasStore((s) => s.addTerminalNode);
  const addNoteNode = useCanvasStore((s) => s.addNoteNode);
  const setInspectorOpen = useCanvasStore((s) => s.setInspectorOpen);
  const { fitView } = useReactFlow();
  const showToast = useToast();

  const [subView, setSubView] = useState<SandboxSubView>('isolation');
  const [loadError, setLoadError] = useState<string | null>(null);

  // Isolation state
  const [runtimes, setRuntimes] = useState<IsolationRuntimeInfo[]>([]);
  const [profiles, setProfiles] = useState<IsolationProfile[]>([]);
  const [newProfName, setNewProfName] = useState('');
  const [newProfRuntime, setNewProfRuntime] = useState('worktree-local');
  const [newProfNet, setNewProfNet] = useState<'loopback-only' | 'restricted' | 'host'>('restricted');
  const [newProfVault, setNewProfVault] = useState(false);
  const [newProfImage, setNewProfImage] = useState('alpine:3');
  const [newProfCpu, setNewProfCpu] = useState('');
  const [newProfMem, setNewProfMem] = useState('');
  const [newProfPids, setNewProfPids] = useState('');

  // Session Ledger state
  const [records, setRecords] = useState<SessionRecord[]>([]);
  const [cpLabel, setCpLabel] = useState('');
  const [forkWorktree, setForkWorktree] = useState(true);
  const [busySessionOp, setBusySessionOp] = useState(false);

  // OpenBao Vault state
  const [vaultCfg, setVaultCfg] = useState<OpenBaoConfig>({
    enabled: false,
    address: 'http://127.0.0.1:8200',
    namespace: '',
    mountPath: 'secret',
    token: '',
    mappings: [],
  });
  const [vaultTestRes, setVaultTestRes] = useState<OpenBaoTestResult | null>(null);
  const [mapEnvVar, setMapEnvVar] = useState('');
  const [mapPath, setMapPath] = useState('');
  const [mapKey, setMapKey] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);

  // GitProxy Guard state
  const [guardCfg, setGuardCfg] = useState<GitGuardConfig>({
    enabled: true,
    protectedBranches: ['main', 'master', 'production', 'release/*'],
    blockForcePush: true,
    blockSecretPatterns: true,
    grants: [],
    auditLog: [],
    hookInstalled: false,
  });
  const [branchesDraft, setBranchesDraft] = useState('main, master, production, release/*');
  const [grantBranch, setGrantBranch] = useState('main');
  const [grantReason, setGrantReason] = useState('');
  const [evalBranch, setEvalBranch] = useState('main');
  const [evalForce, setEvalForce] = useState(false);
  const [evalSample, setEvalSample] = useState('');
  const [evalResult, setEvalResult] = useState<GitGuardDecision | null>(null);
  const [guardBusy, setGuardBusy] = useState(false);

  const loadAll = async () => {
    setLoadError(null);
    try {
      const [rtRes, profRes, ledgerRes, vCfg, gCfg] = await Promise.all([
        ptySocket.listIsolationRuntimes(),
        ptySocket.listIsolationProfiles(),
        ptySocket.listSessionLedger(),
        ptySocket.getVaultConfig(),
        ptySocket.getGitGuardConfig(),
      ]);
      setRuntimes(rtRes.runtimes || []);
      setProfiles(profRes.profiles || []);
      setRecords(ledgerRes.records || []);
      setVaultCfg(vCfg);
      setGuardCfg(gCfg);
      setBranchesDraft((gCfg.protectedBranches || []).join(', '));
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao carregar Sandbox, Vault e GitProxy do backend.');
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleSaveProfile = async () => {
    if (!newProfName.trim()) {
      showToast({ body: 'Informe um nome para o perfil de isolamento.', type: 'error', uniqueID: 'iso-val' });
      return;
    }
    try {
      await ptySocket.saveIsolationProfile({
        name: newProfName.trim(),
        runtime: newProfRuntime,
        networkPolicy: newProfNet,
        gitProxyEnabled: true,
        injectVaultSecrets: newProfVault,
        ...(newProfRuntime === 'docker'
          ? {
              image: newProfImage.trim(),
              cpuLimit: Number(newProfCpu) || undefined,
              memoryLimitMB: Number(newProfMem) || undefined,
              pidsLimit: Number(newProfPids) || undefined,
            }
          : {}),
      });
      setNewProfName('');
      const refreshed = await ptySocket.listIsolationProfiles();
      setProfiles(refreshed.profiles || []);
      showToast({ body: 'Perfil de isolamento salvo.', uniqueID: 'iso-saved' });
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao salvar perfil de isolamento.');
    }
  };

  const handleDeleteProfile = async (id: string) => {
    try {
      await ptySocket.deleteIsolationProfile(id);
      const refreshed = await ptySocket.listIsolationProfiles();
      setProfiles(refreshed.profiles || []);
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao excluir perfil.');
    }
  };

  const terminalNodes = nodes.filter((n) => n.type === 'terminalNode');
  const activeTerminal =
    terminalNodes.find((n) => n.id === selectedNodeId) || terminalNodes[0] || null;

  const handleCheckpointActive = async () => {
    if (!activeTerminal) {
      showToast({
        body: 'Nenhum card de terminal disponível no board atual para registrar checkpoint.',
        type: 'error',
        uniqueID: 'cp-none',
      });
      return;
    }
    setBusySessionOp(true);
    try {
      const td = activeTerminal.data as unknown as TerminalNodeData;
      const existingRec = records.find((r) => r.sourceSessionId === activeTerminal.id);
      await ptySocket.createSessionCheckpoint({
        recordId: existingRec?.id,
        sourceSessionId: activeTerminal.id,
        title: td.title,
        kind: 'pty',
        cwd: td.cwd,
        label: cpLabel.trim() || `Checkpoint · ${td.branch || 'main'}`,
        summary: td.stateReason || 'Snapshot operacional',
        lastLines: td.lastLines || [],
        isolationProfileId: td.isolationProfileId,
        llmRoute: td.llmRoute,
      });
      setCpLabel('');
      const refreshed = await ptySocket.listSessionLedger();
      setRecords(refreshed.records || []);
      showToast({ body: `Checkpoint salvo para ${td.title}.`, uniqueID: 'cp-ok' });
    } catch (err: any) {
      setLoadError(err?.message || 'Falha ao salvar checkpoint.');
    } finally {
      setBusySessionOp(false);
    }
  };

  const handleForkSession = async (rec: SessionRecord) => {
    setBusySessionOp(true);
    try {
      const lastCP =
        rec.checkpoints && rec.checkpoints.length > 0
          ? rec.checkpoints[rec.checkpoints.length - 1]
          : undefined;
      const res = await ptySocket.forkSessionRecord(rec.id, {
        checkpointId: lastCP?.id,
        createWorktree: forkWorktree,
      });
      const forked = res.record;
      const noteId = addNoteNode({
        title: `Fork Handoff · ${forked.title}`,
        content: forked.handoffPrompt || `Forked from ${rec.title}`,
        tone: 'purple',
      });
      const termId = addTerminalNode({
        title: forked.title,
        cwd: forked.cwd || projectCwd,
        branch: forked.branch,
        isWorktree: forkWorktree,
        llmRoute: forked.llmRoute,
        isolationProfileId: forked.isolationProfileId,
      });
      const refreshed = await ptySocket.listSessionLedger();
      setRecords(refreshed.records || []);
      setInspectorOpen(false);
      setTimeout(() => {
        fitView({ nodes: [{ id: termId }, { id: noteId }], duration: 380, padding: 0.16 });
      }, 80);
      showToast({ body: `Sessão bifurcada para novo card (${forked.branch || 'main'}).`, uniqueID: 'fork-ok' });
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao bifurcar sessão.');
    } finally {
      setBusySessionOp(false);
    }
  };

  const handleDeleteSessionRecord = async (id: string) => {
    await ptySocket.deleteSessionRecord(id).catch(() => {});
    setRecords((prev) => prev.filter((r) => r.id !== id));
  };

  const handleAddVaultMapping = () => {
    if (!mapEnvVar.trim() || !mapPath.trim() || !mapKey.trim()) return;
    const nextMap: VaultSecretMapping = {
      id: `map_${Date.now()}`,
      envVar: mapEnvVar.trim(),
      secretPath: mapPath.trim(),
      secretKey: mapKey.trim(),
      enabled: true,
    };
    setVaultCfg((prev) => ({ ...prev, mappings: [...(prev.mappings || []), nextMap] }));
    setMapEnvVar('');
    setMapPath('');
    setMapKey('');
  };

  const handleSaveVault = async () => {
    setVaultBusy(true);
    setLoadError(null);
    try {
      const saved = await ptySocket.saveVaultConfig(vaultCfg);
      setVaultCfg(saved);
      showToast({ body: 'Configuração OpenBao salva com segurança.', uniqueID: 'vault-saved' });
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao salvar OpenBao Vault.');
    } finally {
      setVaultBusy(false);
    }
  };

  const handleTestVault = async () => {
    setVaultBusy(true);
    setLoadError(null);
    try {
      const res = await ptySocket.testVaultConnection(vaultCfg);
      setVaultTestRes(res);
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao testar OpenBao.');
    } finally {
      setVaultBusy(false);
    }
  };

  const handleSaveGitGuard = async () => {
    setGuardBusy(true);
    setLoadError(null);
    try {
      const protectedBranches = branchesDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await ptySocket.saveGitGuardConfig({
        ...guardCfg,
        protectedBranches,
      });
      setGuardCfg(saved);
      showToast({ body: 'Política GitProxy atualizada.', uniqueID: 'guard-saved' });
    } catch (err: any) {
      setLoadError(err?.message || 'Erro ao salvar política GitProxy.');
    } finally {
      setGuardBusy(false);
    }
  };

  const handleInstallGitHook = async () => {
    setGuardBusy(true);
    setLoadError(null);
    try {
      const res = await ptySocket.installGitGuardHook(true, projectCwd);
      const refreshed = await ptySocket.getGitGuardConfig();
      setGuardCfg(refreshed);
      showToast({ body: `Hook pre-push instalado em ${res.hookPath}`, uniqueID: 'guard-hook-ok' });
    } catch (err: any) {
      setLoadError(err?.message || 'Falha ao instalar pre-push hook.');
    } finally {
      setGuardBusy(false);
    }
  };

  const handleGrantPush = async () => {
    setGuardBusy(true);
    try {
      await ptySocket.approveGitGuardGrant(grantBranch.trim() || 'main', grantReason.trim(), 300);
      setGrantReason('');
      const refreshed = await ptySocket.getGitGuardConfig();
      setGuardCfg(refreshed);
      showToast({ body: `Grant único de 5m emitido para ${grantBranch.trim() || 'main'}.`, uniqueID: 'guard-grant-ok' });
    } catch (err: any) {
      setLoadError(err?.message || 'Falha ao emitir grant GitProxy.');
    } finally {
      setGuardBusy(false);
    }
  };

  const handleDryRunEvaluate = async () => {
    setGuardBusy(true);
    try {
      const dec = await ptySocket.evaluateGitGuard({
        branch: evalBranch.trim() || 'main',
        forcePush: evalForce,
        diffSample: evalSample,
      });
      setEvalResult(dec);
      const refreshed = await ptySocket.getGitGuardConfig();
      setGuardCfg(refreshed);
    } catch (err: any) {
      setLoadError(err?.message || 'Falha na avaliação dry-run.');
    } finally {
      setGuardBusy(false);
    }
  };

  return (
    <VStack gap={4}>
      <SegmentedControl
        size="sm"
        label="Sandbox & Governance View"
        value={subView}
        onChange={(v) => setSubView(v as SandboxSubView)}
      >
        <SegmentedControlItem value="isolation" label="Runtimes" />
        <SegmentedControlItem value="sessions" label="Sessions" />
        <SegmentedControlItem value="vault" label="OpenBao" />
        <SegmentedControlItem value="gitguard" label="GitProxy" />
      </SegmentedControl>

      {loadError && (
        <Banner
          status="error"
          title="Erro em Sandbox / Governance"
          description={loadError}
          endContent={
            <Button size="sm" variant="secondary" label="Retry" onClick={loadAll} />
          }
        />
      )}

      {subView === 'isolation' && (
        <VStack gap={4}>
          <VStack gap={2}>
            <HStack hAlign="between" vAlign="center">
              <Heading level={4}>Host Runtimes Detectados</Heading>
              <Badge variant="neutral" label={`${runtimes.length}`} />
            </HStack>
            <List density="compact" hasDividers>
              {runtimes.map((rt) => (
                <ListItem
                  key={rt.id}
                  label={rt.label}
                  description={`${rt.notes}${rt.supportsLiveFork ? ' · Live Fork' : rt.supportsCheckpoint ? ' · Checkpoint' : ''}`}
                  endContent={
                    <HStack gap={1} vAlign="center">
                      <Token
                        size="sm"
                        color={isolationTokenColor(rt.isolationLevel)}
                        label={rt.isolationLevel}
                      />
                      <Token
                        size="sm"
                        color={rt.enforced ? 'green' : 'gray'}
                        label={rt.enforced ? 'aplicado' : 'apenas declarado'}
                      />
                      <Token
                        size="sm"
                        color={rt.available ? 'green' : 'gray'}
                        label={rt.available ? 'Ready' : 'Missing'}
                      />
                    </HStack>
                  }
                />
              ))}
            </List>
          </VStack>

          <Divider />

          <VStack gap={2}>
            <Banner
              status="warning"
              title="Só o runtime Docker é aplicado"
              description="Perfis com Docker rodam o terminal em contêiner, só com a pasta do card montada. Os demais runtimes são apenas declarados: o terminal roda direto no host, sem restrição de rede ou de arquivos."
            />
            <HStack hAlign="between" vAlign="center">
              <Heading level={4}>Perfis de Execução</Heading>
              <Badge variant="neutral" label={`${profiles.length}`} />
            </HStack>

            <List density="compact" hasDividers>
              {profiles.map((p) => (
                <ListItem
                  key={p.id}
                  label={p.name}
                  description={`Runtime: ${p.runtime} · Network: ${p.networkPolicy}`}
                  endContent={
                    <HStack gap={1} vAlign="center">
                      {p.injectVaultSecrets && <Token size="sm" color="green" label="Vault" />}
                      <IconButton
                        size="sm"
                        variant="ghost"
                        label="Excluir perfil"
                        icon={<Trash2 className="w-3.5 h-3.5" />}
                        onClick={() => handleDeleteProfile(p.id)}
                      />
                    </HStack>
                  }
                />
              ))}
            </List>

            <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
              <Text size="sm" weight="semibold">
                Novo Perfil de Isolamento
              </Text>
              <TextInput
                label="Nome do Perfil"
                size="sm"
                placeholder="ex: Sandboxed Audit Runner"
                value={newProfName}
                onChange={setNewProfName}
              />
              <HStack gap={2}>
                <VStack gap={0} className="flex-1 min-w-0">
                  <Selector
                    label="Runtime"
                    size="sm"
                    value={newProfRuntime}
                    onChange={(v) => v && setNewProfRuntime(v)}
                    options={runtimes.map((r) => ({
                      value: r.id,
                      label: `${r.label} (${r.isolationLevel})`,
                    }))}
                  />
                </VStack>
                <VStack gap={0} className="flex-1 min-w-0">
                  <Selector
                    label="Network Policy"
                    size="sm"
                    value={newProfNet}
                    onChange={(v) =>
                      v && setNewProfNet(v as 'loopback-only' | 'restricted' | 'host')
                    }
                    options={[
                      { value: 'loopback-only', label: 'Loopback Only' },
                      { value: 'restricted', label: 'Restricted' },
                      { value: 'host', label: 'Host Direct' },
                    ]}
                  />
                </VStack>
              </HStack>
              {newProfRuntime === 'docker' && (
                <VStack gap={2}>
                  <TextInput
                    label="Imagem Docker"
                    size="sm"
                    description="Precisa estar baixada: docker pull <imagem>"
                    value={newProfImage}
                    onChange={setNewProfImage}
                  />
                  <HStack gap={2}>
                    <TextInput
                      label="CPUs (padrão 2)"
                      size="sm"
                      inputMode="decimal"
                      value={newProfCpu}
                      onChange={setNewProfCpu}
                    />
                    <TextInput
                      label="Memória MB (padrão 2048)"
                      size="sm"
                      inputMode="numeric"
                      value={newProfMem}
                      onChange={setNewProfMem}
                    />
                    <TextInput
                      label="Processos (padrão 512)"
                      size="sm"
                      inputMode="numeric"
                      value={newProfPids}
                      onChange={setNewProfPids}
                    />
                  </HStack>
                </VStack>
              )}
              <Switch
                label="Injetar secrets OpenBao KV v2 neste perfil"
                value={newProfVault}
                onChange={setNewProfVault}
                labelSpacing="spread"
                width="100%"
              />
              <HStack hAlign="end">
                <Button
                  size="sm"
                  variant="primary"
                  label="Salvar Perfil"
                  icon={<Plus className="w-3.5 h-3.5" />}
                  onClick={handleSaveProfile}
                />
              </HStack>
            </VStack>
          </VStack>
        </VStack>
      )}

      {subView === 'sessions' && (
        <VStack gap={4}>
          <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
            <HStack hAlign="between" vAlign="center">
              <Text size="sm" weight="semibold">
                Registrar Checkpoint Operacional
              </Text>
              {activeTerminal && (
                <Token
                  size="sm"
                  color="blue"
                  label={(activeTerminal.data as unknown as TerminalNodeData).title}
                />
              )}
            </HStack>
            <HStack gap={2} vAlign="center">
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Rótulo do Checkpoint"
                  isLabelHidden
                  size="sm"
                  placeholder="ex: Before auth refactor"
                  value={cpLabel}
                  onChange={setCpLabel}
                  onEnter={handleCheckpointActive}
                />
              </VStack>
              <Button
                size="sm"
                variant="primary"
                label="Checkpoint"
                isLoading={busySessionOp}
                icon={<Camera className="w-3.5 h-3.5" />}
                onClick={handleCheckpointActive}
              />
            </HStack>
            <Switch
              label="Ao bifurcar (Fork), isolar em nova Git Worktree"
              value={forkWorktree}
              onChange={setForkWorktree}
              labelSpacing="spread"
              width="100%"
            />
          </VStack>

          <HStack hAlign="between" vAlign="center">
            <Heading level={4}>Session Ledger & Fork Lineage</Heading>
            <Badge variant="neutral" label={`${records.length}`} />
          </HStack>

          {records.length > 0 ? (
            <VStack gap={2}>
              {records.map((rec) => (
                <VStack
                  key={rec.id}
                  gap={2}
                  padding={3}
                  className="rounded-xl border border-border bg-surface"
                >
                  <HStack hAlign="between" vAlign="center" gap={2}>
                    <HStack gap={1.5} vAlign="center">
                      <GitFork className="w-4 h-4 text-accent" />
                      <Text size="sm" weight="semibold">
                        {rec.title}
                      </Text>
                    </HStack>
                    <HStack gap={1} vAlign="center">
                      {rec.parentId && (
                        <Token size="sm" color="blue" label={`Forked from ${rec.parentId}`} />
                      )}
                      {rec.branch && <Token size="sm" color="green" label={rec.branch} />}
                      <Badge variant="neutral" label={`${(rec.checkpoints || []).length}`} />
                    </HStack>
                  </HStack>

                  {rec.checkpoints && rec.checkpoints.length > 0 && (
                    <List density="compact" hasDividers>
                      {rec.checkpoints.slice(-3).map((cp) => (
                        <ListItem
                          key={cp.id}
                          label={cp.label}
                          description={`${cp.summary || 'Checkpoint'}${cp.gitHead ? ` · @${cp.gitHead}` : ''}`}
                          startContent={<Token size="sm" color="gray" label={cp.gitBranch || 'git'} />}
                        />
                      ))}
                    </List>
                  )}

                  <HStack hAlign="end" gap={1.5}>
                    <IconButton
                      size="sm"
                      variant="ghost"
                      label="Excluir registro"
                      icon={<Trash2 className="w-3.5 h-3.5" />}
                      onClick={() => handleDeleteSessionRecord(rec.id)}
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      label="Fork to New Card"
                      isLoading={busySessionOp}
                      icon={<GitBranch className="w-3.5 h-3.5" />}
                      onClick={() => handleForkSession(rec)}
                    />
                  </HStack>
                </VStack>
              ))}
            </VStack>
          ) : (
            <EmptyState
              isCompact
              title="Nenhum checkpoint registrado"
              description="Capture um checkpoint de qualquer terminal para versionar estado e bifurcar em novos cards/worktrees."
            />
          )}
        </VStack>
      )}

      {subView === 'vault' && (
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center">
            <HStack gap={2} vAlign="center">
              <KeyRound className="w-4 h-4 text-accent" />
              <Heading level={4}>OpenBao Secrets Provider (KV v2)</Heading>
            </HStack>
            <Token
              size="sm"
              color={vaultCfg.enabled ? 'green' : 'gray'}
              label={vaultCfg.enabled ? 'Enabled' : 'Disabled'}
            />
          </HStack>

          {vaultTestRes && (
            <Banner
              status={vaultTestRes.ok ? 'success' : 'error'}
              title={vaultTestRes.ok ? 'OpenBao conectado' : 'Falha ao conectar ao OpenBao'}
              description={vaultTestRes.message}
            />
          )}

          <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
            <Switch
              label="Ativar injeção de segredos em memória via OpenBao"
              description="Valores são buscados apenas na inicialização do PTY e nunca são gravados em disco ou exibidos na UI"
              value={vaultCfg.enabled}
              onChange={(v) => setVaultCfg((p) => ({ ...p, enabled: v }))}
              labelSpacing="spread"
              width="100%"
            />
            <TextInput
              label="Server URL"
              size="sm"
              placeholder="http://127.0.0.1:8200"
              value={vaultCfg.address}
              onChange={(v) => setVaultCfg((p) => ({ ...p, address: v }))}
            />
            <HStack gap={2}>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Mount Path (KV v2)"
                  size="sm"
                  placeholder="secret"
                  value={vaultCfg.mountPath}
                  onChange={(v) => setVaultCfg((p) => ({ ...p, mountPath: v }))}
                />
              </VStack>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Namespace (Opcional)"
                  size="sm"
                  value={vaultCfg.namespace || ''}
                  onChange={(v) => setVaultCfg((p) => ({ ...p, namespace: v }))}
                />
              </VStack>
            </HStack>
            <TextInput
              label="OpenBao Token"
              size="sm"
              placeholder="hvs...."
              description="Mascarado no GET; mantenha a máscara para preservar o token salvo"
              value={vaultCfg.token || ''}
              onChange={(v) => setVaultCfg((p) => ({ ...p, token: v }))}
            />

            <Divider />

            <Text size="sm" weight="semibold">
              Mapeamentos ENV_VAR ← KV v2 Path : Key
            </Text>

            {vaultCfg.mappings && vaultCfg.mappings.length > 0 && (
              <List density="compact" hasDividers>
                {vaultCfg.mappings.map((mp) => (
                  <ListItem
                    key={mp.id}
                    label={mp.envVar}
                    description={`${vaultCfg.mountPath}/data/${mp.secretPath} [${mp.secretKey}]`}
                    endContent={
                      <IconButton
                        size="sm"
                        variant="ghost"
                        label="Remover mapeamento"
                        icon={<Trash2 className="w-3.5 h-3.5" />}
                        onClick={() =>
                          setVaultCfg((prev) => ({
                            ...prev,
                            mappings: prev.mappings.filter((m) => m.id !== mp.id),
                          }))
                        }
                      />
                    }
                  />
                ))}
              </List>
            )}

            <HStack gap={1.5} vAlign="end">
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="ENV VAR"
                  size="sm"
                  placeholder="DATABASE_URL"
                  value={mapEnvVar}
                  onChange={setMapEnvVar}
                />
              </VStack>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Secret Path"
                  size="sm"
                  placeholder="canvas/prod"
                  value={mapPath}
                  onChange={setMapPath}
                />
              </VStack>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Key"
                  size="sm"
                  placeholder="url"
                  value={mapKey}
                  onChange={setMapKey}
                />
              </VStack>
              <IconButton
                size="sm"
                variant="secondary"
                label="Adicionar mapeamento"
                icon={<Plus className="w-3.5 h-3.5" />}
                onClick={handleAddVaultMapping}
              />
            </HStack>

            <HStack hAlign="end" gap={2}>
              <Button
                size="sm"
                variant="secondary"
                label="Test Connection"
                isLoading={vaultBusy}
                onClick={handleTestVault}
              />
              <Button
                size="sm"
                variant="primary"
                label="Save Vault"
                isLoading={vaultBusy}
                icon={<Check className="w-3.5 h-3.5" />}
                onClick={handleSaveVault}
              />
            </HStack>
          </VStack>
        </VStack>
      )}

      {subView === 'gitguard' && (
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center">
            <HStack gap={2} vAlign="center">
              <Lock className="w-4 h-4 text-accent" />
              <Heading level={4}>GitProxy Pre-Push Guardrails</Heading>
            </HStack>
            <Token
              size="sm"
              color={guardCfg.hookInstalled ? 'green' : 'gray'}
              label={guardCfg.hookInstalled ? 'pre-push Hook Active' : 'Hook Not Installed'}
            />
          </HStack>

          <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
            <Switch
              label="Ativar política GitProxy"
              value={guardCfg.enabled}
              onChange={(v) => setGuardCfg((p) => ({ ...p, enabled: v }))}
              labelSpacing="spread"
              width="100%"
            />
            <Switch
              label="Bloquear force-push (--force)"
              value={guardCfg.blockForcePush}
              onChange={(v) => setGuardCfg((p) => ({ ...p, blockForcePush: v }))}
              labelSpacing="spread"
              width="100%"
            />
            <Switch
              label="Bloquear padrões de segredos em diffs (sk-..., ghp_..., PK)"
              value={guardCfg.blockSecretPatterns}
              onChange={(v) => setGuardCfg((p) => ({ ...p, blockSecretPatterns: v }))}
              labelSpacing="spread"
              width="100%"
            />
            <TextInput
              label="Protected Branches (separadas por vírgula)"
              size="sm"
              value={branchesDraft}
              onChange={setBranchesDraft}
            />
            <HStack hAlign="end" gap={2}>
              <Button
                size="sm"
                variant="secondary"
                label="Install pre-push Hook"
                isLoading={guardBusy}
                icon={<ShieldCheck className="w-3.5 h-3.5" />}
                onClick={handleInstallGitHook}
              />
              <Button
                size="sm"
                variant="primary"
                label="Save Policy"
                isLoading={guardBusy}
                icon={<Check className="w-3.5 h-3.5" />}
                onClick={handleSaveGitGuard}
              />
            </HStack>
          </VStack>

          <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
            <Text size="sm" weight="semibold">
              Emitir Grant Temporário (Uso Único · 5 min)
            </Text>
            <HStack gap={2}>
              <VStack gap={0} className="w-32">
                <TextInput
                  label="Branch"
                  size="sm"
                  value={grantBranch}
                  onChange={setGrantBranch}
                />
              </VStack>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Motivo"
                  size="sm"
                  placeholder="Hotfix release..."
                  value={grantReason}
                  onChange={setGrantReason}
                />
              </VStack>
            </HStack>
            <HStack hAlign="end">
              <Button
                size="sm"
                variant="secondary"
                label="Grant 5m Push Approval"
                isLoading={guardBusy}
                onClick={handleGrantPush}
              />
            </HStack>
          </VStack>

          <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
            <Text size="sm" weight="semibold">
              Dry-Run Push Evaluator
            </Text>
            <HStack gap={2}>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Target Branch"
                  size="sm"
                  value={evalBranch}
                  onChange={setEvalBranch}
                />
              </VStack>
              <VStack gap={0} className="flex-1 min-w-0">
                <TextInput
                  label="Diff Sample (Optional)"
                  size="sm"
                  placeholder="Trecho de diff p/ varredura..."
                  value={evalSample}
                  onChange={setEvalSample}
                />
              </VStack>
            </HStack>
            <Switch
              label="Simular --force push"
              value={evalForce}
              onChange={setEvalForce}
              labelSpacing="spread"
              width="100%"
            />
            <HStack hAlign="end">
              <Button
                size="sm"
                variant="secondary"
                label="Dry-Run Evaluate"
                isLoading={guardBusy}
                onClick={handleDryRunEvaluate}
              />
            </HStack>
            {evalResult && (
              <Banner
                status={evalResult.allowed ? 'success' : 'warning'}
                title={evalResult.allowed ? 'Push Permitido' : 'Push Bloqueado'}
                description={`${evalResult.reason} (${evalResult.rule})`}
              />
            )}
          </VStack>

          {guardCfg.auditLog && guardCfg.auditLog.length > 0 && (
            <VStack gap={1.5}>
              <HStack hAlign="between" vAlign="center">
                <Text size="sm" weight="semibold">
                  Auditoria Recente
                </Text>
                <Badge variant="neutral" label={`${guardCfg.auditLog.length}`} />
              </HStack>
              <List density="compact" hasDividers>
                {guardCfg.auditLog.slice(0, 8).map((entry) => (
                  <ListItem
                    key={entry.id}
                    label={`${entry.branch}${entry.forcePush ? ' (--force)' : ''}`}
                    description={entry.reason}
                    endContent={
                      <Token
                        size="sm"
                        color={entry.allowed ? 'green' : 'orange'}
                        label={entry.allowed ? 'Allowed' : 'Blocked'}
                      />
                    }
                  />
                ))}
              </List>
            </VStack>
          )}
        </VStack>
      )}
    </VStack>
  );
};
