package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWriteAPIErrorCodes(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		code   string
		msg    string
	}{
		{"invalid", errInvalidInput("bad path"), 400, "invalid_input", "bad path"},
		{"not found", errNotFound("nope"), 404, "not_found", "nope"},
		{"conflict", errConflict("busy"), 409, "conflict", "busy"},
		{"upstream", errUpstream("cli failed", errors.New("exec /secret/path: boom")), 502, "upstream_failed", "cli failed"},
		{"internal", errInternal(errors.New("open /var/data/x: denied")), 500, "internal", "internal error"},
		{"plain", errors.New("open /var/data/x: denied"), 500, "internal", "internal error"},
		{"wrapped", fmt.Errorf("ctx: %w", errNotFound("gone")), 404, "not_found", "gone"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			writeAPIError(rec, httptest.NewRequest(http.MethodGet, "/api/x", nil), c.err)
			if rec.Code != c.status {
				t.Fatalf("status = %d, want %d", rec.Code, c.status)
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body["error"] != c.msg || body["code"] != c.code {
				t.Fatalf("body = %v, want error=%q code=%q", body, c.msg, c.code)
			}
		})
	}
}

func TestInvalidJSONBodyIs400(t *testing.T) {
	s := &Server{}
	for _, tc := range []struct {
		name    string
		handler http.HandlerFunc
		path    string
	}{
		{"hook event", s.handleAgentHookEvent, "/api/hooks/claude"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader("{not json"))
			req.Header.Set("X-Canvas-Session-Id", "abc")
			rec := httptest.NewRecorder()
			tc.handler(rec, req)
			if rec.Code != 400 {
				t.Fatalf("status = %d, want 400", rec.Code)
			}
			var body map[string]any
			_ = json.Unmarshal(rec.Body.Bytes(), &body)
			if body["code"] != "invalid_input" {
				t.Fatalf("body = %v", body)
			}
		})
	}
}
