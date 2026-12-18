package main

import (
	"archive/zip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	backupDirName          = "backups"
	backupHistoryDir       = "history"
	backupDefaultRetention = 14
	backupMinKeep          = 3
	backupMaxEntryBytes    = 64 << 20
	backupMaxTotalBytes    = 256 << 20
	backupMaxEntries       = 10000
	backupTimeLayout       = "20060102-150405"
	pendingRestoreFile     = ".pending-restore"
)

var (
	errBackupName     = errors.New("invalid backup name")
	errBackupNotFound = errors.New("backup not found")
	errBackupEmpty    = errors.New("no state files to back up")
	errBackupArchive  = errors.New("invalid backup archive")

	backupNameRe = regexp.MustCompile(`^canvas-backup-(\d{8}-\d{6})(-safety|-auto)?\.zip$`)
)

// BackupInfo is the API shape of one backup.
type BackupInfo struct {
	Name      string `json:"name"`
	CreatedAt int64  `json:"createdAt"`
	SizeBytes int64  `json:"sizeBytes"`
}

// BackupManager creates, lists, prunes and restores zip backups of the data
// directory. Zips live only on local disk with restricted permissions.
type BackupManager struct {
	dataDir string
	mu      sync.Mutex
	now     func() time.Time
}

func NewBackupManager(dataDir string) *BackupManager {
	return &BackupManager{dataDir: dataDir, now: time.Now}
}

func (m *BackupManager) dir() string { return filepath.Join(m.dataDir, backupDirName) }

func backupRetentionDays() int {
	if v := strings.TrimSpace(os.Getenv("CANVAS_BACKUP_RETENTION_DAYS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return backupDefaultRetention
}

// isStateFileName reports whether a base name is a state file worth backing up
// (never temporary or quarantined files).
func isStateFileName(name string) bool {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\:`) {
		return false
	}
	if strings.Contains(name, ".corrupt-") || strings.Contains(name, ".tmp") || strings.HasSuffix(name, ".lock") {
		return false
	}
	return true
}

// allowedBackupEntry reports whether a zip entry name may be created/restored.
func allowedBackupEntry(name string) bool {
	if strings.Contains(name, `\`) || strings.HasPrefix(name, "/") {
		return false
	}
	parts := strings.Split(name, "/")
	switch len(parts) {
	case 1:
		return isStateFileName(parts[0])
	case 2:
		return parts[0] == backupHistoryDir && isStateFileName(parts[1])
	}
	return false
}

func validBackupName(name string) bool {
	return len(name) <= 80 && backupNameRe.MatchString(name)
}

func backupNameTime(name string) (time.Time, bool) {
	m := backupNameRe.FindStringSubmatch(name)
	if m == nil {
		return time.Time{}, false
	}
	t, err := time.ParseInLocation(backupTimeLayout, m[1], time.UTC)
	return t, err == nil
}

type backupSource struct{ entry, path string }

func (m *BackupManager) collectSources() []backupSource {
	var out []backupSource
	add := func(dir, prefix string) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			// DirEntry type comes from lstat: symlinks are not regular.
			if !e.Type().IsRegular() || !isStateFileName(e.Name()) {
				continue
			}
			out = append(out, backupSource{prefix + e.Name(), filepath.Join(dir, e.Name())})
		}
	}
	add(m.dataDir, "")
	add(filepath.Join(m.dataDir, backupHistoryDir), backupHistoryDir+"/")
	return out
}

// Create writes a new backup. suffix is "", "-safety" or "-auto".
func (m *BackupManager) Create(suffix string) (BackupInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.createLocked(suffix)
}

func (m *BackupManager) createLocked(suffix string) (BackupInfo, error) {
	if suffix != "" && suffix != "-safety" && suffix != "-auto" {
		return BackupInfo{}, errBackupName
	}
	srcs := m.collectSources()
	if len(srcs) == 0 {
		return BackupInfo{}, errBackupEmpty
	}
	dir := m.dir()
	if err := os.MkdirAll(dir, 0700); err != nil {
		return BackupInfo{}, err
	}
	_ = os.Chmod(dir, 0700)
	ts := m.now().UTC()
	var name, final string
	for i := 0; i < 120; i++ {
		name = "canvas-backup-" + ts.Format(backupTimeLayout) + suffix + ".zip"
		final = filepath.Join(dir, name)
		if _, err := os.Lstat(final); errors.Is(err, os.ErrNotExist) {
			break
		}
		ts = ts.Add(time.Second)
	}
	rnd := make([]byte, 4)
	_, _ = rand.Read(rnd)
	tmp := filepath.Join(dir, ".backup-"+hex.EncodeToString(rnd)+".tmp")
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return BackupInfo{}, err
	}
	fail := func(err error) (BackupInfo, error) {
		_ = f.Close()
		_ = os.Remove(tmp)
		return BackupInfo{}, err
	}
	zw := zip.NewWriter(f)
	n := 0
	for _, s := range srcs {
		ok, err := addFileToZip(zw, s)
		if err != nil {
			return fail(err)
		}
		if ok {
			n++
		}
	}
	if n == 0 {
		return fail(errBackupEmpty)
	}
	if err := zw.Close(); err != nil {
		return fail(err)
	}
	if err := f.Sync(); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return BackupInfo{}, err
	}
	if err := os.Rename(tmp, final); err != nil {
		_ = os.Remove(tmp)
		return BackupInfo{}, err
	}
	_ = os.Chmod(final, 0600)
	st, err := os.Stat(final)
	if err != nil {
		return BackupInfo{}, err
	}
	return BackupInfo{Name: name, CreatedAt: ts.Unix() * 1000, SizeBytes: st.Size()}, nil
}

func addFileToZip(zw *zip.Writer, s backupSource) (bool, error) {
	in, err := os.Open(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil // removed while backing up
		}
		return false, err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return false, nil
	}
	if st.Size() > backupMaxEntryBytes {
		log.Printf("[backup] skipping %s: larger than %d bytes", s.entry, backupMaxEntryBytes)
		return false, nil
	}
	hdr := &zip.FileHeader{Name: s.entry, Method: zip.Deflate, Modified: st.ModTime()}
	hdr.SetMode(0600)
	w, err := zw.CreateHeader(hdr)
	if err != nil {
		return false, err
	}
	// Cap the copy: the file may grow while we read it.
	if _, err := io.Copy(w, io.LimitReader(in, backupMaxEntryBytes)); err != nil {
		return false, err
	}
	return true, nil
}

// List returns backups newest first. Never nil.
func (m *BackupManager) List() []BackupInfo {
	out := []BackupInfo{}
	entries, err := os.ReadDir(m.dir())
	if err != nil {
		return out
	}
	for _, e := range entries {
		if !e.Type().IsRegular() || !validBackupName(e.Name()) {
			continue
		}
		t, ok := backupNameTime(e.Name())
		if !ok {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, BackupInfo{Name: e.Name(), CreatedAt: t.UnixMilli(), SizeBytes: info.Size()})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].Name > out[j].Name
	})
	return out
}

// Prune removes backups older than retentionDays, always keeping the newest
// backupMinKeep. It returns the names removed.
func (m *BackupManager) Prune(retentionDays int) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.pruneLocked(retentionDays)
}

func (m *BackupManager) pruneLocked(retentionDays int) []string {
	if retentionDays <= 0 {
		retentionDays = backupDefaultRetention
	}
	cutoff := m.now().Add(-time.Duration(retentionDays) * 24 * time.Hour).UnixMilli()
	var removed []string
	for i, b := range m.List() {
		if i < backupMinKeep || b.CreatedAt >= cutoff {
			continue
		}
		if err := os.Remove(filepath.Join(m.dir(), b.Name)); err == nil {
			removed = append(removed, b.Name)
		}
	}
	return removed
}

// Restore replaces state files from the named backup after taking a safety
// backup of the current state. It returns restored entry names and the safety
// backup name (empty when there was nothing to back up). The running app must
// not call this directly: its stores would overwrite the result. Use
// ScheduleRestore and ApplyPendingRestore at startup instead.
func (m *BackupManager) Restore(name string) (restored []string, safety string, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.restoreLocked(name)
}

// openBackupZip validates the name and the whole archive.
func (m *BackupManager) openBackupZip(name string) (*zip.ReadCloser, error) {
	if !validBackupName(name) {
		return nil, errBackupName
	}
	zipPath := filepath.Join(m.dir(), name)
	if st, serr := os.Lstat(zipPath); serr != nil || !st.Mode().IsRegular() {
		return nil, errBackupNotFound
	}
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errBackupArchive, err)
	}
	if err := validateBackupZip(zr); err != nil {
		zr.Close()
		return nil, fmt.Errorf("%w: %v", errBackupArchive, err)
	}
	return zr, nil
}

func (m *BackupManager) pendingPath() string { return filepath.Join(m.dir(), pendingRestoreFile) }

// ScheduleRestore validates the backup, takes a safety backup of the current
// state and records the restore to run at the next startup. It touches no
// state file.
func (m *BackupManager) ScheduleRestore(name string) (entries []string, safety string, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	zr, err := m.openBackupZip(name)
	if err != nil {
		return nil, "", err
	}
	defer zr.Close()
	entries = []string{}
	for _, zf := range zr.File {
		if !zf.FileInfo().IsDir() {
			entries = append(entries, zf.Name)
		}
	}
	if info, serr := m.createLocked("-safety"); serr == nil {
		safety = info.Name
	} else if !errors.Is(serr, errBackupEmpty) {
		return nil, "", fmt.Errorf("safety backup failed: %w", serr)
	}
	if err := os.MkdirAll(m.dir(), 0700); err != nil {
		return nil, "", err
	}
	tmp := m.pendingPath() + ".tmp"
	if err := os.WriteFile(tmp, []byte(name), 0600); err != nil {
		return nil, "", err
	}
	if err := os.Rename(tmp, m.pendingPath()); err != nil {
		_ = os.Remove(tmp)
		return nil, "", err
	}
	return entries, safety, nil
}

// PendingRestore returns the scheduled backup name, or "" when there is none
// (missing, unreadable or invalid marker).
func (m *BackupManager) PendingRestore() string {
	b, err := os.ReadFile(m.pendingPath())
	if err != nil {
		return ""
	}
	name := strings.TrimSpace(string(b))
	if !validBackupName(name) {
		return ""
	}
	return name
}

// CancelPendingRestore removes the marker and reports whether one existed.
func (m *BackupManager) CancelPendingRestore() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return os.Remove(m.pendingPath()) == nil
}

// ApplyPendingRestore applies a scheduled restore. Call it at startup, before
// any store reads the data directory. The marker is removed first so a failure
// cannot repeat on every launch.
func (m *BackupManager) ApplyPendingRestore() (name string, restored []string, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	name = m.PendingRestore()
	if _, serr := os.Lstat(m.pendingPath()); serr != nil {
		return "", nil, nil
	}
	if rerr := os.Remove(m.pendingPath()); rerr != nil {
		return name, nil, rerr
	}
	if name == "" {
		return "", nil, errBackupName
	}
	restored, _, err = m.restoreLocked(name)
	return name, restored, err
}

func (m *BackupManager) restoreLocked(name string) (restored []string, safety string, err error) {
	zr, err := m.openBackupZip(name)
	if err != nil {
		return nil, "", err
	}
	defer zr.Close()

	// Stage everything first so a bad archive never leaves a half restore.
	stage, err := os.MkdirTemp(m.dir(), ".restore-")
	if err != nil {
		return nil, "", err
	}
	defer os.RemoveAll(stage)
	var total int64
	staged := make([]string, 0, len(zr.File))
	for i, zf := range zr.File {
		if zf.FileInfo().IsDir() {
			continue
		}
		p := filepath.Join(stage, strconv.Itoa(i))
		n, err := extractCapped(zf, p, backupMaxEntryBytes)
		if err != nil {
			return nil, "", fmt.Errorf("entry %q: %w", zf.Name, err)
		}
		total += n
		if total > backupMaxTotalBytes {
			return nil, "", errors.New("backup too large")
		}
		staged = append(staged, p)
	}

	if info, serr := m.createLocked("-safety"); serr == nil {
		safety = info.Name
	} else if !errors.Is(serr, errBackupEmpty) {
		return nil, "", fmt.Errorf("safety backup failed: %w", serr)
	}

	si := 0
	for _, zf := range zr.File {
		if zf.FileInfo().IsDir() {
			continue
		}
		dst := filepath.Join(m.dataDir, filepath.FromSlash(zf.Name))
		if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
			return restored, safety, err
		}
		if st, lerr := os.Lstat(dst); lerr == nil && !st.Mode().IsRegular() {
			return restored, safety, fmt.Errorf("refusing to overwrite non-regular file %q", zf.Name)
		}
		if err := os.Rename(staged[si], dst); err != nil {
			return restored, safety, err
		}
		_ = os.Chmod(dst, 0600)
		si++
		restored = append(restored, zf.Name)
	}
	return restored, safety, nil
}

func validateBackupZip(zr *zip.ReadCloser) error {
	if len(zr.File) > backupMaxEntries {
		return errors.New("backup has too many entries")
	}
	seen := map[string]bool{}
	var total uint64
	for _, zf := range zr.File {
		if zf.FileInfo().IsDir() {
			continue
		}
		if !zf.Mode().IsRegular() || !allowedBackupEntry(zf.Name) {
			return fmt.Errorf("unexpected entry in backup: %q", zf.Name)
		}
		if seen[zf.Name] {
			return fmt.Errorf("duplicate entry in backup: %q", zf.Name)
		}
		seen[zf.Name] = true
		if zf.UncompressedSize64 > backupMaxEntryBytes {
			return fmt.Errorf("entry %q too large", zf.Name)
		}
		total += zf.UncompressedSize64
	}
	if total > backupMaxTotalBytes {
		return errors.New("backup too large")
	}
	return nil
}

// extractCapped writes zf to path, failing if it inflates past limit
// (declared sizes in zip headers can lie).
func extractCapped(zf *zip.File, path string, limit int64) (int64, error) {
	rc, err := zf.Open()
	if err != nil {
		return 0, err
	}
	defer rc.Close()
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(out, io.LimitReader(rc, limit+1))
	if err == nil && n > limit {
		err = errors.New("entry exceeds size limit")
	}
	if err == nil {
		err = out.Sync()
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return n, err
}

// EnsureDaily creates an -auto backup when the newest one is older than 24h
// (or none exists), then prunes. It returns the created name, if any.
func (m *BackupManager) EnsureDaily() (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := m.List()
	if len(list) > 0 && m.now().Sub(time.UnixMilli(list[0].CreatedAt)) < 24*time.Hour {
		return "", nil
	}
	info, err := m.createLocked("-auto")
	if errors.Is(err, errBackupEmpty) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	m.pruneLocked(backupRetentionDays())
	return info.Name, nil
}

// StartDaily runs EnsureDaily now and then hourly until ctx is done.
func (m *BackupManager) StartDaily(ctx context.Context) {
	run := func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[backup] panic recovered: %v", r)
			}
		}()
		name, err := m.EnsureDaily()
		if err != nil {
			log.Printf("[backup] daily backup failed: %v", err)
		} else if name != "" {
			log.Printf("[backup] created %s", name)
		}
	}
	go func() {
		run()
		t := time.NewTicker(time.Hour)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				run()
			}
		}
	}()
}
