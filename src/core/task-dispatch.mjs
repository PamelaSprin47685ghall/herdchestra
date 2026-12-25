// Flat-object task dispatch schema and runtime validator (#1).
// Top-level schema is always a strict object (no top-level anyOf/oneOf/allOf).

import { ROLES } from "./roles.mjs";

const itemSchema = {
	type: "object",
	additionalProperties: false,
	required: ["agent", "slug", "task"],
	properties: {
		agent: { type: "string", enum: ROLES },
		slug: { type: "string", minLength: 1, description: "Short unique slug naming this item." },
		moveFrom: {
			type: "string",
			minLength: 1,
			description: "Optional old slug of a prior subscope to rename and continue under this slug (steer semantics).",
		},
		task: { type: "string", minLength: 1, description: "Self-contained instructions for this role." },
	},
};

export const TASK_TOOL_LABEL = "Task";
export const TASK_TOOL_DESCRIPTION = [
	"Dispatch work in the flat sync+async scope model.",
	"Every call requires context, sync (foreground role in this session), and async (array of independent background roles, one session each).",
	"Roles: " + ROLES.join(", ") + ".",
	"Use moveFrom on an item to rename and continue an existing subscope under steer semantics.",
	"Model/thinking/effort overrides are forbidden.",
].join(" ");

export const taskParameters = {
	type: "object",
	additionalProperties: false,
	required: ["context", "sync", "async"],
	properties: {
		context: { type: "string", description: "Shared incremental constraints for this batch. Do not paste conversation history." },
		sync: {
			...itemSchema,
			description: "Required foreground role in this session; keeps the main session on the critical path.",
		},
		async: {
			type: "array",
			items: itemSchema,
			description: "Required array of independent background roles (one session each).",
		},
	},
};

const invalid = (message, code = "INVALID_TASK") => ({ kind: "invalid", code, message });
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
		if (!Object.hasOwn(schema.properties, key)) {
			return invalid(`Unknown field ${where}.${key}. Use task({ context, sync, async }).`);
		}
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
	const slug = item.slug.trim();
	if (!slug) return invalid(`${where}.slug must be non-empty.`);
	let moveFrom = null;
	if (Object.hasOwn(item, "moveFrom")) {
		moveFrom = item.moveFrom.trim();
		if (!moveFrom) return invalid(`${where}.moveFrom must be non-empty.`);
		if (moveFrom === slug) return invalid(`${where}.moveFrom must differ from slug.`);
	}
	const task = item.task.trim();
	if (!task) return invalid(`${where}.task must be non-empty.`);
	return Object.freeze({
		role: item.agent,
		slug,
		...(moveFrom ? { moveFrom } : {}),
		task: context ? `${context}\n\n${task}` : task,
	});
}

export function formatSubscopeMovePrompt({ fromSlug, toSlug, role = "qa", task = "" } = {}) {
	const header = `You are continuing the prior scope ${fromSlug}, now renamed to ${toSlug} (role: ${role}).`;
	const guidance = "Stay in this scope under steer semantics: reuse your existing context and verified findings instead of restarting, and treat the instructions below as your updated directive. As soon as your assigned work is done, call `yield` immediately to exit this scope and do not continue using privileged access beyond your assignment.";
	const body = typeof task === "string" ? task.trim() : "";
	return body ? `${header}\n${guidance}\n\n${body}` : `${header}\n${guidance}`;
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
