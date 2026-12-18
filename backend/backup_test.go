package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeT(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func zipNames(t *testing.T, path string) map[string]bool {
	t.Helper()
	zr, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	m := map[string]bool{}
	for _, f := range zr.File {
		m[f.Name] = true
	}
	return m
}

func seedData(t *testing.T, dir string) {
	writeT(t, filepath.Join(dir, ".canvas-infinity-boards.json"), `{"boards":[1]}`)
	writeT(t, filepath.Join(dir, ".canvas-infinity-llm.json"), `{"k":"v"}`)
	writeT(t, filepath.Join(dir, "history", ".canvas-infinity-boards.json.20260101-000000.000000000"), `{"boards":[]}`)
	writeT(t, filepath.Join(dir, "logs", "engine.log"), "log")
	writeT(t, filepath.Join(dir, "backups", "other.txt"), "x")
	writeT(t, filepath.Join(dir, ".canvas-infinity-boards.json.corrupt-20260101-000000"), "bad")
	writeT(t, filepath.Join(dir, ".canvas-infinity-boards.json.tmp.abcd"), "tmp")
}

func TestBackupCreateListExclusions(t *testing.T) {
	dir := t.TempDir()
	seedData(t, dir)
	_ = os.Symlink(filepath.Join(dir, "logs", "engine.log"), filepath.Join(dir, "link.json"))
	m := NewBackupManager(dir)
	info, err := m.Create("")
	if err != nil {
		t.Fatal(err)
	}
	if !validBackupName(info.Name) || info.SizeBytes <= 0 {
		t.Fatalf("bad info %+v", info)
	}
	p := filepath.Join(dir, "backups", info.Name)
	if st, _ := os.Stat(p); st.Mode().Perm()&0077 != 0 && os.PathSeparator == '/' {
		t.Fatalf("backup perms too open: %v", st.Mode())
	}
	names := zipNames(t, p)
	for _, want := range []string{".canvas-infinity-boards.json", ".canvas-infinity-llm.json", "history/.canvas-infinity-boards.json.20260101-000000.000000000"} {
		if !names[want] {
			t.Errorf("missing %s in %v", want, names)
		}
	}
	for n := range names {
		if strings.HasPrefix(n, "logs") || strings.HasPrefix(n, "backups") || strings.Contains(n, ".corrupt-") || strings.Contains(n, ".tmp") || n == "link.json" {
			t.Errorf("unexpected %s", n)
		}
	}
	if l := m.List(); len(l) != 1 || l[0].Name != info.Name {
		t.Fatalf("list: %+v", l)
	}
	if NewBackupManager(t.TempDir()).List() == nil {
		t.Fatal("empty list must not be nil")
	}
}

func TestBackupEmptyDataDir(t *testing.T) {
	dir := t.TempDir()
	writeT(t, filepath.Join(dir, "logs", "a.log"), "x")
	m := NewBackupManager(dir)
	if _, err := m.Create(""); err == nil {
		t.Fatal("expected error for empty state")
	}
	if name, err := m.EnsureDaily(); err != nil || name != "" {
		t.Fatalf("EnsureDaily empty: %q %v", name, err)
	}
	if len(m.List()) != 0 {
		t.Fatal("no backup expected")
	}
}

func TestBackupRoundTrip(t *testing.T) {
	dir := t.TempDir()
	seedData(t, dir)
	m := NewBackupManager(dir)
	info, err := m.Create("")
	if err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(dir, ".canvas-infinity-boards.json")
	writeT(t, f, `{"boards":["changed"]}`)
	restored, safety, err := m.Restore(info.Name)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(f); string(b) != `{"boards":[1]}` {
		t.Fatalf("content not restored: %s", b)
	}
	if len(restored) == 0 || safety == "" {
		t.Fatalf("restored=%v safety=%q", restored, safety)
	}
	if !strings.HasSuffix(safety, "-safety.zip") {
		t.Fatalf("safety name %q", safety)
	}
	// The safety backup holds the pre-restore (changed) state.
	zr, _ := zip.OpenReader(filepath.Join(dir, "backups", safety))
	defer zr.Close()
	for _, zf := range zr.File {
		if zf.Name == ".canvas-infinity-boards.json" {
			rc, _ := zf.Open()
			var buf bytes.Buffer
			_, _ = buf.ReadFrom(rc)
			rc.Close()
			if buf.String() != `{"boards":["changed"]}` {
				t.Fatalf("safety content: %s", buf.String())
			}
		}
	}
}

func TestBackupInvalidNames(t *testing.T) {
	dir := t.TempDir()
	seedData(t, dir)
	m := NewBackupManager(dir)
	for _, n := range []string{"", "../x.zip", "..\\x.zip", "backups/canvas-backup-20260101-000000.zip", "canvas-backup-20260101-000000.zip/../a", "canvas-backup-2026.zip", "/etc/passwd", "canvas-backup-20260101-000000-evil.zip"} {
		if _, _, err := m.Restore(n); err == nil {
			t.Errorf("name %q accepted", n)
		}
	}
	if _, _, err := m.Restore("canvas-backup-20260101-000000.zip"); err != errBackupNotFound {
		t.Fatalf("want not found, got %v", err)
	}
}

func TestBackupMaliciousZip(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "data")
	writeT(t, filepath.Join(dir, ".canvas-infinity-boards.json"), "orig")
	m := NewBackupManager(dir)
	for _, evil := range []string{"../x", "history/../../x", "/abs.json", "logs/a.json", "sub/dir/x.json", "a.corrupt-1"} {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		w, _ := zw.Create(".canvas-infinity-boards.json")
		_, _ = w.Write([]byte("evil-ok-file"))
		w, _ = zw.Create(evil)
		_, _ = w.Write([]byte("pwned"))
		_ = zw.Close()
		name := "canvas-backup-20260102-000000.zip"
		writeT(t, filepath.Join(dir, "backups", name), buf.String())
		if _, _, err := m.Restore(name); err == nil {
			t.Fatalf("entry %q accepted", evil)
		}
		if b, _ := os.ReadFile(filepath.Join(dir, ".canvas-infinity-boards.json")); string(b) != "orig" {
			t.Fatalf("partial restore with %q: %s", evil, b)
		}
		if _, err := os.Stat(filepath.Join(root, "x")); err == nil {
			t.Fatal("wrote outside data dir")
		}
	}
}

func TestBackupRetention(t *testing.T) {
	dir := t.TempDir()
	m := NewBackupManager(dir)
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	m.now = func() time.Time { return now }
	mk := func(daysAgo int) string {
		n := "canvas-backup-" + now.AddDate(0, 0, -daysAgo).Format(backupTimeLayout) + ".zip"
		writeT(t, filepath.Join(dir, "backups", n), "zip")
		return n
	}
	old := []string{mk(60), mk(40), mk(30), mk(20), mk(1)}
	removed := m.Prune(14)
	if len(removed) != 2 {
		t.Fatalf("removed %v", removed)
	}
	if got := m.List(); len(got) != 3 || got[0].Name != old[4] {
		t.Fatalf("list after prune: %+v", got)
	}
	// All very old: still keep the 3 newest.
	dir2 := t.TempDir()
	m2 := NewBackupManager(dir2)
	m2.now = m.now
	for _, d := range []int{90, 80, 70, 60, 50} {
		writeT(t, filepath.Join(dir2, "backups", "canvas-backup-"+now.AddDate(0, 0, -d).Format(backupTimeLayout)+".zip"), "z")
	}
	m2.Prune(14)
	if len(m2.List()) != 3 {
		t.Fatalf("want 3 kept, got %d", len(m2.List()))
	}
}

func TestBackupRetentionEnv(t *testing.T) {
	t.Setenv("CANVAS_BACKUP_RETENTION_DAYS", "7")
	if backupRetentionDays() != 7 {
		t.Fatal("env not honored")
	}
	t.Setenv("CANVAS_BACKUP_RETENTION_DAYS", "0")
	if backupRetentionDays() != backupDefaultRetention {
		t.Fatal("invalid env must fall back")
	}
}

func TestBackupEnsureDaily(t *testing.T) {
	dir := t.TempDir()
	seedData(t, dir)
	m := NewBackupManager(dir)
	n, err := m.EnsureDaily()
	if err != nil || n == "" || !strings.HasSuffix(n, "-auto.zip") {
		t.Fatalf("first: %q %v", n, err)
	}
	if n2, _ := m.EnsureDaily(); n2 != "" {
		t.Fatalf("second run within 24h created %q", n2)
	}
}

func backupTestServer(t *testing.T) (*Server, *httptest.Server, string) {
	dir := t.TempDir()
	srv := NewServerWithData(t.TempDir(), dir)
	ts := httptest.NewServer(srv.NewMux())
	t.Cleanup(ts.Close)
	return srv, ts, dir
}

func doReq(t *testing.T, srv *Server, ts *httptest.Server, method, path, body string) (*http.Response, []byte) {
	t.Helper()
	req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
	req.Header.Set("X-Session-Token", srv.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return resp, buf.Bytes()
}

func TestBackupHandlers(t *testing.T) {
	srv, ts, dir := backupTestServer(t)

	// Unauthenticated is rejected.
	if resp, err := http.Get(ts.URL + "/api/backups"); err != nil || resp.StatusCode == 200 {
		t.Fatalf("unauthenticated list: %v %v", resp, err)
	}

	resp, body := doReq(t, srv, ts, "GET", "/api/backups", "")
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"backups":[]`) || !strings.Contains(string(body), `"retentionDays":14`) {
		t.Fatalf("list: %d %s", resp.StatusCode, body)
	}
	if resp, _ := doReq(t, srv, ts, "POST", "/api/backups", ""); resp.StatusCode != 400 {
		t.Fatalf("empty create: %d", resp.StatusCode)
	}
	if resp, _ := doReq(t, srv, ts, "DELETE", "/api/backups", ""); resp.StatusCode != 405 {
		t.Fatalf("want 405, got %d", resp.StatusCode)
	}

	writeT(t, filepath.Join(dir, ".canvas-infinity-boards.json"), `{"boards":[{"id":"a"}]}`)
	resp, body = doReq(t, srv, ts, "POST", "/api/backups", "")
	var created struct {
		Backup BackupInfo `json:"backup"`
	}
	if resp.StatusCode != 200 || json.Unmarshal(body, &created) != nil || created.Backup.Name == "" {
		t.Fatalf("create: %d %s", resp.StatusCode, body)
	}

	boardsFile := filepath.Join(dir, ".canvas-infinity-boards.json")
	writeT(t, boardsFile, `{"boards":[{"id":"changed"}]}`)
	resp, body = doReq(t, srv, ts, "POST", "/api/backups/restore", `{"name":"`+created.Backup.Name+`"}`)
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"restartRequired":true`) || !strings.Contains(string(body), `"pending":true`) || !strings.Contains(string(body), `-safety.zip`) {
		t.Fatalf("restore: %d %s", resp.StatusCode, body)
	}
	if b, _ := os.ReadFile(boardsFile); string(b) != `{"boards":[{"id":"changed"}]}` {
		t.Fatalf("scheduling must not touch state: %s", b)
	}
	_, body = doReq(t, srv, ts, "GET", "/api/backups", "")
	if !strings.Contains(string(body), `"pendingRestore":"`+created.Backup.Name+`"`) {
		t.Fatalf("pendingRestore missing: %s", body)
	}
	// Creating a backup stays allowed while a restore is pending.
	if resp, _ := doReq(t, srv, ts, "POST", "/api/backups", ""); resp.StatusCode != 200 {
		t.Fatalf("create while pending: %d", resp.StatusCode)
	}
	resp, body = doReq(t, srv, ts, "DELETE", "/api/backups/restore", "")
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"cancelled":true`) {
		t.Fatalf("cancel: %d %s", resp.StatusCode, body)
	}
	_, body = doReq(t, srv, ts, "DELETE", "/api/backups/restore", "")
	if !strings.Contains(string(body), `"cancelled":false`) {
		t.Fatalf("second cancel: %s", body)
	}
	_, body = doReq(t, srv, ts, "GET", "/api/backups", "")
	if !strings.Contains(string(body), `"pendingRestore":""`) {
		t.Fatalf("pendingRestore not cleared: %s", body)
	}
	for _, c := range []struct {
		body, code string
		status     int
	}{
		{`{"name":"../../etc/passwd"}`, "invalid_input", 400},
		{`{"name":"canvas-backup-20200101-000000.zip"}`, "not_found", 404},
		{`nope`, "invalid_input", 400},
	} {
		resp, body := doReq(t, srv, ts, "POST", "/api/backups/restore", c.body)
		if resp.StatusCode != c.status || !strings.Contains(string(body), `"code":"`+c.code+`"`) {
			t.Fatalf("restore %s: %d %s", c.body, resp.StatusCode, body)
		}
	}
	if resp, _ := doReq(t, srv, ts, "GET", "/api/backups/restore", ""); resp.StatusCode != 405 {
		t.Fatalf("want 405, got %d", resp.StatusCode)
	}
}

func TestScheduleRestoreDoesNotTouchState(t *testing.T) {
	dir := t.TempDir()
	seedData(t, dir)
	m := NewBackupManager(dir)
	info, _ := m.Create("")
	f := filepath.Join(dir, ".canvas-infinity-boards.json")
	writeT(t, f, `{"boards":["changed"]}`)
	entries, safety, err := m.ScheduleRestore(info.Name)
	if err != nil || len(entries) == 0 || !strings.HasSuffix(safety, "-safety.zip") {
		t.Fatalf("schedule: %v %q %v", entries, safety, err)
	}
	if b, _ := os.ReadFile(f); string(b) != `{"boards":["changed"]}` {
		t.Fatalf("state touched: %s", b)
	}
	if m.PendingRestore() != info.Name {
		t.Fatalf("pending = %q", m.PendingRestore())
	}
	if st, _ := os.Stat(filepath.Join(dir, "backups", pendingRestoreFile)); st.Mode().Perm()&0077 != 0 && os.PathSeparator == '/' {
		t.Fatalf("marker perms: %v", st.Mode())
	}
	if _, _, err := m.ScheduleRestore("../x"); err != errBackupName {
		t.Fatalf("bad name: %v", err)
	}
	if _, _, err := m.ScheduleRestore("canvas-backup-20200101-000000.zip"); err != errBackupNotFound {
		t.Fatalf("missing: %v", err)
	}
	if !m.CancelPendingRestore() || m.PendingRestore() != "" || m.CancelPendingRestore() {
		t.Fatal("cancel misbehaved")
	}
}

func TestApplyPendingRestore(t *testing.T) {
	dir := t.TempDir()
	seedData(t, dir)
	m := NewBackupManager(dir)
	if name, r, err := m.ApplyPendingRestore(); name != "" || r != nil || err != nil {
		t.Fatalf("no marker: %q %v %v", name, r, err)
	}
	info, _ := m.Create("")
	f := filepath.Join(dir, ".canvas-infinity-boards.json")
	writeT(t, f, `{"boards":["changed"]}`)
	if _, _, err := m.ScheduleRestore(info.Name); err != nil {
		t.Fatal(err)
	}
	// A new manager, as after a restart.
	m2 := NewBackupManager(dir)
	name, restored, err := m2.ApplyPendingRestore()
	if err != nil || name != info.Name || len(restored) == 0 {
		t.Fatalf("apply: %q %v %v", name, restored, err)
	}
	if b, _ := os.ReadFile(f); string(b) != `{"boards":[1]}` {
		t.Fatalf("not restored: %s", b)
	}
	if _, err := os.Stat(filepath.Join(dir, "backups", pendingRestoreFile)); err == nil {
		t.Fatal("marker not removed")
	}
	safeties := 0
	for _, b := range m2.List() {
		if strings.HasSuffix(b.Name, "-safety.zip") {
			safeties++
		}
	}
	if safeties < 2 {
		t.Fatalf("want safety backups from schedule and apply, got %d", safeties)
	}
	if name, _, _ := m2.ApplyPendingRestore(); name != "" {
		t.Fatalf("second apply ran %q", name)
	}
}

func TestApplyPendingRestoreBadMarker(t *testing.T) {
	dir := t.TempDir()
	seedData(t, dir)
	m := NewBackupManager(dir)
	marker := filepath.Join(dir, "backups", pendingRestoreFile)
	for _, content := range []string{"../../etc/passwd", "garbage", "canvas-backup-20200101-000000.zip", ""} {
		writeT(t, marker, content)
		if m.PendingRestore() != "" && content != "canvas-backup-20200101-000000.zip" {
			t.Fatalf("%q reported pending", content)
		}
		before, _ := os.ReadFile(filepath.Join(dir, ".canvas-infinity-boards.json"))
		_, _, err := m.ApplyPendingRestore()
		if err == nil {
			t.Fatalf("%q: expected error", content)
		}
		if _, serr := os.Stat(marker); serr == nil {
			t.Fatalf("%q: marker kept, would loop", content)
		}
		after, _ := os.ReadFile(filepath.Join(dir, ".canvas-infinity-boards.json"))
		if string(before) != string(after) {
			t.Fatalf("%q: state changed", content)
		}
	}
}

func TestBoardsExportImportHandlers(t *testing.T) {
	srv, ts, dir := backupTestServer(t)
	writeT(t, filepath.Join(dir, ".canvas-infinity-boards.json"), `{"boards":[{"id":"a"}]}`)

	resp, exported := doReq(t, srv, ts, "GET", "/api/boards/export", "")
	if resp.StatusCode != 200 || !strings.HasPrefix(resp.Header.Get("Content-Disposition"), `attachment; filename="canvas-boards-`) {
		t.Fatalf("export: %d %v", resp.StatusCode, resp.Header)
	}
	_, boards := doReq(t, srv, ts, "GET", "/api/boards", "")
	if strings.TrimSpace(string(exported)) != strings.TrimSpace(string(boards)) {
		t.Fatalf("export differs from GET /api/boards:\n%s\n%s", exported, boards)
	}

	writeT(t, filepath.Join(dir, ".canvas-infinity-boards.json"), `{"boards":[{"id":"b"}]}`)
	resp, body := doReq(t, srv, ts, "POST", "/api/boards/import", string(exported))
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("import: %d %s", resp.StatusCode, body)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, ".canvas-infinity-boards.json")); !strings.Contains(string(b), `"a"`) {
		t.Fatalf("import not saved: %s", b)
	}
	if entries, _ := os.ReadDir(filepath.Join(dir, "history")); len(entries) == 0 {
		t.Fatal("history not rotated by import")
	}
	// Bare envelope also works.
	if resp, _ := doReq(t, srv, ts, "POST", "/api/boards/import", `{"boards":[{"id":"c"}]}`); resp.StatusCode != 200 {
		t.Fatalf("bare import: %d", resp.StatusCode)
	}
	// Invalid and empty-overwrite are 400.
	for _, bad := range []string{`nope`, `{"x":1}`, `{"boards":[]}`} {
		if resp, _ := doReq(t, srv, ts, "POST", "/api/boards/import", bad); resp.StatusCode != 400 {
			t.Errorf("import %q: %d", bad, resp.StatusCode)
		}
	}
	big := `{"boards":[{"id":"x","pad":"` + strings.Repeat("a", maxBoardsStateBytes) + `"}]}`
	if resp, body := doReq(t, srv, ts, "POST", "/api/boards/import", big); resp.StatusCode != 400 || !strings.Contains(string(body), "maior que 2 MB") || !strings.Contains(string(body), `"code":"invalid_input"`) {
		t.Errorf("big import: %d %s", resp.StatusCode, body)
	}
	if resp, _ := doReq(t, srv, ts, "GET", "/api/boards/import", ""); resp.StatusCode != 405 {
		t.Fatalf("want 405, got %d", resp.StatusCode)
	}
	if resp, _ := doReq(t, srv, ts, "POST", "/api/boards/export", ""); resp.StatusCode != 405 {
		t.Fatalf("want 405, got %d", resp.StatusCode)
	}
}
