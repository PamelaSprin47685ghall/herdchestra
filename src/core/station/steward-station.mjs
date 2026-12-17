// StewardStation: rich synchronous aggregate root for the main session.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Never imports WorkerStation or host modules.
// - Three-phase transitions: Compute -> Commit -> Tail-dispatch capability callback.

import { injectSystemPrompt } from "../prompts.mjs";
import { continueFeedback, errorResult, textResult } from "../results.mjs";
import {
	advanceCapKeys,
	createProjectionState,
	projectCapabilities,
	renderConsoleReceipt,
} from "../domain/capabilities.mjs";
import {
	defaultFeatures,
	mergeFeatures,
	parseFeatureEnv,
	parseHerdCommand,
} from "../domain/features.mjs";
import {
	claimWake,
	createFlightState,
	decideStop,
	resetFlight,
	resumeDispatch,
} from "../domain/flight.mjs";
import {
	DIRECT_PRODUCT_HINT,
	formatReports,
	stewardReceiptGuide,
	workerBirthReceipt,
} from "../domain/guidance.mjs";
import { classifyTaskCall } from "../domain/task-dispatch.mjs";
import {
	applyRelax,
	formatRelaxSummary,
	mergeRelaxRules,
	normalizeRelaxRules,
	planRelax,
	relaxOutcomeDetails,
} from "../domain/relax.mjs";
import { roleSpec } from "../domain/roles.mjs";
import { planStateRecord } from "../domain/state-delta.mjs";
import {
	abortAllRunning,
	attachPrefixPointer,
	createScopeLedger,
	drainReadyReports as drainLedgerReports,
	markScopeReady,
	peekReadyReports,
	pendingPrefixScopeIds,
	registerScope,
	restoreScopeLedger,
	serializeScopeLedger,
	workCounts,
} from "../domain/scope-ledger.mjs";
import {
	consumeToolWindowNotice,
	createToolWindowState,
	planFrozenToolWindow,
	resetToolWindowState,
} from "../domain/tool-window.mjs";
import {
	nativeStewardBoundary,
	withoutParkedGoal,
} from "../domain/transcript.mjs";
import {
	applyLazyTransplants,
	normalizeTransplants,
} from "../domain/transplant.mjs";

const MAX_PARKED_GOAL_IDS = 256;

function taskStartText(text, role) {
	return role === "scout" ? `${text}\n\n${DIRECT_PRODUCT_HINT}` : text;
}

function isOfficialGoalActive(status, enabled) {
	if (status === "active") return true;
	if (typeof status === "string" && status !== "") return false;
	return enabled === true;
}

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

export class StewardStation {
	constructor({
		host = {},
		tickets = {},
		env = process.env,
		restoredState = null,
		onLaunchQa = null,
		onPrefixCaptured = null,
		onWakeSteward = null,
		onWakeFlush = null,
		onCancelWake = null,
		onAbortWorkers = null,
		onPersist = null,
	} = {}) {
		this.host = host;
		this.tickets = tickets;
		this.onLaunchQa = onLaunchQa;
		this.onPrefixCaptured = onPrefixCaptured;
		this.onWakeSteward = onWakeSteward;
		this.onWakeFlush = onWakeFlush;
		this.onCancelWake = onCancelWake;
		this.onAbortWorkers = onAbortWorkers;
		this.onPersist = onPersist;

		const parsedEnv = parseFeatureEnv(env);
		const explicit = parsedEnv.ok ? parsedEnv.explicit : {};
		const restoredFeatures = restoredState?.features ?? defaultFeatures();
		this.features = mergeFeatures(restoredFeatures, explicit);

		this.flight = createFlightState();
		this.ledger = restoredState?.ledger
			? restoreScopeLedger(restoredState.ledger)
			: createScopeLedger();
		this.relaxRules = normalizeRelaxRules(restoredState?.relax);
		this.transplants = normalizeTransplants(restoredState?.transplants);
		// Incremental persistence bookkeeping (see domain/state-delta.mjs):
		// persist() appends deltas against this baseline instead of a fresh
		// full snapshot per mutation. A legacy restored snapshot has no
		// delta baseline (`hasDeltaBase=false`) and forces a checkpoint.
		this.persistBaseline = null;
		this.persistSeq = 0;
		this.persistSinceCheckpoint = 0;
		this.hasDeltaBase = false;
		this.projectionState = createProjectionState();
		this.toolWindow = createToolWindowState();
		this.turnProjection = null;
		this.terminatedTurn = false;
		this.wakeTokens = new Set();

		this.optedIn = false;
		this.officialGoalActive = false;
		this.goalFinished = false;
		this.modelGoal = null;
		this.lastOfficialGoalId = null;
		this.parkedGoalIds = new Set();
		this.lastError = null;
	}

	// -- Read-only identity & mode queries ----------------------------------

	role() {
		return "steward";
	}

	scopeId() {
		return "main";
	}

	stewardEngaged() {
		if (this.optedIn === true) return true;
		if (this.officialGoalActive && !this.goalFinished && !this.modelGoal) return true;
		const { runningCount, readyCount } = workCounts(this.ledger);
		return runningCount > 0 || readyCount > 0;
	}

	stewardMode() {
		if (!this.stewardEngaged()) return "native";
		return "dispatch";
	}

	modelSpec() {
		return "@task";
	}

	relaxRulesSnapshot() {
		return Object.freeze({ ...this.relaxRules });
	}

	transplantsSnapshot() {
		return this.transplants;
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

	composeVisibleContext(messages) {
		const cleaned = withoutParkedGoal(Array.isArray(messages) ? messages : [], this.parkedGoalIds);
		const spliced = applyLazyTransplants(cleaned, this.transplants);
		return applyRelax(spliced, this.relaxRules);
	}

	isReadOnlySubagent(ctx) {
		try {
			return this.host?.session?.isReadOnlySubagent?.(ctx) === true;
		} catch {
			return false;
		}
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

	shouldSuppressGoalContinuation() {
		if (!this.stewardEngaged()) return false;
		const { runningCount, readyCount } = workCounts(this.ledger);
		return (
			runningCount > 0 ||
			readyCount > 0 ||
			this.flight.phase === "parked" ||
			this.flight.wakePending === true ||
			this.wakeTokens.size > 0
		);
	}

	// -- Compaction-window tool freeze --------------------------------------

	freezeProviderTools(routeKey, tools) {
		return planFrozenToolWindow(this.toolWindow, { routeKey, tools });
	}

	resetToolWindow() {
		resetToolWindowState(this.toolWindow);
	}

	// -- Capability projection (single source of truth) ---------------------

	projectionFor(ctx) {
		const readOnly = this.isReadOnlySubagent(ctx);
		const { runningCount, readyCount } = workCounts(this.ledger);
		return projectCapabilities({
			stewardMode: this.stewardMode(),
			stewardRunning: runningCount,
			readOnly,
			scopeId: this.scopeId(),
			unreceived: runningCount + readyCount,
			hostToolNames: listHostToolNames(this.host, ctx),
			chinese: this.features.chinese,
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

	// -- Control-plane domain commands (Compute -> Commit -> Dispatch) ------

	beginTask(args, ctx, { callId = null } = {}) {
		// Classify first: plain native omp `task` calls (no Herdchestra role)
		// pass straight through to native `ctx.invokeTool` without engaging
		// Herdchestra or draining Steward's ledger unless Herdchestra scopes
		// are actually being dispatched.
		const classified = classifyTaskCall(args);
		if (classified.kind === "native") {
			return { kind: "native", nativeArgs: classified.nativeArgs };
		}

		// Drain ready reports before opening any new Herdchestra subscope.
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
				result: textResult(toolText, { result: { ready: true, reports: drained } }),
			};
		}

		if (classified.kind === "invalid") {
			return {
				kind: "error",
				result: errorResult(classified.code ?? "INVALID_TASK", classified.message),
			};
		}

		const normalizedModel = "@task";
		const workerThinking = null;

		const parentCapKeys = this.projectionState.lastCapKeys.length > 0
			? [...this.projectionState.lastCapKeys]
			: [...this.peekProjection(ctx).tools];

		// Phase 1 (Compute): register every Herdchestra item against a tentative ledger.
		let nextLedger = this.ledger;
		const launchSpecs = [];
		for (const item of classified.items) {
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
			const scopeId = registered.scopeId;
			const birthReceipt = workerBirthReceipt(scopeId, item.task, item.role);
			launchSpecs.push(
				Object.freeze({
					scopeId,
					role: item.role,
					task: item.task,
					label: registered.record.label,
					birthReceipt,
					parentCapKeys,
					workerModel: normalizedModel,
					workerThinking,
				}),
			);
		}

		// Phase 2 (Commit): commit state atomically before tail-dispatching tickets.
		const resumed = resumeDispatch(this.flight);
		this.flight = resumed.state;
		this.ledger = nextLedger;
		this.optedIn = true;
		this.persist();

		const single = launchSpecs.length === 1 ? launchSpecs[0] : null;
		const text = single
			? taskStartText(`${roleSpec(single.role).label} started: ${single.scopeId}`, single.role)
			: [
					...launchSpecs.map((spec) => `${roleSpec(spec.role).label} started: ${spec.scopeId}`),
					...(launchSpecs.some((spec) => spec.role === "scout") ? ["", DIRECT_PRODUCT_HINT] : []),
				].join("\n");

		const detailsResult = single
			? { started: true, scope: single.scopeId, role: single.role, model: normalizedModel }
			: {
					started: true,
					scopes: launchSpecs.map((spec) => ({
						scope: spec.scopeId,
						role: spec.role,
						model: normalizedModel,
					})),
				};

		const result = textResult(text, { result: detailsResult });

		// Phase 3 (Tail Dispatch): notify launch capability for each registered scope.
		const tickets = [];
		if (typeof this.onLaunchQa === "function") {
			for (const spec of launchSpecs) {
				tickets.push(this.onLaunchQa(spec, ctx));
			}
		}

		return {
			kind: "async",
			scopeId: single?.scopeId ?? launchSpecs[0].scopeId,
			role: single?.role ?? launchSpecs[0].role,
			launchSpec: single ?? launchSpecs[0],
			launchSpecs: Object.freeze(launchSpecs),
			nativeArgs: classified.nativeArgs,
			ticket: tickets[0] ?? null,
			tickets,
			result,
		};
	}

	beginTodo(args, ctx, options = {}) {
		return this.beginTask(args, ctx, options);
	}

	commitYield(args, ctx = null, options = {}) {
		return this.commitBreak(args, ctx, options);
	}

	commitBreak(args, ctx = null, { callId = null } = {}) {
		const excludeIds = new Set(this.parkedGoalIds);
		if (typeof callId === "string" && callId !== "") {
			excludeIds.add(callId);
			const hashIdx = callId.indexOf("#");
			if (hashIdx > 0) excludeIds.add(callId.slice(0, hashIdx));
		}
		// Align against the exact context visible to the model (including lazily
		// transplanted subscope records and current relax rules).
		const visibleMessages = this.composeVisibleContext(this.resolveSessionMessages(ctx));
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
		this.persist();
		return {
			ok: true,
			exitedScope: false,
			aligned: plan.aligned,
			relaxRules: this.relaxRules,
			result: textResult(summary, { result: outcome }),
		};
	}

	// -- Lazy prefix capture & subscope settlement --------------------------

	capturePendingPrefixes(capturePointerFn) {
		const pendingIds = pendingPrefixScopeIds(this.ledger);
		if (pendingIds.length === 0) return [];
		if (typeof capturePointerFn !== "function") return [];
		const relaxSnapshot = this.relaxRulesSnapshot();
		const transplantsSnapshot = this.transplantsSnapshot();
		const rawPointer = capturePointerFn({
			scopeIds: pendingIds,
			parkedGoalIds: this.parkedGoalIds,
			relaxRules: relaxSnapshot,
			transplants: transplantsSnapshot,
		});
		if (!rawPointer) return [];
		const rawTransplants = Array.isArray(rawPointer.transplants) ? rawPointer.transplants : [];
		const pointer = Object.freeze({
			...rawPointer,
			relaxRules: mergeRelaxRules(rawPointer.relaxRules, relaxSnapshot),
			transplants:
				rawTransplants.length >= transplantsSnapshot.length
					? rawTransplants
					: transplantsSnapshot,
		});
		const attached = attachPrefixPointer(this.ledger, pendingIds, pointer);
		this.ledger = attached.ledger;
		if (attached.attachedIds.length === 0) return [];
		const captures = attached.attachedIds.map((scopeId) => ({ scopeId, pointer }));
		// Tail position: release awaiting async worker tickets.
		this.onPrefixCaptured?.(captures);
		return captures;
	}

	settleQaResult(scopeId, outcome, ctx = null) {
		const marked = markScopeReady(this.ledger, scopeId, outcome);
		if (!marked.ok) return { ok: false, code: marked.code, woke: false };
		this.ledger = marked.ledger;
		const { runningCount, readyCount } = workCounts(this.ledger);
		const claimed = claimWake(this.flight, readyCount > 0);
		if (claimed.ok) this.flight = claimed.state;
		this.persist();
		if (claimed.ok) {
			// Tail position: wake the parked outer Steward exactly once (with
			// remaining runningCount so engine can coalesce or flush immediately).
			this.onWakeSteward?.({ ctx, station: this, runningCount });
		} else if (runningCount === 0 && this.flight.phase === "parked" && this.flight.wakePending) {
			// The last running worker settled during an active coalesce window -> flush immediately.
			this.onWakeFlush?.({ ctx, station: this });
		}
		return { ok: true, record: marked.record, woke: claimed.ok };
	}

	peekReadyReportText() {
		return formatReports(peekReadyReports(this.ledger));
	}

	drainReadyReports({ anchorKind = "user", anchorText = null, anchorToolCallId = null } = {}) {
		const resumed = resumeDispatch(this.flight);
		if (resumed.ok) this.flight = resumed.state;
		const { ledger, reports } = drainLedgerReports(this.ledger);
		this.ledger = ledger;
		if (reports.length === 0) return "";

		// Intersect every settled subscope's relax rules monotonically into main
		// and collect its cleaned working record for outbound lazy transplanting.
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

		const wakeText = formatReports(reports);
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

		this.persist();
		return wakeText;
	}

	resumeDispatchFromWake() {
		const resumed = resumeDispatch(this.flight);
		if (resumed.ok) this.flight = resumed.state;
		return resumed.ok;
	}

	// -- Native Goal coordination -------------------------------------------

	noteStewardPark(callId) {
		if (typeof callId !== "string" || callId === "") return;
		this.parkedGoalIds.add(callId);
		if (this.parkedGoalIds.size > MAX_PARKED_GOAL_IDS) {
			this.parkedGoalIds.delete(this.parkedGoalIds.values().next().value);
		}
	}

	beginNativeModelGoal() {
		const marker = { id: null };
		this.modelGoal = marker;
		return marker;
	}

	endNativeModelGoalAttempt(marker, accepted) {
		if (!accepted && !this.officialGoalActive && this.modelGoal === marker) {
			this.modelGoal = null;
		}
	}

	noteUserGoalInput(text) {
		if (typeof text === "string" && /^\/goal\s+(set\s+\S|resume(?:\s|$))/i.test(text.trim())) {
			this.modelGoal = null;
		}
	}

	syncOfficialGoalState(status, enabled, goalId = null) {
		if (status === "paused" || status === "dropped") {
			const resumed = resumeDispatch(this.flight);
			if (resumed.ok) this.flight = resumed.state;
		}
		this.officialGoalActive = isOfficialGoalActive(status, enabled);
		if (this.officialGoalActive) {
			this.goalFinished = false;
			if (this.modelGoal && goalId) {
				if (this.modelGoal.id && this.modelGoal.id !== goalId) this.modelGoal = null;
				else this.modelGoal.id = goalId;
			}
		} else if (status === "complete" || status === "completed" || status === "dropped") {
			this.goalFinished = true;
			this.modelGoal = null;
		}
		if (typeof goalId === "string" && goalId !== "") {
			this.lastOfficialGoalId = goalId;
		}
		return this.officialGoalActive;
	}

	onOfficialGoalUpdated(goal, state = null) {
		const status = goal?.status ?? state?.goal?.status ?? null;
		const goalId = goal?.id ?? state?.goal?.id ?? null;
		return this.syncOfficialGoalState(status, state?.enabled ?? status === "active", goalId);
	}

	onOfficialModeChanged(_previousGoal, nextGoal) {
		const status = nextGoal?.status ?? (typeof nextGoal === "string" ? nextGoal : null);
		const goalId = nextGoal?.id ?? null;
		return this.syncOfficialGoalState(status, status === "active", goalId);
	}

	checkGoalToolCall(op, ctx = null) {
		if (!this.stewardEngaged()) return { allowed: true };
		if (op !== "complete") return { allowed: true };
		const decision = decideStop(this.flight, {
			...workCounts(this.ledger),
			goalActive: !this.goalFinished && this.officialGoalActive,
			completeGoal: true,
		});
		this.flight = decision.state;
		if (decision.action === "park") {
			// Ensure any async subscope created in this same turn gets its prefix even if
			// the loop stops immediately on stewardPark without another context call.
			this.capturePendingPrefixesFromHost(ctx);
			return { allowed: false, park: true };
		}
		if (decision.action === "nudge") {
			return { allowed: false, reason: decision.reason };
		}
		if (decision.action === "drain") {
			return { allowed: false, reason: "Accept the ready subscope records before closing Goal." };
		}
		return { allowed: true };
	}

	// -- Receipt generation & host event gatekeepers ------------------------

	prepareReceipt(ctx, previous = null, historyPrefix = null) {
		if (this.isReadOnlySubagent(ctx)) return null;
		if (!this.stewardEngaged()) {
			const messages = Array.isArray(historyPrefix) ? historyPrefix : [];
			return nativeStewardBoundary(messages);
		}
		const projection = this.projectionFor(ctx);
		this.freezeTurnProjection(projection);
		const toolNotice = consumeToolWindowNotice(this.toolWindow);
		if (
			!toolNotice &&
			previous?.herdSkill === true &&
			typeof previous.capSig === "string" &&
			previous.capSig === projection.signature
		) {
			return previous;
		}
		const removedKeys = advanceCapKeys(this.projectionState, projection.tools);
		const baseText = renderConsoleReceipt(projection, {
			removedKeys,
			chinese: this.features.chinese,
		});
		const guide = stewardReceiptGuide(projection.mode);
		const parts = [baseText];
		if (guide) parts.push(guide);
		if (toolNotice) parts.push(toolNotice);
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
		if (this.isReadOnlySubagent(ctx)) return result;
		this.resetTurnTerminated();
		this.resetTurnProjection();
		return result;
	}

	onContext(messages, ctx, options = null) {
		const original = Array.isArray(messages) ? messages : [];
		if (this.isReadOnlySubagent(ctx)) return { messages: original };
		const cleaned = withoutParkedGoal(original, this.parkedGoalIds);
		// Primary fork-point capture: once async todo tool(s) finished and the parent
		// prepares its next LLM request, capture the exact disk pointer (or memory fallback)
		// BEFORE splicing transplants or applying relax to `cleaned` so trailing message
		// matching stays aligned with disk, while stamping `relaxRules` and `transplants`
		// onto the pointer for recursive child inheritance.
		const captureFn =
			typeof options?.capturePointer === "function"
				? options.capturePointer
				: typeof this.host?.prefix?.capture === "function"
					? () =>
							this.host.prefix.capture(
								ctx,
								cleaned,
								this.parkedGoalIds,
								this.relaxRulesSnapshot(),
								this.transplantsSnapshot(),
							)
					: null;
		if (captureFn && this.hasPendingPrefixCaptures()) {
			this.capturePendingPrefixes(captureFn);
		}
		const spliced = applyLazyTransplants(cleaned, this.transplants);
		return { messages: applyRelax(spliced, this.relaxRules) };
	}

	onAssistantMessage(_message, _ctx) {
		return undefined;
	}

	onMessageEnd(_event, _ctx) {
		return undefined;
	}

	capturePendingPrefixesFromHost(ctx) {
		if (!this.hasPendingPrefixCaptures()) return [];
		const capture = this.host?.prefix?.capture;
		if (typeof capture !== "function") return [];
		return this.capturePendingPrefixes(() =>
			capture(
				ctx,
				null,
				this.parkedGoalIds,
				this.relaxRulesSnapshot(),
				this.transplantsSnapshot(),
			),
		);
	}

	onAgentEnd(ctx, event = null) {
		// Deadlock guard: if the parent emitted todo + terminal park/stop in
		// the same turn and never entered another context hook, release pending workers now.
		this.capturePendingPrefixesFromHost(ctx);
		// When omp defers `session_stop` while background subagents/jobs are active
		// (`awaitingAsyncWork: true`), transition outer Steward into `parked`
		// (or schedule a wake immediately if a report already landed) so settling
		// workers reliably wake the Steward.
		if (event?.awaitingAsyncWork === true && this.stewardEngaged()) {
			const { runningCount, readyCount } = workCounts(this.ledger);
			if (readyCount > 0) {
				if (this.flight.phase === "parked" && this.flight.wakePending === true) {
					if (runningCount === 0) {
						this.onWakeFlush?.({ ctx, station: this });
					}
					return undefined;
				}
				if (this.flight.phase !== "parked") {
					const parked = decideStop(this.flight, {
						runningCount: Math.max(runningCount, 1),
						readyCount: 0,
						goalActive: !this.goalFinished && this.officialGoalActive,
						completeGoal: false,
					});
					this.flight = parked.state;
				}
				const claimed = claimWake(this.flight, true);
				if (claimed.ok) {
					this.flight = claimed.state;
					this.onWakeSteward?.({ ctx, station: this, runningCount });
				}
			} else if (runningCount > 0 && this.flight.phase === "dispatch") {
				const parked = decideStop(this.flight, {
					runningCount,
					readyCount: 0,
					goalActive: !this.goalFinished && this.officialGoalActive,
					completeGoal: false,
				});
				this.flight = parked.state;
			}
		}
		return undefined;
	}

	onSessionStop(ctx, evidence = null) {
		this.capturePendingPrefixesFromHost(ctx);
		if (evidence?.officialGoalActive === true && !this.officialGoalActive && !this.goalFinished) {
			this.syncOfficialGoalState("active", true);
		} else if (evidence?.officialGoalActive === false && this.officialGoalActive) {
			this.syncOfficialGoalState(null, false);
		}
		if (!this.stewardEngaged()) return undefined;
		if (evidence?.signal?.aborted || evidence?.reason === "error" || evidence?.reason === "aborted") {
			return undefined;
		}
		const decision = decideStop(this.flight, {
			...workCounts(this.ledger),
			goalActive: !this.goalFinished && (evidence?.officialGoalActive ?? this.officialGoalActive),
			hostAwaitingAsyncWork: evidence?.hostAwaitingAsyncWork === true,
			completeGoal: false,
		});
		this.flight = decision.state;
		if (decision.action === "drain") return continueFeedback(this.drainReadyReports({ anchorKind: "user" }));
		if (decision.action === "nudge") return continueFeedback(decision.reason);
		if (decision.action === "await-host") return undefined;
		if (decision.action === "stop") this.optedIn = false;
		return undefined;
	}

	onUserAbort(ctx, evidence = null) {
		const reason = typeof evidence?.reason === "string" && evidence.reason !== ""
			? evidence.reason
			: "aborted by user";
		this.optedIn = false;
		this.wakeTokens.clear();
		this.flight = resetFlight();
		const { ledger, abortedIds } = abortAllRunning(this.ledger, reason);
		this.ledger = ledger;
		this.persist();
		// Tail position: cancel any pending coalesce wake timer and running workers.
		this.onCancelWake?.(this);
		if (abortedIds.length > 0) {
			this.onAbortWorkers?.(abortedIds, reason, ctx);
		}
		return { abortedIds };
	}

	onSessionSwitch(event, _ctx) {
		this.resetTurnTerminated();
		this.resetTurnProjection();
		resetToolWindowState(this.toolWindow);
		if (event?.reason === "handoff" || event?.handoff === true) {
			this.relaxRules = normalizeRelaxRules(null);
			this.transplants = normalizeTransplants(null);
		}
		this.syncOfficialGoalState(null, false);
		this.wakeTokens.clear();
		this.onCancelWake?.(this);
		return undefined;
	}

	onSessionCompact(_ctx) {
		this.resetTurnTerminated();
		this.resetTurnProjection();
		resetToolWindowState(this.toolWindow);
		this.transplants = normalizeTransplants(null);
		this.persist();
		return undefined;
	}

	onHerdCommand(args) {
		const parsed = parseHerdCommand(args, this.features);
		if (parsed.kind === "refuse") return { ok: false, ...parsed };
		if (parsed.kind === "set") {
			this.features[parsed.feature] = parsed.state;
			this.persist();
			if (parsed.text && this.tickets?.canPrompt && typeof this.tickets?.prompt === "function") {
				this.tickets.prompt(parsed.text);
			}
		}
		return {
			ok: true,
			...parsed,
		};
	}

	// -- Persistence --------------------------------------------------------

	serializeState() {
		return {
			version: 1,
			features: { ...this.features },
			ledger: serializeScopeLedger(this.ledger),
			relax: { ...this.relaxRules },
			transplants: this.transplants.map((batch) => ({
				anchorKind: batch.anchorKind,
				anchorText: batch.anchorText,
				anchorToolCallId: batch.anchorToolCallId,
				exitPromptText: batch.exitPromptText,
				scopes: batch.scopes.map((scope) => ({
					scopeId: scope.scopeId,
					role: scope.role,
					messages: scope.messages.map((m) => structuredClone(m)),
				})),
			})),
		};
	}

	persist() {
		if (typeof this.onPersist !== "function") return false;
		try {
			const snapshot = this.serializeState();
			const planned = planStateRecord(this.persistBaseline, snapshot, {
				seq: this.persistSeq + 1,
				sinceCheckpoint: this.persistSinceCheckpoint,
				hasBase: this.hasDeltaBase,
			});
			if (planned.record === null) return true; // nothing changed
			this.onPersist(planned.record);
			// Commit bookkeeping only after a successful append: a failed
			// persist retries as a bigger delta (or checkpoint) next time.
			this.persistBaseline = snapshot;
			this.hasDeltaBase = true;
			this.persistSeq += 1;
			this.persistSinceCheckpoint = planned.checkpoint ? 0 : this.persistSinceCheckpoint + 1;
			return true;
		} catch (error) {
			this.lastError = String(error?.message ?? error);
			this.host?.report?.record?.("persist", error);
			return false;
		}
	}
}
