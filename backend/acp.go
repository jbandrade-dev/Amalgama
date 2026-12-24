package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type ACPAdapterInfo struct {
	ID           string   `json:"id"`
	Label        string   `json:"label"`
	Command      string   `json:"command"`
	Args         []string `json:"args"`
	Available    bool     `json:"available"`
	ResolvedPath string   `json:"resolvedPath,omitempty"`
}

type ACPPermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

type ACPPermissionRequest struct {
	PermissionID string                `json:"permissionId"`
	Title        string                `json:"title"`
	ToolName     string                `json:"toolName,omitempty"`
	Command      string                `json:"command,omitempty"`
	Options      []ACPPermissionOption `json:"options"`
	RequestedAt  int64                 `json:"requestedAt"`
}

type ACPEventEntry struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Title string `json:"title,omitempty"`
	Text  string `json:"text"`
	Ts    int64  `json:"ts"`
}

type ACPSessionSnapshot struct {
	ID                string                `json:"id"`
	AdapterID         string                `json:"adapterId"`
	Command           string                `json:"command"`
	Args              []string              `json:"args"`
	Cwd               string                `json:"cwd"`
	State             string                `json:"state"`
	StateReason       string                `json:"stateReason"`
	RemoteSessionID   string                `json:"remoteSessionId,omitempty"`
	PID               int                   `json:"pid"`
	Events            []ACPEventEntry       `json:"events"`
	PendingPermission *ACPPermissionRequest `json:"pendingPermission,omitempty"`
	CreatedAt         int64                 `json:"createdAt"`
	UpdatedAt         int64                 `json:"updatedAt"`
}

type StartACPSessionRequest struct {
	AdapterID       string   `json:"adapterId"`
	Command         string   `json:"command"`
	Args            []string `json:"args"`
	Cwd             string   `json:"cwd"`
	AttachCanvasMCP bool     `json:"attachCanvasMcp"`
}

type rpcEnvelope struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcErrorObj    `json:"error,omitempty"`
}

type rpcErrorObj struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponseMsg struct {
	Result json.RawMessage
	Error  *rpcErrorObj
}

type ACPSession struct {
	id              string
	adapterID       string
	command         string
	args            []string
	cwd             string
	cmd             *exec.Cmd
	stdin           io.WriteCloser
	writeMu         sync.Mutex
	mu              sync.Mutex
	state           string
	stateReason     string
	remoteSessionID string
	events          []ACPEventEntry
	pendingPerm     *ACPPermissionRequest
	pendingPermID   json.RawMessage
	pendingCalls    map[string]chan rpcResponseMsg
	nextRPCID       atomic.Int64
	createdAt       int64
	updatedAt       int64
	closed          bool
}

type ACPManager struct {
	mu            sync.RWMutex
	sessions      map[string]*ACPSession
	broadcast     BroadcastFunc
	attentionHook AttentionHookFunc
	mcpEndpoint   string
	sessionToken  string
}

func newACPManager(broadcast BroadcastFunc, attentionHook AttentionHookFunc, mcpEndpoint, sessionToken string) *ACPManager {
	return &ACPManager{
		sessions:      make(map[string]*ACPSession),
		broadcast:     broadcast,
		attentionHook: attentionHook,
		mcpEndpoint:   mcpEndpoint,
		sessionToken:  sessionToken,
	}
}

func defaultACPPresets() []ACPAdapterInfo {
	return []ACPAdapterInfo{
		{ID: "claude-acp", Label: "Claude Agent ACP", Command: "claude-agent-acp", Args: []string{}},
		{ID: "codex-acp", Label: "Codex ACP", Command: "codex-acp", Args: []string{}},
		{ID: "opencode-acp", Label: "OpenCode ACP", Command: "opencode", Args: []string{"acp"}},
		{ID: "gemini-acp", Label: "Gemini CLI ACP", Command: "gemini", Args: []string{"--experimental-acp"}},
	}
}

func DiscoverACPAdapters() []ACPAdapterInfo {
	presets := defaultACPPresets()
	out := make([]ACPAdapterInfo, 0, len(presets))
	for _, p := range presets {
		item := p
		if resolved, err := exec.LookPath(p.Command); err == nil {
			item.Available = true
			item.ResolvedPath = resolved
		}
		out = append(out, item)
	}
	return out
}

func randomACPID(prefix string) string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

func (s *ACPSession) appendEventLocked(kind, title, text string) ACPEventEntry {
	entry := ACPEventEntry{
		ID:    randomACPID("evt"),
		Kind:  kind,
		Title: title,
		Text:  strings.TrimSpace(text),
		Ts:    time.Now().UnixMilli(),
	}
	s.events = append(s.events, entry)
	if len(s.events) > 80 {
		s.events = append([]ACPEventEntry(nil), s.events[len(s.events)-80:]...)
	}
	s.updatedAt = entry.Ts
	return entry
}

func (s *ACPSession) snapshot() ACPSessionSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()

	eventsCopy := make([]ACPEventEntry, len(s.events))
	copy(eventsCopy, s.events)

	var permCopy *ACPPermissionRequest
	if s.pendingPerm != nil {
		cp := *s.pendingPerm
		cp.Options = append([]ACPPermissionOption(nil), s.pendingPerm.Options...)
		permCopy = &cp
	}

	pid := 0
	if s.cmd != nil && s.cmd.Process != nil {
		pid = s.cmd.Process.Pid
	}

	return ACPSessionSnapshot{
		ID:                s.id,
		AdapterID:         s.adapterID,
		Command:           s.command,
		Args:              append([]string(nil), s.args...),
		Cwd:               s.cwd,
		State:             s.state,
		StateReason:       s.stateReason,
		RemoteSessionID:   s.remoteSessionID,
		PID:               pid,
		Events:            eventsCopy,
		PendingPermission: permCopy,
		CreatedAt:         s.createdAt,
		UpdatedAt:         s.updatedAt,
	}
}

func (s *ACPSession) writeJSONLine(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if s.stdin == nil {
		return errors.New("ACP stdin closed")
	}
	_, err = s.stdin.Write(payload)
	return err
}

func (s *ACPSession) callRPC(ctx context.Context, method string, params any) (json.RawMessage, error) {
	idNum := s.nextRPCID.Add(1)
	idKey := strconv.FormatInt(idNum, 10)
	ch := make(chan rpcResponseMsg, 1)

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, errors.New("ACP session closed")
	}
	s.pendingCalls[idKey] = ch
	s.mu.Unlock()

	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      idNum,
		"method":  method,
		"params":  params,
	}
	if err := s.writeJSONLine(req); err != nil {
		s.mu.Lock()
		delete(s.pendingCalls, idKey)
		s.mu.Unlock()
		return nil, err
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			return nil, errors.New("ACP connection closed")
		}
		if resp.Error != nil {
			return nil, fmt.Errorf("ACP error (%d): %s", resp.Error.Code, resp.Error.Message)
		}
		return resp.Result, nil
	case <-ctx.Done():
		s.mu.Lock()
		delete(s.pendingCalls, idKey)
		s.mu.Unlock()
		return nil, ctx.Err()
	}
}

func normalizeRawIDKey(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var asStr string
	if json.Unmarshal(raw, &asStr) == nil {
		return asStr
	}
	return trimmed
}

func (m *ACPManager) ListSessions() []ACPSessionSnapshot {
	m.mu.RLock()
	list := make([]*ACPSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.mu.RUnlock()

	snaps := make([]ACPSessionSnapshot, 0, len(list))
	for _, s := range list {
		snaps = append(snaps, s.snapshot())
	}
	return snaps
}

func (m *ACPManager) StartSession(ctx context.Context, req StartACPSessionRequest) (*ACPSessionSnapshot, error) {
	command := strings.TrimSpace(req.Command)
	args := append([]string(nil), req.Args...)
	adapterID := strings.TrimSpace(req.AdapterID)

	if command == "" && adapterID != "" {
		for _, p := range defaultACPPresets() {
			if p.ID == adapterID {
				command = p.Command
				if len(args) == 0 {
					args = append([]string(nil), p.Args...)
				}
				break
			}
		}
	}
	if command == "" {
		return nil, errors.New("ACP adapter command is required")
	}
	if adapterID == "" {
		adapterID = command
	}
	if err := m.checkSessionLimit(); err != nil {
		return nil, err
	}
	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd = "."
	}

	cmd := exec.Command(command, args...)
	cmd.Dir = cwd
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("acp stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("acp stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("acp stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("failed to start ACP adapter %q: %w", command, err)
	}

	now := time.Now().UnixMilli()
	sess := &ACPSession{
		id:           randomACPID("acp"),
		adapterID:    adapterID,
		command:      command,
		args:         args,
		cwd:          cwd,
		cmd:          cmd,
		stdin:        stdin,
		state:        "RESTING",
		stateReason:  "ACP session initializing",
		pendingCalls: make(map[string]chan rpcResponseMsg),
		createdAt:    now,
		updatedAt:    now,
	}

	m.mu.Lock()
	m.sessions[sess.id] = sess
	m.mu.Unlock()

	go m.readStdoutLoop(sess, stdout)
	go m.readStderrLoop(sess, stderr)
	go m.waitProcessLoop(sess)

	initCtx, cancelInit := context.WithTimeout(ctx, 10*time.Second)
	defer cancelInit()

	_, err = sess.callRPC(initCtx, "initialize", map[string]any{
		"protocolVersion": 1,
		"clientCapabilities": map[string]any{
			"fs": map[string]bool{
				"readTextFile":  false,
				"writeTextFile": false,
			},
			"terminal": false,
		},
		"clientInfo": map[string]any{
			"name":    "canvas-infinity",
			"version": "2.0.0",
		},
	})
	if err != nil {
		m.CloseSession(sess.id)
		return nil, fmt.Errorf("ACP initialize failed: %w", err)
	}

	mcpServers := make([]map[string]any, 0, 1)
	if req.AttachCanvasMCP && m.mcpEndpoint != "" {
		mcpServers = append(mcpServers, map[string]any{
			"name": "canvas-infinity",
			"type": "http",
			"url":  m.mcpEndpoint,
			"headers": []map[string]string{
				{"name": "Authorization", "value": "Bearer " + m.sessionToken},
			},
		})
	}

	newRes, err := sess.callRPC(initCtx, "session/new", map[string]any{
		"cwd":        cwd,
		"mcpServers": mcpServers,
	})
	if err != nil {
		m.CloseSession(sess.id)
		return nil, fmt.Errorf("ACP session/new failed: %w", err)
	}

	var parsedNew struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(newRes, &parsedNew)

	sess.mu.Lock()
	sess.remoteSessionID = parsedNew.SessionID
	sess.state = "RESTING"
	sess.stateReason = "ACP session ready"
	sess.appendEventLocked("system", "Connected", fmt.Sprintf("%s initialized (remote session: %s)", adapterID, parsedNew.SessionID))
	sess.mu.Unlock()

	snap := sess.snapshot()
	if m.broadcast != nil {
		m.broadcast(map[string]any{
			"type":      "acp_event",
			"event":     "session_started",
			"sessionId": sess.id,
			"session":   snap,
		})
	}
	return &snap, nil
}

func (m *ACPManager) readStdoutLoop(sess *ACPSession, r io.Reader) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var env rpcEnvelope
		if err := json.Unmarshal([]byte(line), &env); err != nil {
			continue
		}

		// JSON-RPC Response to our outbound request
		if env.Method == "" && len(env.ID) > 0 {
			idKey := normalizeRawIDKey(env.ID)
			sess.mu.Lock()
			ch := sess.pendingCalls[idKey]
			delete(sess.pendingCalls, idKey)
			sess.mu.Unlock()
			if ch != nil {
				ch <- rpcResponseMsg{Result: env.Result, Error: env.Error}
				close(ch)
			}
			continue
		}

		// JSON-RPC Request from adapter (e.g., session/request_permission)
		if env.Method != "" && len(env.ID) > 0 && strings.TrimSpace(string(env.ID)) != "null" {
			m.handleInboundRequest(sess, env)
			continue
		}

		// JSON-RPC Notification from adapter (e.g., session/update)
		if env.Method != "" {
			m.handleInboundNotification(sess, env)
		}
	}
}

func (m *ACPManager) readStderrLoop(sess *ACPSession, r io.Reader) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 16*1024), 512*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		sess.mu.Lock()
		entry := sess.appendEventLocked("stderr", "Adapter Log", line)
		sess.mu.Unlock()
		if m.broadcast != nil {
			m.broadcast(map[string]any{
				"type":      "acp_event",
				"event":     "session_update",
				"sessionId": sess.id,
				"entry":     entry,
				"session":   sess.snapshot(),
			})
		}
	}
}

func (m *ACPManager) waitProcessLoop(sess *ACPSession) {
	if sess.cmd == nil {
		return
	}
	err := sess.cmd.Wait()
	sess.mu.Lock()
	sess.closed = true
	for key, ch := range sess.pendingCalls {
		delete(sess.pendingCalls, key)
		close(ch)
	}
	sess.pendingPerm = nil
	sess.pendingPermID = nil
	if sess.state != "EXITED" {
		sess.state = "EXITED"
		if err != nil {
			sess.stateReason = "ACP exited: " + err.Error()
		} else {
			sess.stateReason = "ACP adapter exited"
		}
		sess.appendEventLocked("exit", "Session Ended", sess.stateReason)
	}
	sess.mu.Unlock()

	snap := sess.snapshot()
	if m.broadcast != nil {
		m.broadcast(map[string]any{
			"type":      "acp_event",
			"event":     "session_exited",
			"sessionId": sess.id,
			"session":   snap,
		})
	}
}

func (m *ACPManager) handleInboundNotification(sess *ACPSession, env rpcEnvelope) {
	if env.Method != "session/update" {
		return
	}
	var params struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			SessionUpdate string `json:"sessionUpdate"`
			Title         string `json:"title"`
			Status        string `json:"status"`
			Content       struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"update"`
	}
	if err := json.Unmarshal(env.Params, &params); err != nil {
		return
	}
	kind := params.Update.SessionUpdate
	if kind == "" {
		kind = "update"
	}
	title := params.Update.Title
	text := params.Update.Content.Text
	if text == "" && params.Update.Status != "" {
		text = params.Update.Status
	}
	if text == "" && title != "" {
		text = title
	}
	if text == "" {
		return
	}

	sess.mu.Lock()
	entry := sess.appendEventLocked(kind, title, text)
	if kind == "agent_message_chunk" || kind == "tool_call" {
		sess.state = "WORKING"
		if title != "" {
			sess.stateReason = title
		} else {
			sess.stateReason = "ACP streaming update"
		}
	}
	sess.mu.Unlock()

	if m.broadcast != nil {
		m.broadcast(map[string]any{
			"type":      "acp_event",
			"event":     "session_update",
			"sessionId": sess.id,
			"entry":     entry,
			"session":   sess.snapshot(),
		})
	}
}

func (m *ACPManager) handleInboundRequest(sess *ACPSession, env rpcEnvelope) {
	if env.Method != "session/request_permission" {
		_ = sess.writeJSONLine(map[string]any{
			"jsonrpc": "2.0",
			"id":      json.RawMessage(env.ID),
			"error": map[string]any{
				"code":    -32601,
				"message": "method not supported by canvas-infinity ACP host: " + env.Method,
			},
		})
		return
	}

	var params struct {
		SessionID string `json:"sessionId"`
		ToolCall  struct {
			Title    string `json:"title"`
			Kind     string `json:"kind"`
			ToolName string `json:"toolName"`
			RawInput struct {
				Command string `json:"command"`
			} `json:"rawInput"`
		} `json:"toolCall"`
		Options []ACPPermissionOption `json:"options"`
	}
	_ = json.Unmarshal(env.Params, &params)

	permID := randomACPID("perm")
	title := strings.TrimSpace(params.ToolCall.Title)
	if title == "" {
		title = "ACP tool execution permission"
	}
	perm := &ACPPermissionRequest{
		PermissionID: permID,
		Title:        title,
		ToolName:     strings.TrimSpace(params.ToolCall.ToolName),
		Command:      strings.TrimSpace(params.ToolCall.RawInput.Command),
		Options:      append([]ACPPermissionOption(nil), params.Options...),
		RequestedAt:  time.Now().UnixMilli(),
	}

	sess.mu.Lock()
	sess.pendingPerm = perm
	sess.pendingPermID = append(json.RawMessage(nil), env.ID...)
	sess.state = "NEEDS_YOU"
	sess.stateReason = title
	entry := sess.appendEventLocked("permission_request", title, perm.Command)
	adapterLabel := sess.adapterID
	sess.mu.Unlock()

	if m.attentionHook != nil {
		m.attentionHook(sess.id, "ACP · "+adapterLabel, title, "NEEDS_YOU")
	}

	if m.broadcast != nil {
		m.broadcast(map[string]any{
			"type":      "acp_event",
			"event":     "permission_request",
			"sessionId": sess.id,
			"entry":     entry,
			"session":   sess.snapshot(),
		})
	}
}

func (m *ACPManager) SendPrompt(id, text string) (*ACPSessionSnapshot, error) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return nil, errors.New("prompt text cannot be empty")
	}

	m.mu.RLock()
	sess := m.sessions[id]
	m.mu.RUnlock()
	if sess == nil {
		return nil, errors.New("ACP session not found")
	}

	sess.mu.Lock()
	if sess.closed || sess.state == "EXITED" {
		sess.mu.Unlock()
		return nil, errors.New("ACP session already exited")
	}
	remoteID := sess.remoteSessionID
	sess.state = "WORKING"
	sess.stateReason = "Executando prompt ACP..."
	sess.appendEventLocked("prompt", "Operator Prompt", trimmed)
	sess.mu.Unlock()

	snap := sess.snapshot()
	if m.broadcast != nil {
		m.broadcast(map[string]any{
			"type":      "acp_event",
			"event":     "prompt_sent",
			"sessionId": sess.id,
			"session":   snap,
		})
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()

		res, err := sess.callRPC(ctx, "session/prompt", map[string]any{
			"sessionId": remoteID,
			"prompt": []map[string]string{
				{"type": "text", "text": trimmed},
			},
		})

		sess.mu.Lock()
		if !sess.closed && sess.state != "EXITED" {
			sess.state = "RESTING"
			if err != nil {
				sess.stateReason = "Prompt erro: " + err.Error()
				sess.appendEventLocked("error", "Prompt Failed", err.Error())
			} else {
				var parsed struct {
					StopReason string `json:"stopReason"`
				}
				_ = json.Unmarshal(res, &parsed)
				reason := "Turn complete"
				if parsed.StopReason != "" {
					reason = "Turn complete (" + parsed.StopReason + ")"
				}
				sess.stateReason = reason
				sess.appendEventLocked("turn_complete", "Completed", reason)
			}
		}
		sess.mu.Unlock()

		if m.broadcast != nil {
			m.broadcast(map[string]any{
				"type":      "acp_event",
				"event":     "turn_complete",
				"sessionId": sess.id,
				"session":   sess.snapshot(),
			})
		}
	}()

	return &snap, nil
}

func (m *ACPManager) CancelTurn(id string) error {
	m.mu.RLock()
	sess := m.sessions[id]
	m.mu.RUnlock()
	if sess == nil {
		return errors.New("ACP session not found")
	}
	sess.mu.Lock()
	remoteID := sess.remoteSessionID
	sess.appendEventLocked("cancel", "Cancelled", "Cancellation requested by operator")
	sess.mu.Unlock()

	return sess.writeJSONLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/cancel",
		"params": map[string]any{
			"sessionId": remoteID,
		},
	})
}

func (m *ACPManager) RespondPermission(id, permissionID, optionID string, approved bool) (bool, string) {
	m.mu.RLock()
	sess := m.sessions[id]
	m.mu.RUnlock()
	if sess == nil {
		return false, "session_not_found"
	}

	sess.mu.Lock()
	if sess.pendingPerm == nil || sess.pendingPerm.PermissionID != permissionID || len(sess.pendingPermID) == 0 {
		sess.mu.Unlock()
		return false, "stale_permission"
	}

	chosenOption := strings.TrimSpace(optionID)
	if chosenOption == "" {
		for _, opt := range sess.pendingPerm.Options {
			lowerKind := strings.ToLower(opt.Kind)
			if approved && strings.Contains(lowerKind, "allow") {
				chosenOption = opt.OptionID
				break
			}
			if !approved && strings.Contains(lowerKind, "reject") {
				chosenOption = opt.OptionID
				break
			}
		}
	}

	reqRawID := append(json.RawMessage(nil), sess.pendingPermID...)
	permTitle := sess.pendingPerm.Title
	sess.pendingPerm = nil
	sess.pendingPermID = nil
	sess.state = "WORKING"
	if approved {
		sess.stateReason = "Permission granted: " + permTitle
	} else {
		sess.stateReason = "Permission denied: " + permTitle
	}
	sess.appendEventLocked("permission_decision", permTitle, sess.stateReason)
	sess.mu.Unlock()

	var outcome map[string]any
	if chosenOption != "" {
		outcome = map[string]any{
			"outcome":  "selected",
			"optionId": chosenOption,
		}
	} else if approved {
		outcome = map[string]any{
			"outcome":  "selected",
			"optionId": "allow_once",
		}
	} else {
		outcome = map[string]any{
			"outcome": "cancelled",
		}
	}

	if err := sess.writeJSONLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqRawID,
		"result": map[string]any{
			"outcome": outcome,
		},
	}); err != nil {
		return false, err.Error()
	}

	if m.broadcast != nil {
		m.broadcast(map[string]any{
			"type":      "acp_event",
			"event":     "permission_resolved",
			"sessionId": sess.id,
			"session":   sess.snapshot(),
		})
	}
	return true, ""
}

func (m *ACPManager) CloseSession(id string) {
	m.mu.Lock()
	sess := m.sessions[id]
	delete(m.sessions, id)
	m.mu.Unlock()
	if sess == nil {
		return
	}
	sess.mu.Lock()
	sess.closed = true
	if sess.stdin != nil {
		_ = sess.stdin.Close()
		sess.stdin = nil
	}
	sess.mu.Unlock()
	if sess.cmd != nil && sess.cmd.Process != nil {
		_ = sess.cmd.Process.Kill()
	}
}

func (m *ACPManager) CloseAll() {
	m.mu.RLock()
	ids := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		ids = append(ids, id)
	}
	m.mu.RUnlock()
	for _, id := range ids {
		m.CloseSession(id)
	}
}
