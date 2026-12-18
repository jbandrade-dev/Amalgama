//go:build !windows

package main

import (
	"encoding/base64"
	"errors"
)

// protectMasterKey: outside Windows there is no per-user key store, so the
// key is only base64-encoded (the file is 0600). This is obfuscation plus file
// permission, not protection against someone who can read the user's files.
func protectMasterKey(key []byte) (string, error) {
	return keyringPlain + base64.StdEncoding.EncodeToString(key) + "\n", nil
}

func unprotectMasterKey([]byte) ([]byte, error) {
	return nil, errors.New("keyring is DPAPI-protected and can only be opened on Windows by the same user")
}
