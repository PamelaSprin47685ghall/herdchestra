// Herdchestra extension wiring (Composition Root).
// Instantiates synchronous Stations and mechanically binds host events and tool wrappers.
// Zero domain state or business branching lives here.

import { hindsightSchema } from "../core/ledger.mjs";
import { methodology } from "../core/methodology.mjs";
import {
	preloadPrompts,
	injectSystemPrompt,
	extractRepoRulesBlock,
	injectRepoRulesBlock,
} from "../core/prompts.mjs";
import {
	taskParameters,
	TASK_TOOL_LABEL,
	TASK_TOOL_DESCRIPTION,
	classifyTaskCall,
	formatSubscopeMovePrompt,
} from "../core/task-dispatch.mjs";
import { createScopeStation } from "./scope-station.mjs";
import { createHindsightStation } from "./hindsight-station.mjs";
import {
	buildHindsightJsonSchema,
	COMBINATION_SCHEMA,
	augmentToolParameters,
	createSoleWaitInstaller,
	stripLedgerMetadata,
	WAIT_NOOP_TEXT,
	WAIT_TOOL_LABEL,
	WAIT_TOOL_DESCRIPTION,
	YIELD_TOOL_LABEL,
	YIELD_TOOL_DESCRIPTION,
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
import {
	executeWrappedGoalTool,
	installGoalContinuationGuard,
	observeOfficialGoalForStop,
} from "./goal-adapter.mjs";
import { isWriteTool, serializeWrite } from "./write-serialization.mjs";
import { installStatus } from "./status.mjs";
import { getProcessRegistry, isSubagentContext, parentSessionFileOf, sessionFileOf } from "./process-registry.mjs";

export { methodology };

const RUNNER_GETTER_PATCH = Symbol.for("herdchestra.v10.runner-getter-patch");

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
		trees,
		treePath,
		registry,
		parseSessionContent: pi?.pi?.parseSessionContent ?? pi?.parseSessionContent,
		buildSessionContext: pi?.pi?.buildSessionContext ?? pi?.buildSessionContext,
	});
	const hindsightStation = createHindsightStation({ trees, treePath, hindsight });
	const installSoleWaitHook = createSoleWaitInstaller();

	const sessions = registry.sessions;
	const patched = new WeakSet();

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

	async function herdYieldExecute(_callId, args, signal, onUpdate, ctx) {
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
		const wasSync = !isWorker && scopeStation.isSyncActive(m);
		const summary = summarizeYieldArgs(native);
		scopeStation.handleYieldSideEffects(m, summary);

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

		const resolvedParentSession =
			parentSession ?? (c?.parentSessionManager ? sessions.get(c.parentSessionManager) : null);
		if (isSubagent || scopeStation.isChild(m)) {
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
		for (const t of a.state?.tools ?? []) {
			if (!patched.has(t)) {
				let p = t.name === "task" ? taskParameters : t.name === "yield" ? yieldParameters : t.parameters;
				if (typeof p === "function" && typeof p.toJsonSchema === "function") {
					p = p.toJsonSchema({ target: "draft-2020-12", fallback: (v) => v.base });
				}
				const q = augmentToolParameters(p, h, COMBINATION_SCHEMA);
				if (!q || typeof t.execute !== "function") {
					found.push(t.name);
					continue;
				}
				const original = t.execute;
				defineToolProp(t, "parameters", q);
				if (t.name === "task" || t.name === "yield") {
					// Shadow tools registered via pi.registerTool call ctx.invokeTool directly.
					// Never scan/capture original from a.state.tools (causes missing-native or recursion).
					if (t.name === "task") {
						defineToolProp(t, "label", TASK_TOOL_LABEL);
						defineToolProp(t, "description", TASK_TOOL_DESCRIPTION);
					} else {
						defineToolProp(t, "label", YIELD_TOOL_LABEL);
						defineToolProp(t, "description", YIELD_TOOL_DESCRIPTION);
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
					t.execute = function (id, args, signal, onUpdate, ctx) {
						const native = stripLedgerMetadata(args);
						if (isWriteTool(t.name)) {
							const cwd = ctx?.cwd ?? c?.cwd ?? s?.cwd ?? process.cwd();
							return serializeWrite(t.name, native, cwd, () => original.call(this, id, native, signal, onUpdate, ctx), signal);
						}
						return original.call(this, id, native, signal, onUpdate, ctx);
					};
				}
				patched.add(t);
			}
			found.push(t.name);
		}
		hindsightStation.setRoster(a, found);
	}

	function handleTransition(e, c, { alwaysReset = false, skipHydrate = false } = {}) {
		const reason = e?.reason ?? e?.handoffReason;
		const isHandoff = !alwaysReset && (reason === "handoff" || e?.handoff === true);
		if (!isHandoff) {
			const m = mgrOf(c);
			scopeStation.resetSession(m, { skipHydrate });
			hindsightStation.resetSession(m);
		}
		bind(e, c);
	}

	pi.on("session_start", bind);
	pi.on("before_agent_start", (e, c) => {
		bind(e, c);
		const s = sessionOf(c);
		const m = mgrOf(c);
		const rawPrompt = e?.systemPrompt;
		let prompt = injectSystemPrompt(rawPrompt);
		const isChild = scopeStation.isChild(m) || isSubagentContext(c, s);
		if (!isChild) {
			const repoRules = extractRepoRulesBlock(rawPrompt ?? s?.agent?.state?.systemPrompt);
			if (repoRules) {
				if (m) registry.repoRulesByManager.set(m, repoRules);
				const ownFile = sessionFileOf(m);
				if (ownFile) {
					const existing = registry.sessionsByFile.get(ownFile) ?? {};
					registry.sessionsByFile.set(ownFile, { ...existing, repoRules });
				}
			}
		} else if (prompt !== undefined && prompt !== null) {
			const parentFile = parentSessionFileOf(m);
			const parentEntry = parentFile ? registry.sessionsByFile.get(parentFile) : null;
			const parentRepoRules =
				parentEntry?.repoRules ??
				(c?.parentSessionManager ? registry.repoRulesByManager.get(c.parentSessionManager) : null) ??
				null;
			if (parentRepoRules) {
				prompt = injectRepoRulesBlock(prompt, parentRepoRules);
			}
		}
		return prompt !== rawPrompt ? { systemPrompt: prompt } : undefined;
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
		const { reportsByIndex, trailingReports } = scopeStation.drainDeliveredReports(m, inherited, sourceMessages.length);
		const persistedSnapshots = hindsightStation.persistedSnapshotMap(m);

		const messages = [{ role: "custom", customType: "herd-methodology", display: false, content: methodology, timestamp: 0 }];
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
			if (msg.role !== "toolResult" || atReports) flush();
			if (atReports) {
				for (const text of atReports) {
					messages.push({ role: "custom", customType: "herd-worker-report", display: true, content: text, timestamp: 0 });
				}
			}
			messages.push(msg);
			if (msg.role === "toolResult") {
				const snap = hindsightStation.getSnapshot(msg.toolCallId) ?? persistedSnapshots.get(msg.toolCallId);
				if (snap !== undefined) pending.push(snap);
			}
		}
		flush();
		for (const text of trailingReports) {
			messages.push({ role: "custom", customType: "herd-worker-report", display: true, content: text, timestamp: 0 });
		}
		return { messages };
	});

	pi.on("assistant_message", (e, c) => {
		hindsightStation.recordAssistantFrame(mgrOf(c), sessionOf(c)?.agent, e.message);
	});

	pi.on("before_provider_request", (e, c) => {
		const s = sessionOf(c);
		const m = mgrOf(c);
		if (m) hindsightStation.observeBaseRevision(m);
		const payload = e?.payload;
		const model = e?.model ?? s?.model;
		if (!s || !payload) return;
		if (scopeStation.isChild(m)) {
			return applyChildWireTools(s, payload, model);
		}
		observeParentWireTools(s, payload, model);
		const ownFile = sessionFileOf(m);
		if (ownFile && registry.sessionsByFile.has(ownFile)) {
			const entry = registry.sessionsByFile.get(ownFile);
			const frame = parentWireToolPrefix(s);
			const cacheKey =
				(typeof s?.agent?.promptCacheKey === "string" && s.agent.promptCacheKey.trim()) ||
				(typeof payload?.prompt_cache_key === "string" && payload.prompt_cache_key.trim()) ||
				entry.promptCacheKey ||
				null;
			registry.sessionsByFile.set(ownFile, {
				...entry,
				...(frame ? { wireTools: frame } : {}),
				...(cacheKey ? { promptCacheKey: cacheKey } : {}),
			});
		}
	});

	pi.on("tool_call", (e, c) => {
		const m = mgrOf(c);
		if (e.toolName === "task") {
			const plan = scopeStation.planTaskCall(e.toolCallId, e.args ?? e.input ?? {}, m);
			if (plan.block) return { block: true, reason: plan.reason };
			if (plan.trackedAsync) {
				const settings = settingsOf(c);
				if (settings) pinUnexpectedStopDetection(settings, true);
			}
		}
		hindsightStation.commitToolCall(m, sessionOf(c)?.agent, e.toolName, e.toolCallId);
	});

	pi.on("tool_result", (e, c) => {
		const m = mgrOf(c);
		const outsideScopeSuffix = scopeStation.isOutsideScope(m) ? "\n" + MAIN_OUTSIDE_SCOPE_HINT : "";
		hindsightStation.buildToolResultSnapshot(m, sessionOf(c)?.agent, e.toolName, e.toolCallId, { outsideScopeSuffix });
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

	pi.on("session_before_compact", (e, c) => scopeStation.getCompactPreparation(mgrOf(c), e));
	pi.on("session_compact", (_e, c) => scopeStation.retireChildPrefix(mgrOf(c)));
	pi.on("session_shutdown", (_e, c) => {
		releaseToolDescriptors(sessionOf(c));
		scopeStation.shutdownSession(mgrOf(c));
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
		if (scopeStation.isChild(m)) return undefined;
		const settings = settingsOf(c);
		if (settings) {
			pinUnexpectedStopDetection(settings, scopeStation.shouldSuppressGoalContinuation(s));
		}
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
		recentDiagnostics,
		observeParentWireTools,
		parentWireToolPrefix,
		pinChildWireTools,
		applyChildWireTools,
		status: status?.runtime ?? null,
	};
}

export default activateHerd;
