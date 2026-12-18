package main

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Defaults and accepted ranges for the per-profile resource limits.
const (
	defaultIsolationCPU    = 2.0
	defaultIsolationMemMB  = 2048
	defaultIsolationPids   = 512
	minIsolationCPU        = 0.1
	maxIsolationCPU        = 64.0
	minIsolationMemMB      = 64
	maxIsolationMemMB      = 262144
	minIsolationPids       = 16
	maxIsolationPids       = 32768
	isolationDockerTimeout = 5 * time.Second
	isolationWorkspaceDir  = "/workspace"
)

// Conservative image reference: lowercase repo path, optional tag or digest.
// No registry with port, no leading dash (option injection).
var isolationImageRE = regexp.MustCompile(`^[a-z0-9][a-z0-9._/-]{0,127}(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[a-f0-9]{64})?$`)

var (
	isolationEnvNameRE  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	isolationNameCharRE = regexp.MustCompile(`[^a-zA-Z0-9_.-]`)
	isolationShellRE    = regexp.MustCompile(`^/[A-Za-z0-9/_.-]{1,64}$`)
	windowsDriveRE      = regexp.MustCompile(`^[A-Za-z]:[\\/]`)
)

// Env names that must never enter a container, whatever the caller asks.
var isolationDeniedEnv = map[string]bool{
	"CANVAS_HOOK_TOKEN":    true,
	"CANVAS_UI_TOKEN":      true,
	"CANVAS_GATEWAY_TOKEN": true,
	"CANVAS_HOOK_PORT":     true,
}

// Env names the engine itself sets that are safe to forward by name.
var isolationBaseEnv = []string{
	"TERM", "COLORTERM", "CANVAS_SESSION_ID", "CANVAS_ISOLATION_PROFILE", "CANVAS_GIT_GUARD",
}

// isolationErrorKind classifies refusals so callers (and tests) can tell them apart.
type isolationErrorKind string

const (
	isoErrMount       isolationErrorKind = "mount_refused"
	isoErrImage       isolationErrorKind = "image_invalid"
	isoErrLimits      isolationErrorKind = "limits_invalid"
	isoErrEnv         isolationErrorKind = "env_invalid"
	isoErrRuntime     isolationErrorKind = "runtime_unsupported"
	isoErrUnavailable isolationErrorKind = "docker_unavailable"
	isoErrImageAbsent isolationErrorKind = "image_absent"
	isoErrStart       isolationErrorKind = "start_failed"
)

// IsolationError is the typed error for every isolation refusal. It is also an
// *apiError (via Unwrap), so writeAPIError shows the message to the client.
type IsolationError struct {
	Kind isolationErrorKind
	Msg  string
	Err  error
}

func (e *IsolationError) Error() string { return e.Msg }
func (e *IsolationError) Unwrap() error {
	return &apiError{Code: codeInvalidInput, Message: e.Msg, Status: 400, Err: e.Err}
}

func isoErr(kind isolationErrorKind, format string, a ...any) *IsolationError {
	return &IsolationError{Kind: kind, Msg: fmt.Sprintf(format, a...)}
}

// isolatedRunRequest is everything buildIsolatedCommand needs besides the profile.
// Home, DataDir and GOOS default to the real values; tests override them.
type isolatedRunRequest struct {
	SessionID string
	Worktree  string
	Shell     string   // absolute path inside the container; default /bin/sh
	EnvNames  []string // names only; values come from the docker CLI process env
	Home      string
	DataDir   string
	GOOS      string
}

// isolationLimits returns the effective limits with defaults applied.
func (p IsolationProfile) isolationLimits() (cpu float64, memMB, pids int) {
	cpu, memMB, pids = p.CPULimit, p.MemoryLimitMB, p.PidsLimit
	if cpu == 0 {
		cpu = defaultIsolationCPU
	}
	if memMB == 0 {
		memMB = defaultIsolationMemMB
	}
	if pids == 0 {
		pids = defaultIsolationPids
	}
	return
}

// validateIsolationLimits checks ranges; zero means "use the default".
func validateIsolationLimits(cpu float64, memMB, pids int) error {
	if cpu != 0 && (cpu < minIsolationCPU || cpu > maxIsolationCPU || cpu != cpu) {
		return isoErr(isoErrLimits, "cpuLimit deve ficar entre %g e %g", minIsolationCPU, maxIsolationCPU)
	}
	if memMB != 0 && (memMB < minIsolationMemMB || memMB > maxIsolationMemMB) {
		return isoErr(isoErrLimits, "memoryLimitMB deve ficar entre %d e %d", minIsolationMemMB, maxIsolationMemMB)
	}
	if pids != 0 && (pids < minIsolationPids || pids > maxIsolationPids) {
		return isoErr(isoErrLimits, "pidsLimit deve ficar entre %d e %d", minIsolationPids, maxIsolationPids)
	}
	return nil
}

// containerNameFor returns the deterministic container name for a session.
func containerNameFor(sessionID string) string {
	s := isolationNameCharRE.ReplaceAllString(sessionID, "_")
	s = strings.TrimLeft(s, "_.-")
	if len(s) > 48 {
		s = s[:48]
	}
	if s == "" {
		s = "session"
	}
	return "canvas-" + s
}

// dockerMountPath validates the worktree and returns the host path in the form
// the docker CLI accepts (forward slashes with drive letter on Windows).
func dockerMountPath(worktree, home, dataDir, goos string) (string, error) {
	wt := strings.TrimSpace(worktree)
	if wt == "" {
		return "", isoErr(isoErrMount, "diretório de trabalho vazio: nada para montar")
	}
	if strings.ContainsAny(wt, "\x00\r\n") || strings.Contains(wt, ",") {
		return "", isoErr(isoErrMount, "caminho de montagem contém caracteres inválidos")
	}
	if strings.Contains(strings.ToLower(wt), "docker.sock") || strings.Contains(strings.ToLower(wt), "docker_engine") {
		return "", isoErr(isoErrMount, "montar o socket do Docker é proibido")
	}
	if goos == "windows" {
		return windowsMountPath(wt, home, dataDir)
	}
	if !strings.HasPrefix(wt, "/") {
		return "", isoErr(isoErrMount, "caminho de montagem deve ser absoluto")
	}
	if strings.Contains(wt, ":") {
		return "", isoErr(isoErrMount, "caminho de montagem não pode conter ':'")
	}
	for _, seg := range strings.Split(wt, "/") {
		if seg == ".." {
			return "", isoErr(isoErrMount, "caminho de montagem não pode conter '..'")
		}
	}
	// path, not filepath: this branch judges slash paths whatever the host OS.
	clean := path.Clean(wt)
	if clean == "/" {
		return "", isoErr(isoErrMount, "montar a raiz do disco é proibido")
	}
	if mountConflicts(clean, home, "/", false) || mountConflicts(clean, dataDir, "/", true) {
		return "", isoErr(isoErrMount, "o diretório de trabalho não pode ser a home, a pasta de dados do Canvas nem conter/estar dentro delas")
	}
	return clean, nil
}

// mountConflicts reports whether wt equals other or is an ancestor of it (so
// the mount would expose it); with inside=true, also when wt lies inside it.
// Empty other never matches.
func mountConflicts(wt, other, sep string, inside bool) bool {
	if other == "" {
		return false
	}
	o := strings.TrimRight(other, sep)
	w := strings.TrimRight(wt, sep)
	if o == "" || w == "" {
		return true // root
	}
	return w == o || strings.HasPrefix(o, w+sep) || (inside && strings.HasPrefix(w, o+sep))
}

// windowsMountPath is pure string logic so it can be tested on any OS.
func windowsMountPath(wt, home, dataDir string) (string, error) {
	if !windowsDriveRE.MatchString(wt) {
		return "", isoErr(isoErrMount, "caminho do Windows deve ser absoluto com letra de unidade (UNC e relativos são recusados)")
	}
	norm := strings.ReplaceAll(wt, `\`, "/")
	if strings.Contains(norm[2:], ":") {
		return "", isoErr(isoErrMount, "caminho de montagem não pode conter ':' além da unidade")
	}
	var parts []string
	for _, seg := range strings.Split(norm[3:], "/") {
		switch seg {
		case "", ".":
			continue
		case "..":
			return "", isoErr(isoErrMount, "caminho de montagem não pode conter '..'")
		}
		parts = append(parts, seg)
	}
	if len(parts) == 0 {
		return "", isoErr(isoErrMount, "montar a raiz do disco é proibido")
	}
	out := strings.ToUpper(norm[:1]) + ":/" + strings.Join(parts, "/")
	cmp := func(s string) string {
		s = strings.ReplaceAll(s, `\`, "/")
		if len(s) >= 2 && s[1] == ':' {
			s = strings.ToUpper(s[:1]) + s[1:]
		}
		return strings.ToLower(strings.TrimRight(s, "/"))
	}
	lo := cmp(out)
	for i, other := range []string{home, dataDir} {
		if other != "" && mountConflicts(lo, cmp(other), "/", i == 1) {
			return "", isoErr(isoErrMount, "o diretório de trabalho não pode ser a home, a pasta de dados do Canvas nem conter/estar dentro delas")
		}
	}
	return out, nil
}

// buildIsolatedCommand is pure: it returns the docker argv for a profile or a
// typed refusal. It never reads the environment values.
func buildIsolatedCommand(profile IsolationProfile, req isolatedRunRequest) ([]string, error) {
	if profile.Runtime != "docker" {
		return nil, isoErr(isoErrRuntime, "runtime %q não é aplicado pelo Canvas (apenas docker)", profile.Runtime)
	}
	image := strings.TrimSpace(profile.Image)
	if image == "" || !isolationImageRE.MatchString(image) {
		return nil, isoErr(isoErrImage, "imagem do perfil ausente ou inválida")
	}
	if err := validateIsolationLimits(profile.CPULimit, profile.MemoryLimitMB, profile.PidsLimit); err != nil {
		return nil, err
	}
	cpu, mem, pids := profile.isolationLimits()

	goos := req.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	mount, err := dockerMountPath(req.Worktree, req.Home, req.DataDir, goos)
	if err != nil {
		return nil, err
	}

	network := "none"
	switch profile.NetworkPolicy {
	case "host":
		network = "bridge" // never --network host
	case "loopback-only", "restricted", "":
	default:
		return nil, isoErr(isoErrRuntime, "política de rede %q desconhecida", profile.NetworkPolicy)
	}

	shell := req.Shell
	if shell == "" {
		shell = "/bin/sh"
	}
	if !isolationShellRE.MatchString(shell) || strings.Contains(shell, "..") {
		return nil, isoErr(isoErrRuntime, "shell do contêiner inválido")
	}

	argv := []string{
		"docker", "run", "--rm", "-it",
		"--name", containerNameFor(req.SessionID),
		"-v", mount + ":" + isolationWorkspaceDir,
		"-w", isolationWorkspaceDir,
		"--network", network,
		"--cpus", strconv.FormatFloat(cpu, 'f', -1, 64),
		"--memory", strconv.Itoa(mem) + "m",
		"--pids-limit", strconv.Itoa(pids),
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges",
	}
	if profile.ReadOnlyRoot {
		argv = append(argv, "--read-only", "--tmpfs", "/tmp")
	}
	seen := map[string]bool{}
	for _, n := range req.EnvNames {
		if !isolationEnvNameRE.MatchString(n) {
			return nil, isoErr(isoErrEnv, "nome de variável inválido (só o nome é aceito, nunca NOME=valor)")
		}
		if isolationDeniedEnv[strings.ToUpper(n)] {
			continue // tokens of the engine never cross into the container
		}
		if seen[n] {
			continue
		}
		seen[n] = true
		argv = append(argv, "-e", n)
	}
	argv = append(argv, image, shell)
	return argv, nil
}

// isolatedCommandLine joins argv into the single string StartConPTY takes
// (the same PTY path as every other session).
func isolatedCommandLine(argv []string, goos string) (string, error) {
	out := make([]string, len(argv))
	for i, a := range argv {
		if a == "" || strings.ContainsAny(a, " \t\"") {
			if goos != "windows" {
				return "", isoErr(isoErrMount, "caminho com espaço não é suportado fora do Windows")
			}
			a = `"` + strings.ReplaceAll(a, `"`, `\"`) + `"`
		}
		out[i] = a
	}
	return strings.Join(out, " "), nil
}

// isolatedLaunch is the plan returned for an isolated session.
type isolatedLaunch struct {
	container string
}

func (l *isolatedLaunch) name() string {
	if l == nil {
		return ""
	}
	return l.container
}

// wrapStartErr turns a PTY start failure into a visible typed error. Nil-safe:
// a nil launch means the session is not isolated and err passes through.
func (l *isolatedLaunch) wrapStartErr(err error) error {
	if l == nil || err == nil {
		return err
	}
	return &IsolationError{Kind: isoErrStart, Msg: "o Docker não iniciou; a sessão NÃO foi aberta no host: " + truncateRunes(err.Error(), 160), Err: err}
}

// applyIsolation is the single hook called by SpawnOrAttachWithOptions. For a
// non-docker profile it returns its inputs untouched. For docker it checks the
// CLI and image, then rewrites the command line and environment. It never falls
// back to the host: any failure is returned as a typed error.
func applyIsolation(prof *IsolationProfile, sessionID, cwd string, env []string, vaultEnv map[string]string) (cmdLine string, launch *isolatedLaunch, err error) {
	if prof == nil || prof.Runtime != "docker" {
		return "", nil, nil
	}
	dockerBin, lerr := exec.LookPath("docker")
	if lerr != nil {
		return "", nil, isoErr(isoErrUnavailable, "docker não encontrado no PATH: instale o Docker ou use outro perfil (a sessão não roda no host)")
	}
	names := append([]string(nil), isolationBaseEnv...)
	keys := make([]string, 0, len(vaultEnv))
	for k := range vaultEnv {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	names = append(names, keys...)

	home, _ := os.UserHomeDir()
	dataDir, _ := resolveDataDir()
	// Docker mounts what the path points at: judge the real directory, so a
	// link to the home or to the disk root cannot slip past the refusals.
	realCwd, serr := filepath.EvalSymlinks(cwd)
	if serr != nil {
		return "", nil, isoErr(isoErrMount, "diretório de trabalho inacessível: a sessão isolada não foi aberta")
	}
	cwd = realCwd
	argv, berr := buildIsolatedCommand(*prof, isolatedRunRequest{
		SessionID: sessionID, Worktree: cwd, EnvNames: names, Home: home, DataDir: dataDir,
	})
	if berr != nil {
		return "", nil, berr
	}
	if cerr := checkDockerImage(dockerBin, env, prof.Image); cerr != nil {
		return "", nil, cerr
	}
	name := containerNameFor(sessionID)
	// A previous incarnation of this session may still hold the name.
	runDockerQuiet(dockerBin, env, "rm", "-f", name)
	argv[0] = dockerBin
	line, lerr2 := isolatedCommandLine(argv, runtime.GOOS)
	if lerr2 != nil {
		return "", nil, lerr2
	}
	return line, &isolatedLaunch{container: name}, nil
}

func runDockerQuiet(bin string, env []string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), isolationDockerTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = env
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	return buf.String(), err
}

// checkDockerImage never pulls: a missing image is an actionable error.
func checkDockerImage(bin string, env []string, image string) error {
	out, err := runDockerQuiet(bin, env, "image", "inspect", "--format", "{{.Id}}", image)
	if err == nil {
		return nil
	}
	low := strings.ToLower(out)
	if strings.Contains(low, "no such image") || strings.Contains(low, "no such object") {
		return isoErr(isoErrImageAbsent, "imagem %q ausente: rode `docker pull %s` e tente de novo", image, image)
	}
	return isoErr(isoErrUnavailable, "docker indisponível (o daemon está rodando?): %s", truncateRunes(strings.TrimSpace(out), 160))
}

// killIsolatedContainer is best effort: it never blocks past the timeout.
func killIsolatedContainer(name string) {
	if name == "" {
		return
	}
	bin, err := exec.LookPath("docker")
	if err != nil {
		return
	}
	if _, kerr := runDockerQuiet(bin, os.Environ(), "kill", name); kerr != nil {
		slog.Debug("docker kill failed (container may already be gone)", "container", name, "err", kerr)
	}
}

// isolationDeclaredOnlyWarning explains runtimes the engine does not enforce.
func isolationDeclaredOnlyWarning(prof IsolationProfile) string {
	switch prof.Runtime {
	case "docker", "worktree-local", "host-direct", "":
		return ""
	}
	return "Runtime " + prof.Runtime + " apenas declarado: a sessão roda no host sem esse isolamento"
}
