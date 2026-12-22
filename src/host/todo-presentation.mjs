// Keep omp's native todo presenter for Herdchestra's custom `todo` tool.
//
// omp's transcript resolves a call's presenter from `session.hasBuiltInTool(name)`.
// Registering an extension tool named `todo` shadows the built-in TodoTool and
// clears that provenance, so the card falls back to the generic custom-tool
// presenter. Herdchestra keeps its custom schema and execute path; this seam
// restores only the built-in presentation flag for a registered todo tool.

const TODO_BUILTIN_PATCH = Symbol.for("herdchestra.todo-builtin-patch.v1");

export function installTodoPresentationPatch(AgentSession) {
	if (typeof AgentSession !== "function" || !AgentSession?.prototype) return false;
	const prototype = AgentSession.prototype;
	if (Object.hasOwn(prototype, TODO_BUILTIN_PATCH)) return true;
	const original = prototype.hasBuiltInTool;
	if (typeof original !== "function") return false;
	try {
		Object.defineProperty(prototype, TODO_BUILTIN_PATCH, { value: true });
		Object.defineProperty(prototype, "hasBuiltInTool", {
			value: function hasBuiltInTool(name) {
				const builtIn = Reflect.apply(original, this, [name]);
				if (builtIn || name !== "todo") return builtIn;
				const names = typeof this.getAllToolNames === "function" ? this.getAllToolNames() : null;
				if (!Array.isArray(names) || !names.includes("todo")) return builtIn;
				try {
					this.setToolBuiltIn?.("todo", true);
				} catch {
					// Presentation still resolves to the built-in presenter below.
				}
				return true;
			},
			writable: true,
			configurable: true,
		});
		return true;
	} catch {
		return false;
	}
}
