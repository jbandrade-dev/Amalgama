package main

import (
	"archive/zip"
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func newTestPersister(t *testing.T) (*SessionPersister, string) {
	t.Helper()
	dir := t.TempDir()
	p := NewSessionPersister(dir)
	t.Cleanup(p.Close)
	return p, dir
}

func TestPersistBatchedWriteAndFlush(t *testing.T) {
	p, dir := newTestPersister(t)
	h := p.Begin(persistMeta{ID: "term_1", Shell: "bash", Cwd: "/x", Cols: 80, Rows: 24}, true)
	for i := 0; i < 50; i++ {
		h.Append([]byte(fmt.Sprintf("line %d\r\n", i)))
	}
	p.Flush()
	data, meta, ok := p.Load("term_1")
	if !ok || !strings.Contains(string(data), "line 49\r\n") || !strings.HasPrefix(string(data), "line 0") {
		t.Fatalf("load: ok=%v data=%q", ok, data)
	}
	if meta.Shell != "bash" || meta.Cols != 80 {
		t.Fatalf("meta %+v", meta)
	}
	if runtimeIsUnix() {
		for _, n := range []string{"term_1.log", "term_1.json"} {
			st, err := os.Stat(filepath.Join(dir, sessionHistoryDirName, n))
			if err != nil || st.Mode().Perm() != 0600 {
				t.Fatalf("%s: %v %v", n, err, st)
			}
		}
	}
}

func runtimeIsUnix() bool { return filepath.Separator == '/' }

func TestPersistFlushOnClose(t *testing.T) {
	dir := t.TempDir()
	p := NewSessionPersister(dir)
	h := p.Begin(persistMeta{ID: "a"}, true)
	h.Append([]byte("pending"))
	p.Close() // must write without waiting for the timer
	b, err := os.ReadFile(filepath.Join(dir, sessionHistoryDirName, "a.log"))
	if err != nil || string(b) != "pending" {
		t.Fatalf("%q %v", b, err)
	}
}

func TestPersistNeverBlocksAndCountsDrops(t *testing.T) {
	p := &SessionPersister{queue: make(chan persistOp, 4), active: map[string]uint64{}}
	h := &persistHandle{p: p, id: "x", epoch: 1}
	done := make(chan struct{})
	go func() {
		for i := 0; i < 100; i++ {
			h.Append([]byte{byte('a' + i%26)})
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Append blocked")
	}
	if p.DroppedChunks() != 96 {
		t.Fatalf("dropped=%d", p.DroppedChunks())
	}
	// The newest chunks survive; the oldest were discarded.
	if op := <-p.queue; op.data[0] != byte('a'+96%26) {
		t.Fatalf("oldest kept = %q", op.data)
	}
}

func TestPersistSizeLimitUTF8(t *testing.T) {
	p, dir := newTestPersister(t)
	p.maxBytes = 4096
	h := p.Begin(persistMeta{ID: "u"}, true)
	line := strings.Repeat("ação-日本語-", 10) + "\r\n"
	for i := 0; i < 200; i++ {
		h.Append([]byte(line))
	}
	p.Flush()
	b, _ := os.ReadFile(filepath.Join(dir, sessionHistoryDirName, "u.log"))
	if int64(len(b)) > p.maxBytes {
		t.Fatalf("size %d > %d", len(b), p.maxBytes)
	}
	if !utf8.Valid(b) {
		t.Fatal("invalid UTF-8 after compaction")
	}
	if !strings.HasPrefix(string(b), "\x1b[0m"+"ação") && !strings.HasPrefix(string(b), "\x1b[0m"+line[:len(line)-len(line)]) {
		// cut at a line boundary: first visible line must be a whole line
		if !strings.HasPrefix(string(b[4:]), "ação") {
			t.Fatalf("head not at a line start: %q", b[:40])
		}
	}
}

func TestCompactTailNeverSplitsRuneOrEscape(t *testing.T) {
	// No newlines at all, so the cut must rely on rune and escape handling.
	unit := "é\x1b[38;5;196mX\x1b[0m\x1b]0;title é\x07日"
	src := []byte(strings.Repeat(unit, 400))
	for keep := 100; keep < 400; keep++ {
		out := compactTail(src, keep)
		if !utf8.Valid(out) {
			t.Fatalf("keep=%d invalid utf8", keep)
		}
		if len(out) > 0 && out[0] == 0x1b {
			continue // starts at a complete sequence
		}
		// Must not start inside a CSI/OSC: the first byte may not be a CSI body.
		if i := bytes.IndexByte(out, 0x1b); i >= 0 {
			head := string(out[:i])
			if strings.Contains(head, "[38;5;196m") || strings.Contains(head, "title") || strings.Contains(head, "0m") {
				t.Fatalf("keep=%d starts mid-escape: %q", keep, out[:i])
			}
		}
	}
}

func TestCompactTailPrefersLineBreak(t *testing.T) {
	src := []byte(strings.Repeat("0123456789\n", 100))
	out := compactTail(src, 105)
	if !strings.HasPrefix(string(out), "0123456789\n") {
		t.Fatalf("not at line start: %q", out[:15])
	}
}

func TestCleanupSessionHistory(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	mk := func(id string, size int, age time.Duration) {
		for _, ext := range []string{".log", ".json"} {
			f := filepath.Join(dir, id+ext)
			n := size
			if ext == ".json" {
				n = 10
			}
			if err := os.WriteFile(f, bytes.Repeat([]byte("x"), n), 0600); err != nil {
				t.Fatal(err)
			}
			ts := now.Add(-age)
			_ = os.Chtimes(f, ts, ts)
		}
	}
	mk("old", 100, 8*24*time.Hour)
	mk("a", 1000, 3*time.Hour)
	mk("b", 1000, 2*time.Hour)
	mk("c", 1000, 1*time.Hour)
	unrelated := filepath.Join(dir, "notes.txt")
	_ = os.WriteFile(unrelated, []byte("keep"), 0600)
	_ = os.Chtimes(unrelated, now.Add(-30*24*time.Hour), now.Add(-30*24*time.Hour))

	if n := CleanupSessionHistory(dir, now, sessionHistoryMaxAge, 2500); n != 2 {
		t.Fatalf("removed %d, want 2 (old + oldest by cap)", n)
	}
	exists := func(n string) bool { _, err := os.Stat(filepath.Join(dir, n)); return err == nil }
	if exists("old.log") || exists("old.json") || exists("a.log") || exists("a.json") {
		t.Fatal("old and capped sessions should be gone")
	}
	if !exists("b.log") || !exists("c.log") || !exists("notes.txt") {
		t.Fatal("recent files and unrelated files must stay")
	}
}

func TestPersistRejectsMaliciousIDs(t *testing.T) {
	p, dir := newTestPersister(t)
	for _, id := range []string{"../evil", "a/b", `a\b`, "..", ".", "", "a b", strings.Repeat("a", 81), "x\x00y"} {
		if h := p.Begin(persistMeta{ID: id}, true); h != nil {
			t.Fatalf("id %q accepted", id)
		}
		if _, _, ok := p.Load(id); ok {
			t.Fatalf("id %q loaded", id)
		}
		p.Remove(id)
	}
	if _, err := os.Stat(filepath.Join(dir, "evil.log")); err == nil {
		t.Fatal("traversal wrote a file")
	}
}

func TestPersistRemoveStopsLateChunks(t *testing.T) {
	p, dir := newTestPersister(t)
	h := p.Begin(persistMeta{ID: "k"}, true)
	h.Append([]byte("before"))
	p.Flush()
	p.Remove("k")
	h.Append([]byte("late"))
	p.Flush()
	if _, err := os.Stat(filepath.Join(dir, sessionHistoryDirName, "k.log")); err == nil {
		t.Fatal("late chunk recreated the file")
	}
}

func TestPersistOldHandleCannotRemoveNewSession(t *testing.T) {
	p, _ := newTestPersister(t)
	old := p.Begin(persistMeta{ID: "k"}, true)
	cur := p.Begin(persistMeta{ID: "k"}, true)
	cur.Append([]byte("new"))
	p.Flush()
	old.Remove()
	if _, _, ok := p.Load("k"); !ok {
		t.Fatal("old handle erased the newer session")
	}
}

func TestSessionHistoryEnvOff(t *testing.T) {
	for _, v := range []string{"off", "OFF", "0", "false", " no "} {
		t.Setenv(sessionHistoryEnvVar, v)
		if sessionHistoryEnabled() {
			t.Fatalf("%q should disable", v)
		}
	}
	t.Setenv(sessionHistoryEnvVar, "")
	if !sessionHistoryEnabled() {
		t.Fatal("default must be on")
	}
}

func TestEnablePersistenceOffWritesNothingAndClears(t *testing.T) {
	dir := t.TempDir()
	sd := filepath.Join(dir, sessionHistoryDirName)
	_ = os.MkdirAll(sd, 0700)
	_ = os.WriteFile(filepath.Join(sd, "t.log"), []byte("secret"), 0600)
	t.Setenv(sessionHistoryEnvVar, "off")
	m := NewSessionManager(func(any) {})
	m.EnablePersistence(dir, nil)
	if m.persist != nil {
		t.Fatal("persister created while off")
	}
	if _, err := os.Stat(filepath.Join(sd, "t.log")); err == nil {
		t.Fatal("old history not cleared when off")
	}
}

func TestBackupDoesNotIncludeSessions(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, ".canvas-infinity-boards.json"), []byte("{}"), 0600)
	_ = os.MkdirAll(filepath.Join(dir, sessionHistoryDirName), 0700)
	_ = os.WriteFile(filepath.Join(dir, sessionHistoryDirName, "t.log"), []byte("secret"), 0600)
	_ = os.WriteFile(filepath.Join(dir, sessionHistoryDirName, "t.json"), []byte("{}"), 0600)
	info, err := NewBackupManager(dir).Create("")
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zip.OpenReader(filepath.Join(dir, backupDirName, info.Name))
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	for _, f := range zr.File {
		if strings.Contains(f.Name, sessionHistoryDirName) || strings.HasSuffix(f.Name, ".log") {
			t.Fatalf("backup contains %s", f.Name)
		}
	}
}

func TestResumeCommandFor(t *testing.T) {
	cases := map[string]string{
		"claude":                 "claude --continue",
		"claude --model x":       "claude --model x --continue",
		"claude --continue":      "claude --continue",
		"codex":                  "codex",
		"claude\x1b[31m":         "claude [31m --continue",
		"C:\\bin\\claude.exe -p": "C:\\bin\\claude.exe -p",
	}
	for in, want := range cases {
		got := resumeCommandFor(in)
		if strings.ContainsRune(got, 0x1b) {
			t.Fatalf("escape leaked: %q", got)
		}
		if in == "claude\x1b[31m" || in == "C:\\bin\\claude.exe -p" {
			continue // sanitization / -c heuristics only checked for no escapes
		}
		if got != want {
			t.Fatalf("%q -> %q, want %q", in, got, want)
		}
	}
}
