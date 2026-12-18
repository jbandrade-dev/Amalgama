package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestSlowWSClientDoesNotBlockOthers(t *testing.T) {
	s := &Server{clients: map[*wsClient]struct{}{}}
	s.sessions = NewSessionManager(s.broadcast)
	s.upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	ts := httptest.NewServer(http.HandlerFunc(s.handleWS))
	defer ts.Close()
	url := "ws" + strings.TrimPrefix(ts.URL, "http")

	slow, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer slow.Close()
	fast, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer fast.Close()

	var first map[string]any
	if err := fast.ReadJSON(&first); err != nil || first["type"] != "init" {
		t.Fatalf("first message = %v, err %v", first, err)
	}

	var recv atomic.Int64
	got := make(chan int, 1)
	const total = 4000
	go func() {
		n, last := 0, -1.0
		for n < total {
			var m map[string]any
			if err := fast.ReadJSON(&m); err != nil {
				break
			}
			if v, ok := m["n"].(float64); ok {
				if v <= last {
					t.Errorf("out of order: %v after %v", v, last)
				}
				last = v
				n++
				recv.Store(int64(n))
			}
		}
		got <- n
	}()

	pad := strings.Repeat("x", 16384)
	start := time.Now()
	for i := 0; i < total; i++ {
		s.broadcast(map[string]any{"type": "out", "n": i, "pad": pad})
		// Keep the fast reader within 300 messages so only the slow client overflows.
		for int64(i)-recv.Load() > 300 {
			time.Sleep(time.Millisecond)
		}
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("broadcast blocked: %s", time.Since(start))
	}
	select {
	case n := <-got:
		if n != total {
			t.Fatalf("fast client got %d/%d", n, total)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("fast client timed out")
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s.clientsMu.RLock()
		n := len(s.clients)
		s.clientsMu.RUnlock()
		if n == 1 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("slow client was not disconnected")
}
