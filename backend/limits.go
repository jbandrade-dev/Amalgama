package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultMaxPTYSessions = 32
	defaultMaxACPSessions = 8
	thumbCacheTTL         = 500 * time.Millisecond
	thumbCacheMax         = 64
	gitCacheTTL           = 1500 * time.Millisecond
)

func envPositiveInt(name string, def int) int {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv(name))); err == nil && v > 0 {
		return v
	}
	return def
}

func maxPTYSessions() int { return envPositiveInt("CANVAS_MAX_PTY_SESSIONS", defaultMaxPTYSessions) }
func maxACPSessions() int { return envPositiveInt("CANVAS_MAX_ACP_SESSIONS", defaultMaxACPSessions) }

func ptyLimitError(limit int) error {
	return fmt.Errorf("session limit reached (%d); close a terminal or raise CANVAS_MAX_PTY_SESSIONS", limit)
}

func acpLimitError(limit int) error {
	return fmt.Errorf("ACP session limit reached (%d); close an agent session or raise CANVAS_MAX_ACP_SESSIONS", limit)
}

// reserveSpawnLocked checks the PTY ceiling and reserves a slot. m.mu must be held.
func (m *SessionManager) reserveSpawnLocked() error {
	limit := maxPTYSessions()
	if len(m.sessions)+m.spawning >= limit {
		return ptyLimitError(limit)
	}
	m.spawning++
	return nil
}

func (m *SessionManager) releaseSpawn() {
	m.mu.Lock()
	m.spawning--
	m.mu.Unlock()
}

// WouldCreate reports whether a spawn for id would start a new PTY.
func (m *SessionManager) WouldCreate(id string, forceRestart bool) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, ok := m.sessions[id]
	return !ok || forceRestart
}

func (m *ACPManager) checkSessionLimit() error {
	m.mu.RLock()
	n := len(m.sessions)
	m.mu.RUnlock()
	if limit := maxACPSessions(); n >= limit {
		return acpLimitError(limit)
	}
	return nil
}

// serverLimits groups the rate limiters owned by Server.
type serverLimits struct {
	spawn  *TokenBucket
	hooks  *KeyedLimiter
	ntfy   *TokenBucket
	vault  *TokenBucket
	thumbs *thumbCache
}

func newServerLimits() *serverLimits {
	return &serverLimits{
		spawn:  NewTokenBucket(10, 10*time.Second, nil),
		hooks:  NewKeyedLimiter(50, time.Second, nil),
		ntfy:   NewTokenBucket(5, time.Minute, nil),
		vault:  NewTokenBucket(5, time.Minute, nil),
		thumbs: newThumbCache(thumbCacheTTL, thumbCacheMax, nil),
	}
}

// ---- window thumbnail cache ----

type thumbEntry struct {
	jpg       []byte
	minimized bool
	at        time.Time
}

type thumbCache struct {
	mu      sync.Mutex
	ttl     time.Duration
	max     int
	now     func() time.Time
	entries map[uintptr]thumbEntry
}

func newThumbCache(ttl time.Duration, max int, now func() time.Time) *thumbCache {
	if now == nil {
		now = time.Now
	}
	return &thumbCache{ttl: ttl, max: max, now: now, entries: make(map[uintptr]thumbEntry)}
}

// get returns a fresh cached capture or calls capture and stores the result.
func (c *thumbCache) get(hwnd uintptr, capture func() ([]byte, bool, error)) ([]byte, bool, error) {
	c.mu.Lock()
	if e, ok := c.entries[hwnd]; ok && c.now().Sub(e.at) < c.ttl {
		c.mu.Unlock()
		return e.jpg, e.minimized, nil
	}
	c.mu.Unlock()
	jpg, minimized, err := capture()
	if err != nil {
		return nil, false, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	t := c.now()
	c.entries[hwnd] = thumbEntry{jpg: jpg, minimized: minimized, at: t}
	for len(c.entries) > c.max {
		var oldK uintptr
		var oldT time.Time
		first := true
		for k, e := range c.entries {
			if first || e.at.Before(oldT) {
				oldK, oldT, first = k, e.at, false
			}
		}
		delete(c.entries, oldK)
	}
	return jpg, minimized, nil
}

// ---- git status memoization ----

type gitStatusCache struct {
	mu      sync.Mutex
	ttl     time.Duration
	now     func() time.Time
	entries map[string]gitCacheEntry
}

type gitCacheEntry struct {
	st GitRepoStatus
	at time.Time
}

func newGitStatusCache(ttl time.Duration, now func() time.Time) *gitStatusCache {
	if now == nil {
		now = time.Now
	}
	return &gitStatusCache{ttl: ttl, now: now, entries: make(map[string]gitCacheEntry)}
}

func cloneGitStatus(st GitRepoStatus) GitRepoStatus {
	st.Worktrees = append([]GitWorktreeInfo{}, st.Worktrees...)
	for i := range st.Worktrees {
		if st.Worktrees[i].Setup != nil {
			cp := *st.Worktrees[i].Setup
			st.Worktrees[i].Setup = &cp
		}
	}
	if st.LocalEnvFiles != nil {
		st.LocalEnvFiles = append([]string(nil), st.LocalEnvFiles...)
	}
	return st
}

func (c *gitStatusCache) get(dir string, inspect func(string) GitRepoStatus) GitRepoStatus {
	c.mu.Lock()
	t := c.now()
	if e, ok := c.entries[dir]; ok && t.Sub(e.at) < c.ttl {
		out := cloneGitStatus(e.st)
		c.mu.Unlock()
		return out
	}
	c.mu.Unlock()
	st := inspect(dir)
	c.mu.Lock()
	defer c.mu.Unlock()
	t = c.now()
	for k, e := range c.entries {
		if t.Sub(e.at) >= c.ttl {
			delete(c.entries, k)
		}
	}
	c.entries[dir] = gitCacheEntry{st: cloneGitStatus(st), at: t}
	return st
}

// invalidate drops every entry: a worktree change alters the status of the
// repo and of all its worktrees.
func (c *gitStatusCache) invalidate() {
	c.mu.Lock()
	c.entries = make(map[string]gitCacheEntry)
	c.mu.Unlock()
}

var globalGitCache = newGitStatusCache(gitCacheTTL, nil)

func InspectGitRepo(dir string) GitRepoStatus {
	return globalGitCache.get(filepath.Clean(dir), inspectGitRepoUncached)
}

func invalidateGitStatusCache() { globalGitCache.invalidate() }
