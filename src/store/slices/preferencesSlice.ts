import { ptySocket } from '../../services/ptySocket';
import { persistSoon } from '../persistence';
import { DEFAULT_WEB_CHAT_PRESETS } from '../helpers';
import type { Slice, PreferencesSlice } from '../types';

export const createPreferencesSlice: Slice<PreferencesSlice> = (set, get) => {
  const schedulePersist = () => persistSoon(get);

  return {
    themeSlug: 'neutral',
    colorMode: 'dark',
    webChatPresets: DEFAULT_WEB_CHAT_PRESETS,
    isInspectorOpen: false,
    isCommandPaletteOpen: false,
    isFolderBrowserOpen: false,
    isNewAgentModalOpen: false,
    isLLMControlOpen: false,

    llmProviders: [],
    llmRoutes: [],
    llmDefaultRoute: '',
    llmMasking: {
      enabled: false,
      protectEnv: true,
      extraPatterns: [],
      minSecretLength: 8,
      detectedEnvCount: 0,
      maskedSecretsTotal: 0,
    },
    setThemeSlug: (themeSlug) => {
      set({
        themeSlug,
        colorMode: themeSlug === 'gothic' ? 'dark' : get().colorMode,
      });
      schedulePersist();
    },

    setColorMode: (colorMode) => {
      set({ colorMode });
      schedulePersist();
    },

    setInspectorOpen: (isInspectorOpen) => set({ isInspectorOpen }),
    setCommandPaletteOpen: (isCommandPaletteOpen) => set({ isCommandPaletteOpen }),
    setFolderBrowserOpen: (isFolderBrowserOpen) => set({ isFolderBrowserOpen }),
    setNewAgentModalOpen: (isNewAgentModalOpen) => set({ isNewAgentModalOpen }),
    setLLMControlOpen: (isLLMControlOpen) => set({ isLLMControlOpen }),

    refreshLLMConfig: async () => {
      const [provRes, routeRes, maskRes] = await Promise.allSettled([
        ptySocket.listLLMProviders(),
        ptySocket.listLLMRoutes(),
        ptySocket.getLLMMasking(),
      ]);
      set((state) => ({
        llmProviders: provRes.status === 'fulfilled' ? provRes.value : state.llmProviders,
        llmRoutes: routeRes.status === 'fulfilled' ? routeRes.value.routes || [] : state.llmRoutes,
        llmDefaultRoute:
          routeRes.status === 'fulfilled' ? routeRes.value.defaultRoute || '' : state.llmDefaultRoute,
        llmMasking: maskRes.status === 'fulfilled' ? maskRes.value : state.llmMasking,
      }));
    },

    setNodeLLMRoute: (id, llmRoute) => {
      const normalized = llmRoute.trim();
      get().updateNodeData(id, { llmRoute: normalized || undefined });
      ptySocket.setSessionLLMRoute(id, normalized);
    },

    addWebChatPreset: (label, url) => {
      const cleanLabel = label.trim();
      const cleanUrl = url.trim();
      if (!cleanLabel || !cleanUrl) return;
      const s = get();
      const exists = s.webChatPresets.some(
        (p) => p.url.replace(/\/+$/, '').toLowerCase() === cleanUrl.replace(/\/+$/, '').toLowerCase()
      );
      if (exists) return;
      const next = [
        ...s.webChatPresets,
        { id: `chat_${Date.now()}`, label: cleanLabel, url: cleanUrl },
      ];
      set({ webChatPresets: next });
      schedulePersist();
    },

    removeWebChatPreset: (id) => {
      const s = get();
      const next = s.webChatPresets.filter((p) => p.id !== id);
      set({ webChatPresets: next.length > 0 ? next : DEFAULT_WEB_CHAT_PRESETS });
      schedulePersist();
    },
  };
};
