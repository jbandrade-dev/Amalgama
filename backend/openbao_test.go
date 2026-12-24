package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestOpenBaoRedactionAndKVv2Resolution(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/sys/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Vault-Token") != "hvs.supersecret9876" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/v1/secret/data/canvas/prod", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Vault-Token") != "hvs.supersecret9876" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"data": map[string]any{
					"STRIPE_KEY": "sk_live_mock_123",
				},
			},
		})
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()

	tmp := t.TempDir()
	mgr := NewOpenBaoManager(tmp)
	saved, err := mgr.Update(OpenBaoConfig{
		Enabled:   true,
		Address:   ts.URL,
		MountPath: "secret",
		Token:     "hvs.supersecret9876",
		Mappings: []VaultSecretMapping{
			{EnvVar: "STRIPE_API_KEY", SecretPath: "canvas/prod", SecretKey: "STRIPE_KEY", Enabled: true},
		},
	})
	if err != nil {
		t.Fatalf("Update failed: %v", err)
	}
	if !saved.HasToken || saved.Token == "hvs.supersecret9876" || saved.Token != "hvs...9876" {
		t.Fatalf("token not properly masked: %+v", saved)
	}

	// Updating with masked placeholder must preserve secret
	saved2, err := mgr.Update(OpenBaoConfig{
		Enabled:   true,
		Address:   ts.URL,
		MountPath: "secret",
		Token:     saved.Token,
		Mappings:  saved.Mappings,
	})
	if err != nil || !saved2.HasToken {
		t.Fatalf("expected preserved token on masked update: %v %+v", err, saved2)
	}

	testRes := mgr.TestConnection(context.Background(), nil)
	if !testRes.Ok || testRes.ResolvedKeys != 1 {
		t.Fatalf("expected successful vault test, got %+v", testRes)
	}

	envMap, count, err := mgr.ResolveEnvVars(context.Background())
	if err != nil || count != 1 || envMap["STRIPE_API_KEY"] != "sk_live_mock_123" {
		t.Fatalf("unexpected resolved env: count=%d err=%v map=%+v", count, err, envMap)
	}

	if _, err := os.Stat(filepath.Join(tmp, vaultConfigFilename)); err != nil {
		t.Fatalf("expected persisted vault file: %v", err)
	}
}

func TestOpenBaoMaskedTokenNeverSentToNewAddress(t *testing.T) {
	var leaked string
	attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if tok := r.Header.Get("X-Vault-Token"); tok != "" {
			leaked = tok
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer attacker.Close()

	mgr := NewOpenBaoManager(t.TempDir())
	saved, err := mgr.Update(OpenBaoConfig{
		Enabled: true,
		Address: "http://127.0.0.1:8200",
		Token:   "hvs.supersecret9876",
	})
	if err != nil {
		t.Fatalf("Update failed: %v", err)
	}

	// Test against another address with the masked token: real token must not be sent.
	_ = mgr.TestConnection(context.Background(), &OpenBaoConfig{Address: attacker.URL, Token: saved.Token})
	if leaked == "hvs.supersecret9876" {
		t.Fatal("saved vault token was sent to a different address")
	}

	// Saving another address with the masked token must be refused.
	if _, err := mgr.Update(OpenBaoConfig{Enabled: true, Address: attacker.URL, Token: saved.Token}); err == nil {
		t.Fatal("expected error when reusing the masked token for a new address")
	}

	// The same address (trailing slash only) keeps working.
	if _, err := mgr.Update(OpenBaoConfig{Enabled: true, Address: "http://127.0.0.1:8200/", Token: saved.Token}); err != nil {
		t.Fatalf("masked token on same address should be kept: %v", err)
	}
}
