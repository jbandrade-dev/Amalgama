// HTTP calls to the engine (REST). Each factory takes a context that provides
// the session token, so the module has no socket state of its own beyond the
// board-save suspension flag used by import.

import type {
  BrowseResponse,
  DesktopWindowInfo,
  EngineHealth,
  GitRepoStatus,
  GitWorktreeInfo,
  HooksStatusResponse,
  LLMBudgetConfig,
  LLMDiscoveryResult,
  LLMMaskingConfig,
  LLMProviderConfig,
  LLMRouteConfig,
  LLMTestResult,
  LLMUsageResponse,
  NtfyConfig,
  NtfyTestResult,
  PersistedAppState,
  WorkspaceFilePayload,
  WorktreeCreateOptions,
} from '../../types';
import type { BackupInfo, BackupListResponse, BackupRestoreResult } from './protocol';
import { resolveHttpBase } from './protocol';

export interface HttpApiContext {
  getToken(): string;
  /** Bootstraps when no token is held yet. */
  ensureToken(): Promise<void>;
}

export function createAuthedFetch(ctx: HttpApiContext) {
  return async function authedFetch<T>(path: string, init?: RequestInit): Promise<T> {
    await ctx.ensureToken();
    const base = resolveHttpBase();
    const headers = new Headers(init?.headers || {});
    headers.set('X-Session-Token', ctx.getToken());
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(`${base}${path}`, { ...init, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Request failed (${res.status})`);
    }
    return data as T;
  };
}

export type AuthedFetch = ReturnType<typeof createAuthedFetch>;

export function createHttpApi(ctx: HttpApiContext, authedFetch: AuthedFetch) {
  // Autosave would write the old boards over an import: suspended until reload.
  let boardSavesSuspended = false;

  return {
    async fetchHealth(): Promise<EngineHealth> {
      const base = resolveHttpBase();
      const res = await fetch(`${base}/api/health`);
      return (await res.json()) as EngineHealth;
    },

    async browseDirectory(dirPath?: string): Promise<BrowseResponse> {
      const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      return authedFetch<BrowseResponse>(`/api/fs/browse${qs}`);
    },

    async fetchGitStatus(dirPath: string): Promise<GitRepoStatus> {
      return authedFetch<GitRepoStatus>(`/api/git/status?path=${encodeURIComponent(dirPath)}`);
    },

    async createWorktree(
      repoPath: string,
      branch: string,
      options?: WorktreeCreateOptions
    ): Promise<GitWorktreeInfo> {
      return authedFetch<GitWorktreeInfo>('/api/git/worktrees', {
        method: 'POST',
        body: JSON.stringify({
          repoPath,
          branch,
          copyEnvFiles: options?.copyEnvFiles ?? false,
          runSetupHook: options?.runSetupHook ?? false,
          setupCommand: options?.setupCommand || undefined,
        }),
      });
    },

    async removeWorktree(repoPath: string, targetPath: string): Promise<void> {
      await authedFetch('/api/git/worktrees', {
        method: 'DELETE',
        body: JSON.stringify({ repoPath, targetPath }),
      });
    },

    async saveBoardsState(state: PersistedAppState): Promise<void> {
      if (boardSavesSuspended) return;
      await authedFetch('/api/boards', {
        method: 'PUT',
        body: JSON.stringify(state),
      });
    },

    async fetchHooksStatus(): Promise<HooksStatusResponse> {
      return authedFetch<HooksStatusResponse>('/api/hooks/status');
    },

    async installAgentHook(agent: string): Promise<HooksStatusResponse> {
      return authedFetch<HooksStatusResponse>('/api/hooks/install', {
        method: 'POST',
        body: JSON.stringify({ agent }),
      });
    },

    async listDesktopWindows(): Promise<DesktopWindowInfo[]> {
      const res = await authedFetch<{ windows: DesktopWindowInfo[] }>('/api/windows');
      return res.windows || [];
    },

    async fetchWindowThumbnail(
      hwnd: string
    ): Promise<{ blob: Blob | null; minimized: boolean; notFound?: boolean }> {
      await ctx.ensureToken();
      const base = resolveHttpBase();
      const res = await fetch(`${base}/api/windows/${encodeURIComponent(hwnd)}/thumbnail`, {
        headers: { 'X-Session-Token': ctx.getToken() },
        cache: 'no-store',
      });
      if (res.status === 204) {
        return { blob: null, minimized: true };
      }
      if (res.status === 404) {
        return { blob: null, minimized: false, notFound: true };
      }
      if (!res.ok) {
        throw new Error(`Thumbnail capture failed (${res.status})`);
      }
      const blob = await res.blob();
      return { blob, minimized: false };
    },

    async focusDesktopWindow(hwnd: string): Promise<void> {
      await authedFetch(`/api/windows/${encodeURIComponent(hwnd)}/focus`, {
        method: 'POST',
      });
    },

    async listLLMProviders(): Promise<LLMProviderConfig[]> {
      const res = await authedFetch<{ providers: LLMProviderConfig[] }>('/api/llm/providers');
      return res.providers || [];
    },

    async saveLLMProvider(
      provider: Partial<LLMProviderConfig>,
      isCreate: boolean = false
    ): Promise<LLMProviderConfig> {
      const method = isCreate ? 'POST' : 'PUT';
      const endpoint =
        isCreate || !provider.id
          ? '/api/llm/providers'
          : `/api/llm/providers/${encodeURIComponent(provider.id)}`;
      const res = await authedFetch<{ provider: LLMProviderConfig }>(endpoint, {
        method,
        body: JSON.stringify(provider),
      });
      return res.provider;
    },

    async deleteLLMProvider(id: string): Promise<void> {
      await authedFetch(`/api/llm/providers/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },

    async testLLMProvider(provider: Partial<LLMProviderConfig>): Promise<LLMTestResult> {
      return authedFetch<LLMTestResult>('/api/llm/providers/test', {
        method: 'POST',
        body: JSON.stringify(provider),
      });
    },

    async listLLMRoutes(): Promise<{ defaultRoute: string; routes: LLMRouteConfig[] }> {
      return authedFetch<{ defaultRoute: string; routes: LLMRouteConfig[] }>('/api/llm/routes');
    },

    async saveLLMRoute(
      route: Partial<LLMRouteConfig>,
      isCreate: boolean = false
    ): Promise<{ route: LLMRouteConfig; defaultRoute: string }> {
      const method = isCreate ? 'POST' : 'PUT';
      const endpoint =
        isCreate || !route.id
          ? '/api/llm/routes'
          : `/api/llm/routes/${encodeURIComponent(route.id)}`;
      return authedFetch<{ route: LLMRouteConfig; defaultRoute: string }>(endpoint, {
        method,
        body: JSON.stringify(route),
      });
    },

    async setDefaultLLMRoute(defaultRoute: string): Promise<{ defaultRoute: string }> {
      return authedFetch<{ defaultRoute: string }>('/api/llm/routes/default', {
        method: 'PUT',
        body: JSON.stringify({ action: 'setDefault', defaultRoute }),
      });
    },

    async deleteLLMRoute(id: string): Promise<void> {
      await authedFetch(`/api/llm/routes/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },

    async discoverLocalLLMs(): Promise<LLMDiscoveryResult> {
      return authedFetch<LLMDiscoveryResult>('/api/llm/discover');
    },

    async getLLMMasking(): Promise<LLMMaskingConfig> {
      return authedFetch<LLMMaskingConfig>('/api/llm/masking');
    },

    async updateLLMMasking(masking: Partial<LLMMaskingConfig>): Promise<LLMMaskingConfig> {
      return authedFetch<LLMMaskingConfig>('/api/llm/masking', {
        method: 'PUT',
        body: JSON.stringify(masking),
      });
    },

    async getLLMBudget(): Promise<LLMBudgetConfig> {
      return authedFetch<LLMBudgetConfig>('/api/llm/budget');
    },

    async updateLLMBudget(budget: Partial<LLMBudgetConfig>): Promise<LLMBudgetConfig> {
      return authedFetch<LLMBudgetConfig>('/api/llm/budget', {
        method: 'PUT',
        body: JSON.stringify(budget),
      });
    },

    async listBackups(): Promise<BackupListResponse> {
      return authedFetch<BackupListResponse>('/api/backups');
    },

    async createBackup(): Promise<{ backup: BackupInfo }> {
      return authedFetch<{ backup: BackupInfo }>('/api/backups', { method: 'POST' });
    },

    async restoreBackup(name: string): Promise<BackupRestoreResult> {
      return authedFetch<BackupRestoreResult>('/api/backups/restore', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
    },

    async exportBoards(): Promise<{ blob: Blob; filename: string }> {
      await ctx.ensureToken();
      const headers = new Headers();
      headers.set('X-Session-Token', ctx.getToken());
      const res = await fetch(`${resolveHttpBase()}/api/boards/export`, { headers });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error || `Request failed (${res.status})`);
      }
      const disposition = res.headers.get('Content-Disposition') || '';
      const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
      let filename = 'canvas-boards.json';
      if (match?.[1]) {
        try {
          filename = decodeURIComponent(match[1]);
        } catch {
          filename = match[1];
        }
      }
      return { blob: await res.blob(), filename };
    },

    async cancelRestore(): Promise<{ ok: boolean; cancelled: boolean }> {
      return authedFetch<{ ok: boolean; cancelled: boolean }>('/api/backups/restore', {
        method: 'DELETE',
      });
    },

    async importBoards(jsonText: string): Promise<{ ok: boolean }> {
      // Autosave would write the old boards over the import: stop it until reload.
      boardSavesSuspended = true;
      try {
        return await authedFetch<{ ok: boolean }>('/api/boards/import', {
          method: 'POST',
          body: jsonText,
        });
      } catch (err) {
        boardSavesSuspended = false;
        throw err;
      }
    },

    async getLLMUsage(): Promise<LLMUsageResponse> {
      return authedFetch<LLMUsageResponse>('/api/llm/usage');
    },

    async clearLLMUsage(): Promise<void> {
      await authedFetch('/api/llm/usage', { method: 'DELETE' });
    },

    async getNtfyConfig(): Promise<NtfyConfig> {
      return authedFetch<NtfyConfig>('/api/alerts/ntfy');
    },

    async saveNtfyConfig(cfg: Partial<NtfyConfig>): Promise<NtfyConfig> {
      return authedFetch<NtfyConfig>('/api/alerts/ntfy', {
        method: 'PUT',
        body: JSON.stringify(cfg),
      });
    },

    async testNtfyAlert(cfg?: Partial<NtfyConfig>): Promise<NtfyTestResult> {
      return authedFetch<NtfyTestResult>('/api/alerts/ntfy/test', {
        method: 'POST',
        body: cfg ? JSON.stringify(cfg) : '{}',
      });
    },

    async readWorkspaceFile(path: string): Promise<WorkspaceFilePayload> {
      return authedFetch<WorkspaceFilePayload>(
        `/api/fs/file?path=${encodeURIComponent(path)}`
      );
    },

    async writeWorkspaceFile(path: string, content: string): Promise<WorkspaceFilePayload> {
      return authedFetch<WorkspaceFilePayload>('/api/fs/file', {
        method: 'PUT',
        body: JSON.stringify({ path, content }),
      });
    },

  };
}

export type HttpApi = ReturnType<typeof createHttpApi>;
