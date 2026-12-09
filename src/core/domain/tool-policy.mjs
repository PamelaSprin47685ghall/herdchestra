// Pure Steward and Worker tool admission policy.
//
// Enforces hard write denials for outer Steward and sync Steward investigation,
// soft nudges on out-of-scope read/bash calls in outer dispatch, and control
// isolation for asynchronous QA workers.

export const DIRECT_WRITE_TOOLS = Object.freeze(
	new Set(["write", "edit", "apply_patch", "ast_edit", "manage_skill", "memory_edit"]),
);

export const SOFT_OUTSIDE_TOOLS = Object.freeze(
	new Set(["read", "bash", "grep", "glob", "find", "ast_grep"]),
);

const WORKER_DENIED_TOOLS = Object.freeze(new Set(["todo", "goal", "task", "relax"]));

export const OUTSIDE_SCOPE_NUDGE =
	"You are outside a scope: a directory or file peek here is not reconnaissance. Prefer the Golden Workflow—open a read-only sync Steward todo first to lock the design, contracts, and disjoint file map, break, then dispatch async QA / DevOps or sync DevOps / QA scopes pragmatically according to the task graph.";

export function stewardToolPolicy(name, args, phase, mode = null) {
	if (phase === "worker") {
		if (WORKER_DENIED_TOOLS.has(name)) return { denied: true };
		if (mode !== "INVESTIGATE") return null;
	}
	if (phase !== "dispatch" && phase !== "investigate" && !(phase === "worker" && mode === "INVESTIGATE")) {
		return null;
	}
	if (DIRECT_WRITE_TOOLS.has(name)) return { denied: true };
	if (name === "lsp") {
		const { action, apply } = args ?? {};
		if (
			((action === "rename" || action === "rename_file") && apply !== false) ||
			(action === "code_actions" && apply === true) ||
			action === "request"
		) {
			return { denied: true };
		}
		return { denied: false };
	}
	if (SOFT_OUTSIDE_TOOLS.has(name)) {
		return { denied: false, warning: phase === "dispatch" ? OUTSIDE_SCOPE_NUDGE : null };
	}
	return null;
}

export function withStewardWarning(result, policy) {
	if (!policy?.warning) return result;
	return {
		...result,
		content: [...(result?.content ?? []), { type: "text", text: policy.warning }],
	};
}
