//go:build windows

package main

import (
	"bytes"
	"strings"
	"testing"
)

// Runs only on Windows (CI): DPAPI roundtrip of the master key.
func TestDPAPIKeyringRoundtrip(t *testing.T) {
	key := fixedKey()
	content, err := protectMasterKey(key)
	if err != nil {
		t.Fatalf("protect: %v", err)
	}
	if !strings.HasPrefix(content, keyringDPAPI) {
		t.Fatalf("expected dpapi prefix, got %q", content)
	}
	got, err := parseKeyring(content)
	if err != nil || !bytes.Equal(got, key) {
		t.Fatalf("unprotect: %v", err)
	}
	if strings.Contains(content, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8") {
		t.Fatal("key appears in clear in the keyring content")
	}
}
