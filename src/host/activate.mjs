// Herdchestra extension wiring (Composition Root).
// Instantiates synchronous Stations and mechanically binds host events and tool wrappers.
// Zero domain state or business branching lives here.

import { hindsightSchema } from "../core/ledger.mjs";
import { methodology, claudeMethodology, isClaudeModel } from "../core/methodology.mjs";
import {
	HERD_PRIVILEGED_TOOLS,
	parseHerdCommandArgs,
	formatHerdModeStatus,
	filterWireToolsForHerd,
	applyPermanentReviewMasks,
} from "../core/herd-mode.mjs";
import {
	preloadPrompts,
	injectSystemPrompt,
} from "../core/prompts.mjs";
import {
	taskParameters,
	TASK_TOOL_LABEL,
	TASK_TOOL_DESCRIPTION,
	classifyTaskCall,
	formatSubscopeMovePrompt,
} from "../core/task-dispatch.mjs";
import {
	MESSAGE_AGENT_TOOL_NAME,
	MESSAGE_AGENT_TOOL_LABEL,
	MESSAGE_AGENT_TOOL_DESCRIPTION,
	messageAgentParameters,
	validateMessageAgentCall,
	KILL_PROC_TOOL_NAME,
	KILL_PROC_TOOL_LABEL,
	KILL_PROC_TOOL_DESCRIPTION,
	killProcParameters,
	validateKillProcCall,
	NOTE_TOOL_NAME,
	NOTE_TOOL_LABEL,
	NOTE_TOOL_DESCRIPTION,
	noteParameters,
	validateNoteCall,
} from "../core/agent-proc-tools.mjs";
import { createScopeStation } from "./scope-station.mjs";
import { createHindsightStation } from "./hindsight-station.mjs";
import { createPageCurlStation } from "./pagecurl-station.mjs";
import { createPageCurlController } from "./pagecurl-ticket.mjs";
import { unfoldDeskDiveTools } from "./deskdive-unfold.mjs";
import {
	buildHindsightJsonSchema,
	COMBINATION_SCHEMA,
	augmentToolParameters,
	augmentBashForEditParameter,
	stripBashForEdit,
	createSoleWaitInstaller,
	stripLedgerMetadata,
	stripLedgerParameters,
	stripLedgerWireTools,
	WAIT_NOOP_TEXT,
	WAIT_TOOL_LABEL,
	WAIT_TOOL_DESCRIPTION,
	YIELD_TOOL_LABEL,
	YIELD_TOOL_DESCRIPTION,
	TERMINAL_RESULT,
} from "./tool-augmentation.mjs";
import { pinAppendOnlyHistory, pinTaskStructured, pinUnexpectedStopDetection } from "./cache-policy.mjs";
import { pinToolDescriptors, releaseToolDescriptors } from "./tool-descriptors.mjs";
import { recentDiagnostics } from "./diagnostics.mjs";
import {
	observeParentWireTools,
	parentWireToolPrefix,
	pinChildWireTools,
	applyChildWireTools,
} from "./wire-prefix.mjs";
import { ensureChildSharedTools } from "./child-tools.mjs";
import {
	ON_ERROR_TOOL_NAME,
	ON_ERROR_TOOL_LABEL,
	ON_ERROR_TOOL_DESCRIPTION,
	onErrorParameters,
} from "../core/on-error.mjs";
import {
	executeWrappedGoalTool,
	installGoalContinuationGuard,
	observeOfficialGoalForStop,
} from "./goal-adapter.mjs";
import { isWriteTool, serializeWrite } from "./write-serialization.mjs";
import { installStatus } from "./status.mjs";
import {
	getProcessRegistry,
	isRestrictedWriteBypass,
	isSubagentContext,
	parentSessionFileOf,
	runWithRestrictedWriteBypass,
	sessionFileOf,
} from "./process-registry.mjs";

export { methodology, claudeMethodology };

const RUNNER_GETTER_PATCH = Symbol.for("herdchestra.v10.runner-getter-patch");

function unwrapNativeWriteTool(tool) {
	let current = tool;
	const seen = new Set();
	while (current && typeof current === "object" && !seen.has(current)) {
		seen.add(current);
		const next =
			current.tool && typeof current.tool === "object" && typeof current.tool.execute === "function"
				? current.tool
				: current.registeredTool?.definition && typeof current.registeredTool.definition.execute === "function"
					? current.registeredTool.definition
					: null;
		if (!next) break;
		current = next;
	}
	return current;
}

const MAIN_OUTSIDE_SCOPE_HINT =
	"No work scope is currently active in MAIN. Consider dispatching a scoped task (sync or async) before starting substantive work.";

const yieldParameters = {
	type: "object",
	additionalProperties: false,
	properties: {
		data: {
			description: "Result payload (any JSON value).",
		},
		error: {
			type: "string",
			description: "Error message when the work failed. Omit on success.",
		},
	},
};

function sanitizeNativeYieldArgs(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return {};
	if (args.data !== null && args.data !== undefined) return { data: args.data };
	if (typeof args.error === "string") {
		const trimmed = args.error.trim();
		if (trimmed !== "") return { error: trimmed };
	}
	return {};
}

function summarizeYieldArgs(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	if (typeof args.data === "string") return args.data.trim();
	if (args.data !== null && args.data !== undefined) {
		try {
			return JSON.stringify(args.data);
		} catch {
			return String(args.data);
		}
	}
	if (typeof args.error === "string" && args.error.trim() !== "") return args.error.trim();
	return "";
}

export function activateHerd(pi, options = {}) {
	preloadPrompts();
	const hindsight = hindsightSchema(pi.zod);
	const h = buildHindsightJsonSchema(hindsight);

	const registry = getProcessRegistry();
	const treePath = typeof options.treePath === "string" && options.treePath ? options.treePath : null;
	const trees = options.trees ?? registry.trees;
	const status = options.status === false ? null : installStatus(pi, options.status ?? {});

	const scopeStation = createScopeStation({
		initialMode: options.initialMode,
		trees,
		treePath,
		registry,
		parseSessionContent: pi?.pi?.parseSessionContent ?? pi?.parseSessionContent,
		buildSessionContext: pi?.pi?.buildSessionContext ?? pi?.buildSessionContext,
	});
	const notifyBroadcastListeners = () => {
		for (const fn of registry.broadcastListeners ?? []) {
			try { fn(); } catch {}
		}
	};
	const hindsightStation = createHindsightStation({ trees, treePath, hindsight, onBroadcastRecorded: notifyBroadcastListeners });
	const pageCurlController = createPageCurlController(options.pageCurl ?? {});
	const pageCurlStation = createPageCurlStation({
		onShow: (mgr, epoch, onReclaim) => { pageCurlController.show(mgr, epoch, onReclaim); },
		onHide: (mgr) => { pageCurlController.hide(mgr); },
		onDispose: (mgr) => { pageCurlController.dispose(mgr); },
	});
	const broadcastFlushes = new WeakMap();

	function clearBroadcastFlushTimer(entry) {
		if (entry?.timer) {
			clearTimeout(entry.timer);
			entry.timer = null;
			entry.dueAt = null;
		}
	}

	function cleanupBroadcastFlush(m) {
		if (!m) return;
		const entry = broadcastFlushes.get(m);
		if (!entry) return;
		clearBroadcastFlushTimer(entry);
		if (typeof entry.unsubscribe === "function") {
			try { entry.unsubscribe(); } catch {}
			entry.unsubscribe = null;
		}
		entry.ctx = null;
		broadcastFlushes.delete(m);
	}

	function syncBroadcastFlushTimer(m, ctx) {
		if (!m) return;
		let entry = broadcastFlushes.get(m);
		if (!entry) {
			entry = { timer: null, dueAt: null, ctx: null, unsubscribe: null };
			broadcastFlushes.set(m, entry);
		}
		if (ctx) entry.ctx = ctx;
		if (scopeStation.isChild(m) || !scopeStation.isHerdVibe(m) || typeof pi.sendMessage !== "function") {
			clearBroadcastFlushTimer(entry);
			return;
		}
		if (!entry.unsubscribe && registry.broadcastListeners) {
			const listener = () => {
				if (entry.ctx) syncBroadcastFlushTimer(m, entry.ctx);
			};
			registry.broadcastListeners.add(listener);
			entry.unsubscribe = () => registry.broadcastListeners.delete(listener);
		}
		const effectiveCtx = entry.ctx ?? ctx;
		const s = sessionOf(effectiveCtx) ?? sessions.get(m);
		const isIdle = typeof effectiveCtx?.isIdle === "function" ? Boolean(effectiveCtx.isIdle()) : !s?.isStreaming;
		const hasPending = typeof effectiveCtx?.hasPendingMessages === "function" ? Boolean(effectiveCtx.hasPendingMessages()) : (s?.queuedMessageCount ?? 0) > 0;
		const now = Date.now();
		const peek = hindsightStation.peekUnseenBroadcasts(m, now);
		if (peek.count === 0) {
			clearBroadcastFlushTimer(entry);
			return;
		}
		if (!isIdle || hasPending) {
			clearBroadcastFlushTimer(entry);
			return;
		}
		if (peek.dueInMs === 0) {
			clearBroadcastFlushTimer(entry);
			const flushed = hindsightStation.consumeUnseenBroadcastsForPrompt(m, 0);
			if (flushed.text) {
				pi.sendMessage(
					{ customType: "herd-privilege-broadcast", content: flushed.text, display: false, attribution: "agent" },
					{ triggerTurn: true, deliverAs: "nextTurn" },
				);
			}
			return;
		}
		const nextDueAt = now + peek.dueInMs;
		if (entry.timer && entry.dueAt !== null && entry.dueAt <= nextDueAt) return;
		clearBroadcastFlushTimer(entry);
		entry.dueAt = nextDueAt;
		const timer = setTimeout(() => {
			entry.timer = null;
			entry.dueAt = null;
			syncBroadcastFlushTimer(m, entry.ctx);
		}, peek.dueInMs);
		timer.unref?.();
		entry.timer = timer;
	}
	const installSoleWaitHook = createSoleWaitInstaller();

	const sessions = registry.sessions;
	const patched = new WeakSet();
	const nativeWrites = new WeakMap();
	const origByTool = new WeakMap();

	const proto = pi?.pi?.AgentSession?.prototype;
	if (proto && !Object.hasOwn(proto, RUNNER_GETTER_PATCH)) {
		const desc = Object.getOwnPropertyDescriptor(proto, "extensionRunner");
		if (desc?.get) {
			Object.defineProperty(proto, RUNNER_GETTER_PATCH, { value: true });
			Object.defineProperty(proto, "extensionRunner", {
				...desc,
				get() {
					const out = desc.get.call(this);
					if (this.sessionManager) registry.sessions.set(this.sessionManager, this);
					return out;
				},
			});
		}
	}

	const sessionOf = (c) => c?.session ?? sessions.get(c?.sessionManager);
	const mgrOf = (c) => sessionOf(c)?.sessionManager ?? c?.sessionManager;
	const settingsOf = (c) =>
		c?.settings ?? sessionOf(c)?.settings ?? sessionOf(c)?.extensionRunner?.sessionSettings;
	const gateGoalOp = (op, ctx) => scopeStation.gateGoalOp(op, mgrOf(ctx), sessionOf(ctx));
	const isClaudeCtx = (c, e) => {
		const s = sessionOf(c);
		return isClaudeModel(e?.model ?? c?.model ?? s?.model ?? s?.agent?.model ?? s?.agent?.state?.model);
	};

	async function herdYieldExecute(callId, args, signal, onUpdate, ctx) {
		const s = sessionOf(ctx);
		const m = mgrOf(ctx);
		const native = stripLedgerMetadata(args);
		if (native !== undefined && native !== null && (typeof native !== "object" || Array.isArray(native))) {
			return {
				content: [{ type: "text", text: 'yield takes an object: {"data": <output>} or {"error": "message"}.' }],
				isError: true,
			};
		}
		if (native?.error !== undefined && native?.error !== null && typeof native.error !== "string") {
			return {
				content: [{ type: "text", text: "yield error must be a string." }],
				isError: true,
			};
		}
		const isWorker = scopeStation.isChild(m) || isSubagentContext(ctx, s);
		const reviewGate = scopeStation.interceptYieldForReview(m, callId, { isWorker });
		if (reviewGate.intercept) {
			const text =
				reviewGate.reason === "compress-gate"
					? "STOP! Compression gate engaged. Your working process is permanently masked; run a coupling-complexity and deadweight audit. Simplify redundant branches, fragile assumptions, or bloat if any (and re-verify); record ruled-out directions concisely, then call yield again."
					: reviewGate.reason === "dirty-review"
						? "STOP! Review gate engaged. Your working process is permanently masked; you get one chance to review the current state. Criticize the carelessness and arrogance of your past work, implement every actionable fix you find, verify it, and call yield when done."
						: "STOP! Review gate engaged. Your working process is permanently masked; you get one chance to review the current state. Criticize the carelessness and arrogance of your past work, implement every actionable fix you find, verify it, and call yield again with your updated result.";
			return {
				content: [{ type: "text", text }],
				details: { status: "success", type: ["review-gate"] },
			};
		}
		const wasSync = !isWorker && scopeStation.isSyncActive(m);
		const summary = summarizeYieldArgs(native);
		scopeStation.handleYieldSideEffects(m, summary, native);

		// Sync-scope exit in MAIN stays in this session; never forward to native YieldTool.
		// OMP's AgentSession.#Al treats any non-error `yield` without incremental details
		// (status: "success" + non-empty string[] `type`) as terminal and aborts the loop.
		if (wasSync) {
			return {
				content: [{ type: "text", text: summary ? "Yielded: " + summary : "Yielded." }],
				details: { status: "success", type: ["sync-scope"] },
			};
		}

		const nativeArgs = sanitizeNativeYieldArgs(native);
		if (typeof ctx?.invokeTool === "function") {
			return ctx.invokeTool(nativeArgs, { signal, onUpdate });
		}
		return {
			content: [{ type: "text", text: summary ? "Yielded: " + summary : "Yielded." }],
		};
	}

	async function herdTaskExecute(_callId, args, signal, onUpdate, ctx) {
		const m = mgrOf(ctx);
		const native = stripLedgerMetadata(args);
		const plan = scopeStation.prepareTaskDispatch(native, m);
		if (plan.kind !== "dispatch") return plan.response;
		if (typeof ctx?.invokeTool === "function") {
			return ctx.invokeTool(plan.translated, { signal, onUpdate });
		}
		return {
			content: [{ type: "text", text: "Native task tool is not available in this session." }],
			isError: true,
		};
	}

	async function herdOnErrorExecute(_callId, args, signal, onUpdate, ctx) {
		const m = mgrOf(ctx);
		const native = stripLedgerMetadata(args);
		const plan = scopeStation.prepareErrorDispatch(native, m);
		if (plan.kind !== "dispatch") return plan.response;
		if (typeof ctx?.invokeTool !== "function") {
			scopeStation.cancelErrorScope(plan.slug, "Native task tool is not available in this session.");
			return {
				content: [{ type: "text", text: "Native task tool is not available in this session." }],
				isError: true,
			};
		}
		const wait = scopeStation.waitForErrorScope(plan.slug, { signal, manager: m });
		wait.catch(() => {});
		let receipt;
		try {
			receipt = await ctx.invokeTool(plan.translated, { signal, onUpdate });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			scopeStation.cancelErrorScope(plan.slug, message);
			await wait.catch(() => {});
			return {
				content: [{ type: "text", text: `onError failed to start ERROR scope: ${message}` }],
				isError: true,
			};
		}
		if (receipt?.isError) {
			const message = receipt?.content?.[0]?.text ?? "task tool rejected the ERROR scope";
			scopeStation.cancelErrorScope(plan.slug, message);
			await wait.catch(() => {});
			return receipt;
		}
		try {
			return await wait;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				content: [{ type: "text", text: `onError failed: ${message}` }],
				isError: true,
			};
		}
	}

	function bind(_e, c) {
		const s = sessionOf(c);
		const a = s?.agent;
		const m = mgrOf(c);
		if (m && s) sessions.set(m, s);
		const isSubagent = isSubagentContext(c, s);
		const { parentSession, parentEntry } = scopeStation.registerSession(m, {
			parentManager: c?.parentSessionManager ?? null,
			isSubagent,
			session: s,
		});
		if (!a) return;

		const settings = settingsOf(c);
		if (settings) {
			pinAppendOnlyHistory(settings);
			pinTaskStructured(settings, true);
		}
		pinToolDescriptors(s, settings, true);

		const isChildSession = isSubagent || scopeStation.isChild(m);
		const resolvedParentSession =
			parentSession ??
			(c?.parentSessionManager ? sessions.get(c.parentSessionManager) : null) ??
			parentEntry?.session ??
			(parentEntry?.manager ? sessions.get(parentEntry.manager) : null);
		if (isChildSession) {
			const parentCacheKey =
				(typeof resolvedParentSession?.agent?.promptCacheKey === "string" && resolvedParentSession.agent.promptCacheKey.trim()) ||
				(typeof resolvedParentSession?.promptCacheKey === "string" && resolvedParentSession.promptCacheKey.trim()) ||
				parentEntry?.promptCacheKey ||
				null;
			if (parentCacheKey && !a.promptCacheKey) {
				a.promptCacheKey = parentCacheKey;
			}
			const frame = parentWireToolPrefix(resolvedParentSession) ?? parentEntry?.wireTools ?? null;
			if (frame) pinChildWireTools(s, frame);
		} else {
			scopeStation.hydrateState(m);
			installGoalContinuationGuard(s, () => scopeStation.shouldSuppressGoalContinuation(s));
		}
		installSoleWaitHook(a);

		const defineToolProp = (tool, key, value) => {
			Object.defineProperty(tool, key, { value, configurable: true, enumerable: true, writable: true });
		};
		const found = [];
		const herdVibe = scopeStation.isHerdVibe(m);
		const claudeNoHindsight = isClaudeCtx(c, _e);
		for (const t of a.state?.tools ?? []) {
			if (!patched.has(t)) {
				const isPriv = HERD_PRIVILEGED_TOOLS.has(t.name);
				const skipAugment = herdVibe && isPriv;
				let p =
					t.name === "task"
						? taskParameters
						: t.name === "yield"
							? yieldParameters
							: t.name === ON_ERROR_TOOL_NAME
								? onErrorParameters
								: t.parameters;
				if (typeof p === "function" && typeof p.toJsonSchema === "function") {
					p = p.toJsonSchema({ target: "draft-2020-12", fallback: (v) => v.base });
				}
				if (t.name === "bash") {
					p = augmentBashForEditParameter(p);
				}
				const q = skipAugment ? p : claudeNoHindsight ? stripLedgerParameters(p) : augmentToolParameters(p, h, COMBINATION_SCHEMA);
				if ((!skipAugment && !q) || typeof t.execute !== "function") {
					found.push(t.name);
					continue;
				}
				const original = t.execute;
				if (t.name === "write") origByTool.set(t, original);
				if (!skipAugment || t.name === "bash") defineToolProp(t, "parameters", q);
				if (t.name === "task" || t.name === "yield" || t.name === ON_ERROR_TOOL_NAME) {
					// Shadow tools registered via pi.registerTool call ctx.invokeTool directly.
					// Never scan/capture original from a.state.tools (causes missing-native or recursion).
					if (t.name === "task") {
						defineToolProp(t, "label", TASK_TOOL_LABEL);
						defineToolProp(t, "description", TASK_TOOL_DESCRIPTION);
					} else if (t.name === "yield") {
						defineToolProp(t, "label", YIELD_TOOL_LABEL);
						defineToolProp(t, "description", YIELD_TOOL_DESCRIPTION);
					} else {
						defineToolProp(t, "label", ON_ERROR_TOOL_LABEL);
						defineToolProp(t, "description", ON_ERROR_TOOL_DESCRIPTION);
					}
				} else if (t.name === "wait") {
					defineToolProp(t, "label", WAIT_TOOL_LABEL);
					defineToolProp(t, "description", WAIT_TOOL_DESCRIPTION);
					t.execute = async function () {
						return {
							content: [{ type: "text", text: WAIT_NOOP_TEXT }],
							details: { noOp: true, tool: "wait" },
						};
					};
				} else if (t.name === "goal") {
					t.execute = function (id, args, signal, onUpdate, ctx) {
						const effectiveCtx = ctx ?? c;
						const native = stripLedgerMetadata(args);
						const nativeTool = { execute: (...nativeArgs) => original.apply(this, nativeArgs) };
						return executeWrappedGoalTool(
							native,
							effectiveCtx,
							{
								checkGoalToolCall: gateGoalOp,
								onPark: () => scopeStation.parkForGoal(mgrOf(effectiveCtx), sessionOf(effectiveCtx)),
							},
							nativeTool,
							{ callId: id, signal, onUpdate, session: sessionOf(effectiveCtx) },
						);
					};
				} else {
					t.execute = async function (id, args, signal, onUpdate, ctx) {
						const effectiveCtx = ctx ?? c;
						const callMgr = mgrOf(effectiveCtx);
						const curlSkip = pageCurlStation.checkToolSkip(callMgr, t.name);
						if (curlSkip.skip) {
							return { content: [{ type: "text", text: curlSkip.reason }], isError: true };
						}
						const programmatic = Boolean(effectiveCtx?.programmatic);
						const bypass = isRestrictedWriteBypass(t.name, args);
						if (!bypass) {
							const gate = scopeStation.gateToolExecution(callMgr, t.name, { programmatic });
							if (gate.block) {
								return { content: [{ type: "text", text: gate.reason }], isError: true };
							}
						}
						const native = stripLedgerMetadata(args);
						if (!bypass) {
							scopeStation.recordEditActivity(callMgr, t.name, native);
						}
						const execArgs = t.name === "bash" ? stripBashForEdit(native) : native;
						const run = () => {
							if (isWriteTool(t.name)) {
								const cwd = effectiveCtx?.cwd ?? s?.cwd ?? process.cwd();
								return serializeWrite(t.name, execArgs, cwd, () => original.call(this, id, execArgs, signal, onUpdate, effectiveCtx), signal);
							}
							return original.call(this, id, execArgs, signal, onUpdate, effectiveCtx);
						};
						const res = await run();
						if (!bypass && isPriv && programmatic && scopeStation.isHerdVibe(callMgr) && scopeStation.isChild(callMgr)) {
							hindsightStation.recordPrivilegedCall(callMgr, {
								...scopeStation.getScopeMeta(callMgr),
								toolName: t.name,
								args: native,
								output: res,
								isError: Boolean(res?.isError),
								callId: id,
							});
						}
						return res;
					};
				}
				patched.add(t);
			}
			if (t.name === "write") {
				const rawExec = origByTool.get(t);
				if (typeof rawExec === "function") {
					const inner = unwrapNativeWriteTool(t);
					const captured = inner && inner !== t && typeof inner.execute === "function"
						? { execute: inner.execute, tool: inner }
						: { execute: rawExec, tool: t };
					if (m) nativeWrites.set(m, captured);
					if (s) nativeWrites.set(s, captured);
				}
			}
			if (!(herdVibe && HERD_PRIVILEGED_TOOLS.has(t.name))) found.push(t.name);
		}
		if (isChildSession && resolvedParentSession) {
			const injected = ensureChildSharedTools({ childAgent: a, parentSession: resolvedParentSession });
			for (const tool of injected) {
				patched.add(tool);
				if (!found.includes(tool.name)) found.push(tool.name);
			}
		}
		hindsightStation.setRoster(a, found);
		if (m && !scopeStation.isChild(m)) syncBroadcastFlushTimer(m, c);
	}

	function handleTransition(e, c, { alwaysReset = false, skipHydrate = false } = {}) {
		const reason = e?.reason ?? e?.handoffReason;
		const isHandoff = !alwaysReset && (reason === "handoff" || e?.handoff === true);
		if (!isHandoff) {
			const m = mgrOf(c);
			cleanupBroadcastFlush(m);
			scopeStation.resetSession(m, { skipHydrate });
			hindsightStation.resetSession(m, { skipPendingBroadcasts: skipHydrate });
		}
		bind(e, c);
	}

	pi.on("session_start", bind);
	pi.on("before_agent_start", (e, c) => {
		bind(e, c);
		const s = sessionOf(c);
		const m = mgrOf(c);
		const rawPrompt = e?.systemPrompt;
		if (rawPrompt == null) return;
		const isChild = scopeStation.isChild(m) || isSubagentContext(c, s);
		const clonePrompt = (value) => (Array.isArray(value) ? [...value] : value);
		if (!isChild) {
			const prompt = injectSystemPrompt(rawPrompt);
			const snapshot = clonePrompt(prompt);
			if (!registry.systemPromptByManager) registry.systemPromptByManager = new WeakMap();
			if (m) registry.systemPromptByManager.set(m, snapshot);
			const ownFile = sessionFileOf(m);
			if (ownFile) {
				const existing = registry.sessionsByFile.get(ownFile) ?? {};
				registry.sessionsByFile.set(ownFile, { ...existing, renderedSystemPrompt: snapshot });
			}
			return prompt !== rawPrompt ? { systemPrompt: prompt } : undefined;
		}
		const parentFile = parentSessionFileOf(m);
		const parentEntry = parentFile ? registry.sessionsByFile.get(parentFile) : null;
		const parentSystemPrompt =
			parentEntry?.renderedSystemPrompt ??
			(c?.parentSessionManager ? registry.systemPromptByManager?.get(c.parentSessionManager) : null) ??
			null;
		if (parentSystemPrompt == null || parentSystemPrompt === rawPrompt) return;
		return { systemPrompt: clonePrompt(parentSystemPrompt) };
	});
	pi.on("session_switch", (e, c) => handleTransition(e, c, { alwaysReset: false }));
	pi.on("session_branch", (e, c) => handleTransition(e, c, { alwaysReset: true }));
	pi.on("session_clear", (e, c) => handleTransition(e, c, { alwaysReset: true, skipHydrate: true }));

	pi.on("context", (e, c) => {
		bind(e, c);
		if (!Array.isArray(e.messages)) return;
		const m = mgrOf(c);
		hindsightStation.observeBaseRevision(m);
		const { inherited, sourceMessages } = scopeStation.resolveContextMessages(m, e.messages);
		if (!inherited && !scopeStation.isChild(m)) {
			scopeStation.settleCompletedDelegatedFromMessages(m, sourceMessages);
		}
		const { reportsByIndex, trailingReports } = scopeStation.drainDeliveredReports(m, inherited, sourceMessages.length);
		const { broadcastsByIndex, trailingBroadcasts } =
			!inherited && !scopeStation.isChild(m) && scopeStation.isHerdVibe(m)
				? hindsightStation.drainPrivilegedBroadcasts(m, sourceMessages.length)
				: { broadcastsByIndex: new Map(), trailingBroadcasts: [] };
		const persistedSnapshots = hindsightStation.persistedSnapshotMap(m);

		const claudeNoHindsight = isClaudeCtx(c, e);
		const messages = [{ role: "custom", customType: "herd-methodology", display: false, content: claudeNoHindsight ? claudeMethodology : methodology, timestamp: 0 }];
		let pending = [];
		const flush = () => {
			for (const text of pending) {
				messages.push({ role: "custom", customType: "herd-view", display: true, content: text, timestamp: 0 });
			}
			pending = [];
		};
		for (let i = 0; i < sourceMessages.length; i += 1) {
			const msg = sourceMessages[i];
			const atReports = reportsByIndex.get(i);
			const atBroadcasts = broadcastsByIndex.get(i);
			if (msg.role !== "toolResult" || atReports || atBroadcasts) flush();
			if (atBroadcasts) {
				for (const text of atBroadcasts) {
					messages.push({ role: "custom", customType: "herd-privilege-broadcast", display: true, content: text, timestamp: 0 });
				}
			}
			if (atReports) {
				for (const text of atReports) {
					messages.push({ role: "custom", customType: "herd-worker-report", display: true, content: text, timestamp: 0 });
				}
			}
			messages.push(msg);
			if (msg.role === "toolResult") {
				if (!claudeNoHindsight) {
					const snap = hindsightStation.getSnapshot(msg.toolCallId) ?? persistedSnapshots.get(msg.toolCallId);
					if (snap !== undefined) pending.push(snap);
				}
			}
		}
		flush();
		for (const text of trailingBroadcasts) {
			messages.push({ role: "custom", customType: "herd-privilege-broadcast", display: true, content: text, timestamp: 0 });
		}
		for (const text of trailingReports) {
			messages.push({ role: "custom", customType: "herd-worker-report", display: true, content: text, timestamp: 0 });
		}
		if (!inherited && !scopeStation.isChild(m)) syncBroadcastFlushTimer(m, c);
		const reviewMasks = scopeStation.getPermanentReviewMasks(m);
		const finalMessages = reviewMasks.length > 0 ? applyPermanentReviewMasks(messages, reviewMasks) : messages;
		return { messages: finalMessages };
	});

	pi.on("assistant_message", (e, c) => {
		if (!isClaudeCtx(c, e)) hindsightStation.recordAssistantFrame(mgrOf(c), sessionOf(c)?.agent, e.message);
	});

	pi.on("before_provider_request", (e, c) => {
		const s = sessionOf(c);
		const m = mgrOf(c);
		if (s) unfoldDeskDiveTools(s);
		if (m) hindsightStation.observeBaseRevision(m);
		const curlAbort = pageCurlStation.consumePendingAbort(m);
		if (curlAbort.abort) {
			s?.agent?.abort?.(TERMINAL_RESULT);
			return undefined;
		}
		const payload = e?.payload;
		const model = e?.model ?? s?.model ?? s?.agent?.model ?? s?.agent?.state?.model;
		if (!s || !payload) return;
		let nextPayload = payload;
		if (scopeStation.isChild(m)) {
			const parentFile = parentSessionFileOf(m);
			const parentEntry = parentFile ? registry.sessionsByFile.get(parentFile) : null;
			if (parentEntry?.wireTools) pinChildWireTools(s, parentEntry.wireTools);
			const applied = applyChildWireTools(s, nextPayload, model);
			if (applied) nextPayload = applied;
		}
		if (scopeStation.isHerdVibe(m) && Array.isArray(nextPayload.tools)) {
			const filtered = filterWireToolsForHerd(nextPayload.tools);
			if (filtered !== nextPayload.tools) nextPayload = { ...nextPayload, tools: filtered };
		}
		if (isClaudeModel(model) && Array.isArray(nextPayload.tools)) {
			const stripped = stripLedgerWireTools(nextPayload.tools);
			if (stripped !== nextPayload.tools) nextPayload = { ...nextPayload, tools: stripped };
		}
		if (scopeStation.isChild(m)) {
			return nextPayload !== payload ? nextPayload : undefined;
		}
		observeParentWireTools(s, nextPayload, model);
		const ownFile = sessionFileOf(m);
		if (ownFile && registry.sessionsByFile.has(ownFile)) {
			const entry = registry.sessionsByFile.get(ownFile);
			const frame = parentWireToolPrefix(s);
			const cacheKey =
				(typeof s?.agent?.promptCacheKey === "string" && s.agent.promptCacheKey.trim()) ||
				(typeof nextPayload?.prompt_cache_key === "string" && nextPayload.prompt_cache_key.trim()) ||
				entry.promptCacheKey ||
				null;
			registry.sessionsByFile.set(ownFile, {
				...entry,
				...(frame ? { wireTools: frame } : {}),
				...(cacheKey ? { promptCacheKey: cacheKey } : {}),
			});
		}
		return nextPayload !== payload ? nextPayload : undefined;
	});

	pi.on("tool_call", (e, c) => {
		const m = mgrOf(c);
		const curlDecision = pageCurlStation.onToolCall(m, e.toolName);
		if (curlDecision.skip) return { block: true, reason: curlDecision.reason };
		const callArgs = e.args ?? e.input ?? {};
		if (!isRestrictedWriteBypass(e.toolName, callArgs)) {
			const gate = scopeStation.gateToolExecution(m, e.toolName, { programmatic: Boolean(e.programmatic ?? c?.programmatic) });
			if (gate.block) return { block: true, reason: gate.reason };
			scopeStation.recordEditActivity(m, e.toolName, callArgs);
		}
		if (e.toolName === "task") {
			const plan = scopeStation.planTaskCall(e.toolCallId, callArgs, m);
			if (plan.block) return { block: true, reason: plan.reason };
			if (plan.trackedAsync) {
				const settings = settingsOf(c);
				if (settings) pinUnexpectedStopDetection(settings, true);
			}
		}
		if (!isClaudeCtx(c, e)) hindsightStation.commitToolCall(m, sessionOf(c)?.agent, e.toolName, e.toolCallId);
	});

	pi.on("tool_result", (e, c) => {
		const m = mgrOf(c);
		if (e.toolName === KILL_PROC_TOOL_NAME && !e.isError) {
			const input = stripLedgerMetadata(e.input ?? {});
			const ids = new Set();
			if (typeof input?.id === "string" && input.id.trim()) ids.add(input.id.trim());
			for (const job of e.details?.proc?.jobs ?? []) {
				if (job && typeof job.id === "string" && job.id.trim()) ids.add(job.id.trim());
			}
			if (ids.size > 0) scopeStation.settleDelegatedByIds(m, [...ids]);
		}
		if (e.toolName === "eval" && scopeStation.isHerdVibe(m) && scopeStation.isChild(m)) {
			hindsightStation.recordEvalPreludeBypass(m, e.toolCallId, e.details, scopeStation.getScopeMeta(m));
		}
		const outsideScopeSuffix = scopeStation.isOutsideScope(m) ? "\n" + MAIN_OUTSIDE_SCOPE_HINT : "";
		if (!isClaudeCtx(c, e)) hindsightStation.buildToolResultSnapshot(m, sessionOf(c)?.agent, e.toolName, e.toolCallId, { outsideScopeSuffix });
	});

	pi.registerTool({
		name: "yield",
		label: YIELD_TOOL_LABEL,
		description: YIELD_TOOL_DESCRIPTION,
		loadMode: "essential",
		parameters: augmentToolParameters(yieldParameters, h, COMBINATION_SCHEMA),
		execute: herdYieldExecute,
	});

	pi.registerTool({
		name: "task",
		label: TASK_TOOL_LABEL,
		description: TASK_TOOL_DESCRIPTION,
		loadMode: "essential",
		parameters: augmentToolParameters(taskParameters, h, COMBINATION_SCHEMA),
		execute: herdTaskExecute,
	});

	pi.registerTool({
		name: ON_ERROR_TOOL_NAME,
		label: ON_ERROR_TOOL_LABEL,
		description: ON_ERROR_TOOL_DESCRIPTION,
		loadMode: "essential",
		parameters: augmentToolParameters(onErrorParameters, h, COMBINATION_SCHEMA),
		execute: herdOnErrorExecute,
	});

	function makeCapturedWriteToolExecutor(toolName, validate) {
		return async function executeCapturedWriteTool(id, args, signal, onUpdate, ctx) {
			const native = stripLedgerMetadata(args);
			const v = validate(native);
			if (!v.ok) return { content: [{ type: "text", text: v.reason }], isError: true };
			const callMgr = mgrOf(ctx);
			const callSession = sessionOf(ctx);
			const captured = (callMgr && nativeWrites.get(callMgr)) || (callSession && nativeWrites.get(callSession)) || null;
			if (!captured) {
				return { content: [{ type: "text", text: toolName + " unavailable: native write handler was not captured for this session." }], isError: true };
			}
			const cwd = ctx?.cwd ?? callSession?.cwd ?? process.cwd();
			const writeArgs = { path: v.uri, content: v.content };
			return serializeWrite(
				"write",
				writeArgs,
				cwd,
				() => runWithRestrictedWriteBypass(toolName, v.uri, () => captured.execute.call(captured.tool, id, writeArgs, signal, onUpdate, ctx)),
				signal,
			);
		};
	}

	pi.registerTool({
		name: MESSAGE_AGENT_TOOL_NAME,
		label: MESSAGE_AGENT_TOOL_LABEL,
		description: MESSAGE_AGENT_TOOL_DESCRIPTION,
		loadMode: "essential",
		approval: () => ({ tier: "write", policy: "allow" }),
		parameters: augmentToolParameters(messageAgentParameters, h, COMBINATION_SCHEMA),
		execute: makeCapturedWriteToolExecutor(MESSAGE_AGENT_TOOL_NAME, validateMessageAgentCall),
	});

	pi.registerTool({
		name: KILL_PROC_TOOL_NAME,
		label: KILL_PROC_TOOL_LABEL,
		description: KILL_PROC_TOOL_DESCRIPTION,
		loadMode: "essential",
		approval: () => ({ tier: "write", policy: "allow" }),
		parameters: augmentToolParameters(killProcParameters, h, COMBINATION_SCHEMA),
		execute: makeCapturedWriteToolExecutor(KILL_PROC_TOOL_NAME, validateKillProcCall),
	});

	pi.registerTool({
		name: NOTE_TOOL_NAME,
		label: NOTE_TOOL_LABEL,
		description: NOTE_TOOL_DESCRIPTION,
		loadMode: "essential",
		approval: () => ({ tier: "write", policy: "allow" }),
		parameters: augmentToolParameters(noteParameters, h, COMBINATION_SCHEMA),
		execute: makeCapturedWriteToolExecutor(NOTE_TOOL_NAME, validateNoteCall),
	});

	if (typeof pi.registerCommand === "function") {
		pi.registerCommand("herd", {
			description: "Toggle Herdchestra /herd modes (vibe, review, review+, review++).",
			getArgumentCompletions(prefix = "") {
				const opts = [
					"status",
					"vibe",
					"vibe on",
					"vibe off",
					"review",
					"review off",
					"review on",
					"review plus",
					"review+",
					"review plusplus",
					"review++",
					"review research",
				];
				const p = String(prefix).trim().toLowerCase();
				return opts.filter((o) => o.startsWith(p)).map((o) => ({ value: o, label: o }));
			},
			async handler(args, ctx) {
				const m = mgrOf(ctx);
				const parsed = parseHerdCommandArgs(args);
				if (!parsed.ok) {
					ctx?.ui?.notify?.(parsed.message, "warning");
					return parsed.message;
				}
				if (parsed.action === "status") {
					const msg = formatHerdModeStatus(scopeStation.getHerdMode(m));
					ctx?.ui?.notify?.(msg, "info");
					return msg;
				}
				const next = scopeStation.setHerdModeFlag(m, parsed.flag, parsed.value);
				const msg = formatHerdModeStatus(next);
				ctx?.ui?.notify?.(msg, "info");
				return msg;
			},
		});
	}

	pi.on("session_before_compact", (e, c) => scopeStation.getCompactPreparation(mgrOf(c), e));
	pi.on("session_compact", (_e, c) => scopeStation.retireChildPrefix(mgrOf(c)));
	pi.on("session_shutdown", (_e, c) => {
		const m = mgrOf(c);
		cleanupBroadcastFlush(m);
		releaseToolDescriptors(sessionOf(c));
		pageCurlStation.shutdownSession(m);
		scopeStation.shutdownSession(m);
	});

	pi.on("session_stop", (e, c) => {
		const s = sessionOf(c);
		const m = mgrOf(c);
		if (
			e?.signal?.aborted ||
			e?.last_assistant_message?.stopReason === "error" ||
			e?.last_assistant_message?.stopReason === "aborted"
		) {
			return undefined;
		}
		const outcome = scopeStation.handleSessionStop(m, observeOfficialGoalForStop(c, s));
		if (outcome.ignore) return undefined;
		const settings = settingsOf(c);
		if (settings) pinUnexpectedStopDetection(settings, outcome.suppressStopDetection);
		if (outcome.action === "block") return { decision: "block", reason: outcome.reason };
		if (outcome.action === "nudge") return { continue: true, additionalContext: outcome.reason };
		if (outcome.action === "drain" && outcome.drainedText) {
			return { continue: true, additionalContext: outcome.drainedText };
		}
		return undefined;
	});

	pi.on("agent_end", (_e, c) => {
		const s = sessionOf(c);
		const m = mgrOf(c);
		pageCurlStation.onAgentEnd(m);
		if (scopeStation.isChild(m)) return undefined;
		const settings = settingsOf(c);
		if (settings) {
			pinUnexpectedStopDetection(settings, scopeStation.shouldSuppressGoalContinuation(s));
		}
		syncBroadcastFlushTimer(m, c);
		return undefined;
	});

	return {
		trees,
		taskParameters,
		classifyTaskCall,
		formatSubscopeMovePrompt,
		bindChildSession: scopeStation.bindChildSession,
		decideStop: scopeStation.decideStop,
		getScopeLedger: scopeStation.getScopeLedger,
		getFlightState: scopeStation.getFlightState,
		checkGoalToolCall: gateGoalOp,
		persistState: scopeStation.persistState,
		getHerdMode: scopeStation.getHerdMode,
		setHerdModeFlag: scopeStation.setHerdModeFlag,
		setChildMeta: scopeStation.setChildMeta,
		recentDiagnostics,
		observeParentWireTools,
		parentWireToolPrefix,
		pinChildWireTools,
		applyChildWireTools,
		pageCurlStation,
		status: status?.runtime ?? null,
	};
}

export default activateHerd;
