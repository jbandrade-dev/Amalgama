package main

import (
	"strings"
	"testing"
)

func TestSessionLedgerCheckpointAndForkLineage(t *testing.T) {
	tmp := t.TempDir()
	ledger := NewSessionLedgerStore(tmp)

	rec, cp, err := ledger.CreateCheckpoint(
		CheckpointRequest{
			SourceSessionID: "term_1",
			Title:           "Auth Refactor",
			Label:           "Before Migration",
			Summary:         "Tests passing locally",
			LastLines:       []string{"PASS ok 1.2s", "Ready for migration"},
			LLMRoute:        "coding-fast",
		},
		nil,
		GitRepoStatus{IsGitRepo: false, Branch: "feat/auth"},
	)
	if err != nil {
		t.Fatalf("CreateCheckpoint failed: %v", err)
	}
	if len(rec.Checkpoints) != 1 || cp.Label != "Before Migration" {
		t.Fatalf("unexpected checkpoint record: %+v", rec)
	}

	forked, err := ledger.ForkFromSession(tmp, rec.ID, ForkSessionRequest{
		CheckpointID:   cp.ID,
		Title:          "Auth Alt Experiment",
		CreateWorktree: false,
	})
	if err != nil {
		t.Fatalf("ForkFromSession failed: %v", err)
	}
	if forked.ParentID != rec.ID || forked.ForkedFromCheckpointID != cp.ID {
		t.Fatalf("lineage mismatch: %+v", forked)
	}
	if !strings.Contains(forked.HandoffPrompt, "Before Migration") || !strings.Contains(forked.HandoffPrompt, "Tests passing locally") {
		t.Fatalf("expected checkpoint details in handoffPrompt, got %q", forked.HandoffPrompt)
	}

	reloaded := NewSessionLedgerStore(tmp)
	if len(reloaded.ListRecords()) != 2 {
		t.Fatalf("expected 2 persisted ledger records, got %d", len(reloaded.ListRecords()))
	}
}
