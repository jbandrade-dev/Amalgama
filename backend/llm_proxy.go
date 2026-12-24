package main

import (
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func newLLMReverseProxy(targetAddr string) *httputil.ReverseProxy {
	targetURL, _ := url.Parse("http://" + targetAddr)
	proxy := httputil.NewSingleHostReverseProxy(targetURL)
	proxy.FlushInterval = -1
	proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, err error) {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "LLM gateway service unavailable: " + err.Error(),
		})
	}
	return proxy
}

func (s *Server) handleLLMProxy(w http.ResponseWriter, r *http.Request) {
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
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		http.Error(w, "Cross-site requests forbidden", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodOptions {
		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Session-Token, Authorization, x-api-key, x-goog-api-key, anthropic-version")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if sessionID := extractSessionIDFromRequest(r); sessionID != "" {
		if route := s.sessions.GetSessionRoute(sessionID); route != "" {
			r.Header.Set("X-Canvas-Session-Route", route)
		}
	}
	if rid := requestIDFrom(r.Context()); rid != "" {
		r.Header.Set("X-Request-Id", rid)
	}
	s.llmProxy.ServeHTTP(w, r)
}

func extractSessionIDFromRequest(r *http.Request) string {
	var key string
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
		key = strings.TrimSpace(auth[7:])
	} else if k := strings.TrimSpace(r.Header.Get("x-api-key")); k != "" {
		key = k
	} else if k := strings.TrimSpace(r.Header.Get("x-goog-api-key")); k != "" {
		key = k
	} else {
		key = strings.TrimSpace(r.URL.Query().Get("key"))
	}
	if !strings.HasPrefix(key, "cv-") {
		return ""
	}
	rest := strings.TrimPrefix(key, "cv-")
	if idx := strings.LastIndex(rest, "."); idx > 0 {
		return rest[:idx]
	}
	return rest
}

// resolveGatewayScript returns the gateway script path. CANVAS_GATEWAY_SCRIPT
// (absolute) wins and is never silently replaced when it is wrong.
func resolveGatewayScript(rootDir string) (string, error) {
	if p := strings.TrimSpace(os.Getenv("CANVAS_GATEWAY_SCRIPT")); p != "" {
		if !filepath.IsAbs(p) {
			return "", fmt.Errorf("CANVAS_GATEWAY_SCRIPT must be an absolute path: %q", p)
		}
		if st, err := os.Stat(p); err != nil || st.IsDir() {
			return "", fmt.Errorf("CANVAS_GATEWAY_SCRIPT not found: %s", p)
		}
		return p, nil
	}
	var candidates []string
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "server", "llm-gateway.mjs"),
			filepath.Join(exeDir, "..", "server", "llm-gateway.mjs"),
		)
	}
	candidates = append(candidates, filepath.Join(rootDir, "server", "llm-gateway.mjs"))
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c, nil
		}
	}
	return "", errors.New("server/llm-gateway.mjs not found")
}

// resolveNodePath returns the Node executable. CANVAS_NODE_PATH wins over PATH.
func resolveNodePath() (string, error) {
	if p := strings.TrimSpace(os.Getenv("CANVAS_NODE_PATH")); p != "" {
		if st, err := os.Stat(p); err != nil || st.IsDir() {
			return "", fmt.Errorf("CANVAS_NODE_PATH not found: %s", p)
		}
		return p, nil
	}
	p, err := exec.LookPath("node")
	if err != nil {
		return "", fmt.Errorf("node executable not found in PATH (%v)", err)
	}
	return p, nil
}

func startSiblingLLMGateway(rootDir, dataDir, token, addr string) *GatewaySupervisor {
	scriptPath, err := resolveGatewayScript(rootDir)
	if err != nil {
		log.Printf("[LLM Gateway] %v; proxy forwarding to http://%s", err, addr)
		return newUnavailableGateway(err.Error())
	}
	nodePath, err := resolveNodePath()
	if err != nil {
		log.Printf("[LLM Gateway] %v; proxy forwarding to http://%s", err, addr)
		return newUnavailableGateway(err.Error())
	}

	host, port, _ := strings.Cut(addr, ":")
	newCmd := func() *exec.Cmd {
		cmd := exec.Command(nodePath, scriptPath)
		cmd.Dir = rootDir
		// The gateway logs JSON lines; route them into engine.log as well.
		cmd.Stdout = childLogWriter{}
		cmd.Stderr = childLogWriter{}
		cmd.Env = append(append(os.Environ(), gatewayExtraEnv()...),
			"LLM_GATEWAY_HOST="+host,
			"LLM_GATEWAY_PORT="+port,
			"LLM_GATEWAY_TOKEN="+token,
			"LLM_ROOT_DIR="+rootDir,
			"LLM_DATA_DIR="+dataDir,
			"LLM_CONFIG_KEY="+masterKeyBase64(),
		)
		return cmd
	}
	sup := newGatewaySupervisor(newCmd, time.Second, 30*time.Second, 60*time.Second)
	sup.Start()
	log.Printf("[LLM Gateway] Supervising Node companion gateway (%s) on http://%s", filepath.Base(scriptPath), addr)
	return sup
}
