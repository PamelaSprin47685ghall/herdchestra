// WorkerStation: child-scope specialization of ScopeStation.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Completely decoupled from StewardStation (zero cross-station imports).
// - Inherits prefix capture and settlement from ScopeStation, adding only
//   parent-prefix materialization, worker `yield` exit, and own-prose
//   extraction. Dispatch is root-only: `beginTask`
//   refuses every task shape before classification or mutation.

import { errorResult, textResult } from "../results.mjs";
import {
	createProjectionState,
	projectCapabilities,
} from "../domain/capabilities.mjs";
import { composeChildContextMessages } from "../domain/prefix-pointer.mjs";
import { normalizeRole, roleSpec } from "../domain/roles.mjs";
import { withoutParkedGoal } from "../domain/transcript.mjs";
import {
	extractAssistantProse,
	extractWorkerProseList,
	stripInheritedWorkerPrefix,
} from "../domain/worker-report.mjs";
import { listHostToolNames, ScopeStation } from "../domain/scope-core.mjs";
import {
	admitToolActionOnLedger,
	commitTodoCallOnLedger,
	prepareTodoCallOnLedger,
	restoreTodoBudgetLedger,
	serializeTodoBudgetLedger,
	todoBudgetSnapshot,
	localTodoResult,
	projectTodoBudgetLines,
} from "../domain/todo-budget.mjs";

export const MAX_RETURN_NUDGES = 2;

/**
 * Child-scope ScopeStation: owns parent-prefix materialization, worker `yield`
 * exit, prose/report collection, and root-only dispatch refusal.
 */
export class WorkerStation extends ScopeStation {
	constructor({
		scopeId,
		workerRole = "qa",
		prefixPointer = null,
		birthReceipt = "",
		parentCapKeys = [],
		host = {},
		chinese = "on",
		materializePrefix = null,
		todoLedger = null,
		onPersistTodo = null,
	} = {}) {
		if (typeof scopeId !== "string" || scopeId.trim() === "") {
			throw new TypeError("WorkerStation requires a non-empty scopeId.");
		}
		super({
			scopeId,
			host,
		});
		this._workerRole = normalizeRole(workerRole);
		this.prefixPointer = prefixPointer;
		this.prefixRetired = false;
		this.birthReceipt = typeof birthReceipt === "string" ? birthReceipt : "";
		this.chinese = chinese === "off" ? "off" : "on";
		this.features = Object.freeze({ chinese: this.chinese });
		this.materializePrefix = materializePrefix;
		this.todoLedger = restoreTodoBudgetLedger(todoLedger);
		this._chargedTodoCalls = new Set();
		this.onPersistTodo = onPersistTodo;

		this.projectionState = createProjectionState(parentCapKeys);
		this.returnNudges = 0;
		this.delivered = false;
		this._yieldPayload = null;
		this._ownAssistantRecords = [];
		this.aborted = false;
	}

	isRootScope() {
		return false;
	}

	// -- Identity & state queries -------------------------------------------

	role() {
		return "worker";
	}

	workerRole() {
		return this._workerRole;
	}

	stewardEngaged() {
		return true;
	}

	stewardMode() {
		return "worker";
	}

	hasDelivered() {
		return this.delivered === true;
	}

	yieldPayload() {
		return this._yieldPayload;
	}

	isAborted() {
		return this.aborted === true;
	}

	isPrefixRetired() {
		return this.prefixRetired === true;
	}

	// -- Capability projection ----------------------------------------------

	projectionFor(ctx) {
		const snapshot = this.todoBudgetSnapshot();
		const todoBudget = projectTodoBudgetLines(snapshot);
		let blogActive = [];
		try {
			const active = this.host?.blog?.activeFor?.(ctx);
			if (Array.isArray(active)) {
				blogActive = active
					.filter((entry) => entry && Number.isSafeInteger(entry.id) && typeof entry.q === "string")
					.map((entry) => `#${entry.id} ${entry.q}`);
			}
		} catch {
			blogActive = [];
		}
		return projectCapabilities({
			stewardMode: "worker",
			workerRole: this._workerRole,
			readOnly: false,
			scopeId: this._scopeId,
			hostToolNames: listHostToolNames(this.host, ctx),
			chinese: this.chinese,
			blogActive,
			todoBudget,
		});
	}

	// -- The worker owns an independent snapshot of the fork-time ledger ------

	persistTodoLedger() {
		this.onPersistTodo?.(serializeTodoBudgetLedger(this.todoLedger));
	}

	admitToolAction(spec) {
		const callId = spec?.callId;
		if (typeof callId === "string" && callId !== "" && this._chargedTodoCalls.has(callId)) {
			return { allowed: true, charged: false, alreadyCharged: true };
		}
		const result = admitToolActionOnLedger(this.todoLedger, spec);
		if (!result.allowed) return result;
		if (result.ledger) {
			this.todoLedger = result.ledger;
			if (result.charged && typeof callId === "string" && callId !== "") this._chargedTodoCalls.add(callId);
			this.persistTodoLedger();
		}
		const { ledger: _ledger, ...out } = result;
		return out;
	}

	todoBudgetSnapshot() {
		return todoBudgetSnapshot(this.todoLedger);
	}

	prepareTodoCall(args) {
		return prepareTodoCallOnLedger(this.todoLedger, args);
	}

	localTodoResult(prepared) {
		return localTodoResult(this.todoLedger, prepared);
	}

	commitTodoCall(prepared, phases, options = {}) {
		const result = commitTodoCallOnLedger(this.todoLedger, {
			...prepared,
			...(typeof options.beatKey === "string" ? { beatKey: options.beatKey } : {}),
		}, phases);
		if (!result.ok) return result;
		this.todoLedger = result.ledger;
		this.persistTodoLedger();
		return { ok: true, snapshot: todoBudgetSnapshot(this.todoLedger) };
	}

	// -- Worker exit & lifecycle --------------------------------------------

	roleLabel() {
		return roleSpec(this._workerRole).label;
	}

	commitYield(args, ctx = null) {
		return this.commitBreak(args, ctx);
	}

	commitBreak(args, _ctx = null) {
		const label = this.roleLabel();
		if (this.aborted) {
			return {
				ok: false,
				result: errorResult("SCOPE_ABORTED", `This ${label} scope was aborted.`),
			};
		}
		if (this.delivered) {
			return {
				ok: false,
				result: errorResult("ALREADY_DELIVERED", `This ${label} scope already exited.`),
			};
		}

		this.delivered = true;
		this._yieldPayload =
			args && (Object.hasOwn(args, "data") || Object.hasOwn(args, "error"))
				? Object.freeze({
						data: args.data ?? null,
						error: typeof args.error === "string" && args.error.trim() !== "" ? args.error.trim() : null,
					})
				: null;
		this.terminatedTurn = true;
		return {
			ok: true,
			yieldPayload: this._yieldPayload,
			result: textResult(
				`${label} subscope exited: ${this._scopeId}.`,
				{
					stopLoop: true,
					result: {
						delivered: true,
						scope: this._scopeId,
						role: this._workerRole,
						...(this._yieldPayload ? { yield: this._yieldPayload } : {}),
					},
				},
			),
		};
	}

	checkGoalToolCall() {
		return { allowed: true };
	}

	consumeReturnNudge() {
		if (this.delivered || this.aborted) return false;
		if (this.returnNudges >= MAX_RETURN_NUDGES) return false;
		this.returnNudges += 1;
		return true;
	}

	markAborted() {
		this.aborted = true;
		this.terminatedTurn = true;
		this.abortRunningChildren("parent subscope aborted");
	}

	// -- Receipts & host event gatekeepers ----------------------------------

	prepareReceipt(ctx, previous = null) {
		return this.buildTurnReceipt(ctx, {
			previous,
			chinese: this.chinese,
		});
	}

	materializeParentPrefix(materializePrefixFn = null) {
		if (this.prefixRetired) return [];
		const resolver =
			typeof materializePrefixFn === "function"
				? materializePrefixFn
				: typeof this.materializePrefix === "function"
					? this.materializePrefix
					: this.host?.prefix?.materialize;
		if (!this.prefixPointer || typeof resolver !== "function") return [];
		const raw = resolver(this.prefixPointer);
		return withoutParkedGoal(Array.isArray(raw) ? raw : [], this.prefixPointer?.excludeToolCallIds ?? []);
	}

	composeContext(messages, materializePrefixFn = null) {
		const ownMessages = Array.isArray(messages) ? messages : [];
		if (this.prefixRetired) return ownMessages;
		const parentPrefix = this.materializeParentPrefix(materializePrefixFn);
		if (parentPrefix.length === 0) return ownMessages;
		return composeChildContextMessages(parentPrefix, ownMessages);
	}

	onContext(messages, ctx = null, materializePrefixFn = null) {
		return { messages: this.composeContext(messages, materializePrefixFn) };
	}

	onAgentEnd() {
		this.consumeSoleWait();
	}

	onSessionCompact(_ctx) {
		this.prefixRetired = true;
		this._soleWaitPending = false;
		this.resetTurnTerminated();
		this.resetTurnProjection();
		this.resetReceiptDedup();
		return undefined;
	}

	onSessionSwitch(_event, _ctx) {
		this.prefixRetired = true;
		this.clearSyncScope();
		this._prefixExcludeIds.clear();
		this._soleWaitPending = false;
		this.resetTurnTerminated();
		this.resetTurnProjection();
		this.resetReceiptDedup();
		return undefined;
	}

	recordOwnAssistantMessage(message) {
		if (!message || message.role !== "assistant") return;
		const prose = extractAssistantProse(message);
		if (prose === "") return;
		const last = this._ownAssistantRecords.at(-1);
		if (last) {
			const sameRef = last.message === message;
			const sameResponseId =
				typeof message.responseId === "string" &&
				message.responseId !== "" &&
				last.responseId === message.responseId;
			const sameTurnSnapshot =
				Number.isFinite(message.timestamp) &&
				last.timestamp === message.timestamp &&
				last.prose === prose;
			if (sameRef || sameResponseId || sameTurnSnapshot) return;
		}
		this._ownAssistantRecords.push({
			message,
			timestamp: Number.isFinite(message.timestamp) ? message.timestamp : null,
			responseId:
				typeof message.responseId === "string" && message.responseId !== ""
					? message.responseId
					: null,
			prose,
		});
	}

	collectOwnProse(sessionMessages = null, materializePrefixFn = null) {
		if (Array.isArray(sessionMessages) && sessionMessages.length > 0) {
			const parentPrefix = this.materializeParentPrefix(materializePrefixFn);
			const ownMessages = stripInheritedWorkerPrefix(sessionMessages, {
				parentPrefix,
				birthReceipt: this.birthReceipt,
				scopeId: this._scopeId,
			});
			if (ownMessages.some((message) => message?.role === "assistant")) {
				return extractWorkerProseList(ownMessages);
			}
		}
		return Object.freeze(this._ownAssistantRecords.map((record) => record.prose));
	}

	onAssistantMessage(message) {
		this.recordOwnAssistantMessage(message);
		return undefined;
	}

	onMessageEnd(event) {
		if (event?.message?.role !== "assistant") return undefined;
		return this.onAssistantMessage(event.message);
	}
}
