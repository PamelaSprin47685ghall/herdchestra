import { lstat, realpath } from "node:fs/promises";
import { nativeProjectsEnabled } from "../domain/native-directories.mjs";
import { createSessionDirectoryStation, sameDirectories } from "../station/session-directories.mjs";

const failure = code => ({ ok: false, code });

async function verifyAddition({ path, identity }, { cwd, paths }) {
	try {
		const info = await lstat(path, { bigint: true });
		if (!info.isDirectory() || info.dev + "/" + info.ino !== identity || await realpath(path) !== path) {
			return "directory_changed";
		}
		for (const root of [cwd, ...paths]) {
			if (await realpath(root).catch(() => root) === path) return "directory_duplicate";
		}
	} catch { return "directory_changed"; }
}

// Never inject slash commands into the editor. These are the active session's
// native workspace methods. Its prompt cache must be rebuilt after a mutation.
export function createSessionDirectoriesTicket({ ctx, current, capture, snapshot, env = process.env }) {
	const station = createSessionDirectoryStation();
	const manager = ctx.sessionManager;
	return async function sessionDirectoriesTicket(command) {
		if (!nativeProjectsEnabled(env) || ctx.mode !== "tui" || typeof manager?.getHeader !== "function") {
			return failure("directories_unavailable");
		}
		const session = capture()?.mode?.session;
		// Mirror OMP's /add-dir and /remove-dir. refreshProjectScope alone leaves
		// additional AGENTS.md files out of the next model request on OMP 19.
		const refresh = session?.refreshBaseSystemPrompt ?? session?.proposeHeadRefresh;
		const target = command.targetSessionId;
		const active = () => current() && target && manager.getSessionId() === target && capture()?.mode?.session === session &&
			(!session?.sessionManager || session.sessionManager === manager);
		const directories = () => [...(manager.getAdditionalDirectories?.() ?? manager.getHeader()?.additionalDirectories ?? [])];
		const idle = () => ctx.isIdle?.() === true && !ctx.hasPendingMessages?.() &&
			!session?.isCompacting && !capture()?.mode?.focusedAgentId && workspaceIdle(snapshot());
		const editable = typeof manager.addWorkspaceDirectory === "function" &&
			typeof manager.removeWorkspaceDirectory === "function" && typeof refresh === "function";
		const result = () => ({ ok: true, directories: { cwd: manager.getCwd(), paths: directories(), editable } });
		if (!active()) return failure("selection_superseded");
		const state = { id: target, paths: directories(), cwd: manager.getCwd(), idle: idle(), editable };
		const plan = station.plan(command, state);
		if (plan.error) return failure(plan.error);
		if (plan.list) return result();
		const change = adding => adding ? manager.addWorkspaceDirectory(plan.path) : manager.removeWorkspaceDirectory(plan.path);
		try {
			if (plan.adding) {
				const error = await verifyAddition(command.directory, state);
				if (error) return failure(error);
			}
			if (!active() || state.cwd !== manager.getCwd() || !sameDirectories(state.paths, directories())) return failure("directories_stale");
			if (!idle()) return failure("directories_busy");
			await change(plan.adding);
			if (!active()) return failure("selection_superseded");
			if (sameDirectories(state.paths, directories())) return failure("directory_rejected");
			await refresh.call(session);
			if (!active()) return failure("selection_superseded");
			return directories().includes(plan.path) === plan.adding ? result() : failure("directories_stale");
		} catch {
			// Only compensate our own change. Never undo a concurrent local edit.
			if (!active() || !idle()) return failure("directories_uncertain");
			if (sameDirectories(state.paths, directories())) return failure("directory_rejected");
			if (sameDirectories(plan.after, directories())) {
				try {
					await change(!plan.adding);
					if (!active()) return failure("directories_uncertain");
					await refresh.call(session);
					if (active() && sameDirectories(state.paths, directories())) return failure("directory_rejected");
				} catch { /* The client must reload the native state. */ }
			}
			return failure("directories_uncertain");
		} finally { station.finish(); }
	};
}

function workspaceIdle(snapshot) {
	return Boolean(snapshot && !snapshot.meta?.busy && !snapshot.streaming &&
		!snapshot.queue?.steering?.length && !snapshot.queue?.followUp?.length &&
		!snapshot.pendingInteractions?.length &&
		!snapshot.subagents?.some(item => item.status === "running" || item.status === "pending"));
}
