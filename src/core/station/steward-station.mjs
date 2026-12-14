// StewardStation: rich synchronous aggregate root for the main session.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Never imports WorkerStation or host modules.
// - Three-phase transitions: Compute -> Commit -> Tail-dispatch capability callback.

import { injectSystemPrompt, stewardConstitutionBlock } from "../prompts.mjs";
import { continueFeedback, errorResult, textResult } from "../results.mjs";
import {
	advanceCapKeys,
	createProjectionState,
	projectCapabilities,
	renderConsoleReceipt,
	resetModeGuide,
	settleModeGuide,
	shouldEmitModeGuide,
	shouldEmitStewardConstitution,
} from "../domain/capabilities.mjs";
import {
	defaultFeatures,
	mergeFeatures,
	modelFeatureForMode,
	parseFeatureEnv,
	parseHerdCommand,
	parseModelSpec,
} from "../domain/features.mjs";
import {
	claimWake,
	createFlightState,
	decideStop,
	enterSyncScope,
	exitSyncScope,
	isSyncPhase,
	resetFlight,
	resumeDispatch,
	syncRoleForPhase,
	transitionSyncScope,
} from "../domain/flight.mjs";
import {
	DIRECT_PRODUCT_HINT,
	formatReports,
	stewardCompactGuide,
	stewardReceiptGuide,
	workerBirthReceipt,
} from "../domain/guidance.mjs";
import {
	RELAX_NONE,
	alignRelaxEntries,
	applyRelax,
	extractVisibleToolCalls,
	mergeRelaxRules,
	normalizeRelaxRules,
	parseRelaxList,
} from "../domain/relax.mjs";
import { isValidRole, roleSpec } from "../domain/roles.mjs";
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

const MAX_PARKED_GOAL_IDS = 256;

const SYNC_ENTER_TEXT = Object.freeze({
	steward:
		"Entered sync Steward investigation in this same session so the verbatim files you read stay in the shared transcript prefix for upcoming edits and downstream branches (use async Steward instead if you only want concise conclusions). Read target edit regions with explicit line ranges (path:start-end) or :raw—bare read on code files returns folded declarations only. Async reports wait until break.",
	devops:
		"Entered sync DevOps in this same session: every earlier read, grep, and tool result from Steward investigation above is STILL live in your context. Do NOT re-read unchanged files on turn 1 or repeat bare read calls; edit directly from the lines already in context, and read only specific omitted line ranges (path:start-end or :raw) when an earlier bare read folded a function body. Async reports wait until break.",
	qa: "Entered sync QA in this same session: every earlier read, grep, and tool result above is STILL live in your context. Do NOT re-read unchanged files on turn 1; write or run adversarial behavioral verification tests in your assigned test files, then call break with concrete evidence. Async reports wait until break.",
});

function todoStartText(text, role) {
	return role === "steward" ? `${text}\n\n${DIRECT_PRODUCT_HINT}` : text;
}

function isOfficialGoalActive(status, enabled) {
	if (status === "active") return true;
	if (typeof status === "string" && status !== "") return false;
	return enabled === true;
}

function isAbnormalOrPendingToolEnd(event) {
	if (event?.signal?.aborted === true) return true;
	if (event?.reason === "error" || event?.reason === "aborted") return true;
	const messages = Array.isArray(event?.messages) ? event.messages : null;
	if (!messages || messages.length === 0) return false;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		if (message.stopReason === "error" || message.stopReason === "aborted") return true;
		if (
			Array.isArray(message.content) &&
			message.content.some((block) => block?.type === "toolCall" || block?.type === "tool_use")
		) {
			return true;
		}
		return false;
	}
	return false;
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
		onSyncScopeNudge = null,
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
		this.onSyncScopeNudge = onSyncScopeNudge;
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
		return this.flight.phase === "parked" ? "dispatch" : this.flight.phase;
	}

	modelSpecForMode(mode) {
		const feature = modelFeatureForMode(mode);
		if (!feature) return "inherit";
		return this.features[feature] ?? "inherit";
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

	beginJsCall(ctx) {
		const live = this.projectionFor(ctx);
		if (!this.turnProjection) return live;
		return Object.freeze({
			...live,
			mode: this.turnProjection.mode,
			tools: this.turnProjection.tools,
			signature: this.turnProjection.signature,
		});
	}

	// -- Control-plane domain commands (Compute -> Commit -> Dispatch) ------

	beginTodo(args, ctx) {
		const phase = this.stewardMode();
		if (isSyncPhase(phase)) {
			return {
				kind: "error",
				result: errorResult(
					"DISPATCH_OUTSIDE_ONLY",
					"Only the outer Steward may dispatch. Break out of this scope first.",
				),
			};
		}

		// Drain ready reports before opening any new work.
		const drained = this.drainReadyReports();
		if (drained) {
			return {
				kind: "drain",
				result: textResult(drained, { result: { ready: true, reports: drained } }),
			};
		}

		const mode = args?.mode;
		const role = args?.role;
		const task = typeof args?.task === "string" ? args.task.trim() : "";
		if (!task || (mode !== "sync" && mode !== "async")) {
			return {
				kind: "error",
				result: errorResult("INVALID_TODO", "Provide a non-empty task and choose async or sync."),
			};
		}

		if (!isValidRole(role)) {
			return {
				kind: "error",
				result: errorResult("INVALID_TODO", "Todo requires role steward, qa, or devops."),
			};
		}

		const rawModel = this.modelSpecForMode(mode);
		const parsedModel = parseModelSpec(rawModel);
		const normalizedModel = parsedModel.ok ? parsedModel.normalized : "inherit";

		if (mode === "sync") {
			// Resume from parked if needed before entering sync scope.
			const resumed = resumeDispatch(this.flight);
			const entered = enterSyncScope(resumed.state, role);
			if (!entered.ok) {
				return {
					kind: "error",
					result: errorResult("SCOPE_BUSY", "Cannot start another synchronous scope."),
				};
			}
			this.flight = entered.state;
			this.optedIn = true;
			resetModeGuide(this.projectionState);
			this.persist();
			return {
				kind: "sync",
				role,
				modelSpec: normalizedModel,
				result: textResult(todoStartText(SYNC_ENTER_TEXT[role], role), {
					result: {
						mode: "sync",
						role,
						sameSession: true,
						model: normalizedModel,
					},
				}),
			};
		}

		// Async mode: orthogonal Steward / QA / DevOps worker, path-free scope id allocation.
		const workerThinking = parsedModel.ok ? parsedModel.thinking : null;

		const requestedName =
			typeof args?.name === "string" && args.name.trim() !== ""
				? args.name
				: typeof args?.label === "string" && args.label.trim() !== ""
					? args.label
					: typeof args?.path === "string" && args.path.trim() !== ""
						? args.path
						: null;

		const registered = registerScope(this.ledger, { task, name: requestedName, role });
		if (!registered.ok) {
			return {
				kind: "error",
				result: errorResult("INVALID_TODO", "Failed to register asynchronous worker scope."),
			};
		}

		// Commit state atomically before tail-dispatching the async worker ticket.
		const resumed = resumeDispatch(this.flight);
		this.flight = resumed.state;
		this.ledger = registered.ledger;
		this.optedIn = true;
		this.persist();

		const scopeId = registered.scopeId;
		const birthReceipt = workerBirthReceipt(scopeId, task, role);
		const parentCapKeys = this.projectionState.lastCapKeys.length > 0
			? [...this.projectionState.lastCapKeys]
			: [...this.peekProjection(ctx).tools];
		const launchSpec = Object.freeze({
			scopeId,
			role,
			task,
			label: registered.record.label,
			birthReceipt,
			parentCapKeys,
			workerModel: normalizedModel,
			workerThinking,
		});

		const result = textResult(todoStartText(`${roleSpec(role).label} started asynchronously: ${scopeId}`, role), {
			result: { started: true, scope: scopeId, role, model: normalizedModel },
		});

		// Tail position: notify launch capability if directly wired.
		const ticket = typeof this.onLaunchQa === "function" ? this.onLaunchQa(launchSpec, ctx) : null;
		return { kind: "async", scopeId, role, launchSpec, ticket, result };
	}

	commitBreak(args) {
		if (!this.stewardEngaged() || !isSyncPhase(this.flight.phase)) {
			return {
				ok: false,
				result: errorResult(
					"NO_SCOPE",
					this.stewardEngaged()
						? "Enter a scope with todo first."
						: "No Herdchestra scope is active. Reply normally; only use todo if you need to opt in.",
				),
			};
		}

		// Phase 1 (Compute): validate optional `next` before mutating station state.
		const hasNext = args?.next !== undefined && args?.next !== null;
		let nextRole = null;
		let nextTask = "";
		if (hasNext) {
			if (typeof args.next !== "object" || Array.isArray(args.next)) {
				return {
					ok: false,
					result: errorResult(
						"INVALID_NEXT",
						"break.next must be an object with role (steward, qa, or devops) and a non-empty task.",
					),
				};
			}
			nextRole = args.next.role;
			nextTask = typeof args.next.task === "string" ? args.next.task.trim() : "";
			if (!isValidRole(nextRole) || nextTask === "") {
				return {
					ok: false,
					result: errorResult(
						"INVALID_NEXT",
						"break.next requires role steward, qa, or devops and a non-empty task.",
					),
				};
			}
		}

		const previousRole = syncRoleForPhase(this.flight.phase);
		const report = typeof args?.report === "string" ? args.report.trim() : "";
		const { readyCount } = workCounts(this.ledger);

		// Atomic sibling transition when `next` is supplied and no async reports wait.
		if (hasNext && readyCount === 0) {
			const transitioned = transitionSyncScope(this.flight, nextRole);
			if (!transitioned.ok) {
				return { ok: false, result: errorResult("NO_SCOPE", "Enter a scope with todo first.") };
			}
			const rawModel = this.modelSpecForMode("sync");
			const parsedModel = parseModelSpec(rawModel);
			const normalizedModel = parsedModel.ok ? parsedModel.normalized : "inherit";

			// Phase 2 (Commit): switch phase atomically without leaving an outer gap.
			this.flight = transitioned.state;
			this.optedIn = true;
			resetModeGuide(this.projectionState);
			this.persist();

			return {
				ok: true,
				previousRole,
				transitioned: true,
				role: nextRole,
				modelSpec: normalizedModel,
				result: textResult(
					`Switched directly from sync ${previousRole} to sync ${nextRole} in this same session.\n${SYNC_ENTER_TEXT[nextRole]}`,
					{
						result: {
							mode: "sync",
							role: nextRole,
							previousRole,
							transitioned: true,
							sameSession: true,
							model: normalizedModel,
							task: nextTask,
							...(report ? { report } : {}),
						},
					},
				),
			};
		}

		const exited = exitSyncScope(this.flight);
		if (!exited.ok) {
			return { ok: false, result: errorResult("NO_SCOPE", "Enter a scope with todo first.") };
		}
		this.flight = exited.state;
		resetModeGuide(this.projectionState);

		const drained = this.drainReadyReports();
		this.persist();

		// When `next` was requested while ready async reports waited in `readyQueue`,
		// refuse the direct jump WITHOUT error: ignore `next`, exit to outer Steward,
		// and inject the settled reports so the LLM can either reopen immediately or adapt.
		if (hasNext) {
			const content = [
				{
					type: "text",
					text: `Scope exited in this same session. Skipped next (${nextRole}) because ready async reports arrived—you are now in outer Steward. Review the reports below, then open the next todo immediately or adapt.`,
				},
			];
			if (drained) content.push({ type: "text", text: drained });

			return {
				ok: true,
				previousRole,
				transitioned: false,
				nextSkipped: true,
				result: {
					content,
					details: {
						result: {
							mode: "dispatch",
							nextSkipped: true,
							nextSkippedReason: "READY_REPORTS_PENDING",
							requestedNext: { role: nextRole, task: nextTask },
							next: "Review ready reports, then open the next todo or adapt.",
							...(report ? { report } : {}),
							...(drained ? { reports: drained } : {}),
						},
					},
				},
			};
		}

		const content = [
			{
				type: "text",
				text: "Scope exited in this same session (all prior read/grep results remain in context). Open the next todo now.",
			},
		];
		if (drained) content.push({ type: "text", text: drained });

		return {
			ok: true,
			previousRole,
			transitioned: false,
			result: {
				content,
				details: {
					result: {
						mode: "dispatch",
						next: "Use todo for the next scope.",
						...(report ? { report } : {}),
						...(drained ? { reports: drained } : {}),
					},
				},
			},
		};
	}

	commitRelax(args, ctx, { callId = null } = {}) {
		const phase = this.stewardMode();
		if (isSyncPhase(phase)) {
			return {
				ok: false,
				result: errorResult(
					"DISPATCH_OUTSIDE_ONLY",
					"relax is available outside a scope (after break and before todo). Break out of this scope first.",
				),
			};
		}

		const parsed = parseRelaxList(args?.ol);
		if (!parsed.ok) {
			return {
				ok: false,
				result: errorResult(parsed.code, parsed.message),
			};
		}

		const excludeIds = new Set(this.parkedGoalIds);
		if (typeof callId === "string" && callId !== "") excludeIds.add(callId);
		const rawMessages = this.resolveSessionMessages(ctx);
		const visibleCalls = extractVisibleToolCalls(rawMessages, this.relaxRules, excludeIds);
		const aligned = alignRelaxEntries(visibleCalls, parsed.entries);

		this.relaxRules = mergeRelaxRules(this.relaxRules, aligned.incomingRules);
		this.persist();

		let activeNone = 0;
		let activeReplace = 0;
		for (const rule of Object.values(this.relaxRules)) {
			if (rule === RELAX_NONE) activeNone += 1;
			else activeReplace += 1;
		}

		const summary = [
			`Relaxed context view (non-destructive; tightest rules retained): matched ${aligned.matched}/${visibleCalls.length} visible tool calls (edit distance ${aligned.editDistance}).`,
			`Applied from this call: NONE=${aligned.counts.none}, replace=${aligned.counts.replace}, FULL=${aligned.counts.full}` +
				(aligned.droppedEntries > 0 ? `, dropped=${aligned.droppedEntries}` : "") +
				(parsed.ignoredLines.length > 0 ? `, ignored_lines=${parsed.ignoredLines.length}` : "") +
				".",
			`Active restrictions across future context & async sub-sessions: NONE=${activeNone}, replace=${activeReplace}.`,
		].join("\n");

		return {
			ok: true,
			aligned,
			relaxRules: this.relaxRules,
			result: textResult(summary, {
				result: {
					matched: aligned.matched,
					visibleCalls: visibleCalls.length,
					editDistance: aligned.editDistance,
					droppedEntries: aligned.droppedEntries,
					counts: aligned.counts,
					active: { none: activeNone, replace: activeReplace },
				},
			}),
		};
	}

	// -- Lazy prefix capture & QA settlement --------------------------------

	capturePendingPrefixes(capturePointerFn) {
		const pendingIds = pendingPrefixScopeIds(this.ledger);
		if (pendingIds.length === 0) return [];
		if (typeof capturePointerFn !== "function") return [];
		const relaxSnapshot = this.relaxRulesSnapshot();
		const rawPointer = capturePointerFn({
			scopeIds: pendingIds,
			parkedGoalIds: this.parkedGoalIds,
			relaxRules: relaxSnapshot,
		});
		if (!rawPointer) return [];
		const pointer = Object.freeze({
			...rawPointer,
			relaxRules: mergeRelaxRules(rawPointer.relaxRules, relaxSnapshot),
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
			// The last running QA settled during an active coalesce window -> flush immediately.
			this.onWakeFlush?.({ ctx, station: this });
		}
		return { ok: true, record: marked.record, woke: claimed.ok };
	}

	peekReadyReportText() {
		return formatReports(peekReadyReports(this.ledger));
	}

	drainReadyReports() {
		if (isSyncPhase(this.flight.phase)) return "";
		const resumed = resumeDispatch(this.flight);
		if (resumed.ok) this.flight = resumed.state;
		const { ledger, reports } = drainLedgerReports(this.ledger);
		this.ledger = ledger;
		if (reports.length > 0) this.persist();
		return formatReports(reports);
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
			// Ensure any async QA created in this same turn gets its prefix even if
			// the loop stops immediately on stewardPark without another context call.
			this.capturePendingPrefixesFromHost(ctx);
			return { allowed: false, park: true };
		}
		if (decision.action === "nudge") {
			return { allowed: false, reason: decision.reason };
		}
		if (decision.action === "drain") {
			return { allowed: false, reason: "Accept the ready reports before closing Goal." };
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
		const emitConstitution = shouldEmitStewardConstitution(this.projectionState);
		if (
			!toolNotice &&
			!emitConstitution &&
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
		const guide = shouldEmitModeGuide(this.projectionState, projection.mode)
			? stewardReceiptGuide(projection.mode)
			: stewardCompactGuide(projection.mode);
		const parts = [baseText];
		if (guide) parts.push(guide);
		if (emitConstitution) parts.push(stewardConstitutionBlock());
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
		// BEFORE applying relax to `cleaned` so trailing message matching stays aligned
		// with disk, while stamping `relaxRules` onto the pointer for child inheritance.
		const captureFn =
			typeof options?.capturePointer === "function"
				? options.capturePointer
				: typeof this.host?.prefix?.capture === "function"
					? () => this.host.prefix.capture(ctx, cleaned, this.parkedGoalIds, this.relaxRulesSnapshot())
					: null;
		if (captureFn && this.hasPendingPrefixCaptures()) {
			this.capturePendingPrefixes(captureFn);
		}
		return { messages: applyRelax(cleaned, this.relaxRules) };
	}

	onAssistantMessage(message, ctx) {
		if (this.isReadOnlySubagent(ctx)) return undefined;
		settleModeGuide(this.projectionState, message);
		return undefined;
	}

	onMessageEnd(event, ctx) {
		if (event?.message?.role !== "assistant") return undefined;
		return this.onAssistantMessage(event.message, ctx);
	}

	capturePendingPrefixesFromHost(ctx) {
		if (!this.hasPendingPrefixCaptures()) return [];
		const capture = this.host?.prefix?.capture;
		if (typeof capture !== "function") return [];
		return this.capturePendingPrefixes(() =>
			capture(ctx, null, this.parkedGoalIds, this.relaxRulesSnapshot()),
		);
	}

	onAgentEnd(ctx, event = null) {
		// Deadlock guard: if the parent emitted todo(async) + terminal park/stop in
		// the same turn and never entered another context hook, release pending QA now.
		this.capturePendingPrefixesFromHost(ctx);
		// When omp defers `session_stop` while background subagents/jobs are active
		// (`awaitingAsyncWork: true`), either nudge an unclosed sync scope or
		// transition outer Steward into `parked` (or schedule a wake immediately if
		// a report already landed) so settling QA workers reliably wake the Steward.
		if (event?.awaitingAsyncWork === true && this.stewardEngaged()) {
			if (isSyncPhase(this.flight.phase)) {
				if (!this.isTurnTerminated() && !isAbnormalOrPendingToolEnd(event)) {
					this.onSyncScopeNudge?.({
						ctx,
						station: this,
						reason: "Use break to exit this scope.",
					});
				}
				return undefined;
			}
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
		if (decision.action === "drain") return continueFeedback(this.drainReadyReports());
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
		// Tail position: cancel any pending coalesce wake timer and running QA workers.
		this.onCancelWake?.(this);
		if (abortedIds.length > 0) {
			this.onAbortWorkers?.(abortedIds, reason, ctx);
		}
		return { abortedIds };
	}

	onSessionSwitch(event, _ctx) {
		this.resetTurnTerminated();
		this.resetTurnProjection();
		resetModeGuide(this.projectionState, { resetConstitution: true });
		resetToolWindowState(this.toolWindow);
		if (event?.reason === "handoff" || event?.handoff === true) {
			this.relaxRules = normalizeRelaxRules(null);
		}
		this.syncOfficialGoalState(null, false);
		this.wakeTokens.clear();
		this.onCancelWake?.(this);
		return undefined;
	}

	onSessionCompact(_ctx) {
		this.resetTurnTerminated();
		this.resetTurnProjection();
		resetModeGuide(this.projectionState, { resetConstitution: true });
		resetToolWindowState(this.toolWindow);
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
			inSyncScope: isSyncPhase(this.flight.phase),
		};
	}

	// -- Persistence --------------------------------------------------------

	serializeState() {
		return {
			version: 1,
			features: { ...this.features },
			ledger: serializeScopeLedger(this.ledger),
			relax: { ...this.relaxRules },
		};
	}

	persist() {
		if (typeof this.onPersist !== "function") return false;
		try {
			this.onPersist(this.serializeState());
			return true;
		} catch (error) {
			this.lastError = String(error?.message ?? error);
			this.host?.report?.record?.("persist", error);
			return false;
		}
	}
}
