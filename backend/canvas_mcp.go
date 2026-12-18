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
	"strings"
	"sync"
	"time"
)

type canvasPosition struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type canvasStyle struct {
	Width  float64 `json:"width,omitempty"`
	Height float64 `json:"height,omitempty"`
}

type canvasNodeState struct {
	ID         string         `json:"id"`
	Type       string         `json:"type"`
	DragHandle string         `json:"dragHandle,omitempty"`
	Position   canvasPosition `json:"position"`
	Style      *canvasStyle   `json:"style,omitempty"`
	Data       map[string]any `json:"data"`
}

type canvasEdgeState struct {
	ID       string `json:"id"`
	Source   string `json:"source"`
	Target   string `json:"target"`
	Label    string `json:"label,omitempty"`
	Type     string `json:"type,omitempty"`
	Animated bool   `json:"animated,omitempty"`
}

type canvasBoardState struct {
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	Cwd       string            `json:"cwd"`
	Nodes     []canvasNodeState `json:"nodes"`
	Edges     []canvasEdgeState `json:"edges"`
	CreatedAt int64             `json:"createdAt"`
}

type canvasPlanSection struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Content string `json:"content"`
}

type canvasPlanApproval struct {
	Revision   int   `json:"revision"`
	ApprovedAt int64 `json:"approvedAt"`
}

type canvasPlanArtifact struct {
	ID                 string              `json:"id"`
	Title              string              `json:"title"`
	BoardID            string              `json:"boardId"`
	NodeID             string              `json:"nodeId,omitempty"`
	Revision           int                 `json:"revision"`
	Sections           []canvasPlanSection `json:"sections"`
	Comments           []map[string]any    `json:"comments"`
	Approval           *canvasPlanApproval `json:"approval"`
	SupersededApproval *canvasPlanApproval `json:"supersededApproval,omitempty"`
	UpdatedAt          int64               `json:"updatedAt"`
}

type canvasPersistedState struct {
	Version        int                  `json:"version"`
	ActiveBoardID  string               `json:"activeBoardId"`
	ThemeSlug      string               `json:"themeSlug"`
	ColorMode      string               `json:"colorMode"`
	Boards         []canvasBoardState   `json:"boards"`
	WebChatPresets []map[string]any     `json:"webChatPresets,omitempty"`
	Plans          []canvasPlanArtifact `json:"plans,omitempty"`
}

type MCPToolDescriptor struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Safety      string         `json:"safety"`
	InputSchema map[string]any `json:"inputSchema"`
}

type CanvasMCPServer struct {
	stateMu      sync.Mutex
	rootDir      string
	stateStore   *StateStore
	sessions     *SessionManager
	acp          *ACPManager
	browser      *AgentBrowserBridge
	broadcast    BroadcastFunc
	endpointPort string
	sessionToken string
}

func newCanvasMCPServer(
	rootDir string,
	stateStore *StateStore,
	sessions *SessionManager,
	acp *ACPManager,
	browser *AgentBrowserBridge,
	broadcast BroadcastFunc,
	endpointPort string,
	sessionToken string,
) *CanvasMCPServer {
	return &CanvasMCPServer{
		rootDir:      rootDir,
		stateStore:   stateStore,
		sessions:     sessions,
		acp:          acp,
		browser:      browser,
		broadcast:    broadcast,
		endpointPort: endpointPort,
		sessionToken: sessionToken,
	}
}

func randomMCPID(prefix string) string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return fmt.Sprintf("%s_%d_%s", prefix, time.Now().UnixMilli(), hex.EncodeToString(b))
}

func defaultSizeForCardType(cardType string) (float64, float64) {
	switch cardType {
	case "codeNode":
		return 560, 420
	case "diagramNode":
		return 640, 460
	case "webPreviewNode":
		return 560, 420
	case "noteNode":
		return 380, 260
	default:
		return 480, 320
	}
}

func FindFreePlacement(nodes []canvasNodeState, width, height float64) (float64, float64) {
	if width <= 0 {
		width = 480
	}
	if height <= 0 {
		height = 320
	}
	const margin = 40.0
	const startX = 60.0
	const startY = 60.0
	const stepX = 220.0
	const stepY = 180.0

	overlaps := func(x, y float64) bool {
		for _, n := range nodes {
			nw := 480.0
			nh := 320.0
			if n.Style != nil {
				if n.Style.Width > 0 {
					nw = n.Style.Width
				}
				if n.Style.Height > 0 {
					nh = n.Style.Height
				}
			}
			nx := n.Position.X
			ny := n.Position.Y
			if x < nx+nw+margin && x+width+margin > nx && y < ny+nh+margin && y+height+margin > ny {
				return true
			}
		}
		return false
	}

	for row := 0; row < 25; row++ {
		for col := 0; col < 6; col++ {
			candX := startX + float64(col)*stepX
			candY := startY + float64(row)*stepY
			if !overlaps(candX, candY) {
				return candX, candY
			}
		}
	}

	maxY := startY
	for _, n := range nodes {
		nh := 320.0
		if n.Style != nil && n.Style.Height > 0 {
			nh = n.Style.Height
		}
		if n.Position.Y+nh+margin > maxY {
			maxY = n.Position.Y + nh + margin
		}
	}
	return startX, maxY
}

func (m *CanvasMCPServer) loadStateLocked() canvasPersistedState {
	raw := m.stateStore.Load()
	var st canvasPersistedState
	if len(raw) > 0 && json.Unmarshal(raw, &st) == nil && len(st.Boards) > 0 {
		if st.Version == 0 {
			st.Version = 2
		}
		if st.ThemeSlug == "" {
			st.ThemeSlug = "gothic"
		}
		if st.ColorMode == "" {
			st.ColorMode = "dark"
		}
		if st.ActiveBoardID == "" {
			st.ActiveBoardID = st.Boards[0].ID
		}
		return st
	}
	return canvasPersistedState{
		Version:       2,
		ActiveBoardID: "board_default",
		ThemeSlug:     "gothic",
		ColorMode:     "dark",
		Boards: []canvasBoardState{
			{
				ID:        "board_default",
				Name:      "Main Canvas",
				Cwd:       m.rootDir,
				Nodes:     []canvasNodeState{},
				Edges:     []canvasEdgeState{},
				CreatedAt: time.Now().UnixMilli(),
			},
		},
		Plans: []canvasPlanArtifact{},
	}
}

func (m *CanvasMCPServer) saveAndBroadcastLocked(st canvasPersistedState) error {
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := m.stateStore.Save(json.RawMessage(raw)); err != nil {
		return err
	}
	if m.broadcast != nil {
		m.broadcast(map[string]any{
			"type":   "canvas_sync",
			"reason": "mcp",
			"state":  st,
		})
	}
	return nil
}

func findBoardIndex(st *canvasPersistedState, boardID string) (int, error) {
	targetID := strings.TrimSpace(boardID)
	if targetID == "" {
		targetID = st.ActiveBoardID
	}
	for i := range st.Boards {
		if st.Boards[i].ID == targetID {
			return i, nil
		}
	}
	if targetID == "" && len(st.Boards) > 0 {
		return 0, nil
	}
	return -1, fmt.Errorf("board %q not found", targetID)
}

func isAllowedMCPVisualCardType(cardType string) bool {
	switch cardType {
	case "noteNode", "codeNode", "diagramNode", "webPreviewNode":
		return true
	default:
		return false
	}
}

func (m *CanvasMCPServer) ToolDescriptors() []MCPToolDescriptor {
	return []MCPToolDescriptor{
		{
			Name:        "canvas_list_boards",
			Description: "List all workspace boards, active board ID, and plan summaries.",
			Safety:      "Read-Only",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
		{
			Name:        "canvas_list_cards",
			Description: "List cards and connections on a board without exposing raw secrets.",
			Safety:      "Read-Only",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"boardId": map[string]any{"type": "string", "description": "Optional board ID (defaults to active board)"},
				},
			},
		},
		{
			Name:        "canvas_create_card",
			Description: "Create a visual card (noteNode, codeNode, diagramNode, or webPreviewNode) with automatic collision-free placement. Cannot spawn shell/terminal processes.",
			Safety:      "Visual Write",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"type"},
				"properties": map[string]any{
					"boardId":  map[string]any{"type": "string"},
					"type":     map[string]any{"type": "string", "enum": []string{"noteNode", "codeNode", "diagramNode", "webPreviewNode"}},
					"title":    map[string]any{"type": "string"},
					"content":  map[string]any{"type": "string"},
					"code":     map[string]any{"type": "string"},
					"language": map[string]any{"type": "string"},
					"filePath": map[string]any{"type": "string"},
					"url":      map[string]any{"type": "string"},
					"tone":     map[string]any{"type": "string"},
					"x":        map[string]any{"type": "number"},
					"y":        map[string]any{"type": "number"},
				},
			},
		},
		{
			Name:        "canvas_update_card",
			Description: "Update title, code, Mermaid diagram, note content, URL, or position of an existing visual card.",
			Safety:      "Visual Write",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"cardId"},
				"properties": map[string]any{
					"boardId":  map[string]any{"type": "string"},
					"cardId":   map[string]any{"type": "string"},
					"title":    map[string]any{"type": "string"},
					"content":  map[string]any{"type": "string"},
					"code":     map[string]any{"type": "string"},
					"language": map[string]any{"type": "string"},
					"filePath": map[string]any{"type": "string"},
					"url":      map[string]any{"type": "string"},
					"x":        map[string]any{"type": "number"},
					"y":        map[string]any{"type": "number"},
				},
			},
		},
		{
			Name:        "canvas_delete_card",
			Description: "Remove a visual card (noteNode, codeNode, diagramNode, webPreviewNode) and its attached edges.",
			Safety:      "Visual Write",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"cardId"},
				"properties": map[string]any{
					"boardId": map[string]any{"type": "string"},
					"cardId":  map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "canvas_connect_cards",
			Description: "Connect two cards on a board with an optional edge label.",
			Safety:      "Visual Write",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"sourceId", "targetId"},
				"properties": map[string]any{
					"boardId":  map[string]any{"type": "string"},
					"sourceId": map[string]any{"type": "string"},
					"targetId": map[string]any{"type": "string"},
					"label":    map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "canvas_list_agents",
			Description: "List active PTY terminal agents and structured ACP sessions.",
			Safety:      "Read-Only",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
		{
			Name:        "canvas_propose_plan",
			Description: "Create or revise a Plan Canvas artifact for operator review. Revising increments revision and invalidates prior approvals.",
			Safety:      "Plan Proposal",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"title", "sections"},
				"properties": map[string]any{
					"planId":  map[string]any{"type": "string"},
					"boardId": map[string]any{"type": "string"},
					"title":   map[string]any{"type": "string"},
					"sections": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type":       "object",
							"required":   []string{"title", "content"},
							"properties": map[string]any{"title": map[string]any{"type": "string"}, "content": map[string]any{"type": "string"}},
						},
					},
				},
			},
		},
		{
			Name:        "canvas_browser_snapshot",
			Description: "Capture compact interactive @eN accessibility refs from a localhost/loopback WebPreview card or URL.",
			Safety:      "Loopback Browser",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"url":    map[string]any{"type": "string", "description": "Loopback URL (http://localhost:... or http://127.0.0.1:...)"},
					"nodeId": map[string]any{"type": "string", "description": "Optional WebPreview node ID"},
					"mode":   map[string]any{"type": "string", "enum": []string{"auto", "bridge", "cli", "http"}},
				},
			},
		},
	}
}

func (m *CanvasMCPServer) BuildConfigSummary() map[string]any {
	port := m.endpointPort
	if port == "" {
		port = "4578"
	}
	endpoint := fmt.Sprintf("http://127.0.0.1:%s/mcp", port)
	return map[string]any{
		"endpoint":    endpoint,
		"stdioScript": "server/canvas-mcp-stdio.mjs",
		"tools":       m.ToolDescriptors(),
		"clientSnippet": map[string]any{
			"mcpServers": map[string]any{
				"canvas-infinity": map[string]any{
					"command": "node",
					"args":    []string{"server/canvas-mcp-stdio.mjs"},
					"env": map[string]string{
						"CANVAS_MCP_URL":       endpoint,
						"CANVAS_SESSION_TOKEN": "<agent token: CANVAS_HOOK_TOKEN inside a Canvas terminal>",
					},
				},
			},
		},
	}
}

func (m *CanvasMCPServer) CallTool(ctx context.Context, name string, rawArgs json.RawMessage) (any, error) {
	args := make(map[string]any)
	if len(rawArgs) > 0 {
		if err := json.Unmarshal(rawArgs, &args); err != nil {
			return nil, fmt.Errorf("invalid arguments JSON: %w", err)
		}
	}

	getStr := func(k string) string {
		if v, ok := args[k].(string); ok {
			return v
		}
		return ""
	}
	getFloat := func(k string) (float64, bool) {
		if v, ok := args[k].(float64); ok {
			return v, true
		}
		return 0, false
	}

	switch name {
	case "canvas_list_boards":
		m.stateMu.Lock()
		st := m.loadStateLocked()
		m.stateMu.Unlock()

		boards := make([]map[string]any, 0, len(st.Boards))
		for _, b := range st.Boards {
			boards = append(boards, map[string]any{
				"id":        b.ID,
				"name":      b.Name,
				"cwd":       b.Cwd,
				"nodeCount": len(b.Nodes),
				"edgeCount": len(b.Edges),
			})
		}
		plans := make([]map[string]any, 0, len(st.Plans))
		for _, p := range st.Plans {
			approvedRev := 0
			if p.Approval != nil {
				approvedRev = p.Approval.Revision
			}
			plans = append(plans, map[string]any{
				"id":               p.ID,
				"title":            p.Title,
				"boardId":          p.BoardID,
				"revision":         p.Revision,
				"approvedRevision": approvedRev,
				"sectionCount":     len(p.Sections),
			})
		}
		return map[string]any{
			"activeBoardId": st.ActiveBoardID,
			"boards":        boards,
			"plans":         plans,
		}, nil

	case "canvas_list_cards":
		m.stateMu.Lock()
		st := m.loadStateLocked()
		m.stateMu.Unlock()

		bIdx, err := findBoardIndex(&st, getStr("boardId"))
		if err != nil {
			return nil, err
		}
		board := st.Boards[bIdx]
		cards := make([]map[string]any, 0, len(board.Nodes))
		for _, n := range board.Nodes {
			summary := map[string]any{
				"id":       n.ID,
				"type":     n.Type,
				"position": n.Position,
			}
			if n.Data != nil {
				if title, ok := n.Data["title"]; ok {
					summary["title"] = title
				}
				if state, ok := n.Data["state"]; ok {
					summary["state"] = state
				}
				if lang, ok := n.Data["language"]; ok {
					summary["language"] = lang
				}
				if fp, ok := n.Data["filePath"]; ok {
					summary["filePath"] = fp
				}
				if u, ok := n.Data["url"]; ok {
					summary["url"] = u
				}
			}
			cards = append(cards, summary)
		}
		return map[string]any{
			"boardId": board.ID,
			"name":    board.Name,
			"cards":   cards,
			"edges":   board.Edges,
		}, nil

	case "canvas_create_card":
		cardType := strings.TrimSpace(getStr("type"))
		if cardType == "terminalNode" || strings.EqualFold(cardType, "terminal") || strings.EqualFold(cardType, "shell") {
			return nil, errors.New("policy_denied: creating terminalNode or executing shells via MCP is forbidden; use canvas_propose_plan so the operator reviews and launches terminals explicitly")
		}
		if !isAllowedMCPVisualCardType(cardType) {
			return nil, fmt.Errorf("unsupported card type %q (allowed: noteNode, codeNode, diagramNode, webPreviewNode)", cardType)
		}

		m.stateMu.Lock()
		defer m.stateMu.Unlock()
		st := m.loadStateLocked()
		bIdx, err := findBoardIndex(&st, getStr("boardId"))
		if err != nil {
			return nil, err
		}

		w, h := defaultSizeForCardType(cardType)
		posX, hasX := getFloat("x")
		posY, hasY := getFloat("y")
		if !hasX || !hasY {
			autoX, autoY := FindFreePlacement(st.Boards[bIdx].Nodes, w, h)
			if !hasX {
				posX = autoX
			}
			if !hasY {
				posY = autoY
			}
		}

		var cardID string
		var data map[string]any
		switch cardType {
		case "noteNode":
			cardID = randomMCPID("note")
			title := strings.TrimSpace(getStr("title"))
			if title == "" {
				title = "Agent Note"
			}
			tone := strings.TrimSpace(getStr("tone"))
			if tone == "" {
				tone = "blue"
			}
			data = map[string]any{
				"id":      cardID,
				"title":   title,
				"content": getStr("content"),
				"tone":    tone,
			}
		case "codeNode":
			cardID = randomMCPID("code")
			title := strings.TrimSpace(getStr("title"))
			if title == "" {
				title = "Code Snippet"
			}
			lang := strings.TrimSpace(getStr("language"))
			if lang == "" {
				lang = "typescript"
			}
			code := getStr("code")
			if code == "" {
				code = getStr("content")
			}
			data = map[string]any{
				"id":       cardID,
				"title":    title,
				"language": lang,
				"code":     code,
			}
			if fp := strings.TrimSpace(getStr("filePath")); fp != "" {
				data["filePath"] = fp
			}
		case "diagramNode":
			cardID = randomMCPID("diagram")
			title := strings.TrimSpace(getStr("title"))
			if title == "" {
				title = "Architecture Diagram"
			}
			code := strings.TrimSpace(getStr("code"))
			if code == "" {
				code = strings.TrimSpace(getStr("content"))
			}
			if code == "" {
				code = "flowchart TD\n  A[Operator] --> B[Canvas MCP]\n  B --> C[Visual Card]"
			}
			data = map[string]any{
				"id":       cardID,
				"title":    title,
				"code":     code,
				"viewMode": "split",
			}
		case "webPreviewNode":
			cardID = randomMCPID("web")
			targetURL := strings.TrimSpace(getStr("url"))
			if targetURL == "" {
				targetURL = "http://localhost:3000"
			}
			title := strings.TrimSpace(getStr("title"))
			if title == "" {
				title = "Web Preview"
			}
			data = map[string]any{
				"id":           cardID,
				"title":        title,
				"url":          targetURL,
				"viewportMode": "responsive",
			}
		}

		newNode := canvasNodeState{
			ID:         cardID,
			Type:       cardType,
			DragHandle: ".node-drag-handle",
			Position:   canvasPosition{X: posX, Y: posY},
			Style:      &canvasStyle{Width: w, Height: h},
			Data:       data,
		}
		st.Boards[bIdx].Nodes = append(st.Boards[bIdx].Nodes, newNode)
		if err := m.saveAndBroadcastLocked(st); err != nil {
			return nil, err
		}
		return map[string]any{"boardId": st.Boards[bIdx].ID, "card": newNode}, nil

	case "canvas_update_card":
		cardID := strings.TrimSpace(getStr("cardId"))
		if cardID == "" {
			return nil, errors.New("cardId is required")
		}

		m.stateMu.Lock()
		defer m.stateMu.Unlock()
		st := m.loadStateLocked()
		bIdx, err := findBoardIndex(&st, getStr("boardId"))
		if err != nil {
			return nil, err
		}

		nodeIdx := -1
		for i := range st.Boards[bIdx].Nodes {
			if st.Boards[bIdx].Nodes[i].ID == cardID {
				nodeIdx = i
				break
			}
		}
		if nodeIdx < 0 {
			return nil, fmt.Errorf("card %q not found on board %s", cardID, st.Boards[bIdx].ID)
		}
		node := &st.Boards[bIdx].Nodes[nodeIdx]
		if !isAllowedMCPVisualCardType(node.Type) {
			return nil, fmt.Errorf("policy_denied: card type %q cannot be mutated via MCP", node.Type)
		}
		if node.Data == nil {
			node.Data = map[string]any{"id": node.ID}
		}
		for _, field := range []string{"title", "content", "code", "language", "filePath", "url", "tone"} {
			if raw, ok := args[field]; ok {
				node.Data[field] = raw
			}
		}
		if posX, ok := getFloat("x"); ok {
			node.Position.X = posX
		}
		if posY, ok := getFloat("y"); ok {
			node.Position.Y = posY
		}
		if err := m.saveAndBroadcastLocked(st); err != nil {
			return nil, err
		}
		return map[string]any{"boardId": st.Boards[bIdx].ID, "card": *node}, nil

	case "canvas_delete_card":
		cardID := strings.TrimSpace(getStr("cardId"))
		if cardID == "" {
			return nil, errors.New("cardId is required")
		}
		m.stateMu.Lock()
		defer m.stateMu.Unlock()
		st := m.loadStateLocked()
		bIdx, err := findBoardIndex(&st, getStr("boardId"))
		if err != nil {
			return nil, err
		}

		nodes := st.Boards[bIdx].Nodes
		filtered := make([]canvasNodeState, 0, len(nodes))
		found := false
		for _, n := range nodes {
			if n.ID == cardID {
				if !isAllowedMCPVisualCardType(n.Type) {
					return nil, fmt.Errorf("policy_denied: cannot delete %q card via MCP", n.Type)
				}
				found = true
				continue
			}
			filtered = append(filtered, n)
		}
		if !found {
			return nil, fmt.Errorf("card %q not found", cardID)
		}
		st.Boards[bIdx].Nodes = filtered

		edges := make([]canvasEdgeState, 0, len(st.Boards[bIdx].Edges))
		for _, e := range st.Boards[bIdx].Edges {
			if e.Source == cardID || e.Target == cardID {
				continue
			}
			edges = append(edges, e)
		}
		st.Boards[bIdx].Edges = edges
		if err := m.saveAndBroadcastLocked(st); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "deletedCardId": cardID}, nil

	case "canvas_connect_cards":
		src := strings.TrimSpace(getStr("sourceId"))
		dst := strings.TrimSpace(getStr("targetId"))
		if src == "" || dst == "" {
			return nil, errors.New("sourceId and targetId are required")
		}
		m.stateMu.Lock()
		defer m.stateMu.Unlock()
		st := m.loadStateLocked()
		bIdx, err := findBoardIndex(&st, getStr("boardId"))
		if err != nil {
			return nil, err
		}
		hasSrc, hasDst := false, false
		for _, n := range st.Boards[bIdx].Nodes {
			if n.ID == src {
				hasSrc = true
			}
			if n.ID == dst {
				hasDst = true
			}
		}
		if !hasSrc || !hasDst {
			return nil, errors.New("sourceId and targetId must both exist on the target board")
		}
		edge := canvasEdgeState{
			ID:       randomMCPID("edge"),
			Source:   src,
			Target:   dst,
			Label:    strings.TrimSpace(getStr("label")),
			Animated: true,
		}
		st.Boards[bIdx].Edges = append(st.Boards[bIdx].Edges, edge)
		if err := m.saveAndBroadcastLocked(st); err != nil {
			return nil, err
		}
		return map[string]any{"boardId": st.Boards[bIdx].ID, "edge": edge}, nil

	case "canvas_list_agents":
		var ptyList []SessionSnapshot
		if m.sessions != nil {
			ptyList = m.sessions.ListSnapshots(false)
		}
		var acpList []ACPSessionSnapshot
		if m.acp != nil {
			acpList = m.acp.ListSessions()
		}
		return map[string]any{
			"ptySessions": ptyList,
			"acpSessions": acpList,
		}, nil

	case "canvas_propose_plan":
		title := strings.TrimSpace(getStr("title"))
		if title == "" {
			return nil, errors.New("title is required")
		}
		rawSecs, ok := args["sections"].([]any)
		if !ok || len(rawSecs) == 0 {
			return nil, errors.New("sections array with at least one section is required")
		}
		sections := make([]canvasPlanSection, 0, len(rawSecs))
		for i, item := range rawSecs {
			secMap, ok := item.(map[string]any)
			if !ok {
				continue
			}
			secTitle, _ := secMap["title"].(string)
			secContent, _ := secMap["content"].(string)
			if strings.TrimSpace(secTitle) == "" {
				secTitle = fmt.Sprintf("Section %d", i+1)
			}
			sections = append(sections, canvasPlanSection{
				ID:      randomMCPID("sec"),
				Title:   strings.TrimSpace(secTitle),
				Content: secContent,
			})
		}
		if len(sections) == 0 {
			return nil, errors.New("valid plan sections required")
		}

		m.stateMu.Lock()
		defer m.stateMu.Unlock()
		st := m.loadStateLocked()
		bIdx, err := findBoardIndex(&st, getStr("boardId"))
		if err != nil {
			return nil, err
		}
		boardID := st.Boards[bIdx].ID
		now := time.Now().UnixMilli()
		targetPlanID := strings.TrimSpace(getStr("planId"))

		var resultPlan canvasPlanArtifact
		updatedExisting := false
		for i := range st.Plans {
			if targetPlanID != "" && st.Plans[i].ID == targetPlanID {
				p := &st.Plans[i]
				if p.Approval != nil {
					p.SupersededApproval = p.Approval
					p.Approval = nil
				}
				p.Revision++
				p.Title = title
				p.Sections = sections
				p.UpdatedAt = now
				resultPlan = *p
				updatedExisting = true
				break
			}
		}
		if !updatedExisting {
			if targetPlanID == "" {
				targetPlanID = randomMCPID("plan")
			}
			resultPlan = canvasPlanArtifact{
				ID:        targetPlanID,
				Title:     title,
				BoardID:   boardID,
				Revision:  1,
				Sections:  sections,
				Comments:  []map[string]any{},
				Approval:  nil,
				UpdatedAt: now,
			}
			st.Plans = append(st.Plans, resultPlan)
		}

		if err := m.saveAndBroadcastLocked(st); err != nil {
			return nil, err
		}
		return map[string]any{"plan": resultPlan}, nil

	case "canvas_browser_snapshot":
		if m.browser == nil {
			return nil, errors.New("agent browser bridge unavailable")
		}
		return m.browser.ExecuteAction(ctx, BrowserActionRequest{
			Mode:   getStr("mode"),
			Action: "snapshot",
			NodeID: getStr("nodeId"),
			URL:    getStr("url"),
		})

	default:
		return nil, fmt.Errorf("unknown MCP tool %q", name)
	}
}

func (m *CanvasMCPServer) HandleHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req rpcEnvelope
	if err := json.NewDecoder(io.LimitReader(r.Body, 1024*1024)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"jsonrpc": "2.0",
			"error":   map[string]any{"code": -32700, "message": "parse error"},
		})
		return
	}

	if req.Method == "notifications/initialized" || len(req.ID) == 0 || strings.TrimSpace(string(req.ID)) == "null" {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	replyErr := func(code int, msg string) {
		writeJSON(w, http.StatusOK, map[string]any{
			"jsonrpc": "2.0",
			"id":      json.RawMessage(req.ID),
			"error":   map[string]any{"code": code, "message": msg},
		})
	}
	replyOK := func(res any) {
		writeJSON(w, http.StatusOK, map[string]any{
			"jsonrpc": "2.0",
			"id":      json.RawMessage(req.ID),
			"result":  res,
		})
	}

	switch req.Method {
	case "initialize":
		replyOK(map[string]any{
			"protocolVersion": "2025-03-26",
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo": map[string]any{
				"name":    "canvas-infinity-mcp",
				"version": "2.0.0",
			},
		})
	case "ping":
		replyOK(map[string]any{})
	case "tools/list":
		descriptors := m.ToolDescriptors()
		tools := make([]map[string]any, 0, len(descriptors))
		for _, t := range descriptors {
			tools = append(tools, map[string]any{
				"name":        t.Name,
				"description": t.Description,
				"inputSchema": t.InputSchema,
			})
		}
		replyOK(map[string]any{"tools": tools})
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.Name) == "" {
			replyErr(-32602, "invalid tools/call params")
			return
		}
		out, err := m.CallTool(r.Context(), params.Name, params.Arguments)
		if err != nil {
			replyOK(map[string]any{
				"isError": true,
				"content": []map[string]any{
					{"type": "text", "text": err.Error()},
				},
			})
			return
		}
		encoded, _ := json.MarshalIndent(out, "", "  ")
		replyOK(map[string]any{
			"content": []map[string]any{
				{"type": "text", "text": string(encoded)},
			},
			"structuredContent": out,
		})
	default:
		replyErr(-32601, "method not found: "+req.Method)
	}
}
