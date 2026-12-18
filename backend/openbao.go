package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const vaultConfigFilename = ".canvas-infinity-vault.json"

type VaultSecretMapping struct {
	ID         string `json:"id"`
	EnvVar     string `json:"envVar"`
	SecretPath string `json:"secretPath"`
	SecretKey  string `json:"secretKey"`
	Enabled    bool   `json:"enabled"`
}

type OpenBaoConfig struct {
	Enabled   bool                 `json:"enabled"`
	Address   string               `json:"address"`
	Namespace string               `json:"namespace,omitempty"`
	MountPath string               `json:"mountPath"`
	Token     string               `json:"token,omitempty"`
	HasToken  bool                 `json:"hasToken,omitempty"`
	Mappings  []VaultSecretMapping `json:"mappings"`
}

type OpenBaoTestResult struct {
	Ok           bool   `json:"ok"`
	Status       int    `json:"status"`
	ResolvedKeys int    `json:"resolvedKeys"`
	Message      string `json:"message"`
}

func defaultOpenBaoConfig() OpenBaoConfig {
	return OpenBaoConfig{
		Enabled:   false,
		Address:   "http://127.0.0.1:8200",
		Namespace: "",
		MountPath: "secret",
		Token:     "",
		Mappings:  []VaultSecretMapping{},
	}
}

func maskVaultToken(tok string) string {
	t := strings.TrimSpace(tok)
	if t == "" {
		return ""
	}
	if len(t) <= 8 {
		return "••••"
	}
	return t[:3] + "..." + t[len(t)-4:]
}

func isMaskedVaultToken(v string) bool {
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return false
	}
	if trimmed == "••••" {
		return true
	}
	return strings.Contains(trimmed, "...") && len(trimmed) <= 14
}

func normalizeVaultAddress(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		s = "http://127.0.0.1:8200"
	}
	return strings.TrimRight(s, "/")
}

// sameVaultAddress compares two vault addresses after normalization,
// ignoring case in the scheme and host.
func sameVaultAddress(a, b string) bool {
	return strings.EqualFold(normalizeVaultAddress(a), normalizeVaultAddress(b))
}

type OpenBaoManager struct {
	mu       sync.Mutex
	filePath string
	cfg      OpenBaoConfig
	client   *http.Client
}

func NewOpenBaoManager(rootDir string) *OpenBaoManager {
	m := &OpenBaoManager{
		filePath: filepath.Join(filepath.Clean(rootDir), vaultConfigFilename),
		cfg:      defaultOpenBaoConfig(),
		client:   &http.Client{Timeout: 3 * time.Second},
	}
	m.loadLocked()
	return m
}

func (m *OpenBaoManager) loadLocked() {
	raw, _, err := readOrQuarantine(m.filePath)
	if err != nil || raw == nil {
		return
	}
	var loaded OpenBaoConfig
	if err := json.Unmarshal(raw, &loaded); err != nil {
		_, _ = quarantineFile(m.filePath)
		return
	}
	loaded.Address = normalizeVaultAddress(loaded.Address)
	if strings.TrimSpace(loaded.MountPath) == "" {
		loaded.MountPath = "secret"
	}
	if loaded.Token != "" {
		plain, wasPlain, err := Open(loaded.Token)
		if err != nil {
			// Treat the token as absent; the file is left untouched.
			log.Printf("[secrets] OpenBao token unreadable: %v", err)
			plain = ""
		}
		loaded.Token = plain
		m.cfg = loaded
		if wasPlain && plain != "" {
			m.migrateLocked()
		}
		return
	}
	m.cfg = loaded
}

// migrateLocked rewrites a legacy plain-text file with the token encrypted.
func (m *OpenBaoManager) migrateLocked() {
	if err := m.saveLocked(); err != nil {
		log.Printf("[secrets] cannot encrypt OpenBao token yet: %v", err)
		return
	}
	scrubHistoryPlainSecrets(m.filePath, "token")
	log.Printf("[secrets] OpenBao token migrated to encrypted storage")
}

func (m *OpenBaoManager) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(m.filePath), 0700); err != nil {
		return err
	}
	disk := m.cfg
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
	return writeDurable(m.filePath, data)
}

func redactVault(cfg OpenBaoConfig) OpenBaoConfig {
	out := cfg
	out.HasToken = strings.TrimSpace(cfg.Token) != ""
	out.Token = maskVaultToken(cfg.Token)
	out.Mappings = append([]VaultSecretMapping(nil), cfg.Mappings...)
	return out
}

func (m *OpenBaoManager) GetRedacted() OpenBaoConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	return redactVault(m.cfg)
}

func (m *OpenBaoManager) Update(in OpenBaoConfig) (OpenBaoConfig, error) {
	addr := normalizeVaultAddress(in.Address)
	u, err := url.Parse(addr)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return OpenBaoConfig{}, errors.New("invalid OpenBao address (expected http:// or https://)")
	}
	mount := strings.Trim(strings.TrimSpace(in.MountPath), "/")
	if mount == "" {
		mount = "secret"
	}

	cleanedMappings := make([]VaultSecretMapping, 0, len(in.Mappings))
	for _, mp := range in.Mappings {
		envVar := strings.TrimSpace(mp.EnvVar)
		secretPath := strings.Trim(strings.TrimSpace(mp.SecretPath), "/")
		secretKey := strings.TrimSpace(mp.SecretKey)
		if envVar == "" || secretPath == "" || secretKey == "" {
			continue
		}
		id := strings.TrimSpace(mp.ID)
		if id == "" {
			buf := make([]byte, 3)
			_, _ = rand.Read(buf)
			id = "map_" + hex.EncodeToString(buf)
		}
		cleanedMappings = append(cleanedMappings, VaultSecretMapping{
			ID:         id,
			EnvVar:     envVar,
			SecretPath: secretPath,
			SecretKey:  secretKey,
			Enabled:    mp.Enabled,
		})
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	next := OpenBaoConfig{
		Enabled:   in.Enabled,
		Address:   addr,
		Namespace: strings.TrimSpace(in.Namespace),
		MountPath: mount,
		Mappings:  cleanedMappings,
	}

	incomingTok := strings.TrimSpace(in.Token)
	if incomingTok == "" {
		next.Token = ""
	} else if isMaskedVaultToken(incomingTok) {
		// The masked value stands for the saved token. Keep it only for the same
		// server, so a changed address can never receive the stored token.
		if incomingTok != maskVaultToken(m.cfg.Token) || !sameVaultAddress(addr, m.cfg.Address) {
			return OpenBaoConfig{}, errors.New("vault token must be re-entered when the address changes")
		}
		next.Token = m.cfg.Token
	} else {
		next.Token = incomingTok
	}

	m.cfg = next
	if err := m.saveLocked(); err != nil {
		return OpenBaoConfig{}, err
	}
	return redactVault(m.cfg), nil
}

func (m *OpenBaoManager) resolveConfigForUse(override *OpenBaoConfig) OpenBaoConfig {
	m.mu.Lock()
	base := m.cfg
	m.mu.Unlock()

	if override == nil {
		return base
	}
	merged := *override
	merged.Address = normalizeVaultAddress(override.Address)
	if strings.TrimSpace(merged.MountPath) == "" {
		merged.MountPath = base.MountPath
	}
	tok := strings.TrimSpace(override.Token)
	if isMaskedVaultToken(tok) {
		// Swap the mask for the saved token only when testing the saved server;
		// otherwise send no token at all.
		merged.Token = ""
		if tok == maskVaultToken(base.Token) && sameVaultAddress(merged.Address, base.Address) {
			merged.Token = base.Token
		}
	}
	return merged
}

func (m *OpenBaoManager) fetchKVv2Map(ctx context.Context, cfg OpenBaoConfig, secretPath string) (map[string]any, error) {
	mount := strings.Trim(cfg.MountPath, "/")
	if mount == "" {
		mount = "secret"
	}
	cleanPath := strings.Trim(secretPath, "/")
	endpoint := fmt.Sprintf("%s/v1/%s/data/%s", cfg.Address, mount, cleanPath)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	if cfg.Token != "" {
		req.Header.Set("X-Vault-Token", cfg.Token)
	}
	if cfg.Namespace != "" {
		req.Header.Set("X-Vault-Namespace", cfg.Namespace)
	}
	resp, err := m.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("vault path %s returned HTTP %d", cleanPath, resp.StatusCode)
	}

	var parsed struct {
		Data struct {
			Data map[string]any `json:"data"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("invalid vault JSON for %s: %w", cleanPath, err)
	}
	if parsed.Data.Data == nil {
		return map[string]any{}, nil
	}
	return parsed.Data.Data, nil
}

func (m *OpenBaoManager) TestConnection(ctx context.Context, override *OpenBaoConfig) OpenBaoTestResult {
	cfg := m.resolveConfigForUse(override)
	healthURL := cfg.Address + "/v1/sys/health"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, healthURL, nil)
	if err != nil {
		return OpenBaoTestResult{Ok: false, Message: err.Error()}
	}
	if cfg.Token != "" {
		req.Header.Set("X-Vault-Token", cfg.Token)
	}
	if cfg.Namespace != "" {
		req.Header.Set("X-Vault-Namespace", cfg.Namespace)
	}
	resp, err := m.client.Do(req)
	if err != nil {
		return OpenBaoTestResult{Ok: false, Message: err.Error()}
	}
	resp.Body.Close()

	// Vault / OpenBao returns 200 (init/unsealed), 429 (unsealed standby), 472 (DR), 473 (perf standby)
	if resp.StatusCode != 200 && resp.StatusCode != 429 && resp.StatusCode != 472 && resp.StatusCode != 473 {
		return OpenBaoTestResult{
			Ok:      false,
			Status:  resp.StatusCode,
			Message: fmt.Sprintf("OpenBao health retornou HTTP %d", resp.StatusCode),
		}
	}

	resolved, count, err := m.resolveWithConfig(ctx, cfg)
	_ = resolved // NEVER log or return values
	if err != nil {
		return OpenBaoTestResult{
			Ok:      false,
			Status:  resp.StatusCode,
			Message: fmt.Sprintf("Health OK (HTTP %d), mas falhou ao ler secrets KV v2: %v", resp.StatusCode, err),
		}
	}

	return OpenBaoTestResult{
		Ok:           true,
		Status:       resp.StatusCode,
		ResolvedKeys: count,
		Message:      fmt.Sprintf("Conectado ao OpenBao (HTTP %d) · %d secret(s) prontos para injeção em memória", resp.StatusCode, count),
	}
}

func (m *OpenBaoManager) resolveWithConfig(ctx context.Context, cfg OpenBaoConfig) (map[string]string, int, error) {
	cache := make(map[string]map[string]any)
	resolved := make(map[string]string)

	for _, mp := range cfg.Mappings {
		if !mp.Enabled {
			continue
		}
		pathKey := strings.Trim(mp.SecretPath, "/")
		kv, exists := cache[pathKey]
		if !exists {
			fetched, err := m.fetchKVv2Map(ctx, cfg, pathKey)
			if err != nil {
				return nil, 0, err
			}
			kv = fetched
			cache[pathKey] = kv
		}
		if val, ok := kv[mp.SecretKey]; ok && val != nil {
			resolved[mp.EnvVar] = fmt.Sprint(val)
		}
	}
	return resolved, len(resolved), nil
}

// ResolveEnvVars resolves enabled OpenBao KV v2 secrets purely in memory for ConPTY injection.
func (m *OpenBaoManager) ResolveEnvVars(ctx context.Context) (map[string]string, int, error) {
	m.mu.Lock()
	cfg := m.cfg
	m.mu.Unlock()

	if !cfg.Enabled || len(cfg.Mappings) == 0 {
		return nil, 0, nil
	}
	return m.resolveWithConfig(ctx, cfg)
}
