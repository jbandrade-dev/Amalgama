package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testSecretValue = "test-value-123"

// Same vector as server/llm-config-crypto.test.mjs.
const interopVector = "enc:v1:oKGio6Slpqeoqaqrkn0PWWi9Y9MXAKriNUkJt0KVFHPnEpKBMDVsNCLT"

func fixedKey() []byte {
	k := make([]byte, 32)
	for i := range k {
		k[i] = byte(i)
	}
	return k
}

func init() {
	// Existing tests build managers that save tokens; give them a key.
	SetSecretKey(fixedKey())
}

func withSecretKey(t *testing.T, k []byte) {
	t.Helper()
	SetSecretKey(k)
	t.Cleanup(func() { SetSecretKey(fixedKey()) })
}

func TestSecretboxInteropVector(t *testing.T) {
	nonce := make([]byte, 12)
	for i := range nonce {
		nonce[i] = byte(0xa0 + i)
	}
	got, err := sealWith(fixedKey(), nonce, testSecretValue)
	if err != nil || got != interopVector {
		t.Fatalf("seal = %q, %v; want %q", got, err, interopVector)
	}
	plain, wasPlain, err := Open(interopVector)
	if err != nil || wasPlain || plain != testSecretValue {
		t.Fatalf("open = %q %v %v", plain, wasPlain, err)
	}
}

func TestSecretboxRoundtripAndPlain(t *testing.T) {
	sealed, err := Seal(testSecretValue)
	if err != nil || !strings.HasPrefix(sealed, secretPrefix) || strings.Contains(sealed, testSecretValue) {
		t.Fatalf("bad seal: %q %v", sealed, err)
	}
	if plain, wasPlain, err := Open(sealed); err != nil || wasPlain || plain != testSecretValue {
		t.Fatalf("roundtrip: %q %v %v", plain, wasPlain, err)
	}
	if plain, wasPlain, err := Open("legacy-value"); err != nil || !wasPlain || plain != "legacy-value" {
		t.Fatalf("plain passthrough: %q %v %v", plain, wasPlain, err)
	}
	if s, err := Seal(""); err != nil || s != "" {
		t.Fatalf("empty: %q %v", s, err)
	}
}

func TestSecretboxTamperedAndWrongKey(t *testing.T) {
	for _, bad := range []string{
		interopVector[:len(interopVector)-4] + "AAAA",
		"enc:v1:AAAA",
		"enc:v1:!!!not-base64",
		"enc:v1:",
	} {
		if _, _, err := Open(bad); err == nil {
			t.Fatalf("expected error for %q", bad)
		}
	}
	withSecretKey(t, make([]byte, 32))
	if _, _, err := Open(interopVector); err == nil {
		t.Fatal("expected error with wrong key")
	}
	withSecretKey(t, nil)
	if _, _, err := Open(interopVector); err == nil {
		t.Fatal("expected error without key")
	}
	if _, err := Seal(testSecretValue); err == nil {
		t.Fatal("seal without key must fail, never store plain text")
	}
}

func TestKeyringCreateAndReload(t *testing.T) {
	dir := t.TempDir()
	withSecretKey(t, nil)
	if err := InitSecretKeyring(dir); err != nil {
		t.Fatal(err)
	}
	k1 := append([]byte(nil), currentSecretKey()...)
	if len(k1) != 32 {
		t.Fatalf("key length %d", len(k1))
	}
	SetSecretKey(nil)
	if err := InitSecretKeyring(dir); err != nil {
		t.Fatal(err)
	}
	if string(currentSecretKey()) != string(k1) {
		t.Fatal("reloaded key differs")
	}
	if masterKeyBase64() == "" {
		t.Fatal("masterKeyBase64 empty")
	}
}

func TestKeyringUnusableDoesNotTouchFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, keyringFilename)
	if err := os.WriteFile(path, []byte("garbage"), 0600); err != nil {
		t.Fatal(err)
	}
	withSecretKey(t, nil)
	if err := InitSecretKeyring(dir); err == nil {
		t.Fatal("expected error")
	}
	if b, _ := os.ReadFile(path); string(b) != "garbage" {
		t.Fatal("keyring was modified")
	}
	if currentSecretKey() != nil {
		t.Fatal("key should stay unset")
	}
}

func TestNtfyEncryptsAtRestAndMigrates(t *testing.T) {
	dir := t.TempDir()
	n := NewNtfyNotifier(dir)
	if _, err := n.Update(NtfyConfig{ServerURL: "https://ntfy.example.com", Topic: "t", Token: testSecretValue}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, ntfyConfigFilename)
	raw, _ := os.ReadFile(path)
	if strings.Contains(string(raw), testSecretValue) || !strings.Contains(string(raw), secretPrefix) {
		t.Fatalf("token not encrypted on disk: %s", raw)
	}
	if got := NewNtfyNotifier(dir).cfg.Token; got != testSecretValue {
		t.Fatalf("reload token = %q", got)
	}

	// Legacy plain-text file (with a plain history copy) is migrated on load.
	legacy := `{"enabled":true,"serverUrl":"https://ntfy.example.com","topic":"t","token":"` + testSecretValue + `","cooldownSec":30}`
	if err := os.WriteFile(path, []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	hist := filepath.Join(dir, "history")
	_ = os.MkdirAll(hist, 0700)
	_ = os.WriteFile(filepath.Join(hist, ntfyConfigFilename+".20200101-000000.000000000"), []byte(legacy), 0600)
	if got := NewNtfyNotifier(dir).cfg.Token; got != testSecretValue {
		t.Fatalf("migrated token = %q", got)
	}
	assertNoPlainInDir(t, dir, testSecretValue)
}

func TestOpenBaoEncryptsAtRestAndMigrates(t *testing.T) {
	dir := t.TempDir()
	m := NewOpenBaoManager(dir)
	if _, err := m.Update(OpenBaoConfig{Address: "http://127.0.0.1:8200", MountPath: "secret", Token: testSecretValue}); err != nil {
		t.Fatal(err)
	}
	assertNoPlainInDir(t, dir, testSecretValue)
	if got := NewOpenBaoManager(dir).cfg.Token; got != testSecretValue {
		t.Fatalf("reload token = %q", got)
	}

	path := filepath.Join(dir, vaultConfigFilename)
	legacy := `{"enabled":false,"address":"http://127.0.0.1:8200","mountPath":"secret","token":"` + testSecretValue + `","mappings":[]}`
	if err := os.WriteFile(path, []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	if got := NewOpenBaoManager(dir).cfg.Token; got != testSecretValue {
		t.Fatalf("migrated token = %q", got)
	}
	assertNoPlainInDir(t, dir, testSecretValue)
}

func TestSecretsUnreadableTreatedAsAbsentFileKept(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, ntfyConfigFilename)
	content := `{"enabled":true,"serverUrl":"https://ntfy.example.com","topic":"t","token":"` + interopVector + `","cooldownSec":30}`
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	withSecretKey(t, make([]byte, 32)) // wrong key
	n := NewNtfyNotifier(dir)
	if n.cfg.Token != "" {
		t.Fatal("token should be treated as absent")
	}
	if b, _ := os.ReadFile(path); string(b) != content {
		t.Fatal("file must not be rewritten")
	}
}

func TestBackupIncludesKeyring(t *testing.T) {
	dir := t.TempDir()
	if err := InitSecretKeyring(dir); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, s := range NewBackupManager(dir).collectSources() {
		if s.entry == keyringFilename {
			found = true
		}
	}
	if !found || !allowedBackupEntry(keyringFilename) {
		t.Fatal("keyring must be part of backups")
	}
}

func assertNoPlainInDir(t *testing.T, dir, needle string) {
	t.Helper()
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		if b, _ := os.ReadFile(p); strings.Contains(string(b), needle) {
			t.Errorf("plain secret found in %s", p)
		}
		return nil
	})
}
