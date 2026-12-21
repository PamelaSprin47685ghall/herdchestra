// The wire schema and runtime validator share the same fields and role set.
import { ROLES } from "./roles.mjs";

const itemSchema = {
	type: "object",
	additionalProperties: false,
	required: ["agent", "task", "solutionSpace"],
	properties: {
		agent: { type: "string", enum: ROLES },
		name: { type: "string", description: "Optional short CamelCase label for this role." },
		task: {
			type: "string",
			minLength: 1,
			description:
				"Incremental instructions only (do not re-paste conversation history). Async starts from MAIN's pre-dispatch prefix; sync continues MAIN's live session. State goal, boundaries, owned files, and expected handover/verification.",
		},
		solutionSpace: {
			type: "string",
			description: "How open-ended or constrained the problem is (guides exploration breadth; empty defaults to 'standard').",
		},
	},
};

export const taskParameters = {
	type: "object",
	additionalProperties: false,
	required: ["context", "sync", "async"],
	properties: {
		context: {
			type: "string",
			description:
				"Incremental shared contract for this batch (e.g. specs, invariants, disjoint file ownership). Passed to sync via prepend and sent once to each async item (via native TaskTool `context` when task.batch is on, else prepended verbatim). Include critical repo invariants or nested `<dir-context>` rules for hetero-model or fallback subagents (omp strips `AGENTS.md` from `task` subagents, and nested-dir file bodies do not survive compaction). Do not re-paste conversation history.",
		},
		sync: {
			...itemSchema,
			description:
				"Required foreground role in MAIN's live session and model (no fork). Full execution process stays in MAIN's context—use for recon followed by immediate edits, tightly coupled critical-path work, or integration. Cannot dispatch task or complete Goal.",
		},
		async: {
			type: "array",
			items: itemSchema,
			description:
				"Required array of independent background roles (one isolated session each, sharing only MAIN's pre-dispatch prefix—blind to siblings and sync). Returns `<task-result>` with serialized yield payload only (no tool trace or intermediate prose)—use for Q&A, noisy recon, or disjoint parallel work. Pass [] only when no independent slice helps.",
		},
	},
};

function invalid(message, code = "INVALID_TASK") {
	return { kind: "invalid", code, message };
}

const FORBIDDEN_MODEL_FIELDS = new Set(["model", "thinking", "effort"]);

function findModelOverride(value, where, ancestors = new Set(), depth = 0) {
	if (!value || typeof value !== "object") return null;
	if (depth > 32) return invalid(`${where} is nested too deeply.`);
	if (ancestors.has(value)) return invalid(`${where} must not contain a cycle.`);
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			for (const [index, item] of value.entries()) {
				const found = findModelOverride(item, `${where}[${index}]`, ancestors, depth + 1);
				if (found) return found;
			}
			return null;
		}
		for (const key of Object.keys(value)) {
			if (FORBIDDEN_MODEL_FIELDS.has(key)) {
				return invalid(`${where} may not specify ${key}.`, "MODEL_OVERRIDE_FORBIDDEN");
			}
			const found = findModelOverride(value[key], `${where}.${key}`, ancestors, depth + 1);
			if (found) return found;
		}
		return null;
	} finally {
		ancestors.delete(value);
	}
}

function checkFields(value, schema, where) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(`${where} must be an object.`);
	for (const key of Object.keys(value)) {
		if (!Object.hasOwn(schema.properties, key)) return invalid(`Unknown field ${where}.${key}. Use task({ context, sync, async }).`);
	}
	for (const [key, field] of Object.entries(schema.properties)) {
		if (!Object.hasOwn(value, key)) {
			if (schema.required.includes(key)) return invalid(`${where}.${key} is required.`);
			continue;
		}
		const item = value[key];
		if (field.type === "string" && typeof item !== "string") return invalid(`${where}.${key} must be a string.`);
		if (field.enum && !field.enum.includes(item)) return invalid(`${where}.${key} must be one of ${field.enum.join(", ")}.`);
		if (field.type === "object" && (!item || typeof item !== "object" || Array.isArray(item))) return invalid(`${where}.${key} must be an object.`);
		if (field.type === "array" && !Array.isArray(item)) return invalid(`${where}.${key} must be an array.`);
	}
	return null;
}

function normalizeItem(item, context, where) {
	const error = checkFields(item, itemSchema, where);
	if (error) return error;
	const task = item.task.trim();
	if (!task) return invalid(`${where}.task must be non-empty.`);
	return Object.freeze({ role: item.agent, name: item.name?.trim() || null, task: context ? `${context}\n\n${task}` : task });
}

export function classifyTaskCall(args) {
	const override = findModelOverride(args, "task");
	if (override) return override;
	const error = checkFields(args, taskParameters, "task");
	if (error) return error;
	const context = args.context.trim();
	const sync = normalizeItem(args.sync, context, "sync");
	if (sync.kind === "invalid") return sync;
	const background = [];
	for (const [index, item] of args.async.entries()) {
		const normalized = normalizeItem(item, context, `async[${index}]`);
		if (normalized.kind === "invalid") return normalized;
		background.push(normalized);
	}
	return { kind: "herd", sync, async: background };
}
