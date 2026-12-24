package main

import (
	"context"
	"log"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// GatewayStatus is the supervisor state exposed by /api/health.
type GatewayStatus struct {
	Running       bool   `json:"running"`
	Unavailable   bool   `json:"unavailable"`
	Reason        string `json:"reason,omitempty"`
	Restarts      int    `json:"restarts"`
	LastExitError string `json:"lastExitError,omitempty"`
	LastStartAt   string `json:"lastStartAt,omitempty"`
}

// GatewaySupervisor keeps the Node gateway alive, restarting it with
// exponential backoff, until Stop is called.
type GatewaySupervisor struct {
	newCmd      func() *exec.Cmd
	minBackoff  time.Duration
	maxBackoff  time.Duration
	stableAfter time.Duration

	mu          sync.Mutex
	cmd         *exec.Cmd
	stopped     bool
	running     bool
	unavailable string
	restarts    int
	lastExit    string
	lastStart   time.Time

	cancel context.CancelFunc
	done   chan struct{}
}

// llmSupervisor is the process-wide supervisor read by handleHealth.
var llmSupervisor atomic.Pointer[GatewaySupervisor]

func newGatewaySupervisor(newCmd func() *exec.Cmd, minBackoff, maxBackoff, stableAfter time.Duration) *GatewaySupervisor {
	return &GatewaySupervisor{newCmd: newCmd, minBackoff: minBackoff, maxBackoff: maxBackoff, stableAfter: stableAfter, done: make(chan struct{})}
}

// newUnavailableGateway reports a gateway that cannot be started, without retries.
func newUnavailableGateway(reason string) *GatewaySupervisor {
	g := newGatewaySupervisor(nil, 0, 0, 0)
	g.unavailable = reason
	close(g.done)
	return g
}

func (g *GatewaySupervisor) Start() {
	ctx, cancel := context.WithCancel(context.Background())
	g.cancel = cancel
	go g.loop(ctx)
}

func (g *GatewaySupervisor) loop(ctx context.Context) {
	defer close(g.done)
	backoff := g.minBackoff
	for {
		g.mu.Lock()
		if g.stopped {
			g.mu.Unlock()
			return
		}
		cmd := g.newCmd()
		prepareChildForJob(cmd)
		startedAt := time.Now()
		err := cmd.Start()
		if err == nil {
			g.cmd, g.running, g.lastStart = cmd, true, startedAt
			if jerr := killChildWithParent(cmd); jerr != nil {
				log.Printf("[LLM Gateway] could not tie child to engine lifetime: %v", jerr)
			}
		}
		g.mu.Unlock()

		if err == nil {
			err = cmd.Wait()
			g.mu.Lock()
			g.cmd, g.running = nil, false
			g.mu.Unlock()
		}
		g.mu.Lock()
		if err != nil {
			g.lastExit = err.Error()
		} else {
			g.lastExit = "exited"
		}
		g.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		if time.Since(startedAt) >= g.stableAfter {
			backoff = g.minBackoff
		}
		log.Printf("[LLM Gateway] exited (%s); restarting in %s", g.lastExit, backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		g.mu.Lock()
		g.restarts++
		g.mu.Unlock()
		if backoff *= 2; backoff > g.maxBackoff {
			backoff = g.maxBackoff
		}
	}
}

// Stop prevents further restarts, kills the child and waits for the loop.
func (g *GatewaySupervisor) Stop() {
	g.mu.Lock()
	g.stopped = true
	if g.cmd != nil && g.cmd.Process != nil {
		_ = g.cmd.Process.Kill()
	}
	g.mu.Unlock()
	if g.cancel != nil {
		g.cancel()
	}
	<-g.done
}

func (g *GatewaySupervisor) Status() GatewayStatus {
	g.mu.Lock()
	defer g.mu.Unlock()
	st := GatewayStatus{Running: g.running, Unavailable: g.unavailable != "", Reason: g.unavailable, Restarts: g.restarts, LastExitError: g.lastExit}
	if !g.lastStart.IsZero() {
		st.LastStartAt = g.lastStart.UTC().Format(time.RFC3339)
	}
	return st
}
