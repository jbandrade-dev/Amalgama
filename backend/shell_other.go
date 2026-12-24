//go:build !windows

package main

import (
	"os"
	"os/exec"
)

// resolveShellCommand ignores the requested shell id off Windows and uses $SHELL or /bin/sh.
func resolveShellCommand(shell string) (string, string) {
	if p := os.Getenv("SHELL"); p != "" {
		if _, err := exec.LookPath(p); err == nil {
			return p, "bash"
		}
	}
	return "/bin/sh", "bash"
}
