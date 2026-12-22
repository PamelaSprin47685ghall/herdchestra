// Host extension wiring (AGENTS.md §3.1 composition root).
//
// Adapts omp hooks, commands, tools, and host ports to the core engine, and
// forwards mode/role-dependent provider-request adaptation (worker tool-prefix
// parity and steward tool-window freeze/observe) plus lifecycle bindings.
// Domain state transitions remain in the synchronous core stations and domain
// modules.

import { createEngine } from "../core/engine.mjs";
import {
	agentIdOf,
	contextWindowOf,
	isReadOnlySubagent,
	managerOf,
	messagesOf,
	modelOf,
	sessionKeyOf,
	sessionOf,
	settingsFor,
	usageTokensOf,
} from "./adapter.mjs";
import { releaseSessionToolDescriptors, setSessionToolDescriptors } from "./tool-descriptors.mjs";
import { pinAppendOnlyHistory, pinTaskStructured, pinUnexpectedStopDetection } from "./cache-policy.mjs";
import {
	applyInheritedBlogSnapshot,
	blockRawBlogRead,
	blogStationFor,
	composeBlogSystemPrompt,
	createGlobalBlogGetTool,
	exportBlogSnapshot,
	freezeBlogSnapshot,
	resetBlogSession,
} from "./blog-runtime.mjs";
import { BLOG_SNAPSHOT_END, BLOG_SNAPSHOT_START, injectManagedBlock } from "../core/domain/blog.mjs";
import { extractRepoRulesBlock, injectRepoRulesBlock } from "../core/prompts.mjs";
import { withCriticizerCards } from "./criticizer-presentation.mjs";
import { registerUserAbortListener, sessionFor } from "./capture.mjs";
import { attachBlogBroadcast, clearBlogBroadcast, detachBlogBroadcast, withBlogBroadcast } from "./blog-broadcast.mjs";
import { formatDiagnostics, record, snapshot } from "./diagnostics.mjs";
import {
	activatePrintGoalFromPrompt,
	installGoalContinuationGuard,
	needsGoalPreload,
	observeOfficialGoalForStop,
	preloadOfficialGoalTool,
	shouldActivatePrintGoal,
} from "./goal-adapter.mjs";
import { mergePersistedStateRecords } from "../core/domain/state-delta.mjs";
import { isSubagentContext } from "../core/domain/tool-policy.mjs";
import { inspectWireTool } from "../core/domain/tool-window.mjs";
import {
	capturePrefixPointer,
	createPrefixMaterializer,
	isUnprunedToolFrame,
	markOfficialPendingForks,
	normalizeBlogSnapshot,
	recordOfficialForks,
	waitForOfficialParentForkContext,
	wireModelKeyOf,
} from "./prefix-store.mjs";
import { getProcessRegistry } from "./process-registry.mjs";
import { providerDiagnostics, wireProviderObservation } from "./provider-observer.mjs";
import {
	applyQaToolPrefix,
	observeStewardToolPrefix,
	pinQaToolPrefix,
	stewardToolPrefix,
	wireRouteKey,
} from "./qa-cache-prefix.mjs";
import { installReceiptCommit } from "./receipt-commit.mjs";
import {
	formatModelCommandNotice,
	registerOwnerUI,
	stopAfterBreak,
} from "./sub-session.mjs";
import { createToolGateway, installToolGateway, prepareToolWrappers } from "./tool-gateway.mjs";

const STATE_CUSTOM_TYPE = "herdchestra.state";
const CTX_ABORT_WRAPPED = Symbol.for("herdchestra.ctx-abort-wrapped.v1");
const ADVISOR_ONLY_TOOL_NAMES = Object.freeze(new Set(["advise"]));

function captureParentForkMeta(ctx) {
	const session = dispatchSession(ctx);
	const manager = managerOf(ctx);
	const model = modelOf(ctx);
	let header = null;
	try {
		header = manager?.getHeader?.() ?? null;
	} catch {
		header = null;
	}
	let rawSystem = null;
	if (Array.isArray(session?.baseSystemPrompt) || typeof session?.baseSystemPrompt === "string") {
		rawSystem = session.baseSystemPrompt;
	} else if (Array.isArray(session?.agent?.state?.systemPrompt) || typeof session?.agent?.state?.systemPrompt === "string") {
		rawSystem = session.agent.state.systemPrompt;
	}
	const cleanedSystem = rawSystem ? injectManagedBlock(rawSystem, BLOG_SNAPSHOT_START, BLOG_SNAPSHOT_END, "") : null;
	const systemPrompt = Array.isArray(cleanedSystem)
		? cleanedSystem.slice()
		: typeof cleanedSystem === "string"
			? cleanedSystem
			: null;
	let wire = null;
	const rawWire = session?.agent?.wireTools;
	if (rawWire && typeof rawWire === "object" && typeof rawWire.modelKey === "string" && Array.isArray(rawWire.tools)) {
		try {
			wire = structuredClone(rawWire);
		} catch {
			wire = null;
		}
	}
	const rawKey =
		header?.providerPromptCacheKey ??
		header?.taskPromptCacheKey ??
		header?.id ??
		session?.agent?.promptCacheKey ??
		session?.sessionId;
	const promptCacheKey = typeof rawKey === "string" && rawKey.trim() !== "" ? rawKey.trim() : null;
	const dateCwdReminders = [];
	let persistedBlogSnapshot = null;
	try {
		const branch = manager?.getBranch?.();
		if (Array.isArray(branch)) {
			for (const entry of branch) {
				if (entry?.type === "reset_boundary") {
					persistedBlogSnapshot = null;
					continue;
				}
				if (entry?.type !== "custom" || !entry.data) continue;
				if (entry.customType === "date-cwd-reminder") {
					dateCwdReminders.push(entry.data);
				} else if (entry.customType === "herdchestra.blog-snapshot") {
					persistedBlogSnapshot = normalizeBlogSnapshot(entry.data);
				}
			}
		}
	} catch {
		// Best-effort metadata read.
	}
	const frame = session ? stewardToolPrefix(session) : null;
	const stewardToolFrame = isUnprunedToolFrame(frame) ? frame : null;
	const blogSnapshot = session ? exportBlogSnapshot(session, ctx) : null;
	const repoRules = extractRepoRulesBlock(rawSystem ?? session?.agent?.state?.systemPrompt);
	return {
		modelKey: wireModelKeyOf(model),
		systemPrompt,
		wire,
		promptCacheKey,
		blogSnapshot,
		persistedBlogSnapshot,
		dateCwdReminders,
		stewardToolFrame,
		repoRules,
	};
}

function shouldFreezePrimaryTools(tools, mode) {
	if (!Array.isArray(tools) || tools.length === 0) return true;
	let hasTask = false;
	let hasYield = false;
	for (const tool of tools) {
		const name = inspectWireTool(tool)?.name;
		if (!name) continue;
		if (ADVISOR_ONLY_TOOL_NAMES.has(name)) return false;
		if (name === "task") hasTask = true;
		else if (name === "yield") hasYield = true;
	}
	if (mode !== "native") return hasTask && hasYield;
	return true;
}

function readPersistedState(ctx) {
	try {
		const branch = managerOf(ctx)?.getBranch?.();
		if (!Array.isArray(branch)) return null;
		// Fold every persisted record in branch order: checkpoints replace the
		// base, deltas apply on top (see domain/state-delta.mjs). Legacy v1
		// full snapshots fold as checkpoints, so old session files restore
		// unchanged and self-heal to the delta format on the next persist.
		const records = [];
		for (const entry of branch) {
			if (entry?.type === "custom" && entry.customType === STATE_CUSTOM_TYPE && entry.data) {
				records.push(entry.data);
			}
		}
		return mergePersistedStateRecords(records);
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

export function wireExtension(pi, env = process.env) {
	let engine = null;
	const officialForkState = getProcessRegistry().officialForkState();
	const sharedTodoState = getProcessRegistry().sharedTodoState();
	const seededReminders = new WeakSet();
	const hydratedForks = new WeakMap();

	const prefixMaterializer = createPrefixMaterializer({
		parseSessionContent: pi?.pi?.parseSessionContent ?? null,
		buildSessionContext: pi?.pi?.buildSessionContext ?? null,
	});

	const capturePointer = (ctx, liveMessages, parkedGoalIds) =>
		capturePrefixPointer(managerOf(ctx), liveMessages, parkedGoalIds);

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
			hasWakeSource: ctx => dispatchSession(ctx)?.wakeSources != null,
			activeAsyncCount: ctx => {
				const snap = dispatchSession(ctx)?.getAsyncJobSnapshot?.();
				return Array.isArray(snap?.running) ? snap.running.length : null;
			},
			settingsOf: settingsFor,
			isTaskBatchEnabled: ctx => settingsFor(ctx)?.get?.("task.batch") !== false,
			pinTaskStructured: (ctx, enabled = true) => pinTaskStructured(settingsFor(ctx), enabled),
			contextWindowOf,
			usageTokensOf,
			readPersistedState,
			persistState,
		},
		prefix: {
			capture: capturePointer,
			materialize: prefixMaterializer.materialize,
			markPendingForks: (ctx, scopes) =>
				markOfficialPendingForks(managerOf(ctx), scopes, { inMemoryState: officialForkState }),
			recordForks: (ctx, forks) => {
				const port = bindTodoRoot(ctx, engine.peekStation(ctx));
				for (const fork of forks) {
					if (port && fork.pointer && typeof fork.pointer === "object") sharedTodoState.pointers.set(fork.pointer, port);
				}
				return recordOfficialForks(managerOf(ctx), forks, {
					inMemoryState: officialForkState,
					parentMeta: captureParentForkMeta(ctx),
				});
			},
		},
		tools: createToolGateway(() => engine),
		blog: {
			forCtx: (ctx) => {
				const session = dispatchSession(ctx);
				const station = blogStationFor(session, ctx);
				return station ? { station, sourceKey: session } : null;
			},
			activeFor: (ctx) => {
				const station = blogStationFor(dispatchSession(ctx), ctx);
				return station?.activeDirectory?.() ?? [];
			},
		},
		report: { record },
	};

	const tickets = {
		canPrompt: typeof pi?.sendUserMessage === "function",
		prompt: (text) =>
			typeof pi?.sendUserMessage === "function"
				? detach("tickets", () => pi.sendUserMessage(text, { attribution: "user" }))
				: undefined,
		steer: (text) => {
			if (!text) return undefined;
			if (typeof pi?.sendMessage === "function") {
				return detach("tickets", () =>
					pi.sendMessage(
						{ customType: "herdchestra-sync-continuation", content: text, display: false },
						{ deliverAs: "nextTurn", triggerTurn: true },
					),
				);
			}
			if (typeof pi?.sendUserMessage === "function") {
				return detach("tickets", () => pi.sendUserMessage(text, { deliverAs: "followUp" }));
			}
			return undefined;
		},
	};

	engine = createEngine({ host, tickets, env });

	// Register core tools (`task` wrapper, `yield` wrapper).
	for (const tool of engine.tools) {
		pi.registerTool?.(tool);
	}
	pi.registerTool?.(createGlobalBlogGetTool());

	// Install direct-call tool wrappers.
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

	const hydrateOfficialWorker = async (ctx, { wait = false, signal = null } = {}) => {
		if (!isSubagentContext(ctx)) return null;
		const session = dispatchSession(ctx);
		if (session && hydratedForks.has(session)) {
			const existingStation = engine.peekStation(ctx);
			if (existingStation) {
				return { station: existingStation, fork: hydratedForks.get(session) ?? null };
			}
		} else if (!session) {
			const existingStation = engine.peekStation(ctx);
			if (existingStation) return { station: existingStation, fork: null };
		}
		const scopeId = agentIdOf(ctx);
		if (!scopeId) return null;
		const manager = managerOf(ctx);
		let parentSessionFile = null;
		try {
			parentSessionFile = manager?.getHeader?.()?.parentSession ?? null;
		} catch {
			parentSessionFile = null;
		}
		const model = modelOf(ctx);
		const fork = wait
			? await waitForOfficialParentForkContext({ parentSessionFile, scopeKey: scopeId, model, signal, inMemoryState: officialForkState })
			: await waitForOfficialParentForkContext({ parentSessionFile, scopeKey: scopeId, model, signal, timeoutMs: 0, inMemoryState: officialForkState });
		if (!fork) return null;
		const workerStation = engine.hydrateWorker(scopeId, {
			workerRole: fork.role,
			prefixPointer: fork.pointer,
			birthReceipt: fork.birthReceipt ?? "",
			parentCapKeys: fork.parentCapKeys ?? [],
			replace: true,
			budgetPort: (typeof parentSessionFile === "string" && parentSessionFile !== ""
				? sharedTodoState.roots.get(parentSessionFile)?.port
				: sharedTodoState.pointers.get(fork.pointer)) ?? null,
		});
		if (!workerStation) return null;
		prepareToolWrappers(() => engine, ctx);
		if (session) {
			keepDescriptors(ctx, session, workerStation);
			hydratedForks.set(session, fork);
			if (!seededReminders.has(session) && Array.isArray(fork.dateCwdReminders) && typeof manager?.appendCustomEntry === "function") {
				seededReminders.add(session);
				for (const reminder of fork.dateCwdReminders) {
					try {
						manager.appendCustomEntry("date-cwd-reminder", reminder);
					} catch {
						// Best-effort metadata seed.
					}
				}
			}
			if (fork.promptCacheKey && session.agent) {
				session.agent.promptCacheKey = fork.promptCacheKey;
			}
			if (fork.blogSnapshot) {
				applyInheritedBlogSnapshot(session, fork.blogSnapshot, { label: fork.scopeKey, persist: false });
			}
			if (fork.wire && fork.wire.pruned !== true) {
				try {
					if (typeof session.adoptWireTools === "function") {
						session.adoptWireTools(fork.wire);
					} else if (typeof session.agent?.setWireTools === "function") {
						session.agent.setWireTools(fork.wire);
					}
				} catch {
					// Ignore if agent rejects wire snapshot (e.g., partial test mock).
				}
			}
			if (fork.stewardToolFrame) {
				pinQaToolPrefix(session, fork.stewardToolFrame);
			}
			installReceiptCommit(session, { station: workerStation, ctx });
		}
		return { station: workerStation, fork };
	};

	const installSessionGoalGuard = (session, ctx) => {
		if (!session) return;
		installGoalContinuationGuard(session, () => {
			const liveLookup = session.sessionManager
				? { session, sessionManager: session.sessionManager, agent: ctx?.agent }
				: ctx;
			const liveStation = engine.peekStation(liveLookup);
			return Boolean(liveStation?.shouldSuppressGoalContinuation?.(liveLookup));
		});
	};

	// Give each parent tree a distinct port, visible from every extension activation.
	// Keep no fallback to unrelated root sessions.
	const bindTodoRoot = (ctx, station) => {
		if (!station?.isRootScope?.()) return null;
		const manager = managerOf(ctx);
		const session = dispatchSession(ctx) ?? manager;
		const port = station.budgetPort();
		const file = manager?.getSessionFile?.();
		if (typeof file === "string" && file !== "") {
			const prior = session && sharedTodoState.owners.get(session);
			if (prior && prior.file !== file && sharedTodoState.roots.get(prior.file)?.session === session) {
				sharedTodoState.roots.delete(prior.file);
			}
			sharedTodoState.roots.set(file, { port, session });
			if (session) sharedTodoState.owners.set(session, { file });
		}
		return port;
	};
	const releaseTodoRoot = (ctx) => {
		const session = dispatchSession(ctx) ?? managerOf(ctx);
		const prior = session && sharedTodoState.owners.get(session);
		if (prior && sharedTodoState.roots.get(prior.file)?.session === session) {
			sharedTodoState.roots.delete(prior.file);
			sharedTodoState.owners.delete(session);
		}
	};

	const boundSessions = new WeakSet();
	const keepDescriptors = (ctx, session = dispatchSession(ctx), station = engine.peekStation(ctx)) => {
		const nativeGoal = goalStatusOf(session?.getGoalModeState?.() ?? session?.goalRuntime?.getState?.());
		const engaged = nativeGoal === "active" || typeof station?.admitToolAction === "function";
		setSessionToolDescriptors(session, settingsFor(ctx) ?? session?.settings, engaged);
	};
	const bindSession = (ctx) => {
		wrapContextAbort(ctx, onUserAbort);
		const session = dispatchSession(ctx);
		keepDescriptors(ctx, session);
		if (isSubagentContext(ctx)) {
			const worker = engine.peekStation(ctx);
			if (session) {
				installReceiptCommit(session, {
					station: worker,
					ctx,
					prepareChild: async (signal) => (await hydrateOfficialWorker(ctx, { wait: true, signal }))?.station ?? null,
				});
				boundSessions.add(session);
			}
			return worker;
		}
		const station = engine.station(ctx);
		if (!station) return null;
		bindTodoRoot(ctx, station);
		prepareToolWrappers(() => engine, ctx);
		keepDescriptors(ctx, session, station);
		if (session) {
			if (ctx?.ui) registerOwnerUI(session, ctx.ui);
			stopAfterBreak(session.agent, session, station);
			installReceiptCommit(session, { station, ctx, capturePointer });
			installSessionGoalGuard(session, ctx);
			boundSessions.add(session);
		}
		return station;
	};

	const ensureBound = (ctx) => {
		wrapContextAbort(ctx, onUserAbort);
		const session = dispatchSession(ctx);
		keepDescriptors(ctx, session);
		if (session && !boundSessions.has(session)) return bindSession(ctx);
		if (session && !isSubagentContext(ctx)) installSessionGoalGuard(session, ctx);
		return engine.station(ctx);
	};

	const on = (eventName, handler) => {
		try {
			pi.on?.(eventName, handler);
		} catch (error) {
			record("hooks", error, { missing: [eventName], optional: true });
		}
	};

	// SSOT blog: promote the native advisor to blogger and append the
	// compaction-time blog snapshot to the system prompt (AGENTS.md appendix).
	const withBlog = (event, ctx, result) => {
		const session = dispatchSession(ctx);
		if (!session) return result;
		keepDescriptors(ctx, session);
		attachBlogBroadcast(session, isSubagentContext(ctx));
		const base = result?.systemPrompt ?? event?.systemPrompt;
		const prompt = composeBlogSystemPrompt(session, base);
		if (prompt === base) return result;
		return { ...(result ?? {}), systemPrompt: prompt };
	};
	const touchBlogger = (ctx) => {
		const session = dispatchSession(ctx);
		if (session) {
			keepDescriptors(ctx, session);
			attachBlogBroadcast(session, isSubagentContext(ctx));
		}
	};

	on("tool_call", (event) => blockRawBlogRead(event));

	on("input", (event, ctx) => {
		if (event?.source !== "extension") {
			engine.station(ctx)?.noteUserGoalInput?.(event?.text);
		}
		return undefined;
	});

	on("before_provider_request", (event, ctx) => {
		const station = engine.station(ctx);
		if (!station) return undefined;
		// Freeze/QA parity keys off the physical owner, not the sync overlay:
		// a steward inside sync still freezes as steward, a worker as worker.
		const ownerRole = station.role?.();
		const mode = station.stewardMode?.();
		const session = dispatchSession(ctx);
		if (!session) return undefined;
		if (mode && mode !== "native") {
			pinAppendOnlyHistory(settingsFor(ctx));
		}
		// Steward owns the park/drain decision while a background wake is armed.
		// Silence the host unexpected-stop detector only during that window;
		// never-pinned settings stay untouched (native mode is transparent).
		pinUnexpectedStopDetection(
			settingsFor(ctx),
			station.shouldSuppressGoalContinuation?.(ctx) === true,
		);
		let effectivePayload = event?.payload;
		let rewritten = undefined;

		if (ownerRole === "worker") {
			return applyQaToolPrefix(session, effectivePayload, ctx?.model) ?? rewritten;
		}

		if (mode !== "native" && shouldFreezePrimaryTools(effectivePayload.tools, mode)) {
			const key = wireRouteKey(effectivePayload, ctx?.model);
			if (key) {
				const frozen = station.freezeProviderTools(key, effectivePayload.tools);
				if (frozen.changed) {
					effectivePayload = { ...event.payload, tools: frozen.tools };
					rewritten = effectivePayload;
				}
			}
		}
		if (ownerRole === "steward" || mode === "native") {
			observeStewardToolPrefix(session, effectivePayload, ctx?.model);
		}
		return rewritten;
	});

	wireProviderObservation(pi, engine);

	on("session_start", (_event, ctx) => {
		touchBlogger(ctx);
		const station = bindSession(ctx);
		if (!station) return undefined;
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
		keepDescriptors(ctx);
		if (isSubagentContext(ctx)) {
			return (async () => {
				const hydrated = await hydrateOfficialWorker(ctx, { wait: true });
				if (!hydrated) return withBlog(event, ctx, undefined);
				const stationResult = hydrated.station.onBeforeAgentStart(event, ctx);
				const fallbackPrompt = stationResult?.systemPrompt ?? event?.systemPrompt;
				const basePrompt =
					hydrated.fork?.systemPrompt ??
					(hydrated.fork?.repoRules
						? injectRepoRulesBlock(fallbackPrompt, hydrated.fork.repoRules)
						: stationResult?.systemPrompt);
				const nextResult = basePrompt
					? { ...(stationResult ?? {}), systemPrompt: basePrompt }
					: stationResult;
				return withBlog(event, ctx, nextResult);
			})();
		}
		const station = ensureBound(ctx);
		if (!station) return withBlog(event, ctx, undefined);
		const printGoal = shouldActivatePrintGoal(event, ctx, station);
		if (!printGoal) {
			syncOfficialGoal(ctx, station);
			return withBlog(event, ctx, station.onBeforeAgentStart(event, ctx));
		}
		return (async () => {
			await activatePrintGoalFromPrompt(printGoal, ctx, station);
			syncOfficialGoal(ctx, station);
			return withBlog(event, ctx, station.onBeforeAgentStart(event, ctx));
		})();
	});

	on("context", (event, ctx) => {
		touchBlogger(ctx);
		const station = ensureBound(ctx);
		const result = station?.onContext(event?.messages, ctx);
		// Advisors review stored messages only: hand a worker's lazily composed
		// inherited prefix to its blogger, attributed to the parent.
		const session = station ? dispatchSession(ctx) : null;
		const presented = session ? withCriticizerCards(result, event?.messages) : result;
		return withBlogBroadcast(session, presented, event?.messages);
	});

	on("assistant_message", (event, ctx) => {
		touchBlogger(ctx);
		return ensureBound(ctx)?.onAssistantMessage(event?.message, ctx);
	});

	on("message_end", (event, ctx) => {
		touchBlogger(ctx);
		return ensureBound(ctx)?.onMessageEnd(event, ctx);
	});

	on("agent_end", (event, ctx) => {
		touchBlogger(ctx);
		const station = ensureBound(ctx);
		const result = station?.onAgentEnd?.(ctx, event);
		if (isSubagentContext(ctx) && station?.yieldPayload?.()) detachBlogBroadcast(dispatchSession(ctx));
		return result;
	});

	on("session_stop", (event, ctx) => {
		const station = engine.station(ctx);
		if (typeof station?.onSessionStop !== "function") return undefined;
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
		keepDescriptors(ctx, dispatchSession(ctx), station);
	});

	on("mode_changed", (event, ctx) => {
		const station = engine.peekStation(ctx);
		station?.onOfficialModeChanged?.(goalStatusOf(event?.previous), goalStatusOf(event?.state));
	});

	const handleTransition = (event, ctx, { alwaysReset = false } = {}) => {
		const session = dispatchSession(ctx);
		const reason = event?.reason ?? event?.handoffReason;
		const isHandoff = !alwaysReset && (reason === "handoff" || event?.handoff === true);
		if (!isHandoff) {
			if (!isSubagentContext(ctx)) releaseTodoRoot(ctx);
			engine.resetSession(ctx);
		}
		detachBlogBroadcast(session);
		resetBlogSession(session);
		const result = engine.station(ctx)?.onSessionSwitch?.(event, ctx);
		if (session) boundSessions.delete(session);
		bindSession(ctx);
		touchBlogger(ctx);
		return result;
	};

	on("session_switch", (event, ctx) => handleTransition(event, ctx));
	on("session_branch", (event, ctx) => handleTransition(event, ctx, { alwaysReset: true }));
	on("session_clear", (event, ctx) => handleTransition(event, ctx, { alwaysReset: true }));
	on("session_compact", (_event, ctx) => {
		const session = dispatchSession(ctx);
		if (session) {
			if (freezeBlogSnapshot(session, ctx) !== null) clearBlogBroadcast(session);
		}
		return engine.station(ctx)?.onSessionCompact?.(ctx);
	});

	on("session_shutdown", (_event, ctx) => {
		if (!isSubagentContext(ctx)) releaseTodoRoot(ctx);
		releaseSessionToolDescriptors(dispatchSession(ctx));
		detachBlogBroadcast(dispatchSession(ctx));
		if (isSubagentContext(ctx)) {
			const scopeId = agentIdOf(ctx);
			if (scopeId) engine.unregisterWorker(scopeId);
		}
	});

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
		description: "功能开关：/herd [chinese [on|off] | model [值 [附加消息...]]]（例：/herd chinese off、/herd model smol:low）",
		handler: (args, ctx) => {
			const station = engine.station(ctx);
			if (typeof station?.onHerdCommand !== "function") return undefined;
			const result = station.onHerdCommand(args);
			return notify(ctx, result);
		},
	});

	pi.registerCommand?.("herd-diag", {
		description: "打印最近的 Herdchestra 诊断信息",
		handler: (_args, ctx) => {
			const entries = snapshot();
			const reports = providerDiagnostics(engine.station(ctx));
			if (entries.length === 0 && reports.length === 0) {
				const none = "Herdchestra：暂无诊断记录。";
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
