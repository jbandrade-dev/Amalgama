package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	logMaxBytes  = 10 * 1024 * 1024
	logMaxAge    = 7 * 24 * time.Hour
	logFileName  = "engine.log"
	logRotatePfx = "engine-"
)

// rotatingFile is an append-only log file that rotates by size and prunes old
// rotated files. Hand-rolled to avoid a new dependency.
type rotatingFile struct {
	mu   sync.Mutex
	dir  string
	f    *os.File
	size int64
	max  int64
}

func newRotatingFile(dir string, max int64) (*rotatingFile, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	rf := &rotatingFile{dir: dir, max: max}
	if err := rf.open(); err != nil {
		return nil, err
	}
	rf.prune(time.Now())
	return rf, nil
}

func (rf *rotatingFile) open() error {
	f, err := os.OpenFile(filepath.Join(rf.dir, logFileName), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return err
	}
	rf.f, rf.size = f, st.Size()
	return nil
}

func (rf *rotatingFile) Write(p []byte) (int, error) {
	rf.mu.Lock()
	defer rf.mu.Unlock()
	if rf.f == nil {
		return 0, errors.New("log file closed")
	}
	if rf.size > 0 && rf.size+int64(len(p)) > rf.max {
		rf.rotate()
	}
	n, err := rf.f.Write(p)
	rf.size += int64(n)
	return n, err
}

func (rf *rotatingFile) rotate() {
	_ = rf.f.Close()
	now := time.Now()
	stamp := now.Format("20060102-150405.000")
	_ = os.Rename(filepath.Join(rf.dir, logFileName), filepath.Join(rf.dir, logRotatePfx+stamp+".log"))
	if err := rf.open(); err != nil {
		rf.f = nil
		return
	}
	rf.prune(now)
}

// prune removes rotated files older than logMaxAge.
func (rf *rotatingFile) prune(now time.Time) {
	entries, err := os.ReadDir(rf.dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasPrefix(name, logRotatePfx) || !strings.HasSuffix(name, ".log") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		if now.Sub(info.ModTime()) > logMaxAge {
			_ = os.Remove(filepath.Join(rf.dir, name))
		}
	}
}

func (rf *rotatingFile) Close() error {
	rf.mu.Lock()
	defer rf.mu.Unlock()
	if rf.f == nil {
		return nil
	}
	err := rf.f.Close()
	rf.f = nil
	return err
}

// setupLogging routes slog and the standard log package to
// <baseDir>/logs/engine.log (JSON, rotated) and stderr, and opens the audit log.
func setupLogging(baseDir string) (closeFn func(), err error) {
	dir := filepath.Join(baseDir, "logs")
	rf, err := newRotatingFile(dir, logMaxBytes)
	if err != nil {
		return func() {}, err
	}
	aud, err := newAuditLog(filepath.Join(dir, "audit.jsonl"))
	if err != nil {
		_ = rf.Close()
		return func() {}, err
	}
	sink := io.MultiWriter(rf, os.Stderr)
	setChildLogSink(sink)
	logger := slog.New(slog.NewJSONHandler(sink, &slog.HandlerOptions{Level: slog.LevelInfo}))
	// SetDefault also points the standard log package at this handler.
	slog.SetDefault(logger)
	setAuditLog(aud)
	return func() {
		setChildLogSink(nil)
		setAuditLog(nil)
		_ = aud.Close()
		_ = rf.Close()
	}, nil
}

// childLogSink is where child processes that log JSON lines (the Node LLM
// gateway) write, so their lines land in engine.log next to the engine's.
var childLogSink atomic.Pointer[io.Writer]

func setChildLogSink(w io.Writer) {
	if w == nil {
		childLogSink.Store(nil)
		return
	}
	childLogSink.Store(&w)
}

// childLogWriter resolves the sink on every write, so it keeps working if
// logging is set up after the child starts and falls back to stderr.
type childLogWriter struct{}

func (childLogWriter) Write(p []byte) (int, error) {
	if w := childLogSink.Load(); w != nil {
		return (*w).Write(p)
	}
	return os.Stderr.Write(p)
}

type ctxKey int

const requestIDKey ctxKey = 1

var validRequestID = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

func newRequestID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func requestIDFrom(ctx context.Context) string {
	id, _ := ctx.Value(requestIDKey).(string)
	return id
}

// statusWriter records the status and keeps Hijacker, Flusher and Unwrap
// working (WebSocket upgrade, SSE from the LLM proxy).
type statusWriter struct {
	http.ResponseWriter
	status   int
	hijacked bool
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Flush() {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	c, rw, err := h.Hijack()
	if err == nil {
		w.hijacked = true
	}
	return c, rw, err
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func quietRoute(path string) bool {
	if path == "/health" || path == "/api/health" {
		return true
	}
	return strings.HasPrefix(path, "/api/windows/") && strings.HasSuffix(path, "/thumbnail")
}

// withRequestLog assigns a request id and logs one line per request. The query
// string is never logged because it can carry the UI token.
func withRequestLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-Id")
		if !validRequestID.MatchString(id) {
			id = newRequestID()
		}
		w.Header().Set("X-Request-Id", id)
		r = r.WithContext(context.WithValue(r.Context(), requestIDKey, id))
		sw := &statusWriter{ResponseWriter: w}
		start := time.Now()
		next.ServeHTTP(sw, r)
		status := sw.status
		if status == 0 {
			status = http.StatusOK
			if sw.hijacked {
				status = http.StatusSwitchingProtocols
			}
		}
		level := slog.LevelInfo
		if quietRoute(r.URL.Path) {
			level = slog.LevelDebug
		}
		slog.Log(r.Context(), level, "http request",
			"method", r.Method, "route", r.URL.Path, "status", status,
			"durationMs", time.Since(start).Milliseconds(), "requestId", id)
	})
}
