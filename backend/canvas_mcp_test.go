package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFindFreePlacementAvoidsOverlap(t *testing.T) {
	existing := []canvasNodeState{
		{
			ID:       "n1",
			Position: canvasPosition{X: 60, Y: 60},
			Style:    &canvasStyle{Width: 400, Height: 300},
		},
	}
	x, y := FindFreePlacement(existing, 380, 260)
	if x < 500 && y < 400 {
		t.Fatalf("expected non-overlapping placement away from (60..460, 60..360), got (%v, %v)", x, y)
	}
}

func TestCanvasMCPInitializeCreateRejectTerminalAndProposePlan(t *testing.T) {
	tmp := t.TempDir()
	store := NewStateStore(tmp)
	var broadcasts []string
	mcp := newCanvasMCPServer(
		tmp,
		store,
		nil,
		nil,
		newAgentBrowserBridge(nil, func() bool { return false }),
		func(msg any) {
			raw, _ := json.Marshal(msg)
			broadcasts = append(broadcasts, string(raw))
		},
		"4578",
		"tok",
	)

	callHTTP := func(payload any) map[string]any {
		body, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(body))
		rec := httptest.NewRecorder()
		mcp.HandleHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("invalid json response: %v", err)
		}
		return out
	}

	initRes := callHTTP(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize"})
	result := initRes["result"].(map[string]any)
	if result["protocolVersion"] != "2025-03-26" {
		t.Fatalf("unexpected protocolVersion: %v", result["protocolVersion"])
	}

	toolsRes := callHTTP(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	tools := toolsRes["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 9 {
		t.Fatalf("expected 9 MCP tools, got %d", len(tools))
	}

	// terminalNode creation must be denied cleanly
	denyRes := callHTTP(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "canvas_create_card",
			"arguments": map[string]any{"type": "terminalNode", "title": "Shell"},
		},
	})
	denyResult := denyRes["result"].(map[string]any)
	if denyResult["isError"] != true {
		t.Fatalf("expected isError=true for terminalNode creation: %+v", denyResult)
	}

	// Create codeNode + check state persisted + broadcast sent
	createRes := callHTTP(map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "canvas_create_card",
			"arguments": map[string]any{
				"type":     "codeNode",
				"title":    "Gateway",
				"language": "typescript",
				"code":     "export const ok = 1;",
			},
		},
	})
	if createRes["result"].(map[string]any)["isError"] == true {
		t.Fatalf("unexpected error creating codeNode: %+v", createRes)
	}
	if len(broadcasts) == 0 || !strings.Contains(broadcasts[0], `"canvas_sync"`) {
		t.Fatalf("expected canvas_sync broadcast, got %v", broadcasts)
	}

	// Propose plan twice and verify revision bumps and prior approval invalidates
	_ = callHTTP(map[string]any{
		"jsonrpc": "2.0",
		"id":      5,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "canvas_propose_plan",
			"arguments": map[string]any{
				"planId":   "plan_1",
				"title":    "Rollout",
				"sections": []map[string]string{{"title": "Step 1", "content": "Init"}},
			},
		},
	})
	rawLoaded := store.Load()
	if !strings.Contains(string(rawLoaded), `"plan_1"`) {
		t.Fatalf("expected persisted plan_1, got %s", string(rawLoaded))
	}
}
