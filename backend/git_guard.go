package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const gitGuardConfigFilename = ".canvas-infinity-gitguard.json"

type GitGuardGrant struct {
	ID        string `json:"id"`
	Branch    string `json:"branch"`
	Reason    string `json:"reason"`
	ExpiresAt int64  `json:"expiresAt"`
	Used      bool   `json:"used"`
}

type GitGuardAuditEntry struct {
	ID        string `json:"id"`
	Ts        int64  `json:"ts"`
	Branch    string `json:"branch"`
	ForcePush bool   `json:"forcePush"`
	Allowed   bool   `json:"allowed"`
	Reason    string `json:"reason"`
	Rule      string `json:"rule"`
}

type GitGuardConfig struct {
	Enabled             bool                 `json:"enabled"`
	ProtectedBranches   []string             `json:"protectedBranches"`
	BlockForcePush      bool                 `json:"blockForcePush"`
	BlockSecretPatterns bool                 `json:"blockSecretPatterns"`
	Grants              []GitGuardGrant      `json:"grants"`
	AuditLog            []GitGuardAuditEntry `json:"auditLog"`
	HookInstalled       bool                 `json:"hookInstalled"`
}

type GitPushEvalRequest struct {
	Remote     string `json:"remote,omitempty"`
	Branch     string `json:"branch"`
	ForcePush  bool   `json:"forcePush"`
	DiffSample string `json:"diffSample,omitempty"`
}

type GitGuardDecision struct {
	Allowed bool   `json:"allowed"`
	Rule    string `json:"rule"`
	Reason  string `json:"reason"`
	GrantID string `json:"grantId,omitempty"`
}

var gitGuardSecretDetectors = []struct {
	name string
	re   *regexp.Regexp
}{
	{name: "anthropic_key", re: regexp.MustCompile(`sk-ant-[A-Za-z0-9_-]{12,}`)},
	{name: "openai_key", re: regexp.MustCompile(`sk-(?:proj-)?[A-Za-z0-9_-]{20,}`)},
	{name: "google_api_key", re: regexp.MustCompile(`AIza[0-9A-Za-z_-]{20,}`)},
	{name: "github_token", re: regexp.MustCompile(`(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})`)},
	{name: "openbao_token", re: regexp.MustCompile(`hvs\.[A-Za-z0-9_-]{10,}`)},
	{name: "private_key_header", re: regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)},
}

func defaultGitGuardConfig() GitGuardConfig {
	return GitGuardConfig{
		Enabled:             true,
		ProtectedBranches:   []string{"main", "master", "production", "release/*"},
		BlockForcePush:      true,
		BlockSecretPatterns: true,
		Grants:              []GitGuardGrant{},
		AuditLog:            []GitGuardAuditEntry{},
	}
}

type GitGuardManager struct {
	mu       sync.Mutex
	rootDir  string
	filePath string
	cfg      GitGuardConfig
}

func NewGitGuardManager(rootDir string) *GitGuardManager {
	return NewGitGuardManagerWithData(rootDir, rootDir)
}

// NewGitGuardManagerWithData keeps project files (git, hooks, scripts) under
// rootDir and the guard config under dataDir.
func NewGitGuardManagerWithData(rootDir, dataDir string) *GitGuardManager {
	cleanRoot := filepath.Clean(rootDir)
	m := &GitGuardManager{
		rootDir:  cleanRoot,
		filePath: filepath.Join(filepath.Clean(dataDir), gitGuardConfigFilename),
		cfg:      defaultGitGuardConfig(),
	}
	m.loadLocked()
	return m
}

func (m *GitGuardManager) loadLocked() {
	raw, _, err := readOrQuarantine(m.filePath)
	if err != nil || raw == nil {
		return
	}
	var loaded GitGuardConfig
	if err := json.Unmarshal(raw, &loaded); err != nil {
		_, _ = quarantineFile(m.filePath)
		return
	}
	m.cfg = loaded
}

func (m *GitGuardManager) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(m.filePath), 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(m.cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeDurable(m.filePath, data)
}

func randomGuardID(prefix string) string {
	buf := make([]byte, 4)
	_, _ = rand.Read(buf)
	return prefix + "_" + hex.EncodeToString(buf)
}

func isBranchProtected(branch string, patterns []string) bool {
	trimmed := strings.TrimSpace(branch)
	if trimmed == "" {
		return false
	}
	for _, pat := range patterns {
		p := strings.TrimSpace(pat)
		if p == "" {
			continue
		}
		if strings.HasSuffix(p, "/*") {
			prefix := strings.TrimSuffix(p, "*")
			if strings.HasPrefix(trimmed, prefix) {
				return true
			}
		} else if trimmed == p {
			return true
		}
	}
	return false
}

func detectSecretRuleName(sample string) string {
	if strings.TrimSpace(sample) == "" {
		return ""
	}
	for _, det := range gitGuardSecretDetectors {
		if det.re.MatchString(sample) {
			return det.name
		}
	}
	return ""
}

func (m *GitGuardManager) isHookInstalled() bool {
	hookPath := filepath.Join(m.rootDir, ".git", "hooks", "pre-push")
	raw, err := os.ReadFile(hookPath)
	if err != nil {
		return false
	}
	return strings.Contains(string(raw), "CANVAS_INFINITY_GIT_GUARD")
}

func (m *GitGuardManager) GetConfig() GitGuardConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := m.cfg
	out.ProtectedBranches = append([]string(nil), m.cfg.ProtectedBranches...)
	out.Grants = append([]GitGuardGrant(nil), m.cfg.Grants...)
	out.AuditLog = append([]GitGuardAuditEntry(nil), m.cfg.AuditLog...)
	out.HookInstalled = m.isHookInstalled()
	return out
}

func (m *GitGuardManager) UpdateConfig(in GitGuardConfig) (GitGuardConfig, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	branches := make([]string, 0, len(in.ProtectedBranches))
	for _, b := range in.ProtectedBranches {
		tb := strings.TrimSpace(b)
		if tb != "" {
			branches = append(branches, tb)
		}
	}
	if len(branches) == 0 {
		branches = []string{"main"}
	}

	m.cfg.Enabled = in.Enabled
	m.cfg.ProtectedBranches = branches
	m.cfg.BlockForcePush = in.BlockForcePush
	m.cfg.BlockSecretPatterns = in.BlockSecretPatterns
	if err := m.saveLocked(); err != nil {
		return GitGuardConfig{}, err
	}
	out := m.cfg
	out.HookInstalled = m.isHookInstalled()
	return out, nil
}

func (m *GitGuardManager) ApproveGrant(branch, reason string, ttlSec int) (GitGuardGrant, error) {
	trimmedBranch := strings.TrimSpace(branch)
	if trimmedBranch == "" {
		trimmedBranch = "main"
	}
	if ttlSec <= 0 {
		ttlSec = 300
	}
	if ttlSec > 3600 {
		ttlSec = 3600
	}
	grant := GitGuardGrant{
		ID:        randomGuardID("grant"),
		Branch:    trimmedBranch,
		Reason:    strings.TrimSpace(reason),
		ExpiresAt: time.Now().Add(time.Duration(ttlSec) * time.Second).UnixMilli(),
		Used:      false,
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	m.cfg.Grants = append([]GitGuardGrant{grant}, m.cfg.Grants...)
	if len(m.cfg.Grants) > 20 {
		m.cfg.Grants = append([]GitGuardGrant(nil), m.cfg.Grants[:20]...)
	}
	if err := m.saveLocked(); err != nil {
		return GitGuardGrant{}, err
	}
	return grant, nil
}

func (m *GitGuardManager) EvaluatePush(req GitPushEvalRequest) GitGuardDecision {
	m.mu.Lock()
	defer m.mu.Unlock()

	now := time.Now().UnixMilli()
	branch := strings.TrimSpace(req.Branch)
	decision := GitGuardDecision{
		Allowed: true,
		Rule:    "allow",
		Reason:  "Push allowed by GitProxy policy",
	}

	if !m.cfg.Enabled {
		decision.Rule = "disabled"
		decision.Reason = "GitProxy policy disabled"
	} else if m.cfg.BlockSecretPatterns {
		if secretRule := detectSecretRuleName(req.DiffSample); secretRule != "" {
			decision = GitGuardDecision{
				Allowed: false,
				Rule:    "secret_leak_blocked:" + secretRule,
				Reason:  fmt.Sprintf("Blocked potential secret leak (%s) before git push", secretRule),
			}
		}
	}

	if decision.Allowed && m.cfg.Enabled && m.cfg.BlockForcePush && req.ForcePush {
		decision = GitGuardDecision{
			Allowed: false,
			Rule:    "force_push_blocked",
			Reason:  fmt.Sprintf("Force push blocked on branch %q by GitProxy policy", branch),
		}
	}

	if decision.Allowed && m.cfg.Enabled && isBranchProtected(branch, m.cfg.ProtectedBranches) {
		grantIdx := -1
		for i := range m.cfg.Grants {
			g := m.cfg.Grants[i]
			if !g.Used && g.ExpiresAt > now && (g.Branch == "*" || g.Branch == branch) {
				grantIdx = i
				break
			}
		}
		if grantIdx >= 0 {
			m.cfg.Grants[grantIdx].Used = true
			decision = GitGuardDecision{
				Allowed: true,
				Rule:    "grant_consumed",
				Reason:  fmt.Sprintf("Single-use operator grant consumed for protected branch %q", branch),
				GrantID: m.cfg.Grants[grantIdx].ID,
			}
		} else {
			decision = GitGuardDecision{
				Allowed: false,
				Rule:    "protected_branch_blocked",
				Reason:  fmt.Sprintf("Direct push to protected branch %q requires an operator approval grant", branch),
			}
		}
	}

	entry := GitGuardAuditEntry{
		ID:        randomGuardID("aud"),
		Ts:        now,
		Branch:    branch,
		ForcePush: req.ForcePush,
		Allowed:   decision.Allowed,
		Reason:    decision.Reason,
		Rule:      decision.Rule,
	}
	m.cfg.AuditLog = append([]GitGuardAuditEntry{entry}, m.cfg.AuditLog...)
	if len(m.cfg.AuditLog) > 50 {
		m.cfg.AuditLog = append([]GitGuardAuditEntry(nil), m.cfg.AuditLog[:50]...)
	}
	_ = m.saveLocked()
	return decision
}

func (m *GitGuardManager) InstallPrePushHook(repoDir string, force bool) (string, error) {
	targetRepo := strings.TrimSpace(repoDir)
	if targetRepo == "" {
		targetRepo = m.rootDir
	}
	gitDir := filepath.Join(filepath.Clean(targetRepo), ".git")
	if st, err := os.Stat(gitDir); err != nil || !st.IsDir() {
		return "", errors.New("target directory is not a Git repository")
	}

	hooksDir := filepath.Join(gitDir, "hooks")
	if err := os.MkdirAll(hooksDir, 0755); err != nil {
		return "", err
	}
	hookPath := filepath.Join(hooksDir, "pre-push")
	if existing, err := os.ReadFile(hookPath); err == nil {
		if !strings.Contains(string(existing), "CANVAS_INFINITY_GIT_GUARD") && !force {
			return "", errors.New("existing custom pre-push hook found; pass force=true to overwrite")
		}
	}

	evalScript := filepath.ToSlash(filepath.Join(m.rootDir, "server", "git-guard-eval.mjs"))
	guardCfg := filepath.ToSlash(m.filePath)
	script := fmt.Sprintf(`#!/bin/sh
# CANVAS_INFINITY_GIT_GUARD
exec node "%s" --config "%s" --remote "$1"
`, evalScript, guardCfg)

	if err := os.WriteFile(hookPath, []byte(script), 0755); err != nil {
		return "", err
	}
	return hookPath, nil
}
