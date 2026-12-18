// StewardStation: root-session specialization of ScopeStation.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Never imports WorkerStation or host modules.
// - Inherits unified child-scope dispatch, prefix capture, settlement, wake
//   coordination, and lazy transplant machinery from ScopeStation, adding only
//   root-session Goal coordination, compaction-window tool freeze, `/herd`
//   commands, and incremental checkpoint+delta persistence.

import { continueFeedback, errorResult, textResult } from "../results.mjs";
import {
	createProjectionState,
	projectCapabilities,
} from "../domain/capabilities.mjs";
import {
	defaultFeatures,
	mergeFeatures,
	parseFeatureEnv,
	parseHerdCommand,
} from "../domain/features.mjs";
import {
	decideStop,
	resumeDispatch,
} from "../domain/flight.mjs";
import {
	applyRelax,
	extractVisibleToolCalls,
	formatRelaxSummary,
	normalizeRelaxRules,
	planPreCompaction,
	planRelax,
	relaxOutcomeDetails,
} from "../domain/relax.mjs";
import {
	createScopeLedger,
	restoreScopeLedger,
	serializeScopeLedger,
	workCounts,
} from "../domain/scope-ledger.mjs";
import { planStateRecord } from "../domain/state-delta.mjs";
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
import { listHostToolNames, ScopeStation } from "../domain/scope-core.mjs";

const MAX_PARKED_GOAL_IDS = 256;

function isOfficialGoalActive(status, enabled) {
	if (status === "active") return true;
	if (typeof status === "string" && status !== "") return false;
	return enabled === true;
}

export class StewardStation extends ScopeStation {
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
		super({
			scopeId: "main",
			host,
			relaxRules: restoredState?.relax,
			transplants: restoredState?.transplants,
			ledger: restoredState?.ledger
				? restoreScopeLedger(restoredState.ledger)
				: createScopeLedger(),
			onLaunchQa,
			onPrefixCaptured,
			onWakeSteward,
			onWakeFlush,
			onCancelWake,
			onAbortWorkers,
		});
		this.tickets = tickets;
		this.onPersist = onPersist;

		const parsedEnv = parseFeatureEnv(env);
		const explicit = parsedEnv.ok ? parsedEnv.explicit : {};
		const restoredFeatures = restoredState?.features ?? defaultFeatures();
		this.features = mergeFeatures(restoredFeatures, explicit);

		this.projectionState = createProjectionState();
		this.toolWindow = createToolWindowState();

		this.optedIn = false;
		this.officialGoalActive = false;
		this.goalFinished = false;
		this.modelGoal = null;
		this.lastOfficialGoalId = null;
		this.parkedGoalIds = new Set();
		this.lastError = null;
		this.persistBaseline = null;
		this.persistSeq = 0;
		this.persistSinceCheckpoint = 0;
		this.hasDeltaBase = false;
	}

	// -- ScopeStation root hooks --------------------------------------------

	isRootScope() {
		return true;
	}

	parkedGoalIdsForPrefix() {
		return this.parkedGoalIds;
	}

	isGoalActiveForParking() {
		return !this.goalFinished && this.officialGoalActive;
	}

	onTaskDispatched() {
		this.optedIn = true;
	}

	onLedgerMutated() {
		this.persist();
	}

	// -- Read-only identity & mode queries ----------------------------------

	role() {
		return "steward";
	}

	stewardEngaged() {
		if (this.syncScope) return true;
		if (this.optedIn === true) return true;
		if (this.officialGoalActive && !this.goalFinished && !this.modelGoal) return true;
		const { runningCount, readyCount } = workCounts(this.ledger);
		return runningCount > 0 || readyCount > 0;
	}

	stewardMode() {
		if (this.syncScope) return "sync";
		if (!this.stewardEngaged()) return "native";
		return "dispatch";
	}

	modelSpec() {
		return "@task";
	}

	composeVisibleContext(messages) {
		const cleaned = withoutParkedGoal(Array.isArray(messages) ? messages : [], this.parkedGoalIds);
		const spliced = applyLazyTransplants(cleaned, this.transplants);
		return applyRelax(spliced, this.relaxRules);
	}

	// Count of tool calls a yield at this moment would number: composed
	// visible context, minus parked Goal calls and already-none calls.
	// The gateway annotates every tool result with this number so the model
	// can size its relax list exactly; planRelax rejects any other count.
	countVisibleToolCalls(ctx = null) {
		try {
			const messages = this.composeVisibleContext(this.resolveSessionMessages(ctx));
			return extractVisibleToolCalls(messages, this.relaxRules, this.parkedGoalIds).length;
		} catch {
			return 0;
		}
	}

	isReadOnlySubagent(ctx) {
		try {
			return this.host?.session?.isReadOnlySubagent?.(ctx) === true;
		} catch {
			return false;
		}
	}

	shouldSuppressGoalContinuation(ctx = null) {
		if (!this.stewardEngaged()) return false;
		if (this.syncScope) return true;
		const { runningCount, readyCount } = workCounts(this.ledger);
		return (
			runningCount > 0 ||
			readyCount > 0 ||
			this.flight.phase === "parked" ||
			this.flight.wakePending === true ||
			this.wakeTokens.size > 0 ||
			this.host.session?.hasWakeSource?.(ctx) === true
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

	stopDecision(counts, hostAwaitingAsyncWork) {
		return decideStop(this.flight, {
			...counts,
			sync: Boolean(this.syncScope),
			goalActive: this.isGoalActiveForParking(),
			hostAwaitingAsyncWork,
		});
	}

	projectionFor(ctx) {
		const readOnly = this.isReadOnlySubagent(ctx);
		const counts = workCounts(this.ledger);
		const mode = this.stewardMode();
		let scheduling = null;
		if (!readOnly && mode !== "native") {
			const decision = this.stopDecision(counts, this.host.session?.hasWakeSource?.(ctx));
			if (decision.action === "drain") {
				scheduling = "Receive ready reports before parking; host wake delivers settled subscope reports.";
			}
			if (decision.action === "park" || decision.action === "await-host") {
				scheduling = "Background wake is armed. If nothing else is actionable, end your reply normally, even with an active Goal. The host resumes this role.";
			}
			if (decision.action === "nudge") scheduling = decision.reason;
		}
		return projectCapabilities({
			stewardMode: mode,
			workerRole: this.syncScopeRole() ?? "qa",
			...counts,
			scheduling,
			readOnly,
			scopeId: this.scopeId(),
			hostToolNames: listHostToolNames(this.host, ctx),
			chinese: this.features.chinese,
		});
	}

	// -- Root yield/relax command -------------------------------------------

	commitYield(args, ctx = null, options = {}) {
		return this.commitBreak(args, ctx, options);
	}

	commitBreak(args, ctx = null, { callId = null } = {}) {
		const visibleMessages = this.composeVisibleContext(this.resolveSessionMessages(ctx));
		const plan = planRelax(args?.relax, {
			messages: visibleMessages,
			existingRules: this.relaxRules,
			excludeCallIds: this.parkedGoalIds,
			currentCallId: callId,
		});
		if (!plan.ok) {
			return { ok: false, result: errorResult(plan.code, plan.message) };
		}
		const summary = formatRelaxSummary(plan);
		const outcome = relaxOutcomeDetails(plan);

		this.relaxRules = plan.relaxRules;
		if (this.syncScope) {
			// One planRelax validation serves the sync exit: drop only the
			// overlay, keep the same session running. The non-terminal
			// section (status success + non-empty type) keeps omp's native
			// terminal-yield check from ending the loop.
			const role = this.syncScope.role;
			this.clearSyncScope();
			this.resetTurnProjection();
			this.resetReceiptDedup();
			this.persist();
			return {
				ok: true,
				exitedScope: true,
				aligned: plan.aligned,
				relaxRules: this.relaxRules,
				result: textResult(`Exited sync ${role} in this same session.\n${summary}`, {
					status: "success",
					type: ["herd-sync"],
					result: {
						sameSession: true,
						exitedScope: true,
						role,
						scope: this.scopeId(),
						...outcome,
					},
				}),
			};
		}
		this.persist();
		return {
			ok: true,
			exitedScope: false,
			aligned: plan.aligned,
			relaxRules: this.relaxRules,
			result: textResult(summary, { result: outcome }),
		};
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
		if (this.syncScope && op === "complete") {
			return {
				allowed: false,
				reason: "An active Goal cannot be completed from inside a sync scope. Call yield to exit the sync role first.",
			};
		}
		if (this.syncScope) return { allowed: true };
		if (op !== "complete") return { allowed: true };
		const decision = decideStop(this.flight, {
			...workCounts(this.ledger),
			goalActive: !this.goalFinished && this.officialGoalActive,
			completeGoal: true,
		});
		this.flight = decision.state;
		if (decision.action === "park") {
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
			this.resetReceiptDedup();
			const messages = Array.isArray(historyPrefix) ? historyPrefix : [];
			return nativeStewardBoundary(messages);
		}
		const toolNotice = consumeToolWindowNotice(this.toolWindow);
		return this.buildTurnReceipt(ctx, {
			previous,
			toolNotice,
			chinese: this.features.chinese,
		});
	}

	onContext(messages, ctx, options = null) {
		const original = Array.isArray(messages) ? messages : [];
		if (this.isReadOnlySubagent(ctx)) return { messages: original };
		const cleaned = withoutParkedGoal(original, this.parkedGoalIds);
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

	onAgentEnd(ctx, event = null) {
		this.capturePendingPrefixesFromHost(ctx);
		// Terminal tool results skip session_stop. Treat a sole wait like an
		// ordinary end, without confusing a pause with a sync role exit.
		const soleWait = this.consumeSoleWait();
		if (!soleWait && !event?.awaitingAsyncWork) return;
		const { runningCount, readyCount } = workCounts(this.ledger);
		if (runningCount || readyCount) {
			if (!this.syncScope && this.flight.phase !== "parked") {
				this.flight = Object.freeze({ ...this.flight, phase: "parked" });
			}
			if (readyCount) this.claimReadyWake(ctx, runningCount);
			return;
		}
		if (!soleWait || event?.awaitingAsyncWork) return;
		if (this.host.session?.hasWakeSource?.(ctx)) return;
		if (this.syncScope && this.isGoalActiveForParking()) {
			return this.tickets.steer?.(this.stopDecision({ runningCount, readyCount }, false).reason, ctx);
		}
		if (!this.syncScope && !this.isGoalActiveForParking()) this.optedIn = false;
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
		const decision = this.stopDecision(workCounts(this.ledger), evidence?.hostAwaitingAsyncWork);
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
		const abortedIds = this.abortRunningChildren(reason, ctx);
		return { abortedIds };
	}

	onSessionSwitch(event, _ctx) {
		this.clearSyncScope();
		this._prefixExcludeIds.clear();
		this._soleWaitPending = false;
		this.resetTurnTerminated();
		this.resetTurnProjection();
		this.resetReceiptDedup();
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
		this.resetReceiptDedup();
		resetToolWindowState(this.toolWindow);
		this.transplants = normalizeTransplants(null);
		this.persist();
		return undefined;
	}

	onBeforeCompact(event, ctx) {
		if (event?.customInstructions) return undefined;
		const contextWindow = Number(event?.contextWindow ?? this.host?.session?.contextWindowOf?.(ctx) ?? 0);
		const usageTokens = Number(event?.usageTokens ?? this.host?.session?.usageTokensOf?.(ctx) ?? 0);
		if (!(contextWindow > 0)) return undefined;
		const messages = this.composeVisibleContext(this.resolveSessionMessages(ctx));
		const planned = planPreCompaction(messages, this.relaxRules, { contextWindow, usageTokens });
		if (!planned.activated) return undefined;
		this.relaxRules = planned.relaxRules;
		this.persist();
		return { cancel: true };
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
			if (planned.record === null) return true;
			this.onPersist(planned.record);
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
