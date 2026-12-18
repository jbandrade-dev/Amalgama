#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SECRET_DETECTORS = [
  { name: 'anthropic_key', re: /sk-ant-[A-Za-z0-9_-]{12,}/ },
  { name: 'openai_key', re: /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'google_api_key', re: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: 'github_token', re: /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: 'openbao_token', re: /hvs\.[A-Za-z0-9_-]{10,}/ },
  { name: 'private_key_header', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

export function isBranchProtected(branch, patterns = []) {
  const b = String(branch || '').trim();
  if (!b) return false;
  for (const rawPat of patterns) {
    const p = String(rawPat || '').trim();
    if (!p) continue;
    if (p.endsWith('/*')) {
      const prefix = p.slice(0, -1);
      if (b.startsWith(prefix)) return true;
    } else if (b === p) {
      return true;
    }
  }
  return false;
}

export function detectSecretRule(diffSample = '') {
  const sample = String(diffSample || '');
  if (!sample.trim()) return '';
  for (const det of SECRET_DETECTORS) {
    if (det.re.test(sample)) {
      return det.name;
    }
  }
  return '';
}

export function evaluateGitPushPolicy(config, req, nowMs = Date.now()) {
  const cfg = {
    enabled: true,
    protectedBranches: ['main', 'master', 'production', 'release/*'],
    blockForcePush: true,
    blockSecretPatterns: true,
    grants: [],
    auditLog: [],
    ...(config || {}),
  };

  const branch = String(req?.branch || '').trim();
  const forcePush = Boolean(req?.forcePush);
  const diffSample = String(req?.diffSample || '');

  if (!cfg.enabled) {
    return {
      allowed: true,
      rule: 'disabled',
      reason: 'GitProxy policy disabled',
      updatedConfig: cfg,
    };
  }

  if (cfg.blockSecretPatterns) {
    const secretRule = detectSecretRule(diffSample);
    if (secretRule) {
      return {
        allowed: false,
        rule: `secret_leak_blocked:${secretRule}`,
        reason: `Blocked potential secret leak (${secretRule}) before git push`,
        updatedConfig: cfg,
      };
    }
  }

  if (cfg.blockForcePush && forcePush) {
    return {
      allowed: false,
      rule: 'force_push_blocked',
      reason: `Force push blocked on branch "${branch}" by GitProxy policy`,
      updatedConfig: cfg,
    };
  }

  if (isBranchProtected(branch, cfg.protectedBranches)) {
    const nextGrants = (cfg.grants || []).map((g) => ({ ...g }));
    const idx = nextGrants.findIndex(
      (g) => !g.used && g.expiresAt > nowMs && (g.branch === '*' || g.branch === branch)
    );
    if (idx >= 0) {
      nextGrants[idx].used = true;
      return {
        allowed: true,
        rule: 'grant_consumed',
        reason: `Single-use operator grant consumed for protected branch "${branch}"`,
        grantId: nextGrants[idx].id,
        updatedConfig: { ...cfg, grants: nextGrants },
      };
    }
    return {
      allowed: false,
      rule: 'protected_branch_blocked',
      reason: `Direct push to protected branch "${branch}" requires an operator approval grant`,
      updatedConfig: cfg,
    };
  }

  return {
    allowed: true,
    rule: 'allow',
    reason: 'Push allowed by GitProxy policy',
    updatedConfig: cfg,
  };
}

function runCLI() {
  const args = process.argv.slice(2);
  let configPath = path.join(process.cwd(), '.canvas-infinity-gitguard.json');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1]) {
      configPath = args[i + 1];
      i++;
    }
  }

  let cfg = {};
  if (fs.existsSync(configPath)) {
    try {
      cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      cfg = {};
    }
  }

  const stdinText = fs.readFileSync(0, 'utf8').trim();
  const lines = stdinText ? stdinText.split(/\r?\n/) : [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, remoteRef] = parts;
    const branch = String(remoteRef || localRef || '').replace(/^refs\/heads\//, '');
    let diffSample = '';
    if (localSha && !/^0+$/.test(localSha)) {
      try {
        diffSample = execFileSync('git', ['show', '--format=', '--unified=0', localSha], {
          encoding: 'utf8',
          maxBuffer: 512 * 1024,
        });
      } catch {
        diffSample = '';
      }
    }

    const decision = evaluateGitPushPolicy(cfg, { branch, forcePush: false, diffSample });
    cfg = decision.updatedConfig || cfg;
    if (!decision.allowed) {
      console.error(`[Canvas GitProxy] ${decision.reason} (${decision.rule})`);
      process.exit(1);
    }
  }

  if (fs.existsSync(configPath)) {
    try {
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    } catch {
      // ignore non-fatal persistence update inside hook
    }
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isDirectRun) {
  runCLI();
}
