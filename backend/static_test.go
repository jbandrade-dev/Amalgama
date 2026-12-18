package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStaticCacheHeaders(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{
		"index.html":           "<html>index</html>",
		"favicon.svg":          "<svg></svg>",
		"assets/app-abc123.js": "console.log('app');",
	}
	for name, body := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	h := staticCacheHeaders(http.FileServer(http.Dir(dir)))

	// http.FileServer redirects /index.html to /, so that path is checked
	// for the redirect; the body is checked on /.
	cases := []struct {
		path      string
		wantCode  int
		wantCache string
		wantBody  string
	}{
		{"/", http.StatusOK, "no-cache", "<html>index</html>"},
		{"/index.html", http.StatusMovedPermanently, "no-cache", ""},
		{"/favicon.svg", http.StatusOK, "no-cache", "<svg></svg>"},
		{"/assets/app-abc123.js", http.StatusOK, "public, max-age=31536000, immutable", "console.log('app');"},
	}
	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.path, nil))
			if rec.Code != tc.wantCode {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantCode)
			}
			if got := rec.Header().Get("Cache-Control"); got != tc.wantCache {
				t.Errorf("Cache-Control = %q, want %q", got, tc.wantCache)
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
			}
			if tc.wantCode == http.StatusOK {
				if got := rec.Body.String(); got != tc.wantBody {
					t.Errorf("body = %q, want %q", got, tc.wantBody)
				}
			}
		})
	}
}

func TestStaticContentSecurityPolicy(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"index.html": "<html></html>", "assets/x.js": "1"} {
		if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(name)), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	h := staticCacheHeaders(http.FileServer(http.Dir(dir)))
	for _, path := range []string{"/", "/assets/x.js"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		csp := rec.Header().Get("Content-Security-Policy")
		if csp == "" {
			t.Fatalf("%s: missing Content-Security-Policy", path)
		}
		for _, want := range []string{
			"default-src 'self'", "script-src 'self';", "object-src 'none'",
			"base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'",
		} {
			if !strings.Contains(csp, want) {
				t.Errorf("%s: policy lacks %q: %s", path, want, csp)
			}
		}
		if strings.Contains(csp, "unsafe-eval") {
			t.Errorf("%s: policy allows unsafe-eval", path)
		}
	}
	for _, d := range strings.Split(contentSecurityPolicy(), ";") {
		d = strings.TrimSpace(d)
		if strings.HasPrefix(d, "script-src") && strings.Contains(d, "unsafe-inline") {
			t.Errorf("script-src allows unsafe-inline: %s", d)
		}
	}
}
