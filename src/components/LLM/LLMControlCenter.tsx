import React, { useCallback, useEffect, useState } from 'react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { TabList, Tab } from '@astryxdesign/core/TabList';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { TextInput } from '@astryxdesign/core/TextInput';
import { TextArea } from '@astryxdesign/core/TextArea';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Token } from '@astryxdesign/core/Token';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cpu,
  Edit3,
  Key,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Star,
  Trash2,
} from 'lucide-react';
import type {
  LLMBudgetConfig,
  LLMBudgetSnapshot,
  LLMDiscoveryResult,
  LLMMaskingConfig,
  LLMProviderConfig,
  LLMProviderType,
  LLMRouteConfig,
  LLMRouteTarget,
  LLMUsageResponse,
} from '../../types';
import { ptySocket } from '../../services/ptySocket';
import { useCanvasStore } from '../../store/canvasStore';

type ControlTab = 'providers' | 'routes' | 'usage' | 'masking';

interface ProviderPreset {
  id: string;
  label: string;
  type: LLMProviderType;
  name: string;
  baseUrl: string;
  models: string;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI Official',
    type: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: 'gpt-4o, gpt-4o-mini, o3-mini',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Official',
    type: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    models: 'claude-sonnet-4-5, claude-3-7-sonnet-latest, claude-3-5-haiku-latest',
  },
  {
    id: 'gemini',
    label: 'Google Gemini API',
    type: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    models: 'gemini-2.5-pro, gemini-2.5-flash',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    type: 'openai-compatible',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: 'anthropic/claude-sonnet-4, google/gemini-2.5-pro',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek API',
    type: 'openai-compatible',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    models: 'deepseek-chat, deepseek-reasoner',
  },
  {
    id: 'groq',
    label: 'Groq Cloud',
    type: 'openai-compatible',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: 'llama-3.3-70b-versatile, qwen-qwq-32b',
  },
  {
    id: 'kimi',
    label: 'Kimi (Moonshot)',
    type: 'openai-compatible',
    name: 'Kimi',
    baseUrl: 'https://api.moonshot.ai/v1',
    models: 'moonshot-v1-8k, kimi-k2-0711-preview',
  },
  {
    id: 'glm',
    label: 'GLM (Zhipu)',
    type: 'openai-compatible',
    name: 'GLM Zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: 'glm-4-plus, glm-4-flash',
  },
  {
    id: 'ollama',
    label: 'Ollama (Local 11434)',
    type: 'ollama',
    name: 'Ollama Local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: 'qwen2.5-coder:7b, llama3.2:latest',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (Local 1234)',
    type: 'openai-compatible',
    name: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    models: 'local-model',
  },
  {
    id: 'magpie',
    label: 'External Magpie (127.0.0.1:3425)',
    type: 'magpie',
    name: 'Magpie Local',
    baseUrl: 'http://127.0.0.1:3425/v1',
    models: 'claude-sonnet-4, gpt-4o',
  },
];

const EMPTY_USAGE: LLMUsageResponse = {
  entries: [],
  stats: {
    totalRequests: 0,
    failoverCount: 0,
    failoverRate: 0,
    errorCount: 0,
    avgLatencyMs: 0,
    totalTokens: 0,
    totalMaskedSecrets: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  },
};

const BUDGET_FIELDS = [
  { key: 'requestsPerMinute', label: 'Requisições por minuto' },
  { key: 'tokensPerHour', label: 'Tokens por hora' },
  { key: 'tokensPerDay', label: 'Tokens por dia' },
] as const;

type BudgetTexts = Record<(typeof BUDGET_FIELDS)[number]['key'], string>;

const budgetToTexts = (b?: LLMBudgetConfig): BudgetTexts => ({
  requestsPerMinute: b?.requestsPerMinute == null ? '' : String(b.requestsPerMinute),
  tokensPerHour: b?.tokensPerHour == null ? '' : String(b.tokensPerHour),
  tokensPerDay: b?.tokensPerDay == null ? '' : String(b.tokensPerDay),
});

interface BudgetSectionProps {
  budget?: LLMBudgetSnapshot;
  onSaved: () => Promise<void>;
}

const BudgetSection: React.FC<BudgetSectionProps> = ({ budget, onSaved }) => {
  const showToast = useToast();
  const [enabled, setEnabled] = useState(false);
  const [texts, setTexts] = useState<BudgetTexts>(budgetToTexts());
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Re-sync the form whenever the saved config changes (load or save).
  const syncKey = budget
    ? `${budget.enabled}|${budget.requestsPerMinute}|${budget.tokensPerHour}|${budget.tokensPerDay}`
    : '';
  const [syncedKey, setSyncedKey] = useState('');
  if (budget && syncKey !== syncedKey) {
    setSyncedKey(syncKey);
    setEnabled(budget.enabled);
    setTexts(budgetToTexts(budget));
  }

  const handleSave = async () => {
    setIsSaving(true);
    setSaveError(null);
    try {
      const payload: Partial<LLMBudgetConfig> = { enabled };
      for (const f of BUDGET_FIELDS) {
        const raw = texts[f.key].trim();
        payload[f.key] = raw === '' ? null : Number(raw);
      }
      const updated = await ptySocket.updateLLMBudget(payload);
      setEnabled(updated.enabled);
      setTexts(budgetToTexts(updated));
      await onSaved();
      showToast({ body: 'Orçamento salvo', uniqueID: 'llm-budget-save' });
    } catch (err: any) {
      setSaveError(err?.message || 'Erro ao salvar orçamento');
    } finally {
      setIsSaving(false);
    }
  };

  const sessions = budget?.sessions ?? [];
  const warnings = budget?.warnings ?? [];

  return (
    <VStack gap={3}>
      <Text size="sm" weight="semibold">
        Orçamento por sessão
      </Text>

      {warnings.length > 0 && (
        <Banner
          status="warning"
          title="Sessões perto do limite de orçamento"
          description={warnings.map((w) => w.message).join(' · ')}
        />
      )}

      <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
        <Switch
          label="Ativar orçamento por sessão"
          description="Quando ativo, o gateway recusa requisições de uma sessão que passe dos limites abaixo"
          value={enabled}
          onChange={setEnabled}
          labelSpacing="spread"
          width="100%"
        />
        <HStack gap={2} wrap="wrap">
          {BUDGET_FIELDS.map((f) => (
            <TextInput
              key={f.key}
              label={f.label}
              description="Vazio = sem limite"
              placeholder="Sem limite"
              value={texts[f.key]}
              onChange={(val) => setTexts((t) => ({ ...t, [f.key]: val }))}
            />
          ))}
        </HStack>
        {saveError && <Banner status="error" title="Falha ao salvar orçamento" description={saveError} />}
        <HStack hAlign="end">
          <Button
            size="sm"
            variant="primary"
            label={isSaving ? 'Salvando...' : 'Salvar orçamento'}
            isDisabled={isSaving}
            onClick={handleSave}
          />
        </HStack>
      </VStack>

      <VStack gap={0} isScrollable height={200} className="rounded-xl border border-border">
        {sessions.length > 0 ? (
          <List density="compact" hasDividers>
            {sessions.map((s) => (
              <ListItem
                key={s.sessionId}
                label={<Token size="sm" color="blue" label={`card:${s.sessionId}`} />}
                description={
                  <Text size="xsm" type="supporting" color="secondary">
                    {`${s.requestsLastMinute} req/min · ${s.tokensLastHour} tokens/h · ${s.tokensLastDay} tokens/dia`}
                  </Text>
                }
              />
            ))}
          </List>
        ) : (
          <EmptyState
            isCompact
            icon={<Activity className="w-5 h-5" />}
            title="Nenhum consumo por sessão"
            description={
              budget?.enabled
                ? 'Nenhuma sessão fez requisições na janela atual.'
                : 'Ative o orçamento para acompanhar o consumo por sessão.'
            }
          />
        )}
      </VStack>
    </VStack>
  );
};

export const LLMControlCenter: React.FC = () => {
  const isOpen = useCanvasStore((s) => s.isLLMControlOpen);
  const setOpen = useCanvasStore((s) => s.setLLMControlOpen);
  const refreshLLMConfig = useCanvasStore((s) => s.refreshLLMConfig);
  const showToast = useToast();

  const [activeTab, setActiveTab] = useState<ControlTab>('providers');
  const [providers, setProviders] = useState<LLMProviderConfig[]>([]);
  const [routes, setRoutes] = useState<LLMRouteConfig[]>([]);
  const [defaultRoute, setDefaultRoute] = useState<string>('');
  const [discovery, setDiscovery] = useState<LLMDiscoveryResult | null>(null);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [usage, setUsage] = useState<LLMUsageResponse>(EMPTY_USAGE);

  // Provider form state
  const [showProviderForm, setShowProviderForm] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [provPreset, setProvPreset] = useState<string>('openai');
  const [provType, setProvType] = useState<LLMProviderType>('openai');
  const [provName, setProvName] = useState('');
  const [provBaseUrl, setProvBaseUrl] = useState('https://api.openai.com/v1');
  const [provApiKey, setProvApiKey] = useState('');
  const [provModels, setProvModels] = useState('');
  const [provEnabled, setProvEnabled] = useState(true);
  const [testResultMsg, setTestResultMsg] = useState<string | null>(null);
  const [testResultOk, setTestResultOk] = useState<boolean>(true);
  const [isBusy, setIsBusy] = useState(false);

  // Route form state
  const [showRouteForm, setShowRouteForm] = useState(false);
  const [editingRouteId, setEditingRouteId] = useState<string | null>(null);
  const [routeName, setRouteName] = useState('');
  const [routeDescription, setRouteDescription] = useState('');
  const [routeTargets, setRouteTargets] = useState<LLMRouteTarget[]>([]);
  const [routeIsDefault, setRouteIsDefault] = useState(false);

  // Masking form state
  const [masking, setMasking] = useState<LLMMaskingConfig>({
    enabled: false,
    protectEnv: true,
    extraPatterns: [],
    minSecretLength: 8,
    detectedEnvCount: 0,
    maskedSecretsTotal: 0,
  });
  const [extraPatternsText, setExtraPatternsText] = useState('');
  const [minSecretLengthText, setMinSecretLengthText] = useState('8');
  const [tabErrors, setTabErrors] = useState<Partial<Record<ControlTab, string>>>({});

  const loadAll = useCallback(async () => {
    const [pRes, rRes, mRes, uRes] = await Promise.allSettled([
      ptySocket.listLLMProviders(),
      ptySocket.listLLMRoutes(),
      ptySocket.getLLMMasking(),
      ptySocket.getLLMUsage(),
    ]);

    const nextErrors: Partial<Record<ControlTab, string>> = {};
    if (pRes.status === 'fulfilled') setProviders(pRes.value);
    else nextErrors.providers = pRes.reason?.message || 'Gateway LLM indisponível';

    if (rRes.status === 'fulfilled') {
      setRoutes(rRes.value.routes || []);
      setDefaultRoute(rRes.value.defaultRoute || '');
    } else {
      nextErrors.routes = rRes.reason?.message || 'Não foi possível carregar rotas';
    }

    if (mRes.status === 'fulfilled') {
      setMasking(mRes.value);
      setExtraPatternsText((mRes.value.extraPatterns || []).join('\n'));
      setMinSecretLengthText(String(mRes.value.minSecretLength || 8));
    } else {
      nextErrors.masking = mRes.reason?.message || 'Não foi possível carregar masking';
    }

    if (uRes.status === 'fulfilled') {
      setUsage(uRes.value);
    } else {
      nextErrors.usage = uRes.reason?.message || 'Telemetria do gateway indisponível';
    }

    setTabErrors(nextErrors);
    refreshLLMConfig().catch(() => {});
  }, [refreshLLMConfig]);

  useEffect(() => {
    if (isOpen) {
      loadAll().catch(() => {});
    }
  }, [isOpen, loadAll]);

  const applyPreset = (presetId: string) => {
    setProvPreset(presetId);
    const p = PROVIDER_PRESETS.find((x) => x.id === presetId);
    if (!p) return;
    setProvType(p.type);
    if (!editingProviderId) {
      setProvName(p.name);
      setProvBaseUrl(p.baseUrl);
      setProvModels(p.models);
    } else {
      setProvBaseUrl(p.baseUrl);
    }
  };

  const openNewProviderForm = () => {
    const def = PROVIDER_PRESETS[0];
    setEditingProviderId(null);
    setProvPreset(def.id);
    setProvType(def.type);
    setProvName(def.name);
    setProvBaseUrl(def.baseUrl);
    setProvApiKey('');
    setProvModels(def.models);
    setProvEnabled(true);
    setTestResultMsg(null);
    setShowProviderForm(true);
  };

  const startEditProvider = (p: LLMProviderConfig) => {
    setEditingProviderId(p.id);
    setProvType(p.type);
    setProvName(p.name);
    setProvBaseUrl(p.baseUrl);
    setProvApiKey(p.apiKey || '');
    setProvModels((p.models || []).join(', '));
    setProvEnabled(p.enabled !== false);
    setTestResultMsg(null);
    setShowProviderForm(true);
  };

  const handleDiscover = async () => {
    setIsDiscovering(true);
    try {
      const res = await ptySocket.discoverLocalLLMs();
      setDiscovery(res);
      const foundList: string[] = [];
      if (res.ollama.found) foundList.push(`Ollama (${res.ollama.models.length} modelos)`);
      if (res.magpie.found) foundList.push(`Magpie (${res.magpie.url})`);
      showToast({
        body:
          foundList.length > 0
            ? `Detectado localmente: ${foundList.join(' · ')}`
            : 'Nenhum Ollama (11434) ou Magpie (3425) respondeu em localhost',
        uniqueID: 'llm-discover',
      });
    } catch (err: any) {
      showToast({
        body: err?.message || 'Falha na auto-descoberta local',
        type: 'error',
        uniqueID: 'llm-discover-err',
      });
    } finally {
      setIsDiscovering(false);
    }
  };

  const handleImportDiscovered = async (kind: 'ollama' | 'magpie') => {
    if (!discovery) return;
    const svc = discovery[kind];
    if (!svc.found) return;
    setIsBusy(true);
    try {
      await ptySocket.saveLLMProvider(
        {
          id: kind === 'ollama' ? 'ollama-local' : 'magpie-local',
          name: kind === 'ollama' ? 'Ollama (Auto-Discovered)' : 'Magpie Local (Auto-Discovered)',
          type: kind,
          baseUrl: svc.url,
          models: svc.models.length > 0 ? svc.models : kind === 'ollama' ? ['llama3.2'] : ['default'],
          enabled: true,
        },
        false
      );
      await loadAll();
      showToast({
        body: `${kind === 'ollama' ? 'Ollama' : 'Magpie'} importado nos provedores`,
        uniqueID: 'llm-import',
      });
    } catch (err: any) {
      showToast({ body: err?.message || 'Erro ao importar', type: 'error', uniqueID: 'llm-imp-err' });
    } finally {
      setIsBusy(false);
    }
  };

  const handleTestProviderForm = async () => {
    setIsBusy(true);
    setTestResultMsg(null);
    try {
      const res = await ptySocket.testLLMProvider({
        id: editingProviderId || undefined,
        name: provName || 'Test',
        type: provType,
        baseUrl: provBaseUrl,
        apiKey: provApiKey,
      });
      setTestResultOk(res.ok);
      setTestResultMsg(`${res.message} (${res.latencyMs}ms)`);
      if (res.ok && res.models.length > 0 && !provModels.trim()) {
        setProvModels(res.models.slice(0, 8).join(', '));
      }
    } catch (err: any) {
      setTestResultOk(false);
      setTestResultMsg(err?.message || 'Teste falhou');
    } finally {
      setIsBusy(false);
    }
  };

  const handleTestSavedProvider = async (p: LLMProviderConfig) => {
    setIsBusy(true);
    try {
      const res = await ptySocket.testLLMProvider({ id: p.id });
      showToast({
        body: `${p.name}: ${res.message} (${res.latencyMs}ms)`,
        type: res.ok ? undefined : 'error',
        uniqueID: `llm-test-${p.id}`,
      });
    } catch (err: any) {
      showToast({
        body: `${p.name}: ${err?.message || 'Erro no teste'}`,
        type: 'error',
        uniqueID: `llm-test-${p.id}`,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveProvider = async () => {
    if (!provName.trim()) {
      showToast({ body: 'Informe um nome para o provedor', type: 'error', uniqueID: 'llm-prov-val' });
      return;
    }
    setIsBusy(true);
    try {
      const models = provModels
        .split(/[,\n]/)
        .map((m) => m.trim())
        .filter(Boolean);
      await ptySocket.saveLLMProvider(
        {
          ...(editingProviderId ? { id: editingProviderId } : {}),
          name: provName.trim(),
          type: provType,
          baseUrl: provBaseUrl.trim(),
          apiKey: provApiKey.trim(),
          models,
          enabled: provEnabled,
        },
        !editingProviderId
      );
      setShowProviderForm(false);
      setEditingProviderId(null);
      await loadAll();
      showToast({ body: 'Provedor salvo com segurança', uniqueID: 'llm-prov-save' });
    } catch (err: any) {
      showToast({
        body: err?.message || 'Erro ao salvar provedor',
        type: 'error',
        uniqueID: 'llm-prov-err',
      });
    } finally {
      setIsBusy(false);
    }
  };

  const handleToggleProvider = async (p: LLMProviderConfig, enabled: boolean) => {
    try {
      await ptySocket.saveLLMProvider({ ...p, enabled }, false);
      await loadAll();
    } catch (err: any) {
      showToast({ body: err?.message || 'Erro ao atualizar provedor', type: 'error', uniqueID: 'llm-tog' });
    }
  };

  const handleDeleteProvider = async (id: string) => {
    try {
      await ptySocket.deleteLLMProvider(id);
      await loadAll();
      showToast({ body: 'Provedor removido', uniqueID: 'llm-prov-del' });
    } catch (err: any) {
      showToast({ body: err?.message || 'Erro ao remover', type: 'error', uniqueID: 'llm-prov-del-err' });
    }
  };

  const openNewRouteForm = () => {
    setEditingRouteId(null);
    setRouteName('');
    setRouteDescription('');
    setRouteIsDefault(routes.length === 0);
    const firstProv = providers[0];
    setRouteTargets(
      firstProv
        ? [{ providerId: firstProv.id, model: firstProv.models?.[0] || 'gpt-4o' }]
        : []
    );
    setShowRouteForm(true);
  };

  const startEditRoute = (r: LLMRouteConfig) => {
    setEditingRouteId(r.id);
    setRouteName(r.name);
    setRouteDescription(r.description || '');
    setRouteTargets(r.targets.length > 0 ? [...r.targets] : []);
    setRouteIsDefault(r.id === defaultRoute);
    setShowRouteForm(true);
  };

  const handleSaveRoute = async () => {
    if (!routeName.trim()) {
      showToast({ body: 'Informe um nome para a rota', type: 'error', uniqueID: 'llm-route-val' });
      return;
    }
    const validTargets = routeTargets.filter((t) => t.providerId && t.model.trim());
    if (validTargets.length === 0) {
      showToast({
        body: 'Adicione ao menos 1 alvo (provedor + modelo) na cadeia',
        type: 'error',
        uniqueID: 'llm-route-targets',
      });
      return;
    }
    setIsBusy(true);
    try {
      const saved = await ptySocket.saveLLMRoute(
        {
          ...(editingRouteId ? { id: editingRouteId } : {}),
          name: routeName.trim(),
          description: routeDescription.trim(),
          targets: validTargets.map((t) => ({ providerId: t.providerId, model: t.model.trim() })),
          enabled: true,
        },
        !editingRouteId
      );
      if (routeIsDefault && saved.route?.id) {
        await ptySocket.setDefaultLLMRoute(saved.route.id);
      }
      setShowRouteForm(false);
      setEditingRouteId(null);
      await loadAll();
      showToast({ body: 'Rota de failover salva', uniqueID: 'llm-route-save' });
    } catch (err: any) {
      showToast({
        body: err?.message || 'Erro ao salvar rota',
        type: 'error',
        uniqueID: 'llm-route-err',
      });
    } finally {
      setIsBusy(false);
    }
  };

  const moveRouteTarget = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= routeTargets.length) return;
    const copy = [...routeTargets];
    const [item] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, item);
    setRouteTargets(copy);
  };

  const handleSaveMasking = async () => {
    setIsBusy(true);
    try {
      const minLen = Number(minSecretLengthText) || 8;
      const extraPatterns = extraPatternsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const updated = await ptySocket.updateLLMMasking({
        enabled: masking.enabled,
        protectEnv: masking.protectEnv,
        minSecretLength: minLen,
        extraPatterns,
      });
      setMasking(updated);
      await refreshLLMConfig();
      showToast({
        body: updated.enabled ? 'Privacy Masking ativado' : 'Privacy Masking desativado',
        uniqueID: 'llm-mask-save',
      });
    } catch (err: any) {
      showToast({
        body: err?.message || 'Regex inválido ou erro ao salvar masking',
        type: 'error',
        uniqueID: 'llm-mask-err',
      });
    } finally {
      setIsBusy(false);
    }
  };

  const providerOptions = providers.map((p) => ({
    value: p.id,
    label: `${p.name} (${p.type})`,
  }));

  return (
    <Dialog isOpen={isOpen} onOpenChange={setOpen} width={880} maxHeight="88dvh" purpose="form">
      <Layout
        header={
          <DialogHeader
            title="LLM Control Center"
            subtitle="Gateway local multi-protocolo (Anthropic · OpenAI · Gemini · Ollama · Magpie)"
            onOpenChange={setOpen}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              <TabList
                value={activeTab}
                onChange={(val) => setActiveTab(val as ControlTab)}
                size="sm"
                hasDivider
              >
                <Tab
                  value="providers"
                  label="Providers & Keys"
                  icon={<Key className="w-3.5 h-3.5" />}
                  endContent={
                    providers.length > 0 ? (
                      <Badge variant="neutral" label={`${providers.length}`} />
                    ) : undefined
                  }
                />
                <Tab
                  value="routes"
                  label="Routing & Failover"
                  icon={<Cpu className="w-3.5 h-3.5" />}
                  endContent={
                    routes.length > 0 ? (
                      <Badge variant="neutral" label={`${routes.length}`} />
                    ) : undefined
                  }
                />
                <Tab
                  value="usage"
                  label="Usage & Live Requests"
                  icon={<Activity className="w-3.5 h-3.5" />}
                  endContent={
                    usage.stats.totalRequests > 0 ? (
                      <Badge variant="neutral" label={`${usage.stats.totalRequests}`} />
                    ) : undefined
                  }
                />
                <Tab
                  value="masking"
                  label="Privacy Masking"
                  icon={<Shield className="w-3.5 h-3.5" />}
                />
              </TabList>

              {tabErrors[activeTab] && (
                <Banner
                  status="error"
                  title="Falha ao consultar Gateway LLM"
                  description={tabErrors[activeTab]}
                  endContent={
                    <Button
                      size="sm"
                      variant="secondary"
                      label="Tentar novamente"
                      onClick={loadAll}
                    />
                  }
                />
              )}

              {activeTab === 'providers' && (
                <VStack gap={3}>
                  <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
                    <HStack gap={2} vAlign="center">
                      <Button
                        size="sm"
                        variant="secondary"
                        label={isDiscovering ? 'Detectando...' : 'Auto-Discover (Ollama / Magpie)'}
                        icon={<Sparkles className="w-3.5 h-3.5" />}
                        isDisabled={isDiscovering}
                        onClick={handleDiscover}
                      />
                      <Button
                        size="sm"
                        variant="primary"
                        label="Add Provider"
                        icon={<Plus className="w-3.5 h-3.5" />}
                        onClick={openNewProviderForm}
                      />
                    </HStack>
                    <Token
                      size="sm"
                      color="blue"
                      label="Endpoint local: http://127.0.0.1:4578/v1"
                    />
                  </HStack>

                  {discovery && (
                    <VStack gap={2} padding={3} className="rounded-xl border border-border bg-surface">
                      <Text size="sm" weight="semibold">
                        Auto-Descoberta Local (timeout 600ms)
                      </Text>
                      <HStack gap={2} wrap="wrap">
                        <HStack
                          gap={2}
                          padding={2}
                          vAlign="center"
                          className="rounded-lg border border-border flex-1"
                        >
                          <StatusDot
                            variant={discovery.ollama.found ? 'success' : 'neutral'}
                            label="Ollama"
                          />
                          <VStack gap={0} className="flex-1 min-w-0">
                            <Text size="sm" weight="medium">
                              Ollama (127.0.0.1:11434)
                            </Text>
                            <Text size="xsm" type="supporting" color="secondary" maxLines={1}>
                              {discovery.ollama.found
                                ? `${discovery.ollama.models.length} modelos (${discovery.ollama.latencyMs}ms)`
                                : 'Offline na porta 11434'}
                            </Text>
                          </VStack>
                          {discovery.ollama.found && (
                            <Button
                              size="sm"
                              variant="secondary"
                              label="Importar"
                              onClick={() => handleImportDiscovered('ollama')}
                            />
                          )}
                        </HStack>

                        <HStack
                          gap={2}
                          padding={2}
                          vAlign="center"
                          className="rounded-lg border border-border flex-1"
                        >
                          <StatusDot
                            variant={discovery.magpie.found ? 'success' : 'neutral'}
                            label="Magpie"
                          />
                          <VStack gap={0} className="flex-1 min-w-0">
                            <Text size="sm" weight="medium">
                              Magpie Externo (127.0.0.1:3425)
                            </Text>
                            <Text size="xsm" type="supporting" color="secondary" maxLines={1}>
                              {discovery.magpie.found
                                ? `Conectado (${discovery.magpie.latencyMs}ms)`
                                : 'Não detectado na porta 3425'}
                            </Text>
                          </VStack>
                          {discovery.magpie.found && (
                            <Button
                              size="sm"
                              variant="secondary"
                              label="Importar"
                              onClick={() => handleImportDiscovered('magpie')}
                            />
                          )}
                        </HStack>
                      </HStack>
                    </VStack>
                  )}

                  {showProviderForm && (
                    <VStack gap={3} padding={3} className="rounded-xl border border-border bg-surface">
                      <HStack hAlign="between" vAlign="center">
                        <Text size="sm" weight="semibold">
                          {editingProviderId ? `Editar Provedor (${provName})` : 'Novo Provedor LLM'}
                        </Text>
                        <Button
                          size="sm"
                          variant="ghost"
                          label="Cancelar"
                          onClick={() => {
                            setShowProviderForm(false);
                            setEditingProviderId(null);
                          }}
                        />
                      </HStack>

                      {!editingProviderId && (
                        <Selector
                          label="Preset Rápido"
                          value={provPreset}
                          onChange={(v) => v && applyPreset(v)}
                          options={PROVIDER_PRESETS.map((p) => ({
                            value: p.id,
                            label: p.label,
                            description: p.baseUrl,
                          }))}
                        />
                      )}

                      <HStack gap={3} wrap="wrap">
                        <VStack gap={1} className="flex-1 min-w-52">
                          <TextInput
                            label="Nome do Provedor"
                            placeholder="ex: Anthropic Prod"
                            value={provName}
                            onChange={setProvName}
                          />
                        </VStack>
                        <VStack gap={1} className="flex-1 min-w-52">
                          <Selector
                            label="Protocolo"
                            value={provType}
                            onChange={(v) => setProvType((v as LLMProviderType) || 'openai-compatible')}
                            options={[
                              { value: 'openai', label: 'OpenAI (/v1)' },
                              { value: 'anthropic', label: 'Anthropic (/v1/messages)' },
                              { value: 'gemini', label: 'Google Gemini (/v1beta)' },
                              { value: 'openai-compatible', label: 'OpenAI-Compatible (OpenRouter/DeepSeek/Groq/Kimi/GLM)' },
                              { value: 'ollama', label: 'Ollama Local' },
                              { value: 'magpie', label: 'External Magpie' },
                            ]}
                          />
                        </VStack>
                      </HStack>

                      <HStack gap={3} wrap="wrap">
                        <VStack gap={1} className="flex-1 min-w-60">
                          <TextInput
                            label="Base URL"
                            placeholder="https://api.openai.com/v1"
                            value={provBaseUrl}
                            onChange={setProvBaseUrl}
                          />
                        </VStack>
                        <VStack gap={1} className="flex-1 min-w-60">
                          <TextInput
                            label="API Key"
                            description="Nunca é exposta em texto puro no GET; deixe a máscara para manter a chave atual"
                            placeholder="sk-..."
                            value={provApiKey}
                            onChange={setProvApiKey}
                          />
                        </VStack>
                      </HStack>

                      <TextInput
                        label="Modelos (separados por vírgula)"
                        placeholder="gpt-4o, claude-sonnet-4-5, qwen2.5-coder:7b"
                        value={provModels}
                        onChange={setProvModels}
                      />

                      {testResultMsg && (
                        <HStack gap={2} vAlign="center">
                          <Token
                            size="sm"
                            color={testResultOk ? 'green' : 'red'}
                            label={testResultMsg}
                          />
                        </HStack>
                      )}

                      <HStack hAlign="between" vAlign="center">
                        <Switch
                          label="Provedor ativo no gateway"
                          value={provEnabled}
                          onChange={setProvEnabled}
                        />
                        <HStack gap={2}>
                          <Button
                            size="sm"
                            variant="secondary"
                            label="Testar Conexão"
                            isDisabled={isBusy}
                            onClick={handleTestProviderForm}
                          />
                          <Button
                            size="sm"
                            variant="primary"
                            label={editingProviderId ? 'Atualizar Provedor' : 'Salvar Provedor'}
                            isDisabled={isBusy}
                            onClick={handleSaveProvider}
                          />
                        </HStack>
                      </HStack>
                    </VStack>
                  )}

                  <VStack gap={0} isScrollable height={300} className="rounded-xl border border-border">
                    {providers.length > 0 ? (
                      <List density="compact" hasDividers>
                        {providers.map((p) => (
                          <ListItem
                            key={p.id}
                            startContent={
                              <StatusDot
                                variant={p.enabled ? 'success' : 'neutral'}
                                label={p.enabled ? 'Ativo' : 'Inativo'}
                              />
                            }
                            label={
                              <HStack gap={1.5} vAlign="center" wrap="wrap">
                                <Text size="sm" weight="semibold">
                                  {p.name}
                                </Text>
                                <Token size="sm" color="blue" label={p.type} />
                                <Token
                                  size="sm"
                                  color={p.hasApiKey ? 'green' : 'default'}
                                  label={p.hasApiKey ? p.apiKey : 'Sem chave'}
                                />
                              </HStack>
                            }
                            description={
                              <Text size="xsm" type="supporting" color="secondary">
                                {`${p.baseUrl} · Modelos: ${(p.models || []).join(', ') || 'nenhum listado'}`}
                              </Text>
                            }
                            endContent={
                              <HStack gap={1.5} vAlign="center">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  label="Test"
                                  isDisabled={isBusy}
                                  onClick={() => handleTestSavedProvider(p)}
                                />
                                <IconButton
                                  size="sm"
                                  variant="ghost"
                                  label="Editar provedor"
                                  icon={<Edit3 className="w-3.5 h-3.5" />}
                                  onClick={() => startEditProvider(p)}
                                />
                                <Switch
                                  label={`Ativar ${p.name}`}
                                  isLabelHidden
                                  value={p.enabled}
                                  onChange={(val) => handleToggleProvider(p, val)}
                                />
                                <IconButton
                                  size="sm"
                                  variant="ghost"
                                  label="Excluir provedor"
                                  icon={<Trash2 className="w-3.5 h-3.5" />}
                                  onClick={() => handleDeleteProvider(p.id)}
                                />
                              </HStack>
                            }
                          />
                        ))}
                      </List>
                    ) : (
                      <EmptyState
                        isCompact
                        icon={<Key className="w-5 h-5" />}
                        title="Nenhum provedor LLM configurado"
                        description="Adicione OpenAI, Anthropic, Gemini, OpenRouter ou clique em Auto-Discover para detectar Ollama/Magpie."
                        actions={
                          <HStack gap={2}>
                            <Button
                              size="sm"
                              variant="secondary"
                              label="Auto-Discover"
                              onClick={handleDiscover}
                            />
                            <Button
                              size="sm"
                              variant="primary"
                              label="Add Provider"
                              onClick={openNewProviderForm}
                            />
                          </HStack>
                        }
                      />
                    )}
                  </VStack>
                </VStack>
              )}

              {activeTab === 'routes' && (
                <VStack gap={3}>
                  <HStack hAlign="between" vAlign="center">
                    <VStack gap={0}>
                      <Text size="sm" weight="semibold">
                        Grupos de Roteamento & Failover Ordenado
                      </Text>
                      <Text size="xsm" type="supporting" color="secondary">
                        Se o alvo primário retornar 429, 5xx ou erro de rede, o gateway faz failover automático para o próximo alvo.
                      </Text>
                    </VStack>
                    <Button
                      size="sm"
                      variant="primary"
                      label="New Route"
                      icon={<Plus className="w-3.5 h-3.5" />}
                      onClick={openNewRouteForm}
                    />
                  </HStack>

                  {showRouteForm && (
                    <VStack gap={3} padding={3} className="rounded-xl border border-border bg-surface">
                      <HStack hAlign="between" vAlign="center">
                        <Text size="sm" weight="semibold">
                          {editingRouteId ? `Editar Rota (${routeName})` : 'Nova Rota de Failover'}
                        </Text>
                        <Button
                          size="sm"
                          variant="ghost"
                          label="Cancelar"
                          onClick={() => {
                            setShowRouteForm(false);
                            setEditingRouteId(null);
                          }}
                        />
                      </HStack>

                      <HStack gap={3} wrap="wrap">
                        <VStack gap={1} className="flex-1 min-w-48">
                          <TextInput
                            label="Nome / Alias da Rota"
                            placeholder="ex: coding-fast, deep-reasoning"
                            value={routeName}
                            onChange={setRouteName}
                          />
                        </VStack>
                        <VStack gap={1} className="flex-1 min-w-60">
                          <TextInput
                            label="Descrição (Opcional)"
                            placeholder="ex: Claude primário com fallback GPT-4o"
                            value={routeDescription}
                            onChange={setRouteDescription}
                          />
                        </VStack>
                      </HStack>

                      <VStack gap={2}>
                        <HStack hAlign="between" vAlign="center">
                          <Text size="sm" weight="medium">
                            Cadeia de Alvos (Primário → Backup)
                          </Text>
                          <Button
                            size="sm"
                            variant="secondary"
                            label="Add Fallback Target"
                            icon={<Plus className="w-3.5 h-3.5" />}
                            isDisabled={providers.length === 0}
                            onClick={() => {
                              const p = providers[0];
                              if (!p) return;
                              setRouteTargets([
                                ...routeTargets,
                                { providerId: p.id, model: p.models?.[0] || '' },
                              ]);
                            }}
                          />
                        </HStack>

                        {routeTargets.map((target, idx) => (
                          <HStack
                            key={`target-${idx}`}
                            gap={2}
                            vAlign="end"
                            padding={2}
                            className="rounded-lg border border-border"
                          >
                            <Token
                              size="sm"
                              color={idx === 0 ? 'green' : 'default'}
                              label={idx === 0 ? '1·Primary' : `${idx + 1}·Backup`}
                            />
                            <VStack gap={1} className="flex-1 min-w-44">
                              <Selector
                                label="Provider"
                                size="sm"
                                value={target.providerId}
                                onChange={(val) => {
                                  const nextProvId = val || '';
                                  const prov = providers.find((p) => p.id === nextProvId);
                                  setRouteTargets(
                                    routeTargets.map((item, i) =>
                                      i === idx
                                        ? {
                                            providerId: nextProvId,
                                            model: prov?.models?.[0] || item.model,
                                          }
                                        : item
                                    )
                                  );
                                }}
                                options={providerOptions}
                              />
                            </VStack>
                            <VStack gap={1} className="flex-1 min-w-44">
                              <TextInput
                                label="Model ID"
                                size="sm"
                                placeholder="ex: claude-sonnet-4-5"
                                value={target.model}
                                onChange={(val) =>
                                  setRouteTargets(
                                    routeTargets.map((item, i) =>
                                      i === idx ? { ...item, model: val } : item
                                    )
                                  )
                                }
                              />
                            </VStack>
                            <IconButton
                              size="sm"
                              variant="ghost"
                              label="Mover para cima"
                              isDisabled={idx === 0}
                              icon={<ArrowUp className="w-3.5 h-3.5" />}
                              onClick={() => moveRouteTarget(idx, -1)}
                            />
                            <IconButton
                              size="sm"
                              variant="ghost"
                              label="Mover para baixo"
                              isDisabled={idx === routeTargets.length - 1}
                              icon={<ArrowDown className="w-3.5 h-3.5" />}
                              onClick={() => moveRouteTarget(idx, 1)}
                            />
                            <IconButton
                              size="sm"
                              variant="ghost"
                              label="Remover alvo"
                              icon={<Trash2 className="w-3.5 h-3.5" />}
                              onClick={() =>
                                setRouteTargets(routeTargets.filter((_, i) => i !== idx))
                              }
                            />
                          </HStack>
                        ))}
                      </VStack>

                      <HStack hAlign="between" vAlign="center">
                        <Switch
                          label="Definir como rota padrão de novos cards"
                          value={routeIsDefault}
                          onChange={setRouteIsDefault}
                        />
                        <Button
                          size="sm"
                          variant="primary"
                          label={editingRouteId ? 'Atualizar Rota' : 'Salvar Rota'}
                          isDisabled={isBusy}
                          onClick={handleSaveRoute}
                        />
                      </HStack>
                    </VStack>
                  )}

                  <VStack gap={0} isScrollable height={300} className="rounded-xl border border-border">
                    {routes.length > 0 ? (
                      <List density="compact" hasDividers>
                        {routes.map((r) => (
                          <ListItem
                            key={r.id}
                            startContent={<Cpu className="w-4 h-4 text-accent" />}
                            label={
                              <HStack gap={1.5} vAlign="center" wrap="wrap">
                                <Text size="sm" weight="semibold">
                                  {r.name}
                                </Text>
                                <Token size="sm" color="default" label={r.id} />
                                {r.id === defaultRoute && (
                                  <Token size="sm" color="green" label="Default" />
                                )}
                              </HStack>
                            }
                            description={
                              <HStack gap={1} vAlign="center" wrap="wrap">
                                {r.targets.map((t, i) => (
                                  <Token
                                    key={`${r.id}-${i}`}
                                    size="sm"
                                    color={i === 0 ? 'blue' : 'default'}
                                    label={`${i + 1}. ${t.providerId}/${t.model}`}
                                  />
                                ))}
                              </HStack>
                            }
                            endContent={
                              <HStack gap={1} vAlign="center">
                                {r.id !== defaultRoute && (
                                  <IconButton
                                    size="sm"
                                    variant="ghost"
                                    label="Definir como padrão"
                                    icon={<Star className="w-3.5 h-3.5" />}
                                    onClick={async () => {
                                      await ptySocket.setDefaultLLMRoute(r.id);
                                      await loadAll();
                                    }}
                                  />
                                )}
                                <IconButton
                                  size="sm"
                                  variant="ghost"
                                  label="Editar rota"
                                  icon={<Edit3 className="w-3.5 h-3.5" />}
                                  onClick={() => startEditRoute(r)}
                                />
                                <IconButton
                                  size="sm"
                                  variant="ghost"
                                  label="Excluir rota"
                                  icon={<Trash2 className="w-3.5 h-3.5" />}
                                  onClick={async () => {
                                    await ptySocket.deleteLLMRoute(r.id);
                                    await loadAll();
                                  }}
                                />
                              </HStack>
                            }
                          />
                        ))}
                      </List>
                    ) : (
                      <EmptyState
                        isCompact
                        icon={<Cpu className="w-5 h-5" />}
                        title="Nenhuma rota configurada"
                        description="Crie grupos como coding-fast ou deep-reasoning com cadeia de failover automática."
                        actions={
                          <Button
                            size="sm"
                            variant="primary"
                            label="New Route"
                            onClick={openNewRouteForm}
                          />
                        }
                      />
                    )}
                  </VStack>
                </VStack>
              )}

              {activeTab === 'usage' && (
                <VStack gap={3}>
                  <HStack hAlign="between" vAlign="center">
                    <Text size="sm" weight="semibold">
                      Telemetria do Gateway (Ring Buffer de 200 requisições)
                    </Text>
                    <HStack gap={2}>
                      <Button
                        size="sm"
                        variant="secondary"
                        label="Refresh"
                        icon={<RefreshCw className="w-3.5 h-3.5" />}
                        onClick={loadAll}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        label="Clear"
                        onClick={async () => {
                          await ptySocket.clearLLMUsage();
                          await loadAll();
                        }}
                      />
                    </HStack>
                  </HStack>

                  <HStack gap={2} wrap="wrap">
                    <VStack gap={0} padding={2} className="rounded-xl border border-border bg-surface flex-1 min-w-32">
                      <Text size="xsm" type="supporting" color="secondary">
                        Requisições
                      </Text>
                      <Text size="lg" weight="semibold" hasTabularNumbers>
                        {usage.stats.totalRequests}
                      </Text>
                    </VStack>
                    <VStack gap={0} padding={2} className="rounded-xl border border-border bg-surface flex-1 min-w-32">
                      <Text size="xsm" type="supporting" color="secondary">
                        Failover Rate
                      </Text>
                      <Text size="lg" weight="semibold" hasTabularNumbers>
                        {`${usage.stats.failoverRate}% (${usage.stats.failoverCount})`}
                      </Text>
                    </VStack>
                    <VStack gap={0} padding={2} className="rounded-xl border border-border bg-surface flex-1 min-w-32">
                      <Text size="xsm" type="supporting" color="secondary">
                        Latência Média
                      </Text>
                      <Text size="lg" weight="semibold" hasTabularNumbers>
                        {`${usage.stats.avgLatencyMs} ms`}
                      </Text>
                    </VStack>
                    <VStack gap={0} padding={2} className="rounded-xl border border-border bg-surface flex-1 min-w-32">
                      <Text size="xsm" type="supporting" color="secondary">
                        Total Tokens
                      </Text>
                      <Text size="lg" weight="semibold" hasTabularNumbers>
                        {usage.stats.totalTokens}
                      </Text>
                    </VStack>
                    <VStack gap={0} padding={2} className="rounded-xl border border-border bg-surface flex-1 min-w-32">
                      <Text size="xsm" type="supporting" color="secondary">
                        Tokens de Cache
                      </Text>
                      <Text size="lg" weight="semibold" hasTabularNumbers>
                        {`${usage.stats.cacheReadTokens ?? 0} / ${usage.stats.cacheCreationTokens ?? 0}`}
                      </Text>
                      <Text size="xsm" type="supporting" color="secondary">
                        leitura / criação
                      </Text>
                    </VStack>
                    <VStack gap={0} padding={2} className="rounded-xl border border-border bg-surface flex-1 min-w-32">
                      <Text size="xsm" type="supporting" color="secondary">
                        Segredos Mascarados
                      </Text>
                      <Text size="lg" weight="semibold" hasTabularNumbers>
                        {usage.stats.totalMaskedSecrets}
                      </Text>
                    </VStack>
                  </HStack>

                  <VStack gap={0} isScrollable height={300} className="rounded-xl border border-border">
                    {usage.entries.length > 0 ? (
                      <List density="compact" hasDividers>
                        {usage.entries.map((entry) => (
                          <ListItem
                            key={entry.id}
                            startContent={
                              <StatusDot
                                variant={entry.status >= 400 || entry.status === 0 ? 'error' : 'success'}
                                label={`HTTP ${entry.status}`}
                              />
                            }
                            label={
                              <HStack gap={1.5} vAlign="center" wrap="wrap">
                                <Token size="sm" color="blue" label={`card:${entry.sessionId}`} />
                                <Text size="sm" weight="medium">
                                  {`${entry.route || entry.requestedModel} → ${entry.providerName} (${entry.model})`}
                                </Text>
                                {entry.failover && (
                                  <Token size="sm" color="orange" label="FAILOVER" />
                                )}
                                {entry.maskedSecrets > 0 && (
                                  <Token
                                    size="sm"
                                    color="purple"
                                    label={`${entry.maskedSecrets} masked`}
                                  />
                                )}
                              </HStack>
                            }
                            description={
                              <Text size="xsm" type="supporting" color="secondary">
                                {`${new Date(entry.timestamp).toLocaleTimeString()} · ${entry.protocol} · ${entry.latencyMs}ms · ${entry.totalTokens} tokens${entry.cacheReadTokens || entry.cacheCreationTokens ? ` (cache: ${entry.cacheReadTokens ?? 0} lidos, ${entry.cacheCreationTokens ?? 0} criados)` : ''}`}
                              </Text>
                            }
                            endContent={
                              <Token
                                size="sm"
                                color={entry.status >= 400 || entry.status === 0 ? 'red' : 'green'}
                                label={`HTTP ${entry.status}`}
                              />
                            }
                          />
                        ))}
                      </List>
                    ) : (
                      <EmptyState
                        isCompact
                        icon={<Activity className="w-5 h-5" />}
                        title="Nenhuma requisição registrada ainda"
                        description="Execute chamadas via gateway (/v1/chat/completions, /v1/messages, /v1beta/models/) a partir de um card de terminal."
                      />
                    )}
                  </VStack>

                  <Divider />
                  <BudgetSection budget={usage.budget} onSaved={loadAll} />
                </VStack>
              )}

              {activeTab === 'masking' && (
                <VStack gap={3}>
                  <VStack gap={3} padding={3} className="rounded-xl border border-border bg-surface">
                    <HStack hAlign="between" vAlign="center">
                      <HStack gap={2} vAlign="center">
                        <Shield className="w-5 h-5 text-accent" />
                        <VStack gap={0}>
                          <Text size="sm" weight="semibold">
                            Privacy / Secret Masking Bidirecional
                          </Text>
                          <Text size="xsm" type="supporting" color="secondary">
                            Substitui chaves e segredos por placeholders __CANVAS_SECRET_N__ antes do envio e restaura na volta (incluindo SSE partido).
                          </Text>
                        </VStack>
                      </HStack>
                      <Token
                        size="sm"
                        color="purple"
                        label={`${masking.maskedSecretsTotal || 0} segredos protegidos`}
                      />
                    </HStack>

                    <Divider />

                    <Switch
                      label="Ativar Privacy Masking no Gateway"
                      description="Desativado por padrão; quando ativo, intercepta payloads antes de enviar a provedores externos"
                      value={masking.enabled}
                      onChange={(val) => setMasking((m) => ({ ...m, enabled: val }))}
                      labelSpacing="spread"
                      width="100%"
                    />

                    <Switch
                      label="Proteger automaticamente segredos de .env / .env.local do workspace"
                      description="Lê variáveis não-triviais dos arquivos .env sem enviá-las a APIs externas"
                      value={masking.protectEnv}
                      onChange={(val) => setMasking((m) => ({ ...m, protectEnv: val }))}
                      labelSpacing="spread"
                      width="100%"
                    />

                    <HStack gap={2} vAlign="center">
                      <Token
                        size="sm"
                        color="blue"
                        icon={<CheckCircle2 className="w-3 h-3" />}
                        label={`${masking.detectedEnvCount || 0} valores em .env protegidos`}
                      />
                      <Token
                        size="sm"
                        color="default"
                        label="Detectores nativos: sk-, sk-ant-, AIza, ghp_, github_pat_, xoxb-, JWT"
                      />
                    </HStack>

                    <TextInput
                      label="Tamanho mínimo para segredos do .env"
                      description="Evita falsos positivos com flags curtas (padrão: 8 caracteres)"
                      value={minSecretLengthText}
                      onChange={setMinSecretLengthText}
                    />

                    <TextArea
                      label="Padrões Regex Extras (1 por linha)"
                      description="Expressões regulares adicionais que devem ser mascaradas antes de sair do localhost"
                      placeholder="CUSTOM_INTERNAL_[A-Z0-9]{12}"
                      rows={3}
                      value={extraPatternsText}
                      onChange={setExtraPatternsText}
                    />

                    <HStack hAlign="end">
                      <Button
                        size="sm"
                        variant="primary"
                        label="Salvar Configurações de Privacy Masking"
                        isDisabled={isBusy}
                        onClick={handleSaveMasking}
                      />
                    </HStack>
                  </VStack>
                </VStack>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack hAlign="between" vAlign="center" width="100%">
              <Text size="xsm" type="supporting" color="secondary">
                Configuração atômica salva em .canvas-infinity-llm.json (ignorado pelo Git)
              </Text>
              <HStack gap={2}>
                <Token
                  size="sm"
                  color="default"
                  label={`${providers.length} provedores · ${routes.length} rotas`}
                />
                <Button size="sm" variant="secondary" label="Fechar" onClick={() => setOpen(false)} />
              </HStack>
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
};
