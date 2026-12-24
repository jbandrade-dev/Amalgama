package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Envelope encryption for secrets at rest (tokens, API keys).
//
// A 32-byte master key lives in <dataDir>/.canvas-infinity-keyring. On Windows
// the file holds the key protected with DPAPI ("dpapi:v1:" + base64), so only
// the same Windows user can open it. On other systems it holds "plain:v1:" +
// base64 with mode 0600: that is obfuscation plus file permission, not real
// protection. Values are "enc:v1:" + base64(nonce(12) || ciphertext || tag),
// AES-256-GCM. The Node gateway (server/llm-config.mjs) uses the same format.

const (
	keyringFilename = ".canvas-infinity-keyring"
	secretPrefix    = "enc:v1:"
	keyringDPAPI    = "dpapi:v1:"
	keyringPlain    = "plain:v1:"
	secretKeyLen    = 32
	secretNonceLen  = 12
)

var errNoSecretKey = errors.New("secret storage unavailable: master key not loaded")

var (
	secretKeyMu sync.RWMutex
	secretKey   []byte
)

// SetSecretKey installs the master key (nil clears it).
func SetSecretKey(k []byte) {
	secretKeyMu.Lock()
	defer secretKeyMu.Unlock()
	if k == nil {
		secretKey = nil
		return
	}
	secretKey = append([]byte(nil), k...)
}

func currentSecretKey() []byte {
	secretKeyMu.RLock()
	defer secretKeyMu.RUnlock()
	return secretKey
}

// masterKeyBase64 returns the master key for the gateway child ("" if none).
func masterKeyBase64() string {
	k := currentSecretKey()
	if len(k) != secretKeyLen {
		return ""
	}
	return base64.StdEncoding.EncodeToString(k)
}

func sealWith(key, nonce []byte, plain string) (string, error) {
	if len(key) != secretKeyLen {
		return "", errNoSecretKey
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(nonce) != gcm.NonceSize() {
		return "", errors.New("bad nonce length")
	}
	out := gcm.Seal(append([]byte(nil), nonce...), nonce, []byte(plain), nil)
	return secretPrefix + base64.StdEncoding.EncodeToString(out), nil
}

// Seal encrypts plain with the master key. Empty stays empty.
func Seal(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	key := currentSecretKey()
	if key == nil {
		return "", errNoSecretKey
	}
	nonce := make([]byte, secretNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return sealWith(key, nonce, plain)
}

func openWith(key []byte, value string) (string, error) {
	if len(key) != secretKeyLen {
		return "", errNoSecretKey
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(value, secretPrefix))
	if err != nil {
		return "", errors.New("stored secret is malformed")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(raw) < gcm.NonceSize()+gcm.Overhead() {
		return "", errors.New("stored secret is truncated")
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
	if err != nil {
		return "", errors.New("stored secret cannot be decrypted (tampered or wrong key)")
	}
	return string(plain), nil
}

// Open decrypts a stored value. A value without the enc:v1: prefix is legacy
// plain text: it is returned as is with wasPlain=true so callers can migrate.
func Open(value string) (plain string, wasPlain bool, err error) {
	if !strings.HasPrefix(value, secretPrefix) {
		return value, true, nil
	}
	plain, err = openWith(currentSecretKey(), value)
	return plain, false, err
}

// InitSecretKeyring loads the master key from dataDir, creating it on first
// run. On failure the key stays unset: secrets are then treated as absent and
// no file is touched.
func InitSecretKeyring(dataDir string) error {
	path := filepath.Join(dataDir, keyringFilename)
	raw, err := os.ReadFile(path)
	if err == nil {
		key, kerr := parseKeyring(string(raw))
		if kerr != nil {
			return fmt.Errorf("keyring %s unusable: %w", keyringFilename, kerr)
		}
		SetSecretKey(key)
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	key := make([]byte, secretKeyLen)
	if _, err := rand.Read(key); err != nil {
		return err
	}
	content, err := protectMasterKey(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return err
	}
	if err := writeDurable(path, []byte(content)); err != nil {
		return err
	}
	SetSecretKey(key)
	log.Printf("[secrets] created master key file %s", keyringFilename)
	return nil
}

func parseKeyring(content string) ([]byte, error) {
	content = strings.TrimSpace(content)
	var key []byte
	switch {
	case strings.HasPrefix(content, keyringDPAPI):
		blob, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(content, keyringDPAPI))
		if err != nil {
			return nil, errors.New("malformed keyring")
		}
		key, err = unprotectMasterKey(blob)
		if err != nil {
			return nil, err
		}
	case strings.HasPrefix(content, keyringPlain):
		var err error
		key, err = base64.StdEncoding.DecodeString(strings.TrimPrefix(content, keyringPlain))
		if err != nil {
			return nil, errors.New("malformed keyring")
		}
	default:
		return nil, errors.New("unknown keyring format")
	}
	if len(key) != secretKeyLen {
		return nil, errors.New("keyring has wrong key length")
	}
	return key, nil
}

// scrubHistoryPlainSecrets re-seals a top-level secret field in the history
// copies of a state file, so migrating to encrypted storage leaves no plain
// text behind in history/. Best effort.
func scrubHistoryPlainSecrets(path, field string) {
	histDir := filepath.Join(filepath.Dir(path), "history")
	entries, err := os.ReadDir(histDir)
	if err != nil {
		return
	}
	prefix := filepath.Base(path) + "."
	for _, e := range entries {
		if e.IsDir() || !strings.HasPrefix(e.Name(), prefix) {
			continue
		}
		p := filepath.Join(histDir, e.Name())
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var m map[string]any
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		v, _ := m[field].(string)
		if v == "" || strings.HasPrefix(v, secretPrefix) {
			continue
		}
		sealed, err := Seal(v)
		if err != nil {
			continue
		}
		m[field] = sealed
		if out, err := json.MarshalIndent(m, "", "  "); err == nil {
			_ = os.WriteFile(p, append(out, '\n'), 0600)
		}
	}
}
