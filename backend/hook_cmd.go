package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	hookConnectTimeout  = 500 * time.Millisecond
	hookTotalTimeout    = 1500 * time.Millisecond
	hookStdinTimeout    = 350 * time.Millisecond
	hookMaxPayloadBytes = 64 * 1024
)

type hookConfig struct {
	source   string
	reply    string
	exitVars []string
}

func resolveHookAgent(name string) (hookConfig, bool) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "claude":
		return hookConfig{
			source:   "claude",
			reply:    "{}\r\n",
			exitVars: []string{"CLAUDE_JOB_DIR", "GROK_HOOK_EVENT", "DEVIN_PROJECT_DIR"},
		}, true
	case "codex":
		return hookConfig{
			source: "codex",
			reply:  "",
		}, true
	default:
		return hookConfig{}, false
	}
}

// runHookCLI executes `canvas-engine.exe hook <agent> [--event <name>]`.
// Contract (adapted from stablyai/orca windows-agent-hook):
//  1. For Claude, immediately write `{}\r\n` to stdout so permission hooks never fail closed.
//  2. Never block indefinitely on stdin or network; enforce 500ms connect / 1500ms total timeout.
//  3. Always return 0 so a hook error can never break or stall an AI agent's tool call.
func runHookCLI(args []string, stdin io.Reader, stdout io.Writer, getenv func(string) string) int {
	if getenv == nil {
		getenv = os.Getenv
	}
	if stdout == nil {
		stdout = os.Stdout
	}
	if stdin == nil {
		stdin = os.Stdin
	}

	agentName := ""
	explicitEvent := ""
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--event" && i+1 < len(args) {
			explicitEvent = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(arg, "--event=") {
			explicitEvent = strings.TrimPrefix(arg, "--event=")
			continue
		}
		if agentName == "" && !strings.HasPrefix(arg, "-") {
			agentName = arg
		}
	}

	cfg, known := resolveHookAgent(agentName)
	if !known {
		// Fail-open reply for unknown future agents
		_, _ = io.WriteString(stdout, "{}\r\n")
		return 0
	}

	// Step 1: Immediate fail-open reply before any I/O
	if cfg.reply != "" {
		_, _ = io.WriteString(stdout, cfg.reply)
	}

	// Step 2: Skip quietly if running outside a Canvas Infinity PTY pane
	port := strings.TrimSpace(getenv("CANVAS_HOOK_PORT"))
	token := strings.TrimSpace(getenv("CANVAS_HOOK_TOKEN"))
	sessionID := strings.TrimSpace(getenv("CANVAS_SESSION_ID"))
	if port == "" || token == "" || sessionID == "" {
		return 0
	}
	for _, veto := range cfg.exitVars {
		if strings.TrimSpace(getenv(veto)) != "" {
			return 0
		}
	}

	// Step 3: Read bounded stdin payload (or build minimal payload from --event)
	payload := readBoundedHookStdin(stdin, hookStdinTimeout, hookMaxPayloadBytes)
	if len(bytes.TrimSpace(payload)) == 0 {
		if explicitEvent != "" {
			payload, _ = json.Marshal(map[string]any{
				"hook_event_name": explicitEvent,
				"session_id":      sessionID,
			})
		} else if len(args) > 1 && cfg.source == "codex" {
			// Codex notify passes JSON payload as trailing CLI argument
			for _, a := range args[1:] {
				trimmed := strings.TrimSpace(a)
				if strings.HasPrefix(trimmed, "{") && json.Valid([]byte(trimmed)) {
					payload = []byte(trimmed)
					break
				}
			}
		}
	}
	if len(bytes.TrimSpace(payload)) == 0 {
		payload = []byte(`{}`)
	}

	// If --event was passed alongside stdin JSON, merge it cleanly
	if explicitEvent != "" && json.Valid(payload) {
		var m map[string]any
		if err := json.Unmarshal(payload, &m); err == nil && m != nil {
			if _, ok := m["hook_event_name"]; !ok {
				m["hook_event_name"] = explicitEvent
				if merged, err := json.Marshal(m); err == nil {
					payload = merged
				}
			}
		}
	}

	// Step 4: POST to loopback engine with strict timeouts
	host := strings.TrimSpace(getenv("CANVAS_HOOK_HOST"))
	if host == "" {
		host = "127.0.0.1"
	}
	endpoint := fmt.Sprintf("http://%s:%s/api/hooks/%s", host, port, cfg.source)

	client := &http.Client{
		Timeout: hookTotalTimeout,
		Transport: &http.Transport{
			DialContext: (&net.Dialer{
				Timeout: hookConnectTimeout,
			}).DialContext,
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), hookTotalTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return 0
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Session-Token", token)
	req.Header.Set("X-Canvas-Session-Id", sessionID)

	resp, err := client.Do(req)
	if err == nil && resp != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}

	return 0
}

func readBoundedHookStdin(r io.Reader, timeout time.Duration, maxBytes int64) []byte {
	if r == nil {
		return nil
	}
	// If reading from real os.Stdin and it is a terminal device, don't block waiting for input
	if f, ok := r.(*os.File); ok {
		if st, err := f.Stat(); err == nil && (st.Mode()&os.ModeCharDevice) != 0 {
			return nil
		}
	}

	ch := make(chan []byte, 1)
	go func() {
		data, _ := io.ReadAll(io.LimitReader(r, maxBytes))
		ch <- data
	}()

	select {
	case data := <-ch:
		return data
	case <-time.After(timeout):
		return nil
	}
}

type hookEventPayload struct {
	HookEventName    string `json:"hook_event_name"`
	Event            string `json:"event"`
	Type             string `json:"type"`
	NotificationType string `json:"notification_type"`
	ToolName         string `json:"tool_name"`
	Message          string `json:"message"`
	SessionID        string `json:"session_id"`
}

// mapHookEventToState translates Claude Code / Codex hook payloads into Canvas Infinity states.
func mapHookEventToState(agent string, p hookEventPayload) (state string, reason string, ok bool) {
	agentLabel := "Agent"
	switch strings.ToLower(agent) {
	case "claude":
		agentLabel = "Claude Code"
	case "codex":
		agentLabel = "Codex CLI"
	}

	ev := strings.ToLower(strings.TrimSpace(p.HookEventName))
	if ev == "" {
		ev = strings.ToLower(strings.TrimSpace(p.Event))
	}
	if ev == "" {
		ev = strings.ToLower(strings.TrimSpace(p.Type))
	}

	notif := strings.ToLower(strings.TrimSpace(p.NotificationType))
	msg := strings.TrimSpace(p.Message)
	tool := strings.TrimSpace(p.ToolName)

	switch ev {
	case "permissionrequest", "permission_request", "elicitation", "approval_required":
		if tool != "" {
			return "NEEDS_YOU", fmt.Sprintf("%s: Approve %s", agentLabel, tool), true
		}
		if msg != "" {
			return "NEEDS_YOU", fmt.Sprintf("%s: %s", agentLabel, msg), true
		}
		return "NEEDS_YOU", fmt.Sprintf("%s: Approval required", agentLabel), true

	case "notification":
		if strings.Contains(notif, "permission") || strings.Contains(notif, "elicitation") || strings.Contains(strings.ToLower(msg), "permission") || strings.Contains(strings.ToLower(msg), "approval") {
			if msg != "" {
				return "NEEDS_YOU", fmt.Sprintf("%s: %s", agentLabel, msg), true
			}
			return "NEEDS_YOU", fmt.Sprintf("%s: Needs your attention", agentLabel), true
		}
		if strings.Contains(notif, "idle") {
			return "RESTING", fmt.Sprintf("%s: Waiting for prompt", agentLabel), true
		}
		if msg != "" {
			return "NEEDS_YOU", fmt.Sprintf("%s: %s", agentLabel, msg), true
		}
		return "NEEDS_YOU", fmt.Sprintf("%s: Notification", agentLabel), true

	case "stop", "subagentstop", "agent-turn-complete", "turn_complete", "idle":
		return "RESTING", fmt.Sprintf("%s: Turn complete", agentLabel), true

	case "pretooluse", "posttooluse", "userpromptsubmit", "sessionstart", "working":
		if tool != "" {
			return "WORKING", fmt.Sprintf("%s: Running %s", agentLabel, tool), true
		}
		return "WORKING", fmt.Sprintf("%s: Working", agentLabel), true
	}

	return "", "", false
}

// HookIntegrationStatus describes local hook registration for Claude Code & Codex CLI.
type HookAgentStatus struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	ConfigPath string `json:"configPath"`
	Installed  bool   `json:"installed"`
	Snippet    string `json:"snippet"`
}

type HooksStatusResponse struct {
	ExecutablePath string            `json:"executablePath"`
	Agents         []HookAgentStatus `json:"agents"`
}

func resolveEngineExecutablePath(rootDir string) string {
	if exe, err := os.Executable(); err == nil {
		base := strings.ToLower(filepath.Base(exe))
		if strings.Contains(base, "canvas-engine") {
			return exe
		}
	}
	candidate := filepath.Join(rootDir, "backend", "canvas-engine.exe")
	if abs, err := filepath.Abs(candidate); err == nil {
		return abs
	}
	return candidate
}

func claudeHookCommand(exePath, event string) string {
	return fmt.Sprintf(`"%s" hook claude --event %s`, exePath, event)
}

func buildClaudeHookSnippet(exePath string) string {
	snippet := map[string]any{
		"hooks": map[string]any{
			"Notification": []any{
				map[string]any{
					"matcher": "",
					"hooks":   []any{map[string]any{"type": "command", "command": claudeHookCommand(exePath, "Notification")}},
				},
			},
			"PermissionRequest": []any{
				map[string]any{
					"matcher": "",
					"hooks":   []any{map[string]any{"type": "command", "command": claudeHookCommand(exePath, "PermissionRequest")}},
				},
			},
			"PreToolUse": []any{
				map[string]any{
					"matcher": "",
					"hooks":   []any{map[string]any{"type": "command", "command": claudeHookCommand(exePath, "PreToolUse")}},
				},
			},
			"Stop": []any{
				map[string]any{
					"matcher": "",
					"hooks":   []any{map[string]any{"type": "command", "command": claudeHookCommand(exePath, "Stop")}},
				},
			},
		},
	}
	b, _ := json.MarshalIndent(snippet, "", "  ")
	return string(b)
}

func buildCodexHookSnippet(exePath string) string {
	escaped := strings.ReplaceAll(exePath, `\`, `\\`)
	return fmt.Sprintf(`notify = ["%s", "hook", "codex"]`, escaped)
}

func InspectHooksStatus(rootDir string) HooksStatusResponse {
	exePath := resolveEngineExecutablePath(rootDir)
	home, _ := os.UserHomeDir()

	claudePath := filepath.Join(home, ".claude", "settings.json")
	claudeInstalled := false
	if raw, err := os.ReadFile(claudePath); err == nil {
		if strings.Contains(strings.ToLower(string(raw)), "canvas-engine") && strings.Contains(string(raw), "hook claude") {
			claudeInstalled = true
		}
	}

	codexPath := filepath.Join(home, ".codex", "config.toml")
	codexInstalled := false
	if raw, err := os.ReadFile(codexPath); err == nil {
		if strings.Contains(strings.ToLower(string(raw)), "canvas-engine") && strings.Contains(string(raw), `"codex"`) {
			codexInstalled = true
		}
	}

	return HooksStatusResponse{
		ExecutablePath: exePath,
		Agents: []HookAgentStatus{
			{
				ID:         "claude",
				Label:      "Claude Code",
				ConfigPath: claudePath,
				Installed:  claudeInstalled,
				Snippet:    buildClaudeHookSnippet(exePath),
			},
			{
				ID:         "codex",
				Label:      "Codex CLI",
				ConfigPath: codexPath,
				Installed:  codexInstalled,
				Snippet:    buildCodexHookSnippet(exePath),
			},
		},
	}
}

func InstallAgentHook(rootDir, agent string) (HooksStatusResponse, error) {
	exePath := resolveEngineExecutablePath(rootDir)
	home, err := os.UserHomeDir()
	if err != nil {
		return HooksStatusResponse{}, err
	}

	switch strings.ToLower(strings.TrimSpace(agent)) {
	case "claude":
		claudeDir := filepath.Join(home, ".claude")
		if err := os.MkdirAll(claudeDir, 0755); err != nil {
			return HooksStatusResponse{}, err
		}
		settingsPath := filepath.Join(claudeDir, "settings.json")
		settings := map[string]any{}
		if raw, err := os.ReadFile(settingsPath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			if err := json.Unmarshal(raw, &settings); err != nil {
				return HooksStatusResponse{}, fmt.Errorf("existing ~/.claude/settings.json is not valid JSON: %w", err)
			}
		}

		hooksMap, _ := settings["hooks"].(map[string]any)
		if hooksMap == nil {
			hooksMap = map[string]any{}
		}

		events := []string{"Notification", "PermissionRequest", "PreToolUse", "Stop"}
		for _, ev := range events {
			cmd := claudeHookCommand(exePath, ev)
			existingList, _ := hooksMap[ev].([]any)
			alreadyPresent := false
			for _, item := range existingList {
				b, _ := json.Marshal(item)
				if strings.Contains(strings.ToLower(string(b)), "canvas-engine") && strings.Contains(string(b), "hook claude") {
					alreadyPresent = true
					break
				}
			}
			if !alreadyPresent {
				entry := map[string]any{
					"matcher": "",
					"hooks": []any{
						map[string]any{
							"type":    "command",
							"command": cmd,
						},
					},
				}
				existingList = append(existingList, entry)
				hooksMap[ev] = existingList
			}
		}
		settings["hooks"] = hooksMap

		out, err := json.MarshalIndent(settings, "", "  ")
		if err != nil {
			return HooksStatusResponse{}, err
		}
		tmp := settingsPath + ".tmp"
		if err := os.WriteFile(tmp, append(out, '\n'), 0600); err != nil {
			return HooksStatusResponse{}, err
		}
		if err := os.Rename(tmp, settingsPath); err != nil {
			return HooksStatusResponse{}, err
		}

	case "codex":
		codexDir := filepath.Join(home, ".codex")
		if err := os.MkdirAll(codexDir, 0755); err != nil {
			return HooksStatusResponse{}, err
		}
		configPath := filepath.Join(codexDir, "config.toml")
		line := buildCodexHookSnippet(exePath)

		existing := ""
		if raw, err := os.ReadFile(configPath); err == nil {
			existing = string(raw)
		}
		if !strings.Contains(strings.ToLower(existing), "canvas-engine") {
			if strings.Contains(existing, "\nnotify =") || strings.HasPrefix(strings.TrimSpace(existing), "notify =") {
				return HooksStatusResponse{}, fmt.Errorf("~/.codex/config.toml already defines a custom notify hook; copy the snippet manually to avoid overwriting it")
			}
			var sb strings.Builder
			sb.WriteString("# Canvas Infinity native agent hook\n")
			sb.WriteString(line)
			sb.WriteString("\n")
			if strings.TrimSpace(existing) != "" {
				sb.WriteString("\n")
				sb.WriteString(existing)
			}
			tmp := configPath + ".tmp"
			if err := os.WriteFile(tmp, []byte(sb.String()), 0600); err != nil {
				return HooksStatusResponse{}, err
			}
			if err := os.Rename(tmp, configPath); err != nil {
				return HooksStatusResponse{}, err
			}
		}

	default:
		return HooksStatusResponse{}, fmt.Errorf("unsupported hook agent: %s", agent)
	}

	return InspectHooksStatus(rootDir), nil
}
