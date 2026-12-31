import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openProjectRegistry } from "../../src/ui/runtime/project-registry.mjs";
import { createProjectImports } from "../../src/ui/runtime/project-imports.mjs";
import { openSessionList } from "../../src/ui/runtime/session-list.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";
import { projectTrashTickets } from "../../src/ui/tickets/project-trash.mjs";

const script = resolve("src/ui/runtime/session-trash.py");

test.skipIf(process.platform === "win32")("project manifest, directory reuse, restart mid-restore and fresh lifetime", async () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "group-")));
	const root = join(directory, "work");
	const cwd = join(root, "alpha");
	const data = join(directory, "sessions");
	const prefix = data + "/";
	const settings = { directory, managerUrl: "test" };
	let projects = openProjectRegistry(settings);
	const sessionList = openSessionList(settings);
	const rows = ["one", "two"].map(id => ({ id, cwd, title: id, path: prefix + id + ".jsonl" }));
	const list = async () => projects.attach(rows);
	function worker(command, interrupt = false) {
		const proc = Bun.spawnSync(["python3", "-IB", "-c", `
import runpy, os, sys, json
r = runpy.run_path(sys.argv[1])
if sys.argv[3] == "true":
    sync = os.fsync
    def crash(fd):
        sync(fd)
        if os.path.exists("one.jsonl"):
            os._exit(78)
    os.fsync = crash
print(json.dumps(r["execute"](json.loads(sys.argv[2]))))
`, script, JSON.stringify(command), String(interrupt)], { cwd: data });
		expect(proc.exitCode).toBe(interrupt ? 78 : 0);
		return !interrupt && JSON.parse(proc.stdout.toString());
	}
	const frames = [];
	const station = createManagerStation({ send: (ws, msg) => frames.push(msg), trashItems: [] });
	const trash = projectTrashTickets({ station, projects, list, sessionList,
		recycle: async command => worker(command), search: { invalidate() {} }, report: () => {} });
	const service = createProjectImports(root, {}, projects, station.projectsChanged, trash);
	const call = (action, value, owner = "browser") => {
		const body = typeof value === "object" ? JSON.stringify(value) : value;
		return service.handle(new Request("http://localhost/api/projects/" + action, {
			method: "POST", body, headers: body ? { "content-length": String(Buffer.byteLength(body)) } : {},
		}), owner);
	};
	try {
		mkdirSync(join(data, ".herd-trash"), { recursive: true, mode: 0o700 });
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, "keep"), "unchanged");
		for (const [id, more] of [["one", {}], ["two", { parentSession: prefix + "one.jsonl", forkTrigger: "fork" }],
			["child", { parentSession: prefix + "one.jsonl" }]]) {
			writeFileSync(join(data, id + ".jsonl"), JSON.stringify({ type: "session", cwd, id, ...more }));
		}
		const [{ projectId }] = projects.list([cwd]);
		const base = { projectId };
		expect((await call("trash_preview", { projectId: crypto.randomUUID() })).status).toBe(404);
		expect((await call("trash_preview", base, null)).status).toBe(403);
		const preview = async () => (await call("trash_preview", base)).json();
		const empty = projects.list([join(root, "empty")])[0];
		mkdirSync(empty.cwd);
		const vacant = await (await call("trash_preview", empty)).json();
		expect((await call("trash_delete", { ...empty, ...vacant, confirmed: true })).status).toBe(200);
		const [batch] = station.batches();
		expect(batch.members).toHaveLength(0);
		expect((await call("trash_restore", { ...empty, token: batch.token })).status).toBe(200);
		expect((await call("trash_delete", { ...empty, ...vacant, confirmed: true })).status).toBe(200);
		const [next] = station.batches();
		expect((await call("trash_purge", { ...empty, token: batch.token, confirmed: true, name: "empty" })).status).toBe(409);
		expect((await call("trash_purge", { ...empty, token: next.token, confirmed: true, name: "empty" })).status).toBe(200);
		const old = await preview();
		sessionList.apply({ type: "manager.sync_session_list", pinned: ["one"], archived: ["two"] });
		const remove = snapshot => call("trash_delete", { ...snapshot, ...base, name: "alpha", confirmed: true });
		expect((await remove(old)).status).toBe(409);
		station.launchStarted(cwd);
		expect((await preview()).blockers.length).toBe(1);
		station.launchFinished(cwd);
		station.openBrowser({ data: { id: "b", sessionId: "browser" } });
		const now = await preview();
		expect([now.count, now.pinned, now.archived]).toEqual([2, 1, 1]);
		expect((await remove(now)).status).toBe(200);
		expect(frames.some(frame => frame.projects?.[0]?.members.length === 2)).toBeTrue();
		expect(readdirSync(data)).toEqual([".herd-trash"]);
		expect((await call("open", "alpha")).status).toBe(409);
		expect((await call("folders").then(r => r.json())).names).toEqual([]);
		const [item] = worker({ action: "list" }).items;
		expect(item.expiresAt - item.deletedAt).toBe(30 * 86400000);
		const restore = { projectId, token: item.token };
		renameSync(cwd, cwd + "-original");
		mkdirSync(cwd);
		expect((await call("trash_restore", restore)).status).toBe(409);
		expect(await list()).toHaveLength(0);
		renameSync(cwd, cwd + "-replacement");
		renameSync(cwd + "-original", cwd);
		writeFileSync(join(data, "two.jsonl"), "conflict");
		expect((await call("trash_restore", restore)).status).toBe(409);
		expect(readFileSync(join(data, "two.jsonl"), "utf8")).toBe("conflict");
		rmSync(join(data, "two.jsonl"));
		projects.prepare(projectId, true);
		projects.close();
		worker({ kind: "project", action: "restore", id: projectId, token: item.token }, true);
		expect(readdirSync(data)).not.toContain("two.jsonl");
		projects = openProjectRegistry(settings);
		projects.reconcile(worker({ action: "list" }).items);
		expect(readdirSync(data).sort()).toEqual([".herd-trash", "child.jsonl", "one.jsonl", "two.jsonl"]);
		expect((await list()).map(row => row.projectId)).toEqual([projectId, projectId]);
		expect(readFileSync(join(cwd, "keep"), "utf8")).toBe("unchanged");
		projects.reconcile([item]);
		projects.prepare(projectId, false);
		projects.reconcile([]);
		expect(projects.list([cwd])).toEqual([]);
		expect(projects.readd(projectId).projectId).not.toBe(projectId);
		expect(await list()).toHaveLength(0);
	} finally {
		station.closeAll();
		projects.close();
		sessionList.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
