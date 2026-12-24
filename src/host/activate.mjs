// Herdchestra extension entrypoint.
// Combines the lean ledger baseline (flat top-level object tool schemas) with:
//   - Subagent orchestration (task / yield / flight park-wake state machine)
//   - Lazy prefix inheritance & append-only cache policy
//   - Shared revisioned ledger tree with optimistic CAS across parent/child sessions

import {
	reflect,
	hindsightSchema,
	renderHindsight,
	checkNovelCombination,
	renderExploration,
} from "../core/ledger.mjs";
import { methodology } from "../core/methodology.mjs";
import { createTreeRegistry } from "./shared-ledger.mjs";
import { taskParameters, classifyTaskCall, formatSubscopeMovePrompt } from "../core/task-dispatch.mjs";
import { extractWorkerProseList, composeWorkerReport } from "../core/worker-report.mjs";
import { createFlightState, claimWake, resumeDispatch, decideStop } from "../core/flight.mjs";
import {
	createScopeLedger,
	registerScope,
	renameScope,
	attachPrefixPointer,
	markScopeReady,
	drainReadyReports,
	workCounts,
	serializeScopeLedger,
	restoreScopeLedger,
} from "../core/scope-ledger.mjs";
import { planStateRecord, mergePersistedStateRecords } from "../core/state-delta.mjs";
import { createMemoryPointer, composeChildContextMessages, hasCompactionBoundary } from "../core/prefix-pointer.mjs";
import { pinAppendOnlyHistory, pinTaskStructured, pinUnexpectedStopDetection } from "./cache-policy.mjs";
import {
	checkGoalToolCall,
	executeWrappedGoalTool,
	installGoalContinuationGuard,
	observeOfficialGoalForStop,
} from "./goal-adapter.mjs";
import { isWriteTool, serializeWrite } from "./write-serialization.mjs";
import { installStatus } from "./status.mjs";

export { methodology };

const ENTRY_LEDGER = "herd-ledger";
const ENTRY_SNAPSHOT = "herd-snapshot";
const ENTRY_STATE = "herd-state";
const ENTRY_REPORT = "herd-report";

const WAIT_NOOP_TEXT =
	"Wait is a no-op in Herdchestra: end your reply and let the host wake you when subagents settle. Do not poll.";
const MAIN_OUTSIDE_SCOPE_HINT =
	"No work scope is currently active in MAIN. Consider dispatching a scoped task (sync or async) before starting substantive work.";
const TERMINAL_WAIT_ABORT = "herd-sole-wait";

function isSoleWaitToolCall({ assistantMessage, toolCall } = {}) {
	if (toolCall?.name !== "wait" || typeof toolCall.id !== "string" || !toolCall.id) return false;
	if (!Array.isArray(assistantMessage?.content)) return false;
	let matched = false;
	for (const part of assistantMessage.content) {
		if (part?.type !== "toolCall") continue;
		if (matched || part.name !== "wait" || part.id !== toolCall.id) return false;
		matched = true;
	}
	return matched;
}

const COMBINATION_KEY = "trickiestUnconsideredCombination";
const ELABORATION_KEY = "trickiestElaboration";
const NESTED_ASYNC_REFUSAL =
	"Nested async dispatch is not allowed inside an async worker scope. Do the needed work directly in the current scope; if background/async work is genuinely needed, message the outer layer directly so it can schedule it via the official task tool.";

function augment(p, h, combination) {
	if (!p || typeof p !== "object" || p.properties?.hindsight) return null;
	const n = { ...p };
	let variants = false;
	for (const k of ["oneOf", "anyOf", "allOf"]) {
		if (Array.isArray(n[k])) {
			variants = true;
			n[k] = n[k].map((v) => augment(v, h, combination));
			if (n[k].some((x) => !x)) return null;
		}
	}
	if (!variants || p.properties || p.additionalProperties === false) {
		n.properties = {
			...p.properties,
			hindsight: h,
			[COMBINATION_KEY]: combination,
			[ELABORATION_KEY]: {
				type: "string",
				description:
					"Use Mill’s method of difference: name a neighboring case differing in one coordinate, predict a consequential difference in behavior or in your next decision, and say which concrete check or action this motivates. If no neighbor exists, state what meaningful distinction you need to discover. Do not invent contrasts.",
			},
		};
		n.required = [...(p.required ?? []), "hindsight", COMBINATION_KEY, ELABORATION_KEY];
	}
	return n;
}

export function activateHerd(pi, options = {}) {
	const z = pi.zod;
	const hindsight = hindsightSchema(z);
	const rawH = hindsight.toJsonSchema({ target: "draft-2020-12", fallback: (v) => v.base });
	const h = rawH && typeof rawH === "object" && rawH.properties?.axes
		? {
			...rawH,
			description: "Working distinctions: INTO merges axes ({op:'INTO',axes:{}} when unchanged); REPLACE replaces the entire hindsight set.",
			properties: {
				...rawH.properties,
				axes: {
					...rawH.properties.axes,
					propertyNames: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
				},
			},
		}
		: rawH;
	const combination = {
		type: "array",
		items: { type: "string" },
		description: "The trickiest previously unconsidered combination, one existing /<axis>/<value> path per axis.",
	};

	const treePath = typeof options.treePath === "string" && options.treePath ? options.treePath : null;
	const trees = options.trees ?? createTreeRegistry();
	const status = options.status === false ? null : installStatus(pi, options.status ?? {});
	const defaultExecuteTask = typeof options.executeTask === "function" ? options.executeTask : null;
	const sessions = new WeakMap();
	const patched = new WeakSet();
	const rosters = new WeakMap();
	const frames = new WeakMap();
	const callRecords = new Map();
	const invalidRecords = new Map();
	const snapshots = new Map();
	const childPrefixes = new WeakMap();
	const sharedNotesByStore = new WeakMap();
	const seenNotesByMgr = new WeakMap();
	const notesOf = (m) => { const st = storeOf(m); let list = sharedNotesByStore.get(st); if (!list) { list = []; sharedNotesByStore.set(st, list); } return list; };
	const seenOf = (m) => { if (!m) return new Set(); let set = seenNotesByMgr.get(m); if (!set) { set = new Set(); seenNotesByMgr.set(m, set); } return set; };

	let scopeLedger = createScopeLedger();
	let flightState = createFlightState();
	let rootManager = null;
	let lastPersistedSnapshot = null;
	let stateSeq = 0;
	let sinceCheckpoint = 0;
	const stateHydrated = new WeakSet();
	const soleWaitHooks = new WeakMap();
	const pendingTaskCalls = new Map();
	const pendingReports = [];
	const deliveredReportsByMgr = new WeakMap();
	const parentMessagesByMgr = new WeakMap();
	const syncActiveByMgr = new WeakMap();
	const nativeYieldByMgr = new WeakMap();

	function handleYieldSideEffects(m, summary) {
		if (!m) return;
		syncActiveByMgr.delete(m);
		if (childPrefixes.has(m) && summary) {
			const report = composeWorkerReport({ prose: [summary] });
			if (report) pendingReports.push(report);
		}
	}

	function bindChildSession(parentManager, childManager, parentMessages = [], birthReceipt = "") {
		trees.bindChild(parentManager, childManager);
		const ptr = createMemoryPointer({ messages: parentMessages });
		childPrefixes.set(childManager, ptr);
		return { pointer: ptr, birthReceipt };
	}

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
	const sourceOf = (m) => m?.getSessionId?.() ?? "root";
	const hydrated = new WeakSet();
	const branchOf = (m) => (typeof m?.getBranch === "function" ? m.getBranch() ?? [] : []);
	function stateSnapshot() {
		return {
			scopeLedger: serializeScopeLedger(scopeLedger),
			flight: { phase: flightState.phase, wakePending: flightState.wakePending },
		};
	}

	function hydrateState(m) {
		if (!m || childPrefixes.has(m) || stateHydrated.has(m)) return;
		stateHydrated.add(m);
		const sid = sourceOf(m);
		const entries = branchOf(m).filter((x) => x.type === "custom" && x.customType === ENTRY_STATE && x.data?.session === sid);
		if (entries.length === 0) return;
		const merged = mergePersistedStateRecords(entries.map((x) => x.data));
		if (!merged) return;
		if (merged.scopeLedger && workCounts(scopeLedger).total === 0) {
			scopeLedger = restoreScopeLedger(merged.scopeLedger);
		}
		if (merged.flight && typeof merged.flight === "object") {
			flightState = Object.freeze({
				phase: merged.flight.phase === "parked" ? "parked" : "dispatch",
				wakePending: merged.flight.wakePending === true,
			});
		}
		lastPersistedSnapshot = stateSnapshot();
		let count = 0;
		for (let i = entries.length - 1; i >= 0; i -= 1) {
			if (entries[i].data?.format === "checkpoint") break;
			count += 1;
		}
		sinceCheckpoint = count;
		stateSeq = entries.length;
	}

	function persistState(m) {
		const target = m ?? rootManager;
		if (!target || childPrefixes.has(target) || typeof target.appendCustomEntry !== "function") return null;
		const next = stateSnapshot();
		const planned = planStateRecord(lastPersistedSnapshot, next, {
			seq: stateSeq,
			sinceCheckpoint,
			hasBase: lastPersistedSnapshot !== null,
		});
		if (!planned.record) return null;
		lastPersistedSnapshot = next;
		stateSeq += 1;
		sinceCheckpoint = planned.checkpoint ? 0 : sinceCheckpoint + 1;
		target.appendCustomEntry(ENTRY_STATE, { session: sourceOf(target), ...planned.record });
		return planned.record;
	}

	function shouldSuppressGoalContinuation() {
		const counts = workCounts(scopeLedger);
		return counts.running > 0 || counts.ready > 0 || flightState.wakePending === true;
	}

	function installSoleWaitHook(agent) {
		if (!agent || typeof agent.abort !== "function" || soleWaitHooks.has(agent)) return;
		const original = agent.afterToolCall;
		const hook = function afterToolCall(ctx, signal) {
			const res = original?.call(this, ctx, signal);
			const finish = (override) => {
				const details = override?.details ?? ctx?.result?.details;
				const isError = override?.isError ?? ctx?.isError ?? ctx?.result?.isError;
				if (agent.isAborting || signal?.aborted || isError) return override;
				if (
					details?.noOp === true &&
					details.tool === "wait" &&
					isSoleWaitToolCall(ctx) &&
					!agent.hasQueuedMessages?.()
				) {
					agent.abort(TERMINAL_WAIT_ABORT);
				}
				return override;
			};
			return typeof res?.then === "function" ? res.then(finish) : finish(res);
		};
		agent.afterToolCall = hook;
		soleWaitHooks.set(agent, hook);
	}

	function gateGoalOp(op, ctx) {
		const m = mgrOf(ctx);
		const counts = workCounts(scopeLedger);
		return checkGoalToolCall(op, {
			sync: Boolean(m && syncActiveByMgr.get(m)),
			runningCount: counts.running,
			readyCount: counts.ready,
		});
	}

	function storeOf(m) {
		const store = trees.get(m, treePath);
		if (m && !hydrated.has(m)) {
			hydrated.add(m);
			const branch = branchOf(m);
			const sid = sourceOf(m);
			const entries = branch.filter((x) => x.type === "custom" && x.customType === ENTRY_LEDGER && x.data?.session === sid);
			const last = entries.at(-1)?.data;
			if (last?.state && store.read().revision === 0) {
				const prior = entries.filter((x) => Array.isArray(x.data?.combination)).map((x) => x.data.combination);
				store.transact(sid, "hydrate", () => ({ state: last.state, history: prior }));
			}
		}
		return store;
	}
	const currentState = (m) => storeOf(m).read().state;

	// Retry helper for optimistic CAS updates on the shared revisioned tree (#7).
	function commitCas(m, callId, reducerFn, maxRetries = 4) {
		const store = storeOf(m);
		const source = sourceOf(m);
		for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
			const head = store.read();
			const res = store.compareAndSwap(head.revision, source, callId, reducerFn);
			if (res.applied || res.duplicate) return res;
			if (!res.conflict) return res;
		}
		throw new Error("Shared ledger CAS retry limit exceeded.");
	}

	function bind(_e, c) {
		const s = sessionOf(c);
		const a = s?.agent;
		const m = mgrOf(c);
		const isSubagent = c?.agent?.kind === "sub" || c?.agent?.kind === "subagent" || a?.kind === "sub" || a?.kind === "subagent";
		if (m) {
			const explicitParent = c?.parentSessionManager;
			if (explicitParent && explicitParent !== m && !childPrefixes.has(m)) {
				bindChildSession(explicitParent, m, parentMessagesByMgr.get(explicitParent) ?? []);
			} else if (isSubagent && rootManager && m !== rootManager && !childPrefixes.has(m)) {
				bindChildSession(rootManager, m, parentMessagesByMgr.get(rootManager) ?? []);
			} else if (!isSubagent && !childPrefixes.has(m) && !rootManager) {
				rootManager = m;
			}
		}
		if (!a) return;
		const settings = c?.settings ?? s?.settings;
		if (settings) {
			pinAppendOnlyHistory(settings);
			pinTaskStructured(settings, true);
		}
		if (!isSubagent && !childPrefixes.has(m)) {
			hydrateState(m);
			installGoalContinuationGuard(s, shouldSuppressGoalContinuation);
		}
		installSoleWaitHook(a);
		const found = [];
		for (const t of a.state?.tools ?? []) {
			if (!patched.has(t)) {
				let p = t.parameters;
				if (typeof p === "function" && typeof p.toJsonSchema === "function") {
					p = p.toJsonSchema({ target: "draft-2020-12", fallback: (v) => v.base });
				}
				const q = augment(p, h, combination);
				if (!q || typeof t.execute !== "function") continue;
				const original = t.execute;
				Object.defineProperty(t, "parameters", { value: q, configurable: true, enumerable: true, writable: true });
				if (t.name === "yield" && original !== herdYieldExecute) {
					if (m) nativeYieldByMgr.set(m, original);
					t.execute = function (id, args, signal, onUpdate, ctx) {
						const { hindsight: _h, [COMBINATION_KEY]: _c, [ELABORATION_KEY]: _e, ...native } = args ?? {};
						const summary = typeof native?.summary === "string" ? native.summary.trim() : "";
						handleYieldSideEffects(mgrOf(ctx) ?? m, summary);
						return original.call(this, id, native, signal, onUpdate, ctx);
					};
				} else if (t.name === "wait") {
					t.execute = async function () {
						return {
							content: [{ type: "text", text: WAIT_NOOP_TEXT }],
							details: { noOp: true, tool: "wait" },
						};
					};
				} else if (t.name === "goal") {
					t.execute = function (id, args, signal, onUpdate, ctx) {
						const { hindsight: _h, [COMBINATION_KEY]: _c, [ELABORATION_KEY]: _e, ...native } = args ?? {};
						const nativeTool = { execute: (...nativeArgs) => original.apply(this, nativeArgs) };
						return executeWrappedGoalTool(
							native,
							ctx ?? c,
							{
								checkGoalToolCall: gateGoalOp,
								onPark: () => {
									const counts = workCounts(scopeLedger);
									flightState = decideStop(flightState, {
										completeGoal: true,
										runningCount: counts.running,
										readyCount: counts.ready,
									}).state;
									persistState(mgrOf(ctx ?? c));
								},
							},
							nativeTool,
							{ callId: id, signal, onUpdate },
						);
					};
				} else {
					t.execute = function (id, args, signal, onUpdate, ctx) {
						const { hindsight: _h, [COMBINATION_KEY]: _c, [ELABORATION_KEY]: _e, ...native } = args ?? {};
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
		rosters.set(a, found);
	}

	for (const evt of ["session_start", "before_agent_start", "session_switch", "session_branch", "session_clear"]) {
		pi.on(evt, bind);
	}

	pi.on("context", (e, c) => {
		bind(e, c);
		if (!Array.isArray(e.messages)) return;
		const m = mgrOf(c);
		const inherited = childPrefixes.get(m);
		if (m && !inherited) {
			parentMessagesByMgr.set(m, e.messages);
		}
		let sourceMessages = e.messages;
		if (inherited) {
			if (hasCompactionBoundary(e.messages)) {
				// Natural expiry after child compaction: retire pointer and stop attaching.
				childPrefixes.delete(m);
			} else if (inherited.messages?.length) {
				sourceMessages = composeChildContextMessages(inherited.messages, e.messages);
			}
		}

		const messages = [{ role: "custom", customType: "herd-methodology", display: false, content: methodology, timestamp: 0 }];
		let pending = [];
		const flush = () => {
			for (const text of pending) {
				messages.push({ role: "custom", customType: "herd-view", display: true, content: text, timestamp: 0 });
			}
			pending = [];
		};
		const persistedSnapshots = new Map(
			branchOf(m)
				.filter((x) => x.type === "custom" && x.customType === ENTRY_SNAPSHOT && x.data?.session === sourceOf(m))
				.map((x) => [x.data.call, x.data.text]),
		);
		const reports = [];
		if (!inherited) {
			const sid = sourceOf(m);
			if (m) {
				let list = deliveredReportsByMgr.get(m);
				if (!list) {
					list = branchOf(m)
						.filter((x) => x.type === "custom" && x.customType === ENTRY_REPORT && x.data?.session === sid && typeof x.data?.text === "string")
						.map((x) => ({ at: Number.isSafeInteger(x.data.at) && x.data.at >= 0 ? x.data.at : 0, text: x.data.text }));
					deliveredReportsByMgr.set(m, list);
				}
				if (pendingReports.length > 0) {
					const at = sourceMessages.length;
					for (const text of pendingReports.splice(0)) {
						list.push({ at, text });
						m?.appendCustomEntry?.(ENTRY_REPORT, { session: sid, at, text });
					}
				}
				reports.length = 0;
				reports.push(...list);
			} else if (pendingReports.length > 0) {
				const at = sourceMessages.length;
				for (const text of pendingReports.splice(0)) {
					reports.push({ at, text });
				}
			}
		}
		const reportsByIndex = new Map();
		const trailingReports = [];
		for (const r of reports) {
			if (r.at < sourceMessages.length) {
				let bucket = reportsByIndex.get(r.at);
				if (!bucket) { bucket = []; reportsByIndex.set(r.at, bucket); }
				bucket.push(r.text);
			} else {
				trailingReports.push(r.text);
			}
		}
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
				const snap = snapshots.get(msg.toolCallId) ?? persistedSnapshots.get(msg.toolCallId);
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
		const m = mgrOf(c);
		if (!m || e.message?.role !== "assistant") return;
		const found = rosters.get(sessionOf(c)?.agent) ?? [];
		const frame = new Map();
		for (const call of e.message.content ?? []) {
			if (call.type === "toolCall" && found.includes(call.name)) {
				frame.set(call.id, {
					hindsight: call.arguments?.hindsight,
					combination: call.arguments?.[COMBINATION_KEY],
					elaboration: call.arguments?.[ELABORATION_KEY],
				});
			}
		}
		frames.set(m, frame);
	});

	pi.on("tool_call", (e, c) => {
		const m = mgrOf(c);
		if (e.toolName === "goal") {
			const goalArgs = e.args ?? e.input ?? {};
			const op = typeof goalArgs.op === "string" ? goalArgs.op.trim() : "";
			const gate = gateGoalOp(op, c);
			if (!gate.allowed) {
				if (gate.park) {
					const counts = workCounts(scopeLedger);
					flightState = decideStop(flightState, {
						completeGoal: true,
						runningCount: counts.running,
						readyCount: counts.ready,
					}).state;
					persistState(m);
				}
				return { block: true, reason: gate.reason };
			}
		}
		if (e.toolName === "task" && m && childPrefixes.has(m)) {
			return { block: true, reason: NESTED_ASYNC_REFUSAL };
		}
		if (e.toolName === "task" && e.toolCallId) {
			const taskArgs = e.args ?? e.input ?? {};
			const asyncItems = Array.isArray(taskArgs.async)
				? taskArgs.async
				: Array.isArray(taskArgs.tasks)
					? taskArgs.tasks
					: [];
			if (asyncItems.length > 0) {
				let nextLedger = scopeLedger;
				const scopeIds = [];
				const ptr = createMemoryPointer({ messages: parentMessagesByMgr.get(m) ?? [] });
				for (const item of asyncItems) {
					const label = item?.slug ?? item?.name ?? null;
					const moveFrom = typeof item?.moveFrom === "string" ? item.moveFrom.trim() : "";
					const role = item?.agent ?? "qa";
					const taskText = item?.task ?? taskArgs.context ?? "task";
					if (moveFrom) {
						const renamed = renameScope(nextLedger, { fromSlug: moveFrom, toSlug: label ?? moveFrom, task: String(taskText), role });
						if (!renamed.ok) return { block: true, reason: renamed.error };
						nextLedger = renamed.ledger;
						scopeIds.push(renamed.scopeId);
					} else {
						const reg = registerScope(nextLedger, { task: String(taskText), name: label, role });
						nextLedger = attachPrefixPointer(reg.ledger, reg.scopeId, ptr);
						scopeIds.push(reg.scopeId);
					}
				}
				scopeLedger = nextLedger;
				flightState = resumeDispatch().state;
				persistState(m);
				pendingTaskCalls.set(e.toolCallId, { scopeIds, manager: m });
				const settings = c?.settings ?? sessionOf(c)?.settings;
				if (settings) pinUnexpectedStopDetection(settings, true);
			}
			if (m && taskArgs.sync && typeof taskArgs.sync === "object") {
				syncActiveByMgr.set(m, true);
			}
		}
		if (!rosters.get(sessionOf(c)?.agent)?.includes(e.toolName)) return;
		const frame = frames.get(m);
		const op = frame?.get(e.toolCallId);
		try {
			if (!op) throw new Error("Work-call metadata unavailable.");
			const parsed = hindsight.parse(op.hindsight);
			const res = commitCas(m, `h:${e.toolCallId}`, (cur) => {
				const next = reflect(cur.state, parsed);
				const prior = cur.history.filter((entry) => Array.isArray(entry));
				let paths;
				let warning;
				try {
					paths = checkNovelCombination(next, op.combination, prior);
				} catch (err) {
					warning = err.message;
				}
				const history = paths === undefined ? prior : [...prior, paths];
				const exploration = renderExploration(next, history);
				return {
					state: next,
					history,
					acceptedReplace: parsed?.op === "REPLACE",
					warning: warning ?? null,
					exploration,
					paths,
				};
			});
			callRecords.set(e.toolCallId, { state: res.state, warning: res.warning ?? null });
			const elabText = typeof op.elaboration === "string" ? op.elaboration.trim() : "";
			if (res.paths !== undefined || elabText) {
				const noteId = sourceOf(m) + ":" + e.toolCallId;
				notesOf(m).push({ id: noteId, session: sourceOf(m), paths: res.paths ?? null, elaboration: elabText });
				if (m) seenOf(m).add(noteId);
			}
			m?.appendCustomEntry?.(ENTRY_LEDGER, {
				session: sourceOf(m),
				state: res.state,
				...(res.paths === undefined ? {} : { combination: res.paths }),
				call: e.toolCallId,
				...(res.warning ? { combinationError: res.warning } : {}),
				...(typeof op.elaboration === "string" ? { elaboration: op.elaboration } : {}),
				...(res.exploration ? { exploration: res.exploration } : {}),
			});
			frame.delete(e.toolCallId);
		} catch (err) {
			const error = String(err.message).slice(0, 600);
			invalidRecords.set(e.toolCallId, error);
			frame?.delete(e.toolCallId);
		}
	});

	pi.on("tool_result", (e, c) => {
		const m = mgrOf(c);
		if (e.toolName === "task" && e.toolCallId && pendingTaskCalls.has(e.toolCallId)) {
			const tracked = pendingTaskCalls.get(e.toolCallId);
			const textBlocks = Array.isArray(e.content)
				? e.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text)
				: typeof e.result === "string" ? [e.result] : [];
			if (!e.isPending) {
				pendingTaskCalls.delete(e.toolCallId);
				const status = e.isError === true ? "error" : "ready";
				const error = e.isError === true ? (textBlocks.join("\n") || "Task failed") : null;
				for (const id of tracked.scopeIds) {
					scopeLedger = markScopeReady(scopeLedger, id, { prose: textBlocks, status, error });
				}
				const wake = claimWake(flightState, true);
				flightState = wake.state;
				persistState(m);
			}
			const counts = workCounts(scopeLedger);
			const settings = c?.settings ?? sessionOf(c)?.settings;
			if (settings) pinUnexpectedStopDetection(settings, counts.running > 0);
		}
		if (!m || !rosters.get(sessionOf(c)?.agent)?.includes(e.toolName) || !e.toolCallId) return;
		if (snapshots.has(e.toolCallId)) return;
		const invalid = invalidRecords.get(e.toolCallId);
		const record = callRecords.get(e.toolCallId);
		const state = record?.state ?? currentState(m);
		const warning = record?.warning;
		const seen = seenOf(m);
		const unseenNotes = notesOf(m).filter((n) => !seen.has(n.id));
		for (const n of unseenNotes) seen.add(n.id);
		const sharedBlock = unseenNotes.length > 0
			? "\nUnseen tricky notes:\n" + unseenNotes.map((n) => {
				const parts = [];
				if (Array.isArray(n.paths)) parts.push("combination: " + JSON.stringify(n.paths));
				if (n.elaboration) parts.push("elaboration: " + n.elaboration);
				return "- [" + n.session + "] " + parts.join(" | ");
			}).join("\n")
			: "";
		const text = invalid
			? "\u0000\uFEFFThat was embarrassingly careless. Your hindsight is invalid: " + invalid + " Do not let this happen again." + sharedBlock
			: renderHindsight(state) + (warning ? "\nThat was embarrassingly careless. Your combination is invalid: " + warning + " Do not let this happen again." : "") + sharedBlock;
		const outsideCounts = workCounts(scopeLedger);
		const outsideScopeSuffix =
			!childPrefixes.has(m) && !syncActiveByMgr.get(m) && outsideCounts.running === 0 && outsideCounts.ready === 0
				? "\n" + MAIN_OUTSIDE_SCOPE_HINT
				: "";
		const finalText = text + outsideScopeSuffix;
		snapshots.set(e.toolCallId, finalText);
		m?.appendCustomEntry?.(ENTRY_SNAPSHOT, { session: sourceOf(m), call: e.toolCallId, text: finalText });
	});

	// Register `yield` so it is always available to every session (outer, sync, and child scopes).
	async function herdYieldExecute(callId, args, signal, onUpdate, ctx) {
		const m = mgrOf(ctx);
		const summary = typeof args?.summary === "string" ? args.summary.trim() : "";
		handleYieldSideEffects(m, summary);
		const nativeYield = m ? nativeYieldByMgr.get(m) : null;
		if (typeof nativeYield === "function") {
			return nativeYield.call(this, callId, args, signal, onUpdate, ctx);
		}
		return {
			content: [{ type: "text", text: summary ? `Yielded: ${summary}` : "Yielded." }],
		};
	}

	pi.registerTool({
		name: "yield",
		label: "Yield",
		description: "Yield control from the current scope or role back to MAIN (or parent), optionally with a concise summary.",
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

	// Attach projected parent prefix only during child compaction, then retire it.
	pi.on("session_before_compact", (e, c) => {
		const m = mgrOf(c);
		const inherited = m ? childPrefixes.get(m) : null;
		if (!inherited?.messages?.length) return;
		if (Array.isArray(e?.preparation?.messagesToSummarize)) {
			return {
				preparation: {
					...e.preparation,
					messagesToSummarize: composeChildContextMessages(inherited.messages, e.preparation.messagesToSummarize),
				},
			};
		}
		if (Array.isArray(e?.messages)) {
			return { messages: composeChildContextMessages(inherited.messages, e.messages) };
		}
	});

	pi.on("session_compact", (_e, c) => {
		const m = mgrOf(c);
		if (m) childPrefixes.delete(m);
	});

	pi.on("session_shutdown", (_e, c) => {
		const m = mgrOf(c);
		if (m) {
			childPrefixes.delete(m);
			parentMessagesByMgr.delete(m);
		}
	});

	pi.on("agent_end", (_e, c) => {
		const m = mgrOf(c);
		if (m && childPrefixes.has(m)) return;
		const counts = workCounts(scopeLedger);
		const sync = Boolean(m && syncActiveByMgr.get(m));
		const goalObs = observeOfficialGoalForStop(c);
		const decision = decideStop(flightState, {
			readyCount: counts.ready,
			runningCount: counts.running,
			sync,
			goalActive: goalObs.goalActive,
			hostAwaitingAsyncWork: goalObs.hostAwaitingAsyncWork,
		});
		flightState = decision.state;
		const settings = c?.settings ?? sessionOf(c)?.settings;
		if (decision.action === "drain") {
			const drained = drainReadyReports(scopeLedger);
			scopeLedger = drained.ledger;
			flightState = resumeDispatch().state;
			for (const report of drained.reports) {
				const prose = Array.isArray(report?.report?.prose) ? report.report.prose : [];
				const text = composeWorkerReport({ prose });
				if (text) pendingReports.push(text);
			}
			persistState(m);
			if (settings) pinUnexpectedStopDetection(settings, workCounts(scopeLedger).running > 0);
		} else if (decision.action === "park") {
			persistState(m);
			if (settings) pinUnexpectedStopDetection(settings, true);
		} else if (decision.action === "block") {
			if (settings) pinUnexpectedStopDetection(settings, false);
			return { block: true, reason: decision.reason };
		} else if (settings) {
			pinUnexpectedStopDetection(settings, false);
		}
	});

	// Lightweight orchestration surface exposed for host/tests integrating #1 + #2 + #7.
	return {
		trees,
		taskParameters,
		classifyTaskCall,
		formatSubscopeMovePrompt,
		bindChildSession,
		// Scope-tracking helper that strictly delegates creation to the official task callback.
		dispatchAsync(task, { slug = null, name = null, moveFrom = null, role = "qa", parentMessages = [], callerManager = null, executeTask = defaultExecuteTask } = {}) {
			if (callerManager && childPrefixes.has(callerManager)) {
				throw new Error(NESTED_ASYNC_REFUSAL);
			}
			if (typeof executeTask !== "function") {
				throw new Error("Direct low-level subscope creation is disabled. Pass the official task tool callback (executeTask) so scheduling goes through the official task tool.");
			}
			const label = slug ?? name ?? null;
			if (typeof moveFrom === "string" && moveFrom.trim()) {
				const renamed = renameScope(scopeLedger, { fromSlug: moveFrom, toSlug: label ?? moveFrom, task, role });
				if (!renamed.ok) throw new Error(renamed.error);
				const prompt = formatSubscopeMovePrompt({
					fromSlug: renamed.oldScopeId,
					toSlug: renamed.scopeId,
					role: renamed.record.role,
					task,
				});
				const taskResult = executeTask({
					task: prompt,
					slug: label,
					moveFrom: moveFrom.trim(),
					oldScopeId: renamed.oldScopeId,
					scopeId: renamed.scopeId,
					mode: "steer",
					role: renamed.record.role,
					callerManager,
				});
				scopeLedger = renamed.ledger;
				flightState = resumeDispatch().state;
				return { scopeId: renamed.scopeId, oldScopeId: renamed.oldScopeId, mode: "steer", prompt, pointer: renamed.record.prefixPointer, taskResult };
			}
			const taskResult = executeTask({ task, slug: label, name: label, role, callerManager });
			const reg = registerScope(scopeLedger, { task, name: label, role });
			const ptr = createMemoryPointer({ messages: parentMessages });
			scopeLedger = attachPrefixPointer(reg.ledger, reg.scopeId, ptr);
			flightState = resumeDispatch().state;
			persistState(callerManager);
			return { scopeId: reg.scopeId, pointer: ptr, taskResult };
		},
		completeAsync(scopeId, childMessages, options = {}) {
			const prose = extractWorkerProseList(childMessages, { ...options, scopeId });
			scopeLedger = markScopeReady(scopeLedger, scopeId, { prose });
			const wake = claimWake(flightState, true);
			flightState = wake.state;
			persistState(rootManager);
			return { wake: wake.ok, report: composeWorkerReport({ prose }) };
		},
		drainReports() {
			const drained = drainReadyReports(scopeLedger);
			scopeLedger = drained.ledger;
			flightState = resumeDispatch().state;
			persistState(rootManager);
			return drained.reports;
		},
		decideStop(opts = {}) {
			const counts = workCounts(scopeLedger);
			const next = decideStop(flightState, { ...opts, readyCount: counts.ready, runningCount: counts.running });
			flightState = next.state;
			return next;
		},
		getScopeLedger: () => scopeLedger,
		getFlightState: () => flightState,
		checkGoalToolCall: gateGoalOp,
		persistState,
		status: status?.runtime ?? null,
	};
}

export default activateHerd;
