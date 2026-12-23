// Thin async coroutine for the managed `todo` tool.
//
// Existing shape/op/budget/impact preflight runs on the station before the
// native todo invocation. On success, the authoritative ledger is reconciled.
// The result carries both the native accounting snapshot and a read-only tree
// projection of that snapshot; no separate plan or blog mutation occurs.

import { projectPlanLedger } from "../domain/plan-ledger.mjs";
import { errorResult } from "../results.mjs";

export const TODO_TOOL_SPECS = Object.freeze({
	description: [
		"Each todo item MUST be the smallest independently verifiable O(1) closed loop: one concrete outcome plus one observable acceptance condition. Include its necessary discovery, action, and verification; split independent outcomes, not steps or tool calls. No standalone speculative exploration. Mark done only after observing the acceptance condition.",
		"Each item specifies a positive integer budget in points (1 point = one assistant beat = 100 centipoints). O(1) limits the scope of the outcome, not its budget or number of tool calls.",
		"Every successful todo call returns a read-only /todo tree projected from the same authoritative budget ledger. Phase/task paths are display addresses; update tasks through these native todo operations using exact text and phase, not by inventing IDs or budgets.",
		"MAIN, sync, and all async children share the same live todo ledger. Changes and deductions by any participant affect the same todo IDs. View the shared ledger; if needed create a concrete todo with init/append, then use its returned ID as for in a later assistant turn. The todo tool itself is free and does not take for.",
		"init requires list: [{ phase, items: [{ content, budget }] }]; append requires items: [{ content, budget }] (phase optional); start/done/rm/drop require task text; view reads only. Old string item arrays are rejected.",
	].join("\n"),
	parameters: Object.freeze({
		type: "object",
		additionalProperties: false,
		required: ["op"],
		properties: Object.freeze({
			op: Object.freeze({
				type: "string",
				enum: Object.freeze(["init", "start", "done", "rm", "drop", "append", "view"]),
				description: "Todo operation.",
			}),
			list: Object.freeze({
				type: "array",
				description: "Phases for init: each item requires { content, budget (positive integer) }.",
				items: Object.freeze({
					type: "object",
					additionalProperties: false,
					required: ["phase", "items"],
					properties: Object.freeze({
						phase: Object.freeze({ type: "string", minLength: 1 }),
						items: Object.freeze({
							type: "array",
							minItems: 1,
							items: Object.freeze({
								type: "object",
								additionalProperties: false,
								required: ["content", "budget"],
								properties: Object.freeze({
									content: Object.freeze({
										type: "string",
										minLength: 1,
										description: "One smallest O(1) closed loop: deliver one concrete outcome; verify one observable acceptance condition.",
									}),
									budget: Object.freeze({ type: "integer", minimum: 1 }),
								}),
							}),
						}),
					}),
				}),
			}),
			items: Object.freeze({
				type: "array",
				minItems: 1,
				description: "Flat items for append: each requires { content, budget (positive integer) }.",
				items: Object.freeze({
					type: "object",
					additionalProperties: false,
					required: ["content", "budget"],
					properties: Object.freeze({
						content: Object.freeze({
							type: "string",
							minLength: 1,
							description: "One smallest O(1) closed loop: deliver one concrete outcome; verify one observable acceptance condition.",
						}),
						budget: Object.freeze({ type: "integer", minimum: 1 }),
					}),
				}),
			}),
			task: Object.freeze({
				anyOf: Object.freeze([
					Object.freeze({ type: "string", minLength: 1 }),
					Object.freeze({ type: "array", minItems: 1, items: Object.freeze({ type: "string", minLength: 1 }) }),
				]),
				description: "Exact task text for start/done/rm/drop (never an index or ID).",
			}),
			phase: Object.freeze({ type: "string" }),
		}),
	}),
});

export async function executeTodoTicket({
	station,
	args,
	ctx = null,
	callId = null,
	signal = null,
	onUpdate = null,
	beatKey = null,
} = {}) {
	if (!station || typeof station !== "object") {
		return errorResult("NO_STATION", "No station is bound to this context.");
	}
	if (typeof station.localTodoResult !== "function" && typeof ctx?.invokeTool !== "function") {
		return errorResult(
			"NATIVE_TODO_UNAVAILABLE",
			"This host does not expose ctx.invokeTool, so the native todo implementation cannot run.",
		);
	}
	const preparedVerdict = station.prepareTodoCall(args, ctx);
	if (!preparedVerdict?.ok) {
		return errorResult(
			preparedVerdict?.code ?? "INVALID_TODO",
			preparedVerdict?.message ?? "Invalid todo call.",
		);
	}
	const prepared = preparedVerdict.prepared;
	let nativeResult;
	try {
		nativeResult = typeof station.localTodoResult === "function"
			? station.localTodoResult(prepared)
			: await ctx.invokeTool(prepared.canonicalArgs, {
			signal: signal ?? undefined,
			onUpdate: onUpdate ?? undefined,
		});
	} catch (error) {
		return errorResult("TODO_NATIVE_FAILED", `The native todo call threw: ${String(error?.message ?? error)}`);
	}
	if (!nativeResult || typeof nativeResult !== "object") {
		return errorResult("TODO_NATIVE_INVALID", "The native todo call returned no result object.");
	}
	if (nativeResult.isError) return nativeResult;
	const phases = nativeResult.details?.phases;
	const committed = station.commitTodoCall(prepared, phases, { beatKey });
	if (!committed?.ok) {
		return errorResult(
			committed?.code ?? "TODO_COMMIT_FAILED",
			committed?.message ?? "The todo ledger could not commit the native result.",
		);
	}
	const details = {
		...(nativeResult.details && typeof nativeResult.details === "object" ? nativeResult.details : {}),
		todoBudget: committed.snapshot ?? station.todoBudgetSnapshot?.() ?? { items: [], sunk: { spent: 0, overdraft: 0 } },
	};
	try {
		details.planLedger = projectPlanLedger(details.todoBudget);
	} catch (error) {
		// A display error does not invalidate already committed native accounting.
		details.planLedgerError = String(error?.message ?? error);
	}
	const planText = details.planLedger
		? "Current plan (/todo, read-only view):\n" + JSON.stringify(details.planLedger)
		: "Current plan view unavailable: " + details.planLedgerError;
	return {
		...nativeResult,
		content: [
			...(Array.isArray(nativeResult.content) ? nativeResult.content : []),
			{ type: "text", text: planText },
		],
		details,
	};
}
