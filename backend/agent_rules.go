package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"regexp"
	"sort"
	"strings"
)

//go:embed agent_rules/*.json
var embeddedAgentRulesFS embed.FS

type agentRuleFile struct {
	ID          string          `json:"id"`
	DisplayName string          `json:"displayName"`
	Rules       []agentRuleSpec `json:"rules"`
}

type agentRuleSpec struct {
	ID               string   `json:"id"`
	Why              string   `json:"why"`
	Priority         int      `json:"priority"`
	Region           string   `json:"region"` // "title" or "text"
	RequiresQuiet    bool     `json:"requiresQuiet"`
	TitleRegex       string   `json:"titleRegex"`
	WithinLastLines  int      `json:"withinLastLines"`
	FindLast         string   `json:"findLast"`
	AfterAllContains []string `json:"afterAllContains"`
	AfterAnyContains []string `json:"afterAnyContains"`
	AfterAllRegex    []string `json:"afterAllRegex"`
	AfterNoneRegex   []string `json:"afterNoneRegex"`
	AllRegex         []string `json:"allRegex"`
	AnyRegex         []string `json:"anyRegex"`
	NoneRegex        []string `json:"noneRegex"`
	State            string   `json:"state"`
	Reason           string   `json:"reason"`
}

type compiledAgentRule struct {
	agentID       string
	displayName   string
	spec          agentRuleSpec
	titleRe       *regexp.Regexp
	afterAllRe    []*regexp.Regexp
	afterNoneRe   []*regexp.Regexp
	allRe         []*regexp.Regexp
	anyRe         []*regexp.Regexp
	noneRe        []*regexp.Regexp
	findLastLower string
	afterAllLower []string
	afterAnyLower []string
}

type AgentRuleEngine struct {
	rules []compiledAgentRule
}

type RuleEvalInput struct {
	Title     string
	CleanText string
	Lines     []string
	Quiet     bool
}

type RuleEvalMatch struct {
	AgentID string
	RuleID  string
	State   string
	Reason  string
	Matched bool
}

var defaultAgentRuleEngine = mustLoadEmbeddedAgentRuleEngine()

func mustLoadEmbeddedAgentRuleEngine() *AgentRuleEngine {
	eng, err := LoadEmbeddedAgentRuleEngine()
	if err != nil {
		panic(fmt.Sprintf("failed to load embedded agent rules: %v", err))
	}
	return eng
}

func compileRegexList(patterns []string) ([]*regexp.Regexp, error) {
	if len(patterns) == 0 {
		return nil, nil
	}
	out := make([]*regexp.Regexp, 0, len(patterns))
	for _, p := range patterns {
		re, err := regexp.Compile(p)
		if err != nil {
			return nil, fmt.Errorf("compile regex %q: %w", p, err)
		}
		out = append(out, re)
	}
	return out, nil
}

func LoadEmbeddedAgentRuleEngine() (*AgentRuleEngine, error) {
	entries, err := fs.ReadDir(embeddedAgentRulesFS, "agent_rules")
	if err != nil {
		return nil, err
	}

	var compiled []compiledAgentRule
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := embeddedAgentRulesFS.ReadFile("agent_rules/" + entry.Name())
		if err != nil {
			return nil, err
		}
		var rf agentRuleFile
		if err := json.Unmarshal(raw, &rf); err != nil {
			return nil, fmt.Errorf("parse %s: %w", entry.Name(), err)
		}
		for _, spec := range rf.Rules {
			cr := compiledAgentRule{
				agentID:       rf.ID,
				displayName:   rf.DisplayName,
				spec:          spec,
				findLastLower: strings.ToLower(spec.FindLast),
			}
			if spec.TitleRegex != "" {
				re, err := regexp.Compile(spec.TitleRegex)
				if err != nil {
					return nil, fmt.Errorf("%s/%s titleRegex: %w", rf.ID, spec.ID, err)
				}
				cr.titleRe = re
			}
			if cr.afterAllRe, err = compileRegexList(spec.AfterAllRegex); err != nil {
				return nil, fmt.Errorf("%s/%s afterAllRegex: %w", rf.ID, spec.ID, err)
			}
			if cr.afterNoneRe, err = compileRegexList(spec.AfterNoneRegex); err != nil {
				return nil, fmt.Errorf("%s/%s afterNoneRegex: %w", rf.ID, spec.ID, err)
			}
			if cr.allRe, err = compileRegexList(spec.AllRegex); err != nil {
				return nil, fmt.Errorf("%s/%s allRegex: %w", rf.ID, spec.ID, err)
			}
			if cr.anyRe, err = compileRegexList(spec.AnyRegex); err != nil {
				return nil, fmt.Errorf("%s/%s anyRegex: %w", rf.ID, spec.ID, err)
			}
			if cr.noneRe, err = compileRegexList(spec.NoneRegex); err != nil {
				return nil, fmt.Errorf("%s/%s noneRegex: %w", rf.ID, spec.ID, err)
			}
			for _, s := range spec.AfterAllContains {
				cr.afterAllLower = append(cr.afterAllLower, strings.ToLower(s))
			}
			for _, s := range spec.AfterAnyContains {
				cr.afterAnyLower = append(cr.afterAnyLower, strings.ToLower(s))
			}
			compiled = append(compiled, cr)
		}
	}

	sort.SliceStable(compiled, func(i, j int) bool {
		if compiled[i].spec.Priority != compiled[j].spec.Priority {
			return compiled[i].spec.Priority > compiled[j].spec.Priority
		}
		return compiled[i].spec.ID < compiled[j].spec.ID
	})

	return &AgentRuleEngine{rules: compiled}, nil
}

func (e *AgentRuleEngine) Evaluate(in RuleEvalInput) RuleEvalMatch {
	if e == nil {
		return RuleEvalMatch{}
	}
	title := strings.TrimSpace(in.Title)
	fullText := strings.TrimRight(in.CleanText, " \t\r\n")
	fullLower := strings.ToLower(fullText)

	for i := range e.rules {
		r := &e.rules[i]
		if r.spec.RequiresQuiet && !in.Quiet {
			continue
		}

		switch r.spec.Region {
		case "title":
			if title == "" || r.titleRe == nil {
				continue
			}
			if r.titleRe.MatchString(title) {
				return RuleEvalMatch{
					AgentID: r.agentID,
					RuleID:  r.spec.ID,
					State:   r.spec.State,
					Reason:  r.spec.Reason,
					Matched: true,
				}
			}

		case "text":
			scopeText := fullText
			scopeLower := fullLower
			if r.spec.WithinLastLines > 0 && len(in.Lines) > 0 {
				start := len(in.Lines) - r.spec.WithinLastLines
				if start < 0 {
					start = 0
				}
				scopeText = strings.Join(in.Lines[start:], "\n")
				scopeLower = strings.ToLower(scopeText)
			}
			if scopeText == "" {
				continue
			}
			if r.matchesText(scopeText, scopeLower) {
				reason := r.spec.Reason
				if reason == "" && len(in.Lines) > 0 {
					reason = in.Lines[len(in.Lines)-1]
				}
				return RuleEvalMatch{
					AgentID: r.agentID,
					RuleID:  r.spec.ID,
					State:   r.spec.State,
					Reason:  reason,
					Matched: true,
				}
			}
		}
	}

	return RuleEvalMatch{}
}

func (r *compiledAgentRule) matchesText(text, lower string) bool {
	segment := text
	segmentLower := lower

	if r.findLastLower != "" {
		idx := strings.LastIndex(lower, r.findLastLower)
		if idx < 0 {
			return false
		}
		afterOffset := idx + len(r.findLastLower)
		if afterOffset > len(text) {
			afterOffset = len(text)
		}
		segment = text[afterOffset:]
		segmentLower = lower[afterOffset:]
	}

	for _, needle := range r.afterAllLower {
		if !strings.Contains(segmentLower, needle) {
			return false
		}
	}
	if len(r.afterAnyLower) > 0 {
		found := false
		for _, needle := range r.afterAnyLower {
			if strings.Contains(segmentLower, needle) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	for _, re := range r.afterAllRe {
		if !re.MatchString(segmentLower) && !re.MatchString(segment) {
			return false
		}
	}
	for _, re := range r.afterNoneRe {
		if re.MatchString(segmentLower) || re.MatchString(segment) {
			return false
		}
	}
	for _, re := range r.allRe {
		if !re.MatchString(segment) {
			return false
		}
	}
	if len(r.anyRe) > 0 {
		found := false
		for _, re := range r.anyRe {
			if re.MatchString(segment) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	for _, re := range r.noneRe {
		if re.MatchString(segment) {
			return false
		}
	}
	return true
}

// OSCTitleTracker incrementally parses terminal window title OSC sequences
// (\x1b]0;<title>\x07, \x1b]2;<title>\x07, or ST-terminated \x1b\\) across arbitrary PTY chunks.
type OSCTitleTracker struct {
	pending []byte
	title   string
}

const maxOSCPendingBytes = 512

func (t *OSCTitleTracker) Title() string {
	return t.title
}

// Ingest scans a raw PTY byte chunk and returns (latestTitle, changed).
func (t *OSCTitleTracker) Ingest(chunk []byte) (string, bool) {
	if len(chunk) == 0 {
		return t.title, false
	}

	var buf []byte
	if len(t.pending) > 0 {
		buf = make([]byte, 0, len(t.pending)+len(chunk))
		buf = append(buf, t.pending...)
		buf = append(buf, chunk...)
		t.pending = t.pending[:0]
	} else {
		buf = chunk
	}

	changed := false
	i := 0
	for i < len(buf) {
		escIdx := bytes.IndexByte(buf[i:], 0x1b)
		if escIdx < 0 {
			break
		}
		pos := i + escIdx
		if pos+1 >= len(buf) {
			// Trailing ESC at end of chunk; keep for next chunk
			t.pending = append(t.pending[:0], buf[pos:]...)
			break
		}
		if buf[pos+1] != ']' {
			i = pos + 2
			continue
		}

		// Found ESC ] (OSC start). Find terminator: BEL (0x07) or ST (ESC \)
		bodyStart := pos + 2
		termIdx := -1
		termLen := 0
		for j := bodyStart; j < len(buf); j++ {
			if buf[j] == 0x07 {
				termIdx = j
				termLen = 1
				break
			}
			if buf[j] == 0x1b {
				if j+1 < len(buf) && buf[j+1] == '\\' {
					termIdx = j
					termLen = 2
					break
				}
				if j+1 >= len(buf) {
					// Incomplete ST terminator at end of chunk
					termIdx = -2
					break
				}
			}
		}

		if termIdx < 0 {
			// Incomplete OSC sequence; save tail up to maxOSCPendingBytes
			rem := buf[pos:]
			if len(rem) <= maxOSCPendingBytes {
				t.pending = append(t.pending[:0], rem...)
			}
			break
		}

		body := buf[bodyStart:termIdx]
		if semi := bytes.IndexByte(body, ';'); semi > 0 {
			code := string(body[:semi])
			if code == "0" || code == "2" {
				newTitle := strings.TrimSpace(string(body[semi+1:]))
				if newTitle != "" && newTitle != t.title {
					t.title = newTitle
					changed = true
				}
			}
		}

		i = termIdx + termLen
	}

	return t.title, changed
}
