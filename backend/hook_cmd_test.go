package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestHookCLIFailOpenContract(t *testing.T) {
	// Outside a Canvas pane (missing env vars): Claude must still output `{}\r\n` and exit 0.
	var out bytes.Buffer
	code := runHookCLI([]string{"claude", "--event", "PermissionRequest"}, strings.NewReader(""), &out, func(string) string {
		return ""
	})
	if code != 0 {
		t.Fatalf("expected exit code 0, got %d", code)
	}
	if out.String() != "{}\r\n" {
		t.Fatalf("expected Claude fail-open reply '{}\\r\\n', got %q", out.String())
	}

	// Unreachable port: must still exit 0 without blocking beyond connect timeout
	out.Reset()
	start := time.Now()
	code = runHookCLI([]string{"claude", "--event", "Stop"}, strings.NewReader(`{}`), &out, func(k string) string {
		switch k {
		case "CANVAS_HOOK_PORT":
			return "1"
		case "CANVAS_HOOK_TOKEN":
			return "deadbeef"
		case "CANVAS_SESSION_ID":
			return "sess-1"
		default:
			return ""
		}
	})
	if code != 0 {
		t.Fatalf("expected exit code 0 on network error, got %d", code)
	}
	if out.String() != "{}\r\n" {
		t.Fatalf("expected Claude reply even on network error, got %q", out.String())
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("hook took too long on unreachable endpoint: %v", time.Since(start))
	}
}

func TestHookEndToEndUpdatesSessionAndBroadcastsWS(t *testing.T) {
	srv := NewServer(t.TempDir())
	ts := httptest.NewServer(srv.NewMux())
	defer ts.Close()

	parsedURL, err := url.Parse(ts.URL)
	if err != nil {
		t.Fatalf("parse test server url: %v", err)
	}
	port := parsedURL.Port()
	srv.sessions.SetHookConfig(port, srv.agentToken, srv.token)

	// Register an active session in SessionManager
	sess := &Session{
		id:          "agent-hook-test",
		shell:       "powershell",
		cwd:         t.TempDir(),
		state:       "RESTING",
		stateReason: "Ready",
		lastLines:   []string{},
		createdAt:   time.Now().UnixMilli(),
	}
	srv.sessions.mu.Lock()
	srv.sessions.sessions[sess.id] = sess
	srv.sessions.mu.Unlock()

	// Verify unauthorized hook POST is rejected with 401
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/hooks/claude", strings.NewReader(`{"hook_event_name":"Stop"}`))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("unauth hook request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated hook, got %d", resp.StatusCode)
	}

	// Connect real WebSocket client
	wsURL := "ws://" + parsedURL.Host + "/ws?token=" + srv.token
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial failed: %v", err)
	}
	defer conn.Close()

	// Consume initial "init" message
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var initMsg map[string]any
	if err := conn.ReadJSON(&initMsg); err != nil {
		t.Fatalf("read init ws message: %v", err)
	}
	if initMsg["type"] != "init" {
		t.Fatalf("expected init message, got %v", initMsg["type"])
	}

	envFn := func(k string) string {
		switch k {
		case "CANVAS_HOOK_PORT":
			return port
		case "CANVAS_HOOK_TOKEN":
			return srv.agentToken
		case "CANVAS_SESSION_ID":
			return sess.id
		default:
			return ""
		}
	}

	readNextStatus := func() map[string]any {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		var msg map[string]any
		if err := conn.ReadJSON(&msg); err != nil {
			t.Fatalf("expected ws status message: %v", err)
		}
		return msg
	}

	// 1. Claude PermissionRequest -> NEEDS_YOU
	var stdout bytes.Buffer
	payload1, _ := json.Marshal(map[string]any{
		"hook_event_name": "PermissionRequest",
		"tool_name":       "Bash",
	})
	code := runHookCLI([]string{"claude"}, bytes.NewReader(payload1), &stdout, envFn)
	if code != 0 || stdout.String() != "{}\r\n" {
		t.Fatalf("unexpected claude hook result: code=%d stdout=%q", code, stdout.String())
	}
	msg1 := readNextStatus()
	if msg1["type"] != "status" || msg1["state"] != "NEEDS_YOU" || msg1["agent"] != "claude" {
		t.Fatalf("expected NEEDS_YOU status broadcast, got %+v", msg1)
	}

	// 2. Claude PreToolUse -> WORKING
	stdout.Reset()
	payload2 := `{"hook_event_name":"PreToolUse","tool_name":"Edit"}`
	code = runHookCLI([]string{"claude"}, strings.NewReader(payload2), &stdout, envFn)
	if code != 0 {
		t.Fatalf("expected exit 0, got %d", code)
	}
	msg2 := readNextStatus()
	if msg2["state"] != "WORKING" {
		t.Fatalf("expected WORKING status broadcast, got %+v", msg2)
	}

	// 3. Codex agent-turn-complete passed as CLI arg -> RESTING
	stdout.Reset()
	code = runHookCLI([]string{"codex", `{"type":"agent-turn-complete"}`}, strings.NewReader(""), &stdout, envFn)
	if code != 0 {
		t.Fatalf("expected exit 0 for codex hook, got %d", code)
	}
	msg3 := readNextStatus()
	if msg3["state"] != "RESTING" || msg3["agent"] != "codex" {
		t.Fatalf("expected codex RESTING broadcast, got %+v", msg3)
	}
}
