// Pure mechanical extension wiring (AGENTS.md §3.3).
//
// Zero domain logic lives here: every hook, command, tool, and abort signal is
// forwarded straight to the pure core engine or host port adapters.

import { isSyncPhase } from "../core/domain/flight.mjs";
import { createEngine } from "../core/engine.mjs";
import {
	agentIdOf,
	isReadOnlySubagent,
	managerOf,
	messagesOf,
	sessionKeyOf,
	sessionOf,
	settingsFor,
} from "./adapter.mjs";
import { pinAppendOnlyHistory } from "./cache-policy.mjs";
import { registerUserAbortListener, sessionFor } from "./capture.mjs";
import { formatDiagnostics, record, snapshot } from "./diagnostics.mjs";
import {
	activatePrintGoalFromPrompt,
	installGoalContinuationGuard,
	needsGoalPreload,
	observeOfficialGoalForStop,
	preloadOfficialGoalTool,
	shouldActivatePrintGoal,
} from "./goal-adapter.mjs";
import { capturePrefixPointer, createPrefixMaterializer } from "./prefix-store.mjs";
import { getProcessRegistry } from "./process-registry.mjs";
import { providerDiagnostics, wireProviderObservation } from "./provider-observer.mjs";
import { applyQaToolPrefix, observeStewardToolPrefix, wireRouteKey } from "./qa-cache-prefix.mjs";
import { installReceiptCommit } from "./receipt-commit.mjs";
import {
	abortSubSession,
	createSyncModelController,
	createWorkerSubSession,
	disposeSubSession,
	formatModelCommandNotice,
	registerOwnerUI,
	registerWorkerJob,
	stopAfterBreak,
} from "./sub-session.mjs";
import { createToolGateway, installToolGateway, prepareToolWrappers } from "./tool-gateway.mjs";

const STATE_CUSTOM_TYPE = "herdchestra.state";
const CTX_ABORT_WRAPPED = Symbol.for("herdchestra.ctx-abort-wrapped.v1");

function readPersistedState(ctx) {
	try {
		const branch = managerOf(ctx)?.getBranch?.();
		if (!Array.isArray(branch)) return null;
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			const entry = branch[index];
			if (entry?.type === "custom" && entry.customType === STATE_CUSTOM_TYPE && entry.data) {
				return entry.data;
			}
		}
	} catch (error) {
		record("restore", error);
	}
	return null;
}

function persistState(ctx, stateSnapshot) {
	try {
		managerOf(ctx)?.appendCustomEntry?.(STATE_CUSTOM_TYPE, stateSnapshot);
	} catch (error) {
		record("persist", error);
	}
}

function goalStatusOf(mode) {
	const goal = mode?.goal ?? null;
	if (typeof goal === "string") return goal;
	if (goal && typeof goal.status === "string") return goal.status;
	return null;
}

function syncOfficialGoal(ctx, station) {
	try {
		const mode = ctx?.sessionModes?.getState?.() ?? null;
		const runtime = sessionOf(ctx)?.goalRuntime ?? null;
		const runtimeState = runtime?.getState?.() ?? null;
		const status = goalStatusOf(mode) ?? goalStatusOf(runtimeState);
		if (!status) return;
		station.syncOfficialGoalState?.(
			status,
			status === "active",
			runtimeState?.goal?.id ?? null,
		);
	} catch (error) {
		record("hooks", error, { phase: "goal-sync" });
	}
}

function dispatchSession(ctx) {
	const session = sessionOf(ctx) ?? sessionFor(ctx);
	if (!session) return null;
	const expected = agentIdOf(ctx);
	let actual = null;
	try {
		actual = session.getAgentId?.() ?? session.agent?.id ?? null;
	} catch {
		actual = null;
	}
	if (expected && actual && expected !== actual) return null;
	return session;
}

function wrapContextAbort(ctx, onAbort) {
	if (!ctx || typeof ctx !== "object" || typeof ctx.abort !== "function") return;
	if (ctx[CTX_ABORT_WRAPPED]) return;
	const original = ctx.abort;
	const wrapped = function abort(...args) {
		onAbort(ctx, { kind: "USER_ABORT", source: "ctx-abort" });
		return original.apply(this, args);
	};
	Object.defineProperty(ctx, CTX_ABORT_WRAPPED, { value: wrapped, configurable: true });
	ctx.abort = wrapped;
}

function detach(domain, start) {
	try {
		const pending = start();
		if (pending && typeof pending.catch === "function") {
			pending.catch((error) => record(domain, error));
		}
		return pending;
	} catch (error) {
		record(domain, error);
		return undefined;
	}
}

function sendSteerMessage(pi, ctx, text) {
	const session = dispatchSession(ctx);
	const target = typeof session?.sendUserMessage === "function" ? session : pi;
	if (typeof target?.sendUserMessage !== "function") return false;
	try {
		const pending = target.sendUserMessage(text, { deliverAs: "steer", attribution: "agent" });
		if (pending && typeof pending.then === "function") {
			return pending.then(
				() => true,
				(error) => {
					record("tickets", error);
					return false;
				},
			);
		}
		return true;
	} catch (error) {
		record("tickets", error);
		return false;
	}
}

export function wireExtension(pi, env = process.env) {
	let engine = null;

	const prefixMaterializer = createPrefixMaterializer({
		parseSessionContent: pi?.pi?.parseSessionContent ?? null,
		buildSessionContext: pi?.pi?.buildSessionContext ?? null,
	});

	const capturePointer = (ctx, liveMessages, parkedGoalIds, relaxRules) =>
		capturePrefixPointer(managerOf(ctx), liveMessages, parkedGoalIds, relaxRules);

	const readSessionMessages = (ctx) => {
		const live = messagesOf(ctx);
		if (Array.isArray(live)) return live;
		const manager = managerOf(ctx);
		try {
			const built = manager?.buildSessionContext?.();
			if (Array.isArray(built?.messages)) return built.messages;
		} catch {
			// Fall through to branch scan.
		}
		try {
			const branch = manager?.getBranch?.();
			if (Array.isArray(branch)) {
				return branch
					.filter((entry) => entry?.type === "message" && entry.message)
					.map((entry) => entry.message);
			}
		} catch {
			// Ignore manager errors.
		}
		return [];
	};

	const host = {
		sharedWorkers: () => getProcessRegistry().sharedWorkers(),
		session: {
			agentIdOf,
			sessionKeyOf,
			isReadOnlySubagent,
			messagesOf: readSessionMessages,
			settingsOf: settingsFor,
			readPersistedState,
			persistState,
		},
		prefix: {
			capture: capturePointer,
			materialize: prefixMaterializer.materialize,
		},
		tools: createToolGateway(() => engine),
		report: { record },
	};

	const syncModels = createSyncModelController(pi);

	const createSubSessionTicket = (spec) =>
		createWorkerSubSession({
			pi,
			ownerSession: dispatchSession(spec.ownerCtx),
			ownerCtx: spec.ownerCtx,
			scopeId: spec.scopeId,
			role: spec.role,
			task: spec.task,
			workerStation: spec.workerStation,
			abortSignal: spec.abortSignal,
			workerModel: spec.workerModel ?? spec.qaModel,
			workerThinking: spec.workerThinking ?? spec.qaThinking,
			hasCompanionJob: spec.hasCompanionJob === true,
		});

	const tickets = {
		canSteer: true,
		steer: (text, ctx) => sendSteerMessage(pi, ctx, text),
		canPrompt: typeof pi?.sendUserMessage === "function",
		prompt: (text) =>
			typeof pi?.sendUserMessage === "function"
				? detach("tickets", () => pi.sendUserMessage(text, { attribution: "user" }))
				: undefined,
		registerWorkerJob: ({ scopeId, role, ownerCtx, onCancel }) =>
			registerWorkerJob({
				ownerSession: dispatchSession(ownerCtx),
				scopeId,
				role,
				onCancel,
			}),
		createWorkerSubSession: createSubSessionTicket,
		createQaSubSession: createSubSessionTicket,
		enterSyncScope: (verdict, ctx) =>
			syncModels.enter({
				ownerSession: dispatchSession(ctx),
				ownerCtx: ctx,
				modelSpec: verdict?.modelSpec,
				env,
			}),
		exitSyncScope: (_verdict, ctx) =>
			syncModels.exit({
				ownerSession: dispatchSession(ctx),
				ownerCtx: ctx,
			}),
		clearSyncScope: (ctx) => syncModels.clear(dispatchSession(ctx), ctx),
		abortSubSession,
		disposeSubSession,
	};

	engine = createEngine({ host, tickets, env });

	// Register core tools (`js`, `todo`, `break`).
	for (const tool of engine.tools) {
		pi.registerTool?.(tool);
	}

	// Install direct-call & JS tool wrappers.
	installToolGateway(pi, () => engine);

	// Wire USER_ABORT capture from both AgentSession.prototype.abort and ctx.abort.
	const onUserAbort = (ctx, evidence) => {
		try {
			engine.userAbort(ctx, evidence);
		} catch (error) {
			record("hooks", error, { phase: "user-abort" });
		}
	};

	registerUserAbortListener((session, evidence) => {
		const ctx = {
			session,
			sessionManager: session?.sessionManager,
			agent: { id: session?.getAgentId?.() ?? session?.agent?.id },
		};
		onUserAbort(ctx, evidence);
	});

	const installSessionGoalGuard = (session, ctx) => {
		if (!session) return;
		installGoalContinuationGuard(session, () => {
			const liveLookup = session.sessionManager
				? { session, sessionManager: session.sessionManager, agent: ctx?.agent }
				: ctx;
			const liveStation = engine.peekStation(liveLookup);
			return Boolean(liveStation?.shouldSuppressGoalContinuation?.());
		});
	};

	const boundSessions = new WeakSet();
	const bindSession = (ctx) => {
		wrapContextAbort(ctx, onUserAbort);
		const station = engine.station(ctx);
		const session = dispatchSession(ctx);
		if (session) {
			if (ctx?.ui) registerOwnerUI(session, ctx.ui);
			stopAfterBreak(session.agent, session);
			installReceiptCommit(session, { station, ctx, capturePointer });
			installSessionGoalGuard(session, ctx);
			boundSessions.add(session);
		}
		return station;
	};

	const ensureBound = (ctx) => {
		wrapContextAbort(ctx, onUserAbort);
		const session = dispatchSession(ctx);
		if (session && !boundSessions.has(session)) return bindSession(ctx);
		if (session) installSessionGoalGuard(session, ctx);
		return engine.station(ctx);
	};

	const on = (eventName, handler) => {
		try {
			pi.on?.(eventName, handler);
		} catch (error) {
			record("hooks", error, { missing: [eventName], optional: true });
		}
	};

	on("input", (event, ctx) => {
		if (event?.source !== "extension") {
			engine.station(ctx).noteUserGoalInput?.(event?.text);
		}
		return undefined;
	});

	on("before_provider_request", (event, ctx) => {
		const station = engine.station(ctx);
		const mode = station.stewardMode?.();
		const session = dispatchSession(ctx);
		if (!session) return undefined;
		if (mode && mode !== "native") {
			pinAppendOnlyHistory(settingsFor(ctx));
		}
		if (mode === "worker") return applyQaToolPrefix(session, event?.payload, ctx?.model);

		let effectivePayload = event?.payload;
		let rewritten = undefined;
		if (mode && mode !== "native" && typeof station.freezeProviderTools === "function") {
			const key = wireRouteKey(event?.payload, ctx?.model);
			if (key) {
				const frozen = station.freezeProviderTools(key, event.payload.tools);
				if (frozen.changed) {
					effectivePayload = { ...event.payload, tools: frozen.tools };
					rewritten = effectivePayload;
				}
			}
		}
		if (mode === "dispatch" || mode === "native" || isSyncPhase(mode)) {
			observeStewardToolPrefix(session, effectivePayload, ctx?.model);
		}
		return rewritten;
	});

	wireProviderObservation(pi, engine);

	on("session_start", (_event, ctx) => {
		const station = bindSession(ctx);
		if (!needsGoalPreload(ctx)) {
			syncOfficialGoal(ctx, station);
			return undefined;
		}
		return (async () => {
			const changed = await preloadOfficialGoalTool(ctx);
			if (changed) prepareToolWrappers(() => engine, ctx);
			syncOfficialGoal(ctx, station);
		})();
	});

	on("before_agent_start", (event, ctx) => {
		const station = ensureBound(ctx);
		const printGoal = shouldActivatePrintGoal(event, ctx, station);
		if (!printGoal) {
			syncOfficialGoal(ctx, station);
			return station.onBeforeAgentStart(event, ctx);
		}
		return (async () => {
			await activatePrintGoalFromPrompt(printGoal, ctx, station);
			syncOfficialGoal(ctx, station);
			return station.onBeforeAgentStart(event, ctx);
		})();
	});

	on("context", (event, ctx) => ensureBound(ctx).onContext(event?.messages, ctx));

	on("assistant_message", (event, ctx) => ensureBound(ctx).onAssistantMessage(event?.message, ctx));

	on("message_end", (event, ctx) => ensureBound(ctx).onMessageEnd(event, ctx));

	on("agent_end", (event, ctx) => ensureBound(ctx).onAgentEnd?.(ctx, event));

	on("session_stop", (event, ctx) => {
		const station = engine.station(ctx);
		if (typeof station.onSessionStop !== "function") return undefined;
		return station.onSessionStop(ctx, {
			signal: event?.signal ?? null,
			reason: event?.last_assistant_message?.stopReason ?? null,
			messages: event?.messages ?? null,
			...observeOfficialGoalForStop(ctx),
		});
	});

	on("goal_updated", (event, ctx) => {
		const station = engine.peekStation(ctx);
		station?.onOfficialGoalUpdated?.(event?.goal ?? null, event?.state ?? null);
	});

	on("mode_changed", (event, ctx) => {
		const station = engine.peekStation(ctx);
		station?.onOfficialModeChanged?.(goalStatusOf(event?.previous), goalStatusOf(event?.state));
	});

	const handleTransition = (event, ctx, { alwaysReset = false } = {}) => {
		const session = dispatchSession(ctx);
		const reason = event?.reason ?? event?.handoffReason;
		const isHandoff = !alwaysReset && (reason === "handoff" || event?.handoff === true);
		if (!isHandoff) engine.resetSession(ctx);
		const result = engine.station(ctx).onSessionSwitch?.(event, ctx);
		if (session) boundSessions.delete(session);
		bindSession(ctx);
		return result;
	};

	on("session_switch", (event, ctx) => handleTransition(event, ctx));
	on("session_branch", (event, ctx) => handleTransition(event, ctx, { alwaysReset: true }));
	on("session_clear", (event, ctx) => handleTransition(event, ctx, { alwaysReset: true }));
	on("session_compact", (_event, ctx) => engine.station(ctx).onSessionCompact?.(ctx));

	// Commands (`/herd` and `/herd-diag`).
	const notify = (ctx, result) => {
		const formatted = formatModelCommandNotice(result, {
			ownerSession: dispatchSession(ctx),
			ownerCtx: ctx,
			env,
		});
		if (formatted) {
			ctx?.ui?.notify?.(formatted.message, formatted.level);
		}
		return result;
	};

	pi.registerCommand?.("herd", {
		description: "Feature switches: /herd [chinese [on|off] | model [sync|async [value [text...]]]]",
		handler: (args, ctx) => {
			const station = engine.station(ctx);
			if (typeof station.onHerdCommand !== "function") return undefined;
			const result = station.onHerdCommand(args);
			if (
				result?.ok === true &&
				result.kind === "set" &&
				result.mode === "sync" &&
				result.inSyncScope === true
			) {
				detach("model", () =>
					syncModels.enter({
						ownerSession: dispatchSession(ctx),
						ownerCtx: ctx,
						modelSpec: result.state,
						env,
					}),
				);
			}
			return notify(ctx, result);
		},
	});

	pi.registerCommand?.("herd-diag", {
		description: "Print the last Herdchestra diagnostics",
		handler: (_args, ctx) => {
			const entries = snapshot();
			const reports = providerDiagnostics(engine.station(ctx));
			if (entries.length === 0 && reports.length === 0) {
				const none = "Herdchestra: no diagnostics recorded.";
				ctx?.ui?.notify?.(none, "info");
				return none;
			}
			const text = formatDiagnostics(entries, reports);
			ctx?.ui?.notify?.(text, "info");
			return text;
		},
	});

	return engine;
}
