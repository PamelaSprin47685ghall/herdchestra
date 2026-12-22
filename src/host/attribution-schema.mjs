// Like the MECE hook, expose gateway metadata in the model-facing schema,
// then strip it at execution. Mixed read/write tools keep the wire field
// optional because the same schema also serves free protocol URI operations;
// the ledger enforces it for every chargeable action.

import { TODO_ATTRIBUTION_FIELD } from "../core/domain/todo-budget.mjs";
import { jsonSchemaOf } from "./adapter.mjs";

const FIELD = TODO_ATTRIBUTION_FIELD;
const COMBINATORS = ["anyOf", "oneOf", "allOf"];
const INJECTED_SCHEMAS = new WeakSet();
const PATCHED_TOOLS = new WeakMap();
const PROPERTY = {
	type: "string",
	minLength: 1,
	description: "Mandatory budget target for any chargeable call: use an eligible open todo ID (e.g. T1). Missing, incorrect, or closed IDs and 'none' block execution. If no target is available, create a todo and call in a later beat.",
};

function record(value) {
	return value && typeof value === "object" && !Array.isArray(value);
}

function hasNativeField(schema) {
	if (!record(schema)) return false;
	return (record(schema.properties) && Object.hasOwn(schema.properties, FIELD))
		|| (Array.isArray(schema.required) && schema.required.includes(FIELD))
		|| COMBINATORS.some((key) => Array.isArray(schema[key]) && schema[key].some(hasNativeField));
}

export function toolOwnsFor(tool) {
	const schema = jsonSchemaOf(tool);
	return record(schema) && !INJECTED_SCHEMAS.has(schema) && hasNativeField(schema);
}

function addFor(schema, required, property) {
	if (!record(schema)) return schema;
	const next = { ...schema };
	let hasBranches = false;
	for (const key of COMBINATORS) {
		if (!Array.isArray(schema[key])) continue;
		hasBranches = true;
		next[key] = schema[key].map((branch) => addFor(branch, required, property));
	}
	if (!hasBranches || schema.properties || schema.additionalProperties === false) {
		next.properties = { ...schema.properties, [FIELD]: { ...property } };
		if (required) next.required = [...(schema.required ?? []), FIELD];
	}
	return next;
}

export function injectTodoAttributionSchema(tool) {
	if (!tool || typeof tool !== "object") return false;
	const schema = jsonSchemaOf(tool) ?? (tool.parameters == null ? { type: "object" } : null);
	if (!record(schema) || (schema.type && schema.type !== "object")) return false;
	if (INJECTED_SCHEMAS.has(schema)) return true;
	// Never overwrite or consume a tool's own argument of the same name.
	if (hasNativeField(schema)) return false;
	const mixed = tool.name === "read" || tool.name === "write";
	const property = mixed
		? { ...PROPERTY, description: PROPERTY.description + " Omit for free internal protocol-URI calls." }
		: PROPERTY;
	const patched = addFor(schema, !mixed, property);
	const previous = Object.getOwnPropertyDescriptor(tool, "parameters");
	try {
		Object.defineProperty(tool, "parameters", {
			value: patched,
			configurable: true,
			enumerable: true,
			writable: true,
		});
		INJECTED_SCHEMAS.add(patched);
		PATCHED_TOOLS.set(tool, { previous, patched });
		return true;
	} catch {
		// Legacy host objects may forbid shadowing. Keep the existing fallback.
		try { tool.lenientArgValidation = true; } catch { /* read-only */ }
		return false;
	}
}

export function stripAttributionArg(args, nativeFor = false) {
	if (nativeFor || !record(args) || !Object.hasOwn(args, FIELD)) return args;
	const { [FIELD]: _target, ...nativeArgs } = args;
	return nativeArgs;
}

export function restoreAttributionSchema(tool) {
	const patch = PATCHED_TOOLS.get(tool);
	if (!patch) return;
	if (tool.parameters === patch.patched) {
		if (patch.previous) Object.defineProperty(tool, "parameters", patch.previous);
		else delete tool.parameters;
	}
	PATCHED_TOOLS.delete(tool);
}
