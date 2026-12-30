import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectRegistry } from "../../src/ui/runtime/project-registry.mjs";
import { createProjectImports } from "../../src/ui/runtime/project-imports.mjs";
import { groupSessions } from "../../web/src/lib/session-list";
import { normalizeSessions } from "../../web/src/protocol/reducers/normalize";

const cleanups = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "project-registry-")));
	const root = join(base, "Projects");
	const directory = join(base, "private");
	const open = () => openProjectRegistry({ directory, managerUrl: "http://localhost:37422" });
	let registry = open();
	cleanups.push(() => {
		registry.close();
		rmSync(base, { recursive: true, force: true });
	});
	let updates = 0;
	const connect = () => createProjectImports(root, {
		HERD_OMP_FILE_ACCESS: JSON.stringify({ roots: [root], browser: ["browse", "projects"], bearer: ["browse"] }),
		HERD_OMP_FILE_SOCKET: join(base, "reader.sock"),
	}, registry, () => updates++);
	let service = connect();
	const call = (action, value, owner = "browser") => {
		const body = typeof value === "object" ? JSON.stringify(value) : value;
		return service.handle(new Request("http://localhost/api/projects/" + action, {
			method: "POST", body, headers: body ? { "content-length": String(Buffer.byteLength(body)) } : {},
		}), owner);
	};
	return {
		root, call, updated: () => updates,
		attach: sessions => registry.attach(sessions),
		restart() { registry.close(); registry = open(); service = connect(); },
	};
}

test("project UUID, display name and archive survive reconnects, with original directories and history", async () => {
	const { root, call, restart, attach, updated } = fixture();
	const cwd = join(root, "旧目录");
	const { projectId } = await (await call("create", "旧目录")).json();
	expect(projectId).toHaveLength(36);
	writeFileSync(join(cwd, "note"), "unchanged");
	mkdirSync(join(root, "empty"));
	const rows = [{ id: "a", cwd }, { id: "pin", cwd }, { id: "archived", cwd }];
	const history = normalizeSessions(attach(rows));
	expect(history.map(item => item.projectId)).toEqual(rows.map(() => projectId));
	const displayName = "工作记录";
	expect((await call("rename", { projectId, displayName })).ok).toBe(true);
	expect((await call("archive", { projectId })).ok).toBe(true);
	expect(updated()).toBe(3);
	restart();
	const { projects, canManage } = await (await call("folders", undefined, "other")).json();
	expect(canManage).toBe(true);
	expect(projects.find(item => item.projectId === projectId)).toEqual({ projectId, cwd, displayName, archived: true });
	const metadata = new Map(projects.map(project => [project.cwd, project]));
	const { pinned, archived, folders } = groupSessions(history, { pinned: ["pin"], archived: ["archived"] }, new Set(), [], metadata.keys(), metadata);
	expect(pinned).toEqual([history[1]]);
	expect(archived).toEqual([history[2]]);
	expect(folders.map(item => item.label)).toEqual([displayName, "empty"]);
	expect(folders[0].project.archived).toBe(true);
	expect(folders[0].sessions).toEqual([history[0], history[1]]);
	expect(folders[1].project.projectId).not.toBe(projectId);
	expect(folders[1].project.archived).toBe(false);
	expect(await (await call("restore", { projectId })).json()).toEqual({ projectId, cwd, displayName, archived: false });
	expect((await (await call("open", "旧目录")).json()).projectId).toBe(projectId);
	expect(normalizeSessions(attach(rows))).toEqual(history);
	expect(readdirSync(root).sort()).toEqual(["empty", "旧目录"]);
	expect(readFileSync(join(cwd, "note"), "utf8")).toBe("unchanged");
});

test("project metadata changes require the granted scope, a known ID and a valid name", async () => {
	const { call, attach, updated } = fixture();
	const { projectId } = await (await call("create", "safe")).json();
	const outside = attach([{ id: "outside", cwd: "/unrelated" }])[0];
	expect((await call("archive", { projectId: outside.projectId })).status).toBe(404);
	expect((await call("archive", { cwd: "safe" })).status).toBe(400);
	expect((await call("archive", { projectId }, null)).status).toBe(403);
	expect((await call("rename", { projectId, displayName: "bad" }, null)).status).toBe(403);
	expect((await call("delete", { projectId })).ok).toBe(false);
	for (const displayName of ["  ", "a\nb", "x".repeat(121), null]) {
		expect((await call("rename", { projectId, displayName })).status).toBe(400);
	}
	expect(updated()).toBe(1);
	const listing = await (await call("folders", undefined, null)).json();
	expect(listing.canManage).toBe(false);
	expect(listing.projects[0].archived).toBe(false);
});
