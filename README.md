# Herdchestra

Flat Steward workflow, lazy-prefix asynchronous QA sub-sessions, and a DeerFlow-powered local Web Workbench for `omp`.

## Architecture Highlights

- **Independent QA Sub-Sessions (No Shared JSONL Interleaving)**: Each asynchronous QA worker runs in its own `omp` `AgentSession` and `SessionManager` (`<parentSessionDir>/<scopeId>.jsonl`, or `SessionManager.inMemory(cwd)` under `--no-session`), registered with `AgentRegistry.global()`, tracked on `owner.asyncJobManager`, and publishing native `task:subagent:lifecycle` / `task:subagent:progress` events.
- **Zero-Copy Lazy Disk Prefix Inheritance**: At fork time, the parent captures a lightweight `DiskPrefixPointer` (`{ sessionFile, byteOffset, leafId }`) before committing its next turn receipt. QA writes zero parent history into its own `.jsonl`, and lazily materializes `[0, byteOffset)` (memoized in a `WeakMap`) in `beforeModelCall` so wire `messages`, `tools`, `date-cwd-reminder`, and KV-cache breakpoints remain byte-identical with the parent.
- **Two Orthogonal Extensions in One Clean Layout**:
  - `./src/host/main.mjs` + `src/core/**`: Orchestration engine (`todo`, `break`, `js`, lazy prefix inheritance).
  - `./src/ui/main.mjs` + `src/ui/**`: Machine-wide fixed-port Web manager, TUI fence, and real-time bridge. Zero cross-imports between `src/core`/`src/host` and `src/ui`.
  - `src/shared/**`: Pure isomorphic tool-view and turn-grouping primitives shared by Node and Web.
  - `web/**`: Same-origin React 19 SPA reusing unmodified `vendor/deer-flow` UI components (`ai-elements/*`, `ui/*`, `workspace/*`) via `web/deerflow/`.
- **Ticket Station Method (`AGENTS.md`)**: Pure synchronous `domain/` modules and decoupled `StewardStation` / `WorkerStation` / `UiBridgeStation` / `ManagerStation` aggregate roots (zero `async`/`await`, zero disk/network I/O, zero `@oh-my-pi/*` imports), enforced by ESLint and architectural ratchet tests.

## Web Workbench UX

- **Resizable Three-in-One Docked Right Workbench (`⌘.`)**:
  - Desktop left-edge drag handle with `localStorage` width persistence and double-click reset to default.
  - **Artifacts**: DeerFlow `Artifact` viewer updated live on every `tool_execution_end` (`artifact.update`), with `All` / `Changed` / `Read` filter pills, real-time path search, syntax-highlighted source preview, and large-screen line-by-line diff linked directly from `read`/`write`/`edit` tool cards.
  - **Workers**: Live telemetry strip (tool count, real accumulated tokens, recent tools, duration) and rich inspector for concurrent and historical async QA sub-sessions (`discoverSessionSubagents`), rendering full `ToolStepCard` / `DiffView` / `TerminalView` / `JsStudioCard` blocks, collapsible thinking sections, copyable final reports, lazy-prefix fork indicators, and throttled 2.5s auto-refresh while running.
  - **TUI Surface**: On-demand mirror for structured `Tsp` overlays and raw keyboard passthrough.
- **Floating Conversation Outline**: DeerFlow-inspired tick rail on the right edge of multi-turn conversations with chapter jump menu, step/tool counters, and active-section tracking.
- **Command Palette (`⌘K`) & Collapsible Sidebar (`⌘B`)**: Machine-wide session switcher (filtering child sub-sessions out of the top-level list while surfacing `subagentCount` badges on parent sessions), per-project directory filter pills, multi-cwd new session picker, model/mode switching, and theme/width toggles.
- **Editorial Reading & Composer Ergonomics**: Refined Kami Paper/Ink light and Warm Obsidian dark themes, distinct collapsible Thinking blocks, step-level tool distribution summaries, one-click Markdown copy on assistant replies, clipboard image paste (`Ctrl+V`), drag-and-drop file upload, and live `Steer` / `Follow-up` toggle while streaming.

## Commands

- `/herd [chinese [on|off [text...]]]` — Inspect or toggle feature switches.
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
