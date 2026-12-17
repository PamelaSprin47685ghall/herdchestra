// ScopeStation base class moved into src/core/domain/scope-core.mjs.
// Pure synchronous domain helper (zero async/await, zero I/O, zero upward imports).
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Unifies root-only dispatch (`beginTask`), lazy prefix capture, settlement,
//   wake coordination, monotonic `relax` merging, and lazy transplant splicing
//   so the root session owns every dispatch without duplication.

import { injectSystemPrompt } from "../prompts.mjs";
import { errorResult, textResult } from "../results.mjs";
import {
	advanceCapKeys,
	CHINESE_REMINDER_LINE,
	renderConsoleReceipt,
} from "./capabilities.mjs";
import {
	claimWake,
	createFlightState,
	resetFlight,
	resumeDispatch,
} from "./flight.mjs";
import {
	DIRECT_PRODUCT_HINT,
	formatReports,
	stewardReceiptGuide,
	syncEntryText,
	workerBirthReceipt,
} from "./guidance.mjs";
import {
	mergeRelaxRules,
	normalizeRelaxRules,
} from "./relax.mjs";
import { roleSpec } from "./roles.mjs";
import {
	abortAllRunning,
	attachPrefixPointer,
	createScopeLedger,
	drainReadyReports as drainLedgerReports,
	markScopeReady,
	peekReadyReports,
	pendingPrefixScopeIds,
	registerScope,
	workCounts,
} from "./scope-ledger.mjs";
import { isSubagentContext, taskRefusal } from "./tool-policy.mjs";
import { classifyTaskCall } from "./task-dispatch.mjs";
import { normalizeTransplants } from "./transplant.mjs";

export function listHostToolNames(host, ctx) {
	try {
		const specs = typeof host?.tools?.listSpecs === "function" ? host.tools.listSpecs(ctx) : [];
		if (!Array.isArray(specs)) return [];
		const names = [];
		for (const spec of specs) {
			if (typeof spec?.name === "string" && spec.name !== "") names.push(spec.name);
		}
		return names;
	} catch {
		return [];
	}
}

export class ScopeStation {
	constructor({
		scopeId = "main",
		host = {},
		relaxRules = null,
		transplants = null,
		ledger = null,
		onLaunchQa = null,
		onPrefixCaptured = null,
		onWakeSteward = null,
		onWakeFlush = null,
		onCancelWake = null,
		onAbortWorkers = null,
	} = {}) {
		this._scopeId = scopeId;
		this.host = host;
		this.onLaunchQa = onLaunchQa;
		this.onPrefixCaptured = onPrefixCaptured;
		this.onWakeSteward = onWakeSteward;
		this.onWakeFlush = onWakeFlush;
		this.onCancelWake = onCancelWake;
		this.onAbortWorkers = onAbortWorkers;

		this.flight = createFlightState();
		// Same-session synchronous overlay: orthogonal to `flight.phase`, never
		// persisted, and cleared only by a successful sync `yield`, user abort,
		// or session switch. Steering and compaction keep it open.
		this.syncScope = null;
		this._prefixExcludeIds = new Set();
		this._soleWaitPending = false;
		this.ledger = ledger ?? createScopeLedger();
		this.relaxRules = normalizeRelaxRules(relaxRules);
		this.transplants = normalizeTransplants(transplants);
		this.turnProjection = null;
		this.terminatedTurn = false;
		this.lastEmittedReceiptSig = null;
		this.wakeTokens = new Set();
	}

	// -- Hooks overridden by root vs child subclasses -----------------------

	isRootScope() {
		return this._scopeId === "main";
	}

	// Single dispatch gate: only the outer MAIN session, outside any sync
	// overlay, in a non-subagent context may dispatch `task` in any shape.
	canDispatch(ctx = null) {
		if (!this.isRootScope()) return false;
		if (this.syncScope) return false;
		if (isSubagentContext(ctx)) return false;
		return true;
	}

	parkedGoalIdsForPrefix() {
		return new Set();
	}

	prefixExcludeIds() {
		return new Set([...this.parkedGoalIdsForPrefix(), ...this._prefixExcludeIds]);
	}

	isGoalActiveForParking() {
		return false;
	}

	onTaskDispatched() {}

	onLedgerMutated() {}

	// -- Shared queries & turn-projection helpers ---------------------------

	scopeId() {
		return this._scopeId;
	}

	relaxRulesSnapshot() {
		return Object.freeze({ ...this.relaxRules });
	}

	transplantsSnapshot() {
		return this.transplants;
	}

	workSummary() {
		return workCounts(this.ledger);
	}

	hasPendingPrefixCaptures() {
		return pendingPrefixScopeIds(this.ledger).length > 0;
	}

	get wakeInFlight() {
		return this.wakeTokens.size;
	}

	beginWakeDelivery() {
		const token = Symbol("wake");
		this.wakeTokens.add(token);
		return token;
	}

	endWakeDelivery(token = null) {
		if (token !== null && token !== undefined) {
			this.wakeTokens.delete(token);
		} else {
			const first = this.wakeTokens.values().next().value;
			if (first !== undefined) this.wakeTokens.delete(first);
		}
		return this.wakeTokens.size;
	}

	resumeDispatchFromWake() {
		this.flight = resumeDispatch().state;
		return true;
	}

	syncScopeRole() {
		return this.syncScope?.role ?? null;
	}

	clearSyncScope() {
		this.syncScope = null;
	}

	noteSoleWait() {
		this._soleWaitPending = true;
	}

	consumeSoleWait() {
		const pending = this._soleWaitPending === true;
		this._soleWaitPending = false;
		return pending;
	}

	// A sync role accepts reports in place. A wake claimed in sync remains
	// valid if the role exits while the coalescing timer is running.
	claimReadyWake(ctx, runningCount) {
		if (this.flight.wakePending) {
			if (runningCount === 0) this.onWakeFlush?.({ ctx, station: this });
			return false;
		}
		const claimed = claimWake(this.flight, true, { sync: Boolean(this.syncScope) });
		if (!claimed.ok) return false;
		this.flight = claimed.state;
		this.onWakeSteward?.({ ctx, station: this, runningCount });
		return true;
	}

	resolveSessionMessages(ctx) {
		try {
			const fromHost = this.host?.session?.messagesOf?.(ctx);
			if (Array.isArray(fromHost)) return fromHost;
		} catch {
			// Fall through to direct ctx inspection.
		}
		if (Array.isArray(ctx?.messages)) return ctx.messages;
		return [];
	}

	peekProjection(ctx) {
		return this.projectionFor(ctx);
	}

	admittedProjection(ctx) {
		const live = this.peekProjection(ctx);
		if (!this.turnProjection) return live;
		return Object.freeze({
			...live,
			mode: this.turnProjection.mode,
			tools: this.turnProjection.tools,
			signature: this.turnProjection.signature,
		});
	}

	liveState(ctx) {
		return this.peekProjection(ctx).state;
	}

	freezeTurnProjection(projection) {
		if (!projection || typeof projection !== "object") return;
		this.turnProjection = Object.freeze({
			mode: projection.mode,
			tools: Object.freeze([...projection.tools]),
			signature: projection.signature,
		});
	}

	resetTurnProjection() {
		this.turnProjection = null;
	}

	noteTurnTerminated() {
		this.terminatedTurn = true;
	}

	isTurnTerminated() {
		return this.terminatedTurn === true;
	}

	resetTurnTerminated() {
		this.terminatedTurn = false;
	}

	resetReceiptDedup() {
		this.lastEmittedReceiptSig = null;
	}

	buildTurnReceipt(ctx, { previous = null, toolNotice = null, chinese = "on" } = {}) {
		const projection = this.projectionFor(ctx);
		this.freezeTurnProjection(projection);
		if (
			!toolNotice &&
			previous?.herdSkill === true &&
			typeof previous.capSig === "string" &&
			previous.capSig === projection.signature
		) {
			return previous;
		}
		if (
			!toolNotice &&
			typeof this.lastEmittedReceiptSig === "string" &&
			this.lastEmittedReceiptSig === projection.signature
		) {
			if (chinese === "off") return null;
			return {
				role: "user",
				content: [{ type: "text", text: CHINESE_REMINDER_LINE }],
				attribution: "agent",
				timestamp: Date.now(),
				herdSkill: true,
				capSig: projection.signature,
				capKeys: [...projection.tools],
			};
		}
		const removedKeys = advanceCapKeys(this.projectionState, projection.tools);
		const baseText = renderConsoleReceipt(projection, {
			removedKeys,
			chinese,
		});
		const guide = stewardReceiptGuide(projection.mode, projection.state.stewardMode);
		const parts = [baseText];
		if (guide) parts.push(guide);
		if (toolNotice) parts.push(toolNotice);
		this.lastEmittedReceiptSig = projection.signature;
		return {
			role: "user",
			content: [{ type: "text", text: parts.join("\n") }],
			attribution: "agent",
			timestamp: Date.now(),
			herdSkill: true,
			capSig: projection.signature,
			capKeys: [...projection.tools],
		};
	}

	onBeforeAgentStart(event, ctx) {
		const prompt = injectSystemPrompt(event?.systemPrompt);
		const result = prompt !== event?.systemPrompt ? { systemPrompt: prompt } : undefined;
		if (this.isReadOnlySubagent?.(ctx)) return result;
		this.resetTurnTerminated();
		this.resetTurnProjection();
		return result;
	}

	// -- Root-only dispatch (Compute -> Commit -> Tail Dispatch) --

	beginTask(args, ctx = null, { callId = null } = {}) {
		// Dispatch is root-only: any non-root scope, any open sync overlay, or
		// any native subagent context refuses every task shape (builtin,
		// custom, native; async or sync; batch or flat) before classification,
		// draining, or any ledger mutation.
		if (!this.canDispatch(ctx)) {
			return { kind: "error", result: taskRefusal() };
		}
		const classified = classifyTaskCall(args);
		if (classified.kind === "invalid") {
			return {
				kind: "error",
				result: errorResult(classified.code ?? "INVALID_TASK", classified.message),
			};
		}

		// Drain ready child reports before opening new work.
		const hasTransplant = peekReadyReports(this.ledger).some(
			(report) => Array.isArray(report.transplantMessages) && report.transplantMessages.length > 0,
		);
		const drained = this.drainReadyReports({
			anchorKind: "toolResult",
			anchorToolCallId: callId,
		});
		if (drained) {
			const toolText =
				hasTransplant && typeof callId === "string" && callId !== ""
					? "Settled subscope working record(s) drained; continue with the working record and exit notice below."
					: drained;
			return {
				kind: "drain",
				result: textResult(toolText, { result: { ready: true } }),
			};
		}

		const { sync: syncItem, async: asyncItems } = classified;

		// Compute the whole batch before committing anything. A registration
		// failure discards the local ledger, so neither the sync overlay nor
		// any async scope is partially committed.
		const parentCapKeys = this.projectionState?.lastCapKeys?.length > 0
			? [...this.projectionState.lastCapKeys]
			: [...this.peekProjection(ctx).tools];
		let nextLedger = this.ledger;
		const launchSpecs = [];
		for (const item of asyncItems) {
			const registered = registerScope(nextLedger, {
				task: item.task,
				name: item.name,
				role: item.role,
			});
			if (!registered.ok) {
				return {
					kind: "error",
					result: errorResult("INVALID_TASK", "Failed to register asynchronous worker scope."),
				};
			}
			nextLedger = registered.ledger;
			launchSpecs.push(
				Object.freeze({
					scopeId: registered.scopeId,
					role: item.role,
					task: item.task,
					label: registered.record.label,
					birthReceipt: workerBirthReceipt(registered.scopeId, item.task, item.role),
					parentCapKeys,
					workerModel: "@task",
					workerThinking: null,
				}),
			);
		}

		const scopes = launchSpecs.map(({ scopeId, role }) => ({ scope: scopeId, role, model: "@task" }));
		const lines = scopes.map(({ scope, role }) => roleSpec(role).label + " started: " + scope);
		if (scopes.some(s => s.role === "scout")) lines.push(DIRECT_PRODUCT_HINT);
		const foreground = syncItem && { role: syncItem.role, sameSession: true, scope: this.scopeId() };
		if (syncItem) lines.push(syncEntryText(syncItem));
		const details = syncItem
			? scopes.length ? { sync: foreground, async: scopes } : { mode: "sync", ...foreground }
			: scopes.length === 1 ? { started: true, ...scopes[0] } : { started: true, scopes };
		const result = textResult(lines.join("\n"), { result: details });

		const previousLedger = this.ledger;
		const previousFlight = this.flight;

		const excludedId = syncItem && callId ? callId.split("#")[0] : null;
		const previousOptedIn = this.optedIn;
		const previousTurnProjection = this.turnProjection;
		const previousReceiptSig = this.lastEmittedReceiptSig;

		// Commit all roles before even the synchronous prefix of a launch can run.
		this.flight = resumeDispatch().state;
		this.ledger = nextLedger;
		this.syncScope = syncItem;
		this.onTaskDispatched();
		if (syncItem) {
			this.resetTurnProjection();
			this.resetReceiptDedup();
			if (excludedId && this.hasPendingPrefixCaptures()) this._prefixExcludeIds.add(excludedId);
		}
		if (!scopes.length) return { kind: "sync", item: syncItem, role: syncItem.role, result };
		const tickets = [];
		try {
			this.onLedgerMutated();
			if (this.onLaunchQa) {
				for (const spec of launchSpecs) tickets.push(this.onLaunchQa(spec, ctx));
			}
		} catch {
			this.flight = previousFlight;
			this.ledger = previousLedger;
			this.syncScope = null;
			if (excludedId) this._prefixExcludeIds.delete(excludedId);
			if ("optedIn" in this) this.optedIn = previousOptedIn;
			this.turnProjection = previousTurnProjection;
			this.lastEmittedReceiptSig = previousReceiptSig;
			this.onLedgerMutated();
			if (tickets.length) this.onAbortWorkers?.(scopes.slice(0, tickets.length).map(s => s.scope), "Batch launch failed", ctx);
			return { kind: "error", result: errorResult("INVALID_TASK", "Failed to launch asynchronous worker scope.") };
		}
		return {
			kind: syncItem ? "mixed" : "async", result,
			scopeId: launchSpecs[0].scopeId, role: syncItem?.role ?? launchSpecs[0].role,
			launchSpec: launchSpecs[0], launchSpecs, ticket: tickets[0] ?? null, tickets,
		};
	}

	// -- Unified prefix capture, settlement, draining, and abort ------------

	capturePendingPrefixes(capturePointerFn) {
		const pendingIds = pendingPrefixScopeIds(this.ledger);
		if (pendingIds.length === 0 || typeof capturePointerFn !== "function") return [];
		const relaxSnapshot = this.relaxRulesSnapshot();
		const transplantsSnapshot = this.transplantsSnapshot();
		const excludedIds = this.prefixExcludeIds();
		const rawPointer = capturePointerFn({
			scopeIds: pendingIds,
			parkedGoalIds: excludedIds,
			relaxRules: relaxSnapshot,
			transplants: transplantsSnapshot,
		});
		if (!rawPointer) return [];
		const rawTransplants = Array.isArray(rawPointer.transplants) ? rawPointer.transplants : [];
		// Apply at the common boundary for receipt, context and end-of-turn captures.
		const pointer = Object.freeze({
			...rawPointer,
			excludeToolCallIds: Object.freeze([...new Set([...(rawPointer.excludeToolCallIds ?? []), ...excludedIds])]),
			relaxRules: mergeRelaxRules(rawPointer.relaxRules, relaxSnapshot),
			transplants:
				rawTransplants.length >= transplantsSnapshot.length
					? rawTransplants
					: transplantsSnapshot,
		});
		const attached = attachPrefixPointer(this.ledger, pendingIds, pointer);
		this.ledger = attached.ledger;
		if (attached.attachedIds.length === 0) return [];
		this._prefixExcludeIds.clear();
		const captures = attached.attachedIds.map((id) => ({
			scopeId: id,
			pointer,
		}));
		this.onPrefixCaptured?.(captures);
		return captures;
	}

	capturePendingPrefixesFromHost(ctx, liveMessages = null) {
		if (!this.hasPendingPrefixCaptures()) return [];
		const capture = this.host?.prefix?.capture;
		if (typeof capture !== "function") return [];
		return this.capturePendingPrefixes(() =>
			capture(
				ctx,
				liveMessages,
				this.prefixExcludeIds(),
				this.relaxRulesSnapshot(),
				this.transplantsSnapshot(),
			),
		);
	}

	settleQaResult(scopeId, outcome, ctx = null) {
		const marked = markScopeReady(this.ledger, scopeId, outcome);
		if (!marked.ok) return { ok: false, code: marked.code, woke: false };
		this.ledger = marked.ledger;
		this.onLedgerMutated();
		const woke = this.claimReadyWake(ctx, workCounts(this.ledger).runningCount);
		return { ok: true, record: marked.record, woke };
	}

	peekReadyReportText() {
		return formatReports(peekReadyReports(this.ledger), this.syncScopeRole());
	}

	drainReadyReports({ anchorKind = "user", anchorText = null, anchorToolCallId = null } = {}) {
		this.resumeDispatchFromWake();
		const { ledger, reports } = drainLedgerReports(this.ledger);
		this.ledger = ledger;
		if (reports.length === 0) return "";

		let nextRelax = this.relaxRules;
		const scopes = [];
		for (const item of reports) {
			if (item.relaxRules && Object.keys(item.relaxRules).length > 0) {
				nextRelax = mergeRelaxRules(nextRelax, item.relaxRules);
			}
			if (Array.isArray(item.transplantMessages) && item.transplantMessages.length > 0) {
				scopes.push({
					scopeId: item.scope,
					role: item.role,
					messages: item.transplantMessages,
				});
			}
		}
		this.relaxRules = nextRelax;

		const wakeText = formatReports(reports, this.syncScopeRole());
		if (scopes.length > 0) {
			const batch = normalizeTransplants([
				{
					anchorKind,
					anchorText: typeof anchorText === "string" && anchorText.trim() !== "" ? anchorText : wakeText,
					anchorToolCallId,
					exitPromptText: wakeText,
					scopes,
				},
			]);
			if (batch.length > 0) {
				this.transplants = Object.freeze([...this.transplants, ...batch]);
			}
		}

		this.onLedgerMutated();
		return wakeText;
	}

	abortRunningChildren(reason, ctx = null) {
		this.clearSyncScope();
		this._prefixExcludeIds.clear();
		this._soleWaitPending = false;
		this.wakeTokens.clear();
		this.flight = resetFlight();
		const { ledger, abortedIds } = abortAllRunning(this.ledger, reason);
		this.ledger = ledger;
		this.onLedgerMutated();
		this.onCancelWake?.(this);
		if (abortedIds.length > 0) {
			this.onAbortWorkers?.(abortedIds, reason, ctx);
		}
		return abortedIds;
	}
}
