package main

import (
	"errors"
	"testing"
	"time"
)

type panicPTY struct{ closed chan struct{} }

func (p *panicPTY) Read([]byte) (int, error)  { panic("boom") }
func (p *panicPTY) Write([]byte) (int, error) { return 0, nil }
func (p *panicPTY) Resize(int16, int16) error { return nil }
func (p *panicPTY) PID() uint32               { return 1 }
func (p *panicPTY) Wait() (uint32, error)     { panic("wait boom") }
func (p *panicPTY) Close() error {
	select {
	case <-p.closed:
	default:
		close(p.closed)
	}
	return errors.New("closed")
}

func TestLoopsRecoverFromPanic(t *testing.T) {
	m := NewSessionManager(func(any) {})
	p := &panicPTY{closed: make(chan struct{})}
	s := &Session{id: "s1", pty: p, state: "RUNNING"}
	m.sessions["s1"] = s
	done := make(chan struct{})
	go func() { m.readLoop(s); m.waitLoop(s); close(done) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("loops did not return")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state != "EXITED" || !s.closed {
		t.Fatalf("state=%s closed=%v", s.state, s.closed)
	}
}
