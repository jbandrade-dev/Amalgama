package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"os"
	"regexp"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type ptyHandle interface {
	Read([]byte) (int, error)
	Write([]byte) (int, error)
	Resize(cols, rows int16) error
	PID() uint32
	Wait() (uint32, error)
	Close() error
}

const (
	maxHistoryBytes = 96 * 1024
	maxRecentBytes  = 4096
)

var (
	ansiStripRegex = regexp.MustCompile(`\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()#;?][0-9A-Za-z]`)
)

type SessionSnapshot struct {
	ID                   string          `json:"id"`
	IncarnationID        string          `json:"incarnationId"`
	Created              bool            `json:"created,omitempty"`
	Shell                string          `json:"shell"`
	Cwd                  string          `json:"cwd"`
	State                string          `json:"state"`
	StateReason          string          `json:"stateReason"`
	Lifecycle            string          `json:"lifecycle"`
	EvidenceSource       string          `json:"evidenceSource"`
	EvidenceUpdatedAt    int64           `json:"evidenceUpdatedAt"`
	LastOutputAt         int64           `json:"lastOutputAt"`
	AttentionID          string          `json:"attentionId,omitempty"`
	Title                string          `json:"title,omitempty"`
	Agent                string          `json:"agent,omitempty"`
	LLMRoute             string          `json:"llmRoute,omitempty"`
	EnvInjected          bool            `json:"envInjected"`
	IsolationProfileID   string          `json:"isolationProfileId,omitempty"`
	VaultSecretsInjected int             `json:"vaultSecretsInjected,omitempty"`
	AdvertisedURLs       []AdvertisedURL `json:"advertisedUrls,omitempty"`
	PID                  uint32          `json:"pid"`
	History              string          `json:"history,omitempty"`
	LastLines            []string        `json:"lastLines"`
	CreatedAt            int64           `json:"createdAt"`
	BytesProcessed       uint64          `json:"bytesProcessed"`
	Recovered            bool            `json:"-"` // set by a spawn that replayed saved history
	ResumeCommand        string          `json:"-"`
}

type Session struct {
	mu                   sync.Mutex
	container            string // docker container name when isolated
	id                   string
	incarnationID        string
	shell                string
	cwd                  string
	pty                  ptyHandle
	state                string
	stateReason          string
	evidenceSource       string
	evidenceUpdatedAt    int64
	lastOutputAt         int64
	attentionID          string
	title                string
	detectedAgent        string
	llmRoute             string
	envInjected          bool
	isolationProfileID   string
	vaultSecretsInjected int
	lastHookAt           time.Time
	lastHookState        string
	titleTracker         OSCTitleTracker
	urlDetector          URLDetector
	history              []byte
	recent               []byte
	lastLines            []string
	createdAt            int64
	bytesProcessed       uint64
	idleTimer            *time.Timer
	closed               bool
	persist              *persistHandle // nil when history saving is off
	recovered            *recoveredInfo
}

type BroadcastFunc func(msg any)
type AttentionHookFunc func(sessionID, title, reason, state string)

type SessionManager struct {
	mu                 sync.RWMutex
	sessions           map[string]*Session
	closedIncarnations map[string]map[string]struct{}
	broadcast          BroadcastFunc
	attentionHook      AttentionHookFunc
	hookPort           string
	hookToken          string
	gatewayToken       string
	spawning           int // PTYs being started; counted against the ceiling
	persist            *SessionPersister
	ledger             *SessionLedgerStore
}

func generateShortID(prefix string) string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

func NewSessionManager(broadcast BroadcastFunc) *SessionManager {
	return &SessionManager{
		sessions:           make(map[string]*Session),
		closedIncarnations: make(map[string]map[string]struct{}),
		broadcast:          broadcast,
	}
}

func (m *SessionManager) SetAttentionHook(fn AttentionHookFunc) {
	m.mu.Lock()
	m.attentionHook = fn
	m.mu.Unlock()
}

func (m *SessionManager) recordClosedIncarnationLocked(sessionID, incID string) {
	if sessionID == "" || incID == "" {
		return
	}
	if m.closedIncarnations == nil {
		m.closedIncarnations = make(map[string]map[string]struct{})
	}
	set, ok := m.closedIncarnations[sessionID]
	if !ok {
		set = make(map[string]struct{})
		m.closedIncarnations[sessionID] = set
	}
	if len(set) > 32 {
		// Prevent unbounded growth while preserving recent closed incarnations
		set = make(map[string]struct{})
		m.closedIncarnations[sessionID] = set
	}
	set[incID] = struct{}{}
}

func (m *SessionManager) isIncarnationClosed(sessionID, incID string) bool {
	if sessionID == "" || incID == "" {
		return false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	set, ok := m.closedIncarnations[sessionID]
	if !ok {
		return false
	}
	_, closed := set[incID]
	return closed
}

// SetHookConfig sets what terminals receive: hookToken is the restricted agent
// token exported as CANVAS_HOOK_TOKEN, and gatewayToken is the secret whose
// prefix signs the per-session LLM gateway keys. Never pass the full UI token
// as hookToken: every process in a terminal can read it.
func (m *SessionManager) SetHookConfig(port, hookToken, gatewayToken string) {
	m.mu.Lock()
	m.hookPort = port
	m.hookToken = hookToken
	m.gatewayToken = gatewayToken
	m.mu.Unlock()
}

func trimValidUTF8Tail(b []byte, maxLen int) []byte {
	if len(b) <= maxLen {
		return b
	}
	trimmed := b[len(b)-maxLen:]
	for len(trimmed) > 0 && !utf8.Valid(trimmed) {
		trimmed = trimmed[1:]
	}
	out := make([]byte, len(trimmed))
	copy(out, trimmed)
	return out
}

func extractCleanLines(raw []byte, count int) []string {
	cleaned := ansiStripRegex.ReplaceAllString(string(raw), "")
	cleaned = strings.ReplaceAll(cleaned, "\r\n", "\n")
	cleaned = strings.ReplaceAll(cleaned, "\r", "\n")
	rawLines := strings.Split(cleaned, "\n")
	filtered := make([]string, 0, count)
	for _, l := range rawLines {
		t := strings.TrimSpace(l)
		if t != "" {
			if len(t) > 140 {
				t = t[:140] + "…"
			}
			filtered = append(filtered, t)
		}
	}
	if len(filtered) > count {
		return filtered[len(filtered)-count:]
	}
	return filtered
}

// SessionGatewayKey derives a per-session gateway key from the UI token with
// HMAC-SHA256, so a terminal never learns any part of the UI token itself.
func SessionGatewayKey(sessionID, token string) string {
	if token == "" {
		return "cv-" + sessionID
	}
	mac := hmac.New(sha256.New, []byte(token))
	mac.Write([]byte("canvas-llm-gateway:" + sessionID))
	return "cv-" + sessionID + "." + hex.EncodeToString(mac.Sum(nil))[:32]
}

func BuildSessionLLMEnv(port, token, sessionID, llmRoute string) []string {
	trimmedRoute := strings.TrimSpace(llmRoute)
	if trimmedRoute == "" {
		return nil
	}
	effectivePort := strings.TrimSpace(port)
	if effectivePort == "" {
		effectivePort = "4578"
	}
	gatewayKey := SessionGatewayKey(sessionID, token)
	baseURL := "http://127.0.0.1:" + effectivePort
	return []string{
		"OPENAI_BASE_URL=" + baseURL + "/v1",
		"OPENAI_API_KEY=" + gatewayKey,
		"ANTHROPIC_BASE_URL=" + baseURL,
		"ANTHROPIC_API_KEY=" + gatewayKey,
		"GOOGLE_GEMINI_BASE_URL=" + baseURL,
		"GEMINI_API_KEY=" + gatewayKey,
		"CANVAS_LLM_ROUTE=" + trimmedRoute,
	}
}

func (m *SessionManager) SetSessionLLMRoute(id, llmRoute string) bool {
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok || s == nil {
		return false
	}
	s.mu.Lock()
	s.llmRoute = strings.TrimSpace(llmRoute)
	s.mu.Unlock()
	return true
}

func (m *SessionManager) GetSessionRoute(id string) string {
	if id == "" {
		return ""
	}
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok || s == nil {
		return ""
	}
	s.mu.Lock()
	route := s.llmRoute
	s.mu.Unlock()
	return route
}

type SessionSpawnOptions struct {
	IsolationProfileID   string
	GitProxyEnabled      bool
	VaultEnv             map[string]string
	VaultSecretsInjected int
	Isolation            *IsolationProfile // resolved profile; only runtime "docker" is enforced
}

func (m *SessionManager) GetSnapshot(id string) (*SessionSnapshot, bool) {
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok || s == nil {
		return nil, false
	}
	s.mu.Lock()
	snap := s.snapshotLocked(false)
	s.mu.Unlock()
	return &snap, true
}

func (m *SessionManager) SpawnOrAttach(id, shell, cwd string, cols, rows int16, forceRestart bool, llmRoute string, startupCommand string) (*SessionSnapshot, error) {
	return m.SpawnOrAttachWithOptions(id, shell, cwd, cols, rows, forceRestart, llmRoute, startupCommand, SessionSpawnOptions{})
}

func (m *SessionManager) SpawnOrAttachWithOptions(id, shell, cwd string, cols, rows int16, forceRestart bool, llmRoute string, startupCommand string, opts SessionSpawnOptions) (*SessionSnapshot, error) {
	trimmedRoute := strings.TrimSpace(llmRoute)
	m.mu.Lock()
	existing, exists := m.sessions[id]
	if exists && !forceRestart {
		m.mu.Unlock()
		existing.mu.Lock()
		if !existing.closed && existing.pty != nil {
			if trimmedRoute != "" {
				existing.llmRoute = trimmedRoute
			}
			_ = existing.pty.Resize(cols, rows)
			snap := existing.snapshotLocked(true)
			snap.Created = false
			existing.mu.Unlock()
			return &snap, nil
		}
		existing.mu.Unlock()
		m.mu.Lock()
	}

	if exists && existing != nil {
		existing.mu.Lock()
		existing.closed = true
		oldInc := existing.incarnationID
		if existing.idleTimer != nil {
			existing.idleTimer.Stop()
		}
		p := existing.pty
		existing.mu.Unlock()
		m.recordClosedIncarnationLocked(id, oldInc)
		delete(m.sessions, id)
		if p != nil {
			go p.Close()
		}
	}
	if err := m.reserveSpawnLocked(); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	m.mu.Unlock()
	defer m.releaseSpawn()

	effectiveCwd := cwd
	if effectiveCwd == "" {
		effectiveCwd, _ = os.Getwd()
	} else if st, err := os.Stat(effectiveCwd); err != nil || !st.IsDir() {
		effectiveCwd, _ = os.Getwd()
	}

	cmdLine, resolvedShell := resolveShellCommand(shell)

	m.mu.RLock()
	hPort, hToken, gwToken := m.hookPort, m.hookToken, m.gatewayToken
	m.mu.RUnlock()

	extraEnv := []string{
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"CANVAS_SESSION_ID=" + id,
	}
	if hPort != "" && hToken != "" {
		extraEnv = append(extraEnv,
			"CANVAS_HOOK_PORT="+hPort,
			"CANVAS_HOOK_TOKEN="+hToken,
		)
	}
	llmEnv := BuildSessionLLMEnv(hPort, gwToken, id, trimmedRoute)
	if len(llmEnv) > 0 {
		extraEnv = append(extraEnv, llmEnv...)
	}
	if opts.IsolationProfileID != "" {
		extraEnv = append(extraEnv, "CANVAS_ISOLATION_PROFILE="+opts.IsolationProfileID)
	}
	if opts.GitProxyEnabled {
		extraEnv = append(extraEnv, "CANVAS_GIT_GUARD=1")
	}
	if len(opts.VaultEnv) > 0 {
		keys := make([]string, 0, len(opts.VaultEnv))
		for k := range opts.VaultEnv {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			extraEnv = append(extraEnv, k+"="+opts.VaultEnv[k])
		}
	}
	env := BuildRefreshedEnv(os.Environ(), extraEnv...)

	isoLine, isoLaunch, err := applyIsolation(opts.Isolation, id, effectiveCwd, env, opts.VaultEnv)
	if err != nil {
		return nil, err // never fall back to the host silently
	}
	if isoLine != "" {
		cmdLine, resolvedShell = isoLine, "docker"
	}
	ptyInstance, err := StartConPTY(cmdLine, effectiveCwd, env, cols, rows)
	if err != nil {
		return nil, isoLaunch.wrapStartErr(err)
	}

	ignorePort := 4578
	if p, err := strconv.Atoi(hPort); err == nil && p > 0 {
		ignorePort = p
	}

	nowMs := time.Now().UnixMilli()
	incID := generateShortID("inc")
	sess := &Session{
		id:                   id,
		incarnationID:        incID,
		shell:                resolvedShell,
		cwd:                  effectiveCwd,
		pty:                  ptyInstance,
		state:                "RESTING",
		stateReason:          "Ready",
		evidenceSource:       "system",
		evidenceUpdatedAt:    nowMs,
		llmRoute:             trimmedRoute,
		envInjected:          len(llmEnv) > 0,
		isolationProfileID:   opts.IsolationProfileID,
		container:            isoLaunch.name(),
		vaultSecretsInjected: opts.VaultSecretsInjected,
		urlDetector:          NewURLDetector(ignorePort),
		lastLines:            []string{},
		createdAt:            nowMs,
	}

	sess.recovered = m.attachPersistence(sess, exists, forceRestart, cols, rows, startupCommand)

	m.mu.Lock()
	m.sessions[id] = sess
	m.mu.Unlock()

	go m.readLoop(sess)
	go m.waitLoop(sess)

	trimmedCmd := strings.TrimSpace(startupCommand)
	if trimmedCmd != "" {
		time.AfterFunc(350*time.Millisecond, func() {
			sess.mu.Lock()
			ok := !sess.closed && sess.pty != nil && sess.incarnationID == incID
			p := sess.pty
			sess.mu.Unlock()
			if ok {
				_, _ = p.Write([]byte(trimmedCmd + "\r"))
			}
		})
	}

	sess.mu.Lock()
	snap := sess.snapshotLocked(true)
	snap.Created = true
	if sess.recovered != nil {
		snap.Recovered, snap.ResumeCommand = true, sess.recovered.resumeCommand
	}
	sess.mu.Unlock()
	return &snap, nil
}

func (s *Session) snapshotLocked(includeHistory bool) SessionSnapshot {
	lifecycle := "running"
	if s.closed || s.state == "EXITED" {
		lifecycle = "exited"
	}
	source := s.evidenceSource
	if source == "" {
		source = "system"
	}
	snap := SessionSnapshot{
		ID:                   s.id,
		IncarnationID:        s.incarnationID,
		Shell:                s.shell,
		Cwd:                  s.cwd,
		State:                s.state,
		StateReason:          s.stateReason,
		Lifecycle:            lifecycle,
		EvidenceSource:       source,
		EvidenceUpdatedAt:    s.evidenceUpdatedAt,
		LastOutputAt:         s.lastOutputAt,
		AttentionID:          s.attentionID,
		Title:                s.title,
		Agent:                s.detectedAgent,
		LLMRoute:             s.llmRoute,
		EnvInjected:          s.envInjected,
		IsolationProfileID:   s.isolationProfileID,
		VaultSecretsInjected: s.vaultSecretsInjected,
		AdvertisedURLs:       s.urlDetector.URLs(),
		LastLines:            append([]string(nil), s.lastLines...),
		CreatedAt:            s.createdAt,
		BytesProcessed:       s.bytesProcessed,
	}
	if s.pty != nil {
		snap.PID = s.pty.PID()
	}
	if includeHistory {
		snap.History = string(s.history)
	}
	return snap
}

func (m *SessionManager) setState(s *Session, state, reason string) {
	m.setStateWithEvidence(s, state, reason, "pty_heuristic")
}

func (m *SessionManager) setStateWithEvidence(s *Session, state, reason, source string) {
	if source == "" {
		source = "pty_heuristic"
	}
	nowMs := time.Now().UnixMilli()

	s.mu.Lock()
	if s.closed && state != "EXITED" {
		s.mu.Unlock()
		return
	}
	if s.state == state && s.stateReason == reason && s.evidenceSource == source {
		s.mu.Unlock()
		return
	}
	prevState := s.state
	s.state = state
	s.stateReason = reason
	s.evidenceSource = source
	s.evidenceUpdatedAt = nowMs

	if state == "NEEDS_YOU" {
		if prevState != "NEEDS_YOU" || s.attentionID == "" || source == "hook" {
			s.attentionID = generateShortID("att")
		}
	} else {
		s.attentionID = ""
	}

	incID := s.incarnationID
	attID := s.attentionID
	lastOut := s.lastOutputAt
	lines := append([]string(nil), s.lastLines...)
	title := s.title
	agent := s.detectedAgent
	lifecycle := "running"
	if s.closed || state == "EXITED" {
		lifecycle = "exited"
	}
	var pid uint32
	if s.pty != nil {
		pid = s.pty.PID()
	}
	s.mu.Unlock()

	msg := map[string]any{
		"type":              "status",
		"id":                s.id,
		"incarnationId":     incID,
		"state":             state,
		"reason":            reason,
		"lifecycle":         lifecycle,
		"evidenceSource":    source,
		"evidenceUpdatedAt": nowMs,
		"lastOutputAt":      lastOut,
		"lastLines":         lines,
		"pid":               pid,
	}
	if attID != "" {
		msg["attentionId"] = attID
	}
	if title != "" {
		msg["title"] = title
	}
	if agent != "" {
		msg["agent"] = agent
	}
	m.broadcast(msg)

	if (state == "NEEDS_YOU" && prevState != "NEEDS_YOU") || (state == "EXITED" && prevState != "EXITED") {
		m.mu.RLock()
		hook := m.attentionHook
		m.mu.RUnlock()
		if hook != nil {
			hook(s.id, title, reason, state)
		}
	}
}

func (m *SessionManager) ApplyHookEvent(id, agent, state, reason string) bool {
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok || s == nil {
		return false
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return false
	}
	if agent != "" {
		s.detectedAgent = agent
	}
	s.lastHookAt = time.Now()
	s.lastHookState = state
	if (state == "NEEDS_YOU" || state == "RESTING") && s.idleTimer != nil {
		s.idleTimer.Stop()
	}
	s.mu.Unlock()

	m.setStateWithEvidence(s, state, reason, "hook")
	return true
}

func (m *SessionManager) evaluateIdleState(s *Session) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	// Preserve an authoritative NEEDS_YOU hook verdict until settled by a hook or operator write
	if s.lastHookState == "NEEDS_YOU" && s.attentionID != "" {
		s.mu.Unlock()
		return
	}
	recentCopy := make([]byte, len(s.recent))
	copy(recentCopy, s.recent)
	title := s.title
	flushedURLs, urlsChanged := s.urlDetector.FlushTail()
	lines := extractCleanLines(recentCopy, 14)
	if len(lines) > 5 {
		s.lastLines = lines[len(lines)-5:]
	} else {
		s.lastLines = lines
	}
	s.mu.Unlock()

	if urlsChanged {
		m.broadcast(map[string]any{
			"type": "urls",
			"id":   s.id,
			"urls": flushedURLs,
		})
	}

	cleanRecent := ansiStripRegex.ReplaceAllString(string(recentCopy), "")
	cleanRecent = strings.ReplaceAll(cleanRecent, "\r\n", "\n")
	cleanRecent = strings.ReplaceAll(cleanRecent, "\r", "\n")

	match := defaultAgentRuleEngine.Evaluate(RuleEvalInput{
		Title:     title,
		CleanText: cleanRecent,
		Lines:     lines,
		Quiet:     true,
	})

	if match.Matched {
		if match.AgentID != "" && match.AgentID != "generic" {
			s.mu.Lock()
			s.detectedAgent = match.AgentID
			s.mu.Unlock()
		}
		reason := match.Reason
		if match.State == "NEEDS_YOU" && match.AgentID == "generic" && len(lines) > 0 {
			reason = lines[len(lines)-1]
		}
		m.setState(s, match.State, reason)
		return
	}

	m.setState(s, "RESTING", "Idle")
}

func (m *SessionManager) readLoop(s *Session) {
	chunkCh := make(chan []byte, 64)
	// A panic must not take down the engine: log it and close the PTY so
	// waitLoop runs the normal EXITED path.
	defer func() {
		if rec := recover(); rec != nil {
			slog.Error("panic in readLoop", "sessionId", s.id, "panic", fmt.Sprint(rec), "stack", string(debug.Stack()))
			_ = s.pty.Close()
		}
	}()

	// Dedicated reader from Win32 ConPTY pipe
	go func() {
		defer close(chunkCh)
		defer func() {
			if rec := recover(); rec != nil {
				slog.Error("panic in pty reader", "sessionId", s.id, "panic", fmt.Sprint(rec), "stack", string(debug.Stack()))
			}
		}()
		buf := make([]byte, 16*1024)
		for {
			n, err := s.pty.Read(buf)
			if n > 0 {
				cp := make([]byte, n)
				copy(cp, buf[:n])
				chunkCh <- cp
			}
			if err != nil {
				return
			}
		}
	}()

	// 16ms frame coalescer for smooth 60fps frontend rendering
	ticker := time.NewTicker(16 * time.Millisecond)
	defer ticker.Stop()

	var pending []byte
	flush := func() {
		if len(pending) == 0 {
			return
		}
		payload := string(pending)
		pending = pending[:0]

		s.mu.Lock()
		lines := append([]string(nil), s.lastLines...)
		s.mu.Unlock()

		m.broadcast(map[string]any{
			"type":      "output",
			"id":        s.id,
			"data":      payload,
			"lastLines": lines,
		})
	}

	for {
		select {
		case chunk, ok := <-chunkCh:
			if !ok {
				flush()
				return
			}
			pending = append(pending, chunk...)

			s.mu.Lock()
			if s.closed {
				s.mu.Unlock()
				return
			}
			s.bytesProcessed += uint64(len(chunk))
			s.lastOutputAt = time.Now().UnixMilli()
			s.history = trimValidUTF8Tail(append(s.history, chunk...), maxHistoryBytes)
			s.persist.Append(chunk)
			s.recent = trimValidUTF8Tail(append(s.recent, chunk...), maxRecentBytes)
			s.lastLines = extractCleanLines(s.recent, 5)
			newTitle, titleChanged := s.titleTracker.Ingest(chunk)
			if titleChanged {
				s.title = newTitle
			}
			detectedURLs, urlsChanged := s.urlDetector.Ingest(chunk)
			workingReason := "Streaming output"
			workingSource := "pty_heuristic"
			idleDelay := 1100 * time.Millisecond
			if newTitle != "" {
				tm := defaultAgentRuleEngine.Evaluate(RuleEvalInput{
					Title: newTitle,
					Quiet: false,
				})
				if tm.Matched {
					if tm.AgentID != "" && tm.AgentID != "generic" {
						s.detectedAgent = tm.AgentID
					}
					if tm.State == "WORKING" && tm.Reason != "" {
						workingReason = tm.Reason
						workingSource = "osc_title"
					} else if tm.State == "RESTING" && titleChanged {
						idleDelay = 400 * time.Millisecond
					}
				}
			}
			stickyHookNeedsYou := s.lastHookState == "NEEDS_YOU" && s.attentionID != ""
			if s.idleTimer != nil {
				s.idleTimer.Stop()
			}
			s.idleTimer = time.AfterFunc(idleDelay, func() {
				m.evaluateIdleState(s)
			})
			s.mu.Unlock()

			if urlsChanged {
				m.broadcast(map[string]any{
					"type": "urls",
					"id":   s.id,
					"urls": detectedURLs,
				})
			}
			if !stickyHookNeedsYou {
				m.setStateWithEvidence(s, "WORKING", workingReason, workingSource)
			}

			if len(pending) >= 32*1024 {
				flush()
			}
		case <-ticker.C:
			flush()
		}
	}
}

func (m *SessionManager) waitLoop(s *Session) {
	defer func() {
		if rec := recover(); rec != nil {
			slog.Error("panic in waitLoop", "sessionId", s.id, "panic", fmt.Sprint(rec), "stack", string(debug.Stack()))
			// Fall back to the regular teardown (marks the session closed and drops it).
			m.Kill(s.id)
			s.mu.Lock()
			s.state = "EXITED"
			incID := s.incarnationID
			s.mu.Unlock()
			m.broadcast(map[string]any{"type": "exit", "id": s.id, "incarnationId": incID, "exitCode": -1})
		}
	}()
	exitCode, _ := s.pty.Wait()
	nowMs := time.Now().UnixMilli()

	s.mu.Lock()
	alreadyClosed := s.closed
	s.closed = true
	incID := s.incarnationID
	title := s.title
	lastOut := s.lastOutputAt
	if s.idleTimer != nil {
		s.idleTimer.Stop()
	}
	prevState := s.state
	s.state = "EXITED"
	s.stateReason = fmt.Sprintf("Exited (code %d)", exitCode)
	s.evidenceSource = "exit"
	s.evidenceUpdatedAt = nowMs
	s.attentionID = ""
	s.mu.Unlock()

	if !alreadyClosed {
		s.persist.Remove() // the shell ended on its own: nothing to recover
		m.mu.Lock()
		m.recordClosedIncarnationLocked(s.id, incID)
		if m.sessions[s.id] == s {
			delete(m.sessions, s.id)
		}
		hook := m.attentionHook
		m.mu.Unlock()

		reason := fmt.Sprintf("Process exited (%d)", exitCode)
		m.broadcast(map[string]any{
			"type":              "status",
			"id":                s.id,
			"incarnationId":     incID,
			"state":             "EXITED",
			"reason":            reason,
			"lifecycle":         "exited",
			"evidenceSource":    "exit",
			"evidenceUpdatedAt": nowMs,
			"lastOutputAt":      lastOut,
			"exitCode":          exitCode,
		})
		m.broadcast(map[string]any{
			"type":          "exit",
			"id":            s.id,
			"incarnationId": incID,
			"exitCode":      exitCode,
		})
		if hook != nil && prevState != "EXITED" {
			hook(s.id, title, reason, "EXITED")
		}
	}
	_ = s.pty.Close()
}

func (m *SessionManager) Write(id string, data string) error {
	return m.WriteForIncarnation(id, "", data)
}

func (m *SessionManager) WriteForIncarnation(id, incarnationID, data string) error {
	if incarnationID != "" && m.isIncarnationClosed(id, incarnationID) {
		return fmt.Errorf("stale_incarnation")
	}
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("session %s not found", id)
	}
	// User responded; verify incarnation matches and clear sticky NEEDS_YOU state
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return fmt.Errorf("session %s closed", id)
	}
	if incarnationID != "" && s.incarnationID != incarnationID {
		s.mu.Unlock()
		return fmt.Errorf("stale_incarnation")
	}
	if s.lastHookState == "NEEDS_YOU" {
		s.lastHookState = ""
	}
	s.attentionID = ""
	p := s.pty
	s.mu.Unlock()
	if p == nil {
		return fmt.Errorf("session %s has no pty", id)
	}
	_, err := p.Write([]byte(data))
	return err
}

func (m *SessionManager) ApproveAttention(id, incarnationID, attentionID, payload string) (bool, string) {
	if incarnationID != "" && m.isIncarnationClosed(id, incarnationID) {
		return false, "stale_incarnation"
	}
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok || s == nil {
		return false, "session_not_found"
	}

	s.mu.Lock()
	if s.closed || s.pty == nil {
		s.mu.Unlock()
		return false, "session_closed"
	}
	if incarnationID != "" && s.incarnationID != incarnationID {
		s.mu.Unlock()
		return false, "stale_incarnation"
	}
	if s.state != "NEEDS_YOU" || s.attentionID == "" || s.attentionID != strings.TrimSpace(attentionID) {
		s.mu.Unlock()
		return false, "stale_attention"
	}
	s.lastHookState = ""
	s.attentionID = ""
	p := s.pty
	s.mu.Unlock()

	toWrite := payload
	if toWrite == "" {
		toWrite = "y\r"
	}
	if _, err := p.Write([]byte(toWrite)); err != nil {
		return false, err.Error()
	}
	m.setStateWithEvidence(s, "WORKING", "Operator approved", "operator")
	return true, ""
}

func (m *SessionManager) Resize(id string, cols, rows int16) error {
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok {
		return nil
	}
	return s.pty.Resize(cols, rows)
}

func (m *SessionManager) Kill(id string) {
	defer m.persist.Remove(id) // explicit kill erases the saved history
	m.mu.Lock()
	s, ok := m.sessions[id]
	if ok {
		delete(m.sessions, id)
	}
	if ok && s != nil {
		s.mu.Lock()
		s.closed = true
		incID := s.incarnationID
		if s.idleTimer != nil {
			s.idleTimer.Stop()
		}
		p := s.pty
		container := s.container
		s.mu.Unlock()
		m.recordClosedIncarnationLocked(id, incID)
		m.mu.Unlock()
		if p != nil {
			_ = p.Close()
		}
		killIsolatedContainer(container)
		return
	}
	m.mu.Unlock()
}

func (m *SessionManager) ListSnapshots(includeHistory bool) []SessionSnapshot {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]SessionSnapshot, 0, len(m.sessions))
	for _, s := range m.sessions {
		s.mu.Lock()
		out = append(out, s.snapshotLocked(includeHistory))
		s.mu.Unlock()
	}
	return out
}

func (m *SessionManager) CloseAll() {
	m.mu.Lock()
	all := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		all = append(all, s)
	}
	m.sessions = make(map[string]*Session)
	m.mu.Unlock()

	for _, s := range all {
		s.mu.Lock()
		s.closed = true
		if s.idleTimer != nil {
			s.idleTimer.Stop()
		}
		container := s.container
		s.mu.Unlock()
		_ = s.pty.Close()
		killIsolatedContainer(container)
	}
	m.persist.Close() // flush; history stays on disk for the next start
}
