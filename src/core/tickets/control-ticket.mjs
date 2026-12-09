// Thin async coroutine for `todo` and `break` controls.
// Shared identically by native tool invocations and `js` `api.*` calls.

import { errorResult } from "../results.mjs";

export const stewardControlSpecs = Object.freeze({
	todo: Object.freeze({
		description:
			"Dispatch a Herdchestra scope. For implementation the Golden Workflow is the minimum, not a task-type menu: 1) read-only sync Steward until design, shared contracts, edge cases, and disjoint file ownership are ready to write; 2) dispatch independent async QA for adversarial RED checks, then open 3) sync DevOps for GREEN alongside QA; 4) once QA reports arrive, open sync DevOps to integrate and verify. All six role/mode combinations are legal; use extra scopes where they help, not to replace those stages.",
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			required: ["mode", "role", "task"],
			properties: Object.freeze({
				mode: Object.freeze({ type: "string", enum: ["async", "sync"] }),
				role: Object.freeze({ type: "string", enum: ["steward", "qa", "devops"] }),
				task: Object.freeze({ type: "string", minLength: 1 }),
				name: Object.freeze({
					type: "string",
					description: "Optional short label for an asynchronous worker scope (for example: auth-recon, parser-tests, or router-impl).",
				}),
			}),
		}),
	}),
	break: Object.freeze({
		description:
			"Exit the current scope. In sync investigation, break only when the design, shared contracts, edge cases, and disjoint file map are ready to write; return to outer Steward to dispatch independent async QA before sync DevOps. For async workers (steward, qa, or devops), report exact paths, commands, observed RED/pass status, and unfinished work; workers cannot use `next`. From a synchronous scope, omit `next` to return to outer Steward (needed before dispatching async work, calling relax, or finishing), or pass `next: { role, task }` to atomically switch to a next synchronous scope whose prerequisites are already met; do not use it to bypass async QA dispatch or integration. If you still need to dispatch async work, omit next and return to outer Steward first: the break.next fast path skips the dispatch turn. If asynchronous worker reports are already ready when `next` is supplied, `next` is ignored without error and you return to outer Steward with those reports injected so you can reopen immediately or adapt.",
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			properties: Object.freeze({
				report: Object.freeze({ type: "string" }),
				next: Object.freeze({
					type: "object",
					additionalProperties: false,
					required: ["role", "task"],
					description:
						"Optional next synchronous scope to enter atomically from a synchronous scope (ignored without error when ready async reports are waiting, returning to outer Steward with those reports instead). Async workers ignore `next`.",
					properties: Object.freeze({
						role: Object.freeze({ type: "string", enum: ["steward", "qa", "devops"] }),
						task: Object.freeze({ type: "string", minLength: 1 }),
					}),
				}),
			}),
		}),
	}),
	relax: Object.freeze({
		description: [
			"Compress future context presentation (including inherited async context) without mutating stored history. Use relax outside a scope if much work remains or a large share of earlier context is no longer useful; otherwise skip it.",
			"List every currently visible tool call in order, one entry per line (must be single-line), split at the first delimiter into `<tool>` and `NONE`, `FULL`, or any replacement text:",
			"1. bash, NONE",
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
						"Single-line-per-entry numbered list of visible tool calls split at the first delimiter: `<index>. <tool>, <NONE|FULL|replacement text>` (e.g. `1. bash, NONE\\n2. read, exports verifyToken()`).",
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

export async function executeControlTicket(
	station,
	name,
	args,
	{
		callId = null,
		ctx = null,
		signal = null,
		onLaunchQa = null,
		onDeliverQa = null,
		onEnterSyncScope = null,
		onExitSyncScope = null,
	} = {},
) {
	try {
		if (!station || typeof station !== "object") {
			return errorResult("NO_STATION", "No station is bound to this context.");
		}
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
			const verdict = station.commitBreak(args);
			if (verdict.ok && station.role?.() === "steward") {
				if (verdict.transitioned === true) {
					if (typeof onEnterSyncScope === "function") {
						await onEnterSyncScope(verdict, ctx);
					}
				} else if (typeof onExitSyncScope === "function") {
					await onExitSyncScope(verdict, ctx);
				}
			}
			if (verdict.ok && station.role?.() === "worker" && typeof onDeliverQa === "function") {
				await onDeliverQa(station.scopeId(), verdict.report, ctx);
			}
			return verdict.result;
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
