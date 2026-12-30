# Herdchestra

Herdchestra is an OMP/pi extension (`src/host/main.mjs`) for orchestrating async sub-tasks via the official `task` tool while tracking working distinctions via `hindsight`.

## Design

- **Official `todo` preserved**: no custom `ledger` tool shadows the host `todo` tool.
- **Orthogonal `hindsight` ops**: `hindsight` accepts `{op:"INTO"|"REPLACE",axes:{"axis":["value"]}}` (use `{op:"INTO",axes:{}}` when nothing changed; normalized internally under `/hindsight/<axis>/<value>`). `canonicalLinchpinCombination` takes one existing `/<axis>/<value>` path per axis.
- **Lifecycle (#1 + #2 + #7)**:
  - Outer `task` calls are tracked in the scope ledger; nested async `task` calls from bound child sessions are refused.
  - `dispatchAsync` delegates strictly through the official `task` callback.
  - Projected parent prefixes are attached lazily in memory and during child compaction (`session_before_compact`), then retired after compaction (`session_compact`) or shutdown (`session_shutdown`).
  - Parent and child sessions share one CAS ledger tree.

## Verification

Run `bun run test` (runs `bun test tests/core`).

## Optional web workbench

The package loads only the host extension by default. To try the browser workbench from a checkout, use Bun 1.4.4 or later and an installed OMP executable.

```sh
git submodule update --init vendor/deer-flow
git submodule update --init vendor/DeskDive
bun install --frozen-lockfile
(cd web && bun install --frozen-lockfile)
bun run web:build
omp -e "$PWD/src/ui/main.mjs"
```

### DeskDive MCP auto-mount

Herdchestra vendors [DeskDive](https://github.com/lymvista/DeskDive) at `vendor/DeskDive`. Build the release binary with Rust/Cargo (on Linux, append `-- --features wayland` for native Wayland support):

```sh
git submodule update --init vendor/DeskDive
bun run build:deskdive
```

On `session_start` for non-child OMP sessions, Herdchestra resolves the DeskDive binary (`DESKDIVE_BIN`, `vendor/DeskDive/target/release/deskdive`, `PATH`, `~/.local/bin`, `~/.cargo/bin`) and automatically mounts it into the active session via `o2ctl mcp mount deskdive -- <binary> mcp` when not already mounted. If no binary or `o2ctl` is present, startup continues without error.

Run `/web` in OMP and open the displayed address. The default is `http://127.0.0.1:37421/`. The six-digit pairing code expires after two minutes. Paired browsers can operate OMP. Downloads require separate read permissions as described below. Keep the listener on loopback unless you have set up trusted remote access.

Saved conversations open immediately for reading. When a conversation stays selected in a visible tab for 250 ms, the workbench tries to resume OMP in the background. Sending a message or opening the model or thinking selector can start the same process sooner. If startup fails, you can keep reading and retry. You can also branch from a reply, search history, bookmark turns, fold steps and replies independently, attach files and customize reading preferences. Use Cmd/Ctrl+F to search the selected conversation or Cmd/Ctrl+K to search across conversations.

After configuring [project permissions](#project-permissions), open **Projects → +** in the sidebar and choose **导入项目**. You can also drop a directory, ZIP, or TAR archive onto the page. The manager needs Python 3 (3.11 or later recommended) for imports. Directory selection applies filters by default. Archives include hidden files and configuration, so inspect them before importing. Opening a project can load its OMP configuration. Importing is separate from read-only file browsing.

The command above loads the UI for one session. To use both extensions from an uninstalled checkout, add `-e "$PWD/src/host/main.mjs"`. For new or resumed sessions launched from the browser, install tmux and configure OMP to load the UI entry persistently in those sessions. Load the host entry persistently as well if you want orchestration. The new process does not inherit the initial command’s `-e` flags. Set `HERD_OMP_UI_TRAY=off` to disable the tray icon.

On startup the host checks `herdchestra.enabled` in the working directory's `.omp/config.yml`, then the active OMP profile's `config.yml` (or existing `config.yaml`), then defaults to true. Explicit project values override either global choice. Disabling orchestration leaves the separately loaded UI available.

With a live OMP session selected, the workbench can save profile defaults and project overrides separately for the model, thinking level, compaction, retries, retry count, subagents and orchestration defaults including Vibe and Review. Resetting an override removes that field. The workbench shows persistent settings for new processes. OMP's own trust checks, command-line overlays and session overrides still apply.

In **Model & thinking**, new Web conversations can use the last model across the active profile, the last model for this working directory, OMP's startup selection, or a fixed model. Project settings can inherit the global choice. Existing fixed roles remain in `modelRoles.default`. The Web-specific `herdchestra.newSessionModel` setting accepts `last` and `omp`. Without a strategy or fixed role the workbench follows the profile's last used model. The host records model IDs on committed user messages in a private SQLite store under the profile's `herdchestra-web/` directory. Opening history never applies this policy.

For remote access, see [mobile pairing and private networks](MOBILE-SETUP.md) or [Cloudflare Tunnel and Access](CLOUDFLARE-SETUP.md). The Cloudflare guide compares automatic transport, HTTP/2 and an SSH jump host. Section 6 covers two computers sharing one jump host. See the [workbench guide](web/DESIGN.md) for UI details. These guides are in Chinese.

Run `bun run check:ui` to build the example, type-check, lint and run the UI and architecture tests.

### Historical input suggestions

Opening a saved conversation can trigger an additional model request to generate a missing suggestion. This can incur provider charges. In Settings → Model list, choose the model for these requests or disable them. The manager stores this choice for all browsers, independently of the model checkboxes. The default follows the active OMP session model. A fixed model can use a specific effort from its declared levels. An unavailable fixed model skips backfill. An unavailable effort reverts to automatic. Native OMP suggestions still use the active chat model.

The optional request includes a short prediction instruction and excerpts from up to three recent user/final-answer pairs. Text already embedded in a message can be included. The two text fields together are capped at 1,850 UTF-8 bytes before provider framing. The request asks for at most 100 output tokens. Some transports omit the cap, so the client also aborts after 400 UTF-8 bytes of streamed text and thinking. This cannot bound hidden reasoning or provider billing. Automatic effort requests reasoning off or the lowest supported level. Successful suggestions stay cached for the reply. A decline is reused for the same model, effort and prediction prompt. A new combination can try once, including after an upgrade from an unversioned empty result. A failed request may retry once on a later visit after five minutes.

Suggestions appear as gray text in the empty message field. Press Tab or tap the fill button to edit the suggestion as a draft. Esc or typing hides it for this visit. Reopening the chat with an empty draft restores the suggestion without another model request.

### Read-only workspace files

File operations are disabled by default. Pairing and OMP access alone do not enable them. The manager requires an explicit policy and a separate file reader. Only give the reader read-only mounts for approved project data. Keep browser logins, model credentials, OMP state and logs outside those mounts.

For a single Linux project, run the following under a supervisor alongside the manager. Use an absolute, canonical project path, a dedicated private socket directory outside the project, Bun and Bubblewrap. The helper maps the project to `/work/playground` inside the reader. OMP must use this same path in its own namespace.

```sh
bash src/ui/runtime/file-reader-linux.sh "$(command -v bun)" "$PROJECT" "$PRIVATE_IPC"
```

Mount the private socket directory read-only at `/run/workspace-files` in the manager namespace. Pass the following environment to the manager at startup.

```sh
export HERD_OMP_FILE_SOCKET=/run/workspace-files/reader.sock
export HERD_OMP_FILE_ACCESS='{"roots":["/work/playground"],"browser":["browse","preview","download"],"bearer":[]}'
```

The manager validates each live session's working directory against `roots`. The reader separately checks its mounted roots. A session inside a permitted subdirectory is confined to that subdirectory. The `browse` grant covers listing and filename search, `preview` grants image bytes, and `download` covers files, chat links and ZIPs. Browser grants apply to paired sessions. Bearer clients have a separate grant list. Missing grants deny access. Restart the services to apply changes. If the reader stops, file requests fail closed. OMP tools and conversation search are separate capabilities.

### Project permissions

Project operations are disabled by default. Set `HERD_IMPORT_ROOT` to a dedicated absolute directory within an authorized root. The manager needs Python 3 and the file policy above. Listing and opening projects require `browse`. Creating, importing, renaming, archiving and restoring also require `projects`. The manager needs write access to the project directory for creation and import. Keep the separate reader's mount read-only.

For example, to let paired browsers manage projects under a dedicated directory, set the following in the manager environment alongside `HERD_OMP_FILE_SOCKET`. This example leaves previews, downloads and bearer access disabled.

```sh
export HERD_IMPORT_ROOT=/work/playground/Projects
export HERD_OMP_FILE_ACCESS='{"roots":["/work/playground"],"browser":["browse","projects"],"bearer":[]}'
```

Renaming changes the display label. Archiving hides a project without removing its files. Preserve the manager's private browser storage, project directories and OMP session history separately during upgrades.
