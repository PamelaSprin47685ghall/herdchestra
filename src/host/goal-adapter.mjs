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

const TERMINAL_DELEGATED_STATUSES = new Set([
	"completed",
	"complete",
	"failed",
	"error",
	"errored",
	"aborted",
	"cancelled",
	"canceled",
	"timed_out",
	"timeout",
]);

function textFromMessageContent(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
		.join("\n");
}

function isTerminalDelegatedStatus(status) {
	if (typeof status !== "string") return false;
	return TERMINAL_DELEGATED_STATUSES.has(status.trim().toLowerCase());
}

/**
 * Extract scope/job IDs whose official TaskTool async execution reached a terminal state
 * from host messages (custom `job_result` and `async-result` notices).
 */
export function extractCompletedDelegatedScopeIds(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return [];
	const ids = new Set();
	for (const msg of messages) {
		if (!msg || typeof msg !== "object") continue;
		if (msg.customType === "job_result") {
			const progress = msg.data?.result?.details?.progress;
			if (Array.isArray(progress)) {
				for (const entry of progress) {
					if (entry && typeof entry.id === "string" && entry.id.trim() !== "" && isTerminalDelegatedStatus(entry.status)) {
						ids.add(entry.id.trim());
					}
				}
			}
			continue;
		}
		if (msg.customType === "async-result") {
			const text = textFromMessageContent(msg.content);
			const tagRe = /<task-result\b([^>]*)>/gi;
			let match;
			while ((match = tagRe.exec(text)) !== null) {
				const attrs = match[1];
				const idMatch = /\bid\s*=\s*"([^"]+)"/i.exec(attrs);
				const statusMatch = /\bstatus\s*=\s*"([^"]+)"/i.exec(attrs);
				if (idMatch && statusMatch && isTerminalDelegatedStatus(statusMatch[1])) {
					const id = idMatch[1].trim();
					if (id !== "") ids.add(id);
				}
			}
		}
	}
	return [...ids];
}

function goalStatusOf(goal) {
	if (typeof goal === "string") return goal;
	if (goal && typeof goal === "object" && typeof goal.status === "string") {
		return goal.status;
	}
	return null;
}
export const CHILD_GOAL_WRITE_REFUSAL =
	"You are a child conversation and cannot write the goal; child conversations may only read it.";

export function checkGoalToolCall(
	op,
	{ sync = false, child = false, runningCount = 0, delegatedCount = 0, readyCount = 0, hostAwaitingAsyncWork = false } = {},
) {
	if (child === true && op !== "get") {
		return { allowed: false, park: false, reason: CHILD_GOAL_WRITE_REFUSAL };
	}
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
