package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

func generateSecureToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// authScope selects which credential a route accepts.
type authScope int

const (
	authNone  authScope = iota // public route (health, bootstrap)
	authUI                     // full UI token only
	authAgent                  // UI token or the restricted agent token
)

const uiTokenEnvVar = "CANVAS_UI_TOKEN"

// resolveUIToken returns the UI token from CANVAS_UI_TOKEN when it is long
// enough to be a real secret, otherwise a fresh random token.
func resolveUIToken() (string, bool) {
	if tok := strings.TrimSpace(os.Getenv(uiTokenEnvVar)); len(tok) >= 32 {
		return tok, true
	}
	return generateSecureToken(), false
}

// isLoopbackHost reports whether the Host header names this machine. Checking
// it blocks DNS rebinding, where a hostile domain is re-pointed at 127.0.0.1
// so that its requests look same-origin to the browser.
func isLoopbackHost(hostHeader string) bool {
	host := strings.TrimSpace(hostHeader)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	switch strings.ToLower(host) {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	return false
}

const allowedOriginsEnvVar = "CANVAS_ALLOWED_ORIGINS"

func normalizeOrigin(origin string) string {
	return strings.ToLower(strings.TrimRight(strings.TrimSpace(origin), "/"))
}

// buildAllowedOrigins returns the exact origins that may call the API: the
// engine's own origin (both loopback spellings) plus CANVAS_ALLOWED_ORIGINS.
// Any other loopback port, such as an app an agent is building, is refused.
func buildAllowedOrigins(port string) map[string]bool {
	allowed := map[string]bool{
		"http://127.0.0.1:" + port: true,
		"http://localhost:" + port: true,
	}
	for _, o := range strings.Split(os.Getenv(allowedOriginsEnvVar), ",") {
		if o = normalizeOrigin(o); o != "" {
			allowed[o] = true
		}
	}
	return allowed
}

// originAllowed accepts a missing Origin (CLIs and hooks do not send one) or
// an exact match against the allowed set.
func originAllowed(origin string, allowed map[string]bool) bool {
	if origin == "" {
		return true
	}
	return allowed[normalizeOrigin(origin)]
}

func (s *Server) originOK(origin string) bool {
	return originAllowed(origin, s.allowedOrigins)
}

// checkBindHost refuses a non-loopback PTY_HOST unless CANVAS_ALLOW_REMOTE=1.
func checkBindHost(host, allowRemote string) error {
	if allowRemote == "1" {
		return nil
	}
	h := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if h == "localhost" {
		return nil
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return nil
	}
	return fmt.Errorf("PTY_HOST=%q is not a loopback address; refusing to expose the engine. Set CANVAS_ALLOW_REMOTE=1 to override", host)
}

var lastAuthLogUnix atomic.Int64

// logAuthFailure logs route and origin (never the token), at most once a second.
func logAuthFailure(r *http.Request, reason string) {
	now := time.Now().Unix()
	last := lastAuthLogUnix.Load()
	if now == last || !lastAuthLogUnix.CompareAndSwap(last, now) {
		return
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		origin = "-"
	}
	log.Printf("[security] %s: %s %s origin=%s", reason, r.Method, r.URL.Path, origin)
}

func tokensEqual(candidate, expected string) bool {
	if expected == "" || len(candidate) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(expected)) == 1
}

func (s *Server) validToken(candidate string) bool {
	return tokensEqual(candidate, s.token)
}

func (s *Server) validAgentToken(candidate string) bool {
	return tokensEqual(candidate, s.agentToken)
}

func (s *Server) withSecurity(scope authScope, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackHost(r.Host) {
			http.Error(w, "Forbidden host", http.StatusForbidden)
			return
		}
		origin := r.Header.Get("Origin")
		if !s.originOK(origin) {
			logAuthFailure(r, "forbidden origin")
			http.Error(w, "Forbidden origin", http.StatusForbidden)
			return
		}
		if secSite := r.Header.Get("Sec-Fetch-Site"); secSite == "cross-site" {
			http.Error(w, "Cross-site requests forbidden", http.StatusForbidden)
			return
		}

		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Session-Token, Authorization")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		if scope != authNone {
			tok := r.Header.Get("X-Session-Token")
			if tok == "" {
				if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
					tok = strings.TrimSpace(auth[7:])
				}
			}
			// Browsers cannot set headers on a WebSocket, so only /ws takes ?token=.
			if tok == "" && r.URL.Path == "/ws" {
				tok = r.URL.Query().Get("token")
			}
			allowed := s.validToken(tok) || (scope == authAgent && s.validAgentToken(tok))
			if !allowed {
				logAuthFailure(r, "unauthorized")
				http.Error(w, "Unauthorized session token", http.StatusUnauthorized)
				return
			}
		}

		next(w, r)
	}
}

func writeJSON(w http.ResponseWriter, code int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(payload)
}
