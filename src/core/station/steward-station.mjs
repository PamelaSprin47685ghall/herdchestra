// StewardStation: root-session specialization of ScopeStation.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk I/O.
// - Never imports WorkerStation or host modules.
// - Inherits unified child-scope dispatch, prefix capture, settlement, wake
//   coordination, and report delivery from ScopeStation, adding only
//   root-session Goal coordination, compaction-window tool freeze, `/herd`
//   commands, and incremental checkpoint+delta persistence.

import { blockFeedback, continueFeedback, textResult } from "../results.mjs";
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
import { listHostToolNames, ScopeStation } from "../domain/scope-core.mjs";
import {
	admitToolActionOnLedger,
	commitTodoCallOnLedger,
	hasOpenTodo,
	prepareTodoCallOnLedger,
	localTodoResult,
	projectTodoBudgetLines,
	restoreTodoBudgetLedger,
	serializeTodoBudgetLedger,
	todoBudgetSnapshot,
} from "../domain/todo-budget.mjs";

const MAX_PARKED_GOAL_IDS = 256;

function isOfficialGoalActive(status, enabled) {
	if (status === "active") return true;
	if (typeof status === "string" && status !== "") return false;
	return enabled === true;
}

/**
 * Root-session ScopeStation: owns dispatch gating, Goal coordination,
 * compaction-window tool freeze, `/herd` commands, and incremental persistence.
 */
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
		this.todoLedger = restoreTodoBudgetLedger(restoredState?.todoLedger);
		this._chargedTodoCalls = new Set();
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
		const hasWake = this.host.session?.hasWakeSource?.(ctx) === true;
		const rawHostRunning = this.host.session?.activeAsyncCount?.(ctx);
		const hostRunning = Number.isInteger(rawHostRunning) && rawHostRunning >= 0 ? rawHostRunning : null;
		const displayRunning = counts.runningCount + (hostRunning ?? 0);
		const hostWakeCountUnknown = hostRunning === null && hasWake;
		const mode = this.stewardMode();
		let scheduling = null;
		if (!readOnly && mode !== "native") {
			const decision = this.stopDecision(counts, hasWake);
			if (decision.action === "drain") {
				scheduling = "Receive ready reports before parking; host wake delivers settled subscope reports.";
			}
			if (decision.action === "park" || decision.action === "await-host") {
				scheduling = "Background wake is armed. If nothing else is actionable, end your reply normally, even with an active Goal. The host resumes this role.";
			}
			if (decision.action === "nudge" || decision.action === "block") scheduling = decision.reason;
		}
		const todoBudget = projectTodoBudgetLines(todoBudgetSnapshot(this.todoLedger));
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
			stewardMode: mode,
			workerRole: this.syncScopeRole() ?? "qa",
			runningCount: displayRunning,
			readyCount: counts.readyCount,
			hostWakeCountUnknown,
			scheduling,
			readOnly,
			scopeId: this.scopeId(),
			hostToolNames: listHostToolNames(this.host, ctx),
			chinese: this.features.chinese,
			blogActive,
			todoBudget,
		});
	}

	// -- Todo-anchored budget (one root authority for this conversation tree) ---------

	hasOpenTodoBudget() {
		return hasOpenTodo(this.todoLedger);
	}

	prepareTodoCall(args, _ctx = null) {
		const result = prepareTodoCallOnLedger(this.todoLedger, args);
		if (!result.ok) return result;
		return { ok: true, prepared: result.prepared };
	}

	commitTodoCall(prepared, phases, options = {}) {
		const withBeat = {
			...(prepared ?? {}),
			...(options && typeof options.beatKey === "string" ? { beatKey: options.beatKey } : {}),
		};
		const result = commitTodoCallOnLedger(this.todoLedger, withBeat, phases);
		if (!result.ok) return result;
		this.todoLedger = result.ledger;
		this.persist();
		return { ok: true, snapshot: todoBudgetSnapshot(this.todoLedger) };
	}

	admitToolAction({ callId = null, toolName, args, shareCp, beatKey = null, nativeFor = false } = {}) {
		if (typeof callId === "string" && callId !== "" && this._chargedTodoCalls.has(callId)) {
			return { allowed: true, charged: false, alreadyCharged: true };
		}
		const result = admitToolActionOnLedger(this.todoLedger, {
			callId,
			toolName,
			args,
			shareCp,
			beatKey,
			nativeFor,
		});
		if (!result.allowed) return result;
		if (result.ledger) {
			this.todoLedger = result.ledger;
			if (typeof callId === "string" && callId !== "" && result.charged) {
				this._chargedTodoCalls.add(callId);
			}
			this.persist();
		}
		const { ledger: _ledger, ...out } = result;
		return out;
	}

	localTodoResult(prepared) {
		return localTodoResult(this.todoLedger, prepared);
	}

	budgetPort() {
		return Object.freeze({
			admitToolAction: (spec) => this.admitToolAction(spec),
			todoBudgetSnapshot: () => this.todoBudgetSnapshot(),
			prepareTodoCall: (args) => this.prepareTodoCall(args),
			localTodoResult: (prepared) => this.localTodoResult(prepared),
			commitTodoCall: (prepared, phases, options) => this.commitTodoCall(prepared, phases, options),
		});
	}

	todoBudgetSnapshot() {
		return todoBudgetSnapshot(this.todoLedger);
	}

	onBeforeAgentStart(event, ctx) {
		// A fresh turn means the host woke Steward: leave the parked phase so
		// Goal continuation is governed by live wake sources and work counts.
		if (!this.syncScope && this.flight.phase === "parked") {
			this.flight = resumeDispatch().state;
		}
		return super.onBeforeAgentStart(event, ctx);
	}

	// -- Root yield command -------------------------------------------------

	commitYield(args, ctx = null, options = {}) {
		return this.commitBreak(args, ctx, options);
	}

	commitBreak(_args, _ctx = null, _options = {}) {
		if (this.syncScope) {
			// Drop only the overlay and keep the same session running. The
			// non-terminal section (status success + non-empty type) keeps
			// omp's native terminal-yield check from ending the loop.
			const role = this.syncScope.role;
			this.clearSyncScope();
			this.resetTurnProjection();
			this.resetReceiptDedup();
			this.persist();
			return {
				ok: true,
				exitedScope: true,
				result: textResult(`Exited sync ${role} in this same session.`, {
					status: "success",
					type: ["herd-sync"],
					result: {
						sameSession: true,
						exitedScope: true,
						role,
						scope: this.scopeId(),
					},
				}),
			};
		}
		return {
			ok: true,
			exitedScope: false,
			result: textResult("No sync role is open in MAIN; yield has no Herdchestra scope to exit.", {
				result: { exitedScope: false, scope: this.scopeId() },
			}),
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
			hostAwaitingAsyncWork: this.host.session?.hasWakeSource?.(ctx) === true,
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
		if (!this.stewardEngaged() && !this.hasOpenTodoBudget()) {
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
							)
					: null;
		if (captureFn && this.hasPendingPrefixCaptures()) {
			this.capturePendingPrefixes(captureFn, ctx);
		}
		return { messages: cleaned };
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
		if (this.syncScope) {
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
		if (decision.action === "drain") return continueFeedback(this.drainReadyReports());
		if (decision.action === "block") return blockFeedback(decision.reason);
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
		this.syncOfficialGoalState(null, false);
		this.wakeTokens.clear();
		this.onCancelWake?.(this);
		return undefined;
	}

	onSessionCompact(_ctx) {
		this.syncCompactReminderPending = Boolean(this.syncScope);
		this.resetTurnTerminated();
		this.resetTurnProjection();
		this.resetReceiptDedup();
		resetToolWindowState(this.toolWindow);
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
			todoLedger: serializeTodoBudgetLedger(this.todoLedger),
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
