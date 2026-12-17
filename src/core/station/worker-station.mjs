// WorkerStation: rich synchronous aggregate root for one asynchronous subscope.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Completely decoupled from StewardStation (zero cross-station imports).
// - Lazily prepends the parent's fork-point prefix on every context hook without
//   copying parent history into this sub-session's own JSONL.

import { injectSystemPrompt } from "../prompts.mjs";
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
	normalizeRelaxRules,
	planRelax,
	relaxOutcomeDetails,
} from "../domain/relax.mjs";
import { normalizeRole, roleSpec } from "../domain/roles.mjs";
import { roleRestrictionWarning } from "../domain/tool-policy.mjs";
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

export const MAX_RETURN_NUDGES = 2;

function listHostToolNames(host, ctx) {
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

export class WorkerStation {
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
		this._scopeId = scopeId;
		this._workerRole = normalizeRole(workerRole);
		this.prefixPointer = prefixPointer;
		this.prefixRetired = false;
		this.relaxRules = normalizeRelaxRules(prefixPointer?.relaxRules);
		this.birthReceipt = typeof birthReceipt === "string" ? birthReceipt : "";
		this.host = host;
		this.chinese = chinese === "off" ? "off" : "on";
		this.materializePrefix = materializePrefix;

		this.projectionState = createProjectionState(parentCapKeys);
		this.turnProjection = null;
		this.terminatedTurn = false;
		this.returnNudges = 0;
		this.delivered = false;
		this._deliveredReport = null;
		this._yieldPayload = null;
		this._breakCallId = null;
		this._ownAssistantRecords = [];
		this.aborted = false;
	}

	// -- Identity & state queries -------------------------------------------

	role() {
		return "worker";
	}

	workerRole() {
		return this._workerRole;
	}

	scopeId() {
		return this._scopeId;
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

	relaxRulesSnapshot() {
		return Object.freeze({ ...this.relaxRules });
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

	// -- Capability projection ----------------------------------------------

	projectionFor(ctx) {
		return projectCapabilities({
			stewardMode: "worker",
			workerRole: this._workerRole,
			stewardRunning: 0,
			readOnly: false,
			scopeId: this._scopeId,
			unreceived: 0,
			hostToolNames: listHostToolNames(this.host, ctx),
			chinese: this.chinese,
		});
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

	// -- Worker control transitions -----------------------------------------

	roleLabel() {
		return roleSpec(this._workerRole).label;
	}

	beginTask() {
		const spec = roleSpec(this._workerRole);
		return {
			kind: "restricted",
			result: textResult(
				roleRestrictionWarning(
					"task",
					spec.mode,
					`Only the outer Steward may dispatch. ${spec.label} workers cannot delegate; use yield({ data, error, key, relax }) to exit this subscope.`,
				),
				{
					result: {
						restricted: true,
						allowed: false,
						tool: "task",
						role: this._workerRole,
					},
				},
			),
		};
	}

	beginTodo() {
		return this.beginTask();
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

		// Align against the full context visible to the worker (inherited parent
		// prefix + worker's own turns) so common-prefix rules and subscope-own
		// rules align identically to what the model saw.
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
		// Optimistic role restriction: the gateway attaches the reminder warning
		// after the call runs; do not block the goal operation here.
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

	onBeforeAgentStart(event) {
		const prompt = injectSystemPrompt(event?.systemPrompt);
		const result = prompt !== event?.systemPrompt ? { systemPrompt: prompt } : undefined;
		this.resetTurnTerminated();
		this.resetTurnProjection();
		return result;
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
		const ownMessages = Array.isArray(messages) ? messages : [];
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

	onContext(messages, _ctx, materializePrefixFn = null) {
		return { messages: this.composeContext(messages, materializePrefixFn) };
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
