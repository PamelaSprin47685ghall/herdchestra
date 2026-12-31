// UI extension composition root (AGENTS.md §3.1).
// Assembles the session runtime (adapter, BridgeStation, host tickets, manager
// client, TUI fence) and forwards host lifecycle events and slash commands.
// State decisions stay in BridgeStation/ManagerStation; async workflows in tickets.

import { createHistoryPredictionTicket } from "./tickets/history-prediction.mjs";
import { record } from "./runtime/diagnostics.mjs";
import { createHostTickets } from "./tickets/host-tickets.mjs";
import { createSubagentTickets } from "./tickets/subagent-tickets.mjs";
import { createSubagentHub } from "./runtime/subagent-hub.mjs";
import { createUiBridge } from "./tickets/interaction-bridge.mjs";
import { mountTuiFence } from "./tickets/fence-ticket.mjs";
import { createSessionDirectoriesTicket } from "./tickets/session-directories.mjs";
import { createSessionAdapter } from "./runtime/session-adapter.mjs";
import {
	createStartRuntimeTicket,
	ensureSurfaceWatcher,
	hydrateStation,
	sessionEnvelope,
} from "./runtime/session-launch.mjs";
import {
	getLastCapture,
	installInteractiveModeCapture,
	loadTuiModules,
} from "./runtime/tui-fence/index.mjs";
import { initialFence, isTuiSurface } from "./domain/fence-lifecycle.mjs";
import { createUiBridgeStation } from "./station/bridge-station.mjs";
import { wireCommands } from "./commands.mjs";
import { wireHooks } from "./hooks.mjs";
import { buildBridgeCapabilities } from "./capabilities.mjs";

const STATUS_REASONS = Object.freeze({
	noMainSession: "当前没有可用的主会话；请在运行 omp 的终端主会话中输入 /web。",
	subagentSession: "当前是子代理会话，不提供 Web 工作台；请在运行 omp 的终端主会话中输入 /web。",
	starting: "本地 Web 工作台正在启动，请稍等片刻后再次输入 /web。",
});

function diagnostics() {
	return { record };
}

const startRuntime = createStartRuntimeTicket({ record });

function settleBoot(boot, deadlineMs) {
	if (!boot) return Promise.resolve();
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => finish(), deadlineMs);
		timer.unref?.();
		function finish() {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve();
		}
		Promise.resolve(boot).then(finish, finish);
	});
}

export function bindStationDispatch(runtimeRef) {
	return (event) => runtimeRef?.capabilitiesDispatch?.(event);
}

export async function shutdownRuntime(current, { deadlineMs = 2000 } = {}) {
	if (!current) return;
	current.tickets?.resetSubagentSubscriptions?.();
	current.disposed = true;
	current.station?.cancelPrediction?.();
	current.modelCatalog?.dispose();
	current.unsubscribeTitle?.();
	await settleBoot(current.bootPromise, deadlineMs);
	current.station?.flushDeltas?.();
	current.unsubscribeCapture?.();
	current.nativeQueue?.dispose?.();
	try {
		current.editorBinding?.dispose?.();
	} catch (error) {
		record("editor-binding-dispose", error);
	}
	try {
		current.bridge?.cancel?.();
	} catch (error) {
		record("bridge-cancel", error);
	}
	try {
		current.watcher?.dispose?.();
	} catch (error) {
		record("watcher-dispose", error);
	}
	try {
		current.uiDecoration?.dispose?.();
	} catch (error) {
		record("ui-decoration-dispose", error);
	}
	try {
		await current.server?.close?.();
	} catch (error) {
		record("server-close", error);
	}
}

export function wireUiExtension(pi, env = {}) {
	// One slot per ExtensionAPI binding. omp rebinds every extension factory to
	// in-process subagent sessions; sharing one slot across bindings let a
	// subagent's `session_start` replace the main runtime (freezing the web
	// bridge for the rest of the process).
	let runtime = null;
	const status = () => ({
		url: runtime?.url,
		reason: runtime?.reason ?? STATUS_REASONS.noMainSession,
		starting: runtime?.reason === STATUS_REASONS.starting,
		binding: runtime?.station,
	});
	const onSessionStart = async (_event, ctx) => {
		try {
			if (!ctx || ctx.agent?.kind === "sub" || ctx.agent?.kind === "subagent") {
				runtime = { reason: STATUS_REASONS.subagentSession, url: null };
				return;
			}
			const isTui = isTuiSurface(ctx);
			const modules = isTui ? await loadTuiModules(pi) : null;
			if (modules?.InteractiveMode) {
				installInteractiveModeCapture({ InteractiveModeClass: modules.InteractiveMode });
			}

			const adapter = createSessionAdapter({ ctx, pi });
			const runtimeRef = {
				ctx,
				pi,
				adapter,
				modules,
				capture: isTui ? getLastCapture() : null,
				editorBinding: null,
				url: null,
				reason: STATUS_REASONS.starting,
				server: null,
				watcher: null,
				reconciler: null,
				disposed: false,
			};
			const station = createUiBridgeStation({
				cwd: ctx.cwd,
				capabilities: { dispatch: bindStationDispatch(runtimeRef) },
			});
			const subagentHub = createSubagentHub({ pi, record });
			const tickets = {
				sessionDirectoriesTicket: createSessionDirectoriesTicket({
					ctx,
					capture: () => runtimeRef.capture,
					current: () => runtime === runtimeRef && !runtimeRef.disposed,
					snapshot: () => station.snapshot(),
				}),
				historyPredictionTicket: createHistoryPredictionTicket({
					ctx,
					capture: () => runtimeRef.capture,
					current: () => runtime === runtimeRef && !runtimeRef.disposed,
				}),
				...createHostTickets({
					adapter,
					pi,
					ctx,
					diagnostics: diagnostics(),
					getServer: () => runtimeRef.server,
					getEditor: () => runtimeRef.editorBinding,
					getSurfaceRuntime: () => ({
						reconciler: runtimeRef.reconciler,
						shell: runtimeRef.capture?.shell ?? null,
						surface: runtimeRef.capture?.surface ?? runtimeRef.capture?.shell?.surface ?? null,
						dispatch: runtimeRef.modules?.dispatch ?? null,
						reactive: runtimeRef.modules?.reactive ?? null,
						onAfterInput: () => runtimeRef.editorBinding?.refreshCompletion?.({ fresh: true }),
					}),
				}),
				...createSubagentTickets({
					hub: subagentHub,
					station,
					diagnostics: diagnostics(),
					fileForSubagent: (id) => station.subagentFile?.(id) ?? null,
				}),
			};
			const bridge = createUiBridge({ station, getServer: () => runtimeRef.server });
			runtimeRef.station = station;
			runtimeRef.tickets = tickets;
			runtimeRef.bridge = bridge;
			runtimeRef.fence = initialFence(modules);
			station.onMetaUpdate?.({ fence: runtimeRef.fence });
			runtimeRef.capabilitiesDispatch = buildBridgeCapabilities({
				tickets,
				diagnostics: diagnostics(),
				onResult: (event, result) => station.reconcileTicketResult(event, result),
			}).dispatch;
			runtime = runtimeRef;
			if (isTui) {
				mountTuiFence({
					ctx,
					modules,
					bridge,
					runtimeRef,
					station,
					record,
					isCurrent: () => runtime === runtimeRef,
					ensureSurfaceWatcher,
				});
			}
			runtimeRef.bootPromise = startRuntime(runtimeRef, env, adapter, ctx);
		} catch (error) {
			record("session-start", error);
		}
	};

	const onSessionShutdown = async () => {
		const current = runtime;
		runtime = null;
		await shutdownRuntime(current);
	};

	wireHooks({
		pi,
		getStation: () => runtime?.station,
		getAdapter: () => runtime?.adapter,
		diagnostics: diagnostics(),
		onSessionStart,
		onSessionShutdown,
		onSessionChange: (ctx) => {
			const current = runtime;
			if (!current?.adapter) return;
			current.tickets?.resetSubagentSubscriptions?.();
			const next = ctx ?? current.ctx;
			void hydrateStation(current.station, current.adapter, next)
				.then(() => {
					if (runtime === current && !current.disposed) {
						const snapshot = current.station.snapshot();
						current.server?.update?.(
							{ ...sessionEnvelope(current.adapter, next), title: snapshot.session?.title },
							snapshot,
						);
					}
				})
				.catch((error) => record("refresh-sessions", error));
		},
	});

	// Context usage moves every turn, so the one-shot hydrate is not enough:
	// re-read the provider record when a turn settles and push it to the station.
	pi.on("agent_end", () => {
		const current = runtime;
		if (!current?.adapter || current.disposed || !current.station) return;
		try {
			const usage = current.adapter.contextUsage();
			if (usage) current.station.onUsageUpdate?.(usage);
			const info = current.adapter.sessionInfo?.();
			if (info) current.station.onSessionInfoUpdate?.(info);
		} catch (error) {
			record("usage-refresh", error);
		}
	});

	wireCommands({ pi, getStatus: status });
}
