package main

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"sync"
	"time"
)

const (
	clientErrorMaxBody   = 32 * 1024
	clientErrorPerMinute = 30
)

// clientErrorLimiter is a simple global fixed-window counter.
type clientErrorLimiter struct {
	mu    sync.Mutex
	start time.Time
	count int
}

func (l *clientErrorLimiter) allow(now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.start) >= time.Minute {
		l.start, l.count = now, 0
	}
	if l.count >= clientErrorPerMinute {
		return false
	}
	l.count++
	return true
}

var clientErrors clientErrorLimiter

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func (s *Server) handleClientErrors(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Message   string  `json:"message"`
		Stack     string  `json:"stack"`
		Source    string  `json:"source"`
		Component string  `json:"component"`
		URL       string  `json:"url"`
		TS        float64 `json:"ts"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, clientErrorMaxBody)).Decode(&req); err != nil {
		writeAPIError(w, r, decodeError())
		return
	}
	switch req.Source {
	case "error", "unhandledrejection", "boundary":
	default:
		writeAPIError(w, r, errInvalidInput("invalid source"))
		return
	}
	if !clientErrors.allow(time.Now()) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "rate limited"})
		return
	}
	// The page URL may carry the UI token in its query string; keep scheme/host/path only.
	pageURL := truncateRunes(req.URL, 512)
	if u, err := parseLoggableURL(pageURL); err == nil {
		pageURL = u
	}
	slog.Error("client error",
		"source", "client", "kind", req.Source,
		"message", truncateRunes(req.Message, 1000),
		"stack", truncateRunes(req.Stack, 8000),
		"component", truncateRunes(req.Component, 200),
		"url", pageURL, "clientTs", req.TS,
		"requestId", requestIDFrom(r.Context()))
	w.WriteHeader(http.StatusNoContent)
}

func parseLoggableURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	u.RawQuery, u.Fragment, u.User = "", "", nil
	return u.String(), nil
}
