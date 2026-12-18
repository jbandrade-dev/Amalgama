//go:build !windows

package main

import "os/exec"

// prepareChildForJob is a no-op outside Windows.
func prepareChildForJob(cmd *exec.Cmd) {}

// killChildWithParent is a no-op outside Windows: there the engine stops the
// gateway in its SIGINT/SIGTERM shutdown path.
func killChildWithParent(cmd *exec.Cmd) error { return nil }
