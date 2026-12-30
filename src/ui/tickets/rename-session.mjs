import { cleanSessionTitle } from "../domain/session-title.mjs";

// Never edit a transcript directly. OMP owns both the active session and the
// exclusive file lease required to rename an inactive one.
export async function renameSessionTicket({ ctx, pi, listSessions, station, record }, { sessionId, title, archived }) {
	const name = cleanSessionTitle(title);
	if (!name || name.length > 120) return { ok: false, code: "invalid_title" };
	if (typeof sessionId !== "string" || !sessionId) return { ok: false, code: "session_not_found" };
	const manager = ctx.sessionManager;
	try {
		if (!archived) {
			if (manager?.getSessionId?.() !== sessionId) return { ok: false, code: "session_changed" };
			if (typeof pi?.setSessionName !== "function") return { ok: false, code: "unsupported" };
			await pi.setSessionName(name);
			if (manager.getSessionId() !== sessionId) return { ok: false, code: "session_changed" };
			const saved = manager.getSessionName?.() ?? pi.getSessionName?.();
			if (saved !== name) return { ok: false, code: "rename_failed" };
			station.onSessionInfoUpdate({ title: saved });
			return { ok: true, title: saved };
		}
		const SessionManager = pi?.pi?.SessionManager ?? manager?.constructor;
		if (typeof SessionManager?.renameSessionTitle !== "function") return { ok: false, code: "unsupported" };
		const target = (await listSessions()).find(item => item.id === sessionId);
		if (!target?.path) return { ok: false, code: "session_not_found" };
		const saved = await SessionManager.renameSessionTitle(target.path, name, { cwd: target.cwd });
		return saved ? { ok: true, title: saved } : { ok: false, code: "session_in_use" };
	} catch (error) {
		record?.("session-rename", error);
		return { ok: false, code: "rename_failed" };
	}
}
