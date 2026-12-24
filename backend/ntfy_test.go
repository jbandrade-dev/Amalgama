package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestNtfyPersistenceAndTokenRedaction(t *testing.T) {
	dir := t.TempDir()
	n := NewNtfyNotifier(dir)

	saved, err := n.Update(NtfyConfig{
		Enabled:          true,
		ServerURL:        "https://ntfy.example.com/",
		Topic:            "/torre-alerts",
		Token:            "tk_supersecret_value_1234",
		NotifyOnNeedsYou: true,
		NotifyOnExit:     true,
		CooldownSec:      45,
	})
	if err != nil {
		t.Fatalf("Update failed: %v", err)
	}
	if saved.Token != "tk_...1234" {
		t.Fatalf("expected masked token tk_...1234, got %q", saved.Token)
	}
	if !saved.HasToken || saved.Topic != "torre-alerts" || saved.ServerURL != "https://ntfy.example.com" {
		t.Fatalf("unexpected saved config: %#v", saved)
	}

	// Passing back masked placeholder must preserve underlying raw secret
	saved2, err := n.Update(NtfyConfig{
		Enabled:          true,
		ServerURL:        saved.ServerURL,
		Topic:            saved.Topic,
		Token:            saved.Token,
		NotifyOnNeedsYou: true,
		NotifyOnExit:     false,
		CooldownSec:      20,
	})
	if err != nil {
		t.Fatalf("second Update failed: %v", err)
	}
	if saved2.Token != "tk_...1234" {
		t.Fatalf("expected masked token preserved, got %q", saved2.Token)
	}

	reloaded := NewNtfyNotifier(dir)
	if reloaded.cfg.Token != "tk_supersecret_value_1234" {
		t.Fatalf("expected raw token reloaded from disk, got %q", reloaded.cfg.Token)
	}
	if _, err := os.Stat(filepath.Join(dir, ntfyConfigFilename)); err != nil {
		t.Fatalf("expected persisted config file: %v", err)
	}
}

func TestNtfySendTestAndCooldown(t *testing.T) {
	var hits atomic.Int32
	var gotAuth string
	var gotTitle string
	var gotBody string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		gotAuth = r.Header.Get("Authorization")
		gotTitle = r.Header.Get("Title")
		raw, _ := io.ReadAll(r.Body)
		gotBody = string(raw)
		if !strings.HasSuffix(r.URL.Path, "/my-topic") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	dir := t.TempDir()
	n := NewNtfyNotifier(dir)
	_, err := n.Update(NtfyConfig{
		Enabled:          true,
		ServerURL:        srv.URL,
		Topic:            "my-topic",
		Token:            "tk_1234567890",
		NotifyOnNeedsYou: true,
		CooldownSec:      60,
	})
	if err != nil {
		t.Fatalf("Update failed: %v", err)
	}

	res := n.SendTest(nil)
	if !res.Ok || res.Status != 200 {
		t.Fatalf("expected SendTest ok, got %#v", res)
	}
	if gotAuth != "Bearer tk_1234567890" || !strings.Contains(gotTitle, "Teste") || gotBody == "" {
		t.Fatalf("unexpected headers/body: auth=%q title=%q body=%q", gotAuth, gotTitle, gotBody)
	}

	// Second synchronous cooldown test through NotifyStateTransition (cooldown check happens before goroutine)
	n.NotifyStateTransition("s1", "Agent 1", "Needs confirmation", "NEEDS_YOU")
	n.NotifyStateTransition("s1", "Agent 1", "Needs confirmation again", "NEEDS_YOU")
	// At most 1 async send should have been scheduled for s1:NEEDS_YOU within 60s cooldown
	n.mu.Lock()
	_, recorded := n.lastSentByID["s1:NEEDS_YOU"]
	n.mu.Unlock()
	if !recorded {
		t.Fatalf("expected cooldown key recorded")
	}
}
