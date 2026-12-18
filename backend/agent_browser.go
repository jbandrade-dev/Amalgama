package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

type AgentBrowserStatus struct {
	CLIAvailable bool   `json:"cliAvailable"`
	CLIPath      string `json:"cliPath,omitempty"`
	BridgeMode   string `json:"bridgeMode"`
	LoopbackOnly bool   `json:"loopbackOnly"`
}

type BrowserActionRequest struct {
	Mode   string `json:"mode,omitempty"` // "auto" | "bridge" | "cli" | "http"
	Action string `json:"action"`         // "snapshot" | "open" | "click" | "fill"
	NodeID string `json:"nodeId,omitempty"`
	URL    string `json:"url,omitempty"`
	Ref    string `json:"ref,omitempty"`
	Value  string `json:"value,omitempty"`
}

type BrowserSnapshotElement struct {
	Ref   string `json:"ref"`
	Role  string `json:"role"`
	Name  string `json:"name"`
	Href  string `json:"href,omitempty"`
	Input string `json:"inputType,omitempty"`
}

type BrowserActionResult struct {
	Ok       bool                     `json:"ok"`
	Source   string                   `json:"source"`
	URL      string                   `json:"url,omitempty"`
	Title    string                   `json:"title,omitempty"`
	Elements []BrowserSnapshotElement `json:"elements"`
	RawText  string                   `json:"rawText,omitempty"`
	Message  string                   `json:"message,omitempty"`
}

type wsBridgeReply struct {
	Result BrowserActionResult
	Error  string
}

type AgentBrowserBridge struct {
	broadcast  BroadcastFunc
	hasClients func() bool
	mu         sync.Mutex
	pending    map[string]chan wsBridgeReply
	httpClient *http.Client
}

func newAgentBrowserBridge(broadcast BroadcastFunc, hasClients func() bool) *AgentBrowserBridge {
	return &AgentBrowserBridge{
		broadcast:  broadcast,
		hasClients: hasClients,
		pending:    make(map[string]chan wsBridgeReply),
		httpClient: &http.Client{Timeout: 4 * time.Second},
	}
}

func ValidateLoopbackBrowserURL(rawURL string) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return errors.New("browser URL is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return errors.New("access denied: only http/https loopback URLs are allowed")
	}
	host := strings.ToLower(u.Hostname())
	if host != "localhost" && host != "127.0.0.1" && host != "::1" {
		return fmt.Errorf("access denied: non-loopback host %q blocked by Agent Browser policy", host)
	}
	return nil
}

func (b *AgentBrowserBridge) Status() AgentBrowserStatus {
	cliPath, err := exec.LookPath("agent-browser")
	available := err == nil && cliPath != ""
	mode := "electron-bridge+http"
	if available {
		mode = "cli+electron-bridge"
	}
	return AgentBrowserStatus{
		CLIAvailable: available,
		CLIPath:      cliPath,
		BridgeMode:   mode,
		LoopbackOnly: true,
	}
}

func (b *AgentBrowserBridge) HandleWSBridgeResponse(requestID string, rawResult json.RawMessage, errMsg string) {
	if requestID == "" {
		return
	}
	b.mu.Lock()
	ch := b.pending[requestID]
	delete(b.pending, requestID)
	b.mu.Unlock()
	if ch == nil {
		return
	}
	var res BrowserActionResult
	if len(rawResult) > 0 {
		_ = json.Unmarshal(rawResult, &res)
	}
	ch <- wsBridgeReply{Result: res, Error: errMsg}
	close(ch)
}

func randomBridgeReqID() string {
	buf := make([]byte, 5)
	_, _ = rand.Read(buf)
	return "br_" + hex.EncodeToString(buf)
}

var (
	htmlTitleRe  = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	htmlLinkRe   = regexp.MustCompile(`(?is)<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)</a>`)
	htmlButtonRe = regexp.MustCompile(`(?is)<button\b[^>]*>(.*?)</button>`)
	htmlInputRe  = regexp.MustCompile(`(?is)<input\b([^>]*)/?>`)
	htmlTagStrip = regexp.MustCompile(`<[^>]+>`)
)

func stripTagsCompact(raw string) string {
	cleaned := htmlTagStrip.ReplaceAllString(raw, " ")
	fields := strings.Fields(cleaned)
	return strings.TrimSpace(strings.Join(fields, " "))
}

func inspectLoopbackHTTP(ctx context.Context, client *http.Client, targetURL string) (BrowserActionResult, error) {
	if err := ValidateLoopbackBrowserURL(targetURL); err != nil {
		return BrowserActionResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return BrowserActionResult{}, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return BrowserActionResult{}, err
	}
	defer resp.Body.Close()

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return BrowserActionResult{}, err
	}
	html := string(bodyBytes)

	title := ""
	if m := htmlTitleRe.FindStringSubmatch(html); len(m) > 1 {
		title = stripTagsCompact(m[1])
	}

	elements := make([]BrowserSnapshotElement, 0, 24)
	nextIdx := 1
	addElem := func(role, name, href, inputType string) {
		if len(elements) >= 40 {
			return
		}
		if name == "" && href == "" && inputType == "" {
			return
		}
		elements = append(elements, BrowserSnapshotElement{
			Ref:   fmt.Sprintf("@e%d", nextIdx),
			Role:  role,
			Name:  name,
			Href:  href,
			Input: inputType,
		})
		nextIdx++
	}

	for _, m := range htmlLinkRe.FindAllStringSubmatch(html, 20) {
		addElem("link", stripTagsCompact(m[2]), strings.TrimSpace(m[1]), "")
	}
	for _, m := range htmlButtonRe.FindAllStringSubmatch(html, 20) {
		addElem("button", stripTagsCompact(m[1]), "", "")
	}
	for _, m := range htmlInputRe.FindAllStringSubmatch(html, 15) {
		attrs := m[1]
		addElem("textbox", attrs, "", "input")
	}

	var rawLines []string
	for _, el := range elements {
		rawLines = append(rawLines, fmt.Sprintf("%s [%s] %s", el.Ref, el.Role, el.Name))
	}

	return BrowserActionResult{
		Ok:       resp.StatusCode >= 200 && resp.StatusCode < 400,
		Source:   "loopback-http",
		URL:      targetURL,
		Title:    title,
		Elements: elements,
		RawText:  strings.Join(rawLines, "\n"),
		Message:  fmt.Sprintf("HTTP %d snapshot (%d interactive elements)", resp.StatusCode, len(elements)),
	}, nil
}

var cliRefLineRe = regexp.MustCompile(`(@e\d+)\s*\[([^\]]+)\]\s*(.*)`)

func (b *AgentBrowserBridge) runCLIAction(ctx context.Context, cliPath string, req BrowserActionRequest) (BrowserActionResult, error) {
	action := strings.ToLower(strings.TrimSpace(req.Action))
	runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	var cmdArgs []string
	switch action {
	case "open":
		if err := ValidateLoopbackBrowserURL(req.URL); err != nil {
			return BrowserActionResult{}, err
		}
		cmdArgs = []string{"open", req.URL}
	case "snapshot", "":
		if req.URL != "" {
			if err := ValidateLoopbackBrowserURL(req.URL); err != nil {
				return BrowserActionResult{}, err
			}
			_ = exec.CommandContext(runCtx, cliPath, "open", req.URL).Run()
		}
		cmdArgs = []string{"snapshot", "-i"}
	case "click":
		if strings.TrimSpace(req.Ref) == "" {
			return BrowserActionResult{}, errors.New("ref is required for click")
		}
		cmdArgs = []string{"click", strings.TrimSpace(req.Ref)}
	case "fill":
		if strings.TrimSpace(req.Ref) == "" {
			return BrowserActionResult{}, errors.New("ref is required for fill")
		}
		cmdArgs = []string{"fill", strings.TrimSpace(req.Ref), req.Value}
	default:
		return BrowserActionResult{}, fmt.Errorf("unsupported browser action %q", action)
	}

	cmd := exec.CommandContext(runCtx, cliPath, cmdArgs...)
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		return BrowserActionResult{Ok: false, Source: "agent-browser-cli", URL: req.URL, RawText: text, Elements: []BrowserSnapshotElement{}}, fmt.Errorf("agent-browser %s failed: %w", action, err)
	}

	elements := make([]BrowserSnapshotElement, 0)
	for _, line := range strings.Split(text, "\n") {
		if m := cliRefLineRe.FindStringSubmatch(line); len(m) == 4 {
			elements = append(elements, BrowserSnapshotElement{
				Ref:  m[1],
				Role: strings.TrimSpace(m[2]),
				Name: strings.TrimSpace(m[3]),
			})
		}
	}

	return BrowserActionResult{
		Ok:       true,
		Source:   "agent-browser-cli",
		URL:      req.URL,
		Elements: elements,
		RawText:  text,
		Message:  fmt.Sprintf("agent-browser %s ok", action),
	}, nil
}

func (b *AgentBrowserBridge) ExecuteAction(ctx context.Context, req BrowserActionRequest) (BrowserActionResult, error) {
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action == "" {
		action = "snapshot"
	}
	req.Action = action

	if req.URL != "" {
		if err := ValidateLoopbackBrowserURL(req.URL); err != nil {
			return BrowserActionResult{}, err
		}
	}

	status := b.Status()
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "auto"
	}

	if mode == "cli" || (mode == "auto" && status.CLIAvailable && strings.TrimSpace(req.NodeID) == "") {
		if !status.CLIAvailable {
			return BrowserActionResult{}, errors.New("agent-browser CLI is not installed in PATH")
		}
		return b.runCLIAction(ctx, status.CLIPath, req)
	}

	if mode != "http" && b.broadcast != nil && b.hasClients != nil && b.hasClients() {
		reqID := randomBridgeReqID()
		ch := make(chan wsBridgeReply, 1)
		b.mu.Lock()
		b.pending[reqID] = ch
		b.mu.Unlock()

		b.broadcast(map[string]any{
			"type":      "browser_bridge_req",
			"requestId": reqID,
			"nodeId":    req.NodeID,
			"action":    req.Action,
			"url":       req.URL,
			"ref":       req.Ref,
			"value":     req.Value,
		})

		select {
		case reply, ok := <-ch:
			if ok && reply.Error == "" && reply.Result.Ok {
				if reply.Result.Elements == nil {
					reply.Result.Elements = []BrowserSnapshotElement{}
				}
				return reply.Result, nil
			}
			if ok && reply.Error != "" && req.URL == "" {
				return BrowserActionResult{}, errors.New(reply.Error)
			}
		case <-time.After(3500 * time.Millisecond):
			b.mu.Lock()
			delete(b.pending, reqID)
			b.mu.Unlock()
		case <-ctx.Done():
			b.mu.Lock()
			delete(b.pending, reqID)
			b.mu.Unlock()
			return BrowserActionResult{}, ctx.Err()
		}
	}

	if req.URL != "" && (action == "snapshot" || action == "open") {
		return inspectLoopbackHTTP(ctx, b.httpClient, req.URL)
	}

	return BrowserActionResult{}, errors.New("no active Electron preview card connected and no loopback URL fallback provided")
}
