// WorkerStation: child-scope specialization of ScopeStation.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Completely decoupled from StewardStation (zero cross-station imports).
// - Inherits prefix capture, settlement, and lazy transplant machinery from
//   ScopeStation, adding only parent-prefix materialization, worker `yield`
//   exit, and own-prose extraction. Dispatch is root-only: `beginTask`
//   refuses every task shape before classification or mutation.

import { errorResult, textResult } from "../results.mjs";
import {
	createProjectionState,
	projectCapabilities,
} from "../domain/capabilities.mjs";
import { composeChildContextMessages } from "../domain/prefix-pointer.mjs";
import {
	applyRelax,
	extractVisibleToolCalls,
	formatRelaxSummary,
	planPreCompaction,
	planRelax,
	relaxOutcomeDetails,
} from "../domain/relax.mjs";
import { normalizeRole, roleSpec } from "../domain/roles.mjs";
import { withoutParkedGoal } from "../domain/transcript.mjs";
import {
	applyLazyTransplants,
	buildWorkerTransplantMessages,
} from "../domain/transplant.mjs";
import {
	extractAssistantProse,
	extractWorkerProseList,
	stripInheritedWorkerPrefix,
} from "../domain/worker-report.mjs";
import { listHostToolNames, ScopeStation } from "../domain/scope-core.mjs";

export const MAX_RETURN_NUDGES = 2;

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
	} = {}) {
		if (typeof scopeId !== "string" || scopeId.trim() === "") {
			throw new TypeError("WorkerStation requires a non-empty scopeId.");
		}
		super({
			scopeId,
			host,
			relaxRules: prefixPointer?.relaxRules,
		});
		this._workerRole = normalizeRole(workerRole);
		this.prefixPointer = prefixPointer;
		this.prefixRetired = false;
		this.birthReceipt = typeof birthReceipt === "string" ? birthReceipt : "";
		this.chinese = chinese === "off" ? "off" : "on";
		this.features = Object.freeze({ chinese: this.chinese });
		this.materializePrefix = materializePrefix;

		this.projectionState = createProjectionState(parentCapKeys);
		this.returnNudges = 0;
		this.delivered = false;
		this._deliveredReport = null;
		this._yieldPayload = null;
		this._breakCallId = null;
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

	deliveredReport() {
		return this._deliveredReport;
	}

	yieldPayload() {
		return this._yieldPayload;
	}

	breakCallId() {
		return this._breakCallId;
	}

	isAborted() {
		return this.aborted === true;
	}

	isPrefixRetired() {
		return this.prefixRetired === true;
	}

	// -- Capability projection ----------------------------------------------

	projectionFor(ctx) {
		return projectCapabilities({
			stewardMode: "worker",
			workerRole: this._workerRole,
			readOnly: false,
			scopeId: this._scopeId,
			hostToolNames: listHostToolNames(this.host, ctx),
			chinese: this.chinese,
		});
	}

	// -- Worker exit & lifecycle --------------------------------------------

	roleLabel() {
		return roleSpec(this._workerRole).label;
	}

	commitYield(args, ctx = null, options = {}) {
		return this.commitBreak(args, ctx, options);
	}

	commitBreak(args, ctx = null, { callId = null } = {}) {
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

		const visibleMessages = this.composeContext(this.resolveSessionMessages(ctx));
		const plan = planRelax(args?.relax, {
			messages: visibleMessages,
			existingRules: this.relaxRules,
			excludeCallIds: this.prefixPointer?.excludeToolCallIds ?? [],
			currentCallId: callId,
		});
		if (!plan.ok) {
			return { ok: false, result: errorResult(plan.code, plan.message) };
		}
		const summary = formatRelaxSummary(plan);
		const outcome = relaxOutcomeDetails(plan);

		this.relaxRules = plan.relaxRules;
		this._breakCallId = typeof callId === "string" && callId !== "" ? callId : null;
		this.delivered = true;
		this._deliveredReport = "";
		this._yieldPayload =
			args && (Object.hasOwn(args, "data") || Object.hasOwn(args, "error") || Object.hasOwn(args, "key"))
				? Object.freeze({
						key: args.key ?? null,
						data: args.data ?? null,
						error: typeof args.error === "string" && args.error !== "" ? args.error : null,
					})
				: null;
		this.terminatedTurn = true;
		return {
			ok: true,
			yieldPayload: this._yieldPayload,
			result: textResult(
				`${label} subscope exited: ${this._scopeId}.\n${summary}`,
				{
					stopLoop: true,
					result: {
						delivered: true,
						scope: this._scopeId,
						role: this._workerRole,
						...(this._yieldPayload ? { yield: this._yieldPayload } : {}),
						...outcome,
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
		const withoutGoal = withoutParkedGoal(Array.isArray(raw) ? raw : [], this.prefixPointer?.excludeToolCallIds ?? []);
		const withTransplants = applyLazyTransplants(withoutGoal, this.prefixPointer?.transplants ?? []);
		return applyRelax(withTransplants, this.relaxRules);
	}

	composeContext(messages, materializePrefixFn = null) {
		const ownMessages = applyLazyTransplants(Array.isArray(messages) ? messages : [], this.transplants);
		if (this.prefixRetired) return applyRelax(ownMessages, this.relaxRules);
		const parentPrefix = this.materializeParentPrefix(materializePrefixFn);
		if (parentPrefix.length === 0) return applyRelax(ownMessages, this.relaxRules);
		const composed = composeChildContextMessages(
			parentPrefix,
			ownMessages,
			this.prefixPointer?.excludeToolCallIds ?? [],
			this.relaxRules,
		);
		return applyRelax(composed, this.relaxRules);
	}

	onContext(messages, ctx = null, materializePrefixFn = null) {
		return { messages: this.composeContext(messages, materializePrefixFn) };
	}

	// Same visible-set definition as the worker yield path, evaluated at
	// annotation time (no in-flight call to exclude).
	countVisibleToolCalls(ctx = null) {
		try {
			const messages = this.composeContext(this.resolveSessionMessages(ctx));
			return extractVisibleToolCalls(
				messages,
				this.relaxRules,
				this.prefixPointer?.excludeToolCallIds ?? [],
			).length;
		} catch {
			return 0;
		}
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

	onBeforeCompact(event, ctx) {
		if (event?.customInstructions) return undefined;
		const contextWindow = Number(event?.contextWindow ?? this.host?.session?.contextWindowOf?.(ctx) ?? 0);
		const usageTokens = Number(event?.usageTokens ?? this.host?.session?.usageTokensOf?.(ctx) ?? 0);
		if (!(contextWindow > 0)) return undefined;
		const messages = this.composeContext(this.resolveSessionMessages(ctx));
		const planned = planPreCompaction(messages, this.relaxRules, { contextWindow, usageTokens });
		if (!planned.activated) return undefined;
		this.relaxRules = planned.relaxRules;
		return { cancel: true };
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

	collectTransplantMessages(sessionMessages = null, materializePrefixFn = null) {
		const rawMessages = Array.isArray(sessionMessages) && sessionMessages.length > 0
			? sessionMessages
			: this._ownAssistantRecords.map((record) => record.message);
		if (rawMessages.length === 0) return Object.freeze([]);
		const parentPrefix = this.materializeParentPrefix(materializePrefixFn);
		return buildWorkerTransplantMessages(rawMessages, {
			parentPrefix,
			birthReceipt: this.birthReceipt,
			scopeId: this._scopeId,
			role: this._workerRole,
			relaxRules: this.relaxRules,
			breakCallId: this._breakCallId,
		});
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
