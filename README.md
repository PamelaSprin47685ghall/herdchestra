# Herdchestra

Flat Steward workflow, lazy-prefix asynchronous QA sub-sessions, and a DeerFlow-powered local Web Workbench for `omp`.

## Architecture Highlights

- **Independent QA Sub-Sessions (No Shared JSONL Interleaving)**: Each asynchronous QA worker runs in its own `omp` `AgentSession` and `SessionManager` (`<parentSessionDir>/<scopeId>.jsonl`, or `SessionManager.inMemory(cwd)` under `--no-session`), registered with `AgentRegistry.global()`, tracked on `owner.asyncJobManager`, and publishing native `task:subagent:lifecycle` / `task:subagent:progress` events.
- **Zero-Copy Lazy Disk Prefix Inheritance & Compaction-Window Tool Freeze**: At fork time, the parent captures a lightweight `DiskPrefixPointer` (`{ sessionFile, byteOffset, leafId }`) before committing its next turn receipt. QA writes zero parent history into its own `.jsonl` and lazily materializes `[0, byteOffset)` (memoized in a `WeakMap`) in `beforeModelCall`, while `qa-cache-prefix` and `tool-window` keep wire tool declarations byte-identical across OpenAI Completions, Anthropic Messages, and OpenAI / Codex Responses within each compaction window (emitting trailing `<tool-availability-update>` notices on drift). The `## steward` constitution is deferred out of the always-on system prompt until first engagement.
- **Clean-Break Programmatic Tool Calls (`js`)**: `api.<tool>(args)` settles to non-throwing structured envelopes `{ ok: true, value, output }` / `{ ok: false, error, code, output }` so `Promise.all` batches never lose sibling results; explicit returns never re-inject duplicate raw `read` bodies; and lenient wall-clock `timeout_ms` (default 120s, max 3600s) pauses automatically during interactive `park` waits (`ask`/`wait`).
- **90/10 Heterogeneous QA Routing & Coalesced Lossless Reports**: Route async QA to `inherit`, `smol[:thinking]`, or `[provider/]model[:thinking]` via `/herd qa-model`, `HERD_QA_MODEL`, or per-`todo` `model`/`thinking` overrides (automatically isolating `providerPromptCacheKey` on heterogeneous models). Full QA reports are preserved losslessly and concurrent completions coalesce inside a short wake window (flushing immediately once the last QA finishes).
- **Two Orthogonal Extensions in One Clean Layout**:
  - `./src/host/main.mjs` + `src/core/**`: Orchestration engine (`todo`, `break`, `js`, lazy prefix inheritance, compaction-window tool freeze, heterogeneous QA routing).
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

- `/herd [chinese [on|off] | qa-model [inherit|smol[:thinking]|[provider/]model[:thinking]]] [text...]` — Inspect or toggle feature switches and heterogeneous QA routing.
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
