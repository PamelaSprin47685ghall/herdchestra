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
} from "../core/scope-ledger.mjs";
import { createMemoryPointer, composeChildContextMessages, hasCompactionBoundary } from "../core/prefix-pointer.mjs";
import { pinAppendOnlyHistory, pinTaskStructured, pinUnexpectedStopDetection } from "./cache-policy.mjs";

export { methodology };

const J = "herd-ledger-d-v1";
const V = "herd-ledger-d-snapshot-v1";
const E = "herd-ledger-d-invalid-hindsight-v1";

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
	const h = hindsight.toJsonSchema({ target: "draft-2020-12", fallback: (v) => v.base });
	const combination = {
		type: "array",
		items: { type: "string" },
		description: "The trickiest previously unconsidered combination, one existing /<axis>/<value> path per axis.",
	};

	const treePath = typeof options.treePath === "string" && options.treePath ? options.treePath : null;
	const trees = options.trees ?? createTreeRegistry();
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
	const pendingTaskCalls = new Map();
	const pendingReports = [];
	const parentMessagesByMgr = new WeakMap();
	const syncActiveByMgr = new WeakMap();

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
	function storeOf(m) {
		const store = trees.get(m, treePath);
		if (m && !hydrated.has(m)) {
			hydrated.add(m);
			const branch = branchOf(m);
			const sid = sourceOf(m);
			const entries = branch.filter((x) => x.type === "custom" && x.customType === J && x.data?.session === sid);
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
				t.execute = function (id, args, ...rest) {
					const { hindsight: _h, [COMBINATION_KEY]: _c, [ELABORATION_KEY]: _e, ...native } = args ?? {};
					return original.call(this, id, native, ...rest);
				};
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

		const messages = [{ role: "custom", customType: "ledger-v10-methodology", display: false, content: methodology, timestamp: 0 }];
		if (!inherited && pendingReports.length > 0) {
			while (pendingReports.length > 0) {
				messages.push({ role: "custom", customType: "herd-worker-report", display: true, content: pendingReports.shift(), timestamp: 0 });
			}
		}
		let pending = [];
		const flush = () => {
			for (const text of pending) {
				messages.push({ role: "custom", customType: "ledger-v10-view", display: true, content: text, timestamp: 0 });
			}
			pending = [];
		};
		const persistedSnapshots = new Map(
			branchOf(m)
				.filter((x) => x.type === "custom" && x.customType === V && x.data?.session === sourceOf(m))
				.map((x) => [x.data.call, x.data.text]),
		);
		for (const msg of sourceMessages) {
			if (msg.role !== "toolResult") flush();
			messages.push(msg);
			if (msg.role === "toolResult") {
				const snap = snapshots.get(msg.toolCallId) ?? persistedSnapshots.get(msg.toolCallId);
				if (snap !== undefined) pending.push(snap);
			}
		}
		flush();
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
			m?.appendCustomEntry?.(J, {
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
			m?.appendCustomEntry?.(E, { session: sourceOf(m), call: e.toolCallId, error });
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
		snapshots.set(e.toolCallId, text);
		m?.appendCustomEntry?.(V, { session: sourceOf(m), call: e.toolCallId, text });
	});

	// Register `yield` so it is always available to every session (outer, sync, and child scopes).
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
		async execute(_callId, args, _signal, _update, ctx) {
			const m = mgrOf(ctx);
			const summary = typeof args?.summary === "string" ? args.summary.trim() : "";
			if (m) {
				syncActiveByMgr.delete(m);
				if (childPrefixes.has(m) && summary) {
					const report = composeWorkerReport({ prose: [summary] });
					if (report) pendingReports.push(report);
				}
			}
			return {
				content: [{ type: "text", text: summary ? `Yielded: ${summary}` : "Yielded." }],
			};
		},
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
		const decision = decideStop(flightState, { readyCount: counts.ready, runningCount: counts.running, sync });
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
			if (settings) pinUnexpectedStopDetection(settings, workCounts(scopeLedger).running > 0);
		} else if (decision.action === "park") {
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
			return { scopeId: reg.scopeId, pointer: ptr, taskResult };
		},
		completeAsync(scopeId, childMessages, options = {}) {
			const prose = extractWorkerProseList(childMessages, { ...options, scopeId });
			scopeLedger = markScopeReady(scopeLedger, scopeId, { prose });
			const wake = claimWake(flightState, true);
			flightState = wake.state;
			return { wake: wake.ok, report: composeWorkerReport({ prose }) };
		},
		drainReports() {
			const drained = drainReadyReports(scopeLedger);
			scopeLedger = drained.ledger;
			flightState = resumeDispatch().state;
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
	};
}

export default activateHerd;
