// Pure Steward and Worker tool role policy.
//
// Role restrictions are optimistic: every policy result is advisory. A
// restricted tool is allowed to run once, and the gateway appends the warning
// reminder to the result so the model knows not to call it in this role next
// time.

export const DIRECT_WRITE_TOOLS = Object.freeze(
	new Set(["write", "edit", "apply_patch", "ast_edit", "manage_skill", "memory_edit"]),
);

export const SOFT_OUTSIDE_TOOLS = Object.freeze(
	new Set(["read", "bash", "grep", "glob", "find", "ast_grep"]),
);

const WORKER_DENIED_TOOLS = Object.freeze(new Set(["todo", "goal", "task"]));

export const OUTSIDE_SCOPE_NUDGE =
	"Outside a scope: a directory or file peek here is not reconnaissance. Follow system prompt §Herdchestra Workflow—dispatch read-only `steward` todo(s) for recon first, then fan out `qa` and `devops` subscopes.";

export function roleRestrictionWarning(name, mode = null, detail = "") {
	const scope =
		typeof mode === "string" && mode !== "" ? `mode ${mode}` : "this role";
	const suffix =
		typeof detail === "string" && detail.trim() !== "" ? ` ${detail.trim()}` : "";
	return `Role reminder (${scope}): "${name}" is restricted in this role; it was allowed to run optimistically, but do not use or call it again next time.${suffix}`;
}

function restricted(name, mode, detail = "") {
	return { denied: false, warning: roleRestrictionWarning(name, mode, detail) };
}

export function stewardToolPolicy(name, args, phase, mode = null) {
	const effectiveMode = mode ?? (phase === "dispatch" ? "STEWARD" : null);
	if (phase === "worker") {
		if (WORKER_DENIED_TOOLS.has(name)) {
			return restricted(
				name,
				effectiveMode,
				"Only the outer Steward may call it in this role; workers exit with break.",
			);
		}
		if (mode !== "INVESTIGATE") return null;
	}
	if (phase !== "dispatch" && !(phase === "worker" && mode === "INVESTIGATE")) {
		return null;
	}
	if (DIRECT_WRITE_TOOLS.has(name)) {
		return restricted(
			name,
			effectiveMode,
			phase === "dispatch"
				? "Use todo to dispatch qa or devops for file changes."
				: "Read-only investigation subscopes report the needed change to the outer Steward instead of editing files.",
		);
	}
	if (name === "lsp") {
		const { action, apply } = args ?? {};
		if (
			((action === "rename" || action === "rename_file") && apply !== false) ||
			(action === "code_actions" && apply === true) ||
			action === "request"
		) {
			return restricted(
				name,
				effectiveMode,
				"Mutating LSP actions belong to qa or devops subscopes.",
			);
		}
		return { denied: false };
	}
	if (SOFT_OUTSIDE_TOOLS.has(name)) {
		return { denied: false, warning: phase === "dispatch" ? OUTSIDE_SCOPE_NUDGE : null };
	}
	return null;
}

export function withStewardWarning(result, policy) {
	const warning =
		typeof policy === "string" ? policy : policy?.warning ?? policy?.reminder ?? null;
	if (typeof warning !== "string" || warning === "") return result;
	return {
		...result,
		content: [...(result?.content ?? []), { type: "text", text: warning }],
	};
}
