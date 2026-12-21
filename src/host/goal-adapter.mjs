// Native omp Goal adapter: wraps the in-turn `goal` tool, handles print-mode
// `/goal set ...` activation, observes official Goal status at `session_stop`,
// and preloads the official `goal` tool into the active tool roster.

import { sessionFor } from "./capture.mjs";
import { record } from "./diagnostics.mjs";

const GOAL_OPS = new Set(["get", "create", "complete", "pause", "resume", "drop"]);
const CONTINUATION_GUARDS = new WeakMap();

function goalStatusOf(goal) {
	if (typeof goal === "string") return goal;
	if (goal && typeof goal === "object" && typeof goal.status === "string") {
		return goal.status;
	}
	return null;
}

function canControlModes(ctx) {
	return typeof ctx?.sessionModes?.set === "function";
}

export function parseGoalSlash(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed.startsWith("/")) return null;
	const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return null;
	const rest = (match[1] ?? "").trim();
	if (rest === "") return { command: "goal", action: "menu", text: "" };
	const [head, ...tail] = rest.split(/\s+/);
	const word = head.toLowerCase();
	const body = tail.join(" ").trim();
	if (word === "set") return { command: "goal", action: "set", text: body };
	if (word === "off" || word === "drop") return { command: "goal", action: "drop", text: "" };
	if (word === "pause" || word === "resume" || word === "show" || word === "budget") {
		return { command: "goal", action: word, text: body };
	}
	if (word === "menu") return { command: "goal", action: "menu", text: "" };
	return { command: "goal", action: "set", text: rest };
}

export function sessionRuntimeOf(ctx) {
	const direct = ctx?.session;
	const session = (() => {
		if (direct) return direct;
		try {
			return sessionFor(ctx);
		} catch {
			return null;
		}
	})();
	return { session, runtime: session?.goalRuntime ?? null };
}

function continuationModes(session) {
	try {
		const value = session?.settings?.get?.("goal.continuationModes");
		if (Array.isArray(value)) return value;
	} catch {
		// Fall back to default interactive mode.
	}
	return ["interactive"];
}

function hasInteractiveContinuationDriver(ctx, session) {
	return canControlModes(ctx) && continuationModes(session).includes("interactive");
}

function formatGoalReceipt(state, report = null) {
	const goal = state?.goal ?? null;
	const lines = [];
	if (!goal) {
		lines.push("No active goal.");
	} else {
		lines.push(`Goal: ${typeof goal.objective === "string" ? goal.objective : "(unnamed)"}`);
		lines.push(`Status: ${goal.status ?? "unknown"}`);
		const budget =
			typeof goal.tokenBudget === "number" && Number.isFinite(goal.tokenBudget)
				? ` / ${goal.tokenBudget}`
				: "";
		lines.push(`Tokens: ${goal.tokensUsed ?? goal.tokenUsage?.total ?? 0}${budget}`);
	}
	if (report) lines.push(`Completion: ${report}`);
	return lines.join("\n");
}

function goalStateAfter(runtime, session, fallback) {
	return runtime?.getState?.() ?? session?.getGoalModeState?.() ?? fallback;
}

/**
 * Execute the wrapped `goal` tool while honoring Steward's stop/park gates.
 */
export async function executeWrappedGoalTool(args, ctx, station = null, nativeTool = null, call = {}) {
	try {
		const op = typeof args?.op === "string" ? args.op.trim() : "";
		if (typeof station?.checkGoalToolCall === "function") {
			const gate = station.checkGoalToolCall(op, ctx);
			if (gate?.park === true) {
				station.noteStewardPark?.(call.callId);
				return {
					content: [
						{
							type: "text",
							text: "Parked: waiting for asynchronous work to settle (this goal(complete) call is stripped from future context; end your reply to wait for wake—Goal stays active).",
						},
					],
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

		const { session, runtime } = sessionRuntimeOf(ctx);
		if (!runtime) {
			if (nativeTool && typeof nativeTool.execute === "function") {
				const result = await nativeTool.execute(call.callId, args, call.signal, call.onUpdate, ctx);
				if (op === "complete" || op === "drop") {
					const status = op === "complete" ? "complete" : "dropped";
					station?.onOfficialGoalUpdated?.({ status }, { enabled: false, goal: { status } });
				} else if (op === "create" || op === "pause" || op === "resume") {
					const status = op === "pause" ? "paused" : "active";
					station?.onOfficialGoalUpdated?.({ status }, { enabled: status === "active", goal: { status } });
				}
				return result;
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
			const state = goalStateAfter(runtime, session, null);
			return { content: [{ type: "text", text: formatGoalReceipt(state) }] };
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
			station?.onOfficialGoalUpdated?.(state?.goal ?? null, state);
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
			station?.onOfficialGoalUpdated?.(state?.goal ?? { status: "complete" }, state);
			return {
				content: [
					{
						type: "text",
						text: formatGoalReceipt(
							state,
							typeof result?.completionBudgetReport === "string"
								? result.completionBudgetReport
								: null,
						),
					},
				],
			};
		}

		if (op === "pause") {
			await runtime.pauseGoal();
			const state = goalStateAfter(runtime, session, null);
			session?.setGoalModeState?.(state);
			station?.onOfficialGoalUpdated?.(state?.goal ?? { status: "paused" }, state);
			return { content: [{ type: "text", text: formatGoalReceipt(state) }] };
		}

		if (op === "resume") {
			await runtime.resumeGoal();
			const state = goalStateAfter(runtime, session, null);
			session?.setGoalModeState?.(state);
			station?.onOfficialGoalUpdated?.(state?.goal ?? { status: "active" }, state);
			return { content: [{ type: "text", text: formatGoalReceipt(state) }] };
		}

		await runtime.dropGoal();
		session?.setGoalModeState?.(undefined);
		station?.onOfficialGoalUpdated?.({ status: "dropped" }, { enabled: false, goal: { status: "dropped" } });
		return { content: [{ type: "text", text: formatGoalReceipt({ goal: null }) }] };
	} catch (error) {
		record("goal", error, { kind: "goal-tool" });
		return {
			content: [{ type: "text", text: `Goal operation failed: ${String(error?.message ?? error)}` }],
			isError: true,
		};
	}
}

function lastUserMessageText(ctx) {
	try {
		const { session } = sessionRuntimeOf(ctx);
		const messages = session?.agent?.state?.messages;
		if (!Array.isArray(messages)) return null;
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message?.role !== "user") continue;
			const content = message.content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return null;
			const text = content
				.filter((block) => block?.type === "text" && typeof block.text === "string")
				.map((block) => block.text)
				.join("");
			return text.trim() === "" ? null : text;
		}
		return null;
	} catch {
		return null;
	}
}

export function shouldActivatePrintGoal(event, ctx, station) {
	try {
		if (canControlModes(ctx) || !station) return null;
		const direct = typeof event?.prompt === "string" ? event.prompt : event?.text;
		const text = typeof direct === "string" && direct.trim() !== "" ? direct : lastUserMessageText(ctx);
		const parsed = parseGoalSlash(text);
		if (!parsed || parsed.action !== "set" || parsed.text === "") return null;
		const { runtime } = sessionRuntimeOf(ctx);
		if (!runtime) return null;
		const current = runtime.getState?.() ?? null;
		const status = goalStatusOf(current?.goal);
		const same =
			status === "active" &&
			typeof current?.goal?.objective === "string" &&
			current.goal.objective.trim() === parsed.text;
		return same ? null : parsed;
	} catch (error) {
		record("goal", error, { kind: "goal-print-check" });
		return null;
	}
}

export async function activatePrintGoalFromPrompt(parsed, ctx, station) {
	try {
		const { session, runtime } = sessionRuntimeOf(ctx);
		if (!runtime) return false;
		const current = runtime.getState?.() ?? null;
		const status = goalStatusOf(current?.goal);
		if (status === "active") await runtime.replaceGoal({ objective: parsed.text });
		else if (status === "paused") {
			await runtime.dropGoal();
			await runtime.createGoal({ objective: parsed.text });
		} else {
			await runtime.createGoal({ objective: parsed.text });
		}
		const state = runtime.getState?.() ?? null;
		session?.setGoalModeState?.(state);
		station?.noteUserGoalInput?.(`/goal set ${parsed.text}`);
		station?.onOfficialGoalUpdated?.(state?.goal ?? null, state);
		session?.sendGoalModeContext?.({ deliverAs: "steer" });
		return true;
	} catch (error) {
		record("goal", error, { kind: "goal-print-activate" });
		return false;
	}
}

/**
 * Idempotently wrap `session.goalRuntime.buildContinuationPrompt` so omp's
 * interactive/RPC goal continuation drivers stay silent while Herdchestra owns
 * active background work, pending ready reports, or an in-flight wake.
 */
export function installGoalContinuationGuard(session, shouldSuppress) {
	if (!session || typeof session !== "object" || typeof shouldSuppress !== "function") {
		return false;
	}
	let runtime;
	try {
		runtime = session.goalRuntime;
	} catch (error) {
		record("goal", error, { kind: "goal-continuation-guard" });
		return false;
	}
	if (!runtime || typeof runtime !== "object" || typeof runtime.buildContinuationPrompt !== "function") {
		return false;
	}
	const existing = CONTINUATION_GUARDS.get(runtime);
	if (existing) {
		existing.shouldSuppress = shouldSuppress;
		return true;
	}
	const entry = {
		original: runtime.buildContinuationPrompt,
		shouldSuppress,
	};
	try {
		runtime.buildContinuationPrompt = function guardedBuildContinuationPrompt(...args) {
			try {
				if (entry.shouldSuppress() === true) return undefined;
			} catch (error) {
				record("goal", error, { kind: "goal-continuation-guard" });
			}
			return entry.original.apply(this, args);
		};
		CONTINUATION_GUARDS.set(runtime, entry);
		return true;
	} catch (error) {
		record("goal", error, { kind: "goal-continuation-guard" });
		return false;
	}
}

export function observeOfficialGoalForStop(ctx) {
	try {
		const { session, runtime } = sessionRuntimeOf(ctx);
		const modeGoal = ctx?.sessionModes?.getState?.()?.goal ?? null;
		const state = runtime?.getState?.() ?? session?.getGoalModeState?.() ?? null;
		const active = (goalStatusOf(state?.goal) ?? goalStatusOf(modeGoal)) === "active";
		const interactive = hasInteractiveContinuationDriver(ctx, session);
		const hostAwaitingAsyncWork = session?.wakeSources != null;
		const prompt =
			active && !interactive && typeof runtime?.buildContinuationPrompt === "function"
				? (runtime.buildContinuationPrompt() ?? null)
				: null;
		return {
			officialGoalActive: active,
			officialContinuationPrompt: prompt,
			hostAwaitingAsyncWork,
		};
	} catch (error) {
		record("goal", error, { kind: "goal-stop-observe" });
		return {
			officialGoalActive: false,
			officialContinuationPrompt: null,
			hostAwaitingAsyncWork: false,
		};
	}
}

export function needsGoalPreload(ctx) {
	try {
		const { session } = sessionRuntimeOf(ctx);
		const enabled = session?.getEnabledToolNames?.();
		return Boolean(
			Array.isArray(enabled) &&
				enabled.includes("js") &&
				!enabled.includes("goal") &&
				typeof session?.setActiveToolsByName === "function",
		);
	} catch {
		return false;
	}
}

export async function preloadOfficialGoalTool(ctx) {
	try {
		const { session } = sessionRuntimeOf(ctx);
		const enabled = session?.getEnabledToolNames?.();
		if (!Array.isArray(enabled) || typeof session?.setActiveToolsByName !== "function") return false;
		if (enabled.includes("goal")) return false;
		await session.setActiveToolsByName([...enabled, "goal"]);
		return true;
	} catch (error) {
		record("goal", error, { kind: "goal-preload" });
		return false;
	}
}
