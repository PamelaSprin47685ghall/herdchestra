// Thin async coroutine for `task` (wrapping native omp `task`) and `yield`
// (wrapping native omp `yield` with required `{ data, error, key, relax }`).

import { errorResult } from "../results.mjs";

const TASK_ITEM_SCHEMA = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["agent", "task", "solutionSpace"],
	properties: Object.freeze({
		agent: Object.freeze({
			type: "string",
			enum: ["scout", "qa", "devops", "side"],
			description:
				"Subagent role: `scout` (read-only reconnaissance), `qa` (adversarial RED tests & verification), `devops` (disjoint implementation & integration), or `side` (independent side-track work orthogonal to the main thread).",
		}),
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
			"Spawn asynchronous subagents (`tasks[]`) on the `task` model with lazy-prefix context inheritance (allowed from both the main session and nested subagents).",
			"Four built-in agents are available: `scout` (read-only reconnaissance), `qa` (adversarial RED tests & verification), `devops` (disjoint implementation & integration), and `side` (independent work orthogonal to the main thread). All subagents run on the `task` model—do not specify `model`, `thinking`, or `effort`.",
			"Each subagent lazily inherits its parent's relaxed context prefix and finishes with `yield({ data, error, key, relax })`, lazily transplanting its relaxed working record right before the final structured wake prompt.",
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
				tasks: Object.freeze({
					type: "array",
					minItems: 1,
					items: TASK_ITEM_SCHEMA,
					description: "Subagents to spawn concurrently.",
				}),
			}),
		}),
	}),
	yield: Object.freeze({
		description: [
			"Finish a subagent or relax visible context with structured delivery (`data`, `error`, `key`) and non-destructive context compression (`relax`). All four fields are required.",
			"- **Inside a subagent (`scout`, `qa`, or `devops`)**: ends the subagent, monotonically tightens the shared prefix (`NONE < replacement text < FULL`), lazily transplants the relaxed working record right before the wake prompt, and places the structured `{ key, data, error }` payload in that final wake prompt.",
			"- **Outside a subagent (outer Steward or native mode)**: applies `relax` without changing mode, and forwards a sanitized native `{ data }` or `{ error }` (key/relax stay herd-only) to native `ctx.invokeTool` when native `yield` is active.",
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

			const nativeInvoker = resolveNativeInvoker(ctx, invokeNative);
			const isWorker = station.role?.() === "worker";

			const commit = typeof station.commitYield === "function" ? station.commitYield : station.commitBreak;
			const verdict = commit.call(station, args, ctx, { callId });
			if (!verdict.ok) return verdict.result;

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
