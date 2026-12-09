// Thin async coroutine for `todo` and `break` controls.
// Shared identically by native tool invocations and `js` `api.*` calls.

import { errorResult } from "../results.mjs";

export const stewardControlSpecs = Object.freeze({
	todo: Object.freeze({
		description:
			"Dispatch a Herdchestra workflow scope. Recommended Golden Workflow: 1) sync steward when upcoming edits need full verbatim reference text in the shared prefix; 2) async qa for adversarial TDD RED tests alongside sync devops for GREEN; 3) sync devops to integrate once reports arrive. All six combinations of role in {steward, qa, devops} × mode in {sync, async} are legal—use async steward when you only need concise conclusions without keeping exploration transcripts in main context, async devops for disjoint parallel implementation slices, or sync qa for focused in-session verification.",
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
			"Exit the current scope. For async workers (steward, qa, or devops), include a concise report (findings/files touched, commands run, RED/pass status, unfinished work). From sync investigation, break once the design, contracts, and disjoint file map stand ready so outer Steward can dispatch the next wave.",
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			properties: Object.freeze({
				report: Object.freeze({ type: "string" }),
			}),
		}),
	}),
	relax: Object.freeze({
		description: [
			"Non-destructively compress future context presentation (including independent async sub-sessions inheriting this session) without mutating stored history.",
			"List every currently visible tool call in order as a numbered list with its tool name and retention level from none | action | full:",
			"1. bash, none",
			"2. read, action",
			"3. edit, full",
			"- none: hide both the tool call and its result from future context.",
			"- action: keep the tool call action, replace its result with \"Received.\".",
			"- full: keep both call and result intact.",
			"Repeating tool names enables minimum-edit-distance alignment for fault tolerance. Repeated relax calls merge monotonically under the tightest restriction (none < action < full). Consider calling relax outside a scope—after break and before todo.",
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
						"Numbered list of visible tool calls: `<index>. <tool>, <none|action|full>` per line (e.g. `1. bash, none\\n2. read, action`).",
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
			if (verdict.ok && station.role?.() === "steward" && typeof onExitSyncScope === "function") {
				await onExitSyncScope(verdict, ctx);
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
