package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const durableHistoryKeep = 10

// writeDurable atomically replaces path with data: temp file in the same
// directory, fsync, rename. Before replacing, the previous content is saved to
// <dir>/history/<name>.<timestamp> (only when it differs), keeping the last 10.
func writeDurable(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if prev, err := os.ReadFile(path); err == nil && !bytes.Equal(prev, data) {
		if err := rotateHistory(path, prev); err != nil {
			// History is best-effort; never block the real write.
			log.Printf("[datadir] history rotation failed for %s: %v", filepath.Base(path), err)
		}
	}
	suffix := make([]byte, 4)
	_, _ = rand.Read(suffix)
	tmp := fmt.Sprintf("%s.tmp.%s", path, hex.EncodeToString(suffix))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Chmod(path, 0600)
	return nil
}

func rotateHistory(path string, prev []byte) error {
	histDir := filepath.Join(filepath.Dir(path), "history")
	if err := os.MkdirAll(histDir, 0700); err != nil {
		return err
	}
	name := filepath.Base(path)
	stamp := time.Now().UTC().Format("20060102-150405.000000000")
	dst := filepath.Join(histDir, name+"."+stamp)
	if err := os.WriteFile(dst, prev, 0600); err != nil {
		return err
	}
	entries, err := os.ReadDir(histDir)
	if err != nil {
		return err
	}
	var mine []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasPrefix(e.Name(), name+".") {
			mine = append(mine, e.Name())
		}
	}
	sort.Strings(mine) // timestamps sort lexicographically
	for len(mine) > durableHistoryKeep {
		_ = os.Remove(filepath.Join(histDir, mine[0]))
		mine = mine[1:]
	}
	return nil
}

// quarantineFile renames an unreadable state file to <name>.corrupt-<stamp>
// and returns the new path. It logs a warning.
func quarantineFile(path string) (string, error) {
	q := fmt.Sprintf("%s.corrupt-%s", path, time.Now().Format("20060102-150405"))
	if err := os.Rename(path, q); err != nil {
		return "", err
	}
	log.Printf("[datadir] WARNING: %s is not valid; moved to %s", filepath.Base(path), q)
	return q, nil
}

// readOrQuarantine reads path. A missing file returns an error satisfying
// errors.Is(err, os.ErrNotExist). A file that is not valid JSON is renamed to
// <name>.corrupt-<YYYYMMDD-HHMMSS>; data is nil and quarantinedPath is set.
func readOrQuarantine(path string) (data []byte, quarantinedPath string, err error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, "", err
	}
	if json.Valid(raw) {
		return raw, "", nil
	}
	q, qerr := quarantineFile(path)
	if qerr != nil {
		return nil, "", errors.Join(errors.New("invalid JSON and quarantine failed"), qerr)
	}
	return nil, q, nil
}
