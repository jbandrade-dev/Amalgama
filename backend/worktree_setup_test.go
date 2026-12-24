package main

import (
	"strings"
	"testing"
)

func TestLimitedOutputBufferTruncates(t *testing.T) {
	b := newLimitedOutputBuffer(16)
	_, _ = b.Write([]byte("0123456789"))
	_, _ = b.Write([]byte("abcdefghijklmno"))
	got := b.String()
	if !strings.HasPrefix(got, "0123456789abcdef") {
		t.Fatalf("unexpected truncated prefix: %q", got)
	}
	if !strings.Contains(got, "[output truncated at 16 bytes]") {
		t.Fatalf("expected truncation notice, got %q", got)
	}
}
