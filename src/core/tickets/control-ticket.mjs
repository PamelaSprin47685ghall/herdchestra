// Thin async coroutine for `task` (wrapping native omp `task`) and `yield`
// (native omp `yield` contract `{ data?, error? }`, scoped by Herd roles).

import { isSubagentContext, taskRefusal } from "../domain/tool-policy.mjs";
import { errorResult } from "../results.mjs";

import { taskParameters } from "../domain/task-dispatch.mjs";

export const stewardControlSpecs = Object.freeze({
	task: Object.freeze({
		description: [
			"Only MAIN can dispatch. The entire batch is validated atomically (and rolled back on launch error) before entering sync. `context` carries shared deltas only (never pasted history): prepended to sync, sent once via native TaskTool `context` to async when task.batch is on (else prepended).",
			"`sync` stays in MAIN's live session and model (no fork; full execution process retained) and accepts inline steering and settled async reports without exiting. `async` runs each item in an isolated session on the background (`@task`/configured) model with MAIN's pre-dispatch prefix only (blind to siblings and sync) and returns `<task-result>` with serialized yield payload only (no tool trace or intermediate prose). Neither role can dispatch task or complete Goal.",
			"Roles: scout (read-only recon), qa (adversarial tests), devops (disjoint impl/integration), side (orthogonal work). Never pass model, thinking, or effort. Pass async: [] only when no independent slice helps.",
		].join("\n"),
		parameters: taskParameters,
	}),
	yield: Object.freeze({
		description: [
			'Submit your result: pass either {"data": <output>} (success) or {"error": "message"} (failure)—not both.',
			"- **Inside an async subagent**: ends the subagent and delivers `<task-result>` to MAIN containing serialized `data` (or `error`) only—tool calls, tool results, thinking, and intermediate assistant text do not auto-return. When `data` is non-null, native forwarding drops `error`. Outputs >5KB show a `<preview>` pointing to `agent://<id>` (transcript at `history://<id>`). Unwritten findings are lost to MAIN.",
			"- **Inside sync**: drops only the role overlay back to MAIN in the same session; does not store or forward `data`/`error` as a separate report because your reads and tool outputs are already live in context. Keep the exit call minimal.",
			"- **In MAIN**: forwards to native `yield` when active (otherwise a no-op).",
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
