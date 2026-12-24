package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func resolveProjectRoot() string {
	cwd, err := os.Getwd()
	if err != nil {
		return "."
	}
	if filepath.Base(cwd) == "backend" {
		return filepath.Dir(cwd)
	}
	return cwd
}

func (s *Server) NewMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.withSecurity(authNone, s.handleHealth))
	mux.HandleFunc("/api/health", s.withSecurity(authNone, s.handleHealth))
	mux.HandleFunc("/api/bootstrap", s.withSecurity(authNone, s.handleBootstrap))
	mux.HandleFunc("/api/fs/browse", s.withSecurity(authUI, s.handleBrowse))
	mux.HandleFunc("/api/fs/file", s.withSecurity(authUI, s.handleWorkspaceFile))
	mux.HandleFunc("/api/git/status", s.withSecurity(authUI, s.handleGitStatus))
	mux.HandleFunc("/api/git/worktrees", s.withSecurity(authUI, s.handleWorktrees))
	mux.HandleFunc("/api/boards", s.withSecurity(authUI, s.handleBoardsState))
	mux.HandleFunc("/api/hooks/status", s.withSecurity(authUI, s.handleHooksStatus))
	mux.HandleFunc("/api/hooks/install", s.withSecurity(authUI, s.handleHooksInstall))
	mux.HandleFunc("/api/hooks/", s.withSecurity(authAgent, s.handleAgentHookEvent))
	mux.HandleFunc("/api/alerts/ntfy/test", s.withSecurity(authUI, s.handleNtfyTest))
	mux.HandleFunc("/api/alerts/ntfy", s.withSecurity(authUI, s.handleNtfyConfig))
	mux.HandleFunc("/api/windows", s.withSecurity(authUI, s.handleDesktopWindowsList))
	mux.HandleFunc("/api/windows/", s.withSecurity(authUI, s.handleDesktopWindowAction))
	mux.HandleFunc("/mcp", s.withSecurity(authAgent, s.mcp.HandleHTTP))
	mux.HandleFunc("/api/mcp/config", s.withSecurity(authUI, s.handleMCPConfig))
	mux.HandleFunc("/api/acp/adapters", s.withSecurity(authUI, s.handleACPAdapters))
	mux.HandleFunc("/api/acp/sessions", s.withSecurity(authUI, s.handleACPSessions))
	mux.HandleFunc("/api/acp/sessions/", s.withSecurity(authUI, s.handleACPSessionAction))
	mux.HandleFunc("/api/browser/status", s.withSecurity(authUI, s.handleBrowserStatus))
	mux.HandleFunc("/api/browser/action", s.withSecurity(authUI, s.handleBrowserAction))
	mux.HandleFunc("/api/isolation/runtimes", s.withSecurity(authUI, s.handleIsolationRuntimes))
	mux.HandleFunc("/api/isolation/profiles", s.withSecurity(authUI, s.handleIsolationProfiles))
	mux.HandleFunc("/api/sessions/ledger", s.withSecurity(authUI, s.handleSessionLedgerList))
	mux.HandleFunc("/api/sessions/ledger/checkpoint", s.withSecurity(authUI, s.handleSessionLedgerCheckpoint))
	mux.HandleFunc("/api/sessions/ledger/", s.withSecurity(authUI, s.handleSessionLedgerAction))
	mux.HandleFunc("/api/vault/config", s.withSecurity(authUI, s.handleVaultConfig))
	mux.HandleFunc("/api/vault/test", s.withSecurity(authUI, s.handleVaultTest))
	mux.HandleFunc("/api/git/guard", s.withSecurity(authUI, s.handleGitGuardConfig))
	mux.HandleFunc("/api/git/guard/evaluate", s.withSecurity(authUI, s.handleGitGuardEvaluate))
	mux.HandleFunc("/api/git/guard/approve", s.withSecurity(authUI, s.handleGitGuardApprove))
	mux.HandleFunc("/api/git/guard/install-hook", s.withSecurity(authUI, s.handleGitGuardInstallHook))
	mux.HandleFunc("/api/llm/", s.handleLLMProxy)
	mux.HandleFunc("/v1/", s.handleLLMProxy)
	mux.HandleFunc("/v1beta/", s.handleLLMProxy)
	mux.HandleFunc("/ws", s.withSecurity(authUI, s.handleWS))
	mux.HandleFunc("/api/client-errors", s.withSecurity(authUI, s.handleClientErrors))
	mux.HandleFunc("/api/backups", s.withSecurity(authUI, s.handleBackups))
	mux.HandleFunc("/api/backups/restore", s.withSecurity(authUI, s.handleBackupRestore))
	mux.HandleFunc("/api/boards/export", s.withSecurity(authUI, s.handleBoardsExport))
	mux.HandleFunc("/api/boards/import", s.withSecurity(authUI, s.handleBoardsImport))

	if root, source := staticSource(s.rootDir, embeddedWebRoot()); root != nil {
		log.Printf("[static] serving frontend from %s", source)
		mux.Handle("/", staticCacheHeaders(http.FileServer(root)))
	}
	return mux
}

func main() {
	// Native hook subcommand mode: `canvas-engine.exe hook <agent> [--event <name>]`
	if len(os.Args) >= 2 && os.Args[1] == "hook" {
		os.Exit(runHookCLI(os.Args[2:], os.Stdin, os.Stdout, os.Getenv))
	}

	port := os.Getenv("PTY_PORT")
	if port == "" {
		port = "4578"
	}
	bindHost := os.Getenv("PTY_HOST")
	if bindHost == "" {
		bindHost = "127.0.0.1"
	}
	if err := checkBindHost(bindHost, os.Getenv("CANVAS_ALLOW_REMOTE")); err != nil {
		log.Fatal(err)
	}
	// Bind first so port 0 becomes the real port before anything reads it.
	ln, realPort, err := listenEngine(bindHost, port)
	if err != nil {
		log.Fatalf("[Go ConPTY Engine] cannot listen on %s:%s: %v", bindHost, port, err)
	}
	gwHost, gwPort, _ := strings.Cut(resolveLLMGatewayAddr(), ":")
	if gwPort, err = resolveGatewayPort(gwHost, gwPort); err != nil {
		log.Fatalf("[Go ConPTY Engine] cannot pick a gateway port: %v", err)
	}
	// Server constructors and the gateway read these; keep them the real values.
	port = realPort
	os.Setenv("PTY_PORT", port)
	os.Setenv("LLM_GATEWAY_PORT", gwPort)

	rootDir := resolveProjectRoot()
	dataDir, err := resolveDataDir()
	if err != nil {
		log.Printf("[datadir] cannot resolve data dir (%v); falling back to %s", err, rootDir)
		dataDir = rootDir
	}
	closeLogs, logErr := setupLogging(dataDir)
	defer closeLogs()
	if logErr != nil {
		log.Printf("file logging disabled: %v", logErr)
	}
	if copied := migrateLegacyState(rootDir, dataDir); len(copied) > 0 {
		log.Printf("[datadir] copied legacy state from %s to %s: %v", rootDir, dataDir, copied)
	}
	log.Printf("[datadir] state directory: %s", dataDir)
	// Scheduled restore runs before any store or the gateway reads the files.
	if name, restored, err := NewBackupManager(dataDir).ApplyPendingRestore(); err != nil {
		log.Printf("[backup] scheduled restore of %q failed: %v", name, err)
	} else if name != "" {
		log.Printf("[backup] scheduled restore applied: %s (%d files)", name, len(restored))
	}
	// After the restore (it may bring a keyring) and before any store loads secrets.
	if err := InitSecretKeyring(dataDir); err != nil {
		log.Printf("[secrets] master key unavailable, stored secrets will be treated as absent: %v", err)
	}
	srv := NewServerWithData(rootDir, dataDir)
	scrubEngineEnv() // the token is in srv now; children must not inherit it
	backupCtx, stopBackups := context.WithCancel(context.Background())
	defer stopBackups()
	srv.backups.StartDaily(backupCtx)
	srv.sessions.SetHookConfig(port, srv.agentToken, srv.token)
	srv.sessions.EnablePersistence(dataDir, srv.ledger)
	llmGW := startSiblingLLMGateway(rootDir, dataDir, srv.token, resolveLLMGatewayAddr())
	llmSupervisor.Store(llmGW)
	mux := srv.NewMux()

	httpSrv := &http.Server{
		Handler:           withRequestLog(mux),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		<-sigCh
		removeEngineInfo(dataDir)
		log.Println("[Go ConPTY] Shutting down and cleaning up child job objects...")
		srv.sessions.CloseAll()
		srv.acp.CloseAll()
		llmGW.Stop()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}()

	log.Printf("[Go ConPTY Engine] Bound securely to http://%s (root: %s)", ln.Addr(), rootDir)
	if err := writeEngineInfo(dataDir, port, gwPort); err != nil {
		log.Printf("[engine] cannot write %s: %v", engineInfoFilename, err)
	}
	defer removeEngineInfo(dataDir)
	fmt.Println(readyLine(port, gwPort))
	if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[Go ConPTY Engine] Fatal error: %v", err)
	}
}
