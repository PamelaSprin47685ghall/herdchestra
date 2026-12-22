// ScopeStation base class moved into src/core/domain/scope-core.mjs.
// Pure synchronous domain helper (zero async/await, zero I/O, zero upward imports).
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Unifies root-only dispatch (`beginTask`), lazy prefix capture, settlement,
//   wake coordination, and report-only delivery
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
	stewardCompactGuide,
	stewardReceiptGuide,
	syncEntryText,
	workerBirthReceipt,
} from "./guidance.mjs";
import { roleSpec } from "./roles.mjs";
import {
	abortAllRunning,
	attachPrefixPointer,
	createScopeLedger,
	drainReadyReports as drainLedgerReports,
	markScopeReady,
	markScopesDelegated,
	peekReadyReports,
	pendingPrefixScopeIds,
	registerScope,
	workCounts,
} from "./scope-ledger.mjs";
import { isSubagentContext, taskRefusal } from "./tool-policy.mjs";
import { classifyTaskCall } from "./task-dispatch.mjs";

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
		this.syncCompactReminderPending = false;
		this._prefixExcludeIds = new Set();
		this._soleWaitPending = false;
		this.ledger = ledger ?? createScopeLedger();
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
		this.syncCompactReminderPending = false;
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
		const compactGuide =
			this.syncCompactReminderPending && this.syncScope
				? stewardCompactGuide(projection.mode, projection.state.stewardMode, this.syncScope, this.scopeId())
				: "";
		if (
			!toolNotice &&
			!compactGuide &&
			previous?.herdSkill === true &&
			typeof previous.capSig === "string" &&
			previous.capSig === projection.signature
		) {
			return previous;
		}
		if (
			!toolNotice &&
			!compactGuide &&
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
		const guide = compactGuide || stewardReceiptGuide(projection.mode, projection.state.stewardMode);
		const parts = [baseText];
		if (guide) parts.push(guide);
		if (toolNotice) parts.push(toolNotice);
		if (compactGuide) this.syncCompactReminderPending = false;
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
		// or any ledger mutation.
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

		const { sync: syncItem, async: asyncItems } = classified;

		// Compute the whole batch before committing anything. A registration
		// failure discards the local ledger, so neither the sync overlay nor
		// any async scope is partially committed.
		const parentCapKeys = this.projectionState?.lastCapKeys?.length > 0
			? [...this.projectionState.lastCapKeys]
			: [...this.peekProjection(ctx).tools];
		let nextLedger = this.ledger;
		const launchSpecs = [];
		for (const [index, item] of asyncItems.entries()) {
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
			const rawSolutionSpace = args?.async?.[index]?.solutionSpace;
			const solutionSpace =
				typeof rawSolutionSpace === "string" && rawSolutionSpace.trim() !== ""
					? rawSolutionSpace.trim()
					: "standard";
			const rawTask =
				typeof args?.async?.[index]?.task === "string" && args.async[index].task.trim() !== ""
					? args.async[index].task.trim()
					: item.task;
			const birthReceipt = workerBirthReceipt(registered.scopeId, item.task, item.role);
			const batchBirthReceipt =
				rawTask === item.task
					? birthReceipt
					: workerBirthReceipt(registered.scopeId, rawTask, item.role);
			launchSpecs.push(
				Object.freeze({
					scopeId: registered.scopeId,
					role: item.role,
					task: item.task,
					solutionSpace,
					label: registered.record.label,
					birthReceipt,
					batchBirthReceipt,
					parentCapKeys,
					workerModel: "@task",
					workerThinking: null,
				}),
			);
		}

		const scopes = launchSpecs.map(({ scopeId, role }) => ({ scope: scopeId, role, model: "@task" }));
		const lines = scopes.map(({ scope, role }) => roleSpec(role).label + " started: " + scope);
		if (scopes.some(s => s.role === "scout")) lines.push(DIRECT_PRODUCT_HINT);
		const foreground = { role: syncItem.role, sameSession: true, scope: this.scopeId() };
		lines.push(syncEntryText(syncItem));
		const details = scopes.length ? { sync: foreground, async: scopes } : { mode: "sync", ...foreground };
		const result = textResult(lines.join("\n"), { result: details });

		const previousLedger = this.ledger;
		const previousFlight = this.flight;

		const excludedId = callId ? callId.split("#")[0] : null;
		const previousOptedIn = this.optedIn;
		const previousTurnProjection = this.turnProjection;
		const previousReceiptSig = this.lastEmittedReceiptSig;

		// Commit all roles before even the synchronous prefix of a launch can run.
		this.flight = resumeDispatch().state;
		this.ledger = nextLedger;
		this.syncScope = syncItem;
		this.onTaskDispatched();
		this.resetTurnProjection();
		this.resetReceiptDedup();
		if (excludedId && this.hasPendingPrefixCaptures()) this._prefixExcludeIds.add(excludedId);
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
			kind: "mixed", result,
			scopeId: launchSpecs[0].scopeId, role: syncItem.role,
			launchSpec: launchSpecs[0], launchSpecs, ticket: tickets[0] ?? null, tickets,
		};
	}

	// -- Unified prefix capture, settlement, and abort ----------------------

	capturePendingPrefixes(capturePointerFn, ctx = null) {
		const pendingIds = pendingPrefixScopeIds(this.ledger);
		if (pendingIds.length === 0 || typeof capturePointerFn !== "function") return [];
		const excludedIds = this.prefixExcludeIds();
		const rawPointer = capturePointerFn();
		if (!rawPointer) return [];
		// Apply at the common boundary for receipt, context and end-of-turn captures.
		const pointer = Object.freeze({
			...rawPointer,
			excludeToolCallIds: Object.freeze([...new Set([...(rawPointer.excludeToolCallIds ?? []), ...excludedIds])]),
		});
		const attached = attachPrefixPointer(this.ledger, pendingIds, pointer);
		this.ledger = attached.ledger;
		if (attached.attachedIds.length === 0) return [];
		this._prefixExcludeIds.clear();
		const captures = attached.attachedIds.map((id) => ({
			scopeId: id,
			pointer,
		}));
		try {
			const todoLedger = this.forkTodoLedger?.();
			const forks = captures.map(({ scopeId, pointer: p }) => ({
				...(todoLedger ? { todoLedger } : {}),
				scopeKey: scopeId,
				role: this.ledger?.scopes?.[scopeId]?.role ?? "qa",
				task: this.ledger?.scopes?.[scopeId]?.task ?? "",
				birthReceipt:
					this._delegatedForkMeta?.get(scopeId)?.birthReceipt ??
					workerBirthReceipt(scopeId, this.ledger?.scopes?.[scopeId]?.task ?? "", this.ledger?.scopes?.[scopeId]?.role ?? "qa"),
				parentCapKeys: this._delegatedForkMeta?.get(scopeId)?.parentCapKeys ?? [],
				pointer: p,
			}));
			this.host?.prefix?.recordForks?.(ctx ?? this._activeCaptureCtx ?? null, forks);
		} catch {
			// Host port records diagnostics if JSONL append fails.
		}
		this.onPrefixCaptured?.(captures);
		return captures;
	}

	capturePendingPrefixesFromHost(ctx, liveMessages = null) {
		if (!this.hasPendingPrefixCaptures()) return [];
		const capture = this.host?.prefix?.capture;
		if (typeof capture !== "function") return [];
		this._activeCaptureCtx = ctx;
		try {
			return this.capturePendingPrefixes(() =>
				capture(
					ctx,
					liveMessages,
					this.prefixExcludeIds(),
				),
				ctx,
			);
		} finally {
			this._activeCaptureCtx = null;
		}
	}

	isTaskBatchEnabled(ctx = null) {
		try {
			if (typeof this.host?.session?.isTaskBatchEnabled === "function") {
				return this.host.session.isTaskBatchEnabled(ctx) !== false;
			}
			const settings = this.host?.session?.settingsOf?.(ctx);
			if (typeof settings?.get === "function") {
				return settings.get("task.batch") !== false;
			}
		} catch {
			// Default to batch enabled when host omits the setting.
		}
		return true;
	}

	prepareOfficialAsyncPending(launchSpecs = [], ctx = null) {
		try {
			this.host?.session?.pinTaskStructured?.(ctx, true);
		} catch {
			// Best-effort setting pin; native preflight still validates agent schema.
		}
		const scopes = (Array.isArray(launchSpecs) ? launchSpecs : []).map((spec) => ({
			scopeKey: spec.scopeId,
			role: spec.role,
		}));
		try {
			this.host?.prefix?.markPendingForks?.(ctx, scopes);
		} catch {
			// Best-effort pending marker for zero-wait non-Herd subagent fast exit.
		}
		return true;
	}

	markOfficialAsyncDelegated(launchSpecs = []) {
		const list = Array.isArray(launchSpecs) ? launchSpecs : [];
		this._delegatedForkMeta ??= new Map();
		for (const spec of list) {
			if (!spec?.scopeId) continue;
			this._delegatedForkMeta.set(spec.scopeId, {
				birthReceipt: spec.birthReceipt ?? "",
				parentCapKeys: Array.isArray(spec.parentCapKeys) ? [...spec.parentCapKeys] : [],
			});
		}
		const ids = list.map((spec) => spec?.scopeId).filter(Boolean);
		if (ids.length === 0) return;
		this.ledger = markScopesDelegated(this.ledger, ids);
		this.onLedgerMutated();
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

	drainReadyReports() {
		this.resumeDispatchFromWake();
		const { ledger, reports } = drainLedgerReports(this.ledger);
		this.ledger = ledger;
		if (reports.length === 0) return "";
		const wakeText = formatReports(reports, this.syncScopeRole());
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
