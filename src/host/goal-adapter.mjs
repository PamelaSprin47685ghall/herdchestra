// Native omp Goal adapter for Herdchestra v10-alpha:
//   - Suppresses premature Goal continuation while async subagents are running/delegated,
//     ready reports are pending, host awaits async work, or a wake is in flight.
//   - Parks cleanly when goal({ op: "complete" }) is called with async work active.
//   - Blocks sync roles from completing a Goal (they must yield to MAIN first).

const GOAL_OPS = new Set(["get", "create", "complete", "pause", "resume", "drop"]);
const CONTINUATION_GUARDS = new WeakMap();

export const SYNC_GOAL_COMPLETE_REFUSAL =
	"Sync roles cannot complete a Goal. Call yield to return to MAIN first.";
export const GOAL_PARK_MESSAGE = "Waiting for asynchronous work.";

function goalStatusOf(goal) {
	if (typeof goal === "string") return goal;
	if (goal && typeof goal === "object" && typeof goal.status === "string") {
		return goal.status;
	}
	return null;
}

export function checkGoalToolCall(
	op,
	{ sync = false, runningCount = 0, delegatedCount = 0, readyCount = 0, hostAwaitingAsyncWork = false } = {},
) {
	if (op !== "complete") {
		return { allowed: true, park: false };
	}
	if (sync === true) {
		return { allowed: false, park: false, reason: SYNC_GOAL_COMPLETE_REFUSAL };
	}
	if (runningCount > 0 || delegatedCount > 0 || readyCount > 0 || hostAwaitingAsyncWork === true) {
		return { allowed: false, park: true, reason: GOAL_PARK_MESSAGE };
	}
	return { allowed: true, park: false };
}

function formatGoalReceipt(state, report = null) {
	const goal = state?.goal ?? null;
	const lines = [];
	if (!goal) {
		lines.push("No active goal.");
	} else {
		lines.push("Goal: " + (typeof goal.objective === "string" ? goal.objective : "(unnamed)"));
		lines.push("Status: " + (goal.status ?? "unknown"));
		const budget =
			typeof goal.tokenBudget === "number" && Number.isFinite(goal.tokenBudget)
				? " / " + goal.tokenBudget
				: "";
		lines.push("Tokens: " + (goal.tokensUsed ?? goal.tokenUsage?.total ?? 0) + budget);
	}
	if (report) lines.push("Completion: " + report);
	return lines.join("\n");
}

function goalStateAfter(runtime, session, fallback) {
	return runtime?.getState?.() ?? session?.getGoalModeState?.() ?? fallback;
}

/**
 * Execute the wrapped goal tool while honoring Steward's stop/park gates.
 */
export async function executeWrappedGoalTool(args, ctx, hooks = {}, nativeTool = null, call = {}) {
	const op = typeof args?.op === "string" ? args.op.trim() : "";
	if (typeof hooks?.checkGoalToolCall === "function") {
		const gate = hooks.checkGoalToolCall(op, ctx);
		if (gate?.park === true) {
			hooks.onPark?.(call.callId);
			return {
				content: [{ type: "text", text: gate.reason ?? GOAL_PARK_MESSAGE }],
				details: { stopLoop: true, stewardPark: true },
			};
		}
		if (gate?.allowed === false) {
			return {
				content: [{ type: "text", text: gate.reason ?? "This goal operation is not allowed now." }],
				details: { op, blocked: true },
			};
		}
	}

	const session = call.session ?? ctx?.session ?? null;
	const runtime = session?.goalRuntime ?? null;
	if (!runtime) {
		if (nativeTool && typeof nativeTool.execute === "function") {
			return nativeTool.execute(call.callId, args, call.signal, call.onUpdate, ctx);
		}
		return {
			content: [{ type: "text", text: "Official goal runtime is not available in this session." }],
			isError: true,
		};
	}

	if (!GOAL_OPS.has(op)) {
		return {
			content: [
				{
					type: "text",
					text: 'Invalid goal op. Use "create", "get", "complete", "pause", "resume", or "drop".',
				},
			],
			isError: true,
		};
	}

	if (op === "get") {
		return { content: [{ type: "text", text: formatGoalReceipt(goalStateAfter(runtime, session, null)) }] };
	}

	if (op === "create") {
		const objective = typeof args?.objective === "string" ? args.objective.trim() : "";
		const rawBudget = args?.token_budget ?? args?.tokenBudget;
		const tokenBudget = Number.isInteger(rawBudget) && rawBudget > 0 ? rawBudget : undefined;
		if (objective === "") {
			return { content: [{ type: "text", text: "Goal creation needs a non-empty objective." }], isError: true };
		}
		if (rawBudget !== undefined && tokenBudget === undefined) {
			return { content: [{ type: "text", text: "token_budget must be a positive integer." }], isError: true };
		}
		await runtime.createGoal({ objective, ...(tokenBudget ? { tokenBudget } : {}) });
		const state = goalStateAfter(runtime, session, null);
		session?.setGoalModeState?.(state);
		return { content: [{ type: "text", text: formatGoalReceipt(state) }] };
	}

	if (op === "complete") {
		const result = await runtime.completeGoalFromTool();
		const state = goalStateAfter(runtime, session, {
			enabled: false,
			mode: "exiting",
			goal: { ...(result?.goal ?? {}), status: "complete" },
		});
		session?.setGoalModeState?.(state);
		return {
			content: [
				{
					type: "text",
					text: formatGoalReceipt(
						state,
						typeof result?.completionBudgetReport === "string" ? result.completionBudgetReport : null,
					),
				},
			],
		};
	}

	if (op === "pause") {
		await runtime.pauseGoal();
		const state = goalStateAfter(runtime, session, null);
		session?.setGoalModeState?.(state);
		return { content: [{ type: "text", text: formatGoalReceipt(state) }] };
	}

	if (op === "resume") {
		await runtime.resumeGoal();
		const state = goalStateAfter(runtime, session, null);
		session?.setGoalModeState?.(state);
		return { content: [{ type: "text", text: formatGoalReceipt(state) }] };
	}

	await runtime.dropGoal();
	session?.setGoalModeState?.(undefined);
	return { content: [{ type: "text", text: formatGoalReceipt({ goal: null }) }] };
}

/**
 * Idempotently wrap session.goalRuntime.buildContinuationPrompt so native
 * goal continuation drivers stay silent while background work is active.
 */
export function installGoalContinuationGuard(session, shouldSuppress) {
	if (!session || typeof session !== "object" || typeof shouldSuppress !== "function") {
		return false;
	}
	const runtime = session.goalRuntime;
	if (!runtime || typeof runtime !== "object" || typeof runtime.buildContinuationPrompt !== "function") {
		return false;
	}
	const existing = CONTINUATION_GUARDS.get(runtime);
	if (existing) {
		existing.shouldSuppress = shouldSuppress;
		return true;
	}
	const entry = { original: runtime.buildContinuationPrompt, shouldSuppress };
	runtime.buildContinuationPrompt = function guardedBuildContinuationPrompt(...args) {
		if (entry.shouldSuppress() === true) return undefined;
		return entry.original.apply(this, args);
	};
	CONTINUATION_GUARDS.set(runtime, entry);
	return true;
}

export function observeOfficialGoalForStop(ctx, resolvedSession = null) {
	const session = resolvedSession ?? ctx?.session ?? null;
	const runtime = session?.goalRuntime ?? null;
	const modeGoal = ctx?.sessionModes?.getState?.()?.goal ?? null;
	const state = runtime?.getState?.() ?? session?.getGoalModeState?.() ?? null;
	const active = (goalStatusOf(state?.goal) ?? goalStatusOf(modeGoal)) === "active";
	const hostAwaitingAsyncWork = session?.wakeSources != null;
	return {
		goalActive: active,
		hostAwaitingAsyncWork,
	};
}
