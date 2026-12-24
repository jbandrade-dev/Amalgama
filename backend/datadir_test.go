package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveDataDirEnv(t *testing.T) {
	want := filepath.Join(t.TempDir(), "x", "data")
	t.Setenv("CANVAS_DATA_DIR", want)
	got, err := resolveDataDir()
	if err != nil || got != want {
		t.Fatalf("got %q, %v", got, err)
	}
	if st, err := os.Stat(want); err != nil || !st.IsDir() {
		t.Fatalf("dir not created: %v", err)
	}
}

func TestResolveDataDirDefault(t *testing.T) {
	cfg := t.TempDir()
	t.Setenv("CANVAS_DATA_DIR", "")
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("HOME", cfg)
	t.Setenv("AppData", cfg)
	got, err := resolveDataDir()
	if err != nil || filepath.Base(got) != "CanvasInfinity" {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestMigrateLegacyStateCopiesWithoutOverwriteOrDelete(t *testing.T) {
	root, data := t.TempDir(), t.TempDir()
	write := func(dir, name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(root, ".canvas-infinity-boards.json", `{"boards":[1]}`)
	write(root, ".canvas-infinity-alerts.json", `{"old":true}`)
	write(data, ".canvas-infinity-alerts.json", `{"new":true}`)
	write(root, "unrelated.json", `{}`)

	copied := migrateLegacyState(root, data)
	if len(copied) != 1 || copied[0] != ".canvas-infinity-boards.json" {
		t.Fatalf("copied = %v", copied)
	}
	if b, _ := os.ReadFile(filepath.Join(data, ".canvas-infinity-boards.json")); string(b) != `{"boards":[1]}` {
		t.Fatalf("boards not copied: %s", b)
	}
	if b, _ := os.ReadFile(filepath.Join(data, ".canvas-infinity-alerts.json")); string(b) != `{"new":true}` {
		t.Fatalf("existing file overwritten: %s", b)
	}
	if _, err := os.Stat(filepath.Join(root, ".canvas-infinity-boards.json")); err != nil {
		t.Fatalf("original removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(data, "unrelated.json")); err == nil {
		t.Fatal("unknown file copied")
	}
	if again := migrateLegacyState(root, data); len(again) != 0 {
		t.Fatalf("second run copied %v", again)
	}
}

func TestWriteDurableHistoryLimitedToTen(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "state.json")
	for i := 0; i < 15; i++ {
		body, _ := json.Marshal(map[string]int{"n": i})
		if err := writeDurable(p, body); err != nil {
			t.Fatal(err)
		}
	}
	// identical content must not add history
	body, _ := json.Marshal(map[string]int{"n": 14})
	if err := writeDurable(p, body); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(dir, "history"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 10 {
		t.Fatalf("history entries = %d, want 10", len(entries))
	}
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), "state.json.") {
			t.Fatalf("bad history name %s", e.Name())
		}
	}
	if b, _ := os.ReadFile(p); string(b) != `{"n":14}` {
		t.Fatalf("current = %s", b)
	}
	if leftovers, _ := filepath.Glob(p + ".tmp.*"); len(leftovers) != 0 {
		t.Fatalf("tmp files left: %v", leftovers)
	}
}

func TestReadOrQuarantine(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "s.json")
	if _, _, err := readOrQuarantine(p); !os.IsNotExist(err) {
		t.Fatalf("want not-exist, got %v", err)
	}
	_ = os.WriteFile(p, []byte(`{"ok":1}`), 0600)
	if d, q, err := readOrQuarantine(p); err != nil || q != "" || string(d) != `{"ok":1}` {
		t.Fatalf("valid: %s %q %v", d, q, err)
	}
	_ = os.WriteFile(p, []byte(`{broken`), 0600)
	d, q, err := readOrQuarantine(p)
	if err != nil || d != nil || q == "" || !strings.Contains(q, ".corrupt-") {
		t.Fatalf("corrupt: %s %q %v", d, q, err)
	}
	if _, err := os.Stat(p); err == nil {
		t.Fatal("corrupt file still in place")
	}
	if b, _ := os.ReadFile(q); string(b) != `{broken` {
		t.Fatalf("quarantined content = %s", b)
	}
}

func TestStateStoreQuarantinesCorruptFile(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, ".canvas-infinity-boards.json"), []byte("nope"), 0600)
	if NewStateStore(dir).Load() != nil {
		t.Fatal("expected nil state")
	}
	m, _ := filepath.Glob(filepath.Join(dir, ".canvas-infinity-boards.json.corrupt-*"))
	if len(m) != 1 {
		t.Fatalf("quarantine files = %v", m)
	}
}

func TestBoardsPutValidation(t *testing.T) {
	srv := NewServer(t.TempDir())
	put := func(query, body string) int {
		req := httptest.NewRequest(http.MethodPut, "/api/boards"+query, strings.NewReader(body))
		rec := httptest.NewRecorder()
		srv.handleBoardsState(rec, req)
		return rec.Code
	}
	for _, bad := range []string{`{}`, `[]`, `{"boards":null}`, `{"boards":{}}`, `not json`} {
		if c := put("", bad); c != 400 {
			t.Fatalf("%s -> %d, want 400", bad, c)
		}
	}
	if c := put("", `{"boards":[]}`); c != 200 {
		t.Fatalf("empty boards with no saved state -> %d, want 200", c)
	}
	if c := put("", `{"version":2,"boards":[{"id":"b1"}]}`); c != 200 {
		t.Fatalf("normal save -> %d", c)
	}
	if c := put("", `{"boards":[]}`); c != 400 {
		t.Fatalf("empty over saved -> %d, want 400", c)
	}
	if c := put("?allowEmpty=1", `{"boards":[]}`); c != 200 {
		t.Fatalf("allowEmpty -> %d, want 200", c)
	}
}
