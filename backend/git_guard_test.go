package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGitGuardProtectedBranchForcePushSecretsAndGrants(t *testing.T) {
	tmp := t.TempDir()
	mgr := NewGitGuardManager(tmp)

	// Protected branch blocked without grant
	d1 := mgr.EvaluatePush(GitPushEvalRequest{Branch: "main"})
	if d1.Allowed || d1.Rule != "protected_branch_blocked" {
		t.Fatalf("expected protected_branch_blocked, got %+v", d1)
	}

	// Single-use grant allows once then consumes
	grant, err := mgr.ApproveGrant("main", "Hotfix release", 300)
	if err != nil {
		t.Fatalf("ApproveGrant failed: %v", err)
	}
	d2 := mgr.EvaluatePush(GitPushEvalRequest{Branch: "main"})
	if !d2.Allowed || d2.GrantID != grant.ID {
		t.Fatalf("expected grant_consumed allow, got %+v", d2)
	}
	d3 := mgr.EvaluatePush(GitPushEvalRequest{Branch: "main"})
	if d3.Allowed {
		t.Fatal("expected second push to be blocked after grant consumed")
	}

	// Force push blocked
	dForce := mgr.EvaluatePush(GitPushEvalRequest{Branch: "feat/x", ForcePush: true})
	if dForce.Allowed || dForce.Rule != "force_push_blocked" {
		t.Fatalf("expected force_push_blocked, got %+v", dForce)
	}

	// Secret leak blocked without echoing raw secret
	rawSecret := "sk-ant-api03-supersecretdemo999999"
	dSecret := mgr.EvaluatePush(GitPushEvalRequest{
		Branch:     "feat/x",
		DiffSample: "+const KEY = '" + rawSecret + "';",
	})
	if dSecret.Allowed || !strings.HasPrefix(dSecret.Rule, "secret_leak_blocked:") {
		t.Fatalf("expected secret_leak_blocked, got %+v", dSecret)
	}
	if strings.Contains(dSecret.Reason, rawSecret) {
		t.Fatal("raw secret must never be echoed in decision reason")
	}

	// Clean feature branch allowed
	dOk := mgr.EvaluatePush(GitPushEvalRequest{Branch: "feat/x"})
	if !dOk.Allowed {
		t.Fatalf("expected feature branch push allowed, got %+v", dOk)
	}

	// Hook install refuses non-git repo, succeeds in .git repo
	if _, err := mgr.InstallPrePushHook(tmp, false); err == nil {
		t.Fatal("expected non-git dir hook install to fail")
	}
	_ = os.MkdirAll(filepath.Join(tmp, ".git"), 0755)
	hookPath, err := mgr.InstallPrePushHook(tmp, false)
	if err != nil {
		t.Fatalf("InstallPrePushHook failed: %v", err)
	}
	if _, err := os.Stat(hookPath); err != nil {
		t.Fatalf("expected pre-push hook written: %v", err)
	}
}
