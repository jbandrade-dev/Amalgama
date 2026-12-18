package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// auditLog is an append-only JSONL file. Callers must pass names and counts
// only, never secret values.
type auditLog struct {
	mu sync.Mutex
	f  *os.File
}

func newAuditLog(path string) (*auditLog, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	return &auditLog{f: f}, nil
}

func (a *auditLog) write(entry map[string]any) {
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.f != nil {
		_, _ = a.f.Write(append(line, '\n'))
	}
}

func (a *auditLog) Close() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.f == nil {
		return nil
	}
	err := a.f.Close()
	a.f = nil
	return err
}

var (
	auditMu      sync.RWMutex
	auditCurrent *auditLog
)

func setAuditLog(a *auditLog) {
	auditMu.Lock()
	auditCurrent = a
	auditMu.Unlock()
}

// audit records a security-relevant event. It is a no-op when no audit log is
// configured (tests, early startup). "sessionId" in fields is lifted to the top level.
func (s *Server) audit(r *http.Request, event string, fields map[string]any) {
	auditMu.RLock()
	a := auditCurrent
	auditMu.RUnlock()
	if a == nil {
		return
	}
	entry := map[string]any{}
	for k, v := range fields {
		entry[k] = v
	}
	entry["ts"] = time.Now().UTC().Format(time.RFC3339Nano)
	entry["event"] = event
	if r != nil {
		if id := requestIDFrom(r.Context()); id != "" {
			entry["requestId"] = id
		}
	}
	a.write(entry)
}
