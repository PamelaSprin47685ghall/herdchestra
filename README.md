# Herdchestra

Native `omp` wrappers for `task`, `yield`, `goal`, and `wait`—adding lazy-prefix subagent inheritance, report-only async returns, G2 working hindsight and one shared budgeted future plan (with read-only `BlogGet` for historical entries), and a DeerFlow-powered local Web Workbench.

## Mental Model

Herdchestra acts as a thin context and role-lifecycle lens over native `omp` primitives, with a working-record layer and one shared budgeted todo ledger. The added host tool `BlogGet` remains a read-only lookup for historical blog entries:

| Native `omp` Primitive | Herdchestra Overlay |
|---|---|
| **`task`** | Accepts `{ context, sync, async }`, where `sync` is one required `{ agent, name?, task, solutionSpace }` foreground item that keeps the main session on the critical path instead of idling, and `async` is a required array of such background items (pass `[]` only after thinking carefully about whether there truly are no independent slices to run in parallel), with four built-in roles—`scout` (read-only reconnaissance), `qa` (adversarial RED tests & verification), `devops` (disjoint implementation & integration), and `side` (independent work orthogonal to the main thread). Only MAIN may dispatch `task`; workers and sync roles never dispatch and must `yield` to MAIN first. Workers and sync roles perform finer subdivisions themselves as local synchronous substeps in their current session and role (no nested dispatch or grandchildren); finish the assigned slice and report its result or blocker via `yield`. Each `async` item runs a subagent on the `task` model in its own `AgentSession` with zero-copy lazy disk-prefix inheritance. The `sync` item continues in the current MAIN session and model under that role, with no fork. One call may contain both: the whole batch is validated and registered before workers launch, while async siblings inherit MAIN's dispatch-time prefix rather than the sync foreground entry. |
| **`yield`** | Native contract: `{ data }` on success, `{ error }` on failure. Inside an async subagent, ends the scope and returns only its report and structured `{ data, error }` payload in the final wake prompt, appended to the parent conversation without copying its working transcript. Inside a sync role, exits only the role overlay back to MAIN in the same session. In MAIN, forwards to native `yield`. |
| **`todo`** | One shared live future plan and budget ledger for MAIN, sync, and async children. Use the existing `init`/`append` and `start`/`done`/`drop`/`rm` operations; each new task specifies a concrete independently verifiable outcome and a positive integer budget. Every successful todo call returns the same native budget snapshot and a read-only `/todo` tree projection. The tree is not a second plan or mutation API. |
| **Advisor (if enabled in native OMP)** | Native advice remains directed to the advised session. Advisor is no longer responsible for maintaining the ordinary working-note set; the historical `BlogGet` lookup is read-only and does not broadcast. |
| **`goal`** | Suppresses premature Goal continuation and parks cleanly while asynchronous subagents are in flight, delegating all state transitions to native `goalRuntime`. Sync roles cannot complete a Goal; `yield` to MAIN first. |
| **`wait`** | No-op while Herdchestra is engaged: returns immediately so the agent can end its reply and let the host wake it when subagents settle—no polling. If `wait` is the only tool call in a turn, that turn ends naturally and the host wakes on settlement; native mode stays transparent. |
| **Work-note display** | The G2 snapshot describes past work. Separately, when no work scope is active, MAIN receives a short suggestion to enter one before starting work. It does not repeat inside a sync or worker scope. No synthetic console probe, repeated language instruction, or mode summary is appended. Actual tool results and availability changes remain visible. |

Ordinary native tools such as `read`, `edit`, `eval` and `bash` keep their native work behavior; supported ordinary calls carry structured working-note metadata and the existing todo-budget attribution where required. Steering, including settled async reports, can arrive during a sync role and does not exit it. In MAIN and sync, `running` counts unfinished subagents and `ready` counts pending reports. Process ready reports first. If only background work remains, end the reply normally—even with an active Goal. The host wakes the same role; parking neither exits sync nor completes the Goal.

While Herdchestra is engaged, it keeps full tool descriptions and parameter descriptions in model requests, including worker and Advisor requests. This is a runtime override only: opening an ordinary native conversation without engaged Herdchestra leaves OMP's normal behavior alone.

## Working records (8.6.5)

[8.6.5 release notes](resources/RELEASE-8.6.5.md): the ordinary hindsight guidance now teaches one lunar visibility example; all 8.6.4 planning and tool behavior remains intact.

[8.6.4 release notes](resources/RELEASE-8.6.4.md): only the scope advisory changed; the 8.6.2 plan and hindsight mechanisms are unchanged.

Concurrent additions merge. A whole-space REPLACE wins over a PUT proposed from a view that did not include that replacement, regardless of which tool call arrived first. A PUT made after observing the new view applies normally. For two REPLACEs, the last transaction wins. See [8.6.2 release notes](resources/RELEASE-8.6.2.md).

Two complementary records serve different purposes:

- **Future plan**: use the native todo workflow. Each item is a smallest independently verifiable closed loop (“deliver X; verify Y”) with a positive integer budget. The returned `Tn` is the authoritative attribution ID: chargeable work continues to use the actual open item in `for`, starting on a later assistant beat. All participants share this budget ledger, not copies. The `/todo` projection in successful todo results is read-only; change the plan using native todo operations and exact task text/phase.
- **Hindsight**: a task tree has one shared persistent working-note record of meaningful problem axes and observed values. Each supported ordinary tool call carries three fields:
  - `hindsight: {op: "PUT", path: "/hindsight/rounding/tie"}` appends one value to an axis, creating the axis if needed; an existing value is unchanged. Alternatively, `{op: "REPLACE", axes: {rounding: ["tie", "non-tie"]}}` replaces the entire current hindsight set atomically. Include every distinction you intend to retain; `{}` clears the set, empty arrays denote absent axes, and a single value is permitted. The literal string `"sorry"` is appropriate when no new learning occurred.
  - `trickiestUnconsideredCombination` selects one existing value path per populated axis from the updated record. Select a meaningful previously unconsidered tuple; the only tuple with no axes is `[]`.
  - `trickiestElaboration` describes a consequential neighboring contrast and the next concrete check or action, using Mill's method of difference. If the geometry has no meaningful new neighbor, state the distinction still to discover. Do not invent observations or fake novelty.

Choose axes that explain consequential differences in the problem itself, not verdicts or the stages of an investigation. Prefer genuine MECE distinctions and sufficient variety; do not inflate the Cartesian product with cosmetic labels. Working-note feedback checks coordinates and previously selected tuples, not the truth of a claim or the quality of a solution. It is not a new native execution permission or an alternative budget system.

Committed additions and removals are sent as short, persisted **agent notices** to other already-registered related work sessions. Notices are source-attributed, arrive on the recipient's next natural request, and do not wake it, become user instructions, or reapply a change that already exists in the common ledger. An unchanged PUT or `"sorry"` does not broadcast. Every accepted REPLACE sends a versioned notice, even when the axes happen to be identical; this lets other writers observe the new causal boundary. Native point-to-point advice, asynchronous reports, and role transitions retain their own lifecycle; they are not replaced by these notices.

The old Q&A blog, its stored snapshots, and its historical notices remain archival data. Use `BlogGet` only when a necessary historical lookup is called for. The ordinary Todo interface no longer asks for or updates `blogHindsight`; no automatic conversion from old blog entries into G2 axes is implied.

MAIN, children, and siblings update the same G2 axes **and** the same combination history. A child’s observation is immediately usable in the parent’s next transaction. Each committed call has one tree-wide revision, original wall-clock submission time, and author; revision, not notification delivery time, orders simultaneous updates. A full REPLACE replaces the shared set, not just the writer's view.

An in-scope observer receives committed changes on its next ordinary request. The notice uses the original revision, time and author, does not initiate a turn, and is not another write. A child joins at the current tree head. Compaction and resume retain the shared state and previously explored combinations. Distinct root sessions do not share a ledger. See [8.6.1 release notes](resources/RELEASE-8.6.1.md).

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
