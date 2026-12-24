package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const maxWorkspaceFileBytes = 512 * 1024

type WorkspaceFilePayload struct {
	Path         string `json:"path"`
	RelativePath string `json:"relativePath"`
	Content      string `json:"content"`
	Size         int    `json:"size"`
	UpdatedAt    int64  `json:"updatedAt"`
}

func isProtectedWorkspacePath(relSlash string) bool {
	parts := strings.Split(strings.ToLower(relSlash), "/")
	for _, seg := range parts {
		if seg == ".git" {
			return true
		}
		// App-owned state files (LLM keys, vault token, sessions, ...) at any depth.
		if strings.HasPrefix(seg, ".canvas-infinity-") {
			return true
		}
	}
	base := parts[len(parts)-1]
	if base == ".env" || strings.HasPrefix(base, ".env.") || base == ".npmrc" {
		return true
	}
	return false
}

func resolveSafeWorkspaceFilePath(rootDir, requested string) (string, string, error) {
	trimmed := strings.TrimSpace(requested)
	if trimmed == "" {
		return "", "", errors.New("file path is required")
	}
	absRoot, err := filepath.Abs(filepath.Clean(rootDir))
	if err != nil {
		return "", "", fmt.Errorf("invalid workspace root: %w", err)
	}
	evalRoot := absRoot
	if resolved, err := filepath.EvalSymlinks(absRoot); err == nil {
		evalRoot = resolved
	}

	var candidate string
	if filepath.IsAbs(trimmed) {
		candidate = filepath.Clean(trimmed)
	} else {
		candidate = filepath.Join(absRoot, trimmed)
	}
	absTarget, err := filepath.Abs(candidate)
	if err != nil {
		return "", "", fmt.Errorf("invalid file path: %w", err)
	}

	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", "", errors.New("access denied: path must stay inside workspace")
	}

	relSlash := filepath.ToSlash(rel)
	if isProtectedWorkspacePath(relSlash) {
		return "", "", errors.New("access denied: protected workspace config or secret file")
	}

	// Ensure symlinks on the target or nearest existing ancestor cannot escape rootDir.
	checkPath := absTarget
	for {
		if _, statErr := os.Lstat(checkPath); statErr == nil {
			if evalCheck, evalErr := filepath.EvalSymlinks(checkPath); evalErr == nil {
				evalRel, relErr := filepath.Rel(evalRoot, evalCheck)
				if relErr != nil || evalRel == ".." || strings.HasPrefix(evalRel, ".."+string(filepath.Separator)) || filepath.IsAbs(evalRel) {
					return "", "", errors.New("access denied: symlink escapes workspace")
				}
			}
			break
		}
		parent := filepath.Dir(checkPath)
		if parent == checkPath {
			break
		}
		checkPath = parent
	}

	return absTarget, relSlash, nil
}

func ReadWorkspaceFile(rootDir, requested string) (WorkspaceFilePayload, error) {
	absPath, relSlash, err := resolveSafeWorkspaceFilePath(rootDir, requested)
	if err != nil {
		return WorkspaceFilePayload{}, err
	}
	info, err := os.Stat(absPath)
	if err != nil {
		return WorkspaceFilePayload{}, err
	}
	if info.IsDir() {
		return WorkspaceFilePayload{}, errors.New("target path is a directory")
	}
	if info.Size() > maxWorkspaceFileBytes {
		return WorkspaceFilePayload{}, fmt.Errorf("file exceeds max editable limit (%d bytes)", maxWorkspaceFileBytes)
	}
	data, err := os.ReadFile(absPath)
	if err != nil {
		return WorkspaceFilePayload{}, err
	}
	return WorkspaceFilePayload{
		Path:         absPath,
		RelativePath: relSlash,
		Content:      string(data),
		Size:         len(data),
		UpdatedAt:    info.ModTime().UnixMilli(),
	}, nil
}

func WriteWorkspaceFile(rootDir, requested, content string) (WorkspaceFilePayload, error) {
	if len(content) > maxWorkspaceFileBytes {
		return WorkspaceFilePayload{}, fmt.Errorf("content exceeds max editable limit (%d bytes)", maxWorkspaceFileBytes)
	}
	absPath, relSlash, err := resolveSafeWorkspaceFilePath(rootDir, requested)
	if err != nil {
		return WorkspaceFilePayload{}, err
	}
	if info, statErr := os.Stat(absPath); statErr == nil && info.IsDir() {
		return WorkspaceFilePayload{}, errors.New("target path is a directory")
	}
	dir := filepath.Dir(absPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return WorkspaceFilePayload{}, err
	}
	suffix := make([]byte, 4)
	_, _ = rand.Read(suffix)
	tmp := fmt.Sprintf("%s.tmp.%s", absPath, hex.EncodeToString(suffix))
	if err := os.WriteFile(tmp, []byte(content), 0644); err != nil {
		return WorkspaceFilePayload{}, err
	}
	if err := os.Rename(tmp, absPath); err != nil {
		_ = os.Remove(tmp)
		return WorkspaceFilePayload{}, err
	}
	return WorkspaceFilePayload{
		Path:         absPath,
		RelativePath: relSlash,
		Content:      content,
		Size:         len(content),
		UpdatedAt:    time.Now().UnixMilli(),
	}, nil
}
