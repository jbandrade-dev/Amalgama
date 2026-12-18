package main

import (
	"slices"
	"strings"
	"testing"
)

func TestBuildSessionLLMEnv(t *testing.T) {
	if got := BuildSessionLLMEnv("4578", "0123456789abcdef9999", "term-1", ""); got != nil {
		t.Fatalf("expected nil env when llmRoute is empty, got %#v", got)
	}

	env := BuildSessionLLMEnv("4578", "0123456789abcdef9999", "term-1", "coding-fast")
	expectedKey := SessionGatewayKey("term-1", "0123456789abcdef9999")
	if strings.Contains(expectedKey, "0123456789abcdef") { // gitleaks:allow (fake fixture)
		t.Fatalf("gateway key must not leak the UI token prefix: %q", expectedKey)
	}
	want := []string{
		"OPENAI_BASE_URL=http://127.0.0.1:4578/v1",
		"OPENAI_API_KEY=" + expectedKey,
		"ANTHROPIC_BASE_URL=http://127.0.0.1:4578",
		"ANTHROPIC_API_KEY=" + expectedKey,
		"GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:4578",
		"GEMINI_API_KEY=" + expectedKey,
		"CANVAS_LLM_ROUTE=coding-fast",
	}

	for _, entry := range want {
		if !slices.Contains(env, entry) {
			t.Fatalf("missing expected env %q in %#v", entry, env)
		}
	}
}

func TestSessionManagerSetAndGetSessionRoute(t *testing.T) {
	sm := NewSessionManager(func(any) {})
	sm.sessions["card-9"] = &Session{id: "card-9", llmRoute: "initial-route"}

	if got := sm.GetSessionRoute("card-9"); got != "initial-route" {
		t.Fatalf("expected initial-route, got %q", got)
	}
	if ok := sm.SetSessionLLMRoute("card-9", "deep-reasoning"); !ok {
		t.Fatalf("expected SetSessionLLMRoute to return true")
	}
	if got := sm.GetSessionRoute("card-9"); got != "deep-reasoning" {
		t.Fatalf("expected deep-reasoning, got %q", got)
	}
	if ok := sm.SetSessionLLMRoute("missing", "x"); ok {
		t.Fatalf("expected false for unknown session")
	}
}
