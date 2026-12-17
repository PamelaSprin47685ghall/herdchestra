# Herdchestra

Zero-new-tool native `omp` wrappers for `task`, `yield`, and `goal`—adding lazy-prefix subagent inheritance, non-destructive `relax` context compression, outbound transcript transplanting, and a DeerFlow-powered local Web Workbench.

## Mental Model

Herdchestra adds no bespoke tools to `omp`. It acts as a thin context and role-lifecycle lens over four native `omp` primitives:

| Native `omp` Primitive | Herdchestra Overlay |
|---|---|
| **`task`** | Accepts native `{ context, tasks: [{ agent, name?, task, solutionSpace }] }` with four built-in roles—`scout` (read-only reconnaissance), `qa` (adversarial RED tests & verification), `devops` (disjoint implementation & integration), and `side` (independent work orthogonal to the main thread)—all running on the `task` model, from either the main session or nested subagents. Each subagent runs in its own `AgentSession` with zero-copy lazy disk-prefix inheritance. |
| **`yield`** | Requires `{ data, error, key, relax }`. Applies monotonic non-destructive context relaxation (`NONE < summary < FULL`). Inside a subagent, ends the scope, lazily transplants its cleaned working record right before the final wake prompt, and places the structured `{ key, data, error }` payload inside that final wake prompt; forwards `{ data, error, key }` to native `ctx.invokeTool` when native `yield` is active. |
| **`goal`** | Suppresses premature Goal continuation and parks cleanly while asynchronous subagents are in flight, delegating all state transitions to native `goalRuntime`. |
| **`eval` (capability probe)** | Renders per-turn capability receipts as `eval` probes (`> delete tool.<name>` and `> eval("({ tool: Object.keys(tool), ...state })")`), framing direct tools as shortcuts for `eval`'s `tool.<name>(args)` so the model tracks bound and revoked tools unambiguously per mode. |

All other native tools (`todo`, `eval`, `read`, `edit`, `bash`, etc.) stay untouched, except `wait`, which is intentionally absent: there is no `wait` tool. If running/ready subagents, a pending wake, or other host background work can wake you, end your reply and let the host steer-wake you on settlement; do not poll. If an active Goal has no background work, keep working or complete the Goal. Otherwise finish normally.

## Architecture Highlights

- **Golden Workflow & Constitution (`resources/prompts/constitution.md`)**: Both `## core` and `## steward` live once in a byte-stable `systemPrompt` managed block shared across parent and subagents for KV-cache parity. Implementation follows the Golden Workflow floor: read-only `scout` recon → parallel adversarial `qa` RED + disjoint `devops` GREEN → `devops` integration.
- **Zero-Copy Lazy Disk Prefix Inheritance & Compaction-Window Tool Freeze**: At fork time, the parent captures a lightweight `DiskPrefixPointer` (`{ sessionFile, byteOffset, leafId, relaxRules, transplants }`) before committing its next turn receipt. Subagents write zero parent history into their own `.jsonl` and lazily materialize `[0, byteOffset)` (memoized in a `WeakMap`) in `beforeModelCall`, while `qa-cache-prefix` and `tool-window` keep wire tool declarations byte-identical across OpenAI Completions, Anthropic Messages, and OpenAI / Codex Responses within each compaction window.
- **Incremental Checkpoint + Delta State Persistence**: Session state persists via `checkpoint` + `delta` journal records (`src/core/domain/state-delta.mjs`) instead of re-appending full snapshots on every transition.
- **Two Orthogonal Extensions in One Clean Layout**:
  - `./src/host/main.mjs` + `src/core/**`: Orchestration engine (`task` & `yield` wrappers, lazy prefix inheritance, lazy subagent transplant, compaction-window tool freeze).
  - `./src/ui/main.mjs` + `src/ui/**`: Machine-wide fixed-port Web manager and real-time bridge subscribing orthogonally over `pi.events`. Zero cross-imports between `src/core`/`src/host` and `src/ui`.
  - `src/shared/**`: Pure isomorphic tool-view and turn-grouping primitives shared by Node and Web.
  - `web/**`: Same-origin React 19 SPA reusing unmodified `vendor/deer-flow` UI components (`ai-elements/*`, `ui/*`, `workspace/*`) via `web/deerflow/`.
- **Ticket Station Method (`AGENTS.md`)**: Pure synchronous `domain/` modules and decoupled `StewardStation` / `WorkerStation` / `UiBridgeStation` / `ManagerStation` aggregate roots (zero `async`/`await`, zero disk/network I/O, zero `@oh-my-pi/*` imports), enforced by ESLint and architectural ratchet tests.

## Web Workbench UX

三面，单链任务：找会话 → 读回复 → 发下一步（答问/引导/排队）→ 看改动。

- **会话列表**：本机 omp 会话（live/启动中/最近），过期目录横幅提示刷新；新建在当前项目。
- **对话面**：正文常显、思考与工具过程折叠；agent 提问在对话流尾内联等待卡；生成中发送分「立即引导」/「排队跟进」双动作；断线明确拒绝发送不假成功。
- **改动面**：只列 changed 文件点看 diff，子代理运行中/完成摘要与报告入口。

## Commands

- `/herd [chinese [on|off]]` — Inspect or toggle the Simplified Chinese reminder.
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
