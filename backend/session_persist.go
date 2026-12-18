package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// Terminal history persistence. Each session streams its output into
// <dataDir>/sessions/<id>.log (plus <id>.json with metadata) through a bounded
// queue and a single writer goroutine, so the PTY read loop never waits on
// disk. After an engine crash or restart, a spawn for the same id replays the
// saved text (see SessionManager.attachPersistence).
//
// The folder is deliberately NOT part of backups (backup.go only walks the
// data dir's top level and history/): the logs can hold secrets that were
// printed in a terminal, and can be large.

const (
	sessionHistoryDirName   = "sessions"
	sessionHistoryEnvVar    = "CANVAS_SESSION_HISTORY"
	sessionLogMaxBytes      = 1 << 20
	sessionHistoryMaxAge    = 7 * 24 * time.Hour
	sessionHistoryGlobalCap = 200 << 20
	persistQueueSize        = 512
	persistFlushInterval    = 300 * time.Millisecond
	persistFlushBytes       = 64 << 10
	persistMetaEvery        = 5 * time.Second
	recoveredHistoryMax     = 256 << 10
	compactLineWindow       = 4096
	escLookback             = 4096

	recoveredNotice = "\x1b[33m[Canvas] O motor foi reiniciado; histórico recuperado. Os processos que rodavam aqui foram encerrados.\x1b[0m\r\n"
)

var sessionIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)

func validPersistID(id string) bool { return sessionIDRe.MatchString(id) }

// sessionHistoryEnabled reports whether CANVAS_SESSION_HISTORY allows writing
// terminal output to disk. Anything but off/0/false/no/disabled keeps it on.
func sessionHistoryEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(sessionHistoryEnvVar))) {
	case "off", "0", "false", "no", "disabled":
		return false
	}
	return true
}

type persistMeta struct {
	ID             string `json:"id"`
	Shell          string `json:"shell"`
	Cwd            string `json:"cwd"`
	Cols           int    `json:"cols"`
	Rows           int    `json:"rows"`
	CreatedAt      int64  `json:"createdAt"`
	UpdatedAt      int64  `json:"updatedAt"`
	StartupCommand string `json:"startupCommand,omitempty"`
	LLMRoute       string `json:"llmRoute,omitempty"`
}

type persistOp struct {
	id    string
	epoch uint64
	data  []byte
	flush chan struct{} // non-nil: barrier, closed once earlier data is on disk
}

type persistKey struct {
	id    string
	epoch uint64
}

// SessionPersister owns the sessions/ folder. Safe for concurrent use.
type SessionPersister struct {
	dir      string
	maxBytes int64
	queue    chan persistOp
	stop     chan struct{}
	done     chan struct{}
	once     sync.Once
	dropped  atomic.Uint64

	mu          sync.Mutex // guards the maps below and all file operations
	nextEpoch   uint64
	active      map[string]uint64
	metas       map[string]persistMeta
	metaWritten map[string]time.Time
	sizes       map[string]int64
}

func NewSessionPersister(dataDir string) *SessionPersister {
	p := &SessionPersister{
		dir:         filepath.Join(dataDir, sessionHistoryDirName),
		maxBytes:    sessionLogMaxBytes,
		queue:       make(chan persistOp, persistQueueSize),
		stop:        make(chan struct{}),
		done:        make(chan struct{}),
		active:      map[string]uint64{},
		metas:       map[string]persistMeta{},
		metaWritten: map[string]time.Time{},
		sizes:       map[string]int64{},
	}
	go p.writer(persistFlushInterval)
	return p
}

// DroppedChunks counts chunks discarded because the queue was full.
func (p *SessionPersister) DroppedChunks() uint64 {
	if p == nil {
		return 0
	}
	return p.dropped.Load()
}

func (p *SessionPersister) logPath(id string) string  { return filepath.Join(p.dir, id+".log") }
func (p *SessionPersister) metaPath(id string) string { return filepath.Join(p.dir, id+".json") }

// persistHandle is what a Session keeps. A nil handle is a no-op, so sessions
// built without persistence (tests, invalid ids, feature off) need no checks.
type persistHandle struct {
	p     *SessionPersister
	id    string
	epoch uint64
}

// Append queues output for writing. It never blocks: when the queue is full
// the oldest queued chunk is discarded and counted.
func (h *persistHandle) Append(data []byte) {
	if h == nil || h.p == nil || len(data) == 0 {
		return
	}
	op := persistOp{id: h.id, epoch: h.epoch, data: data}
	for i := 0; i < 2; i++ {
		select {
		case h.p.queue <- op:
			return
		default:
		}
		select {
		case old := <-h.p.queue:
			if old.flush != nil {
				close(old.flush)
			} else {
				h.p.dropped.Add(1)
			}
		default:
		}
	}
	h.p.dropped.Add(1)
}

// Remove deletes the history only if this handle's session is still the
// current one for its id (a late exit of an old process must not erase a
// newer session).
func (h *persistHandle) Remove() {
	if h == nil || h.p == nil {
		return
	}
	h.p.mu.Lock()
	defer h.p.mu.Unlock()
	if h.p.active[h.id] != h.epoch {
		return
	}
	h.p.removeLocked(h.id)
}

// Begin registers a session. With fresh=true any previous history is deleted.
// It returns nil for ids that are unsafe as file names.
func (p *SessionPersister) Begin(meta persistMeta, fresh bool) *persistHandle {
	if p == nil || !validPersistID(meta.ID) {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if fresh {
		p.removeLocked(meta.ID)
	}
	p.nextEpoch++
	p.active[meta.ID] = p.nextEpoch
	if old, ok := p.readMetaLocked(meta.ID); ok && !fresh && old.CreatedAt > 0 {
		meta.CreatedAt = old.CreatedAt
	}
	if meta.CreatedAt == 0 {
		meta.CreatedAt = time.Now().UnixMilli()
	}
	p.metas[meta.ID] = meta
	p.writeMetaLocked(meta.ID)
	return &persistHandle{p: p, id: meta.ID, epoch: p.nextEpoch}
}

// Remove deletes the saved history of id (explicit user kill, forceRestart).
func (p *SessionPersister) Remove(id string) {
	if p == nil || !validPersistID(id) {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.removeLocked(id)
}

func (p *SessionPersister) removeLocked(id string) {
	delete(p.active, id)
	delete(p.metas, id)
	delete(p.metaWritten, id)
	delete(p.sizes, id)
	_ = os.Remove(p.logPath(id))
	_ = os.Remove(p.metaPath(id))
}

// Load returns the saved output and metadata of id, if any.
func (p *SessionPersister) Load(id string) ([]byte, persistMeta, bool) {
	if p == nil || !validPersistID(id) {
		return nil, persistMeta{}, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	st, err := os.Lstat(p.logPath(id))
	if err != nil || !st.Mode().IsRegular() {
		return nil, persistMeta{}, false
	}
	data, err := os.ReadFile(p.logPath(id))
	if err != nil || len(data) == 0 {
		return nil, persistMeta{}, false
	}
	if int64(len(data)) > p.maxBytes {
		data = compactTail(data, int(p.maxBytes))
	}
	meta, _ := p.readMetaLocked(id)
	meta.ID = id
	return data, meta, true
}

func (p *SessionPersister) readMetaLocked(id string) (persistMeta, bool) {
	raw, err := os.ReadFile(p.metaPath(id))
	if err != nil {
		return persistMeta{}, false
	}
	var m persistMeta
	if json.Unmarshal(raw, &m) != nil {
		return persistMeta{}, false
	}
	return m, true
}

func (p *SessionPersister) writeMetaLocked(id string) {
	m, ok := p.metas[id]
	if !ok {
		return
	}
	m.UpdatedAt = time.Now().UnixMilli()
	p.metas[id] = m
	raw, err := json.Marshal(m)
	if err != nil {
		return
	}
	if err := atomicWrite0600(p.metaPath(id), raw); err != nil {
		slog.Warn("session history: meta write failed", "id", id, "err", err)
		return
	}
	p.metaWritten[id] = time.Now()
}

// Flush blocks (bounded) until everything queued before the call is on disk.
func (p *SessionPersister) Flush() {
	if p == nil {
		return
	}
	ack := make(chan struct{})
	select {
	case p.queue <- persistOp{flush: ack}:
	case <-time.After(2 * time.Second):
		return
	case <-p.done:
		return
	}
	select {
	case <-ack:
	case <-p.done:
	case <-time.After(3 * time.Second):
	}
}

// Close drains the queue, writes what is pending and stops the writer.
func (p *SessionPersister) Close() {
	if p == nil {
		return
	}
	p.once.Do(func() { close(p.stop) })
	select {
	case <-p.done:
	case <-time.After(3 * time.Second):
	}
}

func (p *SessionPersister) writer(interval time.Duration) {
	defer close(p.done)
	pend := map[persistKey][]byte{}
	total := 0
	flushAll := func() {
		if len(pend) > 0 {
			p.mu.Lock()
			for k, buf := range pend {
				p.writeLocked(k, buf)
			}
			p.mu.Unlock()
			pend = map[persistKey][]byte{}
			total = 0
		}
	}
	take := func(op persistOp) {
		if op.flush != nil {
			flushAll()
			close(op.flush)
			return
		}
		k := persistKey{op.id, op.epoch}
		pend[k] = append(pend[k], op.data...)
		total += len(op.data)
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	defer func() {
		if rec := recover(); rec != nil {
			slog.Error("panic in session history writer", "panic", fmt.Sprint(rec))
		}
	}()
	for {
		select {
		case op := <-p.queue:
			take(op)
			if total >= persistFlushBytes {
				flushAll()
			}
		case <-ticker.C:
			flushAll()
		case <-p.stop:
			for {
				select {
				case op := <-p.queue:
					take(op)
				default:
					flushAll()
					return
				}
			}
		}
	}
}

func (p *SessionPersister) writeLocked(k persistKey, buf []byte) {
	if p.active[k.id] != k.epoch || len(buf) == 0 {
		return // killed or replaced since the data was queued
	}
	if err := os.MkdirAll(p.dir, 0700); err != nil {
		slog.Warn("session history: mkdir failed", "err", err)
		return
	}
	f, err := os.OpenFile(p.logPath(k.id), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
	if err != nil {
		slog.Warn("session history: open failed", "id", k.id, "err", err)
		return
	}
	size, known := p.sizes[k.id]
	if !known {
		if st, err := f.Stat(); err == nil {
			size = st.Size()
		}
	}
	n, werr := f.Write(buf)
	_ = f.Close()
	size += int64(n)
	p.sizes[k.id] = size
	if werr != nil {
		slog.Warn("session history: write failed", "id", k.id, "err", werr)
		return
	}
	if size > p.maxBytes {
		p.compactLocked(k.id)
	}
	if time.Since(p.metaWritten[k.id]) >= persistMetaEvery {
		p.writeMetaLocked(k.id)
	}
}

// compactLocked shrinks the log to about 3/4 of the limit, keeping the newest
// output, so the next appends do not trigger another rewrite right away.
func (p *SessionPersister) compactLocked(id string) {
	raw, err := os.ReadFile(p.logPath(id))
	if err != nil || int64(len(raw)) <= p.maxBytes {
		return
	}
	tail := compactTail(raw, int(p.maxBytes*3/4))
	// Reset attributes: the colors set by the dropped head are gone.
	out := append([]byte("\x1b[0m"), tail...)
	if err := atomicWrite0600(p.logPath(id), out); err != nil {
		slog.Warn("session history: compaction failed", "id", id, "err", err)
		return
	}
	p.sizes[id] = int64(len(out))
}

// compactTail returns roughly the last keep bytes of b, cut at a safe place:
// a line break when one is near, never inside a UTF-8 rune, and never inside
// an ANSI escape sequence.
func compactTail(b []byte, keep int) []byte {
	if keep < 0 {
		keep = 0
	}
	if len(b) <= keep {
		return b
	}
	start := len(b) - keep
	limit := start + compactLineWindow
	if limit > len(b) {
		limit = len(b)
	}
	if i := bytes.IndexByte(b[start:limit], '\n'); i >= 0 {
		start += i + 1
	} else {
		for start < len(b) && !utf8.RuneStart(b[start]) {
			start++
		}
	}
	start = skipPartialEscape(b, start)
	return b[start:]
}

// skipPartialEscape moves start past the end of an escape sequence that began
// before start and is still open there.
func skipPartialEscape(b []byte, start int) int {
	if start <= 0 || start >= len(b) {
		return start
	}
	lo := start - escLookback
	if lo < 0 {
		lo = 0
	}
	esc := bytes.LastIndexByte(b[lo:start], 0x1b)
	if esc < 0 {
		return start
	}
	end := escSeqEnd(b, lo+esc)
	if end > start {
		return end
	}
	return start
}

// escSeqEnd returns the index just past the escape sequence starting at i, or
// len(b) when it is unterminated.
func escSeqEnd(b []byte, i int) int {
	j := i + 1
	if j >= len(b) {
		return len(b)
	}
	switch b[j] {
	case '[': // CSI: params, intermediates, then a final byte 0x40-0x7e
		for j++; j < len(b); j++ {
			if b[j] >= 0x40 && b[j] <= 0x7e {
				return j + 1
			}
		}
		return len(b)
	case ']', 'P', 'X', '^', '_': // string sequences end at BEL or ESC \
		for j++; j < len(b); j++ {
			if b[j] == 0x07 {
				return j + 1
			}
			if b[j] == 0x1b {
				if j+1 < len(b) && b[j+1] == '\\' {
					return j + 2
				}
				return j // a new sequence starts; this one was cut short
			}
		}
		return len(b)
	default: // ESC, intermediates (0x20-0x2f), final byte
		for ; j < len(b) && b[j] >= 0x20 && b[j] <= 0x2f; j++ {
		}
		if j < len(b) {
			j++
		}
		return j
	}
}

func atomicWrite0600(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	suffix := make([]byte, 4)
	_, _ = rand.Read(suffix)
	tmp := path + ".tmp." + hex.EncodeToString(suffix)
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

var sessionFileRe = regexp.MustCompile(`^([A-Za-z0-9_-]{1,80})\.(log|json)(\.tmp\.[0-9a-f]+)?$`)

// CleanupSessionHistory deletes saved histories not touched for maxAge, then
// the oldest ones until the folder fits in capBytes. It only touches files
// that match the names this feature writes. It returns how many sessions
// (id groups) were removed.
func CleanupSessionHistory(dir string, now time.Time, maxAge time.Duration, capBytes int64) int {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	type group struct {
		id    string
		files []string
		size  int64
		mtime time.Time
	}
	groups := map[string]*group{}
	for _, e := range entries {
		m := sessionFileRe.FindStringSubmatch(e.Name())
		if m == nil || !e.Type().IsRegular() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		g := groups[m[1]]
		if g == nil {
			g = &group{id: m[1]}
			groups[m[1]] = g
		}
		g.files = append(g.files, filepath.Join(dir, e.Name()))
		g.size += info.Size()
		if info.ModTime().After(g.mtime) {
			g.mtime = info.ModTime()
		}
	}
	list := make([]*group, 0, len(groups))
	for _, g := range groups {
		list = append(list, g)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].mtime.Before(list[j].mtime) })
	removed := 0
	drop := func(g *group) {
		for _, f := range g.files {
			_ = os.Remove(f)
		}
		removed++
	}
	var total int64
	kept := list[:0:0]
	for _, g := range list {
		if now.Sub(g.mtime) > maxAge {
			drop(g)
			continue
		}
		total += g.size
		kept = append(kept, g)
	}
	for _, g := range kept { // oldest first
		if total <= capBytes {
			break
		}
		total -= g.size
		drop(g)
	}
	return removed
}

// removeAllSessionHistory wipes the folder's own files (used when the feature
// is switched off, so turning it off also clears what is already on disk).
func removeAllSessionHistory(dir string) int {
	return CleanupSessionHistory(dir, time.Now(), -1, 0)
}

// ---- SessionManager integration ----

// EnablePersistence turns on history saving under dataDir/sessions and
// removes stale files. With CANVAS_SESSION_HISTORY=off it writes nothing and
// clears what a previous run left. Call once at startup, before any spawn.
func (m *SessionManager) EnablePersistence(dataDir string, ledger *SessionLedgerStore) {
	dir := filepath.Join(dataDir, sessionHistoryDirName)
	if !sessionHistoryEnabled() {
		if n := removeAllSessionHistory(dir); n > 0 {
			slog.Info("session history disabled; removed saved terminal output", "sessions", n)
		}
		return
	}
	if n := CleanupSessionHistory(dir, time.Now(), sessionHistoryMaxAge, sessionHistoryGlobalCap); n > 0 {
		slog.Info("session history cleanup", "removed", n)
	}
	m.persist = NewSessionPersister(dataDir)
	m.ledger = ledger
}

type recoveredInfo struct {
	history       []byte
	resumeCommand string
}

// attachPersistence is called by a spawn that built sess (before its read loop
// starts). It starts recording and, when this id has saved history but no live
// session (engine restart), preloads sess.history with it plus the notices.
// The preloaded text bypasses the state, attention and URL detectors and is
// never written to the PTY.
func (m *SessionManager) attachPersistence(sess *Session, hadLive, forceRestart bool, cols, rows int16, startupCommand string) *recoveredInfo {
	p := m.persist
	if p == nil {
		return nil
	}
	id := sess.id
	var saved []byte
	var old persistMeta
	hasSaved := false
	if !hadLive && !forceRestart {
		saved, old, hasSaved = p.Load(id)
	}
	cmd := strings.TrimSpace(startupCommand)
	if cmd == "" {
		cmd = old.StartupCommand
	}
	sess.persist = p.Begin(persistMeta{
		ID: id, Shell: sess.shell, Cwd: sess.cwd, Cols: int(cols), Rows: int(rows),
		CreatedAt: sess.createdAt, StartupCommand: cmd, LLMRoute: sess.llmRoute,
	}, !hasSaved) // fresh unless we are continuing a saved log
	if !hasSaved || sess.persist == nil {
		return nil
	}
	resume := ""
	if m.ledger != nil && cmd != "" {
		for _, rec := range m.ledger.ListRecords() {
			if rec.SourceSessionID == id && rec.Kind == "pty" {
				resume = resumeCommandFor(cmd)
				break
			}
		}
	}
	hist := compactTail(saved, recoveredHistoryMax)
	var buf bytes.Buffer
	buf.Write(hist)
	if !bytes.HasSuffix(hist, []byte("\n")) {
		buf.WriteString("\r\n")
	}
	buf.WriteString(recoveredNotice)
	if resume != "" {
		buf.WriteString("\x1b[33m[Canvas] Para retomar o agente: " + resume + "\x1b[0m\r\n")
	}
	sess.history = trimValidUTF8Tail(buf.Bytes(), maxHistoryBytes+recoveredHistoryMax)
	// Keep the notices in the log too, so a second restart shows the sequence.
	sess.persist.Append(append([]byte(nil), buf.Bytes()[len(hist):]...))
	return &recoveredInfo{history: sess.history, resumeCommand: resume}
}

// resumeCommandFor turns a terminal's startup command into the command that
// reopens the agent. Only Claude Code has a known continue flag; any other
// command is offered as is.
func resumeCommandFor(startup string) string {
	cmd := sanitizeInline(startup)
	fields := strings.Fields(cmd)
	if len(fields) == 0 {
		return ""
	}
	base := strings.ToLower(filepath.Base(strings.ReplaceAll(fields[0], `\`, "/")))
	base = strings.TrimSuffix(strings.TrimSuffix(base, ".exe"), ".cmd")
	if base == "claude" && !strings.Contains(cmd, "--continue") && !strings.Contains(cmd, "--resume") && !strings.Contains(cmd, " -c") {
		return cmd + " --continue"
	}
	return cmd
}

// sanitizeInline drops control characters so a stored command cannot inject
// terminal escape sequences when echoed back.
func sanitizeInline(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, strings.TrimSpace(s))
}
