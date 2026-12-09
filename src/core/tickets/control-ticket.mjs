// Thin async coroutine for `todo` and `break` controls.
// Shared identically by native tool invocations and `js` `api.*` calls.

import { errorResult } from "../results.mjs";

export const stewardControlSpecs = Object.freeze({
	todo: Object.freeze({
		description:
			"Run an ordered Herdchestra workflow stage (pipeline stages, not a task-type menu): 1) sync steward for thorough pre-branch reconnaissance until the full design, shared contracts, and disjoint files are ready to write; 2) async qa (report only) to author TDD RED tests alongside 3) sync devops executing GREEN; 4) sync devops to integrate once QA reports arrive.",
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
					description: "Optional short label for an asynchronous QA scope (for example: parser-tests).",
				}),
				model: Object.freeze({
					type: "string",
					description:
						"Optional QA worker model override for async QA: inherit, smol[:thinking], or [provider/]model[:thinking].",
				}),
				thinking: Object.freeze({
					type: "string",
					enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"],
					description: "Optional thinking level override for async QA.",
				}),
			}),
		}),
	}),
	break: Object.freeze({
		description:
			"Exit the current scope. For QA, include a concise report (test paths, command, RED/pass status). From sync investigation, break only once the full design, contracts, and disjoint file map stand complete and ready to write—never push unfinished investigation into DevOps—then dispatch async QA TDD RED todo(s) before opening sync DevOps GREEN.",
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			properties: Object.freeze({
				report: Object.freeze({ type: "string" }),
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
	{ callId = null, ctx = null, signal = null, onLaunchQa = null, onDeliverQa = null } = {},
) {
	try {
		if (!station || typeof station !== "object") {
			return errorResult("NO_STATION", "No station is bound to this context.");
		}
		if (name === "todo") {
			const verdict = station.beginTodo(args, ctx);
			if (verdict.kind === "async" && !verdict.ticket && typeof onLaunchQa === "function") {
				const launched = await onLaunchQa(verdict.launchSpec, ctx, { callId, signal });
				if (launched?.isError) return launched;
			}
			return verdict.result;
		}
		if (name === "break") {
			const verdict = station.commitBreak(args);
			if (verdict.ok && station.role?.() === "worker" && typeof onDeliverQa === "function") {
				await onDeliverQa(station.scopeId(), verdict.report, ctx);
			}
			return verdict.result;
		}
		return errorResult("UNKNOWN_CONTROL", "Unknown Steward control.");
	} catch (error) {
		return errorResult("STEWARD_TICKET_FAILED", String(error?.message ?? error));
	}
}
