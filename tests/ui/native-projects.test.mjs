import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeProjectsEnabled } from "../../src/ui/domain/native-directories.mjs";
import { createNativeProjects, projectLaunchDirectories } from "../../src/ui/runtime/native-projects.mjs";
import { openProjectRegistry } from "../../src/ui/runtime/project-registry.mjs";
import { createDirectoryStation } from "../../src/ui/station/directory-station.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { archive, defaults, prepare, projectClient } from "../../web/src/lib/project-import";
import { createProjectImports } from "../../src/ui/runtime/project-imports.mjs";
import { io } from "socket.io-client";

const cleanups = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "native-projects-")));
	const home = join(base, "home");
	mkdirSync(home);
	const start = () => openProjectRegistry({ directory: join(base, "private"), managerUrl: "http://localhost:37421" });
	let registry = start();
	let native = createNativeProjects(registry, () => {}, home);
	cleanups.push(() => { registry.close(); rmSync(base, { recursive: true, force: true }); });
	const call = async (action, input = {}, owner = "first", origin = "http://localhost") => {
		const body = JSON.stringify(input);
		const response = await native.handle(new Request("http://localhost/api/projects/" + action, {
			method: "POST", body, headers: { origin, "content-length": String(Buffer.byteLength(body)) },
		}), owner);
		return { status: response.status, ...await response.json() };
	};
	return {
		home, base, call,
		client: (legacy = false) => {
			const service = legacy ? createProjectImports(join(home, "Projects"), {}, registry) : native;
			return projectClient(null, (path, options) => service.handle(new Request("http://localhost" + path, {
				...options, headers: { ...options.headers, "content-length": String(options.body?.size ?? 0) },
			}), "first"));
		},
		attachment: (owner, selection) => native.sessionDirectory(owner, selection), permits: (cwd, owner = "first") => native.permits(cwd, owner),
		restart() { registry.close(); registry = start(); native = createNativeProjects(registry, () => {}, home); },
		launch: (cwd, extra) => projectLaunchDirectories(registry, cwd, extra),
		attach: rows => registry.attach(rows),
	};
}

test("native directories are opt-in and never supersede a restricted deployment", () => {
	const env = { HERD_OMP_NATIVE_PROJECTS: "on" };
	expect(nativeProjectsEnabled({})).toBe(false);
	expect(nativeProjectsEnabled(env)).toBe(true);
	for (const key of ["HERD_IMPORT_ROOT", "HERD_OMP_AGENT_SOCKET", "HERD_OMP_AGENT_TMUX", "HERD_OMP_AGENT_ONLY",
		"HERD_OMP_FILE_ACCESS", "HERD_OMP_FILE_SOCKET", "HERD_TRASH_SOCKET"]) {
		expect(nativeProjectsEnabled({ ...env, [key]: "" })).toBe(false);
	}
});

test("browse does not register or grant, open and create persist across roots with independent IDs", async () => {
	const { base, home, call, permits, restart, attach, attachment } = fixture();
	const cwd = join(home, "工作 目录", "api");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(cwd, ".hidden"));
	writeFileSync(join(cwd, "readme"), "text");
	const view = await call("browse", { path: "~/工作 目录/api" });
	expect(view).toMatchObject({ status: 200, names: [], cwd, parent: join(home, "工作 目录") });
	expect((await call("browse", { path: cwd, hidden: true })).names).toEqual([".hidden"]);
	expect(attachment("first", view.selection)).toMatchObject({ path: cwd });
	expect(attachment("other", view.selection)).toBeUndefined();
	expect(attachment("first", cwd)).toBeUndefined();
	expect(permits(cwd)).toBe(false);
	expect((await call("folders")).projects).toEqual([]);
	expect((await call("open", { selection: view.selection }, "other")).status).toBe(409);
	expect((await call("favorite", { selection: view.selection, enabled: true })).status).toBe(200);
	const a = await call("open", { selection: view.selection });
	expect(a.projectId).toHaveLength(36);
	expect(permits(cwd)).toBe(true);
	expect(permits(cwd, "other")).toBe(false);
	const target = await call("browse", { path: base });
	const b = await call("create", { selection: target.selection, name: "api" });
	expect(b.status).toBe(200);
	expect(b.projectId).not.toBe(a.projectId);
	expect(b.cwd).toBe(join(base, "api"));
	expect(statSync(b.cwd).mode & 0o077).toBe(0);
	expect((await call("create", { selection: target.selection, name: "api" })).status).toBe(409);
	expect(attach([{ id: "session", cwd }])[0].projectId).toBe(a.projectId);
	const renamed = await call("rename", { projectId: a.projectId, displayName: "服务" });
	expect(renamed.lastOpened).toBeGreaterThan(0);
	await call("archive", { projectId: b.projectId });
	restart();
	expect(permits(cwd)).toBe(false);
	const listing = await call("folders");
	expect(listing.projects).toHaveLength(2);
	expect(listing.projects.find(row => row.cwd === cwd).displayName).toBe("服务");
	expect(listing.projects.find(row => row.cwd === b.cwd).archived).toBe(true);
	expect(listing.favorites).toEqual([cwd]);
	await call("favorite", { path: cwd, enabled: false });
	expect((await call("folders")).favorites).toEqual([]);
	expect((await call("open", { projectId: a.projectId })).cwd).toBe(cwd);
	expect(permits(cwd)).toBe(true);
});

test("reject unverified input, browser changes, invalid children and substituted parents", async () => {
	const { base, home, call, permits, attachment } = fixture();
	expect((await call("browse", { path: home }, null)).status).toBe(403);
	expect((await call("browse", { path: home }, "first", "https://elsewhere")).status).toBe(403);
	expect((await call("open", { cwd: home })).status).toBe(409);
	expect((await call("browse", { path: "../relative" })).status).toBe(400);
	expect((await call("browse", { path: join(home, "missing") })).status).toBe(404);
	expect((await call("start")).status).toBe(400);
	expect((await call("info", {}, null)).status).toBe(403);
	expect((await call("info", {}, "first", "https://elsewhere")).status).toBe(403);
	const { selection } = await call("browse", { path: "~" });
	for (const name of ["", "..", ".", "../bad", "a/b", "/tmp", "x\n", "x\0y"]) {
		expect((await call("create", { selection, name })).status).toBe(400);
	}
	const { projectId } = await call("open", { selection });
	renameSync(home, home + "-old");
	mkdirSync(home);
	expect(permits(home)).toBe(false);
	expect(attachment("first", selection)).toBeUndefined();
	expect((await call("open", { projectId })).status).toBe(409);
	expect((await call("create", { selection, name: "wrong" })).status).toBe(409);
	expect(existsSync(join(home, "wrong"))).toBe(false);
	const next = await call("browse", { path: home });
	renameSync(home, home + "-other");
	symlinkSync(base, home);
	expect((await call("create", { selection: next.selection, name: "wrong" })).status).toBe(409);
	expect(existsSync(join(base, "wrong"))).toBe(false);
});

test("directory selections and launch permissions expire", () => {
	let time = 0;
	const station = createDirectoryStation(() => time);
	station.offer("a", "nonce", "/project", "identity");
	station.authorize("a", "/project", "identity");
	time += 600001;
	expect(station.selection("a", "nonce")).toBeUndefined();
	expect(station.authorizedIdentity("a", "/project")).toBeUndefined();
});

test("native manager preserves ordinary launches and binds extra directory selections to the browser", async () => {
	const { base, home } = fixture();
	const projects = openProjectRegistry({ directory: join(base, "manager"), managerUrl: "lab" });
	const launched = [];
	const token = crypto.randomUUID();
	const server = await createManagerServer({
		preferredPort: 0, token, projects, fileEnv: { HERD_OMP_NATIVE_PROJECTS: "on" },
		newSession: async input => { launched.push(input); return { ok: false, code: "test_launch" }; },
	});
	const origin = server.url;
	const post = (path, headers, body) => fetch(origin + "/api/" + path, { method: "POST", headers, body });
	const bearer = { Authorization: "Bearer " + token };
	async function pair() {
		const headers = { origin, "x-herd-browser": "1" };
		const login = await post("browser/login", { ...headers, ...bearer });
		return { ...headers, cookie: login.headers.get("set-cookie").split(";")[0] };
	}
	async function launch({ cookie }, input = {}) {
		const ws = io(origin, { transports: ["polling"], upgrade: false, reconnection: false, forceNew: true, extraHeaders: { cookie, origin, "x-herd-browser": "1" } });
		try {
			return await new Promise((resolve, reject) => {
				ws.once("connect_error", reject);
				ws.once("connect", () => ws.send(JSON.stringify({ type: "manager.new_session", cwd: home, requestId: "launch", ...input })));
				ws.on("message", data => {
					const frame = JSON.parse(data);
					if (frame.type === "command.result" && frame.requestId === "launch") resolve(frame.code);
				});
			});
		} finally { ws.close(); }
	}
	try {
		const first = await pair();
		const second = await pair();
		expect((await post("projects/folders", bearer)).status).toBe(403);
		const { selection } = await (await post("projects/browse", first, JSON.stringify({ path: home }))).json();
		expect(await launch(first)).toBe("test_launch");
		expect((await post("projects/open", second, JSON.stringify({ selection }))).status).toBe(409);
		expect((await post("projects/open", first, JSON.stringify({ selection }))).status).toBe(200);
		expect(await launch(second, { additionalSelections: [selection] })).toBe("directory_changed");
		expect(await launch(first)).toBe("test_launch");
		const extra = join(home, "UI 端");
		mkdirSync(extra);
		const choice = async headers => (await (await post("projects/browse", headers, JSON.stringify({ path: extra }))).json()).selection;
		const id = await choice(first);
		for (const additionalSelections of [[selection], [id, id], [await choice(second)], [extra], "bad"]) {
			expect(await launch(first, { additionalSelections })).toBe("directory_changed");
		}
		expect(await launch(first, { additionalSelections: [id] })).toBe("test_launch");
		renameSync(extra, extra + "-old");
		mkdirSync(extra);
		expect(await launch(first, { additionalSelections: [id] })).toBe("directory_changed");
		expect((await post("projects/create", first, JSON.stringify({ selection, name: "wrong", additionalSelections: [id] }))).status).toBe(409);
		expect(existsSync(join(home, "wrong"))).toBe(false);
		expect(launched).toEqual([{ cwd: home }, { cwd: home }, { cwd: home, additionalDirectories: [extra] }]);
		expect((await post("files", first, "{}")).status).toBe(403);
	} finally {
		await server.close();
		projects.close();
	}
});

test("native launches quote each --add-dir and coalesce only identical workspace choices", async () => {
	const { createSessionService } = await import("../../src/ui/runtime/session-service.mjs");
	const plans = [];
	const sessions = createSessionService({
		loadSessions: async () => [],
		launch: async plan => { plans.push(plan); },
		awaitRegistration: async plan => ({ instanceId: plan.launchId }),
	});
	const input = { cwd: "/main", additionalDirectories: ["/foo bar", "/it's a $repo"] };
	const first = sessions.newSession(input);
	expect(sessions.newSession(input)).toBe(first);
	const other = sessions.newSession({ cwd: input.cwd });
	expect(other).not.toBe(first);
	expect((await first).ok).toBe(true);
	expect((await other).ok).toBe(true);
	expect(plans).toHaveLength(2);
	expect(plans[0].additionalDirectories).toEqual(input.additionalDirectories);
	expect(plans[0].args.join(" ")).toContain(" --add-dir '/foo bar' --add-dir '/it'\\''s a $repo'");
	expect(plans[1].args.join(" ")).not.toContain("--add-dir");
});

test("project workspaces survive manager restarts, merge once, reject moved directories and never rewrite OMP settings", async () => {
	const { base, home, call, restart, launch } = fixture();
	const child = join(home, "child"), lib = join(base, "shared");
	mkdirSync(child);
	mkdirSync(lib);
	const { selection } = await call("browse", { path: home });
	const { projectId } = await call("open", { selection });
	const extra = (await call("browse", { path: lib })).selection;
	const add = { op: "add", selection: extra, projectId, revision: "" };
	expect((await call("workspace", add, "second")).status).toBe(409);
	expect((await call("workspace", { ...add, selection })).status).toBe(409);
	const result = await call("workspace", add);
	expect(result.directories).toEqual([{ cwd: lib, available: true }]);
	expect((await call("workspace", add)).status).toBe(409);
	restart();
	expect(launch(home, [lib, child])).toEqual([lib, child]);
	expect(launch(child)).toEqual([]);
	expect(existsSync(join(home, ".omp"))).toBe(false);
	renameSync(lib, lib + "-moved");
	mkdirSync(lib);
	expect(() => launch(home)).toThrow("管理工作目录");
	expect((await call("workspace", { projectId, op: "list" })).directories).toEqual([{ cwd: lib, available: false }]);
	expect((await call("workspace", { projectId, op: "remove", revision: result.revision, index: 0 })).directories).toEqual([]);
	expect(launch(home)).toEqual([]);
	expect(existsSync(lib)).toBe(true);
});

test("workspace changes during launch cannot coalesce with an earlier set of defaults", async () => {
	const { createSessionService } = await import("../../src/ui/runtime/session-service.mjs");
	const { buildNewLaunch } = await import("../../src/ui/runtime/session-catalog.mjs");
	const waiting = Promise.withResolvers();
	let defaults = ["/a"];
	const sessions = createSessionService({
		loadSessions: async () => [],
		buildNewPlan: ({ cwd, additionalDirectories = [] }) =>
			buildNewLaunch({ cwd, additionalDirectories: [...new Set([...defaults, ...additionalDirectories])] }),
		launch: () => waiting.promise,
		awaitRegistration: async plan => ({ instanceId: plan.launchId }),
	});
	const one = sessions.newSession({ cwd: "/main" });
	expect(sessions.newSession({ cwd: "/main", additionalDirectories: ["/a"] })).toBe(one);
	defaults = ["/b"];
	const two = sessions.newSession({ cwd: "/main" });
	expect(two).not.toBe(one);
	waiting.resolve();
	expect((await one).additionalDirectories).toEqual(["/a"]);
	expect((await two).additionalDirectories).toEqual(["/b"]);
});

test("a replaced project never accepts an edit from an old empty settings dialog", async () => {
	const { call, base, home } = fixture();
	const register = async () => call("open", { selection: (await call("browse", { path: home })).selection });
	const { projectId } = await register();
	const before = await call("workspace", { op: "list", projectId });
	const { selection } = await call("browse", { path: base });
	renameSync(home, home + "-moved");
	mkdirSync(home);
	await register();
	expect((await call("workspace", { projectId, op: "add", revision: before.revision, selection })).status).toBe(409);
	expect((await call("workspace", { projectId, op: "list" })).directories).toEqual([]);
});

test("upgrading keeps the default picker, UUIDs, archive state, and an independent recent list", async () => {
	const { home, call, client, permits, restart } = fixture();
	const root = join(home, "Projects");
	const signal = new AbortController().signal;
	const before = client(true);
	const a = await before.select("create", "Alpha", signal);
	await before.change({ projectId: a.projectId, action: "rename", displayName: "旧项目" });
	await before.change({ projectId: a.projectId, action: "archive" });
	mkdirSync(join(root, "Other"));
	symlinkSync(home, join(root, "Alias"));
	restart();
	const upgraded = client();
	const listing = await upgraded.folders(signal);
	expect(listing).toMatchObject({ root, native: true, names: ["Alpha", "Other"] });
	expect(listing.projects[0]).toMatchObject({ projectId: a.projectId, archived: true, displayName: "旧项目" });
	expect(listing.projects.some(item => item.lastOpened)).toBe(false);
	expect(permits(a.cwd)).toBe(false);
	await upgraded.change({ projectId: a.projectId, action: "restore" });
	expect(await upgraded.select("open", "Alpha", signal)).toMatchObject({ cwd: a.cwd, archived: false });
	expect((await upgraded.select("create", "Beta", signal)).cwd).toBe(join(root, "Beta"));
	await expect(upgraded.select("open", "Alias", signal)).rejects.toThrow();
	await expect(upgraded.select("open", "..", signal)).rejects.toThrow();
	const selected = await upgraded.browse(a.cwd, false, signal);
	expect((await upgraded.native(selected, signal)).projectId).toBe(a.projectId);
	await upgraded.native(await upgraded.browse("~", false, signal), signal);
	const after = await call("folders");
	expect(after.projects.map(row => row.cwd)).toEqual([a.cwd, join(root, "Beta"), join(root, "Other"), home]);
	expect(after.projects.filter(row => row.lastOpened)).toHaveLength(2);
	expect((await client(true).folders(signal)).names).toEqual(["Alpha", "Beta", "Other"]);
});

test("native browser and original folder, ZIP and TAR upload clients share the default location", async () => {
	const { home, base, client } = fixture();
	const api = client();
	const signal = new AbortController().signal;
	const info = await api.info(signal);
	expect(info.root).toBe(join(home, "Projects"));
	const samples = Bun.spawnSync(["python3", "-I", "-c", [
		"import sys, pathlib, shutil",
		"d = pathlib.Path(sys.argv[1]) / 'sample'; d.mkdir(); (d / 'a.txt').write_text('ok')",
		"for kind in ['zip','tar']: shutil.make_archive(str(d), kind, d)",
	].join("\n"), base]);
	expect(samples.exitCode).toBe(0);
	const sources = [{ kind: "folder", entries: [{ path: "a.txt", file: new File(["ok"], "a.txt") }] },
		...["zip", "tar"].map(ext => archive(Bun.file(join(base, "sample." + ext))))];
	for (const source of sources) {
		const data = await prepare(source, defaults);
		const job = await api.start(source.kind, source.kind, data, info);
		const result = await job.run(signal, () => {});
		expect(result.cwd).toBe(join(info.root, source.kind));
		expect(await Bun.file(join(result.cwd, "a.txt")).text()).toBe("ok");
	}
	expect((await api.folders(signal)).names).toEqual(["folder", "tar", "zip"]);
});

test("configured import roots retain the original API even if native browsing is requested", async () => {
	const { base, home } = fixture();
	const projects = openProjectRegistry({ directory: join(base, "manager"), managerUrl: "restricted" });
	const root = join(home, "Configured");
	mkdirSync(join(root, "Existing"), { recursive: true });
	const token = crypto.randomUUID();
	const server = await createManagerServer({ preferredPort: 0, token, projects,
		fileEnv: { HERD_OMP_NATIVE_PROJECTS: "on", HERD_IMPORT_ROOT: root } });
	const post = (action, body) => fetch(server.url + "/api/projects/" + action, {
		method: "POST", headers: { Authorization: "Bearer " + token }, body,
	});
	try {
		const listing = await (await post("folders")).json();
		expect(listing).toMatchObject({ root, names: ["Existing"] });
		expect(listing.native).toBeUndefined();
		expect((await (await post("open", "Existing")).json()).cwd).toBe(join(root, "Existing"));
		expect((await (await post("info")).json()).root).toBe(root);
		expect((await post("browse", JSON.stringify({ path: home }))).ok).toBe(false);
	} finally {
		await server.close();
		projects.close();
	}
});

test("creating an attachment yields a browser-scoped directory without registering or launching a project", async () => {
	const { home, call, permits, attachment, launch } = fixture();
	const { selection } = await call("browse", { path: home });
	const name = "共享 资料";
	const cwd = join(home, name);
	expect((await call("mkdir", { selection, name }, "other")).status).toBe(409);
	expect(existsSync(cwd)).toBe(false);
	expect((await call("mkdir", { selection, name: "../outside" })).status).toBe(400);
	const added = await call("mkdir", { selection, name });
	expect(added).toMatchObject({ status: 200, cwd });
	expect(statSync(cwd).isDirectory()).toBe(true);
	expect(attachment("first", added.selection)?.path).toBe(cwd);
	expect(attachment("other", added.selection)).toBeUndefined();
	expect(permits(cwd)).toBe(false);
	expect((await call("folders")).projects).toEqual([]);
	expect((await call("mkdir", { selection, name })).status).toBe(409);
	const { projectId } = await call("open", { selection });
	const result = await call("workspace", { projectId, op: "add", revision: "", selection: added.selection });
	expect(result.directories).toEqual([{ cwd, available: true }]);
	expect(launch(home, [])).toEqual([cwd]);
});

test("creating a folder requires the originally selected parent to still be in place", async () => {
	const { home, base, call } = fixture();
	const { selection } = await call("browse", { path: home });
	const moved = join(base, "old");
	renameSync(home, moved);
	mkdirSync(home);
	expect((await call("mkdir", { selection, name: "extra" })).status).toBe(409);
	expect(existsSync(join(home, "extra"))).toBe(false);
	expect(existsSync(join(moved, "extra"))).toBe(false);
});

test("native file browsing uses a selected browser and directory without granting a launch or editing defaults", async () => {
	const { createWorkspaceFiles } = await import("../../src/ui/runtime/workspace-files.mjs");
	const { createDownloadTickets } = await import("../../src/ui/station/download-tickets.mjs");
	const { base, home, call, permits, attachment, launch } = fixture();
	const other = join(base, "Other");
	mkdirSync(other);
	writeFileSync(join(other, "icon.svg"), "<svg/>");
	const agent = { instanceId: "agent", session: { id: "session", cwd: home } };
	let selected = true;
	let preview;
	const station = {
		agentBySessionId: () => preview ? null : agent,
		agentById: () => agent,
		ownsWorkspace: owner => selected && owner === "first",
		previewScope: (owner, id, cwd) => owner === "first" && id === "session" && cwd === home ? preview : undefined,
	};
	const files = createWorkspaceFiles(station, createDownloadTickets(), true, undefined, attachment);
	const { selection } = await call("browse", { path: other });
	const post = (input, owner = "first") => {
		const body = JSON.stringify({ sessionId: "session", cwd: home, workspace: other, selection, action: "list", path: "", ...input });
		return files(new Request("http://localhost/api/files", {
			body, method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) },
		}), "/api/files", owner);
	};
	const get = url => files(new Request("http://localhost" + url), url, "first");
	try {
		expect((await call("locations")).home).toBe(home);
		expect((await call("locations", {}, null)).status).toBe(403);
		expect((await post({}, null)).status).toBe(403);
		expect((await post({}, "other")).status).toBe(403);
		expect((await post({ selection: "unknown" })).status).toBe(403);
		expect((await post({ workspace: "/" })).status).toBe(403);
		expect((await post({ path: "../home" })).status).toBe(403);
		const root = await call("browse", { path: "/" });
		expect((await post({ workspace: "/", selection: root.selection })).ok).toBe(true);
		expect((await post({ workspace: "/", selection: root.selection, path: "dev" })).status).toBe(403);
		const listing = await (await post({ search: "icon" })).json();
		expect(listing.items.map(item => item.name)).toEqual(["icon.svg"]);
		expect((await call("browse", { path: other, expectedIdentity: "wrong" })).status).toBe(409);
		expect((await call("browse", { path: other, expectedIdentity: listing.identity })).status).toBe(200);
		const download = async () => (await (await post({ action: "download", paths: ["icon.svg"] })).json()).url;
		const stale = await download();
		selected = false;
		expect((await get(stale)).status).toBe(403);
		expect((await post({})).status).toBe(403);
		preview = agent.session;
		expect(await (await post({ action: "preview", path: "icon.svg" })).text()).toBe("<svg/>");
		expect(await (await get(await download())).text()).toBe("<svg/>");
		expect(permits(other)).toBe(false);
		expect(launch(home)).toEqual([]);
		expect((await call("folders")).projects).toEqual([]);
		renameSync(other, other + "-old");
		mkdirSync(other);
		expect((await post({})).ok).toBe(false);
	} finally { files.stop(); }
});
