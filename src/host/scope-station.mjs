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
import { hasCompactionBoundary, composeChildContextMessages, startsWithPrefix } from "../core/prefix-pointer.mjs";
import { composeWorkerReport } from "../core/worker-report.mjs";
import { classifyTaskCall, formatSubscopeMovePrompt } from "../core/task-dispatch.mjs";
import { planStateRecord, mergePersistedStateRecords } from "../core/state-delta.mjs";
import {
	HERD_PRIVILEGED_TOOLS,
	HERD_REVIEW_PROMPT,
	HERD_REVIEW_PLUS_PROMPT,
	HERD_REVIEW_PLUS_PLUS_PROMPT,
	HERD_REVIEW_COMPRESS_PROMPT,
	isEditSemanticCall,
	defaultHerdMode,
	normalizeHerdMode,
	toggleHerdMode,
	formatHerdSubscopeInitPrompt,
} from "../core/herd-mode.mjs";
import { capturePrefixPointer, createPrefixMaterializer } from "./prefix-store.mjs";
import { checkGoalToolCall, extractCompletedDelegatedScopeIds } from "./goal-adapter.mjs";
import { stripLedgerMetadata } from "./tool-augmentation.mjs";
import { sidecarLedgerPath } from "./shared-ledger.mjs";
import { parentSessionFileOf, sessionFileOf } from "./process-registry.mjs";
import { normalizeRole } from "../core/roles.mjs";
import { classifyOnErrorCall, buildOnErrorTaskDispatch } from "../core/on-error.mjs";

export const ENTRY_STATE = "herd-state";
export const ENTRY_REPORT = "herd-report";
export const NESTED_ASYNC_REFUSAL =
	"Nested async dispatch is not allowed inside an async worker scope. Do the needed work directly in the current scope; if background/async work is genuinely needed, message the outer layer directly so it can schedule it via the official task tool.";

function findSubscopeTag(value, depth = 0) {
	if (depth > 8) return null;
	if (typeof value === "string") {
		const matches = [...value.matchAll(/<herd-subscope slug="([^"]+)" role="([^"]+)" origin="([^"]+)"/g)];
		const match = matches[matches.length - 1];
		return match ? { slug: match[1], role: match[2], origin: match[3] } : null;
	}
	if (Array.isArray(value)) {
		for (let i = value.length - 1; i >= 0; i -= 1) {
			const found = findSubscopeTag(value[i], depth + 1);
			if (found) return found;
		}
		return null;
	}
	if (value && typeof value === "object") {
		const keys = Object.keys(value);
		for (let i = keys.length - 1; i >= 0; i -= 1) {
			const found = findSubscopeTag(value[keys[i]], depth + 1);
			if (found) return found;
		}
	}
	return null;
}

const sourceOf = (m) => m?.getSessionId?.() ?? "root";
const branchOf = (m) => (typeof m?.getBranch === "function" ? m.getBranch() ?? [] : []);

export function createScopeStation({
	initialMode = defaultHerdMode(),
	trees,
	treePath = null,
	registry = null,
	parseSessionContent,
	buildSessionContext,
} = {}) {
	let scopeLedger = createScopeLedger();
	let flightState = createFlightState();
	let herdMode = normalizeHerdMode(initialMode);
	let rootManager = null;
	let lastPersistedSnapshot = null;
	let stateSeq = 0;
	let sinceCheckpoint = 0;

	const stateHydrated = new WeakSet();
	const childManagers = new WeakSet();
	const childPrefixes = new WeakMap();
	const retiredChildPrefixes = new WeakSet();
	const pendingReports = [];
	const deliveredReportsByMgr = new WeakMap();
	const parentMessagesByMgr = new WeakMap();
	const syncActiveByMgr = new WeakMap();
	const syncMetaByMgr = new WeakMap();
	const childMetaByMgr = new WeakMap();
	const errorWaiters = new Map();
	const reviewStateByMgr = new WeakMap();
	const materializer = createPrefixMaterializer({ parseSessionContent, buildSessionContext });

	function stateSnapshot(m = null) {
		const target = m ?? rootManager;
		const rev = target ? reviewStateByMgr.get(target) : null;
		return {
			scopeLedger: serializeScopeLedger(scopeLedger),
			flight: { phase: flightState.phase, wakePending: flightState.wakePending },
			syncActive: Boolean(target && syncActiveByMgr.get(target)),
			herdMode: { vibe: herdMode.vibe, review: herdMode.review },
			syncMeta: target ? (syncMetaByMgr.get(target) ?? null) : null,
			reviewMasks: rev?.masks ? rev.masks.map((x) => ({ ...x })) : [],
			reviewPhase: rev?.phase ?? "working",
			editedSinceYield: Boolean(rev?.editedSinceYield),
		};
	}

	function resolveTreePathFor(parentManager, childManager = null) {
		if (typeof treePath === "string" && treePath) return treePath;
		const fromParent = sessionFileOf(parentManager);
		if (fromParent) return sidecarLedgerPath(fromParent);
		const fromChildHeader = parentSessionFileOf(childManager);
		if (fromChildHeader) return sidecarLedgerPath(fromChildHeader);
		return null;
	}

	function bindChildSession(parentManager, childManager, parentMessages = [], birthReceipt = "") {
		const resolvedPath = resolveTreePathFor(parentManager, childManager);
		trees?.bindChild?.(parentManager, childManager, resolvedPath);
		childManagers.add(childManager);
		const ptr = capturePrefixPointer(parentManager, parentMessages);
		childPrefixes.set(childManager, ptr);
		return { pointer: ptr, birthReceipt };
	}

	function registerSession(manager, { parentManager = null, isSubagent = false, session = null } = {}) {
		if (!manager) return { parentSession: null, parentEntry: null };
		const parentFile = parentSessionFileOf(manager);
		const parentEntry = parentFile && registry?.sessionsByFile ? registry.sessionsByFile.get(parentFile) ?? null : null;
		const resolvedParentMgr =
			parentManager ??
			parentEntry?.manager ??
			(isSubagent && rootManager && manager !== rootManager ? rootManager : null);

		if (resolvedParentMgr && resolvedParentMgr !== manager) {
			childManagers.add(manager);
			if (!childPrefixes.has(manager) && !retiredChildPrefixes.has(manager)) {
				const parentMsgs = parentMessagesByMgr.get(resolvedParentMgr) ?? parentEntry?.messages ?? null;
				bindChildSession(resolvedParentMgr, manager, parentMsgs);
			}
			const parentSession = parentEntry?.session ?? registry?.sessions?.get(resolvedParentMgr) ?? null;
			return { parentSession, parentEntry };
		}

		if (isSubagent || parentFile) {
			childManagers.add(manager);
			if (parentFile && !childPrefixes.has(manager) && !retiredChildPrefixes.has(manager)) {
				const syntheticParent = { getSessionFile: () => parentFile };
				const ptr = capturePrefixPointer(syntheticParent, []);
				if (ptr.kind === "disk") childPrefixes.set(manager, ptr);
			}
			const sidecar = treePath ?? sidecarLedgerPath(parentFile);
			if (sidecar) trees?.get?.(manager, sidecar);
			return { parentSession: parentEntry?.session ?? null, parentEntry };
		}

		if (!childManagers.has(manager) && !rootManager) {
			rootManager = manager;
		}
		const ownFile = sessionFileOf(manager);
		if (ownFile && registry?.sessionsByFile) {
			const existing = registry.sessionsByFile.get(ownFile) ?? {};
			const promptCacheKey =
				(typeof session?.agent?.promptCacheKey === "string" && session.agent.promptCacheKey.trim()) ||
				(typeof session?.promptCacheKey === "string" && session.promptCacheKey.trim()) ||
				existing.promptCacheKey ||
				null;
			registry.sessionsByFile.set(ownFile, {
				...existing,
				manager,
				session: session ?? existing.session ?? null,
				promptCacheKey,
				herdMode,
				treePath: treePath ?? sidecarLedgerPath(ownFile),
			});
		}
		return { parentSession: null, parentEntry: null };
	}

	function hydrateState(m) {
		if (!m || isChild(m) || stateHydrated.has(m)) return;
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
		if (merged.syncActive === true) {
			syncActiveByMgr.set(m, true);
		} else {
			syncActiveByMgr.delete(m);
		}
		if (merged.herdMode && typeof merged.herdMode === "object") {
			herdMode = normalizeHerdMode(merged.herdMode);
		}
		if (merged.syncMeta && typeof merged.syncMeta === "object") {
			syncMetaByMgr.set(m, merged.syncMeta);
		}
		if (Array.isArray(merged.reviewMasks)) {
			reviewStateByMgr.set(m, {
				phase:
					merged.reviewPhase === "reviewing" || merged.reviewPhase === "compressing"
						? merged.reviewPhase
						: merged.reviewMasks.length > 0
							? "done"
							: "working",
				masks: merged.reviewMasks.map((x) => ({ ...x })),
				editedSinceYield: merged.editedSinceYield === true,
			});
		}
		lastPersistedSnapshot = stateSnapshot(m);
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
		if (!target || isChild(target) || typeof target.appendCustomEntry !== "function") return null;
		const next = stateSnapshot(target);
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
		return Boolean(m && (childManagers.has(m) || childPrefixes.has(m) || Boolean(parentSessionFileOf(m))));
	}

	function isSyncActive(m) {
		return Boolean(m && syncActiveByMgr.get(m));
	}

	function getHerdMode(m = null) {
		if (m && isChild(m)) {
			const parentFile = parentSessionFileOf(m);
			const parentEntry = parentFile && registry?.sessionsByFile ? registry.sessionsByFile.get(parentFile) : null;
			if (parentEntry?.herdMode) return normalizeHerdMode(parentEntry.herdMode);
		}
		return herdMode;
	}

	function isHerdVibe(m = null) {
		return getHerdMode(m).vibe === true;
	}

	function getHerdReviewMode(m = null) {
		return getHerdMode(m).review;
	}

	function isHerdReview(m = null) {
		return getHerdMode(m).review !== "off";
	}

	function setHerdModeFlag(m, flag, value = undefined) {
		herdMode = toggleHerdMode(herdMode, flag, value);
		const target = m ?? rootManager;
		const ownFile = sessionFileOf(target);
		if (ownFile && registry?.sessionsByFile) {
			const existing = registry.sessionsByFile.get(ownFile) ?? {};
			registry.sessionsByFile.set(ownFile, { ...existing, herdMode });
		}
		persistState(target);
		return herdMode;
	}

	function setChildMeta(m, meta) {
		if (m && meta && typeof meta === "object") {
			childMetaByMgr.set(m, { ...(childMetaByMgr.get(m) ?? {}), ...meta });
		}
	}

	function detachErrorWaiter(waiter) {
		if (waiter?.signal && waiter.onAbort && typeof waiter.signal.removeEventListener === "function") {
			waiter.signal.removeEventListener("abort", waiter.onAbort);
		}
	}

	function observeChildContext(m, messages) {
		if (!m || !isChild(m) || childMetaByMgr.has(m)) return false;
		const tag = findSubscopeTag(messages);
		if (!tag) return false;
		childMetaByMgr.set(m, { slug: tag.slug, role: normalizeRole(tag.role, "error"), origin: tag.origin });
		return true;
	}

	function prepareErrorDispatch(nativeArgs, m) {
		const classified = classifyOnErrorCall(stripLedgerMetadata(nativeArgs ?? {}));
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
		const requested = classified.slug || `error-${scopeLedger.seq}`;
		const ptr = capturePrefixPointer(m, parentMessagesByMgr.get(m) ?? []);
		const reg = registerScope(scopeLedger, { task: classified.task, name: requested, role: "error" });
		scopeLedger = attachPrefixPointer(reg.ledger, reg.scopeId, ptr);
		scopeLedger = markScopesDelegated(scopeLedger, [reg.scopeId]);
		flightState = resumeDispatch().state;
		persistState(m);
		return {
			kind: "dispatch",
			slug: reg.scopeId,
			scopeId: reg.scopeId,
			translated: buildOnErrorTaskDispatch({ slug: reg.scopeId, context: classified.context, task: classified.task }),
		};
	}

	function waitForErrorScope(slug, { signal = null, manager = null } = {}) {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(new Error("onError aborted."));
				return;
			}
			const waiter = { slug, manager, resolve, reject, signal, onAbort: null };
			if (signal && typeof signal.addEventListener === "function") {
				waiter.onAbort = () => {
					if (errorWaiters.get(slug) !== waiter) return;
					errorWaiters.delete(slug);
					detachErrorWaiter(waiter);
					const next = settleDelegatedScopes(scopeLedger, [slug]);
					if (next !== scopeLedger) {
						scopeLedger = next;
						persistState(manager);
					}
					reject(new Error("onError aborted."));
				};
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			errorWaiters.set(slug, waiter);
		});
	}

	function cancelErrorScope(slug, message = "onError failed.") {
		const waiter = errorWaiters.get(slug);
		if (waiter) {
			errorWaiters.delete(slug);
			detachErrorWaiter(waiter);
		}
		const next = settleDelegatedScopes(scopeLedger, [slug]);
		if (next !== scopeLedger) {
			scopeLedger = next;
			persistState(waiter?.manager ?? null);
		}
		if (waiter) waiter.reject(new Error(message));
		return Boolean(waiter);
	}

	function resolveErrorScopeByChild(m, summary, nativeArgs = null) {
		const meta = m ? childMetaByMgr.get(m) : null;
		if (!meta || meta.role !== "error") return false;
		const slug = meta.slug;
		const waiter = slug ? errorWaiters.get(slug) : null;
		if (slug) {
			const next = settleDelegatedScopes(scopeLedger, [slug]);
			if (next !== scopeLedger) {
				scopeLedger = next;
				persistState(waiter?.manager ?? null);
			}
		}
		if (!waiter) return true;
		errorWaiters.delete(slug);
		detachErrorWaiter(waiter);
		const errorText = typeof nativeArgs?.error === "string" && nativeArgs.error.trim() ? nativeArgs.error.trim() : "";
		const text = (typeof summary === "string" && summary.trim()) || errorText || "(ERROR scope returned no report.)";
		const result = {
			content: [{ type: "text", text }],
			details: { status: errorText ? "error" : "success", errorScope: true, slug },
		};
		if (errorText) result.isError = true;
		waiter.resolve(result);
		return true;
	}

	function getScopeMeta(m) {
		if (!m) return { slug: null, role: null, origin: null };
		if (isChild(m)) {
			const meta = childMetaByMgr.get(m);
			return {
				slug: meta?.slug ?? null,
				role: meta?.role ?? null,
				origin: meta?.origin ?? "async",
			};
		}
		const syncMeta = syncMetaByMgr.get(m);
		if (isSyncActive(m) && syncMeta) {
			return { slug: syncMeta.slug ?? null, role: syncMeta.role ?? null, origin: "sync" };
		}
		return { slug: null, role: null, origin: "main" };
	}

	function gateToolExecution(m, toolName, { programmatic = false } = {}) {
		if (!isHerdVibe(m)) return { block: false };
		if (!isChild(m)) {
			if (HERD_PRIVILEGED_TOOLS.has(toolName)) {
				return {
					block: true,
					reason: `Tool "${toolName}" is disabled in MAIN while /herd vibe is on. Dispatch a sub-scope via task() instead.`,
				};
			}
			return { block: false };
		}
		// Sub-scopes: no role differentiation (scout, qa, devops, side share identical access via eval).
		if (HERD_PRIVILEGED_TOOLS.has(toolName) && !programmatic) {
			return {
				block: true,
				reason: `Tool "${toolName}" must be called inside eval (e.g. await tool.${toolName}(...)) while /herd vibe is on.`,
			};
		}
		return { block: false };
	}

	function recordEditActivity(m, toolName, args = {}) {
		if (!m || !isEditSemanticCall(toolName, args)) return false;
		const cur = reviewStateByMgr.get(m) ?? { phase: "working", masks: [], editedSinceYield: false };
		if (cur.editedSinceYield) return true;
		reviewStateByMgr.set(m, { ...cur, editedSinceYield: true });
		if (!isChild(m) && isSyncActive(m)) persistState(m);
		return true;
	}

	function interceptYieldForReview(m, yieldCallId = null, { isWorker = false } = {}) {
		const reviewMode = getHerdReviewMode(m);
		if (!m || reviewMode === "off") return { intercept: false };
		const worker = isWorker || isChild(m);
		if (!worker && !isSyncActive(m)) return { intercept: false };
		const meta = worker ? childMetaByMgr.get(m) : syncMetaByMgr.get(m);
		const role = typeof meta?.role === "string" ? meta.role.trim().toLowerCase() : null;
		if (role !== "devops") return { intercept: false };
		const cur = reviewStateByMgr.get(m) ?? { phase: "working", masks: [], editedSinceYield: false };
		if (cur.phase === "reviewing") {
			if ((reviewMode === "plus" || reviewMode === "plusplus") && cur.editedSinceYield) {
				const mask = {
					yieldCallId: yieldCallId ?? null,
					taskCallId: worker ? null : (meta?.taskCallId ?? null),
					anchorMode: worker ? "async" : "sync",
					reviewPrompt: reviewMode === "plusplus" ? HERD_REVIEW_PLUS_PLUS_PROMPT : HERD_REVIEW_PLUS_PROMPT,
				};
				const next = { phase: "reviewing", masks: [...cur.masks, mask], editedSinceYield: false };
				reviewStateByMgr.set(m, next);
				if (!worker) persistState(m);
				return { intercept: true, reason: "dirty-review", mask };
			}
			if (reviewMode === "plusplus") {
				const mask = {
					yieldCallId: yieldCallId ?? null,
					taskCallId: worker ? null : (meta?.taskCallId ?? null),
					anchorMode: worker ? "async" : "sync",
					reviewPrompt: HERD_REVIEW_COMPRESS_PROMPT,
				};
				const next = { phase: "compressing", masks: [...cur.masks, mask], editedSinceYield: false };
				reviewStateByMgr.set(m, next);
				if (!worker) persistState(m);
				return { intercept: true, reason: "compress-gate", mask };
			}
			const next = { phase: "done", masks: cur.masks, editedSinceYield: false };
			reviewStateByMgr.set(m, next);
			if (!worker) persistState(m);
			return { intercept: false };
		}
		if (cur.phase === "compressing") {
			if ((reviewMode === "plus" || reviewMode === "plusplus") && cur.editedSinceYield) {
				const mask = {
					yieldCallId: yieldCallId ?? null,
					taskCallId: worker ? null : (meta?.taskCallId ?? null),
					anchorMode: worker ? "async" : "sync",
					reviewPrompt: reviewMode === "plusplus" ? HERD_REVIEW_PLUS_PLUS_PROMPT : HERD_REVIEW_PLUS_PROMPT,
				};
				const next = { phase: "reviewing", masks: [...cur.masks, mask], editedSinceYield: false };
				reviewStateByMgr.set(m, next);
				if (!worker) persistState(m);
				return { intercept: true, reason: "dirty-review", mask };
			}
			const next = { phase: "done", masks: cur.masks, editedSinceYield: false };
			reviewStateByMgr.set(m, next);
			if (!worker) persistState(m);
			return { intercept: false };
		}
		const mask = {
			yieldCallId: yieldCallId ?? null,
			taskCallId: worker ? null : (meta?.taskCallId ?? null),
			anchorMode: worker ? "async" : "sync",
			reviewPrompt:
				reviewMode === "plusplus"
					? HERD_REVIEW_PLUS_PLUS_PROMPT
					: reviewMode === "plus"
						? HERD_REVIEW_PLUS_PROMPT
						: HERD_REVIEW_PROMPT,
		};
		const next = { phase: "reviewing", masks: [...cur.masks, mask], editedSinceYield: false };
		reviewStateByMgr.set(m, next);
		if (!worker) persistState(m);
		return { intercept: true, reason: "first-yield", mask };
	}

	function getPermanentReviewMasks(m) {
		return m ? (reviewStateByMgr.get(m)?.masks ?? []) : [];
	}

	function shouldSuppressGoalContinuation(session = null) {
		const counts = workCounts(scopeLedger);
		const hostClearedWakeSources = session != null && session.wakeSources === null;
		return (
			counts.running > 0 ||
			(!hostClearedWakeSources && counts.delegated > 0) ||
			counts.ready > 0 ||
			flightState.wakePending === true ||
			session?.wakeSources != null
		);
	}

	function gateGoalOp(op, m, session = null) {
		const hostAwaitingAsyncWork = session?.wakeSources != null;
		const hostClearedWakeSources = session != null && session.wakeSources === null;
		let counts = workCounts(scopeLedger);
		if (op === "complete" && !isChild(m)) {
			const completedIds = extractCompletedDelegatedScopeIds(branchOf(m));
			if (completedIds.length > 0) {
				const next = settleDelegatedScopes(scopeLedger, completedIds);
				if (next !== scopeLedger) {
					scopeLedger = next;
					persistState(m);
				}
			}
			counts = workCounts(scopeLedger);
		}
		if (
			op === "complete" &&
			!isSyncActive(m) &&
			hostClearedWakeSources &&
			counts.running === 0 &&
			counts.ready === 0 &&
			counts.delegated > 0
		) {
			scopeLedger = settleDelegatedScopes(scopeLedger);
			persistState(m);
			counts = workCounts(scopeLedger);
		}
		return checkGoalToolCall(op, {
			sync: isSyncActive(m),
			child: isChild(m),
			runningCount: counts.running,
			delegatedCount: counts.delegated,
			readyCount: counts.ready,
			hostAwaitingAsyncWork,
		});
	}

	function parkForGoal(m, session = null) {
		const counts = workCounts(scopeLedger);
		const hostClearedWakeSources = session != null && session.wakeSources === null;
		flightState = decideStop(flightState, {
			completeGoal: true,
			runningCount: counts.running + (hostClearedWakeSources ? 0 : counts.delegated),
			readyCount: counts.ready,
			hostAwaitingAsyncWork: session?.wakeSources != null,
		}).state;
		persistState(m);
	}

	function settleCompletedDelegatedFromMessages(m, messages) {
		if (isChild(m) || workCounts(scopeLedger).delegated === 0) return [];
		const completedIds = extractCompletedDelegatedScopeIds(messages);
		if (completedIds.length === 0) return [];
		const next = settleDelegatedScopes(scopeLedger, completedIds);
		if (next === scopeLedger) return [];
		scopeLedger = next;
		persistState(m);
		return completedIds;
	}

	function settleDelegatedByIds(m, ids) {
		if (!m || isChild(m)) return [];
		if (!Array.isArray(ids) || ids.length === 0) return [];
		const next = settleDelegatedScopes(scopeLedger, ids);
		if (next === scopeLedger) return [];
		scopeLedger = next;
		persistState(m);
		return ids;
	}

	function resolveContextMessages(m, messages) {
		if (m && isChild(m) && !childMetaByMgr.has(m)) observeChildContext(m, messages);
		const inherited = m ? childPrefixes.get(m) : null;
		if (m && !inherited && !isChild(m)) {
			parentMessagesByMgr.set(m, messages);
			const ownFile = sessionFileOf(m);
			if (ownFile && registry?.sessionsByFile) {
				const existing = registry.sessionsByFile.get(ownFile) ?? { manager: m };
				registry.sessionsByFile.set(ownFile, { ...existing, manager: m, messages });
			}
		}
		let sourceMessages = messages;
		if (inherited) {
			const prefixMessages = materializer.materialize(inherited);
			if (prefixMessages.length > 0 && startsWithPrefix(messages, prefixMessages)) {
				sourceMessages = messages;
			} else if (hasCompactionBoundary(messages)) {
				childPrefixes.delete(m);
				retiredChildPrefixes.add(m);
			} else if (prefixMessages.length > 0) {
				sourceMessages = composeChildContextMessages(prefixMessages, messages);
			}
		}
		if (m) parentMessagesByMgr.set(m, sourceMessages);
		return { inherited, sourceMessages };
	}

	function drainDeliveredReports(m, inherited, messageCount) {
		const reports = [];
		if (!inherited && !isChild(m)) {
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
		if (isChild(m)) {
			return {
				kind: "invalid",
				response: {
					content: [{ type: "text", text: NESTED_ASYNC_REFUSAL }],
					isError: true,
					details: { code: "NESTED_ASYNC_FORBIDDEN" },
				},
			};
		}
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
		if (isHerdVibe(m)) {
			const promoted = [{ ...classified.sync, origin: "sync-promoted" }, ...classified.async.map((item) => ({ ...item, origin: "async" }))];
			return {
				kind: "dispatch",
				translated: {
					context: nativeArgs.context,
					wake: "all",
					tasks: promoted.map((item) => ({
						agent: "task",
						name: item.slug,
						solutionSpace: item.solutionSpace ?? "standard",
						outputSchema: {},
						task: formatHerdSubscopeInitPrompt({
							slug: item.slug,
							role: item.role,
							origin: item.origin,
							task: item.moveFrom
								? formatSubscopeMovePrompt({ fromSlug: item.moveFrom, toSlug: item.slug, role: item.role, task: item.task })
								: item.task,
						}),
					})),
				},
			};
		}
		if (classified.async.length === 0) {
			if (m) {
				syncActiveByMgr.set(m, true);
				const existingMeta = syncMetaByMgr.get(m);
				if (!existingMeta || existingMeta.slug !== classified.sync.slug) {
					syncMetaByMgr.set(m, { slug: classified.sync.slug, role: classified.sync.role, taskCallId: null });
					const prevRev = reviewStateByMgr.get(m);
					if (prevRev) {
						reviewStateByMgr.set(m, { phase: "working", masks: prevRev.masks, editedSinceYield: false });
					}
				}
				persistState(m);
			}
			return {
				kind: "sync-only",
				response: {
					content: [{ type: "text", text: "Sync scope active: " + classified.sync.slug + " (" + classified.sync.role + ")." }],
					details: { sync: classified.sync, async: [] },
				},
			};
		}
		return {
			kind: "dispatch",
			translated: {
				context: nativeArgs.context,
				wake: "all",
				tasks: classified.async.map((item) => ({
					agent: "task",
					name: item.slug,
					solutionSpace: item.solutionSpace ?? "standard",
					outputSchema: {},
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
		const nativeArgs = stripLedgerMetadata(taskArgs);
		const classified = classifyTaskCall(nativeArgs);
		if (classified.kind === "invalid") {
			return { block: true, reason: classified.message, trackedAsync: false };
		}
		let trackedAsync = false;
		if (toolCallId) {
			let nextLedger = scopeLedger;
			const scopeIds = [];
			const dispatchItems = isHerdVibe(m) ? [classified.sync, ...classified.async] : classified.async;
			if (dispatchItems.length > 0) {
				const ptr = capturePrefixPointer(m, parentMessagesByMgr.get(m) ?? []);
				for (const item of dispatchItems) {
					if (item.moveFrom) {
						const renamed = renameScope(nextLedger, {
							fromSlug: item.moveFrom,
							toSlug: item.slug,
							task: item.task,
							role: item.role,
						});
						if (!renamed.ok) return { block: true, reason: renamed.error, trackedAsync: false };
						nextLedger = renamed.ledger;
						scopeIds.push(renamed.scopeId);
					} else {
						const reg = registerScope(nextLedger, { task: item.task, name: item.slug, role: item.role });
						nextLedger = attachPrefixPointer(reg.ledger, reg.scopeId, ptr);
						scopeIds.push(reg.scopeId);
					}
				}
			}
			// Atomic commit: only after full classifyTaskCall + all moveFrom checks pass.
			if (scopeIds.length > 0) {
				scopeLedger = markScopesDelegated(nextLedger, scopeIds);
				flightState = resumeDispatch().state;
				trackedAsync = true;
			}
			if (m && classified.sync && !isHerdVibe(m)) {
				syncActiveByMgr.set(m, true);
				syncMetaByMgr.set(m, { slug: classified.sync.slug, role: classified.sync.role, taskCallId: toolCallId });
				const prevRev = reviewStateByMgr.get(m);
				if (prevRev) {
					reviewStateByMgr.set(m, { phase: "working", masks: prevRev.masks, editedSinceYield: false });
				}
			}
			persistState(m);
		}
		return { block: false, trackedAsync };
	}

	function handleYieldSideEffects(m, summary, nativeArgs = null) {
		if (!m) return;
		const hadSync = syncActiveByMgr.delete(m);
		if (hadSync) {
			syncMetaByMgr.delete(m);
			persistState(m);
		}
		if (isChild(m)) {
			const meta = childMetaByMgr.get(m);
			if (meta?.role === "error" && resolveErrorScopeByChild(m, summary, nativeArgs)) return;
			if (summary) {
				const report = composeWorkerReport({ prose: [summary] });
				if (report) pendingReports.push(report);
			}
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
		if (!m) return;
		if (childPrefixes.has(m) || isChild(m)) {
			childPrefixes.delete(m);
			retiredChildPrefixes.add(m);
			return;
		}
		parentMessagesByMgr.delete(m);
		const ownFile = sessionFileOf(m);
		if (ownFile && registry?.sessionsByFile?.has(ownFile)) {
			const existing = registry.sessionsByFile.get(ownFile);
			if (existing && "messages" in existing) {
				registry.sessionsByFile.set(ownFile, { ...existing, messages: undefined });
			}
		}
	}

	function shutdownSession(m) {
		if (!m) return;
		const meta = isChild(m) ? childMetaByMgr.get(m) : null;
		if (meta?.role === "error" && meta.slug) {
			const waiter = errorWaiters.get(meta.slug);
			if (waiter) {
				errorWaiters.delete(meta.slug);
				detachErrorWaiter(waiter);
				const next = settleDelegatedScopes(scopeLedger, [meta.slug]);
				if (next !== scopeLedger) {
					scopeLedger = next;
					persistState(waiter.manager ?? null);
				}
				waiter.reject(new Error("ERROR scope ended without calling yield."));
			}
		}
		childPrefixes.delete(m);
		childManagers.delete(m);
		parentMessagesByMgr.delete(m);
		const ownFile = sessionFileOf(m);
		if (ownFile && registry?.sessionsByFile?.get(ownFile)?.manager === m) {
			registry.sessionsByFile.delete(ownFile);
		}
	}

	function resetSession(m, { skipHydrate = false } = {}) {
		scopeLedger = createScopeLedger();
		flightState = createFlightState();
		lastPersistedSnapshot = null;
		stateSeq = 0;
		sinceCheckpoint = 0;
		pendingReports.length = 0;
		if (m) {
			if (skipHydrate) stateHydrated.add(m); else stateHydrated.delete(m);
			childPrefixes.delete(m);
			retiredChildPrefixes.delete(m);
			childManagers.delete(m);
			deliveredReportsByMgr.delete(m);
			parentMessagesByMgr.delete(m);
			syncActiveByMgr.delete(m);
			if (rootManager === m) rootManager = null;
		} else {
			rootManager = null;
		}
	}

	function handleSessionStop(m, goalObs) {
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
			const drainedTexts = [];
			for (const report of drained.reports) {
				const prose = Array.isArray(report?.report?.prose) ? report.report.prose : [];
				const text = composeWorkerReport({ prose });
				if (text) {
					pendingReports.push(text);
					drainedTexts.push(text);
				}
			}
			persistState(m);
			const after = workCounts(scopeLedger);
			return {
				ignore: false,
				action: "drain",
				drainedText: drainedTexts.join("\n\n"),
				suppressStopDetection: after.running > 0 || after.delegated > 0,
			};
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
		if (decision.action === "nudge") {
			return { ignore: false, action: "nudge", reason: decision.reason, suppressStopDetection: false };
		}
		return { ignore: false, action: decision.action, suppressStopDetection: false };
	}

	function isOutsideScope(m) {
		if (isHerdVibe(m)) return false;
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
		getHerdMode,
		isHerdVibe,
		getHerdReviewMode,
		isHerdReview,
		recordEditActivity,
		setHerdModeFlag,
		setChildMeta,
		getScopeMeta,
		observeChildContext,
		prepareErrorDispatch,
		waitForErrorScope,
		cancelErrorScope,
		resolveErrorScopeByChild,
		gateToolExecution,
		interceptYieldForReview,
		getPermanentReviewMasks,
		shouldSuppressGoalContinuation,
		gateGoalOp,
		parkForGoal,
		settleCompletedDelegatedFromMessages,
		settleDelegatedByIds,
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
		resetSession,
		handleSessionStop,
		handleAgentEnd: handleSessionStop,
		isOutsideScope,
		getScopeLedger: () => scopeLedger,
		getFlightState: () => flightState,
	};
}
