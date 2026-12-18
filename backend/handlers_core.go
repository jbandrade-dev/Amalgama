package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"runtime"
	"time"
)

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	resp := map[string]any{
		"status":       "ok",
		"engine":       "go-conpty",
		"goVersion":    runtime.Version(),
		"sessions":     len(s.sessions.ListSnapshots(false)),
		"goroutines":   runtime.NumGoroutine(),
		"heapAllocMB":  float64(mem.HeapAlloc) / (1024 * 1024),
		"uptimeMillis": time.Now().UnixMilli() - serverStartedAt,
		"version":      version,
		"commit":       commit,
		"llmGateway":   gatewayHealth(),
	}
	// Lets the Electron shell confirm it talks to the engine it started.
	if nonce := engineNonce(); nonce != "" {
		resp["nonce"] = nonce
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	cwd := r.URL.Query().Get("cwd")
	if cwd == "" {
		cwd = s.rootDir
	}
	resp := map[string]any{
		"system":         DetectSystemInfo(s.rootDir),
		"git":            InspectGitRepo(cwd),
		"savedState":     s.stateStore.Load(),
		"activeSessions": s.sessions.ListSnapshots(false),
	}
	// When the Electron shell supplied the UI token, it hands it to the window
	// over IPC, so any local process that can reach this port does not get it.
	// Without it (browser mode) the token goes only to the app's own page:
	// Sec-Fetch-Site is set by the browser and cannot be forged by a page.
	if !s.tokenFromEnv && r.Header.Get("Sec-Fetch-Site") == "same-origin" && s.originOK(r.Header.Get("Origin")) {
		resp["token"] = s.token
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleBrowse(w http.ResponseWriter, r *http.Request) {
	dir := r.URL.Query().Get("path")
	resp, err := BrowseDirectory(dir, s.rootDir)
	if err != nil {
		writeAPIError(w, r, errInvalidInput(err.Error()))
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleGitStatus(w http.ResponseWriter, r *http.Request) {
	dir := r.URL.Query().Get("path")
	if dir == "" {
		dir = s.rootDir
	}
	writeJSON(w, http.StatusOK, InspectGitRepo(dir))
}

func (s *Server) handleWorktrees(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		var req struct {
			RepoPath     string `json:"repoPath"`
			Branch       string `json:"branch"`
			CopyEnvFiles bool   `json:"copyEnvFiles"`
			RunSetupHook bool   `json:"runSetupHook"`
			SetupCommand string `json:"setupCommand"`
			TimeoutSec   int    `json:"timeoutSec"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16384)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		if req.RepoPath == "" {
			req.RepoPath = s.rootDir
		}
		wt, err := CreateGitWorktreeWithOptions(req.RepoPath, req.Branch, WorktreeCreateOptions{
			CopyEnvFiles: req.CopyEnvFiles,
			RunSetupHook: req.RunSetupHook,
			SetupCommand: req.SetupCommand,
			TimeoutSec:   req.TimeoutSec,
		})
		if err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, wt)

	case http.MethodDelete:
		var req struct {
			RepoPath   string `json:"repoPath"`
			TargetPath string `json:"targetPath"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		if err := RemoveGitWorktree(req.RepoPath, req.TargetPath); err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleBoardsState(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"savedState": s.stateStore.Load()})
	case http.MethodPut, http.MethodPost:
		body, err := io.ReadAll(io.LimitReader(r.Body, maxBoardsStateBytes))
		if err != nil {
			writeAPIError(w, r, errInvalidInput("read body failed"))
			return
		}
		if err := validateBoardsEnvelope(body, s.stateStore.Load(), r.URL.Query().Get("allowEmpty") == "1"); err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		if err := s.stateStore.Save(json.RawMessage(body)); err != nil {
			// Persisting failed on our side, not because of the request.
			writeAPIError(w, r, errInternal(err))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleWorkspaceFile(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		p := r.URL.Query().Get("path")
		payload, err := ReadWorkspaceFile(s.rootDir, p)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				writeAPIError(w, r, errNotFound("file not found"))
				return
			}
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, payload)
	case http.MethodPut, http.MethodPost:
		var req struct {
			Path    string `json:"path"`
			Content string `json:"content"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1024*1024)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		payload, err := WriteWorkspaceFile(s.rootDir, req.Path, req.Content)
		if err != nil {
			writeAPIError(w, r, errInvalidInput(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, payload)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}
