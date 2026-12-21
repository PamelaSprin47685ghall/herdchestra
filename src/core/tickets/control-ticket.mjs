// Thin async coroutine for `task` (wrapping native omp `task`) and `yield`
// (native omp `yield` contract `{ data?, error? }`, scoped by Herd roles).

import { isSubagentContext, taskRefusal } from "../domain/tool-policy.mjs";
import { errorResult } from "../results.mjs";

import { taskParameters } from "../domain/task-dispatch.mjs";

export const stewardControlSpecs = Object.freeze({
	task: Object.freeze({
		description: [
			"Only MAIN can dispatch. Provide context, a required sync item (one foreground role on the critical path; keeps MAIN from idling), and a required async array of background items (pass [] only after thinking carefully about whether there truly are no independent slices to run in parallel). Use both to start them together. The whole batch is validated first.",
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

function mergeNativeTaskResult(herdResult, nativeResults) {
	const list = Array.isArray(nativeResults) ? nativeResults : [nativeResults];
	const herdContent = Array.isArray(herdResult?.content) ? herdResult.content : [];
	const extraContent = [];
	let mergedDetails = { ...(herdResult?.details ?? {}) };
	for (const item of list) {
		if (!item) continue;
		if (Array.isArray(item.content)) extraContent.push(...item.content);
		if (item.details && typeof item.details === "object") {
			mergedDetails = { ...mergedDetails, ...item.details };
		}
	}
	return {
		content: [...herdContent, ...extraContent],
		details: mergedDetails,
	};
}

function buildOfficialTaskItem(spec, useBatchContext = false) {
	return {
		agent: "task",
		name: spec.scopeId,
		task: (useBatchContext ? spec.batchBirthReceipt : spec.birthReceipt) || spec.birthReceipt || spec.task,
		solutionSpace: spec.solutionSpace ?? "standard",
		outputSchema: {},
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
		onBeforeOfficialTask = null,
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
			if (verdict.launchSpecs?.length) {
				const nativeInvoker = resolveNativeInvoker(ctx, invokeNative);
				if (nativeInvoker) {
					// Mark scopes delegated BEFORE invoking TaskTool so Steward sees
					// runningCount=0 (hostAwaitingAsyncWork drives parking), while
					// keeping prefixState="pending" until the parent's tool-batch
					// boundary (`receipt-commit` / `agent_end` / `session_stop`)
					// flushes matching toolResults before recording `herdchestra.fork`.
					station.prepareOfficialAsyncPending?.(verdict.launchSpecs, ctx);
					station.markOfficialAsyncDelegated?.(verdict.launchSpecs);
					await onBeforeOfficialTask?.(verdict.launchSpecs, ctx);
					const invokeOpts = {
						signal: signal ?? undefined,
						onUpdate: onUpdate ?? undefined,
					};
					const batchEnabled = station.isTaskBatchEnabled?.(ctx) !== false;
					const batchContext = typeof args?.context === "string" ? args.context.trim() : "";
					const useBatchContext = batchEnabled && batchContext !== "";
					const nativeResults = batchEnabled
						? [
								await nativeInvoker(
									{
										context: batchContext,
										wake: "all",
										tasks: verdict.launchSpecs.map(spec => buildOfficialTaskItem(spec, useBatchContext)),
									},
									invokeOpts,
								),
							]
						: await Promise.all(
								verdict.launchSpecs.map(spec => nativeInvoker(buildOfficialTaskItem(spec, false), invokeOpts)),
							);
					const failed = nativeResults.find(result => result?.isError);
					if (failed) return failed;
					return mergeNativeTaskResult(verdict.result, nativeResults);
				}
				if (!verdict.tickets?.length && onLaunchQa) {
					const results = await Promise.all(
						verdict.launchSpecs.map(spec => onLaunchQa(spec, ctx, { callId, signal })),
					);
					const failed = results.find(result => result?.isError);
					if (failed) return failed;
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
			if (nativeInvoker && (isWorker || Object.keys(nativeArgs).length > 0)) {
				// Return native YieldTool result directly with top-level YieldDetails
				// (`status`, `data`, `error`, `type`, `complete`, `schemaOverridden`)
				// intact so official TaskTool `yieldItem()` settles the subagent.
				return await nativeInvoker(nativeArgs, {
					signal: signal ?? undefined,
					onUpdate: onUpdate ?? undefined,
				});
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
