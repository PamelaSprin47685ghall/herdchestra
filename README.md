# Herdchestra

Flat Steward workflow, lazy-prefix asynchronous QA sub-sessions, and a DeerFlow-powered local Web Workbench for `omp`.

## Architecture Highlights

- **Independent QA Sub-Sessions (No Shared JSONL Interleaving)**: Each asynchronous QA worker runs in its own `omp` `AgentSession` and `SessionManager` (`<parentSessionDir>/<scopeId>.jsonl`, or `SessionManager.inMemory(cwd)` under `--no-session`), registered with `AgentRegistry.global()`, tracked on `owner.asyncJobManager`, and publishing native `task:subagent:lifecycle` / `task:subagent:progress` events.
- **Zero-Copy Lazy Disk Prefix Inheritance & Compaction-Window Tool Freeze**: At fork time, the parent captures a lightweight `DiskPrefixPointer` (`{ sessionFile, byteOffset, leafId }`) before committing its next turn receipt. QA writes zero parent history into its own `.jsonl` and lazily materializes `[0, byteOffset)` (memoized in a `WeakMap`) in `beforeModelCall`, while `qa-cache-prefix` and `tool-window` keep wire tool declarations byte-identical across OpenAI Completions, Anthropic Messages, and OpenAI / Codex Responses within each compaction window (emitting trailing `<tool-availability-update>` notices on drift). The `## steward` constitution is deferred out of the always-on system prompt until first engagement.
- **Clean-Break Programmatic Tool Calls (`js`)**: `api.<tool>(args)` settles to non-throwing structured envelopes `{ ok: true, value, output }` / `{ ok: false, error, code, output }` so `Promise.all` batches never lose sibling results; explicit returns never re-inject duplicate raw `read` bodies; and lenient wall-clock `timeout_ms` (default 120s, max 3600s) pauses automatically during interactive `park` waits (`ask`/`wait`).
- **Code Investigation and Implementation Scopes**: Lead investigates through `rg_select`, dispatches independent async QA before sync DevOps, then integrates and verifies. `rg_select` runs the initial `rg` query and a read-only SQLite `SELECT`. The caller's SQL `accept` expression independently decides whether to return the selected source blocks (possibly none) or let a read-only Scout follow the intent. Scout can attach exact source with a real tail call in `break.exec`. Both sync and async search are supported. `todo` takes only `qa` or `devops`. Configure Scout independently with `/herd model scout <spec>` or `HERD_MODEL_SCOUT`.
- **Non-Destructive Context Relaxation (`relax(ol)`)**: Outside a scope (after `break` / before `todo`, or in native mode), the model can pass a single-line-per-entry numbered tool-retention list split at the first delimiter (`1. bash, NONE`, `2. read, exports verifyToken()`, `3. edit, FULL`). Exact uppercase `NONE` hides the call and result, exact uppercase `FULL` keeps both verbatim, and any other non-empty single-line text replaces the tool result with `REPLACED BY RELAX -- <text>`. Entries align against real visible tool calls via minimum edit distance (with ordinal tie-breaking), never mutate stored transcripts, merge monotonically under the restriction lattice (`NONE < replacement text < FULL`), persist across reloads, and automatically govern both future main-session turns and inherited prefixes of newly forked async sub-sessions.
- **Final Tool Call**: `break({ report, exec: { tool, args } })` ends the scope and appends the result of one authorized tool call. Use `rg_select` for source evidence, `bash_select` for a command result, or `todo` to dispatch from Lead after a synchronous scope. Ready reports take priority under ordinary todo dispatch rules.
- **Shell Selection**: `bash_select` replaces Bash in the agent tool list, keeping OMP's native approval, timeout, and background behavior. Both Select tools require `intent` and `accept`. Optional `sql` selects `stream, line, text` from the captured `lines` table; `run` provides status and exit code. Accepted output needs no additional model call. With no SQL, the accepted response is the native receipt. False or NULL can open a read-only Scout on the same completed output. Justify a constant predicate in `intent`; a predicate that checks the evidence needs no separate justification. Background-start receipts remain native; no command is rerun.
- **Two Orthogonal Extensions in One Clean Layout**:
  - `./src/host/main.mjs` + `src/core/**`: Orchestration engine (`todo`, `break`, `relax`, `js`, lazy prefix inheritance, compaction-window tool freeze, heterogeneous role routing).
  - `./src/ui/main.mjs` + `src/ui/**`: Machine-wide fixed-port Web manager, TUI fence, and real-time bridge subscribing orthogonally over `pi.events`. Zero cross-imports between `src/core`/`src/host` and `src/ui`.
  - `src/shared/**`: Pure isomorphic tool-view and turn-grouping primitives shared by Node and Web.
  - `web/**`: Same-origin React 19 SPA reusing unmodified `vendor/deer-flow` UI components (`ai-elements/*`, `ui/*`, `workspace/*`) via `web/deerflow/`.
- **Ticket Station Method (`AGENTS.md`)**: Pure synchronous `domain/` modules and decoupled `StewardStation` / `WorkerStation` / `UiBridgeStation` / `ManagerStation` aggregate roots (zero `async`/`await`, zero disk/network I/O, zero `@oh-my-pi/*` imports), enforced by ESLint and architectural ratchet tests.

### Querying source with rg_select

Pass an intent, an initial ripgrep query, a SQLite SELECT, and a separate SQLite acceptance expression:

```js
{
  intent: "Find the definition of createEngine and return its full source.",
  rg: { pattern: "export function createEngine", path: "src/core" },
  sql: "SELECT * FROM evidence ORDER BY path, start_line LIMIT 1",
  accept: "EXISTS (SELECT 1 FROM result)",
  body: "block"
}
```

The SELECT returns `path`, `start_line`, `end_line`, and `body` from `evidence`. The acceptance expression sees `result` after SQL filtering and LIMIT, and `coverage.complete` for the attempted grep and body expansion. A true expression accepts even an empty result. A false or NULL expression sends the intent to Scout. SQL errors are errors, not Scout requests.

A source block starts with `@ "path" start..end` and is followed by the exact source lines. `body` can be `line`, `block` (default), or `file`. Unavailable declaration boundaries are reported as partial evidence. `LIMIT` operates on returned blocks, not individual text hits. `mode: "async"` lets Lead continue while a Scout is running; synchronous search is the default.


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

- `/herd [chinese [on|off] | model [scout|qa|devops [inherit|smol[:thinking]|[provider/]model[:thinking]]]] [text...]` — Inspect or toggle feature switches and per-role (`scout` / `qa` / `devops`) model routing (out-of-scope always follows the main model).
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
