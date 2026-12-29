// onError: the only entry point for a nested ERROR semisync scope.
// Pure schema/validation/translation only.

import { formatHerdSubscopeInitPrompt } from "./herd-mode.mjs";

export const ON_ERROR_TOOL_NAME = "onError";
export const ON_ERROR_TOOL_LABEL = "On Error";
export const ON_ERROR_TOOL_DESCRIPTION =
	"Open a nested ERROR semisync scope when an abnormal condition requires non-trivial repair work. " +
	"The real task tool runs it in an isolated background context that inherits the caller's prefix; " +
	"this tool blocks the caller until the ERROR scope yields a report and returns that report, keeping the caller's context clean. " +
	"Only onError can open an ERROR scope; it may be nested inside MAIN, a sync scope, or an async scope.";

export const onErrorParameters = {
	type: "object",
	additionalProperties: false,
	required: ["task"],
	properties: {
		task: {
			type: "string",
			minLength: 1,
			description: "Self-contained description of the abnormal condition and the repair work needed.",
		},
		context: {
			type: "string",
			description: "Optional incremental constraints; do not paste conversation history.",
		},
		slug: {
			type: "string",
			minLength: 1,
			description: "Optional short unique slug for the ERROR scope.",
		},
	},
};

const invalid = (message, code = "INVALID_ON_ERROR") => ({ kind: "invalid", code, message });

export function classifyOnErrorCall(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return invalid("onError expects an object: { task, context?, slug? }.");
	}
	for (const key of Object.keys(args)) {
		if (!Object.hasOwn(onErrorParameters.properties, key)) {
			return invalid(`Unknown field onError.${key}. Use onError({ task, context?, slug? }).`);
		}
	}
	if (typeof args.task !== "string") return invalid("onError.task must be a string.");
	const task = args.task.trim();
	if (!task) return invalid("onError.task must be non-empty.");
	let context = "";
	if (args.context !== undefined) {
		if (typeof args.context !== "string") return invalid("onError.context must be a string.");
		context = args.context.trim();
	}
	let slug = null;
	if (args.slug !== undefined) {
		if (typeof args.slug !== "string") return invalid("onError.slug must be a string.");
		slug = args.slug.trim();
		if (!slug) return invalid("onError.slug must be non-empty.");
	}
	return { kind: "error", task: context ? `${context}\n\n${task}` : task, context, slug };
}

export function formatErrorScopeTask({ slug, task }) {
	const intro =
		"ERROR semisync scope: an abnormal condition needs repair work. Investigate it, make the necessary fix, verify the fix, and call yield immediately with a concise report of root cause, changes, and verification. Keep the caller's context clean.";
	return formatHerdSubscopeInitPrompt({
		slug,
		role: "error",
		origin: "error-semisync",
		task: `${intro}\n\n${task}`,
	});
}

export function buildOnErrorTaskDispatch({ slug, context, task }) {
	return {
		context: context ?? "",
		wake: "all",
		tasks: [
			{
				agent: "task",
				name: slug,
				solutionSpace: "standard",
				outputSchema: {},
				task: formatErrorScopeTask({ slug, task }),
			},
		],
	};
}
