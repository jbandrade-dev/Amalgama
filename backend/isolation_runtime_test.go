package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func dockerProfile() IsolationProfile {
	return IsolationProfile{ID: "p", Name: "d", Runtime: "docker", Image: "alpine:3", NetworkPolicy: "restricted"}
}

func linuxReq(wt string, env ...string) isolatedRunRequest {
	return isolatedRunRequest{SessionID: "term-1", Worktree: wt, EnvNames: env, Home: "/home/u", DataDir: "/home/u/.config/CanvasInfinity", GOOS: "linux"}
}

func argAfter(argv []string, flag string) string {
	i := slices.Index(argv, flag)
	if i < 0 || i+1 >= len(argv) {
		return ""
	}
	return argv[i+1]
}

func TestBuildIsolatedCommandPolicies(t *testing.T) {
	cases := []struct {
		policy, net string
	}{{"loopback-only", "none"}, {"restricted", "none"}, {"host", "bridge"}, {"", "none"}}
	for _, c := range cases {
		p := dockerProfile()
		p.NetworkPolicy = c.policy
		argv, err := buildIsolatedCommand(p, linuxReq("/work/proj"))
		if err != nil {
			t.Fatalf("%q: %v", c.policy, err)
		}
		if got := argAfter(argv, "--network"); got != c.net {
			t.Fatalf("%q: network=%s want %s", c.policy, got, c.net)
		}
		if slices.Contains(argv, "host") {
			t.Fatalf("argv must never contain host: %v", argv)
		}
	}
}

func TestBuildIsolatedCommandFullArgv(t *testing.T) {
	p := dockerProfile()
	p.ReadOnlyRoot = true
	p.CPULimit, p.MemoryLimitMB, p.PidsLimit = 1.5, 512, 100
	argv, err := buildIsolatedCommand(p, linuxReq("/work/proj", "TERM", "FOO"))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"docker", "run", "--rm", "-it", "--name", "canvas-term-1", "-v", "/work/proj:/workspace", "-w", "/workspace",
		"--network", "none", "--cpus", "1.5", "--memory", "512m", "--pids-limit", "100", "--cap-drop", "ALL",
		"--security-opt", "no-new-privileges", "--read-only", "--tmpfs", "/tmp", "-e", "TERM", "-e", "FOO", "alpine:3", "/bin/sh"}
	if !slices.Equal(argv, want) {
		t.Fatalf("argv mismatch\n got %v\nwant %v", argv, want)
	}
}

func TestBuildIsolatedCommandDefaultsAndNoReadOnly(t *testing.T) {
	argv, err := buildIsolatedCommand(dockerProfile(), linuxReq("/work/proj"))
	if err != nil {
		t.Fatal(err)
	}
	if argAfter(argv, "--cpus") != "2" || argAfter(argv, "--memory") != "2048m" || argAfter(argv, "--pids-limit") != "512" {
		t.Fatalf("defaults wrong: %v", argv)
	}
	if slices.Contains(argv, "--read-only") {
		t.Fatalf("read-only must be off: %v", argv)
	}
}

func TestBuildIsolatedCommandRefusals(t *testing.T) {
	for name, wt := range map[string]string{
		"root":     "/",
		"home":     "/home/u",
		"parent":   "/home",
		"data":     "/home/u/.config/CanvasInfinity",
		"in data":  "/home/u/.config/CanvasInfinity/sub",
		"dotdot":   "/work/../etc",
		"relative": "work/proj",
		"empty":    "",
		"sock":     "/var/run/docker.sock",
		"colon":    "/work/a:b",
	} {
		_, err := buildIsolatedCommand(dockerProfile(), linuxReq(wt))
		var ie *IsolationError
		if !errors.As(err, &ie) || ie.Kind != isoErrMount {
			t.Errorf("%s (%q): want mount refusal, got %v", name, wt, err)
		}
	}
	// A project inside the home is fine.
	if _, err := buildIsolatedCommand(dockerProfile(), linuxReq("/home/u/code/proj")); err != nil {
		t.Fatalf("project under home must be allowed: %v", err)
	}
}

func TestBuildIsolatedCommandEnvByNameOnly(t *testing.T) {
	_, err := buildIsolatedCommand(dockerProfile(), linuxReq("/w/p", "SECRET=abc"))
	var ie *IsolationError
	if !errors.As(err, &ie) || ie.Kind != isoErrEnv {
		t.Fatalf("NAME=value must be refused, got %v", err)
	}
	argv, err := buildIsolatedCommand(dockerProfile(), linuxReq("/w/p", "CANVAS_HOOK_TOKEN", "CANVAS_UI_TOKEN", "CANVAS_GATEWAY_TOKEN", "OK_VAR", "OK_VAR"))
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(argv, " ")
	if strings.Contains(joined, "TOKEN") || strings.Count(joined, "-e OK_VAR") != 1 {
		t.Fatalf("tokens must be dropped, duplicates collapsed: %s", joined)
	}
	for _, a := range argv {
		if strings.Contains(a, "=") && !strings.HasPrefix(a, "/w/p:") {
			t.Fatalf("unexpected NAME=value arg %q", a)
		}
	}
}

func TestBuildIsolatedCommandImageAndLimits(t *testing.T) {
	for _, img := range []string{"", "-v", "alpine; rm", "Alpine:3", "a b", "--privileged", "x:tag/with/slash"} {
		p := dockerProfile()
		p.Image = img
		if _, err := buildIsolatedCommand(p, linuxReq("/w/p")); err == nil {
			t.Errorf("image %q must be refused", img)
		}
	}
	for _, img := range []string{"alpine", "alpine:3", "ghcr.io/org/img:1.2-x", "ubuntu@sha256:" + strings.Repeat("a", 64)} {
		p := dockerProfile()
		p.Image = img
		if _, err := buildIsolatedCommand(p, linuxReq("/w/p")); err != nil {
			t.Errorf("image %q must pass: %v", img, err)
		}
	}
	bad := []IsolationProfile{
		{CPULimit: 0.01}, {CPULimit: 1000}, {MemoryLimitMB: 8}, {MemoryLimitMB: 99999999}, {PidsLimit: 1}, {PidsLimit: 999999},
		{CPULimit: -1},
	}
	for _, b := range bad {
		p := dockerProfile()
		p.CPULimit, p.MemoryLimitMB, p.PidsLimit = b.CPULimit, b.MemoryLimitMB, b.PidsLimit
		_, err := buildIsolatedCommand(p, linuxReq("/w/p"))
		var ie *IsolationError
		if !errors.As(err, &ie) || ie.Kind != isoErrLimits {
			t.Errorf("limits %+v must be refused, got %v", b, err)
		}
	}
	p := dockerProfile()
	p.Runtime = "wsl"
	if _, err := buildIsolatedCommand(p, linuxReq("/w/p")); err == nil {
		t.Fatal("non-docker runtime must be refused")
	}
}

func TestOldProfilesStillValid(t *testing.T) {
	store := NewIsolationStore(t.TempDir())
	if _, err := store.UpsertProfile(IsolationProfile{Name: "old", Runtime: "worktree-local"}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpsertProfile(IsolationProfile{Name: "dk", Runtime: "docker", Image: "alpine:3", CPULimit: 1, MemoryLimitMB: 256, PidsLimit: 64}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpsertProfile(IsolationProfile{Name: "bad", Runtime: "docker", Image: "alpine:3", MemoryLimitMB: 1}); err == nil {
		t.Fatal("out of range limit must be rejected")
	}
	if _, err := store.UpsertProfile(IsolationProfile{Name: "noimg", Runtime: "docker"}); err == nil {
		t.Fatal("docker profile without image must be rejected")
	}
}

func TestEnforcedOnlyDocker(t *testing.T) {
	for _, rt := range DiscoverIsolationRuntimes() {
		if rt.Enforced != (rt.ID == "docker") {
			t.Fatalf("runtime %s enforced=%v", rt.ID, rt.Enforced)
		}
	}
}

func TestWindowsMountPathConversion(t *testing.T) {
	home, data := `C:\Users\Jota`, `C:\Users\Jota\AppData\Roaming\CanvasInfinity`
	ok := map[string]string{
		`C:\code\proj`:         "C:/code/proj",
		`c:/code/proj/`:        "C:/code/proj",
		`D:\Work\My App`:       "D:/Work/My App",
		`C:\Users\Jota\code\x`: "C:/Users/Jota/code/x",
		`C:\code\.\proj`:       "C:/code/proj",
	}
	for in, want := range ok {
		got, err := dockerMountPath(in, home, data, "windows")
		if err != nil || got != want {
			t.Errorf("%q: got %q err %v, want %q", in, got, err, want)
		}
	}
	for _, in := range []string{`C:\`, `C:`, `\\server\share\x`, `code\proj`, `C:\a\..\b`, `C:\Users\Jota`, `c:\users\jota\`, `C:\Users`,
		data, `C:\Users\Jota\AppData\Roaming\CanvasInfinity\w`, `C:\x\docker.sock`, `C:\a:b`} {
		if _, err := dockerMountPath(in, home, data, "windows"); err == nil {
			t.Errorf("%q must be refused", in)
		}
	}
}

func TestIsolatedCommandLineQuoting(t *testing.T) {
	line, err := isolatedCommandLine([]string{"docker", "run", "-v", `D:/Work/My App:/workspace`}, "windows")
	if err != nil || line != `docker run -v "D:/Work/My App:/workspace"` {
		t.Fatalf("got %q %v", line, err)
	}
	if _, err := isolatedCommandLine([]string{"docker", "a b"}, "linux"); err == nil {
		t.Fatal("space must be refused on non-windows")
	}
}

func TestContainerNameSanitized(t *testing.T) {
	if got := containerNameFor("../a b/c"); got != "canvas-a_b_c" {
		t.Fatalf("got %s", got)
	}
	if got := containerNameFor(""); got != "canvas-session" {
		t.Fatalf("got %s", got)
	}
}

// installFakeDocker puts a script named docker first in PATH. It logs every
// call to log (one line per call, args space-separated).
func installFakeDocker(t *testing.T, inspectExit int, inspectMsg string) (logPath string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake docker is a shell script")
	}
	dir := t.TempDir()
	logPath = filepath.Join(dir, "calls.log")
	script := `#!/bin/sh
echo "$@" >> "` + logPath + `"
case "$1" in
  image) echo "` + inspectMsg + `"; exit ` + itoa(inspectExit) + ` ;;
  rm|kill) exit 0 ;;
  run) exec cat ;;
esac
exit 0
`
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return logPath
}

func itoa(i int) string { return strconv.Itoa(i) }

func readLog(t *testing.T, p string) string {
	t.Helper()
	b, _ := os.ReadFile(p)
	return string(b)
}

func waitForLog(t *testing.T, p, substr string) string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if s := readLog(t, p); strings.Contains(s, substr) {
			return s
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("log never contained %q; got:\n%s", substr, readLog(t, p))
	return ""
}

func TestSpawnAndKillWithFakeDocker(t *testing.T) {
	logPath := installFakeDocker(t, 0, "sha256:abc")
	t.Setenv("CANVAS_DATA_DIR", t.TempDir())
	wt := t.TempDir()
	sm := NewSessionManager(func(any) {})
	prof := dockerProfile()
	snap, err := sm.SpawnOrAttachWithOptions("sess/1", "", wt, 80, 24, false, "", "", SessionSpawnOptions{
		IsolationProfileID: "p", Isolation: &prof, VaultEnv: map[string]string{"MY_SECRET": "topsecretvalue"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if snap.Shell != "docker" {
		t.Fatalf("shell=%s", snap.Shell)
	}
	logs := waitForLog(t, logPath, "run ")
	if !strings.Contains(logs, "image inspect") {
		t.Fatalf("image must be checked: %s", logs)
	}
	if !strings.Contains(logs, "--name canvas-sess_1") || !strings.Contains(logs, "-v "+wt+":/workspace") ||
		!strings.Contains(logs, "--network none") || !strings.Contains(logs, "-e MY_SECRET") {
		t.Fatalf("unexpected run argv: %s", logs)
	}
	if strings.Contains(logs, "topsecretvalue") || strings.Contains(logs, "pull") {
		t.Fatalf("secret value or pull leaked into argv: %s", logs)
	}
	sm.Kill("sess/1")
	waitForLog(t, logPath, "kill canvas-sess_1")

	// CloseAll also kills.
	if _, err := sm.SpawnOrAttachWithOptions("b", "", wt, 80, 24, false, "", "", SessionSpawnOptions{Isolation: &prof}); err != nil {
		t.Fatal(err)
	}
	sm.CloseAll()
	waitForLog(t, logPath, "kill canvas-b")
}

func TestSpawnRefusedWithoutDockerOrImage(t *testing.T) {
	t.Setenv("CANVAS_DATA_DIR", t.TempDir())
	wt := t.TempDir()
	prof := dockerProfile()
	sm := NewSessionManager(func(any) {})

	// No docker in PATH: must error, never run on the host.
	t.Setenv("PATH", t.TempDir())
	_, err := sm.SpawnOrAttachWithOptions("x", "", wt, 80, 24, false, "", "", SessionSpawnOptions{Isolation: &prof})
	var ie *IsolationError
	if !errors.As(err, &ie) || ie.Kind != isoErrUnavailable {
		t.Fatalf("want docker_unavailable, got %v", err)
	}
	if _, ok := sm.GetSnapshot("x"); ok {
		t.Fatal("no session may exist after a refused isolated spawn")
	}

	// Image absent: message asks for docker pull.
	logPath := installFakeDocker(t, 1, "Error: No such image: alpine:3")
	_, err = sm.SpawnOrAttachWithOptions("y", "", wt, 80, 24, false, "", "", SessionSpawnOptions{Isolation: &prof})
	if !errors.As(err, &ie) || ie.Kind != isoErrImageAbsent || !strings.Contains(err.Error(), "docker pull alpine:3") {
		t.Fatalf("want image_absent with pull hint, got %v", err)
	}
	if strings.Contains(readLog(t, logPath), "run ") {
		t.Fatal("must not run when the image is absent")
	}

	// Refused mount (home) never reaches docker.
	t.Setenv("HOME", wt)
	_, err = sm.SpawnOrAttachWithOptions("z", "", wt, 80, 24, false, "", "", SessionSpawnOptions{Isolation: &prof})
	if !errors.As(err, &ie) || ie.Kind != isoErrMount {
		t.Fatalf("want mount refusal, got %v", err)
	}
}

func TestStartFailureIsTypedNotHost(t *testing.T) {
	var l *isolatedLaunch
	plain := errors.New("boom")
	if l.wrapStartErr(plain) != plain {
		t.Fatal("nil launch must pass through")
	}
	l = &isolatedLaunch{container: "canvas-x"}
	var ie *IsolationError
	if !errors.As(l.wrapStartErr(plain), &ie) || ie.Kind != isoErrStart {
		t.Fatal("want start_failed")
	}
}

// Real Docker; only runs in CI with CANVAS_DOCKER_TESTS=1 and alpine pulled.
func TestRealDockerIsolation(t *testing.T) {
	if os.Getenv("CANVAS_DOCKER_TESTS") != "1" {
		t.Skip("set CANVAS_DOCKER_TESTS=1 to run against a real Docker daemon")
	}
	// Two sibling directories on the host: only "work" may reach the container.
	base := t.TempDir()
	wt := filepath.Join(base, "work")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{wt, outside} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(wt, "marker.txt"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "host-secret.txt"), []byte("no"), 0o644); err != nil {
		t.Fatal(err)
	}
	prof := dockerProfile()
	prof.ReadOnlyRoot = true
	argv, err := buildIsolatedCommand(prof, isolatedRunRequest{SessionID: "real-test", Worktree: wt, Home: "/nonexistent-home", DataDir: "/nonexistent-data", GOOS: runtime.GOOS})
	if err != nil {
		t.Fatal(err)
	}
	// Swap the interactive shell for a probe command; drop -it (no TTY in CI).
	// Every probe prints a word and the script always exits 0, so a failure
	// below is about what the container can see, not about a probe's status.
	argv = slices.DeleteFunc(argv, func(s string) bool { return s == "-it" })
	probe := `ls /workspace; ` +
		`if find / \( -path /proc -o -path /sys \) -prune -o -name host-secret.txt -print 2>/dev/null | grep -q .; then echo HOST_VISIBLE; else echo HOST_HIDDEN; fi; ` +
		`if wget -q -T 2 -O- http://1.1.1.1 >/dev/null 2>&1; then echo NET_OK; else echo NET_BLOCKED; fi; ` +
		`echo "IFACES=$(grep -c eth /proc/net/dev)"; ` +
		`if touch /canvas-probe 2>/dev/null; then echo ROOT_WRITABLE; else echo ROOT_READONLY; fi; ` +
		`if touch /tmp/canvas-probe 2>/dev/null; then echo TMP_WRITABLE; else echo TMP_READONLY; fi; ` +
		`exit 0`
	argv = append(argv, "-c", probe)
	out, err := exec.Command(argv[0], argv[1:]...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker run failed: %v\n%s", err, out)
	}
	s := string(out)
	for _, want := range []string{"marker.txt", "HOST_HIDDEN", "NET_BLOCKED", "IFACES=0", "ROOT_READONLY", "TMP_WRITABLE"} {
		if !strings.Contains(s, want) {
			t.Errorf("probe output lacks %q", want)
		}
	}
	for _, bad := range []string{"host-secret.txt", "HOST_VISIBLE", "NET_OK", "ROOT_WRITABLE"} {
		if strings.Contains(s, bad) {
			t.Errorf("probe output has %q", bad)
		}
	}
	if t.Failed() {
		t.Logf("probe output:\n%s", s)
	}
}
