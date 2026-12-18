package main

import (
	"errors"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const wsQueueSize = 1024

var errWSQueueFull = errors.New("websocket client queue full")

// wsClient owns a bounded outbound queue; its writer goroutine is the only
// writer on conn (gorilla/websocket forbids concurrent writes).
type wsClient struct {
	conn      *websocket.Conn
	out       chan any
	closed    chan struct{}
	closeOnce sync.Once
}

func newWSClient(conn *websocket.Conn) *wsClient {
	c := &wsClient{conn: conn, out: make(chan any, wsQueueSize), closed: make(chan struct{})}
	go c.writeLoop()
	return c
}

func (c *wsClient) close() {
	c.closeOnce.Do(func() {
		close(c.closed)
		_ = c.conn.Close()
	})
}

func (c *wsClient) writeLoop() {
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.closed:
			return
		case v := <-c.out:
			_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if err := c.conn.WriteJSON(v); err != nil {
				c.close()
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				c.close()
				return
			}
		}
	}
}

// sendJSON enqueues without blocking. A full queue disconnects the client.
func (c *wsClient) sendJSON(v any) error {
	select {
	case <-c.closed:
		return net.ErrClosed
	default:
	}
	select {
	case c.out <- v:
		return nil
	default:
		c.close()
		return errWSQueueFull
	}
}

type Server struct {
	// token is the full-privilege UI token. When the Electron shell provides it
	// through CANVAS_UI_TOKEN, /api/bootstrap never discloses it.
	token string
	// tokenFromEnv reports whether token came from CANVAS_UI_TOKEN.
	tokenFromEnv bool
	// agentToken is the restricted token handed to terminals and agents. It can
	// only post hook events and use the Canvas MCP tools.
	agentToken string
	rootDir    string
	dataDir    string
	backups    *BackupManager
	sessions   *SessionManager
	stateStore *StateStore
	ntfy       *NtfyNotifier
	isolation  *IsolationStore
	ledger     *SessionLedgerStore
	vault      *OpenBaoManager
	gitGuard   *GitGuardManager
	acp        *ACPManager
	browser    *AgentBrowserBridge
	mcp        *CanvasMCPServer
	llmProxy   *httputil.ReverseProxy
	clientsMu  sync.RWMutex
	clients    map[*wsClient]struct{}
	upgrader   websocket.Upgrader
	// allowedOrigins is the exact-match CORS/WebSocket origin set.
	allowedOrigins map[string]bool
	limits         *serverLimits
}

func resolveLLMGatewayAddr() string {
	host := os.Getenv("LLM_GATEWAY_HOST")
	if host == "" {
		host = "127.0.0.1"
	}
	port := os.Getenv("LLM_GATEWAY_PORT")
	if port == "" {
		port = "4579"
	}
	return host + ":" + port
}

func resolvePTYPort() string {
	port := os.Getenv("PTY_PORT")
	if port == "" {
		port = "4578"
	}
	return port
}

// NewServer keeps state files in rootDir (used by tests with temp dirs).
// The real engine uses NewServerWithData with the per-user data directory.
func NewServer(rootDir string) *Server {
	return NewServerWithData(rootDir, rootDir)
}

func NewServerWithData(rootDir, dataDir string) *Server {
	ptyPort := resolvePTYPort()
	uiToken, fromEnv := resolveUIToken()
	srv := &Server{
		token:        uiToken,
		tokenFromEnv: fromEnv,
		agentToken:   generateSecureToken(),
		rootDir:      rootDir,
		dataDir:      dataDir,
		backups:      NewBackupManager(dataDir),
		stateStore:   NewStateStore(dataDir),
		ntfy:         NewNtfyNotifier(dataDir),
		isolation:    NewIsolationStore(dataDir),
		ledger:       NewSessionLedgerStore(dataDir),
		vault:        NewOpenBaoManager(dataDir),
		gitGuard:     NewGitGuardManagerWithData(rootDir, dataDir),
		llmProxy:     newLLMReverseProxy(resolveLLMGatewayAddr()),
		clients:      make(map[*wsClient]struct{}),

		allowedOrigins: buildAllowedOrigins(ptyPort),
		limits:         newServerLimits(),
	}
	srv.sessions = NewSessionManager(srv.broadcast)
	srv.sessions.SetAttentionHook(srv.ntfy.NotifyStateTransition)
	mcpEndpoint := "http://127.0.0.1:" + ptyPort + "/mcp"
	srv.acp = newACPManager(srv.broadcast, srv.ntfy.NotifyStateTransition, mcpEndpoint, srv.agentToken)
	srv.browser = newAgentBrowserBridge(srv.broadcast, srv.hasWSClients)
	srv.mcp = newCanvasMCPServer(rootDir, srv.stateStore, srv.sessions, srv.acp, srv.browser, srv.broadcast, ptyPort, srv.agentToken)
	srv.upgrader = websocket.Upgrader{
		ReadBufferSize:  16 * 1024,
		WriteBufferSize: 32 * 1024,
		CheckOrigin: func(r *http.Request) bool {
			return srv.originOK(r.Header.Get("Origin"))
		},
	}
	return srv
}

func (s *Server) hasWSClients() bool {
	s.clientsMu.RLock()
	defer s.clientsMu.RUnlock()
	return len(s.clients) > 0
}

func (s *Server) broadcast(msg any) {
	s.clientsMu.RLock()
	list := make([]*wsClient, 0, len(s.clients))
	for c := range s.clients {
		list = append(list, c)
	}
	s.clientsMu.RUnlock()

	for _, c := range list {
		if err := c.sendJSON(msg); err != nil {
			if errors.Is(err, errWSQueueFull) {
				log.Printf("[WS] dropping slow client: outbound queue full")
			}
			s.removeClient(c)
		}
	}
}

func (s *Server) removeClient(c *wsClient) {
	s.clientsMu.Lock()
	delete(s.clients, c)
	s.clientsMu.Unlock()
	c.close()
}
