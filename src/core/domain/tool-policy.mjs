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

const WORKER_DENIED_TOOLS = Object.freeze(new Set(["todo", "goal", "task"]));

export const OUTSIDE_SCOPE_NUDGE =
	"You are outside a scope: a directory or file peek here is not reconnaissance, and Steward/QA/DevOps are sequential stages rather than a task-type menu. Even for an implementation task, do not jump straight to a monolithic DevOps todo—open a read-only sync Steward todo first and investigate thoroughly until the full design, shared contracts, and disjoint file ownership stand ready to write (never defer real investigation to DevOps), break, then dispatch async QA TDD RED todo(s) before opening sync DevOps GREEN.";

export function stewardToolPolicy(name, args, phase) {
	if (phase === "worker") {
		if (WORKER_DENIED_TOOLS.has(name)) return { denied: true };
		return null;
	}
	if (phase !== "dispatch" && phase !== "investigate") return null;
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
