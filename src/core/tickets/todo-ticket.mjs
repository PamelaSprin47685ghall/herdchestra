// Thin async coroutine for the managed `todo` tool.
//
// Preflight (shape/op/budget/impact gate + BlogHindsight ids) runs synchronously
// on the station/blog port before the native todo invocation. On native success
// the station ledger is reconciled and the blog is updated atomically per the
// prevalidated shape; the result carries details.todoBudget for UI/probe use.

import { projectTodoBudgetLines } from "../domain/todo-budget.mjs";
import { errorResult } from "../results.mjs";

export const TODO_TOOL_SPECS = Object.freeze({
	description: [
		"Each todo item MUST be the smallest independently verifiable O(1) closed loop: one concrete outcome plus one observable acceptance condition. Include its necessary discovery, action, and verification; split independent outcomes, not steps or tool calls. No standalone speculative exploration. Mark done only after observing the acceptance condition.",
		"Each item specifies a positive integer budget in points (1 point = one assistant beat = 100 centipoints). O(1) limits the scope of the outcome, not its budget or number of tool calls.",
		"Every call requires blogHindsight: { keep: number[], append: Array<{ q, a }> } — keep lists every active blog serial number still worth keeping (omitted active entries are dropped in place; pass [] to drop all), and append appends zero or more standalone Q&A entries to the shared SSOT blog and broadcasts them to other sessions. Use append: [] when nothing new was learned.",
		"Each async session inherits an independent copy of the fork-time todo ledger. Subsequent changes and deductions never affect other sessions. View the local ledger; if needed create a concrete todo with init/append, then use its returned ID as for in a later assistant turn. The todo tool itself is free and does not take for.",
		"init requires list: [{ phase, items: [{ content, budget }] }]; append requires items: [{ content, budget }] (phase optional); start/done/rm/drop require task text; view reads only. Old string item arrays are rejected.",
	].join("\n"),
	parameters: Object.freeze({
		type: "object",
		additionalProperties: false,
		required: ["op", "blogHindsight"],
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
			blogHindsight: Object.freeze({
				type: "object",
				additionalProperties: false,
				required: ["keep", "append"],
				description: "Required SSOT blog maintenance for every todo call.",
				properties: Object.freeze({
					keep: Object.freeze({
						type: "array",
						items: Object.freeze({ type: "integer", minimum: 1 }),
						description: "Active blog serial numbers that remain true and worth keeping.",
					}),
					append: Object.freeze({
						type: "array",
						items: Object.freeze({
							type: "object",
							additionalProperties: false,
							required: ["q", "a"],
							properties: Object.freeze({
								q: Object.freeze({ type: "string", minLength: 1 }),
								a: Object.freeze({ type: "string", minLength: 1 }),
							}),
						}),
						description: "New standalone Q&A entries to append (may be empty).",
					}),
				}),
			}),
		}),
	}),
});

function normalizeBlogOutcome(result) {
	if (!result || typeof result !== "object") return null;
	return {
		appended: Array.isArray(result.appended) ? result.appended : [],
		dropped: Array.isArray(result.dropped) ? result.dropped : [],
		revived: Array.isArray(result.revived) ? result.revived : [],
		active: Array.isArray(result.active) ? result.active : [],
	};
}

export async function executeTodoTicket({
	station,
	blogFor = null,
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
	const blogBinding = typeof blogFor === "function" ? blogFor(ctx) : null;
	const blogStation = blogBinding?.station ?? null;
	if (!blogStation || typeof blogStation.validateHindsight !== "function" || typeof blogStation.applyHindsight !== "function") {
		return errorResult("BLOG_UNAVAILABLE", "The SSOT blog station is unavailable for this todo call.");
	}
	const blogCheck = blogStation.validateHindsight(prepared.blogHindsight);
	if (!blogCheck?.ok) {
		return errorResult(
			blogCheck?.code ?? "INVALID_BLOG_HINDSIGHT",
			blogCheck?.message ?? "Invalid blogHindsight.",
		);
	}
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
	let blogResult;
	try {
		blogResult = blogStation.applyHindsight(prepared.blogHindsight, {
			sourceKey: blogBinding.sourceKey ?? null,
		});
	} catch (error) {
		return errorResult("BLOG_WRITE_FAILED", `The SSOT blog write threw: ${String(error?.message ?? error)}`);
	}
	if (blogResult && blogResult.ok === false) {
		return errorResult(
			blogResult.code ?? "BLOG_WRITE_FAILED",
			blogResult.message ?? "The SSOT blog write failed.",
		);
	}
	const details = {
		...(nativeResult.details && typeof nativeResult.details === "object" ? nativeResult.details : {}),
		todoBudget: committed.snapshot ?? station.todoBudgetSnapshot?.() ?? { items: [], sunk: { spent: 0, overdraft: 0 } },
		...(blogResult?.ok ? { blogHindsight: normalizeBlogOutcome(blogResult) } : {}),
	};
	const open = (details.todoBudget.items ?? []).filter(({ status }) => status === "pending" || status === "in_progress");
	const lines = projectTodoBudgetLines({ ...details.todoBudget, items: open });
	const attribution = open.length > 0
		? "Use an open todo ID from this list as the required for on chargeable calls. A newly created ID cannot be used until the next assistant turn."
		: "No open todo. Before a chargeable call, create a concrete todo, then use its ID as for in the next assistant turn.";
	return {
		...nativeResult,
		content: [
			...(Array.isArray(nativeResult.content) ? nativeResult.content : []),
			{ type: "text", text: ["Todo budget targets:", ...lines, attribution].join("\n") },
		],
		details,
	};
}
