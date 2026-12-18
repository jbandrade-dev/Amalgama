package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorkspaceFilesReadWriteAndGuardrails(t *testing.T) {
	root := t.TempDir()

	written, err := WriteWorkspaceFile(root, "src/example.ts", "export const ok = true;\n")
	if err != nil {
		t.Fatalf("WriteWorkspaceFile failed: %v", err)
	}
	if written.RelativePath != "src/example.ts" || written.Size != len("export const ok = true;\n") {
		t.Fatalf("unexpected write metadata: %+v", written)
	}

	readBack, err := ReadWorkspaceFile(root, "src/example.ts")
	if err != nil {
		t.Fatalf("ReadWorkspaceFile failed: %v", err)
	}
	if readBack.Content != "export const ok = true;\n" {
		t.Fatalf("unexpected read content: %q", readBack.Content)
	}

	if _, err := ReadWorkspaceFile(root, "../outside.txt"); err == nil {
		t.Fatal("expected traversal path to be rejected")
	}
	if _, err := WriteWorkspaceFile(root, "../escape.txt", "nope"); err == nil {
		t.Fatal("expected write traversal path to be rejected")
	}
	if _, err := ReadWorkspaceFile(root, ".env"); err == nil {
		t.Fatal("expected .env read to be rejected")
	}
	if _, err := WriteWorkspaceFile(root, ".canvas-infinity-llm.json", "{}"); err == nil {
		t.Fatal("expected llm config write to be rejected")
	}
	if _, err := ReadWorkspaceFile(root, ".git/config"); err == nil {
		t.Fatal("expected .git/config read to be rejected")
	}

	// App-owned .canvas-infinity-* state files are protected at any depth and case.
	protected := []string{
		".canvas-infinity-vault.json",
		".canvas-infinity-gitguard.json",
		".canvas-infinity-sessions.json",
		".canvas-infinity-environments.json",
		".canvas-infinity-vault.json.tmp.ab12",
		".Canvas-Infinity-Vault.json",
		"sub/.canvas-infinity-vault.json",
	}
	for _, name := range protected {
		if _, err := ReadWorkspaceFile(root, name); err == nil {
			t.Fatalf("expected read of %s to be rejected", name)
		}
		if _, err := WriteWorkspaceFile(root, name, "{}"); err == nil {
			t.Fatalf("expected write of %s to be rejected", name)
		}
	}

	// Ordinary files stay accessible.
	if _, err := WriteWorkspaceFile(root, "notes/readme.md", "# hi\n"); err != nil {
		t.Fatalf("expected write of notes/readme.md to succeed: %v", err)
	}
	if _, err := ReadWorkspaceFile(root, "notes/readme.md"); err != nil {
		t.Fatalf("expected read of notes/readme.md to succeed: %v", err)
	}

	big := strings.Repeat("a", maxWorkspaceFileBytes+1)
	if _, err := WriteWorkspaceFile(root, "big.txt", big); err == nil {
		t.Fatal("expected oversized write to fail")
	}
	if _, err := os.Stat(filepath.Join(root, "big.txt")); !os.IsNotExist(err) {
		t.Fatal("oversized file should not be created")
	}
}
