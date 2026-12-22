// Static optional `todo?: string` attribution field for chargeable tools.
//
// omp validates tool arguments before the gateway executes them, so the field
// must live in the tool's published JSON Schema. Host tools expose getter-only
// `parameters` properties; define an own data property on the instance (fresh
// schema object identity so host validation memoization cannot stay stale).
// If the tool instance cannot be shadowed, fall back to lenient root validation
// so the gateway can still strip the field.

import { jsonSchemaOf } from "./adapter.mjs";

export const TODO_ATTRIBUTION_FIELD_DESCRIPTION =
	"Target todo id T<k> this action serves when open todos exist; the gateway strips this field before execution.";

export function injectTodoAttributionSchema(tool) {
	if (!tool || typeof tool !== "object") return false;
	const schema = jsonSchemaOf(tool);
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
	const existingProperties =
		schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
			? schema.properties
			: null;
	if (existingProperties && Object.hasOwn(existingProperties, "todo")) return true;
	let clone;
	try {
		clone = structuredClone(schema);
	} catch {
		try {
			clone = JSON.parse(JSON.stringify(schema));
		} catch {
			clone = null;
		}
	}
	if (!clone || typeof clone !== "object" || Array.isArray(clone)) return false;
	const properties =
		clone.properties && typeof clone.properties === "object" && !Array.isArray(clone.properties)
			? clone.properties
			: {};
	if (Object.hasOwn(properties, "todo")) return true;
	clone.properties = {
		...properties,
		todo: { type: "string", description: TODO_ATTRIBUTION_FIELD_DESCRIPTION },
	};
	try {
		Object.defineProperty(tool, "parameters", {
			value: clone,
			configurable: true,
			enumerable: true,
			writable: true,
		});
		return true;
	} catch {
		// Non-extensible/frozen instance: ask validation to keep unknown root keys
		// so the gateway can receive and strip `todo`, while never changing schema.
	}
	try {
		tool.lenientArgValidation = true;
	} catch {
		// Ignore: legacy mock without writable lenient flag.
	}
	return false;
}
