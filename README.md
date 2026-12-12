# Herdchestra

Flat Steward workflow, lazy-prefix asynchronous QA sub-sessions, and a DeerFlow-powered local Web Workbench for `omp`.

## Architecture Highlights

- **Independent QA Sub-Sessions (No Shared JSONL Interleaving)**: Each asynchronous QA worker runs in its own `omp` `AgentSession` and `SessionManager` (`<parentSessionDir>/<scopeId>.jsonl`, or `SessionManager.inMemory(cwd)` under `--no-session`), registered with `AgentRegistry.global()`, tracked on `owner.asyncJobManager`, and publishing native `task:subagent:lifecycle` / `task:subagent:progress` events.
- **Zero-Copy Lazy Disk Prefix Inheritance & Compaction-Window Tool Freeze**: At fork time, the parent captures a lightweight `DiskPrefixPointer` (`{ sessionFile, byteOffset, leafId }`) before committing its next turn receipt. QA writes zero parent history into its own `.jsonl` and lazily materializes `[0, byteOffset)` (memoized in a `WeakMap`) in `beforeModelCall`, while `qa-cache-prefix` and `tool-window` keep wire tool declarations byte-identical across OpenAI Completions, Anthropic Messages, and OpenAI / Codex Responses within each compaction window (emitting trailing `<tool-availability-update>` notices on drift). The `## steward` constitution is deferred out of the always-on system prompt until first engagement.
- **Clean-Break Programmatic Tool Calls (`js`)**: `api.<tool>(args)` settles to non-throwing structured envelopes `{ ok: true, value, output }` / `{ ok: false, error, code, output }` so `Promise.all` batches never lose sibling results; explicit returns never re-inject duplicate raw `read` bodies; and lenient wall-clock `timeout_ms` (default 120s, max 3600s) pauses automatically during interactive `park` waits (`ask`/`wait`).
- **Orthogonal `{steward, qa, devops} × {sync, async}` Scopes & User-Controlled Model Routing**: All six combinations of role (`steward` read-only reconnaissance / `qa` / `devops`) and mode (`sync` / `async`) are legal (the Golden Workflow is the implementation floor: sync reconnaissance, independent async QA before sync DevOps, then sync DevOps integration; other scopes can supplement these stages). Users—never the LLM—control per-mode models via `/herd model sync|async <spec>` (or `HERD_MODEL_SYNC` / `HERD_SYNC_MODEL`, `HERD_MODEL_ASYNC` / `HERD_ASYNC_MODEL`) supporting `inherit`, `smol[:thinking]`, or `[provider/]model[:thinking]`. Out-of-scope outer dispatch always stays on the main session model; entering any `sync` scope switches to the configured `sync` model regardless of role and restores the main model on `break` or abort, while any `async` worker launches on the configured `async` model regardless of role (with isolated `providerPromptCacheKey` on heterogeneous routes). Full async reports are preserved losslessly and concurrent completions coalesce inside a short wake window (flushing immediately once the last worker finishes).
- **Non-Destructive Context Relaxation (`relax(ol)`)**: Outside a scope (after `break` / before `todo`, or in native mode), the model can pass a single-line-per-entry numbered tool-retention list split at the first delimiter (`1. bash, NONE`, `2. read, exports verifyToken()`, `3. edit, FULL`). Exact uppercase `NONE` hides the call and result, exact uppercase `FULL` keeps both verbatim, and any other non-empty single-line text replaces the tool result with `REPLACED BY RELAX -- <text>`. Entries align against real visible tool calls via minimum edit distance (with ordinal tie-breaking), never mutate stored transcripts, merge monotonically under the restriction lattice (`NONE < replacement text < FULL`), persist across reloads, and automatically govern both future main-session turns and inherited prefixes of newly forked async sub-sessions.
- **Atomic Synchronous Sibling Switch (`break({ report, next })`)**: From any synchronous scope, passing `next: { role, task }` on `break` exits the current scope and enters the next synchronous scope (staying on the configured `sync` model) in one call without an extra outer dispatch turn. If asynchronous worker reports are already waiting in `readyQueue`, `next` is safely ignored without error and execution returns to outer Steward with the settled reports injected.
- **Two Orthogonal Extensions in One Clean Layout**:
  - `./src/host/main.mjs` + `src/core/**`: Orchestration engine (`todo`, `break`, `relax`, `js`, lazy prefix inheritance, compaction-window tool freeze, heterogeneous sync/async routing).
  - `./src/ui/main.mjs` + `src/ui/**`: Machine-wide fixed-port Web manager and real-time bridge subscribing orthogonally over `pi.events`. Zero cross-imports between `src/core`/`src/host` and `src/ui`.
  - `src/shared/**`: Pure isomorphic tool-view and turn-grouping primitives shared by Node and Web.
  - `web/**`: Same-origin React 19 SPA reusing unmodified `vendor/deer-flow` UI components (`ai-elements/*`, `ui/*`, `workspace/*`) via `web/deerflow/`.
- **Ticket Station Method (`AGENTS.md`)**: Pure synchronous `domain/` modules and decoupled `StewardStation` / `WorkerStation` / `UiBridgeStation` / `ManagerStation` aggregate roots (zero `async`/`await`, zero disk/network I/O, zero `@oh-my-pi/*` imports), enforced by ESLint and architectural ratchet tests.

## Web Workbench UX

三面，单链任务：找会话 → 读回复 → 发下一步（答问/引导/排队）→ 看改动。

- **会话列表**：本机 omp 会话（live/启动中/最近），过期目录横幅提示刷新；新建在当前项目。
- **对话面**：正文常显、思考与工具过程折叠；agent 提问在对话流尾内联等待卡；生成中发送分「立即引导」/「排队跟进」双动作；断线明确拒绝发送不假成功。
- **改动面**：只列 changed 文件点看 diff，子代理运行中/完成摘要与报告入口。

遥测成本账、TUI 镜面、命令面板、浮动大纲等展示型功能已 clean-break 删除（后端帧到达前端安全丢弃）。

## Commands

- `/herd [chinese [on|off] | model [sync|async [inherit|smol[:thinking]|[provider/]model[:thinking]]]] [text...]` — Inspect or toggle feature switches and per-mode (`sync` / `async`) model routing (role does not affect model selection; out-of-scope always follows the main model).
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
