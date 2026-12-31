// Standalone Web UI manager entrypoint.
// Invoked directly as:
//   BUN_BE_BUN=1 <ompPath> src/ui/runtime/manager-main.mjs [--ephemeral]
//
// Zero top-level side effects so dynamic imports (e.g. architecture ratchets)
// never bind a port, register signal handlers, or exit the process.

import { homedir } from "node:os";
import { join } from "node:path";
import { resolveManagerConfig } from "../domain/manager-config.mjs";
import { consumeLaunchContext, createLaunchContext, pruneLaunchContexts, removeLaunchContext } from "./launch-context.mjs";
import { scanMachineSessions } from "./machine-catalog.mjs";
import { removeManagerEndpoint, sharedManagerToken, writeManagerEndpoint } from "./manager-client.mjs";
import { createManagerTray } from "./manager-tray.mjs";
import { createCloudAccess } from "./cloud-access.mjs";
import { createLanAccess } from "./lan-access.mjs";
import { openNetworkHistory } from "./network-history.mjs";
import { openModelVisibility } from "./model-visibility.mjs";
import { openProjectRegistry } from "./project-registry.mjs";
import { openSessionList } from "./session-list.mjs";
import { openBrowserSessions } from "./remembered-browsers.mjs";
import { createManagerServer } from "./server.mjs";
import { buildNewLaunch, buildResumeLaunch } from "./session-catalog.mjs";
import { createSessionService } from "./session-service.mjs";
import { systemTray } from "./system-tray.mjs";
import { executeTmuxLaunch } from "./tmux-launch.mjs";
import { record } from "./diagnostics.mjs";
import { ensureDisplayEnv } from "./display-env.mjs";

const EPHEMERAL_STARTUP_IDLE_MS = 20_000;

function launchContextDirectory() {
	return join(process.env.XDG_RUNTIME_DIR || join(homedir(), ".omp", "run"), "herd-omp-ui", "launch");
}

function resolveOmpPath(env) {
	const ompPath = env?.OMP_PATH ?? Bun.which("omp") ?? process.execPath;
	if (!ompPath) {
		throw new Error("找不到 omp 可执行文件：请确认 omp 在 PATH 中。");
	}
	return ompPath;
}

function createTmuxRunner() {
	return async (command, args) => {
		const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { code, stdout, stderr };
	};
}

function createLocalLaunch({ env, url, port, token }) {
	return async (plan, session) => {
		const path = await createLaunchContext({ directory: launchContextDirectory(), url, port, token });
		const cleanup = () => {
			void removeLaunchContext(path).catch((error) => record("launch-context-cleanup", error));
		};
		try {
			const ompPath = resolveOmpPath(env);
			const spec = session
				? buildResumeLaunch({ session, ompPath, launchId: plan.launchId, contextPath: path })
				: buildNewLaunch({ cwd: plan.cwd, ompPath, launchId: plan.launchId, contextPath: path });
			const run = createTmuxRunner();
			const hasSession = async (name) => {
				const result = await run("tmux", ["list-sessions", "-F", "#{session_name}"]);
				return result.code === 0 && result.stdout.split("\n").includes(name);
			};
			if (await hasSession(spec.tmuxSession)) {
				throw new Error(`tmux session already exists: ${spec.tmuxSession}`);
			}
			const result = await executeTmuxLaunch({
				spec,
				contextPath: path,
				run,
				hasSession,
				removeContext: removeLaunchContext,
				record,
			});
			if (!result.ok) throw new Error(result.message || "tmux launch failed");
			const timer = setTimeout(cleanup, 60_000);
			timer.unref?.();
			return { tmuxSession: spec.tmuxSession };
		} catch (error) {
			cleanup();
			throw error;
		}
	};
}

async function probeExistingManager(url) {
	try {
		const response = await fetch(`${url}/api/manager/identity`, {
			signal: AbortSignal.timeout(750),
		});
		if (!response.ok) return false;
		const identity = await response.json();
		return identity?.name === "herd-omp-ui-manager";
	} catch {
		return false;
	}
}

export async function runManagerMain(argv = process.argv.slice(2), env = process.env) {
	const ephemeral = argv.includes("--ephemeral");
	const contextPath = env?.OMP_UI_LAUNCH_CONTEXT;
	if (env === process.env) {
		delete process.env.BUN_BE_BUN;
		if (contextPath) delete process.env.OMP_UI_LAUNCH_CONTEXT;
	}
	const launchContext = contextPath ? await consumeLaunchContext(contextPath) : null;
	const config = resolveManagerConfig({ env, launchContext, forManager: true });
	// Auto-spawn also passes the local runtime token through a launch context.
	const runtimeToken = config.isLoopback && (!config.token || launchContext) ? await sharedManagerToken() : null;
	const token = config.token ?? runtimeToken;
	const remoteOnly = !config.isLoopback;
	const staticDir = new URL("../../../web/dist/", import.meta.url).pathname;
	const diagnostics = { record };

	if (!remoteOnly) {
		try {
			const { diagnostics: cleanupErrors } = await pruneLaunchContexts({
				directory: launchContextDirectory(),
			});
			for (const error of cleanupErrors) record("launch-context-cleanup", error);
		} catch (error) {
			record("launch-context-cleanup", error);
		}
	}

	let projects;
	const listSessions = remoteOnly
		? undefined
		: async ({ extraDirs = [] } = {}) => {
				const { sessions, diagnostics: errors } = await scanMachineSessions({
					roots: [join(homedir(), ".omp", "agent", "sessions")],
					extraDirs,
				});
				for (const error of errors) record("session-catalog", error);
				return projects ? projects.attach(sessions) : sessions;
			};

	const agentSocket = env.HERD_OMP_AGENT_SOCKET;
	const sessionService = remoteOnly
		? undefined
		: createSessionService({
				loadSessions: listSessions,
				buildNewPlan: ({ cwd }) => buildNewLaunch({ cwd, ompPath: resolveOmpPath(env) }),
				buildPlan: (session) => buildResumeLaunch({ session, ompPath: resolveOmpPath(env) }),
				launch: createLocalLaunch({ env, url: config.managerUrl, port: config.port, token }),
			});

	const cloud = remoteOnly ? null : createCloudAccess({ env });
	const lan = !remoteOnly && env.HERD_OMP_UI_LAN !== "off" ? createLanAccess({ enabled: false }) : undefined;
	const tray =
		!remoteOnly && env?.HERD_OMP_UI_TRAY !== "off"
			? createManagerTray({
					cloud,
					lan,
					url: config.managerUrl,
					resolveUrl: () => server?.url ?? config.managerUrl,
					issuePairPin: () => server?.issueTrayPin?.() ?? null,
					adapter: systemTray,
					diagnostics,
					onQuit: () => {
						if (!server) return;
						void server.quit().catch((error) => record("manager-tray-quit", error));
					},
				})
			: null;

	// The auto-generated loopback agent token lives in the runtime directory
	// and can change at every deployment. Only an explicit token scopes logins.
	// This private directory is mounted across releases. The sidebar has its
	// own database, independent of login expiry and temporary runtime tokens.
	const directory = join(homedir(), ".omp", "herd-omp-ui", "browsers");
	const sessions = openBrowserSessions({
		directory,
		managerUrl: config.managerUrl,
		configuredToken: token === runtimeToken ? null : token,
	});
	let server;
	let sessionList, modelVisibility, networkHistory;
	let hadExposure = false;
	let stopIfAllOffTimer;
	let unsubCloud, unsubLan;
	function syncExposureLifecycle() {
		if (!server || remoteOnly) return;
		const lanOn = Boolean(lan?.isEnabled?.());
		const wanOn = Boolean(cloud?.snapshot?.().enabled);
		if (lanOn || wanOn) {
			hadExposure = true;
			if (stopIfAllOffTimer) {
				clearTimeout(stopIfAllOffTimer);
				stopIfAllOffTimer = undefined;
			}
			return;
		}
		if (hadExposure && !stopIfAllOffTimer) {
			stopIfAllOffTimer = setTimeout(() => {
				stopIfAllOffTimer = undefined;
				if (server && !lan?.isEnabled?.() && !cloud?.snapshot?.().enabled) {
					void server.quit().catch((error) => record("manager-auto-quit", error));
				}
			}, 50);
			stopIfAllOffTimer.unref?.();
		}
	}
	try {
		if (!remoteOnly && env.HERD_IMPORT_ROOT) projects = openProjectRegistry({ directory, managerUrl: config.managerUrl });
		modelVisibility = openModelVisibility({ directory, managerUrl: config.managerUrl });
		sessionList = openSessionList({ directory, managerUrl: config.managerUrl });
		networkHistory = openNetworkHistory({ directory, managerUrl: config.managerUrl, hosts: env.HERD_OMP_NETWORK_HOSTS });
		server = await createManagerServer({
			cloud,
			lan,
			networkHistory,
			hostname: config.hostname,
			preferredPort: config.port,
			sessions,
			sessionList,
			modelVisibility,
			token,
			staticDir,
			remoteOnly,
			fileEnv: env,
			projects,
			agentSocket,
			idleTimeoutMs: null,
			startupIdleTimeoutMs: ephemeral ? EPHEMERAL_STARTUP_IDLE_MS : null,
			onListSessions: listSessions,
			ensureSession: sessionService?.ensureSession,
			newSession: sessionService
				? (input, waitForLaunch) => sessionService.newSession(input, waitForLaunch)
				: undefined,
			diagnostics,
			onClose: async () => {
				if (stopIfAllOffTimer) { clearTimeout(stopIfAllOffTimer); stopIfAllOffTimer = undefined; }
				unsubCloud?.();
				unsubLan?.();
				if (config.isLoopback && !remoteOnly) await removeManagerEndpoint(process.pid);
				networkHistory?.close();
				projects?.close();
				modelVisibility.close();
				sessionList.close();
				sessions.close();
				await tray?.stop?.();
			},
		});
		if (cloud?.subscribe) unsubCloud = cloud.subscribe(syncExposureLifecycle);
		if (lan?.subscribe) unsubLan = lan.subscribe((state) => {
			if (!state.enabled) sessions.closeLan();
			syncExposureLifecycle();
		});
		if (config.isLoopback && !remoteOnly) {
			await writeManagerEndpoint({ url: server.url, port: server.port, pid: process.pid });
		}
	} catch (error) {
		networkHistory?.close();
		projects?.close();
		modelVisibility?.close();
		sessionList?.close();
		sessions.close();
		if (
			ephemeral &&
			(error?.code === "EADDRINUSE" || String(error).includes("EADDRINUSE")) &&
			(await probeExistingManager(config.managerUrl))
		) {
			return null;
		}
		throw error;
	}

	if (tray) {
		ensureDisplayEnv(process.env);
		void tray.start();
	}

	const shutdown = () => {
		void server.close().catch((error) => record("manager-signal-close", error));
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);

	return server;
}

if (import.meta.main) {
	runManagerMain().catch((error) => {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`[herdchestra-manager] ${message}\n`);
		process.exit(1);
	});
}
