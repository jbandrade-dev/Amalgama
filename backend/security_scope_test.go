package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestIsLoopbackHost(t *testing.T) {
	cases := map[string]bool{
		"127.0.0.1:4578":        true,
		"localhost:4578":        true,
		"LOCALHOST":             true,
		"[::1]:4578":            true,
		"127.0.0.1":             true,
		"evil.example.com:4578": false,
		"127.0.0.1.nip.io:4578": false,
		"192.168.0.10:4578":     false,
		"":                      false,
	}
	for host, want := range cases {
		if got := isLoopbackHost(host); got != want {
			t.Errorf("isLoopbackHost(%q) = %v, want %v", host, got, want)
		}
	}
}

func TestRebindingHostIsRejected(t *testing.T) {
	srv := NewServer(t.TempDir())
	ts := httptest.NewServer(srv.NewMux())
	defer ts.Close()

	for _, path := range []string{"/api/bootstrap", "/api/health", "/v1/models"} {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		req.Host = "attacker.example.com:4578"
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s with foreign Host: expected 403, got %d", path, resp.StatusCode)
		}
	}
}

func TestBootstrapOmitsTokenWhenProvidedByShell(t *testing.T) {
	t.Setenv(uiTokenEnvVar, strings.Repeat("a", 64))
	srv := NewServer(t.TempDir())
	if !srv.tokenFromEnv || srv.token != strings.Repeat("a", 64) {
		t.Fatalf("expected UI token from %s", uiTokenEnvVar)
	}
	ts := httptest.NewServer(srv.NewMux())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/api/bootstrap")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if _, ok := body["token"]; ok {
		t.Fatalf("bootstrap must not disclose the UI token when %s is set", uiTokenEnvVar)
	}
}

func TestShortUITokenEnvIsIgnored(t *testing.T) {
	t.Setenv(uiTokenEnvVar, "short")
	srv := NewServer(t.TempDir())
	if srv.tokenFromEnv || srv.token == "short" {
		t.Fatal("a short CANVAS_UI_TOKEN must be ignored")
	}
}

func TestAgentTokenScope(t *testing.T) {
	srv := NewServer(t.TempDir())
	if srv.agentToken == "" || srv.agentToken == srv.token {
		t.Fatal("agent token must be set and differ from the UI token")
	}
	ts := httptest.NewServer(srv.NewMux())
	defer ts.Close()

	do := func(method, path, token, body string) int {
		req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
		req.Header.Set("X-Session-Token", token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	// The agent token must not reach privileged UI routes.
	privileged := []struct{ method, path, body string }{
		{http.MethodPost, "/api/git/guard/approve", `{"branch":"main","reason":"x","ttlSec":60}`},
		{http.MethodGet, "/api/git/guard", ""},
		{http.MethodGet, "/api/vault/config", ""},
		{http.MethodPost, "/api/vault/test", `{"address":"http://127.0.0.1:1"}`},
		{http.MethodGet, "/api/isolation/profiles", ""},
		{http.MethodGet, "/api/fs/browse", ""},
		{http.MethodGet, "/ws", ""},
	}
	for _, c := range privileged {
		if code := do(c.method, c.path, srv.agentToken, c.body); code != http.StatusUnauthorized {
			t.Errorf("agent token on %s %s: expected 401, got %d", c.method, c.path, code)
		}
	}

	// The agent token is accepted where agents legitimately need it.
	if code := do(http.MethodPost, "/mcp", srv.agentToken, `{"jsonrpc":"2.0","id":1,"method":"ping"}`); code == http.StatusUnauthorized {
		t.Errorf("agent token rejected on /mcp")
	}
	if code := do(http.MethodPost, "/api/hooks/claude", srv.agentToken, `{"hook_event_name":"Stop"}`); code == http.StatusUnauthorized {
		t.Errorf("agent token rejected on /api/hooks/claude")
	}
}
