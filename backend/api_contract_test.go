package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// These tests keep docs/api/openapi.yaml in step with the routes registered in
// NewMux(): paths, auth scope and HTTP methods. They read the sources with
// regular expressions so they need no YAML dependency.

const openAPIFile = "../docs/api/openapi.yaml"

type routeInfo struct {
	pattern string
	auth    string // none | ui | agent | gateway
	handler string
}

type specPath struct {
	auth    string
	methods map[string]bool // upper-case
}

var (
	routeRe   = regexp.MustCompile(`mux\.HandleFunc\("([^"]+)",\s*(?:s\.withSecurity\((auth\w+),\s*s\.(?:\w+\.)*(\w+)\)|s\.(\w+))\)`)
	specPath2 = regexp.MustCompile(`^  (/\S*):\s*$`)
	specKeyRe = regexp.MustCompile(`^    ([A-Za-z0-9-]+):\s*(.*)$`)
	methodTok = regexp.MustCompile(`http\.Method(Get|Post|Put|Delete|Patch)\b`)
	funcRe    = regexp.MustCompile(`(?m)^func \(\w+ \*?\w+\) (\w+)\(`)
)

var authNames = map[string]string{"authNone": "none", "authUI": "ui", "authAgent": "agent"}

func readFile(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return string(b)
}

func registeredRoutes(t *testing.T) []routeInfo {
	t.Helper()
	var out []routeInfo
	for _, m := range routeRe.FindAllStringSubmatch(readFile(t, "main.go"), -1) {
		r := routeInfo{pattern: m[1]}
		if m[2] != "" {
			r.auth, r.handler = authNames[m[2]], m[3]
		} else {
			r.auth, r.handler = "gateway", m[4]
		}
		out = append(out, r)
	}
	if len(out) < 40 {
		t.Fatalf("only %d routes found in main.go; the route regexp is out of date", len(out))
	}
	return out
}

func specPaths(t *testing.T) map[string]*specPath {
	t.Helper()
	out := map[string]*specPath{}
	var cur *specPath
	inPaths := false
	for _, line := range strings.Split(readFile(t, openAPIFile), "\n") {
		line = strings.TrimRight(line, "\r")
		if !strings.HasPrefix(line, " ") && line != "" {
			inPaths = line == "paths:"
			cur = nil
			continue
		}
		if !inPaths {
			continue
		}
		if m := specPath2.FindStringSubmatch(line); m != nil {
			cur = &specPath{methods: map[string]bool{}}
			out[m[1]] = cur
			continue
		}
		if cur == nil {
			continue
		}
		if m := specKeyRe.FindStringSubmatch(line); m != nil {
			switch k := m[1]; k {
			case "get", "put", "post", "delete", "patch", "head":
				cur.methods[strings.ToUpper(k)] = true
			case "x-auth":
				cur.auth = strings.TrimSpace(m[2])
			}
		}
	}
	if len(out) == 0 {
		t.Fatal("no paths found in openapi.yaml")
	}
	return out
}

// owner returns the route that serves a spec path: an exact pattern, else the
// longest subtree pattern (trailing slash) that is a prefix of it.
func owner(routes []routeInfo, path string) *routeInfo {
	var best *routeInfo
	for i := range routes {
		r := &routes[i]
		if r.pattern == path {
			return r
		}
		if strings.HasSuffix(r.pattern, "/") && r.pattern != "/" && strings.HasPrefix(path, r.pattern) && len(path) > len(r.pattern) {
			if best == nil || len(r.pattern) > len(best.pattern) {
				best = r
			}
		}
	}
	return best
}

func TestOpenAPIPathsMatchRoutes(t *testing.T) {
	routes := registeredRoutes(t)
	spec := specPaths(t)

	var missingInSpec, missingInCode, authDiff []string
	covered := map[string]bool{}
	for path, sp := range spec {
		o := owner(routes, path)
		if o == nil {
			missingInCode = append(missingInCode, path)
			continue
		}
		covered[o.pattern] = true
		if sp.auth != o.auth {
			authDiff = append(authDiff, path+": spec x-auth="+sp.auth+", code="+o.auth)
		}
		if len(sp.methods) == 0 {
			authDiff = append(authDiff, path+": no operations documented")
		}
	}
	for _, r := range routes {
		if !covered[r.pattern] {
			missingInSpec = append(missingInSpec, r.pattern)
		}
	}
	sort.Strings(missingInSpec)
	sort.Strings(missingInCode)
	sort.Strings(authDiff)
	if len(missingInSpec)+len(missingInCode)+len(authDiff) > 0 {
		t.Fatalf("openapi.yaml and NewMux() diverge\n  routes without a documented path: %v\n  documented paths without a route: %v\n  other: %v",
			missingInSpec, missingInCode, authDiff)
	}
}

// handlerMethods maps handler function names to the HTTP methods their body
// mentions, taken from every non-test source file in the package.
func handlerMethods(t *testing.T) map[string]map[string]bool {
	t.Helper()
	files, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]map[string]bool{}
	for _, f := range files {
		name := f.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		src := readFile(t, name)
		idx := funcRe.FindAllStringSubmatchIndex(src, -1)
		for i, m := range idx {
			end := len(src)
			if i+1 < len(idx) {
				end = idx[i+1][0]
			}
			set := map[string]bool{}
			for _, tok := range methodTok.FindAllStringSubmatch(src[m[0]:end], -1) {
				set[strings.ToUpper(tok[1])] = true
			}
			out[src[m[2]:m[3]]] = set
		}
	}
	return out
}

func TestOpenAPIMethodsMatchHandlers(t *testing.T) {
	routes := registeredRoutes(t)
	spec := specPaths(t)
	handlers := handlerMethods(t)

	// Union of documented methods per route (a subtree handler serves several paths).
	documented := map[string]map[string]bool{}
	for path, sp := range spec {
		o := owner(routes, path)
		if o == nil {
			continue // reported by TestOpenAPIPathsMatchRoutes
		}
		if documented[o.pattern] == nil {
			documented[o.pattern] = map[string]bool{}
		}
		for m := range sp.methods {
			documented[o.pattern][m] = true
		}
	}

	var problems []string
	for _, r := range routes {
		if r.auth == "gateway" || r.pattern == "/ws" {
			continue // proxied or upgraded; methods are not enforced by the handler
		}
		code, ok := handlers[r.handler]
		if !ok {
			problems = append(problems, r.pattern+": handler "+r.handler+" not found in sources")
			continue
		}
		doc := documented[r.pattern]
		if len(code) == 0 {
			// The handler never checks the method, so any method is served. The
			// contract documents these as GET only.
			if len(doc) != 1 || !doc["GET"] {
				problems = append(problems, r.pattern+": handler accepts any method; document GET only, got "+keys(doc))
			}
			continue
		}
		if keys(code) != keys(doc) {
			problems = append(problems, r.pattern+": handler methods "+keys(code)+", documented "+keys(doc))
		}
	}
	sort.Strings(problems)
	if len(problems) > 0 {
		t.Fatalf("methods in openapi.yaml and handlers diverge:\n  %s", strings.Join(problems, "\n  "))
	}
}

func keys(m map[string]bool) string {
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return strings.Join(ks, ",")
}

// An undocumented method must be refused with 405; this catches a handler that
// grew a method the contract does not list. Documented methods are not sent
// because several handlers have side effects (hook install, ntfy, vault).
func TestOpenAPIUndocumentedMethodsAreRefused(t *testing.T) {
	routes := registeredRoutes(t)
	spec := specPaths(t)
	handlers := handlerMethods(t)
	srv := NewServerWithData(t.TempDir(), t.TempDir())
	ts := httptest.NewServer(srv.NewMux())
	defer ts.Close()

	param := regexp.MustCompile(`\{[^}]+\}`)
	for path, sp := range spec {
		o := owner(routes, path)
		if o == nil || o.auth == "gateway" || strings.HasPrefix(path, "/api/windows/") {
			continue // windows actions parse the handle (a platform call) before the method check
		}
		if len(handlers[o.handler]) == 0 {
			continue // method-agnostic handler
		}
		concrete := param.ReplaceAllString(path, "x")
		for _, m := range []string{"GET", "POST", "PUT", "PATCH", "DELETE"} {
			if sp.methods[m] {
				continue
			}
			req, _ := http.NewRequest(m, ts.URL+concrete, strings.NewReader(""))
			req.Header.Set("X-Session-Token", srv.token)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusMethodNotAllowed {
				t.Errorf("%s %s is not documented but answered %d (want 405)", m, path, resp.StatusCode)
			}
		}
	}
}
