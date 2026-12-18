package main

import (
	"testing"
)

func TestOSCTitleTrackerAcrossSplitChunks(t *testing.T) {
	var tracker OSCTitleTracker

	// Split across BEL terminator
	title, changed := tracker.Ingest([]byte("hello \x1b]0;✳ Clau"))
	if changed || title != "" {
		t.Fatalf("expected no title yet on incomplete OSC, got %q (changed=%v)", title, changed)
	}
	title, changed = tracker.Ingest([]byte("de Code\x07 prompt"))
	if !changed || title != "✳ Claude Code" {
		t.Fatalf("expected '✳ Claude Code', got %q (changed=%v)", title, changed)
	}

	// ST terminator (\x1b\\) split across chunks with OSC 2
	title, changed = tracker.Ingest([]byte("\x1b]2;⠋ Thinking\x1b"))
	if changed {
		t.Fatalf("expected wait for ST backslash, got changed=true (%q)", title)
	}
	title, changed = tracker.Ingest([]byte("\\more output"))
	if !changed || title != "⠋ Thinking" {
		t.Fatalf("expected '⠋ Thinking', got %q (changed=%v)", title, changed)
	}

	// Non-title OSC (e.g. OSC 7 cwd) should not overwrite title
	title, changed = tracker.Ingest([]byte("\x1b]7;file://host/path\x07"))
	if changed || title != "⠋ Thinking" {
		t.Fatalf("expected OSC 7 to preserve previous title, got %q (changed=%v)", title, changed)
	}
}

func TestAgentRuleEngineClaudeTransitions(t *testing.T) {
	eng := defaultAgentRuleEngine

	// 1. Claude working via braille spinner title
	m := eng.Evaluate(RuleEvalInput{
		Title: "⠋ Refactoring auth.ts",
		Quiet: false,
	})
	if !m.Matched || m.AgentID != "claude" || m.State != "WORKING" {
		t.Fatalf("expected claude WORKING from spinner title, got %+v", m)
	}

	// 2. Claude idle via ✳ title
	m = eng.Evaluate(RuleEvalInput{
		Title: "✳ Claude Code",
		Quiet: true,
	})
	if !m.Matched || m.AgentID != "claude" || m.State != "RESTING" {
		t.Fatalf("expected claude RESTING from ✳ title, got %+v", m)
	}

	// 3. Claude ASCII rest title "* "
	m = eng.Evaluate(RuleEvalInput{
		Title: "* Claude Code",
		Quiet: true,
	})
	if !m.Matched || m.AgentID != "claude" || m.State != "RESTING" {
		t.Fatalf("expected claude RESTING from '* ' title, got %+v", m)
	}

	// 4. Claude login menu overrides idle title
	loginText := "Welcome to Claude Code\nSelect login method:\n> 1. Claude account with subscription\n  2. Anthropic Console account"
	m = eng.Evaluate(RuleEvalInput{
		Title:     "✳ Claude Code",
		CleanText: loginText,
		Lines:     extractCleanLines([]byte(loginText), 10),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "claude" || m.State != "NEEDS_YOU" {
		t.Fatalf("expected claude NEEDS_YOU on login menu, got %+v", m)
	}

	// 5. Claude theme picker
	themeText := "Choose the text style that looks best with your terminal\nDark mode\nLight mode"
	m = eng.Evaluate(RuleEvalInput{
		CleanText: themeText,
		Lines:     extractCleanLines([]byte(themeText), 10),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "claude" || m.State != "NEEDS_YOU" {
		t.Fatalf("expected claude NEEDS_YOU on theme picker, got %+v", m)
	}

	// 6. Claude approval prompt
	permText := "Bash(npm test)\nDo you want to proceed?\n1. Yes\n2. Yes, and don't ask again"
	m = eng.Evaluate(RuleEvalInput{
		Title:     "✳ Claude Code",
		CleanText: permText,
		Lines:     extractCleanLines([]byte(permText), 10),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "claude" || m.State != "NEEDS_YOU" {
		t.Fatalf("expected claude NEEDS_YOU on permission prompt, got %+v", m)
	}
}

func TestAgentRuleEngineCodexAndOtherAgents(t *testing.T) {
	eng := defaultAgentRuleEngine

	// Codex plan confirmation menu
	codexPlan := "Implement this plan?\n1. Yes, implement\n2. No, stay in Plan mode\nEnter select · Esc back"
	m := eng.Evaluate(RuleEvalInput{
		CleanText: codexPlan,
		Lines:     extractCleanLines([]byte(codexPlan), 10),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "codex" || m.State != "NEEDS_YOU" {
		t.Fatalf("expected codex NEEDS_YOU on plan menu, got %+v", m)
	}

	// Codex provisional loading
	codexLoading := "OpenAI Codex (v0.157)\nmodel: loading\nstarting daemon"
	m = eng.Evaluate(RuleEvalInput{
		CleanText: codexLoading,
		Lines:     extractCleanLines([]byte(codexLoading), 10),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "codex" || m.State != "WORKING" {
		t.Fatalf("expected codex WORKING during provisional loading, got %+v", m)
	}

	// Codex ready header when quiet
	codexReady := "OpenAI Codex (v0.158)\nmodel: gpt-5-codex\ndirectory: D:\\repo"
	m = eng.Evaluate(RuleEvalInput{
		CleanText: codexReady,
		Lines:     extractCleanLines([]byte(codexReady), 10),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "codex" || m.State != "RESTING" {
		t.Fatalf("expected codex RESTING on ready header, got %+v", m)
	}

	// Cursor approval menu
	cursorMenu := "Run this command?\n  Run (once) (enter)\n  Skip & tell the agent (esc)"
	m = eng.Evaluate(RuleEvalInput{
		CleanText: cursorMenu,
		Lines:     extractCleanLines([]byte(cursorMenu), 10),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "cursor" || m.State != "NEEDS_YOU" {
		t.Fatalf("expected cursor NEEDS_YOU on approval menu, got %+v", m)
	}

	// OpenCode native title
	m = eng.Evaluate(RuleEvalInput{
		Title: "OC | refactor-api",
		Quiet: true,
	})
	if !m.Matched || m.AgentID != "opencode" || m.State != "RESTING" {
		t.Fatalf("expected opencode RESTING from OSC title, got %+v", m)
	}

	// Generic PowerShell prompt fallback
	psPrompt := "PS D:\\jotabdev\\canvas-infinity> "
	m = eng.Evaluate(RuleEvalInput{
		CleanText: psPrompt,
		Lines:     extractCleanLines([]byte(psPrompt), 5),
		Quiet:     true,
	})
	if !m.Matched || m.AgentID != "generic" || m.State != "RESTING" {
		t.Fatalf("expected generic RESTING on PowerShell prompt, got %+v", m)
	}
}
