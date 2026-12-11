// Pure mechanical composition root for the UI extension (AGENTS.md §3.1).
// Instantiates station, adapter, fence, tickets, and server; binds hooks & commands.
// Zero business branching lives here.

import { record } from "./runtime/diagnostics.mjs";
import { createHostTickets } from "./tickets/host-tickets.mjs";
import { createUiBridge } from "./tickets/interaction-bridge.mjs";
import { mountTuiFence } from "./tickets/fence-ticket.mjs";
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

let runtime = null;

function diagnostics() {
	return { record };
}

function status() {
	if (runtime?.url) return { url: runtime.url, reason: null };
	return { url: null, reason: runtime?.reason ?? "no active main session" };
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
	current.disposed = true;
	await settleBoot(current.bootPromise, deadlineMs);
	current.station?.flushDeltas?.();
	if (runtime === current) runtime = null;
	current.unsubscribeCapture?.();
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
	const onSessionStart = async (_event, ctx) => {
		try {
			if (!ctx || ctx.agent?.kind === "sub") {
				runtime = { reason: "session is not a main session", url: null };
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
				reason: "starting the local web surface",
				server: null,
				watcher: null,
				reconciler: null,
				disposed: false,
			};
			const station = createUiBridgeStation({
				cwd: ctx.cwd,
				capabilities: { dispatch: bindStationDispatch(runtimeRef) },
			});
			const tickets = createHostTickets({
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
			});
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
		await shutdownRuntime(runtime);
	};

	wireHooks({
		pi,
		getStation: () => runtime?.station,
		diagnostics: diagnostics(),
		onSessionStart,
		onSessionShutdown,
		onSessionChange: (ctx) => {
			const current = runtime;
			if (!current?.adapter) return;
			const next = ctx ?? current.ctx;
			void hydrateStation(current.station, current.adapter, next)
				.then(() => {
					if (runtime === current && !current.disposed) {
						current.server?.update?.(
							sessionEnvelope(current.adapter, next),
							current.station.snapshot(),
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
		} catch (error) {
			record("usage-refresh", error);
		}
	});

	wireCommands({
		pi,
		getStatus: status,
		getAdapter: () => runtime?.adapter,
		onSessionResult: (result) => {
			if (!result.ok) runtime?.station?.onNotify?.(`Session: ${result.code}`, "error");
		},
	});
}
