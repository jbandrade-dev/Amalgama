//go:build windows

package main

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestWindowsEnvExpansionAndPathMerge(t *testing.T) {
	envMap := map[string]string{
		"systemroot":  `C:\Windows`,
		"userprofile": `C:\Users\dev`,
		"custom_home": `%USERPROFILE%\.local`,
	}

	got := MergeWindowsPathSegments(
		envMap,
		`C:\Tools\bin; c:\tools\bin\; "C:\Program Files\Git\cmd"`,
		`%SystemRoot%\System32;%SystemRoot%\System32\;%MISSING_VAR%\bin`,
		`%CUSTOM_HOME%\bin;c:\users\dev\.local\bin;C:\Tools\bin\`,
	)

	segments := splitPathSegments(got)
	expected := []string{
		`C:\Tools\bin`,
		`C:\Program Files\Git\cmd`,
		`C:\Windows\System32`,
		`%MISSING_VAR%\bin`,
		`C:\Users\dev\.local\bin`,
	}

	if len(segments) != len(expected) {
		t.Fatalf("expected %d segments (%v), got %d (%v)", len(expected), expected, len(segments), segments)
	}
	for i := range expected {
		if segments[i] != expected[i] {
			t.Fatalf("segment[%d]: expected %q, got %q", i, expected[i], segments[i])
		}
	}
}

func TestWindowsPathCacheTTL(t *testing.T) {
	now := time.Date(2026, 12, 1, 14, 0, 0, 0, time.UTC)
	calls := 0
	cache := NewWindowsPathCache(30*time.Second, func() time.Time { return now }, func() (string, string) {
		calls++
		if calls == 1 {
			return `C:\MachineV1`, `C:\UserV1`
		}
		return `C:\MachineV2`, `C:\UserV2`
	})

	m1, u1 := cache.ReadPersisted(false)
	if calls != 1 || m1 != `C:\MachineV1` || u1 != `C:\UserV1` {
		t.Fatalf("first read unexpected: calls=%d m=%q u=%q", calls, m1, u1)
	}

	// Within TTL: must hit cache
	now = now.Add(15 * time.Second)
	m2, u2 := cache.ReadPersisted(false)
	if calls != 1 || m2 != `C:\MachineV1` || u2 != `C:\UserV1` {
		t.Fatalf("expected cached value within TTL: calls=%d m=%q u=%q", calls, m2, u2)
	}

	// Past TTL: must re-read registry
	now = now.Add(20 * time.Second)
	m3, u3 := cache.ReadPersisted(false)
	if calls != 2 || m3 != `C:\MachineV2` || u3 != `C:\UserV2` {
		t.Fatalf("expected refreshed value after TTL: calls=%d m=%q u=%q", calls, m3, u3)
	}
}

func TestBuildRefreshedEnvDeduplicatesAndOverrides(t *testing.T) {
	cache := NewWindowsPathCache(30*time.Second, time.Now, func() (string, string) {
		return `%SystemRoot%\System32;C:\NewlyInstalled\bin`, `%USERPROFILE%\.claude\bin`
	})

	base := []string{
		`SystemRoot=C:\Windows`,
		`USERPROFILE=C:\Users\alice`,
		`PATH=C:\Runtime\bin;c:\windows\system32`,
		`Path=C:\Secondary\bin`,
		`TERM=dumb`,
	}

	env := buildRefreshedEnvWithCache(cache, base, false, "TERM=xterm-256color", "COLORTERM=truecolor")

	pathCount := 0
	var pathVal, termVal, colorTermVal string
	for _, kv := range env {
		idx := strings.IndexByte(kv, '=')
		k := strings.ToLower(kv[:idx])
		v := kv[idx+1:]
		switch k {
		case "path":
			pathCount++
			pathVal = v
		case "term":
			termVal = v
		case "colorterm":
			colorTermVal = v
		}
	}

	if pathCount != 1 {
		t.Fatalf("expected exactly 1 PATH entry, got %d", pathCount)
	}
	if !strings.Contains(pathVal, `C:\Runtime\bin`) ||
		!strings.Contains(pathVal, `C:\NewlyInstalled\bin`) ||
		!strings.Contains(pathVal, `C:\Users\alice\.claude\bin`) {
		t.Fatalf("merged PATH missing expected entries: %q", pathVal)
	}
	if strings.Count(strings.ToLower(pathVal), `c:\windows\system32`) != 1 {
		t.Fatalf("expected system32 to appear once in PATH: %q", pathVal)
	}
	if termVal != "xterm-256color" || colorTermVal != "truecolor" {
		t.Fatalf("expected TERM/COLORTERM overrides, got TERM=%q COLORTERM=%q", termVal, colorTermVal)
	}
}

func TestReadRealWindowsRegistryPathSmoke(t *testing.T) {
	m, u := readWindowsRegistryPaths()
	if m == "" && u == "" {
		t.Fatalf("expected at least one of Machine or User registry PATH to be non-empty on Windows")
	}
	if _, ok := LookPathRefreshed("powershell"); !ok {
		t.Fatalf("expected powershell to be discoverable via LookPathRefreshed (PATH=%q)", os.Getenv("PATH"))
	}
}
