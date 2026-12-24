package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func TestListenEnginePortZero(t *testing.T) {
	ln, port, err := listenEngine("127.0.0.1", "0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if port == "" || port == "0" {
		t.Fatalf("expected a real port, got %q", port)
	}
	if !strings.HasSuffix(ln.Addr().String(), ":"+port) {
		t.Fatalf("addr %s does not match port %s", ln.Addr(), port)
	}
}

func TestResolveGatewayPort(t *testing.T) {
	got, err := resolveGatewayPort("127.0.0.1", "4579")
	if err != nil || got != "4579" {
		t.Fatalf("explicit port changed: %q %v", got, err)
	}
	got, err = resolveGatewayPort("127.0.0.1", "0")
	if err != nil || got == "" || got == "0" {
		t.Fatalf("port 0 not resolved: %q %v", got, err)
	}
}

func TestEngineNonceHealth(t *testing.T) {
	srv := NewServer(t.TempDir())
	cases := []struct {
		nonce string
		want  bool
	}{
		{"abcdefgh1234", true},
		{"short", false},
		{"has space in it", false},
		{"bad/chars!!", false},
		{strings.Repeat("a", 65), false},
		{"", false},
	}
	for _, c := range cases {
		t.Setenv("CANVAS_ENGINE_NONCE", c.nonce)
		rec := httptest.NewRecorder()
		srv.handleHealth(rec, httptest.NewRequest(http.MethodGet, "/api/health", nil))
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		got, ok := body["nonce"]
		if ok != c.want || (ok && got != c.nonce) {
			t.Errorf("nonce %q: present=%v value=%v, want present=%v", c.nonce, ok, got, c.want)
		}
	}
}

func TestEngineInfoFile(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CANVAS_ENGINE_NONCE", "abcdefgh1234")
	t.Setenv("CANVAS_UI_TOKEN", strings.Repeat("t", 40))
	if err := writeEngineInfo(dir, "5001", "5002"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, engineInfoFilename)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var info map[string]any
	if err := json.Unmarshal(raw, &info); err != nil {
		t.Fatal(err)
	}
	if info["port"] != float64(5001) || info["gatewayPort"] != float64(5002) || info["pid"] != float64(os.Getpid()) {
		t.Fatalf("unexpected content: %s", raw)
	}
	for _, k := range []string{"startedAt", "version"} {
		if _, ok := info[k]; !ok {
			t.Errorf("missing %s", k)
		}
	}
	if strings.Contains(string(raw), "abcdefgh1234") || strings.Contains(string(raw), strings.Repeat("t", 40)) {
		t.Fatal("engine.json leaked nonce or token")
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(path)
		if st.Mode().Perm() != 0600 {
			t.Fatalf("mode = %v, want 0600", st.Mode().Perm())
		}
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("temp files left behind: %v", entries)
	}
	removeEngineInfo(dir)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("engine.json not removed: %v", err)
	}
}

func TestReadyLine(t *testing.T) {
	if got := readyLine("1234", "5678"); got != "CANVAS_ENGINE_READY port=1234 gatewayPort=5678" {
		t.Fatal(got)
	}
}

func TestStaticSourceOrder(t *testing.T) {
	root := t.TempDir()
	mk := func(dir string) {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(dir), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	read := func(fsys http.FileSystem) string {
		f, err := fsys.Open("/index.html")
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		b := make([]byte, 4096)
		n, _ := f.Read(b)
		return string(b[:n])
	}
	embedded := fstest.MapFS{"index.html": {Data: []byte("embedded")}}
	empty := fstest.MapFS{".placeholder": {Data: nil}}

	t.Setenv("CANVAS_STATIC_DIR", "")
	if src, _ := staticSource(root, empty); src != nil {
		t.Fatal("expected no source")
	}
	mk(filepath.Join(root, "dist"))
	if src, _ := staticSource(root, empty); src == nil || read(src) != filepath.Join(root, "dist") {
		t.Fatal("placeholder-only embed must fall back to dist")
	}
	if src, _ := staticSource(root, embedded); src == nil || read(src) != "embedded" {
		t.Fatal("embedded must beat dist")
	}
	custom := filepath.Join(t.TempDir(), "custom")
	mk(custom)
	t.Setenv("CANVAS_STATIC_DIR", custom)
	if src, _ := staticSource(root, embedded); src == nil || read(src) != custom {
		t.Fatal("CANVAS_STATIC_DIR must win")
	}
	t.Setenv("CANVAS_STATIC_DIR", filepath.Join(root, "missing"))
	if src, _ := staticSource(root, embedded); src == nil || read(src) != "embedded" {
		t.Fatal("invalid CANVAS_STATIC_DIR must fall through")
	}
}

func TestEmbeddedWebRootHasNoIndexByDefault(t *testing.T) {
	// The committed tree only has .placeholder; a real build adds index.html.
	if _, err := os.Stat("webdist/index.html"); err == nil {
		t.Skip("webdist holds a built frontend")
	}
	root := embeddedWebRoot()
	if root == nil {
		t.Fatal("embeddedWebRoot returned nil")
	}
	if src, _ := staticSource(t.TempDir(), root); src != nil {
		t.Fatal("placeholder-only embed must not count as a source")
	}
}

func TestResolveNodeAndScriptEnv(t *testing.T) {
	dir := t.TempDir()
	fake := filepath.Join(dir, "fake-node")
	script := filepath.Join(dir, "gw.mjs")
	for _, p := range []string{fake, script} {
		if err := os.WriteFile(p, []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("CANVAS_NODE_PATH", fake)
	if got, err := resolveNodePath(); err != nil || got != fake {
		t.Fatalf("node path: %q %v", got, err)
	}
	t.Setenv("CANVAS_NODE_PATH", filepath.Join(dir, "nope"))
	if _, err := resolveNodePath(); err == nil {
		t.Fatal("missing CANVAS_NODE_PATH must error, not fall back")
	}

	t.Setenv("CANVAS_GATEWAY_SCRIPT", script)
	if got, err := resolveGatewayScript(t.TempDir()); err != nil || got != script {
		t.Fatalf("script: %q %v", got, err)
	}
	t.Setenv("CANVAS_GATEWAY_SCRIPT", "relative/gw.mjs")
	if _, err := resolveGatewayScript(dir); err == nil {
		t.Fatal("relative script path must be refused")
	}
	t.Setenv("CANVAS_GATEWAY_SCRIPT", filepath.Join(dir, "nope.mjs"))
	if _, err := resolveGatewayScript(dir); err == nil {
		t.Fatal("missing script must error")
	}
}

func TestStartGatewayUsesConfiguredNodeAndScript(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as fake node")
	}
	dir := t.TempDir()
	marker := filepath.Join(dir, "marker")
	fake := filepath.Join(dir, "fake-node")
	body := "#!/bin/sh\necho \"$1 $ELECTRON_RUN_AS_NODE $LLM_GATEWAY_PORT\" > " + marker + "\nsleep 30\n"
	if err := os.WriteFile(fake, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "gw.mjs")
	if err := os.WriteFile(script, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CANVAS_NODE_PATH", fake)
	t.Setenv("CANVAS_GATEWAY_SCRIPT", script)
	t.Setenv("ELECTRON_RUN_AS_NODE", "1")
	sup := startSiblingLLMGateway(dir, dir, "tok", "127.0.0.1:5999")
	defer sup.Stop()
	var got []byte
	for i := 0; i < 100; i++ {
		if b, err := os.ReadFile(marker); err == nil && len(b) > 0 {
			got = b
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if strings.TrimSpace(string(got)) != script+" 1 5999" {
		t.Fatalf("fake node saw %q", got)
	}
}

func TestScrubEngineEnvKeepsGatewayVarsAside(t *testing.T) {
	t.Setenv(uiTokenEnvVar, strings.Repeat("x", 40))
	t.Setenv("ELECTRON_RUN_AS_NODE", "1")
	t.Cleanup(func() { gatewayOnlyEnv.Store(nil) })

	scrubEngineEnv()

	if _, ok := os.LookupEnv(uiTokenEnvVar); ok {
		t.Fatalf("%s is still in the engine environment", uiTokenEnvVar)
	}
	if _, ok := os.LookupEnv("ELECTRON_RUN_AS_NODE"); ok {
		t.Fatal("ELECTRON_RUN_AS_NODE is still in the engine environment")
	}
	got := gatewayExtraEnv()
	if len(got) != 1 || got[0] != "ELECTRON_RUN_AS_NODE=1" {
		t.Fatalf("gatewayExtraEnv() = %v, want [ELECTRON_RUN_AS_NODE=1]", got)
	}
	for _, kv := range BuildRefreshedEnv(os.Environ()) {
		if strings.HasPrefix(kv, uiTokenEnvVar+"=") || strings.HasPrefix(kv, "ELECTRON_RUN_AS_NODE=") {
			t.Fatalf("terminal environment leaks %s", strings.SplitN(kv, "=", 2)[0])
		}
	}
}

func TestScrubEngineEnvWithoutGatewayVars(t *testing.T) {
	t.Setenv("ELECTRON_RUN_AS_NODE", "")
	os.Unsetenv("ELECTRON_RUN_AS_NODE")
	t.Cleanup(func() { gatewayOnlyEnv.Store(nil) })
	scrubEngineEnv()
	if got := gatewayExtraEnv(); len(got) != 0 {
		t.Fatalf("gatewayExtraEnv() = %v, want empty", got)
	}
}
