package main

import (
	"os/exec"
	"testing"
	"time"
)

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for i := 0; i < 400; i++ {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition not met")
}

func TestSupervisorRestartsOnExit(t *testing.T) {
	g := newGatewaySupervisor(func() *exec.Cmd { return exec.Command("sh", "-c", "exit 1") }, 5*time.Millisecond, 20*time.Millisecond, time.Minute)
	g.Start()
	waitFor(t, func() bool { return g.Status().Restarts >= 2 })
	if g.Status().LastExitError == "" {
		t.Fatal("lastExitError empty")
	}
	g.Stop()
	n := g.Status().Restarts
	time.Sleep(60 * time.Millisecond)
	if g.Status().Restarts != n {
		t.Fatal("restarted after Stop")
	}
}

func TestSupervisorStopKillsChild(t *testing.T) {
	g := newGatewaySupervisor(func() *exec.Cmd { return exec.Command("sleep", "30") }, 5*time.Millisecond, 20*time.Millisecond, time.Minute)
	g.Start()
	waitFor(t, func() bool { return g.Status().Running })
	if g.Status().LastStartAt == "" {
		t.Fatal("lastStartAt empty")
	}
	done := make(chan struct{})
	go func() { g.Stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Stop hung")
	}
	if g.Status().Running {
		t.Fatal("still running")
	}
}

func TestSupervisorUnavailable(t *testing.T) {
	g := newUnavailableGateway("node missing")
	st := g.Status()
	if !st.Unavailable || st.Reason == "" || st.Running {
		t.Fatalf("bad status %+v", st)
	}
	g.Stop()
}
