// WorkerStation: child-scope specialization of ScopeStation.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Completely decoupled from StewardStation (zero cross-station imports).
// - Inherits unified child dispatch, prefix capture, settlement, and lazy
//   transplant machinery from ScopeStation, adding only parent-prefix
//   materialization, worker `yield` exit, and own-prose extraction.

import { errorResult, textResult } from "../results.mjs";
import {
	advanceCapKeys,
	createProjectionState,
	projectCapabilities,
	renderConsoleReceipt,
} from "../domain/capabilities.mjs";
import { stewardReceiptGuide } from "../domain/guidance.mjs";
import { composeChildContextMessages } from "../domain/prefix-pointer.mjs";
import {
	applyRelax,
	formatRelaxSummary,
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
		onLaunchQa = null,
		onPrefixCaptured = null,
		onWakeSteward = null,
		onWakeFlush = null,
		onCancelWake = null,
		onAbortWorkers = null,
	} = {}) {
		if (typeof scopeId !== "string" || scopeId.trim() === "") {
			throw new TypeError("WorkerStation requires a non-empty scopeId.");
		}
		super({
			scopeId,
			host,
			relaxRules: prefixPointer?.relaxRules,
			onLaunchQa,
			onPrefixCaptured,
			onWakeSteward,
			onWakeFlush,
			onCancelWake,
			onAbortWorkers,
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
		const { runningCount, readyCount } = this.workSummary();
		return projectCapabilities({
			stewardMode: "worker",
			workerRole: this._workerRole,
			stewardRunning: runningCount,
			readOnly: false,
			scopeId: this._scopeId,
			unreceived: runningCount + readyCount,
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

		const excludeIds = new Set(this.prefixPointer?.excludeToolCallIds ?? []);
		if (typeof callId === "string" && callId !== "") {
			excludeIds.add(callId);
			const hashIdx = callId.indexOf("#");
			if (hashIdx > 0) excludeIds.add(callId.slice(0, hashIdx));
		}

		const visibleMessages = this.composeContext(this.resolveSessionMessages(ctx));
		const plan = planRelax(args?.relax, {
			messages: visibleMessages,
			existingRules: this.relaxRules,
			excludeCallIds: excludeIds,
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
		const projection = this.projectionFor(ctx);
		this.freezeTurnProjection(projection);
		if (
			previous?.herdSkill === true &&
			typeof previous.capSig === "string" &&
			previous.capSig === projection.signature
		) {
			return previous;
		}
		const removedKeys = advanceCapKeys(this.projectionState, projection.tools);
		const baseText = renderConsoleReceipt(projection, {
			removedKeys,
			chinese: this.chinese,
		});
		const guide = stewardReceiptGuide(projection.mode);
		return {
			role: "user",
			content: [{ type: "text", text: guide ? `${baseText}\n${guide}` : baseText }],
			attribution: "agent",
			timestamp: Date.now(),
			herdSkill: true,
			capSig: projection.signature,
			capKeys: [...projection.tools],
		};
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
		this.capturePendingPrefixesFromHost(ctx, Array.isArray(messages) ? messages : []);
		return { messages: this.composeContext(messages, materializePrefixFn) };
	}

	onAgentEnd(ctx, event = null) {
		this.capturePendingPrefixesFromHost(ctx);
		this.parkForAwaitingAsyncWork(ctx, event);
		return undefined;
	}

	onSessionCompact(_ctx) {
		this.prefixRetired = true;
		this.resetTurnTerminated();
		this.resetTurnProjection();
		return undefined;
	}

	onSessionSwitch(_event, _ctx) {
		this.prefixRetired = true;
		this.resetTurnTerminated();
		this.resetTurnProjection();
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
