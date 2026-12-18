package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const ntfyConfigFilename = ".canvas-infinity-alerts.json"

type NtfyConfig struct {
	Enabled          bool   `json:"enabled"`
	ServerURL        string `json:"serverUrl"`
	Topic            string `json:"topic"`
	Token            string `json:"token,omitempty"`
	HasToken         bool   `json:"hasToken,omitempty"`
	NotifyOnNeedsYou bool   `json:"notifyOnNeedsYou"`
	NotifyOnExit     bool   `json:"notifyOnExit"`
	CooldownSec      int    `json:"cooldownSec"`
}

type NtfyTestResult struct {
	Ok      bool   `json:"ok"`
	Status  int    `json:"status"`
	Message string `json:"message"`
}

func defaultNtfyConfig() NtfyConfig {
	return NtfyConfig{
		Enabled:          false,
		ServerURL:        "https://ntfy.sh",
		Topic:            "",
		Token:            "",
		NotifyOnNeedsYou: true,
		NotifyOnExit:     false,
		CooldownSec:      30,
	}
}

func maskNtfyToken(tok string) string {
	t := strings.TrimSpace(tok)
	if t == "" {
		return ""
	}
	if len(t) <= 8 {
		return "••••"
	}
	return t[:3] + "..." + t[len(t)-4:]
}

func isMaskedNtfyToken(v string) bool {
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return false
	}
	if trimmed == "••••" {
		return true
	}
	return strings.Contains(trimmed, "...") && len(trimmed) <= 14
}

func normalizeNtfyServerURL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		s = "https://ntfy.sh"
	}
	return strings.TrimRight(s, "/")
}

type NtfyNotifier struct {
	mu           sync.Mutex
	filePath     string
	cfg          NtfyConfig
	lastSentByID map[string]time.Time
	client       *http.Client
}

func NewNtfyNotifier(rootDir string) *NtfyNotifier {
	cleanRoot := filepath.Clean(rootDir)
	n := &NtfyNotifier{
		filePath:     filepath.Join(cleanRoot, ntfyConfigFilename),
		cfg:          defaultNtfyConfig(),
		lastSentByID: make(map[string]time.Time),
		client:       &http.Client{Timeout: 3 * time.Second},
	}
	n.loadLocked()
	return n
}

func (n *NtfyNotifier) loadLocked() {
	raw, _, err := readOrQuarantine(n.filePath)
	if err != nil || raw == nil {
		return
	}
	var loaded NtfyConfig
	if err := json.Unmarshal(raw, &loaded); err != nil {
		_, _ = quarantineFile(n.filePath)
		return
	}
	loaded.ServerURL = normalizeNtfyServerURL(loaded.ServerURL)
	if loaded.CooldownSec <= 0 {
		loaded.CooldownSec = 30
	}
	if loaded.Token != "" {
		plain, wasPlain, err := Open(loaded.Token)
		if err != nil {
			// Treat the token as absent; the file is left untouched.
			log.Printf("[secrets] ntfy token unreadable: %v", err)
			plain = ""
		}
		loaded.Token = plain
		n.cfg = loaded
		if wasPlain && plain != "" {
			// Legacy plain-text file: rewrite it encrypted.
			if err := n.saveLocked(); err != nil {
				log.Printf("[secrets] cannot encrypt ntfy token yet: %v", err)
			} else {
				scrubHistoryPlainSecrets(n.filePath, "token")
				log.Printf("[secrets] ntfy token migrated to encrypted storage")
			}
		}
		return
	}
	n.cfg = loaded
}

func (n *NtfyNotifier) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(n.filePath), 0700); err != nil {
		return err
	}
	disk := n.cfg
	sealed, err := Seal(disk.Token)
	if err != nil {
		return err
	}
	disk.Token = sealed
	data, err := json.MarshalIndent(disk, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeDurable(n.filePath, data)
}

func redactNtfy(cfg NtfyConfig) NtfyConfig {
	out := cfg
	out.HasToken = strings.TrimSpace(cfg.Token) != ""
	out.Token = maskNtfyToken(cfg.Token)
	return out
}

func (n *NtfyNotifier) GetRedacted() NtfyConfig {
	n.mu.Lock()
	defer n.mu.Unlock()
	return redactNtfy(n.cfg)
}

func (n *NtfyNotifier) Update(in NtfyConfig) (NtfyConfig, error) {
	n.mu.Lock()
	defer n.mu.Unlock()

	next := in
	next.ServerURL = normalizeNtfyServerURL(in.ServerURL)
	next.Topic = strings.TrimSpace(strings.TrimLeft(in.Topic, "/"))
	if next.CooldownSec < 0 {
		next.CooldownSec = 0
	}
	if next.CooldownSec == 0 {
		next.CooldownSec = 30
	}

	incomingTok := strings.TrimSpace(in.Token)
	if incomingTok == "" {
		next.Token = ""
	} else if isMaskedNtfyToken(incomingTok) && incomingTok == maskNtfyToken(n.cfg.Token) {
		next.Token = n.cfg.Token
	} else {
		next.Token = incomingTok
	}

	n.cfg = next
	if err := n.saveLocked(); err != nil {
		return NtfyConfig{}, err
	}
	return redactNtfy(n.cfg), nil
}

func (n *NtfyNotifier) buildEndpoint(serverURL, topic string) (string, error) {
	cleanTopic := strings.TrimSpace(strings.Trim(topic, "/"))
	if cleanTopic == "" {
		return "", fmt.Errorf("ntfy topic is required")
	}
	base := normalizeNtfyServerURL(serverURL)
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("invalid ntfy server URL")
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/" + url.PathEscape(cleanTopic)
	return u.String(), nil
}

func (n *NtfyNotifier) sendHTTP(cfg NtfyConfig, title, body, priority, tags string) (int, error) {
	endpoint, err := n.buildEndpoint(cfg.ServerURL, cfg.Topic)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewBufferString(body))
	if err != nil {
		return 0, err
	}
	if title != "" {
		req.Header.Set("Title", title)
	}
	if priority != "" {
		req.Header.Set("Priority", priority)
	}
	if tags != "" {
		req.Header.Set("Tags", tags)
	}
	if tok := strings.TrimSpace(cfg.Token); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}

	resp, err := n.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, fmt.Errorf("ntfy returned HTTP %d", resp.StatusCode)
	}
	return resp.StatusCode, nil
}

func (n *NtfyNotifier) NotifyStateTransition(sessionID, title, reason, state string) {
	n.mu.Lock()
	cfg := n.cfg
	if !cfg.Enabled || strings.TrimSpace(cfg.Topic) == "" {
		n.mu.Unlock()
		return
	}
	if state == "NEEDS_YOU" && !cfg.NotifyOnNeedsYou {
		n.mu.Unlock()
		return
	}
	if state == "EXITED" && !cfg.NotifyOnExit {
		n.mu.Unlock()
		return
	}
	if state != "NEEDS_YOU" && state != "EXITED" {
		n.mu.Unlock()
		return
	}

	cooldown := time.Duration(cfg.CooldownSec) * time.Second
	if last, ok := n.lastSentByID[sessionID+":"+state]; ok && cooldown > 0 && time.Since(last) < cooldown {
		n.mu.Unlock()
		return
	}
	n.lastSentByID[sessionID+":"+state] = time.Now()
	n.mu.Unlock()

	pushTitle := "Canvas Infinity · Atenção Necessária"
	priority := "high"
	tags := "warning,robot"
	if state == "EXITED" {
		pushTitle = "Canvas Infinity · Sessão Encerrada"
		priority = "default"
		tags = "stop_sign,robot"
	}
	agentLabel := strings.TrimSpace(title)
	if agentLabel == "" {
		agentLabel = sessionID
	}
	body := fmt.Sprintf("%s: %s", agentLabel, strings.TrimSpace(reason))

	go func() {
		_, _ = n.sendHTTP(cfg, pushTitle, body, priority, tags)
	}()
}

func (n *NtfyNotifier) SendTest(override *NtfyConfig) NtfyTestResult {
	n.mu.Lock()
	cfg := n.cfg
	if override != nil {
		if strings.TrimSpace(override.ServerURL) != "" {
			cfg.ServerURL = normalizeNtfyServerURL(override.ServerURL)
		}
		if strings.TrimSpace(override.Topic) != "" {
			cfg.Topic = strings.TrimSpace(strings.TrimLeft(override.Topic, "/"))
		}
		tok := strings.TrimSpace(override.Token)
		if tok != "" && !(isMaskedNtfyToken(tok) && tok == maskNtfyToken(n.cfg.Token)) {
			cfg.Token = tok
		}
	}
	n.mu.Unlock()

	status, err := n.sendHTTP(
		cfg,
		"Canvas Infinity · Teste de Alerta",
		"Conexão ntfy configurada com sucesso.",
		"default",
		"white_check_mark",
	)
	if err != nil {
		return NtfyTestResult{
			Ok:      false,
			Status:  status,
			Message: err.Error(),
		}
	}
	return NtfyTestResult{
		Ok:      true,
		Status:  status,
		Message: "Notificação de teste enviada com sucesso",
	}
}
