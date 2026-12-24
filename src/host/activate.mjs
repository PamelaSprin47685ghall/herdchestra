// Herdchestra extension wiring (Composition Root).
// Instantiates synchronous Stations and mechanically binds host events and tool wrappers.
// Zero domain state or business branching lives here.

import { hindsightSchema } from "../core/ledger.mjs";
import { methodology } from "../core/methodology.mjs";
import {
	taskParameters,
	TASK_TOOL_LABEL,
	TASK_TOOL_DESCRIPTION,
	classifyTaskCall,
	formatSubscopeMovePrompt,
} from "../core/task-dispatch.mjs";
import { createTreeRegistry } from "./shared-ledger.mjs";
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

export { methodology };

const MAIN_OUTSIDE_SCOPE_HINT =
	"No work scope is currently active in MAIN. Consider dispatching a scoped task (sync or async) before starting substantive work.";

export function activateHerd(pi, options = {}) {
	const hindsight = hindsightSchema(pi.zod);
	const h = buildHindsightJsonSchema(hindsight);

	const treePath = typeof options.treePath === "string" && options.treePath ? options.treePath : null;
	const trees = options.trees ?? createTreeRegistry();
	const status = options.status === false ? null : installStatus(pi, options.status ?? {});

	const scopeStation = createScopeStation({ trees });
	const hindsightStation = createHindsightStation({ trees, treePath, hindsight });
	const installSoleWaitHook = createSoleWaitInstaller();

	const sessions = new WeakMap();
	const patched = new WeakSet();

	const proto = pi?.pi?.AgentSession?.prototype;
	const desc = proto && Object.getOwnPropertyDescriptor(proto, "extensionRunner");
	if (desc?.get) {
		Object.defineProperty(proto, "extensionRunner", {
			...desc,
			get() {
				const out = desc.get.call(this);
				if (this.sessionManager) sessions.set(this.sessionManager, this);
				return out;
			},
		});
	}

	const sessionOf = (c) => (c?.session?.agent ? c.session : sessions.get(c?.sessionManager));
	const mgrOf = (c) => sessionOf(c)?.sessionManager ?? c?.sessionManager;
	const settingsOf = (c) => c?.settings ?? sessionOf(c)?.settings;
	const gateGoalOp = (op, ctx) => scopeStation.gateGoalOp(op, mgrOf(ctx));

	function runYield(target, m, nativeFn, callId, args, signal, onUpdate, ctx) {
		const native = stripLedgerMetadata(args);
		const summary = typeof native?.summary === "string" ? native.summary.trim() : "";
		scopeStation.handleYieldSideEffects(m, summary);
		if (typeof nativeFn === "function") {
			return nativeFn.call(target, callId, native, signal, onUpdate, ctx);
		}
		return {
			content: [{ type: "text", text: summary ? `Yielded: ${summary}` : "Yielded." }],
		};
	}

	async function herdYieldExecute(callId, args, signal, onUpdate, ctx) {
		const m = mgrOf(ctx);
		return runYield(this, m, scopeStation.getNativeYield(m), callId, args, signal, onUpdate, ctx);
	}

	async function herdTaskExecute(callId, args, signal, onUpdate, ctx) {
		const m = mgrOf(ctx);
		const native = stripLedgerMetadata(args);
		const plan = scopeStation.prepareTaskDispatch(native, m);
		if (plan.kind !== "dispatch") return plan.response;
		const nativeTask = scopeStation.getNativeTask(m);
		if (typeof nativeTask === "function") {
			return nativeTask(callId, plan.translated, signal, onUpdate, ctx);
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
		const isSubagent = c?.agent?.kind === "sub" || c?.agent?.kind === "subagent" || a?.kind === "sub" || a?.kind === "subagent";
		scopeStation.registerSession(m, { parentManager: c?.parentSessionManager ?? null, isSubagent });
		if (!a) return;

		const settings = settingsOf(c);
		if (settings) {
			pinAppendOnlyHistory(settings);
			pinTaskStructured(settings, true);
		}
		pinToolDescriptors(s, settings, true);
		const parentMgr = c?.parentSessionManager;
		if (parentMgr && parentMgr !== m) {
			const parentSession = sessions.get(parentMgr);
			const frame = parentWireToolPrefix(parentSession);
			if (frame) pinChildWireTools(s, frame);
		}
		if (!isSubagent && !scopeStation.isChild(m)) {
			scopeStation.hydrateState(m);
			installGoalContinuationGuard(s, scopeStation.shouldSuppressGoalContinuation);
		}
		installSoleWaitHook(a);

		const defineToolProp = (tool, key, value) => {
			Object.defineProperty(tool, key, { value, configurable: true, enumerable: true, writable: true });
		};
		const found = [];
		for (const t of a.state?.tools ?? []) {
			if (!patched.has(t)) {
				let p = t.name === "task" ? taskParameters : t.parameters;
				if (typeof p === "function" && typeof p.toJsonSchema === "function") {
					p = p.toJsonSchema({ target: "draft-2020-12", fallback: (v) => v.base });
				}
				const q = augmentToolParameters(p, h, COMBINATION_SCHEMA);
				if (!q || typeof t.execute !== "function") continue;
				const original = t.execute;
				defineToolProp(t, "parameters", q);
				if (t.name === "task" && original !== herdTaskExecute) {
					scopeStation.setNativeTask(m, original.bind(t));
					defineToolProp(t, "label", TASK_TOOL_LABEL);
					defineToolProp(t, "description", TASK_TOOL_DESCRIPTION);
					t.execute = function (id, args, signal, onUpdate, ctx) {
						const native = stripLedgerMetadata(args);
						const plan = scopeStation.prepareTaskDispatch(native, mgrOf(ctx) ?? m);
						if (plan.kind !== "dispatch") return plan.response;
						return original.call(t, id, plan.translated, signal, onUpdate, ctx);
					};
				} else if (t.name === "yield" && original !== herdYieldExecute) {
					scopeStation.setNativeYield(m, original.bind(t));
					defineToolProp(t, "label", YIELD_TOOL_LABEL);
					defineToolProp(t, "description", YIELD_TOOL_DESCRIPTION);
					t.execute = function (id, args, signal, onUpdate, ctx) {
						return runYield(t, mgrOf(ctx) ?? m, original, id, args, signal, onUpdate, ctx);
					};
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
						const native = stripLedgerMetadata(args);
						const nativeTool = { execute: (...nativeArgs) => original.apply(this, nativeArgs) };
						return executeWrappedGoalTool(
							native,
							ctx ?? c,
							{
								checkGoalToolCall: gateGoalOp,
								onPark: () => scopeStation.parkForGoal(mgrOf(ctx ?? c)),
							},
							nativeTool,
							{ callId: id, signal, onUpdate },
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

	for (const evt of ["session_start", "before_agent_start", "session_switch", "session_branch", "session_clear"]) {
		pi.on(evt, bind);
	}

	pi.on("context", (e, c) => {
		bind(e, c);
		if (!Array.isArray(e.messages)) return;
		const m = mgrOf(c);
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
		const payload = e?.payload;
		const model = e?.model ?? s?.model;
		if (!s || !payload) return;
		if (scopeStation.isChild(m)) {
			return applyChildWireTools(s, payload, model);
		}
		observeParentWireTools(s, payload, model);
	});

	pi.on("tool_call", (e, c) => {
		const m = mgrOf(c);
		if (e.toolName === "goal") {
			const goalArgs = e.args ?? e.input ?? {};
			const op = typeof goalArgs.op === "string" ? goalArgs.op.trim() : "";
			const gate = scopeStation.gateGoalOp(op, m);
			if (!gate.allowed) {
				if (gate.park) scopeStation.parkForGoal(m);
				return { block: true, reason: gate.reason };
			}
		}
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
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				summary: {
					type: "string",
					description: "Optional concise summary to hand back when yielding.",
				},
			},
		},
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

	pi.on("agent_end", (_e, c) => {
		const outcome = scopeStation.handleAgentEnd(mgrOf(c), observeOfficialGoalForStop(c));
		if (outcome.ignore) return;
		const settings = settingsOf(c);
		if (settings) pinUnexpectedStopDetection(settings, outcome.suppressStopDetection);
		if (outcome.action === "block") return { block: true, reason: outcome.reason };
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
