package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

func (s *Server) handleMCPConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, s.mcp.BuildConfigSummary())
}

func (s *Server) handleACPAdapters(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"adapters": DiscoverACPAdapters()})
}

func (s *Server) handleACPSessions(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"sessions": s.acp.ListSessions()})
	case http.MethodPost:
		var req StartACPSessionRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		if strings.TrimSpace(req.Cwd) == "" {
			req.Cwd = s.rootDir
		}
		snap, err := s.acp.StartSession(r.Context(), req)
		if err != nil {
			// A missing adapter command is a bad request; failing to launch it is upstream.
			if strings.HasPrefix(err.Error(), "failed to start ACP adapter") {
				writeAPIError(w, r, errUpstream(err.Error(), err))
				return
			}
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"session": snap})
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleACPSessionAction(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/api/acp/sessions/")
	trimmed = strings.Trim(trimmed, "/")
	if trimmed == "" {
		writeAPIError(w, r, errNotFound("missing session id"))
		return
	}
	parts := strings.Split(trimmed, "/")
	id := parts[0]

	if len(parts) == 1 && r.Method == http.MethodDelete {
		s.acp.CloseSession(id)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}

	if len(parts) != 2 || r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	switch parts[1] {
	case "prompt":
		var req struct {
			Prompt string `json:"prompt"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 128*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		snap, err := s.acp.SendPrompt(id, req.Prompt)
		if err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "session": snap})

	case "cancel":
		if err := s.acp.CancelTurn(id); err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	case "permission":
		var req struct {
			PermissionID string `json:"permissionId"`
			OptionID     string `json:"optionId"`
			Approved     bool   `json:"approved"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		s.audit(r, "acp.permission", map[string]any{"sessionId": id, "approved": req.Approved})
		ok, reason := s.acp.RespondPermission(id, req.PermissionID, req.OptionID, req.Approved)
		if !ok {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "reason": reason})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		writeAPIError(w, r, errNotFound("unknown ACP action"))
	}
}

func (s *Server) handleBrowserStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, s.browser.Status())
}

func (s *Server) handleBrowserAction(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req BrowserActionRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&req); err != nil {
		writeAPIError(w, r, decodeError())
		return
	}
	if req.URL != "" {
		if err := ValidateLoopbackBrowserURL(req.URL); err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
	}
	res, err := s.browser.ExecuteAction(r.Context(), req)
	if err != nil {
		// Past URL validation, failures come from the CLI or the extension bridge.
		writeAPIError(w, r, errUpstream(err.Error(), err))
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleIsolationRuntimes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"runtimes": DiscoverIsolationRuntimes()})
}

func (s *Server) handleIsolationProfiles(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"profiles": s.isolation.ListProfiles()})
	case http.MethodPost, http.MethodPut:
		var req IsolationProfile
		if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		saved, err := s.isolation.UpsertProfile(req)
		if err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"profile": saved})
	case http.MethodDelete:
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			var req struct {
				ID string `json:"id"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
				writeAPIError(w, r, decodeError())
				return
			}
			id = strings.TrimSpace(req.ID)
		}
		if err := s.isolation.DeleteProfile(id); err != nil {
			if errors.Is(err, errProfileNotFound) {
				writeAPIError(w, r, errNotFound(err.Error()))
				return
			}
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleSessionLedgerList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"records": s.ledger.ListRecords()})
}

func (s *Server) handleSessionLedgerCheckpoint(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req CheckpointRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeAPIError(w, r, decodeError())
		return
	}
	var liveSnap *SessionSnapshot
	if req.SourceSessionID != "" {
		if snap, ok := s.sessions.GetSnapshot(req.SourceSessionID); ok {
			liveSnap = snap
		}
	}
	cwd := req.Cwd
	if cwd == "" && liveSnap != nil {
		cwd = liveSnap.Cwd
	}
	if cwd == "" {
		cwd = s.rootDir
	}
	gitSt := InspectGitRepo(cwd)
	rec, cp, err := s.ledger.CreateCheckpoint(req, liveSnap, gitSt)
	if err != nil {
		writeAPIError(w, r, errInvalidInput(err.Error()))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"record": rec, "checkpoint": cp})
}

func (s *Server) handleSessionLedgerAction(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/sessions/ledger/"), "/")
	if trimmed == "" {
		writeAPIError(w, r, errNotFound("missing session record id"))
		return
	}
	parts := strings.Split(trimmed, "/")
	id := parts[0]

	if len(parts) == 1 && r.Method == http.MethodDelete {
		if err := s.ledger.DeleteRecord(id); err != nil {
			writeAPIError(w, r, errNotFound(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}

	if len(parts) == 2 && parts[1] == "fork" && r.Method == http.MethodPost {
		var req ForkSessionRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		child, err := s.ledger.ForkFromSession(s.rootDir, id, req)
		if err != nil {
			if errors.Is(err, errSessionRecordNotFound) {
				writeAPIError(w, r, errNotFound(err.Error()))
				return
			}
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"record": child})
		return
	}

	http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
}
