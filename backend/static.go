package main

import (
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// contentSecurityPolicy is the policy sent with every response of the static
// handler (index.html and /assets). Each loosened directive says why.
func contentSecurityPolicy() string {
	directives := []string{
		"default-src 'self'",
		// No 'unsafe-inline' and no 'unsafe-eval': the Vite build ships only
		// external module scripts.
		"script-src 'self'",
		// Inline style attributes (React Flow positions nodes with style="...")
		// and runtime <style> tags from xterm.js, CodeMirror and mermaid.
		"style-src 'self' 'unsafe-inline'",
		// data: and blob: for window thumbnails (object URLs) and inline SVG/PNG.
		"img-src 'self' data: blob:",
		// Bundled fonts may be inlined as data: URLs by Vite.
		"font-src 'self' data:",
		// 'self' covers fetch and the /ws WebSocket on the same origin.
		"connect-src 'self'",
		// Web workers created from blob: URLs by bundled libraries.
		"worker-src 'self' blob:",
		// Preview cards embed https pages and loopback dev servers in an
		// <iframe> when the UI runs in a plain browser. Electron <webview>
		// guests are separate webContents and are not governed by this.
		"frame-src https: http://127.0.0.1:* http://localhost:*",
		"object-src 'none'",
		"base-uri 'self'",
		"form-action 'self'",
		"frame-ancestors 'self'",
	}
	return strings.Join(directives, "; ")
}

// staticCacheHeaders sets cache headers for the built frontend. Vite hashes
// the files under /assets/, so those can be cached forever; everything else
// (index.html included) must be revalidated.
func staticCacheHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", contentSecurityPolicy())
		next.ServeHTTP(w, r)
	})
}

// staticSource picks the frontend files: CANVAS_STATIC_DIR (if set and a
// directory), then the embedded build (if it has index.html), then
// <rootDir>/dist. It returns nil when none exists.
func staticSource(rootDir string, embedded fs.FS) (http.FileSystem, string) {
	if dir := strings.TrimSpace(os.Getenv("CANVAS_STATIC_DIR")); dir != "" {
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			return http.Dir(dir), "CANVAS_STATIC_DIR " + dir
		}
		log.Printf("[static] CANVAS_STATIC_DIR %q is not a directory; ignoring", dir)
	}
	if embedded != nil {
		if _, err := fs.Stat(embedded, "index.html"); err == nil {
			return http.FS(embedded), "embedded"
		}
	}
	dist := filepath.Join(rootDir, "dist")
	if st, err := os.Stat(dist); err == nil && st.IsDir() {
		return http.Dir(dist), "dist " + dist
	}
	return nil, ""
}
