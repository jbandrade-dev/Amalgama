package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

func (s *Server) handleVaultConfig(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.vault.GetRedacted())
	case http.MethodPut, http.MethodPost:
		var req OpenBaoConfig
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		updated, err := s.vault.Update(req)
		if err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		s.audit(r, "vault.config.update", map[string]any{"enabled": req.Enabled, "mappings": len(req.Mappings), "tokenProvided": req.Token != ""})
		writeJSON(w, http.StatusOK, updated)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleVaultTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.limits.vault.Allow() {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many requests; try again in a minute"})
		return
	}
	var override OpenBaoConfig
	body, err := io.ReadAll(io.LimitReader(r.Body, 64*1024))
	if err != nil {
		writeAPIError(w, r, errInvalidInput("read body failed"))
		return
	}
	var ptr *OpenBaoConfig
	if len(strings.TrimSpace(string(body))) > 0 {
		if err := json.Unmarshal(body, &override); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		if override.Address != "" {
			ptr = &override
		}
	}
	res := s.vault.TestConnection(r.Context(), ptr)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleGitGuardConfig(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.gitGuard.GetConfig())
	case http.MethodPut, http.MethodPost:
		var req GitGuardConfig
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		updated, err := s.gitGuard.UpdateConfig(req)
		if err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		s.audit(r, "gitguard.config.update", map[string]any{"enabled": req.Enabled, "protectedBranches": len(req.ProtectedBranches), "blockForcePush": req.BlockForcePush, "blockSecretPatterns": req.BlockSecretPatterns})
		writeJSON(w, http.StatusOK, updated)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleGitGuardEvaluate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req GitPushEvalRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 256*1024)).Decode(&req); err != nil {
		writeAPIError(w, r, decodeError())
		return
	}
	writeJSON(w, http.StatusOK, s.gitGuard.EvaluatePush(req))
}

func (s *Server) handleGitGuardApprove(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Branch string `json:"branch"`
		Reason string `json:"reason"`
		TTLSec int    `json:"ttlSec"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil {
		writeAPIError(w, r, decodeError())
		return
	}
	grant, err := s.gitGuard.ApproveGrant(req.Branch, req.Reason, req.TTLSec)
	if err != nil {
		writeAPIError(w, r, errInvalidInput(err.Error()))
		return
	}
	s.audit(r, "gitguard.approve", map[string]any{"branch": req.Branch, "ttlSec": req.TTLSec})
	writeJSON(w, http.StatusOK, map[string]any{"grant": grant})
}

func (s *Server) handleGitGuardInstallHook(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		RepoDir string `json:"repoDir"`
		Force   bool   `json:"force"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeAPIError(w, r, decodeError())
		return
	}
	hookPath, err := s.gitGuard.InstallPrePushHook(req.RepoDir, req.Force)
	if err != nil {
		writeAPIError(w, r, errInvalidInput(err.Error()))
		return
	}
	s.audit(r, "gitguard.install_hook", map[string]any{"repoDir": req.RepoDir, "force": req.Force})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "hookPath": hookPath})
}
