//go:build !windows

package main

import (
	"os/exec"
	"strings"
)

// BuildRefreshedEnv merges extra KEY=VALUE overrides into baseEnv (no registry PATH refresh off Windows).
func BuildRefreshedEnv(baseEnv []string, extra ...string) []string {
	idx := make(map[string]int, len(baseEnv)+len(extra))
	out := make([]string, 0, len(baseEnv)+len(extra))
	for _, group := range [][]string{baseEnv, extra} {
		for _, kv := range group {
			eq := strings.IndexByte(kv, '=')
			if eq <= 0 {
				continue
			}
			key := kv[:eq]
			if i, ok := idx[key]; ok {
				out[i] = kv
				continue
			}
			idx[key] = len(out)
			out = append(out, kv)
		}
	}
	return out
}

// LookPathRefreshed is a plain exec.LookPath off Windows.
func LookPathRefreshed(bin string) (string, bool) {
	p, err := exec.LookPath(bin)
	if err != nil {
		return "", false
	}
	return p, true
}
