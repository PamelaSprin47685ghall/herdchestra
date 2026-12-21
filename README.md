# Herdchestra

Native `omp` wrappers for `task`, `yield`, `goal`, and `wait`—adding lazy-prefix subagent inheritance, report-only async returns, a criticizer-maintained SSOT blog with read-only `BlogGet`, and a DeerFlow-powered local Web Workbench.

## Mental Model

Herdchestra acts as a thin context and role-lifecycle lens over five native `omp` primitives, plus one added host tool—`BlogGet`, the read-only SSOT blog lookup available to main, sub, advisor, and sub-advisor agents:

| Native `omp` Primitive | Herdchestra Overlay |
|---|---|
| **`task`** | Accepts `{ context, sync, async }`, where `sync` is one required `{ agent, name?, task, solutionSpace }` foreground item that keeps the main session on the critical path instead of idling, and `async` is a required array of such background items (pass `[]` only after thinking carefully about whether there truly are no independent slices to run in parallel), with four built-in roles—`scout` (read-only reconnaissance), `qa` (adversarial RED tests & verification), `devops` (disjoint implementation & integration), and `side` (independent work orthogonal to the main thread). Only MAIN may dispatch `task`; workers and sync roles never dispatch and must `yield` to MAIN first. Each `async` item runs a subagent on the `task` model in its own `AgentSession` with zero-copy lazy disk-prefix inheritance. The `sync` item continues in the current MAIN session and model under that role, with no fork. One call may contain both: the whole batch is validated and registered before workers launch, while async siblings inherit MAIN's dispatch-time prefix rather than the sync foreground entry. |
| **`yield`** | Native contract: `{ data }` on success, `{ error }` on failure. Inside an async subagent, ends the scope and returns only its report and structured `{ data, error }` payload in the final wake prompt, appended to the parent conversation without copying its working transcript. Inside a sync role, exits only the role overlay back to MAIN in the same session. In MAIN, forwards to native `yield`. |
| **advisor** | Each session's native advisor doubles as the **SSOT blogger**: it gets `blog({ append: { q, a }, keep: [id, ...] }) → id` (both required; list every active entry to retain—omitted active entries are dropped, or pass `keep: []` to drop all existing entries; listing a previously dropped id revives it as a last-resort recovery for accidental drops, not a substitute for careful upkeep since compaction drops removed entries from memory) and `BlogGet(id)`, and maintains a compendium of question-led explainer entries (encyclopedia-style mini-articles, not terse one-line FAQs) that states the conversation's current single source of truth. The entries live in `.agents/blog/<root-session-id>.jsonl` (`{id,q,a,removed}` per line; a drop flips the one `removed` byte in place). Main and subagents share one file and serial namespace; every change is steered to the other bloggers with its source. At each compaction the live list is frozen into that session's system prompt as an AGENTS.md appendix, one beat late; the snapshot also indexes other sessions' questions as `<session-id>#<id>`. `BlogGet(id)` reads an entry's full answer (current serial or `<session-id>#<id>`), is available to main/sub/advisor/sub-advisor, and never broadcasts. Raw `read` of blog files is refused. |
| **`goal`** | Suppresses premature Goal continuation and parks cleanly while asynchronous subagents are in flight, delegating all state transitions to native `goalRuntime`. Sync roles cannot complete a Goal; `yield` to MAIN first. |
| **`wait`** | No-op while Herdchestra is engaged: returns immediately so the agent can end its reply and let the host wake it when subagents settle—no polling. If `wait` is the only tool call in a turn, that turn ends naturally and the host wakes on settlement; native mode stays transparent. |
| **`eval` (capability probe)** | Renders per-turn capability receipts as `eval` probes (`> delete tool.<name>` and `> eval("({ tool: Object.keys(tool), ...state })")`), framing direct tools as shortcuts for `eval`'s `tool.<name>(args)` so the model tracks bound and revoked tools unambiguously per mode. |

All other native tools (`todo`, `eval`, `read`, `edit`, `bash`, etc.) stay untouched. Steering, including settled async reports, can arrive during a sync role and does not exit it. In MAIN and sync, `running` counts unfinished subagents and `ready` counts pending reports. Process ready reports first. If only background work remains, end the reply normally—even with an active Goal. The host wakes the same role; parking neither exits sync nor completes the Goal.

While Herdchestra is engaged, it keeps full tool descriptions and parameter descriptions in model requests, including worker and Advisor requests. This is a runtime override only: opening an ordinary native conversation without engaged Herdchestra leaves OMP's normal behavior alone.

## Herd+ live blog notices

`criticizer` is the model-facing role name for the native Advisor plus its SSOT blog duties. OMP settings, tool IDs and telemetry still use their native names.

Herd+ sends each committed criticizer blog append or drop to **other** live
solvers in the same root session—excluding the authoring criticizer's own
teammate (the session it advises). Broadcasts are for others; `advise` is for
your teammate. Each notice includes a short excerpt and
the entry ID on the recipient's next natural model request, without waking an
idle solver or starting an extra turn. Use `BlogGet` for the full entry.
Advisor-to-Advisor broadcasts and the compaction snapshot are unchanged.

Advisor and sub-advisor sessions share the original constitution preamble but
use an standalone Criticizer body adapted from OpenCodeReview in
[resources/prompts/criticizer.md](resources/prompts/criticizer.md).
The native Advisor advice policy still applies; this grants no new tools or
authority to direct work, edit files, or finish a Goal.

## Architecture Highlights

- **Golden Workflow & Constitution (`resources/prompts/constitution.md`)**: Both `## core` and `## steward` live once in a byte-stable `systemPrompt` managed block shared across parent and subagents for KV-cache parity. Implementation follows the Golden Workflow floor: read-only `scout` recon → parallel adversarial `qa` RED + disjoint `devops` GREEN → `devops` integration.
- **Zero-Copy Lazy Disk Prefix Inheritance & Compaction-Window Tool Freeze**: At fork time, the parent captures a lightweight `DiskPrefixPointer` (`{ sessionFile, byteOffset, leafId }`) before committing its next turn receipt. Subagents write zero parent history into their own `.jsonl` and lazily materialize `[0, byteOffset)` (memoized in a `WeakMap`) in `beforeModelCall`, while `qa-cache-prefix` and `tool-window` keep wire tool declarations byte-identical across OpenAI Completions, Anthropic Messages, and OpenAI / Codex Responses within each compaction window. Async returns are report-only and append-only, keeping the parent prefix cache intact.
- **Incremental Checkpoint + Delta State Persistence**: Session state persists via `checkpoint` + `delta` journal records (`src/core/domain/state-delta.mjs`) instead of re-appending full snapshots on every transition.
- **Two Orthogonal Extensions in One Clean Layout**:
  - `./src/host/main.mjs` + `src/core/**`: Orchestration engine (`task` & `yield` wrappers, lazy prefix inheritance, report-only async returns, compaction-window tool freeze).
  - `./src/ui/main.mjs` + `src/ui/**`: Machine-wide fixed-port Web manager and real-time bridge subscribing orthogonally over `pi.events`. Zero cross-imports between `src/core`/`src/host` and `src/ui`.
  - `src/shared/**`: Pure isomorphic tool-view and turn-grouping primitives shared by Node and Web.
  - `web/**`: Same-origin React 19 SPA reusing unmodified `vendor/deer-flow` UI components (`ai-elements/*`, `ui/*`, `workspace/*`) via `web/deerflow/`.
- **Ticket Station Method (`AGENTS.md`)**: Pure synchronous `domain/` modules and decoupled `StewardStation` / `WorkerStation` / `UiBridgeStation` / `ManagerStation` aggregate roots (zero `async`/`await`, zero disk/network I/O, zero `@oh-my-pi/*` imports), enforced by ESLint and architectural ratchet tests.

## Web Workbench UX

三面，单链任务：找会话 → 读回复 → 发下一步（答问 / 打断 / 择机 / 排队）→ 看子代理。

- **会话列表**：本机 omp 会话（live/启动中/最近），过期目录横幅提示刷新；新建在当前项目。
- **对话面**：正文常显、思考与工具过程折叠；agent 提问在对话流尾内联等待卡；生成中发送提供「打断」「择机」「排队」三片动作；断线明确拒绝发送不假成功。
- **子代理面**：子代理运行中/完成摘要与报告入口。

### Web Manager Process & Env Vars

Web 管理器作为独立进程运行，通过 `BUN_BE_BUN=1 omp` 启动，无需额外安装 Bun；所有 `omp` 会话均为从客户端，通过 WebSocket 连接管理器：

- **默认（零配置）**：首个 `omp` 会话自动探测 `http://127.0.0.1:37421`，未发现存活管理器时通过 `manager.lock` 拉起 `BUN_BE_BUN=1 omp src/ui/runtime/manager-main.mjs --ephemeral`。`--ephemeral` 模式下，20s 内无任何会话注册会自动退出；最后一个会话断开约 3s 后自动退出。
- **常驻主（dedicated）**：手动运行不带 `--ephemeral` 的独立主进程，直到收到 `SIGINT`/`SIGTERM` 才退出：
  ```bash
  BUN_BE_BUN=1 omp src/ui/runtime/manager-main.mjs

  # 非回环地址监听（必须显式提供 token；HTTPS/WSS 需前置反代终止 TLS 并转发 Host）
  HERD_OMP_UI_URL=http://0.0.0.0:37421 HERD_OMP_UI_TOKEN=<secret> \
    BUN_BE_BUN=1 omp src/ui/runtime/manager-main.mjs
  ```
- **环境变量**：
  - `HERD_OMP_UI_URL`（默认 `http://127.0.0.1:37421`）：主端监听地址，或从端直连地址（显式设置后从端**不会**在本机自动拉起主）。
  - `HERD_OMP_UI_TOKEN`：鉴权令牌。非回环监听或连接远端 URL 时必填；本机回环默认复用 `0600` 共享令牌文件。
  - `HERD_OMP_UI_TRAY=off`：禁用系统托盘图标。
  - 旧变量 `OMP_UI_PORT`、`OMP_UI_TOKEN` 仍作为回退兼容。

## Commands

- `/herd [chinese [on|off] | model [value [text...]]]` — 查看或切换功能开关（如 `/herd chinese off`、`/herd model smol:low`）。
- `/herd-diag` — 打印最近的 Herdchestra 诊断信息与 provider 帧观测。
- `/web` — 显示本地 Herdchestra Web Workbench 地址与访问 token。

## Build & Verification

```bash
# Clone with unmodified DeerFlow UI submodule (or init after cloning)
git submodule update --init --recursive

# Install root & Web dependencies (local node_modules, no /tmp symlink)
bun install
bun run web:install
bun run web:build
bun run web:typecheck

# Test suites & architectural lint
# Note: tests/architecture checks the built SPA artifacts in web/dist,
# so run `bun run web:build` before `bun test` or `bun run check`.
bun test
bun run lint
bun run typecheck
bun run check
```

## Third-Party Notices

Herdchestra reuses unmodified UI components and visual tokens from [DeerFlow](https://github.com/bytedance/deer-flow) under the MIT License (`vendor/deer-flow`). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
