# Herdchestra

Flat Steward workflow, lazy-prefix asynchronous QA sub-sessions, and a DeerFlow-powered local Web Workbench for `omp`.

## Architecture Highlights

- **Independent QA Sub-Sessions (No Shared JSONL Interleaving)**: Each asynchronous QA worker runs in its own `omp` `AgentSession` and `SessionManager` (`<parentSessionDir>/<scopeId>.jsonl`, or `SessionManager.inMemory(cwd)` under `--no-session`), registered with `AgentRegistry.global()`, tracked on `owner.asyncJobManager`, and publishing native `task:subagent:lifecycle` / `task:subagent:progress` events.
- **Zero-Copy Lazy Disk Prefix Inheritance & Compaction-Window Tool Freeze**: At fork time, the parent captures a lightweight `DiskPrefixPointer` (`{ sessionFile, byteOffset, leafId }`) before committing its next turn receipt. QA writes zero parent history into its own `.jsonl` and lazily materializes `[0, byteOffset)` (memoized in a `WeakMap`) in `beforeModelCall`, while `qa-cache-prefix` and `tool-window` keep wire tool declarations byte-identical across OpenAI Completions, Anthropic Messages, and OpenAI / Codex Responses within each compaction window (emitting trailing `<tool-availability-update>` notices on drift). The `## steward` constitution is deferred out of the always-on system prompt until first engagement.
- **Clean-Break Programmatic Tool Calls (`js`)**: `api.<tool>(args)` settles to non-throwing structured envelopes `{ ok: true, value, output }` / `{ ok: false, error, code, output }` so `Promise.all` batches never lose sibling results; explicit returns never re-inject duplicate raw `read` bodies; and lenient wall-clock `timeout_ms` (default 120s, max 3600s) pauses automatically during interactive `park` waits (`ask`/`wait`).
- **Orthogonal `{steward, qa, devops} × {sync, async}` Scopes & User-Controlled Model Routing**: All six combinations of role (`steward` read-only reconnaissance / `qa` / `devops`) and mode (`sync` / `async`) are legal (the Golden Workflow is the implementation floor: sync reconnaissance, independent async QA before sync DevOps, then sync DevOps integration; other scopes can supplement these stages). Users—never the LLM—control per-role models via `/herd model steward|qa|devops <spec>` (or `HERD_MODEL_STEWARD`, `HERD_MODEL_QA` / `HERD_QA_MODEL`, `HERD_MODEL_DEVOPS` / `HERD_DEVOPS_MODEL`) supporting `inherit`, `smol[:thinking]`, or `[provider/]model[:thinking]`. Out-of-scope outer dispatch always stays on the main session model; entering a `sync` scope switches to that role's configured model and restores the main model on `break` or abort, while `async` workers launch on the role's configured model with isolated `providerPromptCacheKey` on heterogeneous routes. Full async reports are preserved losslessly and concurrent completions coalesce inside a short wake window (flushing immediately once the last worker finishes).
- **Non-Destructive Context Relaxation (`relax(ol)`)**: Outside a scope (after `break` / before `todo`, or in native mode), the model can pass a single-line-per-entry numbered tool-retention list split at the first delimiter (`1. bash, NONE`, `2. read, exports verifyToken()`, `3. edit, FULL`). Exact uppercase `NONE` hides the call and result, exact uppercase `FULL` keeps both verbatim, and any other non-empty single-line text replaces the tool result with `REPLACED BY RELAX -- <text>`. Entries align against real visible tool calls via minimum edit distance (with ordinal tie-breaking), never mutate stored transcripts, merge monotonically under the restriction lattice (`NONE < replacement text < FULL`), persist across reloads, and automatically govern both future main-session turns and inherited prefixes of newly forked async sub-sessions.
- **Atomic Synchronous Sibling Switch (`break({ report, next })`)**: From any synchronous scope, passing `next: { role, task }` on `break` exits the current scope and enters the next synchronous scope (including per-role model switching) in one call without an extra outer dispatch turn. If asynchronous worker reports are already waiting in `readyQueue`, `next` is safely ignored without error and execution returns to outer Steward with the settled reports injected.
- **Two Orthogonal Extensions in One Clean Layout**:
  - `./src/host/main.mjs` + `src/core/**`: Orchestration engine (`todo`, `break`, `relax`, `js`, lazy prefix inheritance, compaction-window tool freeze, heterogeneous role routing).
  - `./src/ui/main.mjs` + `src/ui/**`: Machine-wide fixed-port Web manager, TUI fence, and real-time bridge subscribing orthogonally over `pi.events`. Zero cross-imports between `src/core`/`src/host` and `src/ui`.
  - `src/shared/**`: Pure isomorphic tool-view and turn-grouping primitives shared by Node and Web.
  - `web/**`: Same-origin React 19 SPA reusing unmodified `vendor/deer-flow` UI components (`ai-elements/*`, `ui/*`, `workspace/*`) via `web/deerflow/`.
- **Ticket Station Method (`AGENTS.md`)**: Pure synchronous `domain/` modules and decoupled `StewardStation` / `WorkerStation` / `UiBridgeStation` / `ManagerStation` aggregate roots (zero `async`/`await`, zero disk/network I/O, zero `@oh-my-pi/*` imports), enforced by ESLint and architectural ratchet tests.

## Web Workbench UX

- **Resizable Four-in-One Docked Right Workbench (`⌘.`)**:
  - Desktop left-edge drag handle with `localStorage` width persistence and double-click reset to default.
  - **Artifacts**: DeerFlow `Artifact` viewer updated live on every `tool_execution_end` (`artifact.update`), with `All` / `Changed` / `Read` filter pills, real-time path search, syntax-highlighted source preview, and large-screen line-by-line diff linked directly from `read`/`write`/`edit` tool cards.
  - **Workers**: Live telemetry strip (model badge, tool count, real accumulated tokens, recent tools, duration) and rich inspector for concurrent and historical async QA sub-sessions (`discoverSessionSubagents`), rendering full `ToolStepCard` / `DiffView` / `TerminalView` / `JsStudioCard` blocks, collapsible thinking sections, copyable final reports, lazy-prefix fork indicators, and throttled 2.5s auto-refresh while running.
  - **Diagnostics**: Live **Prefix-Cache Radar** (`herd:telemetry:prefix` showing hit vs break counters, changed fields, and exact `firstDifference` index) paired with a **Multi-Model Cost Ledger** (`herd:telemetry:ledger` comparing root vs heterogeneous QA spend and cache hit rates), plus a clickable top-header break badge when prefix drift occurs.
  - **TUI Surface**: On-demand mirror for structured `Tsp` overlays and raw keyboard passthrough.
- **Floating Conversation Outline**: DeerFlow-inspired tick rail on the right edge of multi-turn conversations with chapter jump menu, step/tool counters, and active-section tracking.
- **Command Palette (`⌘K`) & Collapsible Sidebar (`⌘B`)**: Machine-wide session switcher (filtering child sub-sessions out of the top-level list while surfacing `subagentCount` badges on parent sessions), per-project directory filter pills, multi-cwd new session picker, model/mode switching, and theme/width toggles.
- **Editorial Reading & Composer Ergonomics**: Refined Kami Paper/Ink light and Warm Obsidian dark themes, distinct collapsible Thinking blocks, step-level tool distribution summaries, one-click Markdown copy on assistant replies, clipboard image paste (`Ctrl+V`), drag-and-drop file upload, and live `Steer` / `Follow-up` toggle while streaming.

## Commands

- `/herd [chinese [on|off] | model [steward|qa|devops [inherit|smol[:thinking]|[provider/]model[:thinking]]]] [text...]` — Inspect or toggle feature switches and per-role (`steward` / `qa` / `devops`) model routing (out-of-scope always follows the main model).
- `/herd-diag` — Print bounded diagnostics and latest provider frame observations.
- `/web` — Show the local Herdchestra Web Workbench URL and access token.

## Build & Verification

```bash
# Clone with unmodified DeerFlow UI submodule (or init after cloning)
git submodule update --init --recursive

# Install root & Web dependencies (web links node_modules into /tmp to save home space)
bun install
bun run web:install
bun run web:build
bun run web:typecheck

# Test suites & architectural lint
bun test
bun run lint
```

## Third-Party Notices

Herdchestra reuses unmodified UI components and visual tokens from [DeerFlow](https://github.com/bytedance/deer-flow) under the MIT License (`vendor/deer-flow`). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
