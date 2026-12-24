package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const sessionLedgerFilename = ".canvas-infinity-sessions.json"

type SessionCheckpoint struct {
	ID        string   `json:"id"`
	Label     string   `json:"label"`
	Summary   string   `json:"summary"`
	GitBranch string   `json:"gitBranch,omitempty"`
	GitHead   string   `json:"gitHead,omitempty"`
	LastLines []string `json:"lastLines,omitempty"`
	CreatedAt int64    `json:"createdAt"`
}

type SessionRecord struct {
	ID                     string              `json:"id"`
	SourceSessionID        string              `json:"sourceSessionId,omitempty"`
	ParentID               string              `json:"parentId,omitempty"`
	ForkedFromCheckpointID string              `json:"forkedFromCheckpointId,omitempty"`
	Title                  string              `json:"title"`
	Kind                   string              `json:"kind"` // "pty" | "acp"
	Cwd                    string              `json:"cwd"`
	Branch                 string              `json:"branch,omitempty"`
	IsolationProfileID     string              `json:"isolationProfileId,omitempty"`
	LLMRoute               string              `json:"llmRoute,omitempty"`
	HandoffPrompt          string              `json:"handoffPrompt,omitempty"`
	Checkpoints            []SessionCheckpoint `json:"checkpoints"`
	CreatedAt              int64               `json:"createdAt"`
	UpdatedAt              int64               `json:"updatedAt"`
}

type CheckpointRequest struct {
	RecordID           string   `json:"recordId,omitempty"`
	SourceSessionID    string   `json:"sourceSessionId,omitempty"`
	Title              string   `json:"title,omitempty"`
	Kind               string   `json:"kind,omitempty"`
	Cwd                string   `json:"cwd,omitempty"`
	Label              string   `json:"label"`
	Summary            string   `json:"summary,omitempty"`
	LastLines          []string `json:"lastLines,omitempty"`
	IsolationProfileID string   `json:"isolationProfileId,omitempty"`
	LLMRoute           string   `json:"llmRoute,omitempty"`
}

type ForkSessionRequest struct {
	CheckpointID   string `json:"checkpointId,omitempty"`
	Title          string `json:"title,omitempty"`
	CreateWorktree bool   `json:"createWorktree"`
	BranchName     string `json:"branchName,omitempty"`
}

type SessionLedgerStore struct {
	mu       sync.Mutex
	filePath string
	records  []SessionRecord
}

func NewSessionLedgerStore(rootDir string) *SessionLedgerStore {
	s := &SessionLedgerStore{
		filePath: filepath.Join(filepath.Clean(rootDir), sessionLedgerFilename),
		records:  []SessionRecord{},
	}
	s.loadLocked()
	return s
}

func (s *SessionLedgerStore) loadLocked() {
	raw, _, err := readOrQuarantine(s.filePath)
	if err != nil || raw == nil {
		return
	}
	var loaded []SessionRecord
	if err := json.Unmarshal(raw, &loaded); err != nil {
		_, _ = quarantineFile(s.filePath)
		return
	}
	s.records = loaded
}

func (s *SessionLedgerStore) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.filePath), 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(s.records, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeDurable(s.filePath, data)
}

func randomLedgerID(prefix string) string {
	buf := make([]byte, 4)
	_, _ = rand.Read(buf)
	return prefix + "_" + hex.EncodeToString(buf)
}

func readGitHeadShort(cwd string) string {
	cmd := exec.Command("git", "-C", cwd, "rev-parse", "--short", "HEAD")
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (s *SessionLedgerStore) ListRecords() []SessionRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]SessionRecord, len(s.records))
	copy(out, s.records)
	return out
}

func (s *SessionLedgerStore) CreateCheckpoint(
	req CheckpointRequest,
	liveSnap *SessionSnapshot,
	gitStatus GitRepoStatus,
) (SessionRecord, SessionCheckpoint, error) {
	now := time.Now().UnixMilli()
	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" && liveSnap != nil {
		cwd = liveSnap.Cwd
	}
	title := strings.TrimSpace(req.Title)
	if title == "" && liveSnap != nil {
		title = liveSnap.Title
	}
	if title == "" {
		title = "Agent Session"
	}
	kind := strings.TrimSpace(req.Kind)
	if kind == "" {
		kind = "pty"
	}
	label := strings.TrimSpace(req.Label)
	if label == "" {
		label = "Checkpoint " + time.UnixMilli(now).Format("15:04:05")
	}

	lines := append([]string(nil), req.LastLines...)
	if len(lines) == 0 && liveSnap != nil && len(liveSnap.LastLines) > 0 {
		lines = append(lines, liveSnap.LastLines...)
	}
	if len(lines) > 12 {
		lines = append([]string(nil), lines[len(lines)-12:]...)
	}

	summary := strings.TrimSpace(req.Summary)
	if summary == "" && liveSnap != nil {
		summary = liveSnap.StateReason
	}
	if summary == "" && len(lines) > 0 {
		summary = lines[len(lines)-1]
	}

	gitBranch := gitStatus.Branch
	gitHead := ""
	if gitStatus.IsGitRepo && cwd != "" {
		gitHead = readGitHeadShort(cwd)
	}

	cp := SessionCheckpoint{
		ID:        randomLedgerID("cp"),
		Label:     label,
		Summary:   summary,
		GitBranch: gitBranch,
		GitHead:   gitHead,
		LastLines: lines,
		CreatedAt: now,
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	targetIdx := -1
	for i := range s.records {
		if (req.RecordID != "" && s.records[i].ID == req.RecordID) ||
			(req.SourceSessionID != "" && s.records[i].SourceSessionID == req.SourceSessionID) {
			targetIdx = i
			break
		}
	}

	if targetIdx >= 0 {
		rec := &s.records[targetIdx]
		rec.UpdatedAt = now
		if gitBranch != "" {
			rec.Branch = gitBranch
		}
		if req.IsolationProfileID != "" {
			rec.IsolationProfileID = req.IsolationProfileID
		}
		if req.LLMRoute != "" {
			rec.LLMRoute = req.LLMRoute
		}
		rec.Checkpoints = append(rec.Checkpoints, cp)
		if len(rec.Checkpoints) > 25 {
			rec.Checkpoints = append([]SessionCheckpoint(nil), rec.Checkpoints[len(rec.Checkpoints)-25:]...)
		}
		if err := s.saveLocked(); err != nil {
			return SessionRecord{}, SessionCheckpoint{}, err
		}
		return *rec, cp, nil
	}

	isoID := strings.TrimSpace(req.IsolationProfileID)
	route := strings.TrimSpace(req.LLMRoute)
	if liveSnap != nil {
		if isoID == "" {
			isoID = liveSnap.IsolationProfileID
		}
		if route == "" {
			route = liveSnap.LLMRoute
		}
	}

	newRec := SessionRecord{
		ID:                 randomLedgerID("sess"),
		SourceSessionID:    req.SourceSessionID,
		Title:              title,
		Kind:               kind,
		Cwd:                cwd,
		Branch:             gitBranch,
		IsolationProfileID: isoID,
		LLMRoute:           route,
		Checkpoints:        []SessionCheckpoint{cp},
		CreatedAt:          now,
		UpdatedAt:          now,
	}
	s.records = append([]SessionRecord{newRec}, s.records...)
	if len(s.records) > 100 {
		s.records = append([]SessionRecord(nil), s.records[:100]...)
	}
	if err := s.saveLocked(); err != nil {
		return SessionRecord{}, SessionCheckpoint{}, err
	}
	return newRec, cp, nil
}

var errSessionRecordNotFound = errors.New("session record not found")

func (s *SessionLedgerStore) ForkFromSession(
	rootDir string,
	recordID string,
	req ForkSessionRequest,
) (SessionRecord, error) {
	s.mu.Lock()
	var parent *SessionRecord
	for i := range s.records {
		if s.records[i].ID == recordID {
			cp := s.records[i]
			parent = &cp
			break
		}
	}
	s.mu.Unlock()

	if parent == nil {
		return SessionRecord{}, fmt.Errorf("parent %w", errSessionRecordNotFound)
	}

	var chosenCP *SessionCheckpoint
	if len(parent.Checkpoints) > 0 {
		if strings.TrimSpace(req.CheckpointID) != "" {
			for i := range parent.Checkpoints {
				if parent.Checkpoints[i].ID == req.CheckpointID {
					c := parent.Checkpoints[i]
					chosenCP = &c
					break
				}
			}
		}
		if chosenCP == nil {
			c := parent.Checkpoints[len(parent.Checkpoints)-1]
			chosenCP = &c
		}
	}

	targetCwd := parent.Cwd
	if targetCwd == "" {
		targetCwd = rootDir
	}
	targetBranch := parent.Branch
	if req.CreateWorktree {
		branchName := strings.TrimSpace(req.BranchName)
		if branchName == "" {
			branchName = fmt.Sprintf("fork/%s-%s", strings.ReplaceAll(parent.ID, "sess_", ""), time.Now().Format("150405"))
		}
		wt, err := CreateGitWorktreeWithOptions(rootDir, branchName, WorktreeCreateOptions{
			CopyEnvFiles: true,
			RunSetupHook: false,
		})
		if err != nil {
			return SessionRecord{}, fmt.Errorf("fork worktree failed: %w", err)
		}
		targetCwd = wt.Path
		targetBranch = wt.Branch
	}

	now := time.Now().UnixMilli()
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "Fork · " + parent.Title
	}
	cpID := ""
	var handoffParts []string
	handoffParts = append(handoffParts, fmt.Sprintf("Forked from session %q (%s).", parent.Title, parent.ID))
	if chosenCP != nil {
		cpID = chosenCP.ID
		handoffParts = append(handoffParts, fmt.Sprintf("Checkpoint: %s (%s @ %s).", chosenCP.Label, chosenCP.GitBranch, chosenCP.GitHead))
		if chosenCP.Summary != "" {
			handoffParts = append(handoffParts, "State summary: "+chosenCP.Summary)
		}
		if len(chosenCP.LastLines) > 0 {
			tail := chosenCP.LastLines
			if len(tail) > 5 {
				tail = tail[len(tail)-5:]
			}
			handoffParts = append(handoffParts, "Recent output:\n"+strings.Join(tail, "\n"))
		}
	}

	child := SessionRecord{
		ID:                     randomLedgerID("sess"),
		ParentID:               parent.ID,
		ForkedFromCheckpointID: cpID,
		Title:                  title,
		Kind:                   parent.Kind,
		Cwd:                    targetCwd,
		Branch:                 targetBranch,
		IsolationProfileID:     parent.IsolationProfileID,
		LLMRoute:               parent.LLMRoute,
		HandoffPrompt:          strings.Join(handoffParts, "\n"),
		Checkpoints:            []SessionCheckpoint{},
		CreatedAt:              now,
		UpdatedAt:              now,
	}

	s.mu.Lock()
	s.records = append([]SessionRecord{child}, s.records...)
	if len(s.records) > 100 {
		s.records = append([]SessionRecord(nil), s.records[:100]...)
	}
	err := s.saveLocked()
	s.mu.Unlock()
	if err != nil {
		return SessionRecord{}, err
	}
	return child, nil
}

func (s *SessionLedgerStore) DeleteRecord(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]SessionRecord, 0, len(s.records))
	found := false
	for _, r := range s.records {
		if r.ID == id {
			found = true
			continue
		}
		next = append(next, r)
	}
	if !found {
		return errSessionRecordNotFound
	}
	s.records = next
	return s.saveLocked()
}
