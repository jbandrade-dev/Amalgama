package main

import (
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const (
	urlDetectorBufferLimit = 4096
	urlDetectorMaxTracked  = 8
)

var (
	urlOscPattern        = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	urlCursorMovePattern = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[CDGHf]`)
	urlCsiPattern        = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)
	urlSingleEscPattern  = regexp.MustCompile(`\x1b[@-_]`)
	urlControlPattern    = regexp.MustCompile(`[\x00-\x08\x0b-\x1f\x7f]`)
	urlCandidatePattern  = regexp.MustCompile(`(?i)\bhttps?://[^\s<>"'` + "`" + `\[\](){}]+`)
)

// AdvertisedURL represents a localhost/loopback server URL detected in a terminal stream.
type AdvertisedURL struct {
	URL  string `json:"url"`
	Port int    `json:"port"`
}

// URLDetector incrementally scans PTY output chunks for advertised localhost URLs,
// preserving incomplete line tails across chunks and inserting cursor-move guards
// (adapted from stablyai/orca advertised-url-parsing.ts) so skipped TUI cells cannot
// fuse adjacent text into bogus URLs.
type URLDetector struct {
	raw         string
	ignorePorts map[int]struct{}
	urls        []AdvertisedURL
}

func NewURLDetector(ignorePorts ...int) URLDetector {
	ignored := make(map[int]struct{}, len(ignorePorts))
	for _, p := range ignorePorts {
		if p > 0 {
			ignored[p] = struct{}{}
		}
	}
	return URLDetector{
		ignorePorts: ignored,
	}
}

func (d *URLDetector) URLs() []AdvertisedURL {
	if len(d.urls) == 0 {
		return nil
	}
	out := make([]AdvertisedURL, len(d.urls))
	copy(out, d.urls)
	return out
}

func (d *URLDetector) Ingest(chunk []byte) ([]AdvertisedURL, bool) {
	if len(chunk) == 0 {
		return d.URLs(), false
	}
	s := string(chunk)
	hasLineBreak := strings.ContainsAny(s, "\r\n")

	if len(s) >= urlDetectorBufferLimit {
		d.raw = s[len(s)-urlDetectorBufferLimit:]
	} else if len(d.raw)+len(s) > urlDetectorBufferLimit {
		keep := urlDetectorBufferLimit - len(s)
		d.raw = d.raw[len(d.raw)-keep:] + s
	} else {
		d.raw += s
	}

	if !hasLineBreak {
		return d.URLs(), false
	}

	lastBreak := strings.LastIndexAny(d.raw, "\r\n")
	if lastBreak < 0 {
		return d.URLs(), false
	}

	finalized := d.raw[:lastBreak+1]
	d.raw = d.raw[lastBreak+1:]
	return d.scanText(finalized)
}

// FlushTail scans any trailing line that did not end with a newline (e.g. once PTY goes quiet).
func (d *URLDetector) FlushTail() ([]AdvertisedURL, bool) {
	if d.raw == "" {
		return d.URLs(), false
	}
	text := d.raw
	return d.scanText(text)
}

func (d *URLDetector) scanText(raw string) ([]AdvertisedURL, bool) {
	if !mayContainHTTPURL(raw) {
		return d.URLs(), false
	}
	cleaned := stripTerminalControlsForURL(raw)
	candidates := urlCandidatePattern.FindAllString(cleaned, 32)
	if len(candidates) == 0 {
		return d.URLs(), false
	}

	changed := false
	for _, cand := range candidates {
		norm, port, ok := parseLocalhostURL(cand)
		if !ok {
			continue
		}
		if _, ignored := d.ignorePorts[port]; ignored {
			continue
		}
		if d.recordURL(AdvertisedURL{URL: norm, Port: port}) {
			changed = true
		}
	}
	return d.URLs(), changed
}

func (d *URLDetector) recordURL(item AdvertisedURL) bool {
	for i, existing := range d.urls {
		if existing.Port == item.Port {
			if existing.URL == item.URL && i == 0 {
				return false
			}
			// Move updated/refreshed port to front (most recent)
			d.urls = append(d.urls[:i], d.urls[i+1:]...)
			d.urls = append([]AdvertisedURL{item}, d.urls...)
			return true
		}
	}
	d.urls = append([]AdvertisedURL{item}, d.urls...)
	if len(d.urls) > urlDetectorMaxTracked {
		d.urls = d.urls[:urlDetectorMaxTracked]
	}
	return true
}

func mayContainHTTPURL(s string) bool {
	return (strings.Contains(s, "http") || strings.Contains(s, "HTTP") || strings.Contains(s, "Http")) &&
		strings.Contains(s, ":") &&
		strings.Contains(s, "/")
}

func stripTerminalControlsForURL(raw string) string {
	s := urlOscPattern.ReplaceAllString(raw, " ")
	// Insert '[' guard on cursor movement so skipped cells cannot merge text into a URL
	s = urlCursorMovePattern.ReplaceAllString(s, "[")
	s = urlCsiPattern.ReplaceAllString(s, "")
	s = urlSingleEscPattern.ReplaceAllString(s, "")
	s = urlControlPattern.ReplaceAllString(s, "")
	return s
}

func parseLocalhostURL(raw string) (string, int, bool) {
	trimmed := strings.TrimRight(raw, ".,;:!?)'\"")
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", 0, false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", 0, false
	}
	host := strings.ToLower(u.Hostname())
	portStr := u.Port()
	if portStr == "" {
		return "", 0, false
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return "", 0, false
	}

	switch host {
	case "localhost", "127.0.0.1", "::1", "0.0.0.0":
		// Normalize 0.0.0.0 and ::1 to localhost for iframe/webview compatibility
		previewHost := host
		if host == "0.0.0.0" || host == "::1" {
			previewHost = "localhost"
		}
		pathPart := u.EscapedPath()
		if pathPart == "/" {
			pathPart = ""
		}
		normalized := fmt.Sprintf("%s://%s:%d%s", scheme, previewHost, port, pathPart)
		if u.RawQuery != "" {
			normalized += "?" + u.RawQuery
		}
		return normalized, port, true
	default:
		return "", 0, false
	}
}
