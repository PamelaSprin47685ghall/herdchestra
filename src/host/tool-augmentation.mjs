// Tool schema augmentation & terminal/sole-wait abort hook for Herdchestra host wiring.

export const COMBINATION_KEY = "canonicalLinchpinCombination";
export const ELABORATION_KEY = "linchpinElaboration";
export const FOR_EDIT_KEY = "forEdit";
export const FOR_EDIT_SCHEMA = {
	type: "boolean",
	const: true,
	description: "Optional: set to true when using bash as a file-edit substitute (file editing semantics).",
};
export const WAIT_NOOP_TEXT =
	"Wait is a no-op in Herdchestra: end your reply and let the host wake you when subagents settle. Do not poll.";
export const WAIT_TOOL_LABEL = "Wait";
export const WAIT_TOOL_DESCRIPTION =
	"No-op in Herdchestra: end your reply and let the host wake you when subagents settle. Do not poll.";
export const YIELD_TOOL_LABEL = "Yield";
export const YIELD_TOOL_DESCRIPTION =
	"In async, put only the new findings, changes, or blockers that MAIN needs for its next step in data (or error on failure). In sync, return to MAIN without repeating what is already in the session.";
export const TERMINAL_RESULT = Symbol.for("pi-agent-core.terminal-tool-result");
export const TERMINAL_WAIT_ABORT = TERMINAL_RESULT;

export function isSoleWaitToolCall({ assistantMessage, toolCall } = {}) {
	if (toolCall?.name !== "wait" || typeof toolCall.id !== "string" || !toolCall.id) return false;
	if (!Array.isArray(assistantMessage?.content)) return false;
	let matched = false;
	for (const part of assistantMessage.content) {
		if (part?.type !== "toolCall") continue;
		if (matched || part.name !== "wait" || part.id !== toolCall.id) return false;
		matched = true;
	}
	return matched;
}

export function buildHindsightJsonSchema(hindsight) {
	const rawH = hindsight.toJsonSchema({ target: "draft-2020-12", fallback: (v) => v.base });
	return rawH && typeof rawH === "object" && rawH.properties?.axes
		? {
			...rawH,
			description: "Working distinctions: INTO merges axes ({op:'INTO',axes:{}} when unchanged); REPLACE replaces the entire hindsight set.",
			properties: {
				...rawH.properties,
				axes: {
					...rawH.properties.axes,
					propertyNames: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
				},
			},
		}
		: rawH;
}

export const COMBINATION_SCHEMA = {
	type: "array",
	items: { type: "string" },
	description: "The canonical linchpin previously unconsidered combination—a classic counterexample that rules out a whole class of wrong hypotheses rather than an obscure edge case—one existing /<axis>/<value> path per axis.",
};

export function augmentToolParameters(p, h, combination = COMBINATION_SCHEMA) {
	if (!p || typeof p !== "object") return null;
	if (p.properties?.hindsight) return p;
	const n = { ...p };
	let variants = false;
	for (const k of ["oneOf", "anyOf", "allOf"]) {
		if (Array.isArray(n[k])) {
			variants = true;
			n[k] = n[k].map((v) => augmentToolParameters(v, h, combination));
			if (n[k].some((x) => !x)) return null;
		}
	}
	if (!variants || p.properties || p.additionalProperties === false) {
		n.properties = {
			...p.properties,
			hindsight: h,
			[COMBINATION_KEY]: combination,
			[ELABORATION_KEY]: {
				type: "string",
				description:
					"Use Mill’s method of difference on this linchpin case: name a neighboring case differing in one coordinate, predict a consequential difference in behavior or in your next decision, and say which concrete check or action this motivates. Prefer a canonical falsifier over an obscure edge case; if no neighbor exists, state what meaningful distinction you need to discover. Do not invent contrasts.",
			},
		};
		n.required = [...(p.required ?? []), "hindsight", COMBINATION_KEY, ELABORATION_KEY];
	}
	return n;
}

export function createSoleWaitInstaller() {
	const soleWaitHooks = new WeakMap();
	return function installSoleWaitHook(agent) {
		if (!agent || typeof agent.abort !== "function" || soleWaitHooks.has(agent)) return;
		const original = agent.afterToolCall;
		const hook = function afterToolCall(ctx, signal) {
			const res = original?.call(this, ctx, signal);
			const finish = (override) => {
				const details = override?.details ?? ctx?.result?.details;
				const isError = override?.isError ?? ctx?.isError ?? ctx?.result?.isError;
				if (agent.isAborting || signal?.aborted || isError) return override;
				if (details?.stopLoop === true) {
					agent.abort(TERMINAL_RESULT);
				} else if (
					details?.noOp === true &&
					details.tool === "wait" &&
					isSoleWaitToolCall(ctx) &&
					!agent.hasQueuedMessages?.()
				) {
					agent.abort(TERMINAL_RESULT);
				}
				return override;
			};
			return typeof res?.then === "function" ? res.then(finish) : finish(res);
		};
		agent.afterToolCall = hook;
		soleWaitHooks.set(agent, hook);
	};
}

export function augmentBashForEditParameter(p) {
	if (!p || typeof p !== "object") return p;
	if (p.properties?.[FOR_EDIT_KEY]) return p;
	return {
		...p,
		properties: {
			...(p.properties ?? {}),
			[FOR_EDIT_KEY]: FOR_EDIT_SCHEMA,
		},
	};
}

export function stripBashForEdit(args) {
	const { [FOR_EDIT_KEY]: _fe, ...native } = args ?? {};
	return native;
}

export function stripLedgerMetadata(args) {
	const { hindsight: _h, [COMBINATION_KEY]: _c, [ELABORATION_KEY]: _e, ...native } = args ?? {};
	return native;
}
