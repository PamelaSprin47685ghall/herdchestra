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

To try the browser workbench from a checkout, use Bun 1.4.4 or later and an installed OMP executable.

```sh
git submodule update --init vendor/deer-flow
bun install --frozen-lockfile
(cd web && bun install --frozen-lockfile)
bun run web:build
omp -e "$PWD/src/ui/main.mjs"
```

### DeskDive MCP auto-mount

Herdchestra automatically downloads the latest prebuilt [DeskDive](https://github.com/lymvista/DeskDive/releases/latest) release binary (verified against `SHA256SUMS`) into the OS user cache directory on first use. To pre-fetch it manually:

```sh
bun run download:deskdive
```

Herdchestra declares DeskDive in root `.mcp.json` using OMP's plugin MCP discovery contract (`omp-plugins`). The stdio wrapper (`src/host/deskdive-stdio-wrapper.mjs`) resolves `DESKDIVE_BIN` when set, or lazily downloads and caches the latest release binary automatically.

### Open the workbench

**On the computer running OMP**, click the tray icon to open the workbench with a one-time `#pair=` pairing code (delivered through a short-lived `0600` redirect file). Local, LAN, and remote connections all use the same pairing-code channel; each OS user runs an independent daemon on an ephemeral high port by default, and permissions follow the OS user boundary. Enable browser cookies.

For other devices, use the interactive OMP main session:

| Command | How to connect |
| --- | --- |
| `/web lan` | Enable LAN access and print login links and a nine-digit PIN. Use a device on the same trusted subnet. No Internet connection is required. |
| `/web lan off` | Disable LAN access and sign out LAN devices. |
| `/web wan` | Enable [Herdchestra Cloud](#herdchestra-cloud). Scan the QR code, open the link or enter its PIN on the plain HTTPS address. |
| `/web wan off` | Disable cloud access and revoke the cloud address. |
| `/web off` | Turn off both LAN and cloud access. |

You can also find the LAN addresses and PIN on the computer under **设置 → 服务器共享 → 远程访问**. A PIN change ends existing LAN logins. A temporary cloud reconnect does not change the PIN.

**Use LAN HTTP only on a trusted network.** The PIN and workbench traffic are not encrypted. Once LAN access is enabled, the local manager listens on private IPv4 and IPv6 unique local (ULA) addresses on the same port. To disable LAN access, set `HERD_OMP_UI_LAN=off` before starting the manager, then restart it if already running. Do not forward this port to the Internet.

**Explicit remote managers and reverse proxies** still use a manager token. Configure the same strong, private `HERD_OMP_UI_TOKEN` on the manager and its OMP clients before startup. Enter it only in the login form of your trusted, encrypted endpoint. Never put it in a shared URL or proxy configuration. Point the proxy at the loopback listener and preserve the original `Host` (including port), `Origin` and forwarding indicators such as `X-Forwarded-For`. A transparent TCP forward to this port can grant local access to anyone who can reach the forward.

Search the turn directory by question, jump to a turn and inspect changes reported by its completed file tools. The progress indicator above the composer opens the current steps or a pending confirmation. Expand the queue to edit or withdraw pending text messages on supported OMP versions. Press Enter with an empty composer to stop a running turn by default. You can disable this shortcut in interaction settings.

On reconnect the workbench requests the last viewed conversation. Reloading the same tab can also restore unsynced draft text. Saved conversations open immediately for reading. When a conversation stays selected in a visible tab for 250 ms, the workbench tries to resume OMP in the background. Sending a message or opening the model or thinking selector can start the same process sooner. If startup fails, you can keep reading and retry. You can also branch from a reply, search history, bookmark turns, fold steps and replies independently, attach files and customize reading preferences. Use Cmd/Ctrl+F to search the selected conversation or Cmd/Ctrl+K to search across conversations.

To import a project, check the [project directory](#project-permissions), then open **Projects → +** in the sidebar and choose **导入项目**. You can also drop a directory, ZIP, or TAR archive onto the page. The manager needs Python 3 (3.11 or later recommended) for imports. Directory selection applies filters by default. Archives include hidden files and configuration, so inspect them before importing. Opening a project can load its OMP configuration. Importing is separate from read-only file browsing.

The command above loads the UI for one session. To use both extensions from an uninstalled checkout, add `-e "$PWD/src/host/main.mjs"`. For new or resumed sessions launched from the browser, install tmux and configure OMP to load the UI entry persistently in those sessions. Load the host entry persistently as well if you want orchestration. The new process does not inherit the initial command’s `-e` flags. Set `HERD_OMP_UI_TRAY=off` to disable the tray icon.

On startup the host checks `herdchestra.enabled` in the working directory's `.omp/config.yml`, then the active OMP profile's `config.yml` (or existing `config.yaml`), then defaults to true. Explicit project values override either global choice. Disabling orchestration leaves the separately loaded UI available.

With a live OMP session selected, the workbench can save profile defaults and project overrides separately for the model, thinking level, compaction, retries, retry count, subagents and orchestration defaults including Vibe and Review. Resetting an override removes that field. The workbench shows persistent settings for new processes. OMP's own trust checks, command-line overlays and session overrides still apply.

In **Model & thinking**, new Web conversations can use the last model across the active profile, the last model for this working directory, OMP's startup selection, or a fixed model. Project settings can inherit the global choice. Existing fixed roles remain in `modelRoles.default`. The Web-specific `herdchestra.newSessionModel` setting accepts `last` and `omp`. Without a strategy or fixed role the workbench follows the profile's last used model. The host records model IDs on committed user messages in a private SQLite store under the profile's `herdchestra-web/` directory. Opening history never applies this policy.

For remote access, see [mobile and private network access](MOBILE-SETUP.md) or [Cloudflare Tunnel and Access](CLOUDFLARE-SETUP.md). The Cloudflare guide compares automatic transport, HTTP/2 and an SSH jump host. Section 6 covers two computers sharing one jump host. See the [workbench guide](web/DESIGN.md) for UI details. These guides are in Chinese.

Run `bun run check:ui` to build the example, type-check, lint and run the UI and architecture tests.

## Herdchestra Cloud

**The packaged workbench needs only OMP with its bundled Bun runtime.** The manager reuses its own executable with `BUN_BE_BUN=1`. Cloud access requires no separate Bun or Node.js installation, account, relay token, local certificate, DNS change or inbound port. Restart the manager and its OMP clients after upgrading.

For a source checkout, follow the [workbench setup](#optional-web-workbench) above. Run `bun install --frozen-lockfile` at the repository root (or `BUN_BE_BUN=1 omp install --frozen-lockfile`) to apply the pinned [lemon-tls patch](patches/lemon-tls@0.12.2.patch) for asynchronous signing. Plain `npm install` does not apply the patch. No Go toolchain or native TLS build is required.

1. Run `/web wan` in OMP. Once online, the command prints a QR code, a clickable login link, the plain HTTPS address and the same nine-digit PIN used in the link. Running it again replaces the pending link and PIN without signing out paired phones. The tray’s **一键上云** and the local workbench’s **设置 → 服务器共享 → 远程访问 → 一键上云** control the same address. Cloud access is off at startup.
2. With cookies enabled, **scan the QR code or open the full link** to sign in immediately. If your terminal wraps the code, use **远程访问** on the computer. Alternatively, open the plain HTTPS address, verify the hostname and type the PIN. The two methods share one login, a two-minute lifetime and a five-error limit. Choose **生成新链接和 PIN** to add another device. A brief reconnect keeps existing sessions.
3. Run `/web wan off` or choose **关闭上云** on the computer to revoke the address. This signs out all phones and cancels any pending link and PIN. Signing out on a phone ends only its session. A new login requires a fresh invitation.

**A paired phone can operate the entire workbench**, including other conversations. Keep the QR code, full link and PIN private. Avoid screenshots, link previews and shared terminals. Registration is anonymous and other subdomains may serve untrusted content. Do not enter credentials on a page simply because its hostname ends in `herd.kw92.cyou`.

### Fixed mode for an unattended machine

Start the manager with `--fixed` (not together with `--ephemeral`) and an explicit `HERD_OMP_UI_PORT` (required in fixed mode, so LAN links and local OMP clients keep one port) to keep the same cloud address and the same nine-digit PIN across restarts and reboots. Then `https://<nine digits>.herd.kw92.cyou` works from any network, and a person needs only the PIN.

- On the first start, the manager writes `~/.omp/herd-omp-ui/fixed.json` (mode 0600) with a random cloud secret and PIN. The relay maps the secret to the address, so this file is the only source of both codes. Back it up to keep the address. Delete it to get a new address and PIN. If the file is malformed, the manager refuses to start and leaves the file unchanged. Each machine needs its own file: two machines with the same secret take the address from each other.
- LAN and cloud access are on at startup. If the uplink fails, the manager retries every 30 s. `/web off` pauses both services until the next restart, and the manager does not quit when both are off.
- The PIN works for the cloud address, LAN and loopback pairing. Any number of devices can use it, with no two-minute limit. Wrong PINs on the cloud address share one budget of 12 per minute, so an attacker cannot find the PIN quickly, but can delay your own login while the attack continues. Treat the PIN like a password, because it gives full control of the workbench.

Example system unit that runs as a normal user (replace the user name, UID and paths):

```ini
[Unit]
Description=Herdchestra Web UI manager (fixed mode)
Wants=network-online.target
After=network-online.target user@1001.service

[Service]
User=kunweiz
Group=kunweiz
WorkingDirectory=/home/kunweiz
# Interactive OMP sessions find the manager through XDG_RUNTIME_DIR; this needs `loginctl enable-linger kunweiz`.
Environment=HOME=/home/kunweiz XDG_RUNTIME_DIR=/run/user/1001 BUN_BE_BUN=1 HERD_OMP_UI_TRAY=off HERD_OMP_UI_PORT=37421
Environment=PATH=/home/kunweiz/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/home/kunweiz/.local/bin/omp /home/kunweiz/public/herdchestra/src/ui/runtime/manager-main.mjs --fixed
Restart=always
RestartSec=5
# Keep tmux servers that the manager started for agent sessions alive across restarts.
KillMode=process

[Install]
WantedBy=multi-user.target
```

### What Keyless TLS protects

The phone's TLS 1.3 session ends on the computer. The relay forwards ciphertext and sees the cleartext handshake hellos, not application data or traffic keys. The computer receives the public certificate chain, never the wildcard private key. It requests a signature by connection ID. The relay checks ownership and permits one request per claimed connection. A separate signer reconstructs the TLS 1.3 server signature input from the observed hellos and the configured certificate and handshake profile. If the signer is unavailable, new phone connections fail rather than falling back to HTTP.

The relay, DNS resolvers and observers of ordinary TLS SNI can see the routing hostname. The manager generates a nine-digit PIN independently of the routing hostname. The locally generated QR code encodes the HTTPS link with that PIN in its `#pair=` fragment. The browser removes the fragment from the address bar at startup and submits the PIN in a same-origin HTTPS POST, then uses a temporary HttpOnly cookie. The relay also sees network addresses, timing and traffic sizes. On HND0, separate service accounts isolate the signer and relay. You still need to trust the operator and verify the exact address. Cloudflare Access does not protect this separate cloud endpoint. For private access, see [private networking](MOBILE-SETUP.md).

### Run a Keyless relay (operators only)

Use a dedicated domain for anonymous tenant content. Replace `cloud.example.org` below with your domain and point it and `*.cloud.example.org` directly at the relay (DNS only). On the computer, set `HERD_CLOUD_DOMAIN=cloud.example.org` and `HERD_CLOUD_URL=https://cloud.example.org:9443` to select this deployment instead of the default `https://herd.kw92.cyou:9443`.

Install with `bun install --frozen-lockfile`. Run the following as **two separate services** on a Unix host with Bun and a private shared group. Leave `HERD_CLOUD_TOKEN` unset. Obtain two independent certificates: one for the fixed uplink host and one with **only** `*.cloud.example.org` as its DNS SAN and an ECDSA P-256 key. Use a PEM chain with the leaf first. Keep the wildcard key readable only by the signer. Give the signer ownership of `/run/herd-signer` (0750, shared group); the relay needs access to its Unix socket (0660), not write access to the directory.

```sh
# Signer: socket, public chain, private key, base domain
bun run cloud:signer /run/herd-signer/sign.sock /etc/herd-relay/phones.pem \
  /etc/herd-signer/phones.key cloud.example.org
```

```sh
# Relay: start after the signer. This configuration enables anonymous registration.
export HERD_CLOUD_DOMAIN=cloud.example.org
export HERD_RELAY_SIGNER=/run/herd-signer/sign.sock
export HERD_RELAY_CHAIN=/etc/herd-relay/phones.pem
export HERD_RELAY_DIRECTORY=/var/lib/herd-relay  # persistent, private, writable by the service
export HERD_RELAY_CERT=/etc/herd-relay/control-fullchain.pem
export HERD_RELAY_KEY=/etc/herd-relay/control-key.pem
bun run cloud:relay
```

Renew both certificates outside the application. After rotating the wildcard chain, restart the signer and then the relay with the same new public chain. After rotating just the control certificate, restart the relay. Use DNS-01 for a public wildcard certificate. Do not issue public certificates per address. Certificate transparency logs would expose the hostname. Registration never changes DNS, and the application needs no DNS provider API key.

Run one relay instance. Expose TCP 443 (phone, no TLS termination) and TCP 9443 (HTTPS control and duplex carriers). Grant the service permission to bind a low port or redirect to a high `HERD_RELAY_PORT`; `HERD_RELAY_HOST` and `HERD_RELAY_CONTROL_PORT` override the listen address and uplink port. For an existing local HTTPS server, `HERD_RELAY_FALLBACK_HOSTS` is a comma-separated allowlist of exact SNI names sent unchanged to `127.0.0.1:HERD_RELAY_FALLBACK_PORT`. Keep that listener separate from the relay. The backend sees a loopback peer, not the original client: do not use this option for sites that authorize by source address. Preserve `leases.sqlite` across deployments so a retired address cannot be reassigned to another computer.

Each phone connection gets one dedicated full-duplex HTTP/1.1 POST. Both directions use chunked `video/mp2t` private-data transport, following the [tcp-ocean framing](https://github.com/PamelaSprin47685ghall/tcp-ocean/blob/39666152546071cdbe77fdba644a95487cfe27ad/src/Tbt.Carrier/HttpVideo.fs#L1-L49), with no link aggregation or guaranteed network priority. Do not buffer either body. Browser, OMP and relay control sessions use only Socket.IO long polling. The relay limits unknown addresses to 12 per minute and new addresses to six per ten minutes per source IPv4 or IPv6 /64, with global limits. Reconnection does not spend the registration budget. These in-memory limits reset on relay restart; they are not volumetric DDoS protection.

On hosts without [Bun CPU support](https://bun.com/docs/installation#cpu-requirements), the server programs also run with Node.js 22.13+: `node src/cloud/signer.mjs` with the same four arguments and `node src/cloud/relay.mjs`. This choice is independent of the computer running OMP.

Run `bun run test:cloud` and `bun test tests/ui/cloud-access.test.mjs` with OpenSSL available for temporary test certificates. The tests use isolated local listeners.

### Private relay with local keys (optional)

For a trusted private deployment only, omit `HERD_RELAY_SIGNER` and `HERD_RELAY_CHAIN` on the relay and set a strong `HERD_CLOUD_TOKEN` there. Keep the control certificate and relay directory settings above. On the computer, point `HERD_CLOUD_URL` and `HERD_CLOUD_DOMAIN` at your private relay and explicitly set **all three** of `HERD_CLOUD_TOKEN` (same registration secret, not the OMP token), `HERD_CLOUD_CERT` (wildcard chain path) and `HERD_CLOUD_KEY` (matching private key path). Restrict key and token access to their owner. Never share a wildcard key with untrusted users.

For the public service, unset those three variables and remove any private URL/domain overrides before restarting the manager. Old files under `~/.omp/herd-omp-ui/` no longer select a mode. A partial credential configuration fails instead of silently publishing to a public relay.

### Recycle conversations and projects

Set `HERD_OMP_UI_TRASH=on` before starting a local manager on Linux or macOS with Python 3 available as `python3`. Restart the manager and update the OMP extension in active sessions. The feature is off by default. Use one manager for the profile.

In a signed-in browser, choose **删除对话** or **删除项目** from the sidebar menu. Review the project name and affected conversations before confirming. Finish running work and save drafts first. An idle writer must acknowledge shutdown and disconnect before a move. If another tab removes a conversation while you are editing offline, copy the recovered text when you reconnect, before closing the tab.

Open **设置 → 数据管理** to restore or permanently remove an entry. The manager keeps deleted records for 30 days under `~/.omp/agent/sessions/.herd-trash` and processes expired entries while running. Keep this hidden directory with the rest of the session tree when migrating. A project removal leaves the project folder and its contents in place. Restore refuses to overwrite a recreated file or reuse a replacement project directory.

### Historical input suggestions

Opening a saved conversation can trigger an additional model request to generate a missing suggestion. This can incur provider charges. In Settings → Model list, choose the model for these requests or disable them. The manager stores this choice for all browsers, independently of the model checkboxes. The default follows the active OMP session model. A fixed model can use a specific effort from its declared levels. An unavailable fixed model skips backfill. An unavailable effort reverts to automatic. Native OMP suggestions still use the active chat model.

The optional request includes a short prediction instruction and excerpts from up to three recent user/final-answer pairs. Text already embedded in a message can be included. The two text fields together are capped at 1,850 UTF-8 bytes before provider framing. The request asks for at most 100 output tokens. Some transports omit the cap, so the client also aborts after 400 UTF-8 bytes of streamed text and thinking. This cannot bound hidden reasoning or provider billing. Automatic effort skips reasoning probes. History requests honor `composer.predictionTimeoutMs` and fall back to 15 seconds when it is unset or invalid. Provider diagnostics are filtered from suggestions and treated as failed backfills. Successful suggestions stay cached for the reply. A decline is reused for the same model, effort and prediction prompt. A new combination can try once, including after an upgrade from an unversioned empty result. A failed request may retry once on a later visit after five minutes.

Suggestions appear as gray text in the empty message field. Press Tab or tap the fill button to edit the suggestion as a draft. Esc or typing hides it for this visit. Reopening the chat with an empty draft restores the suggestion without another model request.

### Choose existing projects on the host

On a trusted Linux or macOS workstation with Python 3 and tmux, set `HERD_OMP_NATIVE_PROJECTS=on` before starting OMP and the local manager. Leave `HERD_IMPORT_ROOT` unset. Restart both after upgrading. The default picker still lists `~/Projects` and supports creating projects, folder drops and ZIP/TAR imports. **浏览电脑** adds path entry, favorites and recent projects. An explicit `HERD_IMPORT_ROOT` keeps the original restricted picker even when native browsing is requested.

In **Projects → +**, choose a folder on the host or create one. Only open trusted projects. OMP can load instructions and extensions from them. The browser uses the host account’s filesystem permissions. Use **管理工作目录** to save additional directories for a project, or select extras for one launch. The manager passes them to OMP as separate `--add-dir` arguments and leaves OMP configuration files unchanged.

Project defaults (**默认附加目录**) apply on launch and resume. Use **＋ → 管理会话目录** beside the message input or **⋯ → 会话目录** on a sidebar conversation to review the current workspace. This can resume a saved session. In either directory picker, choose **新建文件夹** and **新建并添加** to attach a new folder without registering a project. Adding or removing directories requires an idle TUI with workspace editing and prompt refresh support. Removing a directory from the session leaves its files intact. Saved conversations can browse, preview and download files without starting OMP. Saved shortcuts come from the session header until the live workspace is available.

**＋ → 浏览文件** opens the project folder. In native mode a signed-in browser can also navigate to the manager account’s home, system root, available mounts and other readable folders, including files outside the project. Only share this mode with people you trust with that access. The operating system and deployment sandbox still apply. Browsing does not change the working directory, register projects or send content to a model. **添加到当前会话** explicitly adds the displayed folder to OMP for this conversation. **从当前会话移除** leaves project defaults and disk contents unchanged.

### Read-only workspace files

Desktop mode no longer wraps file reading or tmux launch in a Bubblewrap sandbox (`file-reader-linux.sh` and `isolated-launch.mjs` have been removed). File and project operations follow the running OS user's permissions. For multi-user deployments, run a separate daemon per OS user (and use OS/PAM isolation if hosting multi-tenant SaaS).

The manager reads files in process and checks that the request still belongs to the selected session and working directory. Remove obsolete standalone reader and grant settings when upgrading.

### Project permissions

The local manager uses `~/Projects` by default. Set `HERD_IMPORT_ROOT` to an absolute path to change where the picker lists folders and where imports are created. The picker manages direct children of this directory. It does not restrict which working directories OMP can use. Check the service account’s filesystem permissions before sharing access.

Renaming changes the display label. Archiving hides a project without removing its files. Preserve the manager's private browser storage, project directories and OMP session history separately during upgrades.
