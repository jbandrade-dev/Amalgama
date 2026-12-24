package main

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

func (s *Server) handleHooksStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, InspectHooksStatus(s.rootDir))
}

func (s *Server) handleHooksInstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Agent string `json:"agent"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
		writeAPIError(w, r, decodeError())
		return
	}
	status, err := InstallAgentHook(s.rootDir, req.Agent)
	if err != nil {
		writeAPIError(w, r, errInvalidInput(err.Error()))
		return
	}
	s.audit(r, "hooks.install", map[string]any{"agent": req.Agent})
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleAgentHookEvent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	agent := strings.TrimPrefix(r.URL.Path, "/api/hooks/")
	agent = strings.Trim(agent, "/")
	if agent == "" {
		writeAPIError(w, r, errInvalidInput("missing agent name"))
		return
	}

	var payload hookEventPayload
	raw, err := io.ReadAll(io.LimitReader(r.Body, hookMaxPayloadBytes))
	if err != nil {
		writeAPIError(w, r, errInvalidInput("read body failed"))
		return
	}
	if len(strings.TrimSpace(string(raw))) > 0 {
		if err := json.Unmarshal(raw, &payload); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
	}

	sessionID := strings.TrimSpace(r.Header.Get("X-Canvas-Session-Id"))
	if sessionID == "" {
		sessionID = strings.TrimSpace(payload.SessionID)
	}
	if sessionID == "" {
		writeAPIError(w, r, errInvalidInput("missing session id"))
		return
	}

	if !s.limits.hooks.Allow(sessionID) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "hook event rate limit exceeded"})
		return
	}

	state, reason, matched := mapHookEventToState(agent, payload)
	if !matched {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ignored": true})
		return
	}

	applied := s.sessions.ApplyHookEvent(sessionID, agent, state, reason)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"applied": applied,
		"state":   state,
		"reason":  reason,
	})
}

func (s *Server) handleNtfyConfig(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.ntfy.GetRedacted())
	case http.MethodPut, http.MethodPost:
		var req NtfyConfig
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		saved, err := s.ntfy.Update(req)
		if err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, saved)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleNtfyTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.limits.ntfy.Allow() {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many requests; try again in a minute"})
		return
	}
	var override NtfyConfig
	raw, err := io.ReadAll(io.LimitReader(r.Body, 8192))
	if err != nil {
		writeAPIError(w, r, errInvalidInput("read body failed"))
		return
	}
	var ptr *NtfyConfig
	if len(strings.TrimSpace(string(raw))) > 0 {
		if err := json.Unmarshal(raw, &override); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		ptr = &override
	}
	writeJSON(w, http.StatusOK, s.ntfy.SendTest(ptr))
}
