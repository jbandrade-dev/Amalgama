//go:build windows

package main

import (
	"bytes"
	"os"
	"strings"
	"testing"
	"time"
)

func TestConPTYSpawnAndSecurity(t *testing.T) {
	cwd, _ := os.Getwd()
	pty, err := StartConPTY("powershell.exe -NoLogo -NoExit", cwd, os.Environ(), 80, 24)
	if err != nil {
		t.Fatalf("StartConPTY failed: %v", err)
	}
	defer pty.Close()

	if pty.PID() == 0 {
		t.Fatalf("expected valid PID, got 0")
	}

	if err := pty.Resize(100, 30); err != nil {
		t.Fatalf("Resize failed: %v", err)
	}

	_, err = pty.Write([]byte("Write-Output 'GO_CONPTY_OK_777'\r\n"))
	if err != nil {
		t.Fatalf("Write failed: %v", err)
	}

	var out bytes.Buffer
	done := make(chan struct{})
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rerr := pty.Read(buf)
			if n > 0 {
				out.Write(buf[:n])
				if strings.Contains(out.String(), "GO_CONPTY_OK_777") {
					close(done)
					return
				}
			}
			if rerr != nil {
				return
			}
		}
	}()

	select {
	case <-done:
		// success!
	case <-time.After(6 * time.Second):
		t.Fatalf("timed out waiting for PTY output, got: %q", out.String())
	}

	allowed := buildAllowedOrigins("4578")
	if originAllowed("https://evil.example.com", allowed) || originAllowed("http://localhost:3000", allowed) {
		t.Fatalf("expected foreign and other-port origins to be rejected")
	}
	if !originAllowed("http://localhost:4578", allowed) || !originAllowed("http://127.0.0.1:4578", allowed) {
		t.Fatalf("expected the engine's own origin to be accepted")
	}
}
