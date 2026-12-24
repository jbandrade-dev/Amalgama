package main

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const engineInfoFilename = "engine.json"

var engineNonceRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

// engineNonce returns CANVAS_ENGINE_NONCE when it is well formed, else "".
func engineNonce() string {
	n := os.Getenv("CANVAS_ENGINE_NONCE")
	if engineNonceRE.MatchString(n) {
		return n
	}
	return ""
}

// listenEngine binds the HTTP listener. Port "0" lets the OS choose.
func listenEngine(host, port string) (net.Listener, string, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, "", err
	}
	_, real, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		_ = ln.Close()
		return nil, "", err
	}
	return ln, real, nil
}

// resolveGatewayPort turns LLM_GATEWAY_PORT=0 into a free port chosen by the
// OS. The probe listener is closed before the gateway starts, so a rare race
// with another process is possible; the supervisor restarts the gateway.
func resolveGatewayPort(host, port string) (string, error) {
	if port != "0" {
		return port, nil
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(host, "0"))
	if err != nil {
		return "", err
	}
	defer ln.Close()
	_, real, err := net.SplitHostPort(ln.Addr().String())
	return real, err
}

// engineInfo is written to <dataDir>/engine.json. It never holds a token or
// the nonce.
type engineInfo struct {
	Port        int    `json:"port"`
	GatewayPort int    `json:"gatewayPort"`
	PID         int    `json:"pid"`
	StartedAt   string `json:"startedAt"`
	Version     string `json:"version"`
}

func writeEngineInfo(dataDir, port, gatewayPort string) error {
	p, err := strconv.Atoi(port)
	if err != nil {
		return fmt.Errorf("port %q: %w", port, err)
	}
	gp, err := strconv.Atoi(gatewayPort)
	if err != nil {
		return fmt.Errorf("gateway port %q: %w", gatewayPort, err)
	}
	data, err := json.MarshalIndent(engineInfo{
		Port: p, GatewayPort: gp, PID: os.Getpid(),
		StartedAt: time.Now().UTC().Format(time.RFC3339), Version: version,
	}, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic0600(filepath.Join(dataDir, engineInfoFilename), data)
}

// writeFileAtomic0600 replaces path via temp file + rename (no history copy,
// unlike writeDurable: this file is runtime state, not user data).
func writeFileAtomic0600(path string, data []byte) error {
	tmp := fmt.Sprintf("%s.tmp.%d", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func removeEngineInfo(dataDir string) {
	_ = os.Remove(filepath.Join(dataDir, engineInfoFilename))
}

// readyLine is printed once to stdout when HTTP is listening (not via the logger).
func readyLine(port, gatewayPort string) string {
	return "CANVAS_ENGINE_READY port=" + strings.TrimSpace(port) + " gatewayPort=" + strings.TrimSpace(gatewayPort)
}

// gatewayOnlyEnv holds variables the desktop shell sets for the gateway child
// only. ELECTRON_RUN_AS_NODE makes the Electron binary behave as Node, which
// the gateway needs when CANVAS_NODE_PATH points at Electron, but it would
// break any Electron app (an editor, for example) started from a terminal.
var gatewayOnlyEnv atomic.Pointer[[]string]

// scrubEngineEnv removes from the engine's own environment what terminals and
// agents must not inherit: the UI token (it grants the whole API) and the
// gateway-only variables, which are kept aside for gatewayExtraEnv. Call it
// after the server read the token and before anything can spawn a child.
func scrubEngineEnv() {
	keep := []string{}
	if v, ok := os.LookupEnv("ELECTRON_RUN_AS_NODE"); ok {
		keep = append(keep, "ELECTRON_RUN_AS_NODE="+v)
		_ = os.Unsetenv("ELECTRON_RUN_AS_NODE")
	}
	gatewayOnlyEnv.Store(&keep)
	_ = os.Unsetenv(uiTokenEnvVar)
}

// gatewayExtraEnv returns the variables scrubEngineEnv kept for the gateway.
func gatewayExtraEnv() []string {
	if p := gatewayOnlyEnv.Load(); p != nil {
		return *p
	}
	return nil
}
