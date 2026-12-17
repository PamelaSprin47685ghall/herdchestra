// Thin async coroutine for `task` (wrapping native omp `task`) and `yield`
// (wrapping native omp `yield` with required `{ data, error, key, relax }`).

import { isSubagentContext, taskRefusal } from "../domain/tool-policy.mjs";
import { errorResult } from "../results.mjs";

const TASK_MODE_SCHEMA = Object.freeze({
	type: "string",
	enum: ["async", "sync"],
	description:
		"`async` (default) spawns a separate session; `sync` stays in the current MAIN session. Only MAIN may dispatch task; sync needs exactly one built-in item.",
});

const TASK_ITEM_SCHEMA = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["agent", "task", "solutionSpace"],
	properties: Object.freeze({
		agent: Object.freeze({
			type: "string",
			enum: ["scout", "qa", "devops", "side"],
			description:
				"Subagent role: `scout` (read-only reconnaissance), `qa` (adversarial RED tests & verification), `devops` (disjoint implementation & integration), or `side` (independent work orthogonal to the main thread).",
		}),
		mode: TASK_MODE_SCHEMA,
		name: Object.freeze({
			type: "string",
			description: "Optional short CamelCase agent label (≤32 chars).",
		}),
		task: Object.freeze({
			type: "string",
			minLength: 1,
			description: "Self-contained instructions for this subagent.",
		}),
		solutionSpace: Object.freeze({
			type: "string",
			description: "How open-ended the child's problem is (e.g. `one fix: rename, names given`; `deadlock cause open, no repro`).",
		}),
	}),
});

export const stewardControlSpecs = Object.freeze({
	task: Object.freeze({
		description: [
			"Dispatch from the outer MAIN session only; workers and sync roles must `yield` to MAIN before any further `task`.",
			"`async` (default) runs each item in its own session on the `task` model (never pass `model`, `thinking`, or `effort`); a batch may run independent items side by side. `sync` continues the single built-in item in this MAIN session and model, with no fork; exit with `yield({ data, error, key, relax })` back to MAIN. Async reports and user steering can arrive during sync without exiting it. Transplanted async records omit the `yield` call and result; the structured payload appears once in the wake prompt.",
		].join("\n"),
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			required: ["context", "tasks"],
			properties: Object.freeze({
				context: Object.freeze({
					type: "string",
					description: "Shared background prepended to every item in `tasks[]`.",
				}),
				mode: TASK_MODE_SCHEMA,
				tasks: Object.freeze({
					type: "array",
					minItems: 1,
					items: TASK_ITEM_SCHEMA,
					description: "Items to dispatch concurrently (async) or the single sync overlay item.",
				}),
			}),
		}),
	}),
	yield: Object.freeze({
		description: [
			"Finish a subagent or sync scope, or relax visible context, with structured delivery (`data`, `error`, `key`) and non-destructive context compression (`relax`). All four fields are required on every call.",
			"- **Inside an async subagent**: ends it, tightens the shared prefix (`NONE < replacement text < FULL`), transplants the relaxed record without its `yield` call/result, and puts `{ key, data, error }` once in the wake prompt.",
			"- **Inside sync**: exits only the role overlay back to MAIN in the same session; it does not end the session or loop and forwards nothing to native `yield`.",
			"- **Outside a subagent or sync scope (main session)**: applies `relax` without changing mode, and forwards a sanitized native `{ data }` or `{ error }` (key/relax stay herd-only) to native `ctx.invokeTool` when native `yield` is active.",
		].join("\n"),
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			required: ["data", "error", "key", "relax"],
			properties: Object.freeze({
				data: Object.freeze({
					description: "Structured result payload (any JSON value, or null when not applicable).",
				}),
				error: Object.freeze({
					type: ["string", "null"],
					description: "Error message on failure, or null / empty string on success.",
				}),
				key: Object.freeze({
					type: ["string", "number", "null"],
					description: "Optional section/item key, or null when not applicable.",
				}),
				relax: Object.freeze({
					type: "string",
					minLength: 1,
					description: [
						"Required on every yield call. Compress future context presentation (including inherited and transplanted subagent context) without mutating stored history. Use FULL entries for calls downstream waves still need verbatim; use NONE for dead ends.",
						"List every currently visible tool call in order, one entry per line (must be single-line), split at the first delimiter into `<tool>` and `NONE`, `FULL`, or any replacement text:",
						"1. bash, NONE",
						"2. read, exports verifyToken(jwt) and throws AuthError",
						"3. edit, FULL",
						"- NONE (exact uppercase): hide both the tool call and its result from future context.",
						"- FULL (exact uppercase): keep both call and result verbatim.",
						"- any other non-empty single-line string: keep the tool call and replace its result with `REPLACED BY RELAX -- <text>`.",
						"Repeating tool names enables minimum-edit-distance alignment for fault tolerance. Repeated yield calls merge monotonically under the restriction lattice (NONE < replacement text < FULL; a newer replacement text refines an earlier one without ever restoring dropped raw output).",
						"Single-line-per-entry numbered list of visible tool calls split at the first delimiter: `<index>. <tool>, <NONE|FULL|replacement text>` (e.g. `1. bash, NONE\\n2. read, exports verifyToken()`).",
					].join("\n"),
				}),
			}),
		}),
	}),
});

export function isStewardControl(name) {
	return Object.hasOwn(stewardControlSpecs, name);
}

export function endsScopeTurn(name) {
	return name === "yield";
}

function mergeNativeAndHerdResults(herdResult, nativeResult, detailsKey = "nativeTask") {
	if (!nativeResult) return herdResult;
	const herdContent = Array.isArray(herdResult?.content) ? herdResult.content : [];
	const nativeContent = Array.isArray(nativeResult?.content) ? nativeResult.content : [];
	return {
		...(nativeResult.isError ? { isError: true } : {}),
		content: [...herdContent, ...nativeContent],
		details: {
			...(herdResult?.details ?? {}),
			[detailsKey]: nativeResult?.details ?? null,
		},
	};
}

function resolveNativeInvoker(ctx, invokeNative) {
	if (typeof invokeNative === "function") return invokeNative;
	if (typeof ctx?.invokeTool === "function") {
		return (params, opts) => ctx.invokeTool(params, opts);
	}
	return null;
}

async function delegateNativeTask(nativeArgs, { ctx = null, signal = null, onUpdate = null, invokeNative = null } = {}) {
	const invoker = resolveNativeInvoker(ctx, invokeNative);
	if (!invoker) {
		return errorResult(
			"NATIVE_TASK_UNAVAILABLE",
			'Native omp "task" tool is unavailable in this context (ctx.invokeTool is missing). Use agent "scout", "qa", or "devops".',
		);
	}
	return await invoker(nativeArgs, { signal: signal ?? undefined, onUpdate: onUpdate ?? undefined });
}

// Native omp YieldTool only declares {type, data, error} (see
// oh-my-pi/packages/coding-agent/src/tools/yield.ts buildYieldParameters);
// `key` is declared only for workpool batches. Herd's `key`/`relax` must
// therefore never cross the native boundary, and an empty {} would burn
// the native empty-result retry budget before aborting the child view.
export function sanitizeNativeYieldArgs(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return {};
	if (args.data !== null && args.data !== undefined) return { data: args.data };
	if (typeof args.error === "string") {
		const trimmed = args.error.trim();
		if (trimmed !== "") return { error: trimmed };
	}
	return {};
}

function nativeYieldErrorText(result) {
	const parts = [];
	for (const block of Array.isArray(result?.content) ? result.content : []) {
		if (typeof block?.text === "string" && block.text !== "") parts.push(block.text);
	}
	const text = parts.join("\n").trim();
	return text !== "" ? text : "native yield returned error";
}

function withNativeYieldError(herdResult, message) {
	return {
		content: Array.isArray(herdResult?.content) ? herdResult.content : [],
		details: {
			...(herdResult?.details ?? {}),
			nativeYieldError: message,
		},
	};
}

function validateYieldFields(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return { ok: false, message: "yield requires an object with data, error, key, and relax." };
	}
	const missing = [];
	for (const field of ["data", "error", "key", "relax"]) {
		if (!Object.hasOwn(args, field)) missing.push(field);
	}
	if (missing.length > 0) {
		return {
			ok: false,
			message: `yield requires all four fields (data, error, key, relax); missing: ${missing.join(", ")}.`,
		};
	}
	return { ok: true };
}

export async function executeControlTicket(
	station,
	name,
	args,
	{
		callId = null,
		ctx = null,
		signal = null,
		onUpdate = null,
		invokeNative = null,
		onLaunchQa = null,
		onDeliverQa = null,
	} = {},
) {
	try {
		if (!station && isSubagentContext(ctx)) {
			if (name === "task") return taskRefusal();
			const forward = resolveNativeInvoker(ctx, invokeNative);
			if (name === "yield" && forward) return await forward(sanitizeNativeYieldArgs(args), { signal, onUpdate });
		}
		if (!station || typeof station !== "object") {
			return errorResult("NO_STATION", "No station is bound to this context.");
		}
		if (name === "task") {
			const begin = typeof station.beginTask === "function" ? station.beginTask : station.beginTodo;
			const verdict = begin.call(station, args, ctx, { callId });
			if (verdict.kind === "native") {
				return await delegateNativeTask(verdict.nativeArgs, {
					ctx,
					signal,
					onUpdate,
					invokeNative,
				});
			}
			if (verdict.kind === "async") {
				const specs = Array.isArray(verdict.launchSpecs)
					? verdict.launchSpecs
					: verdict.launchSpec
						? [verdict.launchSpec]
						: [];
				const hasTickets = Array.isArray(verdict.tickets)
					? verdict.tickets.length > 0
					: Boolean(verdict.ticket);
				if (!hasTickets && typeof onLaunchQa === "function") {
					for (const spec of specs) {
						const launched = await onLaunchQa(spec, ctx, { callId, signal });
						if (launched?.isError) return launched;
					}
				}
				if (verdict.nativeArgs) {
					const nativeResult = await delegateNativeTask(verdict.nativeArgs, {
						ctx,
						signal,
						onUpdate,
						invokeNative,
					});
					return mergeNativeAndHerdResults(verdict.result, nativeResult, "nativeTask");
				}
			}
			return verdict.result;
		}
		if (name === "yield") {
			const fieldsCheck = validateYieldFields(args);
			if (!fieldsCheck.ok) {
				return errorResult("INVALID_YIELD", fieldsCheck.message);
			}

			const commit = typeof station.commitYield === "function" ? station.commitYield : station.commitBreak;
			const verdict = commit.call(station, args, ctx, { callId });
			if (!verdict.ok) return verdict.result;

			if (verdict.exitedScope === true) {
				// Sync-scope exit: stay in this session. Never end the subagent,
				// never deliver a report, and never forward to native yield—
				// the station's non-terminal section keeps the loop running.
				return verdict.result;
			}

			const nativeInvoker = resolveNativeInvoker(ctx, invokeNative);
			const isWorker = station.role?.() === "worker";
			if (isWorker && typeof onDeliverQa === "function") {
				await onDeliverQa(station.scopeId(), verdict.report ?? "", ctx);
			}

			const nativeArgs = sanitizeNativeYieldArgs(args);
			if (nativeInvoker && Object.keys(nativeArgs).length > 0) {
				if (isWorker) {
					// The worker is already delivered (hasDelivered settles the
					// subscope; stopAfterBreak only fires on !isError+stopLoop).
					// A native failure here must never flip the herd success.
					try {
						const nativeResult = await nativeInvoker(nativeArgs, {
							signal: signal ?? undefined,
							onUpdate: onUpdate ?? undefined,
						});
						if (nativeResult?.isError) {
							return withNativeYieldError(verdict.result, nativeYieldErrorText(nativeResult));
						}
						return mergeNativeAndHerdResults(verdict.result, nativeResult, "nativeYield");
					} catch (error) {
						return withNativeYieldError(verdict.result, String(error?.message ?? error));
					}
				}
				const nativeResult = await nativeInvoker(nativeArgs, {
					signal: signal ?? undefined,
					onUpdate: onUpdate ?? undefined,
				});
				return mergeNativeAndHerdResults(verdict.result, nativeResult, "nativeYield");
			}

			return verdict.result;
		}
		return errorResult("UNKNOWN_CONTROL", "Unknown Steward control.");
	} catch (error) {
		return errorResult("STEWARD_TICKET_FAILED", String(error?.message ?? error));
	}
}
