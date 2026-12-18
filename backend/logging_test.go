package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestRotatingFileRotatesAndPrunes(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "engine-20200101-000000.000.log")
	if err := os.WriteFile(old, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-8 * 24 * time.Hour)
	_ = os.Chtimes(old, past, past)
	rf, err := newRotatingFile(dir, 100)
	if err != nil {
		t.Fatal(err)
	}
	defer rf.Close()
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatalf("old rotated file not pruned")
	}
	for i := 0; i < 5; i++ {
		_, _ = rf.Write([]byte(strings.Repeat("a", 60) + "\n"))
	}
	matches, _ := filepath.Glob(filepath.Join(dir, "engine-*.log"))
	if len(matches) == 0 {
		t.Fatal("expected rotated files")
	}
}

func TestRequestIDHandling(t *testing.T) {
	var seen string
	h := withRequestLog(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = requestIDFrom(r.Context())
		w.WriteHeader(http.StatusTeapot)
	}))
	for _, tc := range []struct {
		in   string
		keep bool
	}{{"abcdEFGH-12_x", true}, {"short", false}, {"bad id with spaces", false}} {
		req := httptest.NewRequest("GET", "/x?token=secret", nil)
		req.Header.Set("X-Request-Id", tc.in)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		got := rec.Header().Get("X-Request-Id")
		if got != seen || (tc.keep && got != tc.in) || (!tc.keep && !validRequestID.MatchString(got)) {
			t.Fatalf("in=%q got=%q seen=%q", tc.in, got, seen)
		}
	}
}

func TestMiddlewareKeepsFlusherAndHijacker(t *testing.T) {
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upgrade: %v", err)
			return
		}
		defer c.Close()
		_ = c.WriteMessage(websocket.TextMessage, []byte("hi"))
	})
	mux.HandleFunc("/sse", func(w http.ResponseWriter, r *http.Request) {
		f, ok := w.(http.Flusher)
		if !ok {
			t.Error("no Flusher")
			return
		}
		_, _ = w.Write([]byte("data: 1\n\n"))
		f.Flush()
	})
	ts := httptest.NewServer(withRequestLog(mux))
	defer ts.Close()

	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ts.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	_, msg, err := c.ReadMessage()
	c.Close()
	if err != nil || string(msg) != "hi" {
		t.Fatalf("ws: %v %q", err, msg)
	}
	resp, err := http.Get(ts.URL + "/sse")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	line, _ := bufio.NewReader(resp.Body).ReadString('\n')
	if line != "data: 1\n" {
		t.Fatalf("sse: %q", line)
	}
}

func TestAuditWritesAndNilSafe(t *testing.T) {
	var s Server
	s.audit(nil, "noop", nil) // no auditor configured
	dir := t.TempDir()
	closeFn, err := setupLogging(dir)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/x", nil)
	h := withRequestLog(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.audit(r, "session.spawn", map[string]any{"sessionId": "s1", "vaultSecretsInjected": 2})
	}))
	h.ServeHTTP(httptest.NewRecorder(), req)
	closeFn()
	data, _ := os.ReadFile(filepath.Join(dir, "logs", "audit.jsonl"))
	var e map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(data), &e); err != nil {
		t.Fatalf("%v: %s", err, data)
	}
	if e["event"] != "session.spawn" || e["sessionId"] != "s1" || e["requestId"] == nil || e["ts"] == nil {
		t.Fatalf("bad entry %v", e)
	}
}

func TestClientErrors(t *testing.T) {
	clientErrors = clientErrorLimiter{}
	var s Server
	post := func(body string) int {
		rec := httptest.NewRecorder()
		s.handleClientErrors(rec, httptest.NewRequest("POST", "/api/client-errors", strings.NewReader(body)))
		return rec.Code
	}
	ok := `{"message":"boom","source":"error","url":"http://127.0.0.1/?token=x","ts":1}`
	if c := post(ok); c != 204 {
		t.Fatalf("got %d", c)
	}
	if c := post(`{"message":"x","source":"nope"}`); c != 400 {
		t.Fatalf("bad source got %d", c)
	}
	var last int
	for i := 0; i < 35; i++ {
		last = post(ok)
	}
	if last != 429 {
		t.Fatalf("expected 429, got %d", last)
	}
}
