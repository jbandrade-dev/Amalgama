package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
)

// legacyStateFiles are the state files that used to live in rootDir.
var legacyStateFiles = []string{
	".canvas-infinity-boards.json",
	ntfyConfigFilename,
	environmentsConfigFilename,
	sessionLedgerFilename,
	vaultConfigFilename,
	gitGuardConfigFilename,
	".canvas-infinity-llm.json",
}

// resolveDataDir returns the per-user data directory: CANVAS_DATA_DIR if set,
// otherwise <UserConfigDir>/CanvasInfinity (%APPDATA%\CanvasInfinity on
// Windows). The directory is created with 0700.
func resolveDataDir() (string, error) {
	dir := os.Getenv("CANVAS_DATA_DIR")
	if dir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(base, "CanvasInfinity")
	}
	dir = filepath.Clean(dir)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	return dir, nil
}

// migrateLegacyState copies known state files from rootDir to dataDir when
// they do not exist in dataDir yet. It never moves, overwrites or deletes.
// It returns the names copied, for logging.
func migrateLegacyState(rootDir, dataDir string) []string {
	var copied []string
	if filepath.Clean(rootDir) == filepath.Clean(dataDir) {
		return copied
	}
	for _, name := range legacyStateFiles {
		src := filepath.Join(rootDir, name)
		dst := filepath.Join(dataDir, name)
		if st, err := os.Stat(src); err != nil || !st.Mode().IsRegular() {
			continue
		}
		if _, err := os.Stat(dst); err == nil || !errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err := copyFileExclusive(src, dst); err != nil {
			log.Printf("[datadir] migrate %s failed: %v", name, err)
			continue
		}
		copied = append(copied, name)
	}
	return copied
}

func copyFileExclusive(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

// validateBoardsEnvelope requires an object whose "boards" is an array, and
// refuses to replace saved boards with an empty list unless allowEmpty.
func validateBoardsEnvelope(body []byte, saved json.RawMessage, allowEmpty bool) error {
	var env struct {
		Boards json.RawMessage `json:"boards"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		return errors.New("invalid state: expected a JSON object")
	}
	var boards []json.RawMessage
	if len(env.Boards) == 0 || json.Unmarshal(env.Boards, &boards) != nil || boards == nil {
		return errors.New("invalid state: \"boards\" must be an array")
	}
	if len(boards) > 0 || allowEmpty || len(saved) == 0 {
		return nil
	}
	var old struct {
		Boards []json.RawMessage `json:"boards"`
	}
	if json.Unmarshal(saved, &old) == nil && len(old.Boards) > 0 {
		return errors.New("refusing to overwrite saved boards with an empty list (use ?allowEmpty=1)")
	}
	return nil
}
