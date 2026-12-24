//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Windows-only: the setup hook is a PowerShell script.
func TestWorktreeEnvCopyAndSetupHookLifecycle(t *testing.T) {
	parent := t.TempDir()
	repoDir := filepath.Join(parent, "demo-repo")
	if err := os.MkdirAll(repoDir, 0755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}

	// Initialize temporary git repo
	if _, err := runGitSafe(repoDir, "init"); err != nil {
		t.Fatalf("git init: %v", err)
	}
	if _, err := runGitSafe(repoDir, "config", "user.email", "test@canvas.local"); err != nil {
		t.Fatalf("git config email: %v", err)
	}
	if _, err := runGitSafe(repoDir, "config", "user.name", "Canvas Test"); err != nil {
		t.Fatalf("git config name: %v", err)
	}

	// Create tracked file + .gitignore ignoring .env*
	if err := os.WriteFile(filepath.Join(repoDir, ".gitignore"), []byte(".env\n.env.local\nsetup-marker.txt\n"), 0644); err != nil {
		t.Fatalf("write .gitignore: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# demo\n"), 0644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if _, err := runGitSafe(repoDir, "add", "."); err != nil {
		t.Fatalf("git add: %v", err)
	}
	if _, err := runGitSafe(repoDir, "commit", "-m", "initial commit"); err != nil {
		t.Fatalf("git commit: %v", err)
	}

	// Create local ignored .env files and project setup hook
	if err := os.WriteFile(filepath.Join(repoDir, ".env"), []byte("API_KEY=secret_123\n"), 0600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, ".env.local"), []byte("DEBUG=true\n"), 0600); err != nil {
		t.Fatalf("write .env.local: %v", err)
	}

	hookDir := filepath.Join(repoDir, ".canvas-infinity")
	if err := os.MkdirAll(hookDir, 0755); err != nil {
		t.Fatalf("mkdir hook dir: %v", err)
	}
	hookScript := `Write-Output "HOOK_RUNNING_OK"
Set-Content -Path (Join-Path $env:CANVAS_WORKTREE_PATH "setup-marker.txt") -Value "$env:CANVAS_ROOT_REPO|$env:CANVAS_WORKTREE_PATH"
`
	if err := os.WriteFile(filepath.Join(hookDir, "setup.ps1"), []byte(hookScript), 0644); err != nil {
		t.Fatalf("write setup.ps1: %v", err)
	}

	// Verify InspectGitRepo detects setup hook and local .env files
	status := InspectGitRepo(repoDir)
	if !status.IsGitRepo || !status.HasSetupHook {
		t.Fatalf("expected InspectGitRepo to detect repo and setup hook, got %+v", status)
	}
	if len(status.LocalEnvFiles) != 2 {
		t.Fatalf("expected 2 local env files, got %v", status.LocalEnvFiles)
	}

	// Create worktree with env copy + setup hook enabled
	wt, err := CreateGitWorktreeWithOptions(repoDir, "feat/worktree-setup-test", WorktreeCreateOptions{
		CopyEnvFiles: true,
		RunSetupHook: true,
		TimeoutSec:   20,
	})
	if err != nil {
		t.Fatalf("CreateGitWorktreeWithOptions failed: %v", err)
	}

	if wt.Setup == nil {
		t.Fatalf("expected non-nil Setup result")
	}
	if len(wt.Setup.CopiedFiles) != 2 {
		t.Fatalf("expected 2 copied env files, got %v", wt.Setup.CopiedFiles)
	}
	if !wt.Setup.HookRan || !wt.Setup.HookSuccess {
		t.Fatalf("expected setup hook to run and succeed, got %+v", wt.Setup)
	}
	if !strings.Contains(wt.Setup.HookOutput, "HOOK_RUNNING_OK") {
		t.Fatalf("expected hook stdout to contain HOOK_RUNNING_OK, got %q", wt.Setup.HookOutput)
	}

	// Verify .env content in new worktree
	envBytes, err := os.ReadFile(filepath.Join(wt.Path, ".env"))
	if err != nil || string(envBytes) != "API_KEY=secret_123\n" {
		t.Fatalf("copied .env mismatch: err=%v content=%q", err, string(envBytes))
	}

	// Verify setup hook received CANVAS_ROOT_REPO and CANVAS_WORKTREE_PATH
	markerBytes, err := os.ReadFile(filepath.Join(wt.Path, "setup-marker.txt"))
	if err != nil {
		t.Fatalf("expected setup-marker.txt written by hook: %v", err)
	}
	marker := strings.TrimSpace(string(markerBytes))
	expectedMarker := filepath.Clean(repoDir) + "|" + filepath.Clean(wt.Path)
	if !strings.EqualFold(marker, expectedMarker) {
		t.Fatalf("expected marker %q, got %q", expectedMarker, marker)
	}

	// Clean up worktree via RemoveGitWorktree
	if err := RemoveGitWorktree(repoDir, wt.Path); err != nil {
		t.Fatalf("RemoveGitWorktree failed: %v", err)
	}
	if _, err := os.Stat(wt.Path); !os.IsNotExist(err) {
		t.Fatalf("expected worktree directory to be removed, stat err=%v", err)
	}
}
