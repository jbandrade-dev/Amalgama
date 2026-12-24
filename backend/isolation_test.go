package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDiscoverIsolationRuntimesHonestCapabilities(t *testing.T) {
	runtimes := DiscoverIsolationRuntimes()
	if len(runtimes) < 5 {
		t.Fatalf("expected at least 5 runtimes, got %d", len(runtimes))
	}
	foundWorktree := false
	for _, rt := range runtimes {
		if rt.ID == "worktree-local" {
			foundWorktree = true
			if rt.IsolationLevel != "filesystem-only" || rt.SupportsLiveFork {
				t.Fatalf("worktree-local must honestly report filesystem-only and SupportsLiveFork=false: %+v", rt)
			}
		}
		if rt.ID == "host-direct" && rt.IsolationLevel != "none" {
			t.Fatalf("host-direct must report isolationLevel=none: %+v", rt)
		}
	}
	if !foundWorktree {
		t.Fatal("missing worktree-local runtime")
	}
}

func TestIsolationStorePersistenceCRUD(t *testing.T) {
	tmp := t.TempDir()
	store := NewIsolationStore(tmp)
	if len(store.ListProfiles()) < 3 {
		t.Fatal("expected built-in starter profiles")
	}

	created, err := store.UpsertProfile(IsolationProfile{
		Name:               "Custom Locked",
		Runtime:            "worktree-local",
		NetworkPolicy:      "loopback-only",
		ReadOnlyRoot:       true,
		GitProxyEnabled:    true,
		InjectVaultSecrets: true,
	})
	if err != nil {
		t.Fatalf("UpsertProfile failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, environmentsConfigFilename)); err != nil {
		t.Fatalf("expected config persisted: %v", err)
	}

	reloaded := NewIsolationStore(tmp)
	got, ok := reloaded.GetProfile(created.ID)
	if !ok || got.Name != "Custom Locked" || got.NetworkPolicy != "loopback-only" {
		t.Fatalf("reloaded profile mismatch: ok=%v got=%+v", ok, got)
	}

	if err := reloaded.DeleteProfile(created.ID); err != nil {
		t.Fatalf("DeleteProfile failed: %v", err)
	}
	if _, ok := reloaded.GetProfile(created.ID); ok {
		t.Fatal("deleted profile still exists")
	}
}
