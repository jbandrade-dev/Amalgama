# Third-Party Notices

This project incorporates ideas, declarative rule definitions, and adapted algorithms from open-source software.

---

## Orca (`stablyai/orca`)

- **Repository:** https://github.com/stablyai/orca
- **License:** MIT License
- **Copyright:** Copyright (c) 2026 Lovecast Inc.
- **Adapted / Inspired Components:**
  - Windows Registry `PATH` refresh, `%VAR%` expansion, and segment deduplication logic (`backend/env_windows.go`)
  - Declarative agent state rules and OSC title heuristics (`backend/agent_rules/*.json`, `backend/agent_rules.go`)
  - Native Windows agent hook contract (`backend/hook_cmd.go`)
  - ANSI-safe terminal `localhost` URL detection with cursor-move guards (`backend/url_detector.go`)
  - Git worktree setup hook execution and bounded output handling (`backend/system.go`)

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Magpie (`yetone/magpie`)

- **Repository:** https://github.com/yetone/magpie
- **License:** MIT License
- **Copyright:** Copyright (c) yetone / magpie contributors
- **Adapted / Inspired Components:**
  - Local multi-protocol LLM Gateway architecture (`/v1/models`, `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1beta/models/...`), routing/failover groups, and optional local Magpie auto-discovery (`server/llm-config.mjs`, `server/llm-gateway.mjs`)
  - Bidirectional privacy/secret masking before outbound requests and across streaming SSE replies (`server/llm-masking.mjs`)

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## CodeMirror 6 (`codemirror`, `@codemirror/*`)

- **Repository:** https://github.com/codemirror/dev
- **License:** MIT License
- **Copyright:** Copyright (C) 2018-2026 by Marijn Haverbeke <marijn@haverbeke.berlin> and others
- **Usage:** Embedded modular code editor inside Canvas `codeNode` cards (`src/components/Nodes/CodeEditorNode.tsx`).

---

## Mermaid (`mermaid`)

- **Repository:** https://github.com/mermaid-js/mermaid
- **License:** MIT License
- **Copyright:** Copyright (c) 2014 - 2026 Knut Sveidqvist
- **Usage:** Client-side strict-mode diagram rendering inside Canvas `diagramNode` cards (`src/components/Nodes/DiagramNode.tsx`).

---

## ELK.js (`elkjs`, via `mermaid`)

- **Repository:** https://github.com/kieler/elkjs
- **License:** Eclipse Public License 2.0 (EPL-2.0), com GPL-3.0-or-later como alternativa secundária
- **Usage:** Layout de diagramas do Mermaid, incluído no bundle da interface (`dist/assets/elk-*.js`). Usado sem modificação; o código-fonte está no repositório acima.

---

## Clean-Room & Protocol Inspirations (Wave 2)

- **Programmable Canvas MCP (`backend/canvas_mcp.go`, `server/canvas-mcp-stdio.mjs`):** Clean-room MCP Streamable HTTP & stdio bridge implementation inspired by architectural concepts from `3xpyth0n/ideon` (AGPL-3.0 — zero code copied).
- **Agent Client Protocol (`backend/acp.go`):** Clean-room Go JSON-RPC 2.0 stdio client implementing the open [Agent Client Protocol (ACP)](https://github.com/agentclientprotocol/agent-client-protocol) schema.
- **Agent Browser (`backend/agent_browser.go`, `src/components/Nodes/WebPreviewNode.tsx`):** Loopback-guarded browser accessibility snapshot bridge inspired by `vercel-labs/agent-browser` (Apache-2.0), with optional external `agent-browser` CLI integration.

---

## Clean-Room & Protocol Inspirations (Wave 3)

- **Incus (`lxc/incus`, Apache-2.0) & `smolvm` (`smol-machines/smolvm`):** Host runtime probing and explicit, honest isolation capability classification (`microvm`, `system-container`, `oci-container`, `linux-subsystem`, `filesystem-only`, `none`) without bundling VM runtime code (`backend/isolation.go`).
- **Agent Sessions (`agent-primitives/sessions`):** Durable session checkpoint and forkable lineage model (`backend/session_ledger.go`).
- **OpenBao (`openbao/openbao`, MPL-2.0):** Clean-room Go HTTP KV v2 API client (`backend/openbao.go`) calling only documented HTTP endpoints — zero MPL source copied.
- **GitProxy (Apache-2.0):** Clean-room local pre-push branch protection, secret-leak pattern detector, and short-lived single-use approval grants (`backend/git_guard.go`, `server/git-guard-eval.mjs`).
