// Host-side session launch orchestration: tmux spawn, launch context, catalog wiring,
// station hydration, bootstrap snapshot, shutdown adapter, and surface watcher.

import { trashIdle } from "../domain/session-trash.mjs";
import { renameSessionTicket } from "../tickets/rename-session.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scanMachineSessions } from "./machine-catalog.mjs";
import { discoverSessionSubagents } from "./subagent-reader.mjs";
import { createSessionService } from "./session-service.mjs";
import { buildNewLaunch, buildResumeLaunch } from "./session-catalog.mjs";
import { observeModels } from "./model-catalog.mjs";
import { createClientCommandHandler } from "./client-command.mjs";
import { createManagerClient, sharedManagerToken } from "./manager-client.mjs";
import { nativeProjectsEnabled } from "../domain/native-directories.mjs";
import { resolveManagerConfig } from "../domain/manager-config.mjs";
import {
	consumeLaunchContext,
	createLaunchContext,
	pruneLaunchContexts,
	removeLaunchContext,
} from "./launch-context.mjs";
import { executeTmuxLaunch } from "./tmux-launch.mjs";
import { attachSurfaceWatcher, getLastCapture, loadTuiModules } from "./tui-fence/index.mjs";

function launchContextDirectory() {
	return join(process.env.XDG_RUNTIME_DIR || join(homedir(), ".omp", "run"), "herd-omp-ui", "launch");
}

function resolveOmpPath(env) {
	const ompPath = env?.ompPath ?? Bun.which("omp");
	if (!ompPath) {
		throw new Error(
			"找不到 omp 可执行文件：PATH 中没有 omp。请安装 omp 并将其加入 PATH，或在扩展环境中通过 env.ompPath 指定路径。",
		);
	}
	return ompPath;
}

const MANAGER_STATUS_REASONS = Object.freeze({
	disconnected: "本地 Web 管理器连接已断开，正在重试；请稍后再次输入 /web。",
	error: "本地 Web 管理器连接失败，正在重试；请检查端口是否被占用或运行环境，稍后再试。",
});

function localizedReason(value, fallback) {
	const text =
		typeof value === "string"
			? value.trim()
			: value && typeof value === "object" && typeof value.message === "string"
				? value.message.trim()
				: "";
	return text !== "" && /[\u4e00-\u9fff]/.test(text) ? text : fallback;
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

function createLaunch({ env, url, port, token, record }) {
	return async (plan, session) => {
		const path = await createLaunchContext({ directory: launchContextDirectory(), url, port, token });
		const cleanup = () => {
			void removeLaunchContext(path).catch((error) => record("launch-context-cleanup", error));
		};
		try {
			const ompPath = resolveOmpPath(env);
			const nativeProjects = nativeProjectsEnabled(process.env);
			const spec = session
				? buildResumeLaunch({ session, nativeProjects, additionalDirectories: plan.additionalDirectories, ompPath, launchId: plan.launchId, contextPath: path })
				: buildNewLaunch({ cwd: plan.cwd, nativeProjects, additionalDirectories: plan.additionalDirectories, ompPath, launchId: plan.launchId, contextPath: path });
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

function createListSessions({ ctx, record } = {}) {
	return async ({ extraDirs = [] } = {}) => {
		const sessionDir = ctx?.sessionManager?.getSessionDir?.();
		const { sessions, diagnostics: errors } = await scanMachineSessions({
			roots: [join(homedir(), ".omp", "agent", "sessions")],
			extraDirs: [...extraDirs, ...(sessionDir ? [sessionDir] : [])],
		});
		for (const error of errors) record("session-catalog", error);
		return sessions;
	};
}

export async function createSessionHost({ env, ctx, record }) {
	const contextPath = process.env.OMP_UI_LAUNCH_CONTEXT;
	delete process.env.OMP_UI_LAUNCH_CONTEXT;
	const launchContext = contextPath ? await consumeLaunchContext(contextPath) : null;
	const configEnv = {
		...process.env,
		...(env?.url ? { HERD_OMP_UI_URL: env.url } : {}),
		...(env?.port ? { HERD_OMP_UI_PORT: String(env.port) } : {}),
		...(env?.token ? { HERD_OMP_UI_TOKEN: env.token } : {}),
	};
	const config = resolveManagerConfig({ env: configEnv, launchContext, forManager: false });
	const agentOnly = process.env.HERD_OMP_AGENT_ONLY === "1";
	const token = agentOnly ? null : config.token ?? (config.isLoopback ? await sharedManagerToken() : null);
	const port = config.port;
	const managerUrl = config.managerUrl;
	const staticDir = env.staticDir ?? new URL("../../../web/dist/", import.meta.url).pathname;
	try {
		const { diagnostics: cleanupErrors } = await pruneLaunchContexts({
			directory: launchContextDirectory(),
		});
		for (const error of cleanupErrors) record("launch-context-cleanup", error);
	} catch (error) {
		record("launch-context-cleanup", error);
	}
	const listSessions = createListSessions({ ctx, record });
	const sessionService = createSessionService({
		loadSessions: listSessions,
		buildNewPlan: ({ cwd, additionalDirectories }) => buildNewLaunch({ cwd, additionalDirectories, ompPath: resolveOmpPath(env) }),
		buildPlan: (session) => buildResumeLaunch({ session, ompPath: resolveOmpPath(env) }),
		launch: createLaunch({ env, url: managerUrl, port, token, record }),
	});
	return {
		token,
		port,
		managerUrl,
		hostname: config.hostname,
		isLoopback: config.isLoopback,
		agentOnly,
		autoSpawn: !agentOnly && config.autoSpawn,
		staticDir,
		listSessions,
		sessionService,
	};
}

export async function hydrateStation(station, adapter, ctx) {
	const info = adapter.sessionInfo();
	station.onSessionHydrate?.(info, adapter.branch());
	station.onUsageUpdate?.(adapter.contextUsage() ?? adapter.usage());
	station.onMetaUpdate?.({
		model: adapter.currentModel(),
		canRefreshModels: true,
		thinkingLevel: adapter.thinkingLevel(),
		thinkingLevels: adapter.thinkingLevels(),
		modes: adapter.modes(),
	});
	station.onModelsUpdate?.(adapter.models());
	station.onSessionsUpdate?.(await adapter.listProjectSessions(ctx.cwd));
	if (info?.file) {
		try {
			const discovered = await discoverSessionSubagents(info.file);
			if (discovered.length > 0) {
				station.onSubagentsHydrate?.(discovered);
			}
		} catch {
			// Best-effort historical subagent discovery; never fail hydration.
		}
	}
}

export function sessionEnvelope(adapter, ctx) {
	const session = adapter.sessionInfo();
	return {
		...session,
		cwd: session?.cwd ?? ctx?.cwd,
		sessionDir: ctx?.sessionManager?.getSessionDir?.(),
	};
}

export function createBootstrapSnapshot({ station, adapter, ctx }) {
	return async () => {
		const snap = station.snapshot();
		const sessionDir = ctx.sessionManager?.getSessionDir?.();
		snap.session = { ...snap.session, cwd: snap.session?.cwd ?? ctx.cwd, sessionDir };
		if (!snap.sessions?.length) snap.sessions = await adapter.listProjectSessions(ctx.cwd);
		return snap;
	};
}

export function createShutdownHandler({ ctx, pi, record }) {
	return () => {
		const stop = ctx?.shutdown ?? pi?.shutdown;
		if (typeof stop === "function") {
			try {
				return stop.call(ctx ?? pi);
			} catch (error) {
				record("shutdown", error);
			}
		}
		const exit = () => process.kill(process.pid, "SIGTERM");
		const schedule = typeof ctx?.setTimeout === "function" ? ctx.setTimeout.bind(ctx) : setTimeout;
		schedule(exit, 50);
	};
}

export async function ensureSurfaceWatcher(runtimeRef) {
	if (!runtimeRef || runtimeRef.disposed || runtimeRef.watcher) return;
	const capture = runtimeRef.capture ?? getLastCapture();
	const surface = capture?.surface ?? capture?.shell?.surface ?? null;
	if (!surface) return;
	const modules = runtimeRef.modules ?? (await loadTuiModules(runtimeRef.pi));
	if (runtimeRef.disposed || runtimeRef.watcher) return;
	runtimeRef.modules = modules;
	if (typeof modules?.Reconciler !== "function") return;
	const watcher = attachSurfaceWatcher({
		surface,
		shell: capture?.shell ?? null,
		ReconcilerClass: modules.Reconciler,
		onFrame: (frame) => runtimeRef.station.onSurfaceFrame?.(frame),
	});
	if (!watcher) return;
	runtimeRef.reconciler = watcher.reconciler;
	runtimeRef.watcher = watcher;
	if (runtimeRef.fence) {
		runtimeRef.fence.surfaceWatcherActive = true;
		runtimeRef.station?.onMetaUpdate?.({ fence: runtimeRef.fence });
	}
}

export function createStartRuntimeTicket({ record }) {
	return async function startRuntime(runtimeRef, env, adapter, ctx) {
		try {
			const host = await createSessionHost({ env, ctx, record });
			await hydrateStation(runtimeRef.station, adapter, ctx);
			if (runtimeRef.disposed) return;
			runtimeRef.modelCatalog = observeModels(ctx, runtimeRef.station, record);
			runtimeRef.unsubscribeTitle = ctx.sessionManager?.onSessionNameChanged?.(() => {
				if (!runtimeRef.disposed) runtimeRef.station.onSessionInfoUpdate(adapter.sessionInfo());
			});
			const isTui = ctx.mode === "tui" && ctx.hasUI;
			const server = await createManagerClient({
				mode: ctx.mode,
				instanceCapabilities: {
					canCompose: isTui || typeof runtimeRef.pi?.sendUserMessage === "function",
					canUseTuiSurface: isTui,
					canAttachments: isTui,
					canSlashCommands: isTui,
				},
				managerUrl: host.managerUrl,
				url: host.managerUrl,
				preferredPort: host.port,
				port: host.port,
				token: host.token,
				agentOnly: host.agentOnly,
				autoSpawn: host.autoSpawn,
				ompPath: env?.ompPath,
				launchDirectories: () => nativeProjectsEnabled(process.env)
					? ctx.sessionManager?.getAdditionalDirectories?.() ?? ctx.sessionManager?.getHeader?.()?.additionalDirectories ?? []
					: undefined,
				onBootstrap: createBootstrapSnapshot({ station: runtimeRef.station, adapter, ctx }),
				onStatus: (state, reason) => {
					if (runtimeRef.disposed) return;
					if (state === "connected" && host.agentOnly) {
						runtimeRef.url = null;
						runtimeRef.reason = "此会话使用隔离运行环境，请在管理器所在电脑的托盘打开工作台或启用上云。";
					} else if (state === "connected") {
						const liveUrl = runtimeRef.server?.url ?? host.managerUrl;
						runtimeRef.url = `${liveUrl}/?token=${encodeURIComponent(host.token)}`;
						runtimeRef.reason = null;
					} else {
						runtimeRef.url = null;
						const fallback = Object.hasOwn(MANAGER_STATUS_REASONS, state)
							? MANAGER_STATUS_REASONS[state]
							: "本地 Web 工作台尚未就绪，请稍后在主会话中再次输入 /web。";
						runtimeRef.reason = localizedReason(reason, fallback);
					}
				},
				onListSessions: host.listSessions,
				ensureSession: host.sessionService.ensureSession,
				newSession: (input, waitForLaunch) => host.sessionService.newSession(input, waitForLaunch),
				onClientConnect: (clientId) => runtimeRef.station.onClientConnected?.(clientId),
				onClientDisconnect: (clientId) => runtimeRef.station.onClientDisconnected?.(clientId),
				canExitSession: id => Boolean(id && ctx.sessionManager?.getSessionId() === id &&
					ctx.isIdle?.() === true && !ctx.hasPendingMessages?.() && trashIdle(runtimeRef.station.snapshot())),
				onShutdown: createShutdownHandler({ ctx, pi: runtimeRef.pi, record }),
				onClientCommand: createClientCommandHandler({
					getStation: () => runtimeRef.station,
					getTickets: () => runtimeRef.tickets,
					refreshModels: runtimeRef.modelCatalog.refresh,
					changeQueue: payload => !runtimeRef.disposed && ctx.sessionManager?.getSessionId?.() === payload.targetSessionId
						? runtimeRef.nativeQueue?.change(payload) : { ok: false, code: "queue_changed" },
					renameSession: payload => renameSessionTicket({
						ctx, pi: runtimeRef.pi, listSessions: host.listSessions, station: runtimeRef.station, record,
					}, payload),
					getBridge: () => runtimeRef.bridge,
					getServer: () => runtimeRef.server,
					record,
				}),
				diagnostics: { record },
			});
			if (runtimeRef.disposed) {
				await server.close();
				return;
			}
			runtimeRef.server = server;
			await hydrateStation(runtimeRef.station, adapter, ctx);
			if (runtimeRef.disposed) return;
			server.broadcast({ type: "snapshot", ...runtimeRef.station.snapshot() });
			if (isTui) await ensureSurfaceWatcher(runtimeRef);
		} catch (error) {
			record("start-runtime", error);
			if (runtimeRef) {
				runtimeRef.reason = localizedReason(
					error,
					"本地 Web 工作台启动失败，请检查端口占用或运行环境后重试。",
				);
			}
		}
	};
}
