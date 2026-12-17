// Pure synchronous task call classification & normalization domain module.
//
// Follows native omp `task` parameters (`{ context, mode?, tasks: [{ agent, name?, task, solutionSpace, mode? }] }`
// and permissive flat `{ agent, name?, task, solutionSpace?, mode? }`), restricting built-in
// agents to `scout`, `qa`, `devops`, and `side`, forbidding LLM model/thinking overrides, and
// reserving `sync` for a single built-in item that continues in the current session.

import { isValidRole, normalizeRole } from "./roles.mjs";

const DISALLOWED_BUILTIN_AGENTS = Object.freeze(
	new Set(["reviewer", "security-reviewer", "sonic", "task", "steward"]),
);
const VALID_TASK_MODES = Object.freeze(new Set(["async", "sync"]));

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

function invalid(code, message) {
	return { kind: "invalid", code, message };
}

function readMode(obj) {
	if (!isRecord(obj) || !Object.hasOwn(obj, "mode")) return { present: false };
	const raw = obj.mode;
	// An explicitly present mode must be a valid enum string; null or any
	// non-enum value is invalid rather than silently defaulting to async.
	const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	return VALID_TASK_MODES.has(value)
		? { present: true, value }
		: { present: true, invalid: true, raw };
}

// Shallow-copy only when `mode` is present; never mutate the caller's object.
function withoutMode(obj) {
	if (!isRecord(obj) || !Object.hasOwn(obj, "mode")) return obj;
	const stripped = { ...obj };
	delete stripped.mode;
	return stripped;
}

function formatTask(task, sharedContext) {
	const text = cleanString(task);
	const context = cleanString(sharedContext);
	if (!text) return "";
	return context ? `${context}\n\n${text}` : text;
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
	const agent = cleanString(item.agent).toLowerCase();
	if (agent === "") return { kind: "missing" };
	if (isValidRole(agent)) return { kind: "herd", role: normalizeRole(agent) };
	if (DISALLOWED_BUILTIN_AGENTS.has(agent)) return { kind: "disallowed", value: agent };
	return { kind: "custom-native", value: agent };
}

// The one normalization path for flat and batched items.
function normalizeItem(item, sharedContext, topMode, label = "") {
	const where = label ? `item ${label}` : "call";

	if (hasForbiddenModelOverride(item)) {
		return invalid(
			"MODEL_OVERRIDE_FORBIDDEN",
			`Task ${where} may not specify model, thinking, or effort.`,
		);
	}

	const agent = classifyAgent(item);
	if (agent.kind === "missing" || agent.kind === "disallowed") {
		const bad = agent.value ? ` "${agent.value}"` : "";
		return invalid(
			"INVALID_TASK",
			`Task ${where} has unsupported agent${bad}. Use scout, qa, devops, or side.`,
		);
	}

	const itemMode = readMode(item);
	if (itemMode.invalid) {
		return invalid(
			"INVALID_TASK",
			`Task ${where} has invalid mode "${String(itemMode.raw)}". Use "async" or "sync".`,
		);
	}
	if (topMode?.invalid) {
		return invalid(
			"INVALID_TASK",
			`Task ${where} has invalid top-level mode "${String(topMode.raw)}". Use "async" or "sync".`,
		);
	}
	if (topMode?.present && itemMode.present && topMode.value !== itemMode.value) {
		return invalid(
			"INVALID_TASK",
			`Task ${where} mode "${itemMode.value}" conflicts with top-level mode "${topMode.value}".`,
		);
	}
	const mode = itemMode.present ? itemMode.value : topMode?.present ? topMode.value : "async";

	if (agent.kind === "custom-native") {
		if (mode === "sync") {
			return invalid(
				"INVALID_TASK",
				`Task ${where} uses custom agent "${agent.value}"; sync mode requires a built-in agent (scout, qa, devops, or side).`,
			);
		}
		return { kind: "custom-native", item: withoutMode(item) };
	}

	const task = formatTask(item?.task, sharedContext);
	if (!task) {
		return invalid(
			"INVALID_TASK",
			`Provide a non-empty task for ${agent.role}${label ? ` item ${label}` : ""}.`,
		);
	}

	return {
		kind: "herd",
		mode,
		item: Object.freeze({
			role: agent.role,
			task,
			name: cleanString(item?.name) || null,
		}),
	};
}

function nativeBatchArgs(args, nativeTasks) {
	const envelope = withoutMode(args);
	// Unchanged only when the native subset is the whole batch (same length
	// and every item identical); a shorter prefix must rebuild the envelope so
	// herd items in a mixed batch are never forwarded to native.
	const unchanged =
		envelope === args &&
		nativeTasks.length === args.tasks.length &&
		nativeTasks.every((item, index) => item === args.tasks[index]);
	return unchanged ? args : { ...envelope, tasks: nativeTasks };
}

/**
 * Classify a `task` call as `invalid`, `native`, `sync`, or async `herd`.
 * `mode` defaults to `async`; an item mode wins over the top-level mode and
 * the two must agree when both are present. `sync` requires exactly one
 * built-in item. Native args never carry the herd-only `mode`, and a call
 * that never specified `mode` is forwarded unchanged.
 */
export function classifyTaskCall(args) {
	if (!isRecord(args)) {
		return invalid(
			"INVALID_TASK",
			"Task requires agent `scout`, `qa`, `devops`, or `side` and a non-empty task.",
		);
	}
	if (hasForbiddenModelOverride(args)) {
		return invalid(
			"MODEL_OVERRIDE_FORBIDDEN",
			"Do not specify `model`, `thinking`, or `effort`.",
		);
	}

	const batched = Array.isArray(args.tasks);
	if (batched && args.tasks.length === 0) {
		return invalid("INVALID_TASK", "Provide at least one item in `tasks`.");
	}

	const items = batched ? args.tasks : [args];
	const sharedContext = cleanString(args.context);
	const topMode = batched ? readMode(args) : { present: false };
	const herdItems = [];
	const nativeTasks = [];
	let syncItem = null;

	for (let index = 0; index < items.length; index += 1) {
		const normalized = normalizeItem(
			items[index],
			sharedContext,
			topMode,
			batched ? `#${index + 1}` : "",
		);
		if (normalized.kind === "invalid") return normalized;

		if (normalized.kind === "custom-native") {
			nativeTasks.push(normalized.item);
		} else if (normalized.mode === "sync") {
			syncItem = normalized.item;
		} else {
			herdItems.push(normalized.item);
		}
	}

	if (syncItem) {
		if (items.length > 1) {
			return invalid(
				"INVALID_TASK",
				"Sync mode requires exactly one task item and continues in the current session; dispatch async items in a separate call.",
			);
		}
		return { kind: "sync", item: syncItem };
	}

	if (herdItems.length === 0) {
		return {
			kind: "native",
			nativeArgs: batched ? nativeBatchArgs(args, nativeTasks) : nativeTasks[0],
		};
	}

	return {
		kind: "herd",
		items: Object.freeze(herdItems),
		nativeArgs: batched && nativeTasks.length > 0 ? nativeBatchArgs(args, nativeTasks) : null,
	};
}

export function isHerdTaskArgs(args) {
	const kind = classifyTaskCall(args).kind;
	return kind === "herd" || kind === "sync";
}
