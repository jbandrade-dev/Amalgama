package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestACPManagerDiscoverPresets(t *testing.T) {
	adapters := DiscoverACPAdapters()
	if len(adapters) < 4 {
		t.Fatalf("expected at least 4 ACP presets, got %d", len(adapters))
	}
	foundClaude := false
	for _, a := range adapters {
		if a.ID == "claude-acp" && a.Command == "claude-agent-acp" {
			foundClaude = true
		}
	}
	if !foundClaude {
		t.Fatal("missing claude-acp preset")
	}
}

func TestACPManagerMockStdioLifecycleAndPermissionStaleGuard(t *testing.T) {
	// Spawn a lightweight inline Python/PowerShell/Go? No external test script dependency:
	// use `go run` or check if node is available to verify protocol parsing directly without relying on PATH binaries in unit tests.
	sess := &ACPSession{
		id:           "acp_test",
		adapterID:    "mock",
		state:        "RESTING",
		pendingCalls: make(map[string]chan rpcResponseMsg),
	}
	var hookState string
	mgr := newACPManager(nil, func(sessionID, title, reason, state string) {
		hookState = state
	}, "http://127.0.0.1:4578/mcp", "tok")
	mgr.sessions[sess.id] = sess

	// Simulate inbound session/request_permission JSON-RPC request
	mgr.handleInboundRequest(sess, rpcEnvelope{
		JSONRPC: "2.0",
		ID:      []byte(`99`),
		Method:  "session/request_permission",
		Params:  []byte(`{"sessionId":"remote_1","toolCall":{"title":"Run npm test","toolName":"bash","rawInput":{"command":"npm test"}},"options":[{"optionId":"allow_once","name":"Allow Once","kind":"allow_once"},{"optionId":"reject_once","name":"Reject","kind":"reject_once"}]}`),
	})

	snap := sess.snapshot()
	if snap.State != "NEEDS_YOU" || snap.PendingPermission == nil {
		t.Fatalf("expected NEEDS_YOU with pendingPermission, got %+v", snap)
	}
	if hookState != "NEEDS_YOU" {
		t.Fatalf("expected attention hook NEEDS_YOU, got %q", hookState)
	}

	// Wrong permissionId must return stale_permission
	ok, reason := mgr.RespondPermission(sess.id, "perm_wrong", "", true)
	if ok || reason != "stale_permission" {
		t.Fatalf("expected stale_permission, got ok=%v reason=%q", ok, reason)
	}

	// Valid notification update
	mgr.handleInboundNotification(sess, rpcEnvelope{
		JSONRPC: "2.0",
		Method:  "session/update",
		Params:  []byte(`{"sessionId":"remote_1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Working on tests"}}}`),
	})
	snap2 := sess.snapshot()
	if len(snap2.Events) == 0 || !strings.Contains(snap2.Events[len(snap2.Events)-1].Text, "Working on tests") {
		t.Fatalf("expected session/update event recorded, got %+v", snap2.Events)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := mgr.StartSession(ctx, StartACPSessionRequest{Command: ""}); err == nil {
		t.Fatal("expected empty command to error")
	}
}
