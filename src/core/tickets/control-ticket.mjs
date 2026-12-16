// Thin async coroutine for `todo` and `break` controls.
// Shared identically by native tool invocations and `js` `api.*` calls.

import { errorResult } from "../results.mjs";

export const stewardControlSpecs = Object.freeze({
	todo: Object.freeze({
		description:
			"Dispatch an asynchronous Herdchestra subscope (`steward`, `qa`, or `devops`) that lazily inherits the current relaxed prefix and transplants its relaxed working record back upon `break({ relax })`. Follow system prompt §Herdchestra Workflow (implementation floor: read-only `steward` recon -> parallel adversarial `qa` RED + disjoint `devops` GREEN -> `devops` integration).",
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			required: ["role", "task"],
			properties: Object.freeze({
				role: Object.freeze({ type: "string", enum: ["steward", "qa", "devops"] }),
				task: Object.freeze({ type: "string", minLength: 1 }),
				name: Object.freeze({
					type: "string",
					description: "Optional short label for the subscope (for example: auth-recon, parser-tests, or router-impl).",
				}),
			}),
		}),
	}),
	break: Object.freeze({
		description:
			"Exit the current subscope when inside one, and apply the required non-destructive context relaxation in every context (subscopes, outer Steward, and native mode). Inside a subscope (`steward`, `qa`, or `devops`), your `relax` rules monotonically tighten the shared prefix and your relaxed subscope working record (minus thinking and Herd injections, with final `break` args cleared) is lazily transplanted back into outer Steward right before the exit/wake prompt. Outside a subscope (outer Steward or native mode), `break` applies only the relaxation and leaves the mode unchanged.",
		parameters: Object.freeze({
			type: "object",
			additionalProperties: false,
			required: ["relax"],
			properties: Object.freeze({
				relax: Object.freeze({
					type: "string",
					minLength: 1,
					description: [
						"Required on every break call. Compress future context presentation (including inherited and transplanted subscope context) without mutating stored history. Use FULL entries for calls downstream waves still need verbatim; use NONE for dead ends.",
						"List every currently visible tool call in order, one entry per line (must be single-line), split at the first delimiter into `<tool>` and `NONE`, `FULL`, or any replacement text:",
						"1. bash, NONE",
						"2. read, exports verifyToken(jwt) and throws AuthError",
						"3. edit, FULL",
						"- NONE (exact uppercase): hide both the tool call and its result from future context.",
						"- FULL (exact uppercase): keep both call and result verbatim.",
						"- any other non-empty single-line string: keep the tool call and replace its result with `REPLACED BY RELAX -- <text>`.",
						"Repeating tool names enables minimum-edit-distance alignment for fault tolerance. Repeated break calls merge monotonically under the restriction lattice (NONE < replacement text < FULL; a newer replacement text refines an earlier one without ever restoring dropped raw output).",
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
	} = {},
) {
	try {
		if (!station || typeof station !== "object") {
			return errorResult("NO_STATION", "No station is bound to this context.");
		}
		if (name === "todo") {
			const verdict = station.beginTodo(args, ctx, { callId });
			if (verdict.kind === "async" && !verdict.ticket && typeof onLaunchQa === "function") {
				const launched = await onLaunchQa(verdict.launchSpec, ctx, { callId, signal });
				if (launched?.isError) return launched;
			}
			return verdict.result;
		}
		if (name === "break") {
			const verdict = station.commitBreak(args, ctx, { callId });
			if (verdict.ok && station.role?.() === "worker" && typeof onDeliverQa === "function") {
				await onDeliverQa(station.scopeId(), verdict.report ?? "", ctx);
			}
			return verdict.result;
		}
		return errorResult("UNKNOWN_CONTROL", "Unknown Steward control.");
	} catch (error) {
		return errorResult("STEWARD_TICKET_FAILED", String(error?.message ?? error));
	}
}
