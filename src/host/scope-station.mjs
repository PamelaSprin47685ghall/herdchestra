// Synchronous Scope & Flight Station (#1 + #2 + #7).
// Pure synchronous methods only (no async/await). Enforces Compute -> Commit -> Dispatch
// so callbacks and tickets never observe half-updated state.

import {
	createScopeLedger,
	registerScope,
	renameScope,
	attachPrefixPointer,
	markScopesDelegated,
	settleDelegatedScopes,
	drainReadyReports,
	workCounts,
	serializeScopeLedger,
	restoreScopeLedger,
} from "../core/scope-ledger.mjs";
import { createFlightState, resumeDispatch, decideStop } from "../core/flight.mjs";
import { planStateRecord, mergePersistedStateRecords } from "../core/state-delta.mjs";
import { composeChildContextMessages, hasCompactionBoundary } from "../core/prefix-pointer.mjs";
import { capturePrefixPointer, createPrefixMaterializer } from "./prefix-store.mjs";
import { composeWorkerReport } from "../core/worker-report.mjs";
import { classifyTaskCall, formatSubscopeMovePrompt } from "../core/task-dispatch.mjs";
import { checkGoalToolCall } from "./goal-adapter.mjs";

export const ENTRY_STATE = "herd-state";
export const ENTRY_REPORT = "herd-report";
export const NESTED_ASYNC_REFUSAL =
	"Nested async dispatch is not allowed inside an async worker scope. Do the needed work directly in the current scope; if background/async work is genuinely needed, message the outer layer directly so it can schedule it via the official task tool.";

const sourceOf = (m) => m?.getSessionId?.() ?? "root";
const branchOf = (m) => (typeof m?.getBranch === "function" ? m.getBranch() ?? [] : []);

export function createScopeStation({ trees } = {}) {
	let scopeLedger = createScopeLedger();
	let flightState = createFlightState();
	let rootManager = null;
	let lastPersistedSnapshot = null;
	let stateSeq = 0;
	let sinceCheckpoint = 0;

	const stateHydrated = new WeakSet();
	const childPrefixes = new WeakMap();
	const pendingReports = [];
	const deliveredReportsByMgr = new WeakMap();
	const parentMessagesByMgr = new WeakMap();
	const syncActiveByMgr = new WeakMap();
	const nativeYieldByMgr = new WeakMap();
	const nativeTaskByMgr = new WeakMap();
	const materializer = createPrefixMaterializer();

	function stateSnapshot() {
		return {
			scopeLedger: serializeScopeLedger(scopeLedger),
			flight: { phase: flightState.phase, wakePending: flightState.wakePending },
		};
	}

	function bindChildSession(parentManager, childManager, parentMessages = [], birthReceipt = "") {
		trees?.bindChild?.(parentManager, childManager);
		const ptr = capturePrefixPointer(parentManager, parentMessages);
		childPrefixes.set(childManager, ptr);
		return { pointer: ptr, birthReceipt };
	}

	function registerSession(manager, { parentManager = null, isSubagent = false } = {}) {
		if (!manager) return;
		if (parentManager && parentManager !== manager && !childPrefixes.has(manager)) {
			bindChildSession(parentManager, manager, parentMessagesByMgr.get(parentManager) ?? []);
		} else if (isSubagent && rootManager && manager !== rootManager && !childPrefixes.has(manager)) {
			bindChildSession(rootManager, manager, parentMessagesByMgr.get(rootManager) ?? []);
		} else if (!isSubagent && !childPrefixes.has(manager) && !rootManager) {
			rootManager = manager;
		}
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

	function isChild(m) {
		return Boolean(m && childPrefixes.has(m));
	}

	function isSyncActive(m) {
		return Boolean(m && syncActiveByMgr.get(m));
	}

	function shouldSuppressGoalContinuation() {
		const counts = workCounts(scopeLedger);
		return counts.running > 0 || counts.ready > 0 || flightState.wakePending === true;
	}

	function gateGoalOp(op, m) {
		const counts = workCounts(scopeLedger);
		return checkGoalToolCall(op, {
			sync: isSyncActive(m),
			runningCount: counts.running,
			readyCount: counts.ready,
		});
	}

	function parkForGoal(m) {
		const counts = workCounts(scopeLedger);
		flightState = decideStop(flightState, {
			completeGoal: true,
			runningCount: counts.running,
			readyCount: counts.ready,
		}).state;
		persistState(m);
	}

	function resolveContextMessages(m, messages) {
		const inherited = m ? childPrefixes.get(m) : null;
		if (m && !inherited) {
			parentMessagesByMgr.set(m, messages);
		}
		let sourceMessages = messages;
		if (inherited) {
			if (hasCompactionBoundary(messages)) {
				childPrefixes.delete(m);
			} else {
				const prefixMessages = materializer.materialize(inherited);
				if (prefixMessages.length > 0) {
					sourceMessages = composeChildContextMessages(prefixMessages, messages);
				}
			}
		}
		return { inherited, sourceMessages };
	}

	function drainDeliveredReports(m, inherited, messageCount) {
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
					const at = messageCount;
					for (const text of pendingReports.splice(0)) {
						list.push({ at, text });
						m?.appendCustomEntry?.(ENTRY_REPORT, { session: sid, at, text });
					}
				}
				reports.push(...list);
			} else if (pendingReports.length > 0) {
				const at = messageCount;
				for (const text of pendingReports.splice(0)) {
					reports.push({ at, text });
				}
			}
		}
		const reportsByIndex = new Map();
		const trailingReports = [];
		for (const r of reports) {
			if (r.at < messageCount) {
				let bucket = reportsByIndex.get(r.at);
				if (!bucket) { bucket = []; reportsByIndex.set(r.at, bucket); }
				bucket.push(r.text);
			} else {
				trailingReports.push(r.text);
			}
		}
		return { reportsByIndex, trailingReports };
	}

	function prepareTaskDispatch(nativeArgs, m) {
		const classified = classifyTaskCall(nativeArgs);
		if (classified.kind === "invalid") {
			return {
				kind: "invalid",
				response: {
					content: [{ type: "text", text: classified.message }],
					isError: true,
					details: { code: classified.code },
				},
			};
		}
		if (classified.async.length === 0) {
			if (m) syncActiveByMgr.set(m, true);
			return {
				kind: "sync-only",
				response: {
					content: [{ type: "text", text: `Sync scope active: ${classified.sync.slug} (${classified.sync.role}).` }],
					details: { sync: classified.sync, async: [] },
				},
			};
		}
		return {
			kind: "dispatch",
			translated: {
				context: nativeArgs.context,
				tasks: classified.async.map((item) => ({
					agent: item.role,
					name: item.slug,
					solutionSpace: item.slug,
					task: item.moveFrom
						? formatSubscopeMovePrompt({ fromSlug: item.moveFrom, toSlug: item.slug, role: item.role, task: item.task })
						: item.task,
				})),
			},
		};
	}

	function planTaskCall(toolCallId, taskArgs, m) {
		if (isChild(m)) {
			return { block: true, reason: NESTED_ASYNC_REFUSAL, trackedAsync: false };
		}
		let trackedAsync = false;
		if (toolCallId) {
			const asyncItems = Array.isArray(taskArgs?.async)
				? taskArgs.async
				: Array.isArray(taskArgs?.tasks)
					? taskArgs.tasks
					: [];
			if (asyncItems.length > 0) {
				let nextLedger = scopeLedger;
				const scopeIds = [];
				const ptr = capturePrefixPointer(m, parentMessagesByMgr.get(m) ?? []);
				for (const item of asyncItems) {
					const label = item?.slug ?? item?.name ?? null;
					const moveFrom = typeof item?.moveFrom === "string" ? item.moveFrom.trim() : "";
					const role = item?.agent ?? "qa";
					const taskText = item?.task ?? taskArgs?.context ?? "task";
					if (moveFrom) {
						const renamed = renameScope(nextLedger, { fromSlug: moveFrom, toSlug: label ?? moveFrom, task: String(taskText), role });
						if (!renamed.ok) return { block: true, reason: renamed.error, trackedAsync: false };
						nextLedger = renamed.ledger;
						scopeIds.push(renamed.scopeId);
					} else {
						const reg = registerScope(nextLedger, { task: String(taskText), name: label, role });
						nextLedger = attachPrefixPointer(reg.ledger, reg.scopeId, ptr);
						scopeIds.push(reg.scopeId);
					}
				}
				// Commit only after every item in the batch succeeds (atomic multi-async).
				// Align with v8: official async TaskTool scopes are immediately delegated;
				// hostAwaitingAsyncWork drives parking and native yield settles completion.
				scopeLedger = markScopesDelegated(nextLedger, scopeIds);
				flightState = resumeDispatch().state;
				persistState(m);
				trackedAsync = true;
			}
			if (m && taskArgs?.sync && typeof taskArgs.sync === "object") {
				const syncItem = taskArgs.sync;
				const hasOverride = "model" in syncItem || "thinking" in syncItem || "effort" in syncItem;
				const hasRequired = typeof syncItem.slug === "string" && syncItem.slug.trim() !== "" && typeof syncItem.task === "string" && syncItem.task.trim() !== "";
				if (!hasOverride && hasRequired) syncActiveByMgr.set(m, true);
			}
		}
		return { block: false, trackedAsync };
	}

	function handleYieldSideEffects(m, summary) {
		if (!m) return;
		syncActiveByMgr.delete(m);
		if (childPrefixes.has(m) && summary) {
			const report = composeWorkerReport({ prose: [summary] });
			if (report) pendingReports.push(report);
		}
	}

	function getCompactPreparation(m, event) {
		const inherited = m ? childPrefixes.get(m) : null;
		if (!inherited) return undefined;
		const prefixMessages = materializer.materialize(inherited);
		if (prefixMessages.length === 0) return undefined;
		if (Array.isArray(event?.preparation?.messagesToSummarize)) {
			return {
				preparation: {
					...event.preparation,
					messagesToSummarize: composeChildContextMessages(prefixMessages, event.preparation.messagesToSummarize),
				},
			};
		}
		if (Array.isArray(event?.messages)) {
			return { messages: composeChildContextMessages(prefixMessages, event.messages) };
		}
		return undefined;
	}

	function retireChildPrefix(m) {
		if (m) childPrefixes.delete(m);
	}

	function shutdownSession(m) {
		if (!m) return;
		childPrefixes.delete(m);
		parentMessagesByMgr.delete(m);
	}

	function handleAgentEnd(m, goalObs) {
		if (isChild(m)) return { ignore: true };
		const counts = workCounts(scopeLedger);
		const sync = isSyncActive(m);
		const decision = decideStop(flightState, {
			readyCount: counts.ready,
			runningCount: counts.running,
			sync,
			goalActive: goalObs.goalActive,
			hostAwaitingAsyncWork: goalObs.hostAwaitingAsyncWork,
		});
		flightState = decision.state;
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
			return { ignore: false, action: "drain", suppressStopDetection: workCounts(scopeLedger).running > 0 };
		}
		if (decision.action === "park") {
			persistState(m);
			return { ignore: false, action: "park", suppressStopDetection: true };
		}
		if (decision.action === "await-host") {
			return { ignore: false, action: "await-host", suppressStopDetection: true };
		}
		if (decision.action === "block") {
			return { ignore: false, action: "block", reason: decision.reason, suppressStopDetection: false };
		}
		if (!goalObs.hostAwaitingAsyncWork && counts.delegated > 0) {
			scopeLedger = settleDelegatedScopes(scopeLedger);
			persistState(m);
		}
		return { ignore: false, action: decision.action, suppressStopDetection: false };
	}

	function isOutsideScope(m) {
		const counts = workCounts(scopeLedger);
		return !isChild(m) && !isSyncActive(m) && counts.running === 0 && counts.delegated === 0 && counts.ready === 0;
	}

	return {
		registerSession,
		bindChildSession,
		hydrateState,
		persistState,
		isChild,
		isSyncActive,
		shouldSuppressGoalContinuation,
		gateGoalOp,
		parkForGoal,
		resolveContextMessages,
		drainDeliveredReports,
		prepareTaskDispatch,
		planTaskCall,
		decideStop(opts = {}) {
			const counts = workCounts(scopeLedger);
			const next = decideStop(flightState, { ...opts, readyCount: counts.ready, runningCount: counts.running });
			flightState = next.state;
			return next;
		},
		handleYieldSideEffects,
		getCompactPreparation,
		retireChildPrefix,
		shutdownSession,
		handleAgentEnd,
		isOutsideScope,
		setNativeYield: (m, fn) => { if (m) nativeYieldByMgr.set(m, fn); },
		getNativeYield: (m) => (m ? nativeYieldByMgr.get(m) ?? null : null),
		setNativeTask: (m, fn) => { if (m) nativeTaskByMgr.set(m, fn); },
		getNativeTask: (m) => (m ? nativeTaskByMgr.get(m) ?? null : null),
		getScopeLedger: () => scopeLedger,
		getFlightState: () => flightState,
	};
}
