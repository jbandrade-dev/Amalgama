//go:build !windows

package main

import (
	"strings"
	"sync"
	"testing"
	"time"
)

type outCollector struct {
	mu   sync.Mutex
	msgs []map[string]any
}

func (c *outCollector) add(m any) {
	if mm, ok := m.(map[string]any); ok {
		c.mu.Lock()
		c.msgs = append(c.msgs, mm)
		c.mu.Unlock()
	}
}

func (c *outCollector) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var sb strings.Builder
	for _, m := range c.msgs {
		if m["type"] == "output" {
			sb.WriteString(m["data"].(string))
		}
	}
	return sb.String()
}

func waitPersist(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timeout: %s", what)
}

// restart simulates an engine restart: a new manager over the same data dir.
func restartManager(t *testing.T, dir string, ledger *SessionLedgerStore) (*SessionManager, *outCollector) {
	t.Helper()
	c := &outCollector{}
	m := NewSessionManager(c.add)
	m.EnablePersistence(dir, ledger)
	if m.persist == nil {
		t.Fatal("persistence off")
	}
	return m, c
}

func TestRecoverySpawnWithAndWithoutLedger(t *testing.T) {
	t.Setenv(sessionHistoryEnvVar, "")
	dir := t.TempDir()
	m1, c1 := restartManager(t, dir, nil)
	snap, err := m1.SpawnOrAttach("term_r", "", dir, 80, 24, false, "", "echo MARCADOR-123")
	if err != nil || snap.Recovered {
		t.Fatalf("first spawn: %v recovered=%v", err, snap.Recovered)
	}
	waitPersist(t, "marker", func() bool { return strings.Contains(c1.text(), "MARCADOR-123") })
	m1.CloseAll() // flushes; the files stay (like a crash after the last flush)

	// Without ledger record: history + notice, no resume line.
	ledger := NewSessionLedgerStore(t.TempDir())
	m2, _ := restartManager(t, dir, ledger)
	snap2, err := m2.SpawnOrAttach("term_r", "", dir, 80, 24, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	defer m2.CloseAll()
	if !snap2.Created || !snap2.Recovered || snap2.ResumeCommand != "" {
		t.Fatalf("snap %+v", snap2)
	}
	h := snap2.History
	if !strings.Contains(h, "MARCADOR-123") || !strings.Contains(h, "\x1b[33m[Canvas] O motor foi reiniciado; histórico recuperado.") {
		t.Fatalf("history: %q", h)
	}
	if strings.Contains(h, "Para retomar") {
		t.Fatal("resume line without ledger record")
	}
	if snap2.State != "RESTING" || len(snap2.AdvertisedURLs) != 0 {
		t.Fatalf("recovered text leaked into detectors: %s %v", snap2.State, snap2.AdvertisedURLs)
	}
	m2.CloseAll()

	// With a ledger record for that terminal: resume line is added.
	_, _, err = ledger.CreateCheckpoint(CheckpointRequest{SourceSessionID: "term_r", Label: "x"}, nil, GitRepoStatus{})
	if err != nil {
		t.Fatal(err)
	}
	m3, _ := restartManager(t, dir, ledger)
	defer m3.CloseAll()
	snap3, err := m3.SpawnOrAttach("term_r", "", dir, 80, 24, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if snap3.ResumeCommand != "echo MARCADOR-123" || !strings.Contains(snap3.History, "[Canvas] Para retomar o agente: echo MARCADOR-123") {
		t.Fatalf("resume: %q / %q", snap3.ResumeCommand, snap3.History)
	}
}

func TestForceRestartAndKillClearHistory(t *testing.T) {
	t.Setenv(sessionHistoryEnvVar, "")
	dir := t.TempDir()
	m1, c1 := restartManager(t, dir, nil)
	if _, err := m1.SpawnOrAttach("term_f", "", dir, 80, 24, false, "", "echo OLD-OUTPUT"); err != nil {
		t.Fatal(err)
	}
	waitPersist(t, "output", func() bool { return strings.Contains(c1.text(), "OLD-OUTPUT") })
	m1.CloseAll()

	m2, _ := restartManager(t, dir, nil)
	defer m2.CloseAll()
	snap, err := m2.SpawnOrAttach("term_f", "", dir, 80, 24, true, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if snap.Recovered || strings.Contains(snap.History, "OLD-OUTPUT") {
		t.Fatalf("forceRestart must start clean: %+v", snap)
	}
	if _, _, ok := m2.persist.Load("term_f"); ok {
		// fresh session wrote nothing yet except possibly its own prompt
		data, _, _ := m2.persist.Load("term_f")
		if strings.Contains(string(data), "OLD-OUTPUT") {
			t.Fatal("old history still on disk")
		}
	}

	m2.persist.Begin(persistMeta{ID: "term_k"}, true).Append([]byte("zzz"))
	m2.persist.Flush()
	m2.Kill("term_k")
	if _, _, ok := m2.persist.Load("term_k"); ok {
		t.Fatal("Kill must erase history")
	}
}
