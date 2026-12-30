import { replyLeaf } from "../domain/reply-branch.mjs";
import { branchTitle, cleanSessionTitle } from "../domain/session-title.mjs";

// createBranchedSession switches its receiver to the fork. Open a separate
// manager from the host's file so other browsers stay on the original leaf.
export async function forkReplyTicket(ctx, pi, input) {
	try {
		const source = ctx.sessionManager;
		const SessionManager = pi?.pi?.SessionManager ?? source?.constructor;
		const file = source?.getSessionFile?.();
		const id = input.targetSessionId;
		if (!file || !SessionManager?.open) return { ok: false, code: "branch_unavailable" };
		const current = () => id && source.getSessionId() === id && source.getSessionFile() === file && ctx.isIdle?.() !== false;
		if (!current()) return { ok: false, code: "selection_superseded" };
		await source.flush();
		if (!current()) return { ok: false, code: "selection_superseded" };
		const copy = await SessionManager.open(file, undefined, undefined, { throwIfMissing: true, suppressBreadcrumb: true });
		if (copy === source) return { ok: false, code: "branch_unavailable" };
		try {
			if (!current() || copy.getSessionId() !== id) return { ok: false, code: "selection_superseded" };
			const entries = copy.getBranch();
			const leaf = replyLeaf(entries, input);
			if (!leaf) return { ok: false, code: "stale_reply" };
			const title = cleanSessionTitle(copy.getSessionName()) || branchTitle(entries) || "新对话";
			await copy.createBranchedSession(leaf, { trigger: "fork", copyArtifacts: true });
			const branchSessionId = copy.getSessionId();
			if (!branchSessionId || branchSessionId === id || copy.getSessionFile() === file) {
				return { ok: false, code: "branch_failed" };
			}
			await copy.setSessionName("分支 · " + Array.from(title).slice(0, 80).join(""), "user");
			await copy.flush();
			return { ok: true, branchSessionId };
		} finally {
			await copy.close();
		}
	} catch {
		return { ok: false, code: "branch_failed" };
	}
}
