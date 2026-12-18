package main

import (
	"bytes"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakePTY struct {
	mu      sync.Mutex
	written bytes.Buffer
	closed  bool
	pid     uint32
}

func (f *fakePTY) Read(p []byte) (int, error) { return 0, nil }
func (f *fakePTY) Write(p []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.written.Write(p)
}
func (f *fakePTY) Resize(_, _ int16) error { return nil }
func (f *fakePTY) PID() uint32             { return f.pid }
func (f *fakePTY) Wait() (uint32, error)   { return 0, nil }
func (f *fakePTY) Close() error {
	f.mu.Lock()
	f.closed = true
	f.mu.Unlock()
	return nil
}

func (f *fakePTY) Written() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.written.String()
}

func TestSpawnOrAttachIdempotencyAndStartupOnce(t *testing.T) {
	sm := NewSessionManager(func(any) {})
	defer sm.CloseAll()

	cwd := t.TempDir()
	snap1, err := sm.SpawnOrAttach("wave1-term", "cmd", cwd, 80, 24, false, "coding-fast", "")
	if err != nil {
		t.Fatalf("SpawnOrAttach #1 failed: %v", err)
	}
	if !snap1.Created || snap1.IncarnationID == "" || !snap1.EnvInjected {
		t.Fatalf("expected Created=true, non-empty IncarnationID, EnvInjected=true, got %#v", snap1)
	}

	snap2, err := sm.SpawnOrAttach("wave1-term", "cmd", cwd, 100, 30, false, "", "echo should-not-run")
	if err != nil {
		t.Fatalf("SpawnOrAttach #2 (attach) failed: %v", err)
	}
	if snap2.Created {
		t.Fatalf("expected Created=false on re-attach")
	}
	if snap2.IncarnationID != snap1.IncarnationID {
		t.Fatalf("expected same incarnationId %q on re-attach, got %q", snap1.IncarnationID, snap2.IncarnationID)
	}

	sm.Kill("wave1-term")
	if !sm.isIncarnationClosed("wave1-term", snap1.IncarnationID) {
		t.Fatalf("expected incarnation %q to be recorded closed after Kill", snap1.IncarnationID)
	}
}

func TestWriteForIncarnationAndApproveAttention(t *testing.T) {
	var broadcasts []map[string]any
	var mu sync.Mutex
	sm := NewSessionManager(func(msg any) {
		if m, ok := msg.(map[string]any); ok {
			mu.Lock()
			broadcasts = append(broadcasts, m)
			mu.Unlock()
		}
	})

	fp := &fakePTY{pid: 4242}
	sess := &Session{
		id:                "card-att",
		incarnationID:     "inc_live_1",
		pty:               fp,
		state:             "RESTING",
		stateReason:       "Ready",
		evidenceSource:    "system",
		evidenceUpdatedAt: time.Now().UnixMilli(),
		urlDetector:       NewURLDetector(4578),
	}
	sm.mu.Lock()
	sm.sessions["card-att"] = sess
	sm.closedIncarnations["card-att"] = map[string]struct{}{"inc_old_0": {}}
	sm.mu.Unlock()

	// Stale incarnation write rejected cleanly
	if err := sm.WriteForIncarnation("card-att", "inc_old_0", "y\r"); err == nil || !strings.Contains(err.Error(), "stale_incarnation") {
		t.Fatalf("expected stale_incarnation error, got %v", err)
	}
	if fp.Written() != "" {
		t.Fatalf("expected nothing written on stale incarnation, got %q", fp.Written())
	}

	// Hook triggers NEEDS_YOU -> survives evaluateIdleState indefinitely
	if ok := sm.ApplyHookEvent("card-att", "claude", "NEEDS_YOU", "Claude: Approve Bash"); !ok {
		t.Fatalf("expected ApplyHookEvent true")
	}
	sess.mu.Lock()
	sess.lastHookAt = time.Now().Add(-30 * time.Second) // well past old 4s window
	attID := sess.attentionID
	sess.mu.Unlock()

	sm.evaluateIdleState(sess)
	sess.mu.Lock()
	if sess.state != "NEEDS_YOU" || sess.attentionID != attID || sess.evidenceSource != "hook" {
		t.Fatalf("expected sticky hook NEEDS_YOU to survive idle check, got state=%q att=%q src=%q", sess.state, sess.attentionID, sess.evidenceSource)
	}
	sess.mu.Unlock()

	// Stale attentionId must be rejected
	if ok, reason := sm.ApproveAttention("card-att", "inc_live_1", "att_wrong", "y\r"); ok || reason != "stale_attention" {
		t.Fatalf("expected stale_attention rejection, got ok=%v reason=%q", ok, reason)
	}

	// Matching attentionId succeeds once, then second call fails as stale_attention
	if ok, reason := sm.ApproveAttention("card-att", "inc_live_1", attID, "y\r"); !ok || reason != "" {
		t.Fatalf("expected ApproveAttention success, got ok=%v reason=%q", ok, reason)
	}
	if fp.Written() != "y\r" {
		t.Fatalf("expected y\\r written to PTY, got %q", fp.Written())
	}
	if ok, reason := sm.ApproveAttention("card-att", "inc_live_1", attID, "y\r"); ok || reason != "stale_attention" {
		t.Fatalf("expected duplicate ApproveAttention rejected as stale_attention, got ok=%v reason=%q", ok, reason)
	}
}
