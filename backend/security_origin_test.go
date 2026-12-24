package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestSessionGatewayKeyVector(t *testing.T) {
	token := strings.Repeat("0123456789abcdef", 4)
	// Same vector as server/llm-security.test.mjs.
	want := "cv-term.1.48777d33dc3d8614b6188cef0c484972"
	if got := SessionGatewayKey("term.1", token); got != want {
		t.Fatalf("SessionGatewayKey = %q, want %q", got, want)
	}
	if got := extractSessionIDFromRequest(&http.Request{Header: http.Header{"X-Api-Key": {want}}}); got != "term.1" {
		t.Fatalf("session id with dot = %q", got)
	}
}

func TestOriginAllowList(t *testing.T) {
	t.Setenv(allowedOriginsEnvVar, "http://localhost:5173, http://127.0.0.1:5173/")
	allowed := buildAllowedOrigins("4578")
	cases := map[string]bool{
		"":                      true,
		"http://127.0.0.1:4578": true,
		"http://localhost:4578": true,
		"http://localhost:5173": true,
		"http://127.0.0.1:5173": true,
		"http://localhost:3000": false,
		"http://127.0.0.1:3000": false,
		"https://evil.example":  false,
		"null":                  false,
	}
	for o, want := range cases {
		if got := originAllowed(o, allowed); got != want {
			t.Errorf("originAllowed(%q) = %v, want %v", o, got, want)
		}
	}
}

func TestCheckBindHost(t *testing.T) {
	for _, h := range []string{"127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.2"} {
		if err := checkBindHost(h, ""); err != nil {
			t.Errorf("%q should be allowed: %v", h, err)
		}
	}
	for _, h := range []string{"0.0.0.0", "192.168.0.10", "::", ""} {
		if checkBindHost(h, "") == nil {
			t.Errorf("%q should be refused", h)
		}
		if err := checkBindHost(h, "1"); err != nil {
			t.Errorf("%q with CANVAS_ALLOW_REMOTE=1 should pass: %v", h, err)
		}
	}
}

func TestBootstrapTokenNeedsSameOrigin(t *testing.T) {
	t.Setenv(uiTokenEnvVar, "")
	srv := NewServer(t.TempDir())
	ts := httptest.NewServer(srv.NewMux())
	defer ts.Close()

	get := func(path string, hdr map[string]string) (int, string) {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var sb strings.Builder
		buf := make([]byte, 1<<16)
		for {
			n, err := resp.Body.Read(buf)
			sb.Write(buf[:n])
			if err != nil {
				break
			}
		}
		return resp.StatusCode, sb.String()
	}

	if code, body := get("/api/bootstrap", nil); code != 200 || strings.Contains(body, srv.token) {
		t.Fatalf("no Sec-Fetch-Site: code=%d, token must be omitted", code)
	}
	if code, body := get("/api/bootstrap", map[string]string{"Sec-Fetch-Site": "same-site"}); code != 200 || strings.Contains(body, srv.token) {
		t.Fatalf("same-site: code=%d, token must be omitted", code)
	}
	if code, body := get("/api/bootstrap", map[string]string{"Sec-Fetch-Site": "same-origin"}); code != 200 || !strings.Contains(body, srv.token) {
		t.Fatalf("same-origin: code=%d, token expected", code)
	}
	if code, _ := get("/api/bootstrap", map[string]string{"Sec-Fetch-Site": "same-origin", "Origin": "http://localhost:3000"}); code != http.StatusForbidden {
		t.Fatalf("foreign loopback port origin: expected 403, got %d", code)
	}
	// ?token= works only on /ws.
	if code, _ := get("/api/fs/browse?token="+srv.token, nil); code != http.StatusUnauthorized {
		t.Fatalf("query token on REST route: expected 401, got %d", code)
	}
	if code, _ := get("/api/fs/browse", map[string]string{"X-Session-Token": srv.token}); code == http.StatusUnauthorized {
		t.Fatalf("header token rejected on REST route")
	}
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws?token=" + srv.token
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("ws with ?token= failed: %v", err)
	}
	conn.Close()
	hdr := http.Header{"Origin": {"http://localhost:3000"}}
	if c, resp, err := websocket.DefaultDialer.Dial(wsURL, hdr); err == nil {
		c.Close()
		t.Fatal("ws from foreign loopback port origin must be refused")
	} else if resp != nil && resp.StatusCode != http.StatusForbidden {
		t.Fatalf("ws foreign origin status = %d", resp.StatusCode)
	}
}
