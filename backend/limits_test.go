package main

import (
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *fakeClock) Add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func TestTokenBucket(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	b := NewTokenBucket(5, time.Minute, clk.Now)
	for i := 0; i < 5; i++ {
		if !b.Allow() {
			t.Fatalf("burst %d denied", i)
		}
	}
	if b.Allow() {
		t.Fatal("6th should be denied")
	}
	clk.Add(12 * time.Second) // one token
	if !b.Allow() || b.Allow() {
		t.Fatal("expected exactly one refilled token")
	}
	clk.Add(time.Hour)
	for i := 0; i < 5; i++ {
		if !b.Allow() {
			t.Fatal("refill must cap at capacity but allow full burst")
		}
	}
	if b.Allow() {
		t.Fatal("capacity exceeded")
	}
}

func TestKeyedLimiterIsolationAndGC(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	l := NewKeyedLimiter(2, time.Second, clk.Now)
	if !l.Allow("a") || !l.Allow("a") || l.Allow("a") {
		t.Fatal("key a limit wrong")
	}
	if !l.Allow("b") {
		t.Fatal("key b must be independent")
	}
	clk.Add(5 * time.Second)
	l.Allow("c")
	if n := l.size(); n != 1 {
		t.Fatalf("idle keys not collected, size=%d", n)
	}
}

func TestSessionCeilingPTY(t *testing.T) {
	m := &SessionManager{sessions: map[string]*Session{"a": {}, "b": {}}}
	t.Setenv("CANVAS_MAX_PTY_SESSIONS", "2")
	m.mu.Lock()
	err := m.reserveSpawnLocked()
	m.mu.Unlock()
	if err == nil || !strings.Contains(err.Error(), "session limit reached (2)") || !strings.Contains(err.Error(), "CANVAS_MAX_PTY_SESSIONS") {
		t.Fatalf("unexpected: %v", err)
	}
	delete(m.sessions, "b")
	m.mu.Lock()
	err = m.reserveSpawnLocked()
	m.mu.Unlock()
	if err != nil || m.spawning != 1 {
		t.Fatalf("expected reservation, err=%v spawning=%d", err, m.spawning)
	}
	m.mu.Lock()
	err = m.reserveSpawnLocked()
	m.mu.Unlock()
	if err == nil {
		t.Fatal("pending reservation must count against ceiling")
	}
	m.releaseSpawn()
	if m.spawning != 0 || !m.WouldCreate("zz", false) || m.WouldCreate("a", false) || !m.WouldCreate("a", true) {
		t.Fatal("WouldCreate/release wrong")
	}
}

func TestACPCeiling(t *testing.T) {
	t.Setenv("CANVAS_MAX_ACP_SESSIONS", "1")
	m := &ACPManager{sessions: map[string]*ACPSession{}}
	if err := m.checkSessionLimit(); err != nil {
		t.Fatal(err)
	}
	m.sessions["x"] = &ACPSession{}
	if err := m.checkSessionLimit(); err == nil {
		t.Fatal("expected limit error")
	}
}

func TestThumbCache(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	c := newThumbCache(500*time.Millisecond, 3, clk.Now)
	var calls int32
	capture := func() ([]byte, bool, error) { atomic.AddInt32(&calls, 1); return []byte("x"), true, nil }
	for i := 0; i < 3; i++ {
		if _, min, _ := c.get(1, capture); !min {
			t.Fatal("minimized flag lost")
		}
	}
	if calls != 1 {
		t.Fatalf("expected 1 capture, got %d", calls)
	}
	clk.Add(600 * time.Millisecond)
	c.get(1, capture)
	if calls != 2 {
		t.Fatal("expired entry must recapture")
	}
	if _, _, err := c.get(9, func() ([]byte, bool, error) { return nil, false, errors.New("boom") }); err == nil {
		t.Fatal("error must propagate")
	}
	for h := uintptr(10); h < 20; h++ {
		clk.Add(time.Millisecond)
		c.get(h, capture)
	}
	if len(c.entries) > 3 {
		t.Fatalf("cache too large: %d", len(c.entries))
	}
}

func TestGitCacheMemoAndDefensiveCopy(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	c := newGitStatusCache(1500*time.Millisecond, clk.Now)
	var calls int
	inspect := func(d string) GitRepoStatus {
		calls++
		return GitRepoStatus{Path: d, Worktrees: []GitWorktreeInfo{{Path: "w", Branch: "b"}}, LocalEnvFiles: []string{".env"}}
	}
	a := c.get("/r", inspect)
	a.Worktrees[0].Branch = "mutated"
	a.LocalEnvFiles[0] = "mutated"
	b := c.get("/r", inspect)
	if calls != 1 || b.Worktrees[0].Branch != "b" || b.LocalEnvFiles[0] != ".env" {
		t.Fatalf("memo/copy broken: calls=%d %+v", calls, b)
	}
	c.invalidate()
	c.get("/r", inspect)
	if calls != 2 {
		t.Fatal("invalidate must force reinspection")
	}
	clk.Add(2 * time.Second)
	c.get("/other", inspect)
	if calls != 3 || len(c.entries) != 1 {
		t.Fatalf("expiry/cleanup broken: calls=%d entries=%d", calls, len(c.entries))
	}
}
