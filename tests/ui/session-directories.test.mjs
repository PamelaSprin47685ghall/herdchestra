import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionDirectoriesTicket } from "../../src/ui/tickets/session-directories.mjs";

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "session-dirs-")));
	roots.push(root);
	const directory = name => {
		const path = join(root, name);
		mkdirSync(path);
		const info = statSync(path, { bigint: true });
		return { path, identity: info.dev + "/" + info.ino };
	};
	const primary = directory("backend"), first = directory("前端 one"), second = directory("shared");
	const env = { HERD_OMP_NATIVE_PROJECTS: "on" };
	const paths = [];
	const snapshots = [];
	const state = { id: "running", current: true, idle: true, snapshot: {} };
	const manager = {
		getSessionId: () => state.id, getCwd: () => primary.path, getHeader: () => ({ additionalDirectories: paths }),
		addWorkspaceDirectory: path => { paths.push(path); },
		removeWorkspaceDirectory: path => { paths.splice(paths.indexOf(path), 1); },
	};
	const ctx = { sessionManager: manager, mode: "tui", isIdle: () => state.idle };
	const session = { sessionManager: manager, proposeHeadRefresh() { snapshots.push([...paths]); } };
	const ticket = createSessionDirectoriesTicket({
		ctx, env, current: () => state.current, capture: () => ({ mode: { session } }), snapshot: () => state.snapshot,
	});
	const send = (action, args = {}) => ticket({ targetSessionId: "running", action, expected: [...paths], ...args });
	return { primary, first, second, paths, state, session, manager, env, ctx, snapshots, send };
}

test("workspace command refreshes OMP 18 and 19 without moving the primary directory", async () => {
	for (const legacy of [false, true]) {
		const { send, session, primary, first, second, snapshots, manager } = fixture();
		if (legacy) {
			session.refreshBaseSystemPrompt = session.proposeHeadRefresh;
			delete session.proposeHeadRefresh;
		}
		for (const directory of [first, second]) expect((await send("add", { directory })).ok).toBe(true);
		expect((await send("remove", { index: 0 })).directories.paths).toEqual([second.path]);
		expect((await send("list")).directories).toEqual({ cwd: primary.path, paths: [second.path], editable: true });
		expect((await send("remove", { index: 0 })).ok).toBe(true);
		expect(snapshots).toEqual([[first.path], [first.path, second.path], [second.path], []]);
		expect(manager.getSessionId()).toBe("running");
	}
});

test("sandbox, non-TUI, unsupported refresh, wrong session and busy hosts fail closed", async () => {
	const { send, env, ctx, state, first, paths, session } = fixture();
	const add = () => send("add", { directory: first });
	for (const key of ["HERD_IMPORT_ROOT", "HERD_OMP_AGENT_ONLY", "HERD_OMP_FILE_ACCESS"]) {
		env[key] = "on";
		expect((await add()).code).toBe("directories_unavailable");
		delete env[key];
	}
	ctx.mode = "rpc";
	expect((await send("list")).ok).toBe(false);
	ctx.mode = "tui";
	state.idle = false;
	expect((await add()).code).toBe("directories_busy");
	state.idle = true;
	state.snapshot = { pendingInteractions: [{}] };
	expect((await add()).code).toBe("directories_busy");
	state.snapshot = {};
	expect((await send("add", { targetSessionId: "other", directory: first })).code).toBe("selection_superseded");
	delete session.proposeHeadRefresh;
	session.refreshProjectScope = () => {};
	expect((await send("list")).directories.editable).toBe(false);
	expect((await add()).code).toBe("directories_unavailable");
	expect(paths).toEqual([]);
});

test("reject duplicate aliases, substituted selections, stale lists and invalid removal indexes", async () => {
	const { send, manager, primary, first, second, paths } = fixture();
	expect((await send("add", { directory: primary })).code).toBe("directory_duplicate");
	expect((await send("add", { directory: { ...first, identity: "0/0" } })).code).toBe("directory_changed");
	const alias = primary.path + "-link";
	symlinkSync(primary.path, alias);
	manager.getCwd = () => alias;
	expect((await send("add", { directory: primary })).code).toBe("directory_duplicate");
	expect((await send("add", { directory: first })).ok).toBe(true);
	expect((await send("add", { directory: first })).code).toBe("directory_duplicate");
	paths.unshift(second.path);
	expect((await send("remove", { index: 0, expected: [first.path] })).code).toBe("directories_stale");
	for (const index of [-1, 2, "1", undefined]) expect((await send("remove", { index })).ok).toBe(false);
	expect(paths).toEqual([second.path, first.path]);
});

test("concurrent requests cannot race a pending refresh or write after switching sessions", async () => {
	const { send, first, second, state, paths, session } = fixture();
	const waiting = Promise.withResolvers();
	const started = Promise.withResolvers();
	session.proposeHeadRefresh = () => { started.resolve(); return waiting.promise; };
	const adding = send("add", { directory: first });
	await started.promise;
	expect((await send("remove", { index: 0 })).code).toBe("directories_busy");
	waiting.resolve();
	expect((await adding).ok).toBe(true);
	const stale = send("add", { directory: second });
	state.id = "switched";
	expect((await stale).code).toBe("directories_stale");
	expect(paths).toEqual([first.path]);
});

test("a failed refresh compensates only its own edit", async () => {
	const { send, first, second, paths, session } = fixture();
	let count = 0;
	session.proposeHeadRefresh = () => { if (!count++) throw Error("fixture"); };
	expect((await send("add", { directory: first })).code).toBe("directory_rejected");
	expect(paths).toEqual([]);
	session.proposeHeadRefresh = () => { paths.push(second.path); throw Error("fixture"); };
	expect((await send("add", { directory: first })).code).toBe("directories_uncertain");
	expect(paths).toEqual([first.path, second.path]);
});
