package main

import (
	"testing"
)

func TestURLDetectorLocalhostBannersAndSplitChunks(t *testing.T) {
	d := NewURLDetector(4578)

	// Split across chunks with ANSI colors
	urls, changed := d.Ingest([]byte("  ➜  Local:   \x1b[36mhttp://loca"))
	if changed || len(urls) != 0 {
		t.Fatalf("expected no URL before newline, got %+v", urls)
	}
	urls, changed = d.Ingest([]byte("lhost:5173/\x1b[0m\r\n"))
	if !changed || len(urls) != 1 {
		t.Fatalf("expected 1 URL after newline, got %+v (changed=%v)", urls, changed)
	}
	if urls[0].URL != "http://localhost:5173" || urls[0].Port != 5173 {
		t.Fatalf("unexpected normalized URL: %+v", urls[0])
	}

	// Normalizes 0.0.0.0 to localhost and ignores our own engine port 4578 + external URLs
	urls, changed = d.Ingest([]byte("Engine at http://127.0.0.1:4578 docs https://github.com/stablyai/orca API on http://0.0.0.0:8080/health,\n"))
	if !changed || len(urls) != 2 {
		t.Fatalf("expected 2 URLs (8080 and 5173), got %+v", urls)
	}
	if urls[0].URL != "http://localhost:8080/health" || urls[0].Port != 8080 {
		t.Fatalf("expected most recent URL to be localhost:8080/health, got %+v", urls[0])
	}
}

func TestURLDetectorCursorMoveGuardPreventsFusion(t *testing.T) {
	d := NewURLDetector()

	// Cursor-forward CSI sequence (\x1b[10C) skips cells between URL and next column text ("StatusOK").
	// Without cursor-move guard, stripping ANSI would fuse them into http://localhost:3000StatusOK!
	line := "Server \x1b[32mhttp://localhost:3000\x1b[0m\x1b[10CStatusOK\r\n"
	urls, changed := d.Ingest([]byte(line))
	if !changed || len(urls) != 1 {
		t.Fatalf("expected 1 URL, got %+v", urls)
	}
	if urls[0].URL != "http://localhost:3000" || urls[0].Port != 3000 {
		t.Fatalf("cursor-move guard failed; got fused URL: %+v", urls[0])
	}
}

func TestURLDetectorFlushTailWithoutNewline(t *testing.T) {
	d := NewURLDetector()
	_, changed := d.Ingest([]byte("Listening on http://127.0.0.1:4321"))
	if changed {
		t.Fatalf("should wait for newline or flush")
	}
	urls, changed := d.FlushTail()
	if !changed || len(urls) != 1 || urls[0].Port != 4321 {
		t.Fatalf("expected FlushTail to detect port 4321, got %+v", urls)
	}
}
