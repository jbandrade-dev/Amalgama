// HTTP calls for agent-side features: MCP/ACP, browser bridge, isolation,
// session ledger, vault and git guard.

import type {
  ACPAdapterInfo,
  ACPSessionSnapshot,
  AgentBrowserStatus,
  BrowserActionResult,
  GitGuardConfig,
  GitGuardDecision,
  GitGuardGrant,
  IsolationProfile,
  IsolationRuntimeInfo,
  MCPConfigInfo,
  OpenBaoConfig,
  OpenBaoTestResult,
  SessionCheckpoint,
  SessionRecord,
} from '../../types';
import type { AuthedFetch } from './httpApi';

export function createAgentApi(authedFetch: AuthedFetch) {
  return {
    async getMCPConfig(): Promise<MCPConfigInfo> {
      return authedFetch<MCPConfigInfo>('/api/mcp/config');
    },

    async listACPAdapters(): Promise<{ adapters: ACPAdapterInfo[] }> {
      return authedFetch<{ adapters: ACPAdapterInfo[] }>('/api/acp/adapters');
    },

    async listACPSessions(): Promise<{ sessions: ACPSessionSnapshot[] }> {
      return authedFetch<{ sessions: ACPSessionSnapshot[] }>('/api/acp/sessions');
    },

    async startACPSession(payload: {
      adapterId?: string;
      command?: string;
      args?: string[];
      cwd?: string;
      attachCanvasMcp?: boolean;
    }): Promise<{ session: ACPSessionSnapshot }> {
      return authedFetch<{ session: ACPSessionSnapshot }>('/api/acp/sessions', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },

    async promptACPSession(
      id: string,
      prompt: string
    ): Promise<{ ok: boolean; session: ACPSessionSnapshot }> {
      return authedFetch<{ ok: boolean; session: ACPSessionSnapshot }>(
        `/api/acp/sessions/${encodeURIComponent(id)}/prompt`,
        {
          method: 'POST',
          body: JSON.stringify({ prompt }),
        }
      );
    },

    async cancelACPSession(id: string): Promise<{ ok: boolean }> {
      return authedFetch<{ ok: boolean }>(
        `/api/acp/sessions/${encodeURIComponent(id)}/cancel`,
        { method: 'POST', body: '{}' }
      );
    },

    async respondACPPermission(
      id: string,
      permissionId: string,
      optionId: string,
      approved: boolean
    ): Promise<{ ok: boolean; reason?: string }> {
      return authedFetch<{ ok: boolean; reason?: string }>(
        `/api/acp/sessions/${encodeURIComponent(id)}/permission`,
        {
          method: 'POST',
          body: JSON.stringify({ permissionId, optionId, approved }),
        }
      );
    },

    async closeACPSession(id: string): Promise<{ ok: boolean }> {
      return authedFetch<{ ok: boolean }>(
        `/api/acp/sessions/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
    },

    async getAgentBrowserStatus(): Promise<AgentBrowserStatus> {
      return authedFetch<AgentBrowserStatus>('/api/browser/status');
    },

    async runAgentBrowserAction(payload: {
      mode?: string;
      action: string;
      nodeId?: string;
      url?: string;
      ref?: string;
      value?: string;
    }): Promise<BrowserActionResult> {
      return authedFetch<BrowserActionResult>('/api/browser/action', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },

    async listIsolationRuntimes(): Promise<{ runtimes: IsolationRuntimeInfo[] }> {
      return authedFetch<{ runtimes: IsolationRuntimeInfo[] }>('/api/isolation/runtimes');
    },

    async listIsolationProfiles(): Promise<{ profiles: IsolationProfile[] }> {
      return authedFetch<{ profiles: IsolationProfile[] }>('/api/isolation/profiles');
    },

    async saveIsolationProfile(
      profile: Partial<IsolationProfile>
    ): Promise<{ profile: IsolationProfile }> {
      return authedFetch<{ profile: IsolationProfile }>('/api/isolation/profiles', {
        method: 'POST',
        body: JSON.stringify(profile),
      });
    },

    async deleteIsolationProfile(id: string): Promise<{ ok: boolean }> {
      return authedFetch<{ ok: boolean }>(
        `/api/isolation/profiles?id=${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
    },

    async listSessionLedger(): Promise<{ records: SessionRecord[] }> {
      return authedFetch<{ records: SessionRecord[] }>('/api/sessions/ledger');
    },

    async createSessionCheckpoint(payload: {
      recordId?: string;
      sourceSessionId?: string;
      title?: string;
      kind?: string;
      cwd?: string;
      label: string;
      summary?: string;
      lastLines?: string[];
      isolationProfileId?: string;
      llmRoute?: string;
    }): Promise<{ record: SessionRecord; checkpoint: SessionCheckpoint }> {
      return authedFetch<{ record: SessionRecord; checkpoint: SessionCheckpoint }>(
        '/api/sessions/ledger/checkpoint',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );
    },

    async forkSessionRecord(
      recordId: string,
      payload: {
        checkpointId?: string;
        title?: string;
        createWorktree?: boolean;
        branchName?: string;
      }
    ): Promise<{ record: SessionRecord }> {
      return authedFetch<{ record: SessionRecord }>(
        `/api/sessions/ledger/${encodeURIComponent(recordId)}/fork`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );
    },

    async deleteSessionRecord(id: string): Promise<{ ok: boolean }> {
      return authedFetch<{ ok: boolean }>(
        `/api/sessions/ledger/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
    },

    async getVaultConfig(): Promise<OpenBaoConfig> {
      return authedFetch<OpenBaoConfig>('/api/vault/config');
    },

    async saveVaultConfig(cfg: Partial<OpenBaoConfig>): Promise<OpenBaoConfig> {
      return authedFetch<OpenBaoConfig>('/api/vault/config', {
        method: 'PUT',
        body: JSON.stringify(cfg),
      });
    },

    async testVaultConnection(cfg?: Partial<OpenBaoConfig>): Promise<OpenBaoTestResult> {
      return authedFetch<OpenBaoTestResult>('/api/vault/test', {
        method: 'POST',
        body: cfg ? JSON.stringify(cfg) : '{}',
      });
    },

    async getGitGuardConfig(): Promise<GitGuardConfig> {
      return authedFetch<GitGuardConfig>('/api/git/guard');
    },

    async saveGitGuardConfig(cfg: Partial<GitGuardConfig>): Promise<GitGuardConfig> {
      return authedFetch<GitGuardConfig>('/api/git/guard', {
        method: 'PUT',
        body: JSON.stringify(cfg),
      });
    },

    async evaluateGitGuard(payload: {
      remote?: string;
      branch: string;
      forcePush?: boolean;
      diffSample?: string;
    }): Promise<GitGuardDecision> {
      return authedFetch<GitGuardDecision>('/api/git/guard/evaluate', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },

    async approveGitGuardGrant(
      branch: string,
      reason?: string,
      ttlSec: number = 300
    ): Promise<{ grant: GitGuardGrant }> {
      return authedFetch<{ grant: GitGuardGrant }>('/api/git/guard/approve', {
        method: 'POST',
        body: JSON.stringify({ branch, reason: reason || '', ttlSec }),
      });
    },

    async installGitGuardHook(
      force: boolean = false,
      repoDir?: string
    ): Promise<{ ok: boolean; hookPath: string }> {
      return authedFetch<{ ok: boolean; hookPath: string }>('/api/git/guard/install-hook', {
        method: 'POST',
        body: JSON.stringify({ force, ...(repoDir ? { repoDir } : {}) }),
      });
    },
  };
}

export type AgentApi = ReturnType<typeof createAgentApi>;
