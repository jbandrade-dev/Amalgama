package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestValidateLoopbackBrowserURL(t *testing.T) {
	valid := []string{
		"http://localhost:3000",
		"http://127.0.0.1:4578/app",
		"https://localhost:8443/login",
		"http://[::1]:5173",
	}
	for _, u := range valid {
		if err := ValidateLoopbackBrowserURL(u); err != nil {
			t.Fatalf("expected valid loopback URL %q, got %v", u, err)
		}
	}

	invalid := []string{
		"",
		"https://example.com",
		"https://chatgpt.com",
		"file:///C:/Windows/System32",
		"javascript:alert(1)",
	}
	for _, u := range invalid {
		if err := ValidateLoopbackBrowserURL(u); err == nil {
			t.Fatalf("expected non-loopback/unsafe URL %q to be rejected", u)
		}
	}
}

func TestAgentBrowserLoopbackHTTPSnapshotFallback(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Local App</title></head><body><a href="/docs">Docs</a><button>Run Build</button><input name="q" /></body></html>`))
	}))
	defer ts.Close()

	bridge := newAgentBrowserBridge(nil, func() bool { return false })
	res, err := bridge.ExecuteAction(context.Background(), BrowserActionRequest{
		Mode:   "http",
		Action: "snapshot",
		URL:    ts.URL,
	})
	if err != nil {
		t.Fatalf("ExecuteAction loopback snapshot failed: %v", err)
	}
	if !res.Ok || res.Title != "Local App" || len(res.Elements) != 3 {
		t.Fatalf("unexpected snapshot result: %+v", res)
	}
	if res.Elements[0].Ref != "@e1" || res.Elements[1].Ref != "@e2" {
		t.Fatalf("expected sequential @eN refs, got %+v", res.Elements)
	}
}
