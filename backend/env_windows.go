//go:build windows

package main

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows/registry"
)

const windowsPathCacheTTL = 30 * time.Second

var winEnvVarRegex = regexp.MustCompile(`%([^%]+)%`)

type registryPathReaderFunc func() (machinePath string, userPath string)

type WindowsPathCache struct {
	mu       sync.Mutex
	ttl      time.Duration
	now      func() time.Time
	reader   registryPathReaderFunc
	cachedAt time.Time
	hasCache bool
	machine  string
	user     string
}

var defaultWindowsPathCache = NewWindowsPathCache(windowsPathCacheTTL, time.Now, readWindowsRegistryPaths)

func NewWindowsPathCache(ttl time.Duration, nowFn func() time.Time, reader registryPathReaderFunc) *WindowsPathCache {
	if nowFn == nil {
		nowFn = time.Now
	}
	if reader == nil {
		reader = readWindowsRegistryPaths
	}
	return &WindowsPathCache{
		ttl:    ttl,
		now:    nowFn,
		reader: reader,
	}
}

func readRegistryStringValue(root registry.Key, subkey, name string) string {
	k, err := registry.OpenKey(root, subkey, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()

	val, _, err := k.GetStringValue(name)
	if err != nil {
		return ""
	}
	return val
}

func readWindowsRegistryPaths() (string, string) {
	machine := readRegistryStringValue(
		registry.LOCAL_MACHINE,
		`SYSTEM\CurrentControlSet\Control\Session Manager\Environment`,
		"Path",
	)
	user := readRegistryStringValue(
		registry.CURRENT_USER,
		`Environment`,
		"Path",
	)
	return machine, user
}

func (c *WindowsPathCache) ReadPersisted(forceRefresh bool) (string, string) {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	if !forceRefresh && c.hasCache && now.Sub(c.cachedAt) < c.ttl {
		return c.machine, c.user
	}

	m, u := c.reader()
	c.machine = m
	c.user = u
	c.cachedAt = now
	c.hasCache = true
	return m, u
}

// expandWindowsEnvVars expands %VAR% placeholders using a case-insensitive lookup table.
// Unknown placeholders are left untouched to match Windows cmd/registry behavior.
func expandWindowsEnvVars(raw string, envMap map[string]string) string {
	if raw == "" || !strings.Contains(raw, "%") {
		return raw
	}
	current := raw
	// Support up to 2 passes for nested references like %USERPROFILE%\bin
	for pass := 0; pass < 2; pass++ {
		changed := false
		next := winEnvVarRegex.ReplaceAllStringFunc(current, func(match string) string {
			name := strings.ToLower(strings.Trim(match, "%"))
			if name == "" {
				return match
			}
			if val, ok := envMap[name]; ok && val != "" {
				changed = true
				return val
			}
			return match
		})
		current = next
		if !changed {
			break
		}
	}
	return current
}

func normalizeWindowsPathKey(segment string) string {
	s := strings.TrimSpace(segment)
	s = strings.Trim(s, `"`)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "/", `\`)
	// Preserve drive root trailing slash (e.g. C:\) while stripping trailing slashes elsewhere
	for len(s) > 3 && strings.HasSuffix(s, `\`) {
		s = strings.TrimSuffix(s, `\`)
	}
	return strings.ToLower(s)
}

func splitPathSegments(pathVal string) []string {
	if pathVal == "" {
		return nil
	}
	parts := strings.Split(pathVal, ";")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		trimmed := strings.TrimSpace(strings.Trim(p, `"`))
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// MergeWindowsPathSegments merges runtime, machine, and user PATH segments without duplicates.
// Runtime segments remain first so active toolchains/virtualenvs keep precedence, while
// persisted Machine + User segments ensure newly installed CLIs are immediately discoverable.
func MergeWindowsPathSegments(envMap map[string]string, groups ...string) string {
	seen := make(map[string]struct{}, 64)
	merged := make([]string, 0, 64)

	for _, group := range groups {
		expanded := expandWindowsEnvVars(group, envMap)
		for _, seg := range splitPathSegments(expanded) {
			key := normalizeWindowsPathKey(seg)
			if key == "" {
				continue
			}
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			merged = append(merged, seg)
		}
	}
	return strings.Join(merged, ";")
}

// BuildRefreshedEnv constructs a deduplicated Windows environment block with a freshly merged
// registry PATH (cached for 30s) plus any caller-specified KEY=VALUE overrides.
func BuildRefreshedEnv(baseEnv []string, extra ...string) []string {
	return buildRefreshedEnvWithCache(defaultWindowsPathCache, baseEnv, false, extra...)
}

func buildRefreshedEnvWithCache(cache *WindowsPathCache, baseEnv []string, forceRefresh bool, extra ...string) []string {
	type envEntry struct {
		key string
		val string
	}

	entries := make(map[string]envEntry, len(baseEnv)+len(extra)+2)
	lookup := make(map[string]string, len(baseEnv)+len(extra)+2)
	var runtimePathParts []string

	ingest := func(pair string, collectPath bool) {
		idx := strings.IndexByte(pair, '=')
		if idx <= 0 {
			return
		}
		k := pair[:idx]
		v := pair[idx+1:]
		lk := strings.ToLower(k)
		if lk == "path" && collectPath {
			runtimePathParts = append(runtimePathParts, v)
		}
		entries[lk] = envEntry{key: k, val: v}
		lookup[lk] = v
	}

	for _, pair := range baseEnv {
		ingest(pair, true)
	}

	machinePath, userPath := "", ""
	if cache != nil {
		machinePath, userPath = cache.ReadPersisted(forceRefresh)
	}

	// Build merged PATH: current runtime PATH + Machine registry PATH + User registry PATH
	groups := make([]string, 0, len(runtimePathParts)+2)
	groups = append(groups, runtimePathParts...)
	if machinePath != "" {
		groups = append(groups, machinePath)
	}
	if userPath != "" {
		groups = append(groups, userPath)
	}
	mergedPath := MergeWindowsPathSegments(lookup, groups...)
	if mergedPath != "" {
		pathKey := "Path"
		if existing, ok := entries["path"]; ok && existing.key != "" {
			pathKey = existing.key
		}
		entries["path"] = envEntry{key: pathKey, val: mergedPath}
		lookup["path"] = mergedPath
	}

	// Apply explicit overrides last so caller vars always win
	for _, pair := range extra {
		ingest(pair, false)
	}

	keys := make([]string, 0, len(entries))
	for lk := range entries {
		keys = append(keys, lk)
	}
	sort.Strings(keys)

	result := make([]string, 0, len(keys))
	for _, lk := range keys {
		e := entries[lk]
		result = append(result, e.key+"="+e.val)
	}
	return result
}

// LookPathRefreshed checks if an executable exists in the freshly merged Windows PATH
// (falling back to os/exec semantics using PATHEXT).
func LookPathRefreshed(bin string) (string, bool) {
	env := BuildRefreshedEnv(os.Environ())
	var pathVal, pathextVal string
	for _, kv := range env {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		k := strings.ToLower(kv[:idx])
		if k == "path" {
			pathVal = kv[idx+1:]
		} else if k == "pathext" {
			pathextVal = kv[idx+1:]
		}
	}
	if pathextVal == "" {
		pathextVal = ".COM;.EXE;.BAT;.CMD"
	}

	exts := []string{""}
	if filepath.Ext(bin) == "" {
		for _, ext := range strings.Split(pathextVal, ";") {
			ext = strings.TrimSpace(ext)
			if ext != "" {
				exts = append(exts, strings.ToLower(ext))
			}
		}
	}

	for _, dir := range splitPathSegments(pathVal) {
		for _, ext := range exts {
			candidate := filepath.Join(dir, bin+ext)
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				return candidate, true
			}
		}
	}
	return "", false
}
