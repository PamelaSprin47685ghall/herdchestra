// Thin async coroutine for `task` (wrapping native omp `task`) and `yield`
// (native omp `yield` contract `{ data?, error? }`, scoped by Herd roles).

import { isSubagentContext, taskRefusal } from "../domain/tool-policy.mjs";
import { errorResult } from "../results.mjs";

import { taskParameters } from "../domain/task-dispatch.mjs";

export const stewardControlSpecs = Object.freeze({
	task: Object.freeze({
		description: [
			"Only MAIN can dispatch. Provide context and a required sync item (one foreground role on the critical path; keeps MAIN from idling) plus optional async background items. Use both in one call to start them together. The whole batch is validated first.",
			"Use scout for read-only discovery, qa for adversarial tests, devops for implementation or integration, side for independent work. Never pass model, thinking, or effort.",
			"Background roles run on the task model. The foreground stays in this session and model, accepts steering and background reports, and returns to MAIN via yield. Neither role can dispatch more work.",
		].join("\n"),
		parameters: taskParameters,
	}),
	yield: Object.freeze({
		description: [
			'Submit your result: success as {"data": <output>} or failure as {"error": "message"}.',
			"- **Inside an async subagent**: ends it; only its report and structured `{ data, error }` payload return in the wake prompt, while its working transcript stays in the sub-session.",
			"- **Inside sync**: exits only the role overlay back to MAIN in the same session; it does not end the session or loop.",
			"- **In MAIN**: forwards to native `yield` when it is active.",
		].join("\n"),
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			properties: Object.freeze({
				data: Object.freeze({
					description: "Result payload (any JSON value).",
				}),
				error: Object.freeze({
					type: "string",
					description: "Error message when the work failed. Omit on success.",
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

// Native omp YieldTool declares {type, data, error} (see
// oh-my-pi/packages/coding-agent/src/tools/yield.ts buildYieldParameters).
// Forward exactly one of `data` / `error`: an empty {} would burn the native
// empty-result retry budget before aborting the child view.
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
	if (args === undefined || args === null) return { ok: true };
	if (typeof args !== "object" || Array.isArray(args)) {
		return { ok: false, message: 'yield takes an object: {"data": <output>} or {"error": "message"}.' };
	}
	if (args.error !== undefined && args.error !== null && typeof args.error !== "string") {
		return { ok: false, message: "yield error must be a string." };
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
			const verdict = commit.call(station, args ?? {}, ctx, { callId });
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

export async function executeControlTicket(station, name, args, options = {}) {
	return runControlTicket(station, name, args, options ?? {});
}
