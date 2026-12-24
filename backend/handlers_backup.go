package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

// maxBoardsStateBytes is the largest boards payload the server accepts, shared
// by PUT /api/boards and the import so an imported file can always be re-saved.
const maxBoardsStateBytes = 2 * 1024 * 1024

// backupAPIError maps backup errors to the standard API error envelope.
func backupAPIError(err error) error {
	switch {
	case errors.Is(err, errBackupName):
		return errInvalidInput("nome de backup inválido")
	case errors.Is(err, errBackupNotFound):
		return errNotFound("backup não encontrado")
	case errors.Is(err, errBackupEmpty):
		return errInvalidInput("não há arquivos de estado para salvar")
	case errors.Is(err, errBackupArchive):
		return errInvalidInput("arquivo de backup inválido")
	}
	return errInternal(err)
}

func (s *Server) handleBackups(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"backups":        s.backups.List(),
			"dataDir":        s.dataDir,
			"retentionDays":  backupRetentionDays(),
			"pendingRestore": s.backups.PendingRestore(),
		})
	case http.MethodPost:
		info, err := s.backups.Create("")
		if err != nil {
			writeAPIError(w, r, backupAPIError(err))
			return
		}
		s.audit(r, "backup.create", map[string]any{"name": info.Name, "sizeBytes": info.SizeBytes})
		writeJSON(w, http.StatusOK, map[string]any{"backup": info})
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleBackupRestore schedules a restore for the next startup (POST) or
// cancels it (DELETE). Files are never swapped under the running app: its
// stores and the frontend would write the old state back.
func (s *Server) handleBackupRestore(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		var req struct {
			Name string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			writeAPIError(w, r, decodeError())
			return
		}
		entries, safety, err := s.backups.ScheduleRestore(req.Name)
		if err != nil {
			writeAPIError(w, r, backupAPIError(err))
			return
		}
		s.audit(r, "backup.restore.schedule", map[string]any{"name": req.Name, "files": len(entries), "safetyBackup": safety})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "restored": entries, "safetyBackup": safety, "restartRequired": true, "pending": true,
		})
	case http.MethodDelete:
		cancelled := s.backups.CancelPendingRestore()
		s.audit(r, "backup.restore.cancel", map[string]any{"cancelled": cancelled})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cancelled": cancelled})
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleBoardsExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="canvas-boards-`+time.Now().UTC().Format("20060102")+`.json"`)
	_ = json.NewEncoder(w).Encode(map[string]any{"savedState": s.stateStore.Load()})
}

func (s *Server) handleBoardsImport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBoardsStateBytes+1))
	if err != nil {
		writeAPIError(w, r, errInvalidInput("read body failed"))
		return
	}
	if len(body) > maxBoardsStateBytes {
		writeAPIError(w, r, errInvalidInput("arquivo de quadros maior que 2 MB"))
		return
	}
	// Accept the export wrapper {"savedState": {...}} or the bare envelope.
	var wrap struct {
		SavedState json.RawMessage `json:"savedState"`
	}
	if json.Unmarshal(body, &wrap) == nil && len(wrap.SavedState) > 0 && string(wrap.SavedState) != "null" {
		body = wrap.SavedState
	}
	if err := validateBoardsEnvelope(body, s.stateStore.Load(), r.URL.Query().Get("allowEmpty") == "1"); err != nil {
		writeAPIError(w, r, errInvalidInput(err.Error()))
		return
	}
	if err := s.stateStore.Save(json.RawMessage(body)); err != nil {
		writeAPIError(w, r, errInternal(err))
		return
	}
	s.audit(r, "boards.import", map[string]any{"bytes": len(body)})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
