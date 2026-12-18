package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	worktreeHookOutputLimitBytes = 10 * 1024 * 1024
	defaultWorktreeHookTimeout   = 120 * time.Second
	maxEnvCopyFileBytes          = 1024 * 1024
)

var safeLocalEnvFileNames = []string{
	".env",
	".env.local",
	".env.development",
	".env.development.local",
	".env.test",
	".env.test.local",
	".npmrc",
	".nvmrc",
}

var validBranchRegex = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$`)

type ShellInfo struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Available bool   `json:"available"`
}

type ToolInfo struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Command   string `json:"command"`
	Available bool   `json:"available"`
}

type SystemInfo struct {
	OS         string      `json:"os"`
	Arch       string      `json:"arch"`
	GoVersion  string      `json:"goVersion"`
	CPUs       int         `json:"cpus"`
	DefaultCwd string      `json:"defaultCwd"`
	Shells     []ShellInfo `json:"shells"`
	Tools      []ToolInfo  `json:"tools"`
	StartedAt  int64       `json:"startedAt"`
}

type WorktreeCreateOptions struct {
	CopyEnvFiles bool   `json:"copyEnvFiles"`
	RunSetupHook bool   `json:"runSetupHook"`
	SetupCommand string `json:"setupCommand,omitempty"`
	TimeoutSec   int    `json:"timeoutSec,omitempty"`
}

type WorktreeSetupResult struct {
	CopiedFiles []string `json:"copiedFiles,omitempty"`
	HookRan     bool     `json:"hookRan"`
	HookScript  string   `json:"hookScript,omitempty"`
	HookSuccess bool     `json:"hookSuccess"`
	HookOutput  string   `json:"hookOutput,omitempty"`
	HookError   string   `json:"hookError,omitempty"`
}

type GitWorktreeInfo struct {
	Path   string               `json:"path"`
	Head   string               `json:"head"`
	Branch string               `json:"branch"`
	Bare   bool                 `json:"bare"`
	Setup  *WorktreeSetupResult `json:"setup,omitempty"`
}

type GitRepoStatus struct {
	Path          string            `json:"path"`
	IsGitRepo     bool              `json:"isGitRepo"`
	Branch        string            `json:"branch"`
	DirtyFiles    int               `json:"dirtyFiles"`
	Worktrees     []GitWorktreeInfo `json:"worktrees"`
	HasSetupHook  bool              `json:"hasSetupHook"`
	SetupHookPath string            `json:"setupHookPath,omitempty"`
	LocalEnvFiles []string          `json:"localEnvFiles,omitempty"`
}

type DirEntryItem struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	IsGitRepo bool   `json:"isGitRepo"`
}

type BrowseResponse struct {
	CurrentPath string         `json:"currentPath"`
	ParentPath  string         `json:"parentPath"`
	Drives      []string       `json:"drives"`
	Directories []DirEntryItem `json:"directories"`
	IsGitRepo   bool           `json:"isGitRepo"`
}

var serverStartedAt = time.Now().UnixMilli()

func DetectSystemInfo(defaultCwd string) SystemInfo {
	hasCmd := func(bin string) bool {
		if _, ok := LookPathRefreshed(bin); ok {
			return true
		}
		_, err := exec.LookPath(bin)
		return err == nil
	}

	shells := []ShellInfo{
		{ID: "powershell", Label: "Windows PowerShell", Available: hasCmd("powershell.exe")},
		{ID: "pwsh", Label: "PowerShell 7 (pwsh)", Available: hasCmd("pwsh.exe")},
		{ID: "wsl", Label: "WSL2 (Ubuntu Linux)", Available: hasCmd("wsl.exe")},
		{ID: "cmd", Label: "Command Prompt (CMD)", Available: hasCmd("cmd.exe")},
		{ID: "bash", Label: "Git Bash", Available: hasCmd("bash.exe")},
	}

	tools := []ToolInfo{
		{ID: "claude", Label: "Claude Code", Command: "claude", Available: hasCmd("claude")},
		{ID: "gemini", Label: "Gemini CLI", Command: "gemini", Available: hasCmd("gemini")},
		{ID: "codex", Label: "Codex CLI", Command: "codex", Available: hasCmd("codex")},
		{ID: "gh", Label: "GitHub CLI", Command: "gh status", Available: hasCmd("gh")},
		{ID: "git", Label: "Git Status", Command: "git status -sb", Available: hasCmd("git")},
	}

	return SystemInfo{
		OS:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		GoVersion:  runtime.Version(),
		CPUs:       runtime.NumCPU(),
		DefaultCwd: defaultCwd,
		Shells:     shells,
		Tools:      tools,
		StartedAt:  serverStartedAt,
	}
}

func runGitSafe(cwd string, args ...string) (string, error) {
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		return "", fmt.Errorf("invalid directory: %s", cwd)
	}
	cmd := exec.Command("git", args...)
	cmd.Dir = cwd
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", errors.New(msg)
	}
	return stdout.String(), nil
}

func parsePorcelainWorktrees(output string) []GitWorktreeInfo {
	var list []GitWorktreeInfo
	blocks := strings.Split(strings.TrimSpace(output), "\n\n")
	for _, block := range blocks {
		if strings.TrimSpace(block) == "" {
			continue
		}
		var item GitWorktreeInfo
		for _, line := range strings.Split(block, "\n") {
			line = strings.TrimSpace(line)
			switch {
			case strings.HasPrefix(line, "worktree "):
				item.Path = filepath.FromSlash(strings.TrimSpace(strings.TrimPrefix(line, "worktree ")))
			case strings.HasPrefix(line, "HEAD "):
				h := strings.TrimSpace(strings.TrimPrefix(line, "HEAD "))
				if len(h) > 8 {
					h = h[:8]
				}
				item.Head = h
			case strings.HasPrefix(line, "branch "):
				b := strings.TrimSpace(strings.TrimPrefix(line, "branch "))
				item.Branch = strings.TrimPrefix(b, "refs/heads/")
			case line == "bare":
				item.Bare = true
			}
		}
		if item.Path != "" {
			if item.Branch == "" {
				item.Branch = "detached"
			}
			list = append(list, item)
		}
	}
	return list
}

func inspectGitRepoUncached(dir string) GitRepoStatus {
	cleanDir := filepath.Clean(dir)
	res := GitRepoStatus{
		Path:      cleanDir,
		Worktrees: []GitWorktreeInfo{},
	}

	branchOut, err := runGitSafe(cleanDir, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return res
	}
	res.IsGitRepo = true
	res.Branch = strings.TrimSpace(branchOut)

	if statusOut, err := runGitSafe(cleanDir, "status", "--porcelain"); err == nil {
		lines := strings.Split(strings.TrimSpace(statusOut), "\n")
		if len(lines) == 1 && lines[0] == "" {
			res.DirtyFiles = 0
		} else {
			res.DirtyFiles = len(lines)
		}
	}

	if wtOut, err := runGitSafe(cleanDir, "worktree", "list", "--porcelain"); err == nil {
		res.Worktrees = parsePorcelainWorktrees(wtOut)
	}
	if hookPath := detectWorktreeSetupScript(cleanDir); hookPath != "" {
		res.HasSetupHook = true
		res.SetupHookPath = hookPath
	}
	res.LocalEnvFiles = detectSafeLocalEnvFiles(cleanDir)
	return res
}

type limitedOutputBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func newLimitedOutputBuffer(limit int) *limitedOutputBuffer {
	return &limitedOutputBuffer{limit: limit}
}

func (b *limitedOutputBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	origLen := len(p)
	remaining := b.limit - b.buf.Len()
	if remaining <= 0 {
		b.truncated = true
		return origLen, nil
	}
	if len(p) > remaining {
		_, _ = b.buf.Write(p[:remaining])
		b.truncated = true
		return origLen, nil
	}
	_, _ = b.buf.Write(p)
	return origLen, nil
}

func (b *limitedOutputBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	text := strings.TrimSpace(b.buf.String())
	if b.truncated {
		return fmt.Sprintf("%s\n[output truncated at %d bytes]", text, b.limit)
	}
	return text
}

func detectWorktreeSetupScript(repoDir string) string {
	candidate := filepath.Join(repoDir, ".canvas-infinity", "setup.ps1")
	if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
		return candidate
	}
	return ""
}

func detectSafeLocalEnvFiles(repoDir string) []string {
	var found []string
	for _, name := range safeLocalEnvFileNames {
		full := filepath.Join(repoDir, name)
		st, err := os.Lstat(full)
		if err != nil || st.IsDir() || (st.Mode()&os.ModeSymlink) != 0 {
			continue
		}
		if st.Size() > maxEnvCopyFileBytes {
			continue
		}
		found = append(found, name)
	}
	return found
}

func copySafeLocalEnvFiles(repoDir, targetDir string) []string {
	var copied []string
	for _, name := range detectSafeLocalEnvFiles(repoDir) {
		srcPath := filepath.Join(repoDir, name)
		dstPath := filepath.Join(targetDir, name)
		if _, err := os.Stat(dstPath); err == nil {
			continue // never overwrite tracked or existing file
		}
		src, err := os.Open(srcPath)
		if err != nil {
			continue
		}
		dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
		if err != nil {
			_ = src.Close()
			continue
		}
		_, copyErr := io.Copy(dst, io.LimitReader(src, maxEnvCopyFileBytes+1))
		_ = src.Close()
		closeErr := dst.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(dstPath)
			continue
		}
		copied = append(copied, name)
	}
	return copied
}

func runWorktreeSetupHook(repoDir, targetDir string, opts WorktreeCreateOptions) (ran bool, script string, success bool, output string, errMsg string) {
	customCmd := strings.TrimSpace(opts.SetupCommand)
	scriptPath := ""
	if customCmd == "" {
		if p := detectWorktreeSetupScript(targetDir); p != "" {
			scriptPath = p
		} else if p := detectWorktreeSetupScript(repoDir); p != "" {
			scriptPath = p
		}
	}

	if customCmd == "" && scriptPath == "" {
		return false, "", true, "", ""
	}

	timeout := defaultWorktreeHookTimeout
	if opts.TimeoutSec > 0 {
		timeout = time.Duration(opts.TimeoutSec) * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	var cmd *exec.Cmd
	if customCmd != "" {
		script = customCmd
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", customCmd)
	} else {
		script = scriptPath
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-File", scriptPath)
	}

	cmd.Dir = targetDir
	cmd.Env = BuildRefreshedEnv(
		os.Environ(),
		"CANVAS_ROOT_REPO="+repoDir,
		"CANVAS_WORKTREE_PATH="+targetDir,
	)

	sink := newLimitedOutputBuffer(worktreeHookOutputLimitBytes)
	cmd.Stdout = sink
	cmd.Stderr = sink

	err := cmd.Run()
	outText := sink.String()
	// Cap returned response snippet to 8KB while still bounding process memory at 10MB
	if len(outText) > 8192 {
		outText = outText[:8192] + "\n...[preview clipped]"
	}

	if ctx.Err() == context.DeadlineExceeded {
		return true, script, false, outText, fmt.Sprintf("Setup hook timed out after %v", timeout)
	}
	if err != nil {
		return true, script, false, outText, err.Error()
	}
	return true, script, true, outText, ""
}

func CreateGitWorktree(repoPath, branchName string) (GitWorktreeInfo, error) {
	return CreateGitWorktreeWithOptions(repoPath, branchName, WorktreeCreateOptions{})
}

func CreateGitWorktreeWithOptions(repoPath, branchName string, opts WorktreeCreateOptions) (GitWorktreeInfo, error) {
	defer invalidateGitStatusCache()
	cleanRepo := filepath.Clean(repoPath)
	branchName = strings.TrimSpace(branchName)
	if !validBranchRegex.MatchString(branchName) || strings.Contains(branchName, "..") {
		return GitWorktreeInfo{}, errors.New("invalid branch name: use letters, numbers, '.', '_', '-', or '/'")
	}

	safeSlug := strings.NewReplacer("/", "-", "\\", "-", ".", "-").Replace(branchName)
	repoBase := filepath.Base(cleanRepo)
	worktreesRoot := filepath.Join(filepath.Dir(cleanRepo), repoBase+"-worktrees")
	if err := os.MkdirAll(worktreesRoot, 0755); err != nil {
		return GitWorktreeInfo{}, fmt.Errorf("create worktrees directory: %w", err)
	}

	targetPath := filepath.Join(worktreesRoot, safeSlug)
	alreadyExisted := false
	if _, err := os.Stat(targetPath); err == nil {
		alreadyExisted = true
	}

	if !alreadyExisted {
		// Check if branch already exists locally
		if _, err := runGitSafe(cleanRepo, "show-ref", "--verify", "--quiet", "refs/heads/"+branchName); err == nil {
			if _, err := runGitSafe(cleanRepo, "worktree", "add", "--", targetPath, branchName); err != nil {
				return GitWorktreeInfo{}, err
			}
		} else {
			if _, err := runGitSafe(cleanRepo, "worktree", "add", "-b", branchName, "--", targetPath); err != nil {
				return GitWorktreeInfo{}, err
			}
		}
	}

	var setupRes *WorktreeSetupResult
	if opts.CopyEnvFiles || opts.RunSetupHook || strings.TrimSpace(opts.SetupCommand) != "" {
		setupRes = &WorktreeSetupResult{}
		if opts.CopyEnvFiles {
			setupRes.CopiedFiles = copySafeLocalEnvFiles(cleanRepo, targetPath)
		}
		if opts.RunSetupHook || strings.TrimSpace(opts.SetupCommand) != "" {
			ran, script, ok, out, errMsg := runWorktreeSetupHook(cleanRepo, targetPath, opts)
			setupRes.HookRan = ran
			setupRes.HookScript = script
			setupRes.HookSuccess = ok
			setupRes.HookOutput = out
			setupRes.HookError = errMsg
		}
	}

	return GitWorktreeInfo{
		Path:   targetPath,
		Branch: branchName,
		Setup:  setupRes,
	}, nil
}

func RemoveGitWorktree(repoPath, targetPath string) error {
	defer invalidateGitStatusCache()
	cleanRepo := filepath.Clean(repoPath)
	cleanTarget := filepath.Clean(targetPath)
	if cleanRepo == cleanTarget {
		return errors.New("cannot remove main repository working tree")
	}
	_, err := runGitSafe(cleanRepo, "worktree", "remove", "--force", "--", cleanTarget)
	return err
}

func listWindowsDrives() []string {
	var drives []string
	for c := 'A'; c <= 'Z'; c++ {
		d := fmt.Sprintf("%c:\\", c)
		if st, err := os.Stat(d); err == nil && st.IsDir() {
			drives = append(drives, d)
		}
	}
	return drives
}

func BrowseDirectory(requested string, fallback string) (BrowseResponse, error) {
	target := strings.TrimSpace(requested)
	if target == "" {
		target = fallback
	}
	cleanTarget := filepath.Clean(target)
	st, err := os.Stat(cleanTarget)
	if err != nil || !st.IsDir() {
		cleanTarget = filepath.Clean(fallback)
	}

	entries, err := os.ReadDir(cleanTarget)
	if err != nil {
		return BrowseResponse{}, err
	}

	dirs := make([]DirEntryItem, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasPrefix(name, ".") && name != ".github" {
			continue
		}
		if name == "node_modules" {
			continue
		}
		full := filepath.Join(cleanTarget, name)
		_, gitErr := os.Stat(filepath.Join(full, ".git"))
		dirs = append(dirs, DirEntryItem{
			Name:      name,
			Path:      full,
			IsGitRepo: gitErr == nil,
		})
	}

	sort.Slice(dirs, func(i, j int) bool {
		if dirs[i].IsGitRepo != dirs[j].IsGitRepo {
			return dirs[i].IsGitRepo
		}
		return strings.ToLower(dirs[i].Name) < strings.ToLower(dirs[j].Name)
	})

	parent := filepath.Dir(cleanTarget)
	if parent == cleanTarget {
		parent = ""
	}
	_, currentIsGit := os.Stat(filepath.Join(cleanTarget, ".git"))

	return BrowseResponse{
		CurrentPath: cleanTarget,
		ParentPath:  parent,
		Drives:      listWindowsDrives(),
		Directories: dirs,
		IsGitRepo:   currentIsGit == nil,
	}, nil
}

// Persistent workspace state store
type StateStore struct {
	mu       sync.Mutex
	filePath string
}

func NewStateStore(rootDir string) *StateStore {
	return &StateStore{
		filePath: filepath.Join(rootDir, ".canvas-infinity-boards.json"),
	}
}

func (s *StateStore) Load() json.RawMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, quarantined, err := readOrQuarantine(s.filePath)
	if err != nil || quarantined != "" {
		return nil
	}
	return json.RawMessage(data)
}

func (s *StateStore) Save(raw json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !json.Valid(raw) {
		return errors.New("invalid JSON payload")
	}
	return writeDurable(s.filePath, raw)
}
