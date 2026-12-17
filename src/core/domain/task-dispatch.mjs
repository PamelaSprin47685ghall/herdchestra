// Pure synchronous task call classification & normalization domain module.
//
// Follows native omp `task` parameters (`{ context, tasks: [{ agent, name?, task, solutionSpace }] }`
// and permissive flat `{ agent, name?, task, solutionSpace }`), restricting built-in
// agents to `scout`, `qa`, and `devops` and forbidding LLM model/thinking overrides.

import { isValidRole, normalizeRole } from "./roles.mjs";

const DISALLOWED_BUILTIN_AGENTS = Object.freeze(
	new Set(["reviewer", "security-reviewer", "sonic", "task", "steward"]),
);

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

function readScopeName(item) {
	return cleanString(item?.name) || null;
}

function formatHerdTaskText(taskText, sharedContext) {
	const task = cleanString(taskText);
	const context = cleanString(sharedContext);
	if (!task) return "";
	if (!context) return task;
	return `${context}\n\n${task}`;
}

function hasForbiddenModelOverride(obj) {
	if (!isRecord(obj)) return false;
	return (
		(obj.model !== undefined && obj.model !== null && obj.model !== "") ||
		(obj.thinking !== undefined && obj.thinking !== null && obj.thinking !== "") ||
		(obj.effort !== undefined && obj.effort !== null && obj.effort !== "")
	);
}

function classifyAgent(item) {
	if (!isRecord(item)) return { kind: "missing" };
	const explicitRole = cleanString(item.role).toLowerCase();
	if (explicitRole !== "") {
		return isValidRole(explicitRole)
			? { kind: "herd", role: normalizeRole(explicitRole) }
			: { kind: "disallowed", value: explicitRole };
	}
	const raw = cleanString(item.agent).toLowerCase();
	if (raw === "") return { kind: "missing" };
	if (isValidRole(raw)) return { kind: "herd", role: normalizeRole(raw) };
	if (DISALLOWED_BUILTIN_AGENTS.has(raw)) return { kind: "disallowed", value: raw };
	return { kind: "custom-native", value: raw };
}

/**
 * Inspect an incoming `task` tool invocation and classify it into:
 * - `{ kind: "invalid", code, message }` — unsupported agent, empty task, or model override
 * - `{ kind: "native", nativeArgs }` — custom non-built-in agent call (pass straight to `ctx.invokeTool`)
 * - `{ kind: "herd", items: [{ role, task, name }], nativeArgs: null | object }`
 *   where `nativeArgs` is non-null only for a mixed batch that also contains custom non-built-in items.
 */
export function classifyTaskCall(args) {
	if (!isRecord(args)) {
		return {
			kind: "invalid",
			code: "INVALID_TASK",
			message: "Task requires agent `scout`, `qa`, or `devops` and a non-empty task.",
		};
	}

	if (hasForbiddenModelOverride(args)) {
		return {
			kind: "invalid",
			code: "MODEL_OVERRIDE_FORBIDDEN",
			message: "Subscopes always use the `task` model; do not specify `model`, `thinking`, or `effort`.",
		};
	}

	// Native batch shape: `{ context, tasks: [...] }`
	if (Array.isArray(args.tasks)) {
		if (args.tasks.length === 0) {
			return {
				kind: "invalid",
				code: "INVALID_TASK",
				message: "Provide at least one item in `tasks`.",
			};
		}
		const sharedContext = cleanString(args.context);
		const herdItems = [];
		const nativeTasks = [];

		for (let index = 0; index < args.tasks.length; index += 1) {
			const item = args.tasks[index];
			if (hasForbiddenModelOverride(item)) {
				return {
					kind: "invalid",
					code: "MODEL_OVERRIDE_FORBIDDEN",
					message: `Task item #${index + 1} may not specify model, thinking, or effort; subscopes always use the \`task\` model.`,
				};
			}
			const resolved = classifyAgent(item);
			if (resolved.kind === "missing" || resolved.kind === "disallowed") {
				const bad = resolved.value ? ` "${resolved.value}"` : "";
				return {
					kind: "invalid",
					code: "INVALID_TASK",
					message: `Task item #${index + 1} has unsupported agent${bad}. Use scout, qa, or devops.`,
				};
			}
			if (resolved.kind === "herd") {
				const task = formatHerdTaskText(item?.task, sharedContext);
				if (!task) {
					return {
						kind: "invalid",
						code: "INVALID_TASK",
						message: `Provide a non-empty task for ${resolved.role} item #${index + 1}.`,
					};
				}
				herdItems.push(
					Object.freeze({
						role: resolved.role,
						task,
						name: readScopeName(item),
					}),
				);
			} else {
				nativeTasks.push(item);
			}
		}

		if (herdItems.length === 0) {
			return { kind: "native", nativeArgs: args };
		}

		const nativeArgs =
			nativeTasks.length > 0
				? { ...args, tasks: nativeTasks }
				: null;

		return {
			kind: "herd",
			items: Object.freeze(herdItems),
			nativeArgs,
		};
	}

	// Permissive flat shape: `{ agent, name?, task, solutionSpace? }`
	const resolved = classifyAgent(args);
	if (resolved.kind === "missing" || resolved.kind === "disallowed") {
		const bad = resolved.value ? ` "${resolved.value}"` : "";
		return {
			kind: "invalid",
			code: "INVALID_TASK",
			message: `Task has unsupported agent${bad}. Use scout, qa, or devops.`,
		};
	}
	if (resolved.kind === "custom-native") {
		return { kind: "native", nativeArgs: args };
	}

	const task = formatHerdTaskText(args.task, args.context);
	if (!task) {
		return {
			kind: "invalid",
			code: "INVALID_TASK",
			message: `Provide a non-empty task for ${resolved.role}.`,
		};
	}

	return {
		kind: "herd",
		items: Object.freeze([
			Object.freeze({
				role: resolved.role,
				task,
				name: readScopeName(args),
			}),
		]),
		nativeArgs: null,
	};
}

export function isHerdTaskArgs(args) {
	return classifyTaskCall(args).kind === "herd";
}
