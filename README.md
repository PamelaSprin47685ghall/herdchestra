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
bun install --frozen-lockfile
(cd web && bun install --frozen-lockfile)
bun run web:build
omp -e "$PWD/src/ui/main.mjs"
```

Run `/web` in OMP and open the displayed address. The default is `http://127.0.0.1:37421/`. The six-digit pairing code expires after two minutes. Paired browsers can operate OMP. Downloads require separate read permissions as described below. Keep the listener on loopback unless you have set up trusted remote access.

Open saved conversations without starting an OMP process. Sending the first message resumes the conversation. You can also branch from a reply, search history, bookmark or fold turns, attach files and customize reading preferences. Use Cmd/Ctrl+F to search the selected conversation or Cmd/Ctrl+K to search across conversations.

After configuring [project permissions](#project-permissions), open **Projects → +** in the sidebar and choose **导入项目**. You can also drop a directory, ZIP, or TAR archive onto the page. The manager needs Python 3 (3.11 or later recommended) for imports. Directory selection applies filters by default. Archives include hidden files and configuration, so inspect them before importing. Opening a project can load its OMP configuration. Importing is separate from read-only file browsing.

The command above loads the UI for one session. To use both extensions from an uninstalled checkout, add `-e "$PWD/src/host/main.mjs"`. For new or resumed sessions launched from the browser, install tmux and configure OMP to load the UI entry persistently in those sessions. Set `HERD_OMP_UI_TRAY=off` to disable the tray icon.

On startup the host checks `herdchestra.enabled` in the working directory's `.omp/config.yml`, then the active OMP profile's `config.yml` (or existing `config.yaml`), then defaults to true. Explicit project values override either global choice. Disabling orchestration leaves the separately loaded UI available.

With a live OMP session selected, the workbench can save profile defaults and project overrides separately for the model, thinking level, compaction, retries, retry count, subagents and orchestration defaults including Vibe and Review. Resetting an override removes that field. The workbench shows persistent settings for new processes. OMP's own trust checks, command-line overlays and session overrides still apply.

In **Model & thinking**, new Web conversations can use the last model across the active profile, the last model for this working directory, OMP's startup selection, or a fixed model. Project settings can inherit the global choice. Existing fixed roles remain in `modelRoles.default`. The Web-specific `herdchestra.newSessionModel` setting accepts `last` and `omp`. Without a strategy or fixed role the workbench follows the profile's last used model. The host records model IDs on committed user messages in a private SQLite store under the profile's `herdchestra-web/` directory. Opening history never applies this policy.

For remote access, see [mobile pairing and private networks](MOBILE-SETUP.md) or [Cloudflare Tunnel and Access](CLOUDFLARE-SETUP.md). The Cloudflare guide compares automatic transport, HTTP/2 and an SSH jump host. Section 6 covers two computers sharing one jump host. See the [workbench guide](web/DESIGN.md) for UI details. These guides are in Chinese.

Run `bun run check:ui` to build the example, type-check, lint and run the UI and architecture tests.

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
