// Thin async coroutine for `task` (wrapping native omp `task`) and `yield`
// (wrapping native omp `yield` with required `{ data, error, key, relax }`).

import { isSubagentContext, taskRefusal } from "../domain/tool-policy.mjs";
import { appendRelaxAnnotation } from "../domain/relax.mjs";
import { errorResult } from "../results.mjs";

import { taskParameters } from "../domain/task-dispatch.mjs";

export const stewardControlSpecs = Object.freeze({
	task: Object.freeze({
		description: [
			"Only MAIN can dispatch. Provide context and at least one of sync (one foreground item) or async (background items). Use both in one call to start them together. The whole batch is validated first.",
			"Use scout for read-only discovery, qa for adversarial tests, devops for implementation or integration, side for independent work. Never pass model, thinking, or effort.",
			"Background roles run on the task model. The foreground stays in this session and model, accepts steering and background reports, and returns to MAIN via yield. Neither role can dispatch more work.",
		].join("\n"),
		parameters: taskParameters,
	}),
	yield: Object.freeze({
		description: [
			"Finish a subagent or sync scope, or relax visible context, with structured delivery (`data`, `error`, `key`) and non-destructive context compression (`relax`). All four fields are required on every call.",
			"- **Inside an async subagent**: ends it, tightens the shared prefix (`none` absorbs everything; `compact` merges by lower importance + newer note), transplants the relaxed record without its `yield` call/result, and puts `{ key, data, error }` once in the wake prompt.",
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
					description: [
						"Required on every yield call. Single-line-per-entry numbered list with exactly one entry per tool call visible before this call, in order (the count is annotated at the end of every tool result after a NUL+BOM separator), split at the first delimiter into `<tool>` and a relax rule (compresses future context presentation, including inherited and transplanted subagent context, without mutating stored history). A wrong entry count is rejected with RELAX_COUNT_MISMATCH; invalid or out-of-range compact ranks are rejected with INVALID_RELAX_RANK. Rewrite from the latest count annotation:",
						"1. bash, none",
						"2. read, compact 2 exports verifyToken(jwt) and throws AuthError",
						"3. edit, compact 1 edited a.mjs line 42",
						"- Invisible calls (earlier `none`, compacted away, excluded from context, parked `goal`, or this call and its same-turn siblings) are naturally invisible and take no number.",
						"- A call already replaced by `REPLACED BY RELAX -- <text>` is still visible and keeps its number.",
						"- `none`: hide both the tool call and its result from future context immediately; it absorbs every later rule.",
						"- `compact <rank> <note>`: rank is an integer in 1..N (N = exact visible tool-call count); compact ranks must be distinct (a partial permutation of 1..N; `none` entries omit their rank, so missing ranks are allowed), and a higher rank means more important (compacted later). Never write 0.0..1.0 decimals. Defer replacing the result with `REPLACED BY RELAX -- <note>` until pre-compaction preprocessing activates it (lowest rank first, until the view falls below 1/3 of the context window; if that cannot be reached, all activations roll back and host compaction proceeds). Importance is relative only — rank calls against each other; nothing is absolutely undeletable, and under pressure even the most important call can be compacted away.",
						"- No brackets, quotes, or escapes; the note is the rest of the line verbatim.",
						"- An empty string is valid only when zero tool calls are visible before this call.",
						"- After a RELAX_COUNT_MISMATCH or INVALID_RELAX_RANK rejection, the rejected yield call and its same-turn siblings become visible before your next attempt. Size the retry from the latest \"Visible tool calls before a yield\" count annotated at the end of that tool result (and re-rank within the new 1..N range); do not reuse the rejected count. Every visible tool call must appear exactly once.",
						"- Strictly forbidden: filling `relax` mechanically. Never repeat identical placeholder rules, invent tool names, or copy one rule for every call. Each entry must name the real visible tool call and give a semantically accurate rule: dead-end calls get `none`; retained context gets `compact <rank> <note>` with a truthful, specific note.",
						"Repeating tool names enables minimum-edit-distance alignment for fault tolerance. Repeated yield calls merge monotonically (`none` absorbs everything; between two `compact` rules the lower importance and the newer note win without restoring dropped raw output).",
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

function mergeNativeYield(herdResult, nativeResult) {
	if (!nativeResult) return herdResult;
	const herdContent = Array.isArray(herdResult?.content) ? herdResult.content : [];
	const nativeContent = Array.isArray(nativeResult?.content) ? nativeResult.content : [];
	return {
		...(nativeResult.isError ? { isError: true } : {}),
		content: [...herdContent, ...nativeContent],
		details: {
			...(herdResult?.details ?? {}),
			nativeYield: nativeResult?.details ?? null,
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

async function runControlTicket(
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
			const verdict = station.beginTask(args, ctx, { callId });
			if (verdict.launchSpecs && !verdict.tickets.length && onLaunchQa) {
				const results = await Promise.all(verdict.launchSpecs.map(spec => onLaunchQa(spec, ctx, { callId, signal })));
				const failed = results.find(result => result?.isError);
				if (failed) return failed;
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
						return mergeNativeYield(verdict.result, nativeResult);
					} catch (error) {
						return withNativeYieldError(verdict.result, String(error?.message ?? error));
					}
				}
				const nativeResult = await nativeInvoker(nativeArgs, {
					signal: signal ?? undefined,
					onUpdate: onUpdate ?? undefined,
				});
				return mergeNativeYield(verdict.result, nativeResult);
			}

			return verdict.result;
		}
		return errorResult("UNKNOWN_CONTROL", "Unknown Steward control.");
	} catch (error) {
		return errorResult("STEWARD_TICKET_FAILED", String(error?.message ?? error));
	}
}

function annotateControlResult(result, station, ctx) {
	if (!result || !station || typeof station.countVisibleToolCalls !== "function") return result;
	let visibleCount = 0;
	try {
		visibleCount = station.countVisibleToolCalls(ctx) ?? 0;
	} catch {
		visibleCount = 0;
	}
	return appendRelaxAnnotation(result, { visibleCount });
}

export async function executeControlTicket(station, name, args, options = {}) {
	const opts = options ?? {};
	const ctx = opts.ctx ?? null;
	const result = await runControlTicket(station, name, args, opts);
	return annotateControlResult(result, station, ctx);
}
