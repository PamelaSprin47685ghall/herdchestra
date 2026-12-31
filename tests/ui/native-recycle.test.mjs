import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeProjects } from "../../src/ui/runtime/native-projects.mjs";
import { openProjectRegistry } from "../../src/ui/runtime/project-registry.mjs";
import { openSessionList } from "../../src/ui/runtime/session-list.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";

// Exercise the real storage and lifecycle when the optional recycler is installed.
test.skipIf(process.platform === "win32" || !existsSync("src/ui/tickets/project-trash.mjs"))("restoring a native project preserves its workspace and hides it while recycled", async () => {
	const { projectTrashTickets } = await import("../../src/ui/tickets/project-trash.mjs");
	const { sessionRecycler } = await import("../../src/ui/tickets/session-trash.mjs");
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "native-bin-")));
	const settings = { directory, managerUrl: "test" };
	const projects = openProjectRegistry(settings);
	const sessionList = openSessionList(settings);
	const station = createManagerStation({ send() {}, trashItems: [] });
	const recycle = sessionRecycler(join(directory, "sessions"));
	const trash = projectTrashTickets({ station, projects, list: async () => [], sessionList, recycle, search: { invalidate() {} }, report() {} });
	const service = createNativeProjects(projects, () => {}, directory, trash);
	const request = async (action, input = {}) => {
		const body = JSON.stringify(input);
		const result = await service.handle(new Request("http://localhost/api/projects/" + action, {
			method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) }, body,
		}), "browser");
		return { status: result.status, ...await result.json() };
	};
	try {
		const legacy = join(directory, "Projects", "Legacy");
		mkdirSync(legacy, { recursive: true });
		const listing = await request("folders");
		const legacyId = listing.projects[0].projectId;
		const preview = await request("trash_preview", { projectId: legacyId });
		expect((await request("trash_delete", { ...preview, projectId: legacyId, confirmed: true })).status).toBe(200);
		expect((await request("folders")).names).toEqual([]);
		const [removed] = (await recycle({ action: "list" })).items;
		expect((await request("trash_restore", { projectId: legacyId, token: removed.token })).status).toBe(200);
		expect((await request("folders")).projects[0].projectId).toBe(legacyId);
		const cwd = join(directory, "sample"), extra = join(directory, "shared");
		mkdirSync(cwd);
		mkdirSync(extra);
		writeFileSync(join(cwd, "demo.txt"), "keep");
		const choice = await request("browse", { path: cwd });
		const { projectId } = await request("open", { selection: choice.selection });
		const { selection } = await request("browse", { path: extra });
		const config = await request("workspace", { op: "add", projectId, selection, revision: "" });
		expect(config.status).toBe(200);
		const before = await request("trash_preview", { projectId });
		expect((await request("trash_delete", { ...before, projectId, confirmed: true })).status).toBe(200);
		expect((await request("folders")).projects.map(row => row.cwd)).toEqual([legacy]);
		expect(service.permits(cwd, "browser")).toBe(false);
		const fresh = await request("browse", { path: cwd });
		expect((await request("open", { selection: fresh.selection })).status).toBe(409);
		expect((await request("open", { projectId })).status).toBe(409);
		expect((await request("workspace", { projectId, op: "list" })).status).toBe(409);
		const [item] = (await recycle({ action: "list" })).items;
		expect((await request("trash_restore", { projectId, token: item.token })).status).toBe(200);
		expect((await request("folders")).projects.map(row => row.projectId)).toEqual([legacyId, projectId]);
		expect((await request("workspace", { projectId, op: "list" })).directories).toEqual([{ cwd: extra, available: true }]);
		expect(readFileSync(join(cwd, "demo.txt"), "utf8")).toBe("keep");
	} finally {
		station.closeAll();
		projects.close();
		sessionList.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
