package main

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

type wsInboundMsg struct {
	Type               string          `json:"type"`
	RequestID          string          `json:"requestId"`
	ID                 string          `json:"id"`
	IncarnationID      string          `json:"incarnationId"`
	AttentionID        string          `json:"attentionId"`
	Shell              string          `json:"shell"`
	Cwd                string          `json:"cwd"`
	Cols               int16           `json:"cols"`
	Rows               int16           `json:"rows"`
	Data               string          `json:"data"`
	ForceRestart       bool            `json:"forceRestart"`
	LLMRoute           string          `json:"llmRoute"`
	StartupCommand     string          `json:"startupCommand"`
	IsolationProfileID string          `json:"isolationProfileId"`
	InjectVaultSecrets bool            `json:"injectVaultSecrets"`
	Result             json.RawMessage `json:"result"`
	Error              string          `json:"error"`
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(256 * 1024)
	_ = conn.SetReadDeadline(time.Now().Add(60 * time.Second))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(60 * time.Second))
		return nil
	})

	client := newWSClient(conn)
	// Snapshot first, then enqueue init under the lock that publishes the client,
	// so init is always the first message it receives.
	initMsg := map[string]any{
		"type":     "init",
		"sessions": s.sessions.ListSnapshots(true),
	}
	s.clientsMu.Lock()
	s.clients[client] = struct{}{}
	_ = client.sendJSON(initMsg)
	s.clientsMu.Unlock()

	defer s.removeClient(client)

	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(60 * time.Second))

		var msg wsInboundMsg
		if err := json.Unmarshal(raw, &msg); err != nil {
			continue
		}

		switch msg.Type {
		case "spawn":
			if msg.ID == "" {
				continue
			}
			spawnOpts := SessionSpawnOptions{
				IsolationProfileID: strings.TrimSpace(msg.IsolationProfileID),
			}
			useVault := msg.InjectVaultSecrets
			var warnings []string
			if spawnOpts.IsolationProfileID != "" {
				if prof, ok := s.isolation.GetProfile(spawnOpts.IsolationProfileID); ok {
					spawnOpts.GitProxyEnabled = prof.GitProxyEnabled
					spawnOpts.Isolation = &prof
					if w := isolationDeclaredOnlyWarning(prof); w != "" {
						warnings = append(warnings, w)
					}
					if prof.InjectVaultSecrets {
						useVault = true
					}
				} else {
					warnings = append(warnings, "Perfil de isolamento não aplicado: perfil não encontrado")
				}
			}
			if !spawnOpts.GitProxyEnabled {
				spawnOpts.GitProxyEnabled = s.gitGuard.GetConfig().Enabled
			}
			if useVault {
				resolvedEnv, count, err := s.vault.ResolveEnvVars(r.Context())
				if err != nil {
					slog.Warn("vault secrets not injected", "session", msg.ID, "err", err)
					warnings = append(warnings, "Segredos do cofre não foram injetados: "+truncateRunes(err.Error(), 120))
				} else if count > 0 {
					spawnOpts.VaultEnv = resolvedEnv
					spawnOpts.VaultSecretsInjected = count
				}
			}
			if s.sessions.WouldCreate(msg.ID, msg.ForceRestart) && !s.limits.spawn.Allow() {
				_ = client.sendJSON(map[string]any{
					"type":      "error",
					"requestId": msg.RequestID,
					"id":        msg.ID,
					"error":     "too many terminal spawns; wait a few seconds and retry",
				})
				continue
			}
			snap, err := s.sessions.SpawnOrAttachWithOptions(msg.ID, msg.Shell, msg.Cwd, msg.Cols, msg.Rows, msg.ForceRestart, msg.LLMRoute, msg.StartupCommand, spawnOpts)
			if err != nil {
				_ = client.sendJSON(map[string]any{
					"type":      "error",
					"requestId": msg.RequestID,
					"id":        msg.ID,
					"error":     err.Error(),
				})
				continue
			}
			s.audit(r, "session.spawn", map[string]any{
				"sessionId": msg.ID, "shell": snap.Shell, "cwd": snap.Cwd, "created": snap.Created,
				"isolationProfile": spawnOpts.IsolationProfileID, "vaultSecretsInjected": spawnOpts.VaultSecretsInjected,
			})
			spawned := map[string]any{
				"type":      "spawned",
				"requestId": msg.RequestID,
				"created":   snap.Created,
				"session":   snap,
			}
			// Warnings only matter when this call built the session; on re-attach
			// the env was fixed at creation.
			if snap.Recovered {
				spawned["recovered"] = true
				if snap.ResumeCommand != "" {
					spawned["resumeCommand"] = snap.ResumeCommand
				}
			}
			if snap.Created && len(warnings) > 0 {
				spawned["warnings"] = warnings
			}
			_ = client.sendJSON(spawned)

		case "set_llm_route":
			if msg.ID != "" {
				s.sessions.SetSessionLLMRoute(msg.ID, msg.LLMRoute)
			}

		case "input":
			if msg.ID != "" && msg.Data != "" {
				if err := s.sessions.WriteForIncarnation(msg.ID, msg.IncarnationID, msg.Data); err != nil {
					_ = client.sendJSON(map[string]any{
						"type":      "nack",
						"requestId": msg.RequestID,
						"id":        msg.ID,
						"reason":    err.Error(),
					})
				}
			}

		case "approve_attention":
			if msg.ID != "" {
				ok, reason := s.sessions.ApproveAttention(msg.ID, msg.IncarnationID, msg.AttentionID, msg.Data)
				ackType := "ack"
				if !ok {
					ackType = "nack"
				}
				_ = client.sendJSON(map[string]any{
					"type":      ackType,
					"requestId": msg.RequestID,
					"id":        msg.ID,
					"reason":    reason,
				})
			}

		case "resize":
			if msg.ID != "" && msg.Cols > 0 && msg.Rows > 0 {
				_ = s.sessions.Resize(msg.ID, msg.Cols, msg.Rows)
			}

		case "kill":
			if msg.ID != "" {
				s.sessions.Kill(msg.ID)
			}

		case "browser_bridge_res":
			if msg.RequestID != "" {
				s.browser.HandleWSBridgeResponse(msg.RequestID, msg.Result, msg.Error)
			}

		case "ping":
			_ = client.sendJSON(map[string]any{"type": "pong", "ts": time.Now().UnixMilli()})
		}
	}
}
