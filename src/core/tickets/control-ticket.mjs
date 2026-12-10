// Thin async coroutine for `todo` and `break` controls.
// Shared identically by native tool invocations and `js` `api.*` calls.

import { errorResult } from "../results.mjs";
import { bashSelectSpec, bashSelectTicket } from "./bash-select-ticket.mjs";
import { rgSelectSpec, rgSelectTicket } from "./rg-select-ticket.mjs";

export const stewardControlSpecs = Object.freeze({
	rg_select: rgSelectSpec,
	bash_select: bashSelectSpec,
	todo: Object.freeze({
		description:
			"Open a QA or DevOps scope. Use rg_select to investigate. Dispatch independent async QA before sync DevOps; integrate and verify in sync DevOps.",
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			required: ["mode", "role", "task"],
			properties: Object.freeze({
				mode: Object.freeze({ type: "string", enum: ["async", "sync"] }),
				role: Object.freeze({ type: "string", enum: ["qa", "devops"] }),
				task: Object.freeze({ type: "string", minLength: 1 }),
				name: Object.freeze({
					type: "string",
					description: "Optional short label for an asynchronous worker scope (for example: parser-tests or router-impl).",
				}),
			}),
		}),
	}),
	break: Object.freeze({
		description: 'End the scope and deliver the report. Optionally exec one tool after leaving; normal permissions and dispatch rules apply. Examples: Scout attaches source with exec {tool:"rg_select",args:{...}}; DevOps attaches a test with exec {tool:"bash_select",args:{command:"bun test",intent:"Check integration tests; the exit code and runner output establish the outcome.",accept:"1"}}; Lead starts another scope with exec {tool:"todo",args:{mode:"sync",role:"devops",task:"Integrate and verify"}}.',
		parameters: Object.freeze({
			type: "object", additionalProperties: false,
			properties: Object.freeze({
				report: { type: "string", description: "Findings, changes, verification, and gaps." },
				exec: {
					type: "object", additionalProperties: false, required: ["tool", "args"],
					properties: { tool: { type: "string" }, args: { type: "object", additionalProperties: true } },
					description: "One actual tool call. Append its result to the report.",
				},
			}),
		}),
	}),
	relax: Object.freeze({
		description: [
			"Compress future context presentation (including inherited async context) without mutating stored history. Use relax outside a scope if much work remains or a large share of earlier context is no longer useful; otherwise skip it.",
			"List every currently visible tool call in order, one entry per line (must be single-line), split at the first delimiter into `<tool>` and `NONE`, `FULL`, or any replacement text:",
			"1. bash_select, NONE",
			"2. read, exports verifyToken(jwt) and throws AuthError",
			"3. edit, FULL",
			"- NONE (exact uppercase): hide both the tool call and its result from future context.",
			"- FULL (exact uppercase): keep both call and result verbatim.",
			"- any other non-empty single-line string: keep the tool call and replace its result with `REPLACED BY RELAX -- <text>`.",
			"Repeating tool names enables minimum-edit-distance alignment for fault tolerance. Repeated relax calls merge monotonically under the restriction lattice (NONE < replacement text < FULL; a newer replacement text refines an earlier one without ever restoring dropped raw output).",
		].join("\n"),
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			required: ["ol"],
			properties: Object.freeze({
				ol: Object.freeze({
					type: "string",
					minLength: 1,
					description:
						"Single-line-per-entry numbered list of visible tool calls split at the first delimiter: `<index>. <tool>, <NONE|FULL|replacement text>` (e.g. `1. bash_select, NONE\\n2. read, exports verifyToken()`).",
				}),
			}),
		}),
	}),
});

export function isStewardControl(name) {
	return Object.hasOwn(stewardControlSpecs, name);
}

export function endsScopeTurn(name) {
	return name === "break";
}

export async function executeBreakTail(station, call, options) {
	try {
		const { tool, args } = call;
		const worker = station.role?.() === "worker";
		if (worker && !station.projectionFor(options.ctx).tools.includes(tool)) {
			return errorResult("TOOL_UNAVAILABLE", `"${tool}" is not allowed in this scope.`);
		}
		if (tool === "rg_select") return await rgSelectTicket(station, args, { ...options, tail: true });
		if (isStewardControl(tool)) return await executeControlTicket(station, tool, args, options);
		return await station.host.tools.execute(tool, options.callId, args, options.signal, options.onUpdate, options.ctx, { live: true });
	} catch (error) {
		return errorResult("EXEC_FAILED", String(error?.message ?? error));
	}
}

function validBreak(args) {
	if (args?.next != null || args?.rg_select != null) return false;
	const call = args?.exec;
	return call == null || (
		typeof call.tool === "string" && call.tool !== "" && !["bash", "grep", "break", "js"].includes(call.tool) &&
		call.args && typeof call.args === "object" && !Array.isArray(call.args)
	);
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
		onLaunchQa = null,
		launchScout = null,
		onDeliverQa = null,
		onEnterSyncScope = null,
		onExitSyncScope = null,
	} = {},
) {
	try {
		if (!station || typeof station !== "object") {
			return errorResult("NO_STATION", "No station is bound to this context.");
		}
		if (name === "bash_select") return await bashSelectTicket(station, args, { callId, ctx, signal, onUpdate, launchScout });
		if (name === "rg_select") return await rgSelectTicket(station, args, { ctx, signal, launchScout });
		if (name === "todo") {
			const verdict = station.beginTodo(args, ctx);
			if (verdict.kind === "sync" && typeof onEnterSyncScope === "function") {
				await onEnterSyncScope(verdict, ctx);
			}
			if (verdict.kind === "async" && !verdict.ticket && typeof onLaunchQa === "function") {
				const launched = await onLaunchQa(verdict.launchSpec, ctx, { callId, signal });
				if (launched?.isError) return launched;
			}
			return verdict.result;
		}
		if (name === "break") {
			if (!validBreak(args)) return errorResult("INVALID_EXEC", "Use break.exec with one {tool,args} call. The old break fields are not supported.");
			const verdict = station.commitBreak(args, ctx, callId);
			if (!verdict.ok) return verdict.result;
			if (station.role?.() === "worker") {
				if (typeof onDeliverQa === "function") await onDeliverQa(station.scopeId(), verdict.report, ctx);
				return verdict.result;
			}
			await onExitSyncScope?.(verdict, ctx);
			if (!args?.exec) return verdict.result;
			const result = await executeBreakTail(station, args.exec, {
				callId: `${callId}:exec`, ctx, signal, onUpdate, launchScout,
				onLaunchQa, onEnterSyncScope, onExitSyncScope,
			});
			return {
				...verdict.result,
				content: [...verdict.result.content, ...(result?.content ?? [])],
				details: { ...verdict.result.details, exec: result?.details },
				...(result?.isError ? { isError: true } : {}),
			};
		}
		if (name === "relax") {
			if (typeof station.commitRelax !== "function") {
				return errorResult("UNSUPPORTED", "relax is not supported by this station.");
			}
			const verdict = station.commitRelax(args, ctx, { callId });
			return verdict.result;
		}
		return errorResult("UNKNOWN_CONTROL", "Unknown Steward control.");
	} catch (error) {
		return errorResult("STEWARD_TICKET_FAILED", String(error?.message ?? error));
	}
}
