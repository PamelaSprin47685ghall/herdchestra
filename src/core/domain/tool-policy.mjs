// Pure Steward and Worker tool role policy.
//
// Most role restrictions are optimistic: every such result is advisory. A
// restricted tool is allowed to run once, and the gateway appends the warning
// reminder to the result so the model knows not to call it in this role next
// time. The one hard restriction is `task` dispatch in worker/sync phases:
// only MAIN may dispatch, so the policy denies it outright (the station and
// gateway enforce the same refusal before any native forwarding).

import { errorResult } from "../results.mjs";

export function isSubagentContext(ctx) {
	const agent = ctx?.agent ?? ctx?.session?.agent ?? ctx;
	return agent?.kind === "sub" || agent?.kind === "subagent" || agent?.depth > 0 || Boolean(agent?.parentId);
}

const TASK_RESTRICTION = "Only MAIN may dispatch task. In a worker or sync role, yield to MAIN first.";

export function taskRefusal() {
	return errorResult("DISPATCH_OUTSIDE_ONLY", TASK_RESTRICTION);
}

export const DIRECT_WRITE_TOOLS = Object.freeze(
	new Set(["write", "edit", "apply_patch", "ast_edit", "manage_skill", "memory_edit"]),
);

export const SOFT_OUTSIDE_TOOLS = Object.freeze(
	new Set(["read", "bash", "grep", "glob", "find", "ast_grep"]),
);

export const OUTSIDE_SCOPE_NUDGE =
	"Outside a scope: a directory or file peek here is not reconnaissance. Follow system prompt §Herdchestra Workflow—dispatch read-only `scout` task(s) for recon first, then fan out `qa` and `devops` subscopes.";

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
	const effectiveMode = mode ?? (phase === "dispatch" ? "MAIN" : null);
	const isSyncPhase = phase === "sync";
	if (phase === "worker" || isSyncPhase) {
		if (name === "task") return { denied: true, warning: TASK_RESTRICTION };
		if (name === "goal") {
			const detail = isSyncPhase
				? "Goal completion belongs outside a sync role; yield to MAIN with yield({ data, error, key, relax }) before completing a Goal."
				: "Goal belongs to the main session; yield to MAIN with yield({ data, error, key, relax }).";
			return restricted(name, effectiveMode, detail);
		}
		if (mode !== "INVESTIGATE") return null;
	}
	if (
		phase !== "dispatch" &&
		!((phase === "worker" || isSyncPhase) && mode === "INVESTIGATE")
	) {
		return null;
	}
	if (DIRECT_WRITE_TOOLS.has(name)) {
		return restricted(
			name,
			effectiveMode,
			phase === "dispatch"
				? "Use task to dispatch qa, devops, or side for file changes."
				: isSyncPhase
					? "Read-only sync scout reports the needed change instead of editing files."
					: "Read-only scout subagents report the needed change to their parent instead of editing files.",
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
