//go:build !windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"

	"github.com/creack/pty"
)

// UnixPTY implements ptyHandle on top of a Unix pseudo-terminal.
type UnixPTY struct {
	cmd       *exec.Cmd
	master    *os.File
	closeOnce sync.Once
}

// StartConPTY keeps the Windows name so session.go stays platform neutral.
// On Unix commandLine is split on whitespace into program and arguments.
func StartConPTY(commandLine string, workDir string, env []string, cols, rows int16) (*UnixPTY, error) {
	if cols < 10 {
		cols = 80
	}
	if rows < 5 {
		rows = 24
	}
	parts := strings.Fields(commandLine)
	if len(parts) == 0 {
		return nil, errors.New("empty command line")
	}
	cmd := exec.Command(parts[0], parts[1:]...)
	cmd.Dir = workDir
	cmd.Env = env
	master, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
	if err != nil {
		return nil, err
	}
	return &UnixPTY{cmd: cmd, master: master}, nil
}

func (p *UnixPTY) PID() uint32 {
	if p.cmd.Process == nil {
		return 0
	}
	return uint32(p.cmd.Process.Pid)
}

func (p *UnixPTY) Read(b []byte) (int, error)  { return p.master.Read(b) }
func (p *UnixPTY) Write(b []byte) (int, error) { return p.master.Write(b) }

func (p *UnixPTY) Resize(cols, rows int16) error {
	if cols < 10 {
		cols = 10
	}
	if rows < 5 {
		rows = 5
	}
	return pty.Setsize(p.master, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
}

func (p *UnixPTY) Wait() (uint32, error) {
	err := p.cmd.Wait()
	if err == nil {
		return 0, nil
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code := ee.ExitCode()
		if code < 0 {
			code = 1
		}
		return uint32(code), nil
	}
	return 1, err
}

func (p *UnixPTY) Close() error {
	p.closeOnce.Do(func() {
		if p.cmd.Process != nil {
			// The child is a session leader, so its pid is also the group id.
			_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
			_ = p.cmd.Process.Kill()
		}
		_ = p.master.Close()
	})
	return nil
}
