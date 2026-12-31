import { describe, expect, test, afterEach } from "bun:test";
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inflateRawSync } from "node:zlib";
import { createDownloadTickets } from "../../src/ui/station/download-tickets.mjs";
import { createWorkspaceFiles } from "../../src/ui/runtime/workspace-files.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { createBrowserSessions } from "../../src/ui/station/browser-sessions.mjs";
import { fileMention, relativeFileLink } from "../../web/src/lib/workspace-files";

const fixtures = [];
afterEach(async () => {
	for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "herd-files-")));
	fixtures.push(dir);
	const cwd = join(dir, "workspace");
	mkdirSync(join(cwd, "输出", "empty"), { recursive: true });
	mkdirSync(join(cwd, "node_modules"));
	writeFileSync(join(cwd, "输出", "icon.svg"), "<svg/>");
	writeFileSync(join(cwd, "输出", ".env"), "omit");
	writeFileSync(join(cwd, "输出", "private.key"), "omit");
	writeFileSync(join(cwd, "笔记 1.txt"), "hello");
	writeFileSync(join(cwd, "empty.txt"), "");
	writeFileSync(join(dir, "other"), "omit");
	symlinkSync(dir, join(cwd, "输出", "linked"));
	linkSync(join(dir, "other"), join(cwd, "输出", "hardlink"));
	const agent = { instanceId: "instance", session: { id: "session", cwd } };
	const station = { list: () => [agent], agentById: () => agent };
	const handle = createWorkspaceFiles(station, createDownloadTickets());
	const post = (params, owner) => {
		const body = JSON.stringify({ sessionId: agent.session.id, cwd, ...params });
		const headers = { "content-length": String(Buffer.byteLength(body)) };
		return handle(new Request("http://localhost/api/files", { headers, method: "POST", body }), "/api/files", owner);
	};
	const get = (path, owner) => handle(new Request("http://localhost" + path), path, owner);
	return { cwd, agent, post, get, station };
}

// Read the central directory and inflate the tiny ZIP fixture independently.
function zipEntries(data) {
	const result = [];
	let offset = data.readUInt32LE(data.length - 6);
	while (data.readUInt32LE(offset) === 0x02014b50) {
		const length = data.readUInt16LE(offset + 28);
		const name = data.toString("utf8", offset + 46, offset + 46 + length);
		const local = data.readUInt32LE(offset + 42);
		const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
		const body = data.subarray(start, start + data.readUInt32LE(offset + 20));
		result.push([name, (data.readUInt16LE(offset + 10) === 8 ? inflateRawSync(body) : body).toString()]);
		offset += 46 + length + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
	}
	return result.sort();
}

describe("read-only workspace files", () => {
	test("file operations work directly under OS user permissions for browser and bearer", async () => {
		const { post } = fixture();
		const listing = { action: "list", path: "", search: "icon" };
		const preview = { action: "preview", path: "输出/icon.svg" };
		const download = { action: "download", paths: ["输出"] };
		expect((await (await post(listing, "paired")).json()).items).toHaveLength(1);
		expect((await post({ ...listing, selection: "native", workspace: "/" }, "paired")).status).toBe(403);
		expect(await (await post(preview, "paired")).text()).toBe("<svg/>");
		expect((await post(download, "paired")).status).toBe(200);
		expect((await (await post(listing)).json()).items).toHaveLength(1);
		expect(await (await post(preview)).text()).toBe("<svg/>");
		expect((await post(download)).status).toBe(200);
	});

	test("folders first, nested filename search and download-only image responses", async () => {
		const { post } = fixture();
		const list = await (await post({ action: "list", path: "" })).json();
		expect(list.items[0]).toMatchObject({ directory: true, name: "输出" });
		expect(list.items.map(item => item.name)).toContain("输出");
		const search = await (await post({ action: "list", path: "", search: "ICON" })).json();
		expect(search.items).toHaveLength(1);
		expect(search.items[0]).toMatchObject({ path: "输出/icon.svg", image: true });
		const image = await post({ action: "preview", path: "输出/icon.svg" });
		expect(image.headers.get("x-herd-image-type")).toBe("image/svg+xml");
		expect(image.headers.get("content-disposition")).toStartWith("attachment");
		expect(image.headers.get("content-type")).toBe("application/octet-stream");
		expect(await image.text()).toBe("<svg/>");
		expect((await post({ action: "preview", path: "笔记 1.txt" })).status).toBe(403);
		expect(await (await post({ action: "download", paths: ["empty.txt"] })).text()).toBe("");
	});

	test("ZIP retains Unicode paths, empty folders and contents, deduplicates nested selections", async () => {
		const { post } = fixture();
		const download = async paths => {
			const response = await post({ action: "download", paths });
			expect(response.status).toBe(200);
			return zipEntries(Buffer.from(await response.arrayBuffer()));
		};
		const entries = await download(["输出"]);
		expect(entries).toContainEqual(["输出/", ""]);
		expect(entries).toContainEqual(["输出/empty/", ""]);
		expect(entries).toContainEqual(["输出/icon.svg", "<svg/>"]);
		const merged = await download(["输出/icon.svg", "输出", "笔记 1.txt"]);
		expect(merged).toContainEqual(["笔记 1.txt", "hello"]);
		expect(merged.filter(([name]) => name === "输出/icon.svg")).toHaveLength(1);
	});

	test("the same read policy applies to browsing, preview, archives and direct links", async () => {
		const { post } = fixture();
		for (const path of ["../other", "/other"]) {
			for (const params of [{ action: "list", path }, { action: "download", paths: [path] }, { action: "preview", path }]) {
				expect((await post(params)).status).toBe(403);
			}
		}
		expect((await post({ action: "list", path: "", cwd: "/different" })).status).toBe(409);
		expect((await post({ action: "download", paths: ["missing.txt"] })).status).toBe(404);
	});

	test("unclaimed download authorizations expire after one minute", () => {
		let time = 0;
		const tickets = createDownloadTickets(() => time);
		expect(tickets.issue("a", "session", {})).toBe(true);
		time += 60000;
		expect(tickets.take("a", "session")).toBeNull();
	});

	test("native tickets are single-use, tied to browser and invalid after file or directory changes", async () => {
		const { cwd, agent, post, get } = fixture();
		const prepare = async () => (await (await post({ action: "download", paths: ["笔记 1.txt"] }, "a")).json()).url;
		const url = await prepare();
		expect((await get(url, "b")).status).toBe(403);
		expect(await (await get(url, "a")).text()).toBe("hello");
		expect((await get(url, "a")).status).toBe(403);
		const old = await prepare();
		writeFileSync(join(cwd, "笔记 1.txt"), "changed");
		expect((await get(old, "a")).status).toBe(409);
		const moved = await prepare();
		agent.session.cwd = join(cwd, "输出");
		expect((await get(moved, "a")).status).toBe(409);
	});

	test("manager authenticates browser reads and blocks remote-only filesystem access", async () => {
		for (const remoteOnly of [false, true]) {
			const token = crypto.randomUUID();
			const sessions = createBrowserSessions();
			const { fileEnv } = fixture();
			const server = await createManagerServer({ preferredPort: 0, token, sessions, remoteOnly, fileEnv });
			try {
				const url = server.url + "/api/files";
				const cookie = "herd_browser_" + server.port + "=" + sessions.open(new URL(url).host);
				const read = headers => fetch(url, { method: "POST", headers, body: JSON.stringify({ action: "list", path: "" }) });
				expect((await read({ cookie })).status).toBe(401);
				expect((await read({ cookie, "x-herd-browser": "1", origin: "https://example.org" })).status).toBe(401);
				expect((await read({ cookie, "x-herd-browser": "1", origin: server.url })).status).toBe(remoteOnly ? 403 : 409);
			} finally { await server.close(); }
		}
	});

	test("local Markdown targets stay rooted and external URLs are left alone", () => {
		const file = href => relativeFileLink(href, "/repo");
		expect(file("./assets/%E5%9B%BE.svg")).toBe("assets/图.svg");
		expect(file("file:///repo/a%20b.png")).toBe("a b.png");
		expect(file("sandbox:/repo/report.pdf")).toBe("report.pdf");
		expect(file("/repo-old/test.txt")).toBe("");
		expect(file("../outside.txt")).toBe("");
		expect(file("https://example.org/a.png")).toBeNull();
		expect(file("#section")).toBeNull();
		expect(fileMention("herdchestra-icon.svg")).toBe(true);
		expect(fileMention("https://example.org/logo.svg")).toBe(false);
	});
});

test("native files follow live workspace membership for browsing, previews and one-use downloads", async () => {
	const { cwd } = fixture();
	const extra = join(cwd, "输出");
	const agent = { instanceId: "a", session: { id: "live", cwd } };
	let paths = [extra];
	let active = agent;
	const station = {
		agentById: () => active,
		agentBySessionId: () => active,
		readWorkspace: async () => ({ cwd, paths }),
		confirmWorkspaceRoot: () => true,
	};
	const files = createWorkspaceFiles(station, createDownloadTickets(), true);
	function request(input, owner = "paired") {
		const body = JSON.stringify({ sessionId: "live", cwd, workspace: extra, action: "list", path: "", ...input });
		return files(new Request("http://localhost/api/files", {
			body, method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) },
		}), "/api/files", owner);
	}
	const get = (url, owner = "paired") => files(new Request("http://localhost" + url), url, owner);
	expect((await request({}, null)).status).toBe(403);
	expect((await request({ workspace: tmpdir() })).status).toBe(403);
	expect((await request({ sessionId: "old" })).status).toBe(409);
	expect((await request({ path: "../" })).status).toBe(403);
	expect((await request({ workspace: cwd })).ok).toBe(true);
	expect((await (await request({})).json()).items.map(item => item.name).sort()).toEqual([".env", "empty", "icon.svg", "private.key"]);
	expect(await (await request({ action: "preview", path: "icon.svg" })).text()).toBe("<svg/>");
	const download = async () => (await (await request({ action: "download", paths: ["icon.svg"] })).json()).url;
	const url = await download();
	expect((await get(url, "other")).status).toBe(403);
	expect(await (await get(url)).text()).toBe("<svg/>");
	expect((await get(url)).status).toBe(403);
	const stale = await download();
	paths = [];
	expect((await get(stale)).status).toBe(403);
	expect((await request({})).status).toBe(403);
	paths = [extra];
	const old = await download();
	active = { ...agent };
	expect((await get(old)).status).toBe(409);
});

test("manager coalesces only in-flight live workspace reads and discards replies after disconnect", async () => {
	const { createManagerStation } = await import("../../src/ui/station/manager-station.mjs");
	const sent = [];
	const station = createManagerStation({ send: (_, frame) => sent.push(frame) });
	const bind = () => {
		const ws = { data: {}, close() {} };
		station.registerAgent(ws, { instanceId: "a", session: { id: "s", cwd: "/root" } });
		return station.agentById("a");
	};
	const reply = (agent, frame, directories) => station.clientFrame(agent, {
		clientId: frame.clientId, frame: { type: "command.result", requestId: frame.command.payload.requestId, ok: true, directories },
	});
	const first = bind();
	const initial = station.readWorkspace(first);
	expect(station.readWorkspace(first)).toBe(initial);
	const old = sent.at(-1);
	station.disconnectAgent(first.ws);
	expect(await initial).toBeUndefined();
	const current = bind();
	const read = station.readWorkspace(current);
	const live = { cwd: "/root", paths: ["/second"] };
	reply(first, old, { cwd: "/root", paths: [] });
	reply(current, sent.at(-1), live);
	expect(await read).toEqual(live);
	expect(station.confirmWorkspaceRoot(current, live, "/second", "dev/1")).toBe(true);
	expect(station.confirmWorkspaceRoot(current, live, "/second", "dev/2")).toBe(false);
	station.clientFrame(current, { clientId: "closed", frame: { type: "command.result", ok: true, directories: { cwd: "/root", paths: [] } } });
	expect(station.confirmWorkspaceRoot(current, live, "/second", "dev/2")).toBe(true);
	expect(station.readWorkspace(current)).not.toBe(read);
	station.closeAll();
});

test("native history reads only the browser's active preview root without running OMP", async () => {
	const { cwd } = fixture();
	let preview = { id: "saved", cwd };
	const station = {
		agentBySessionId: () => null,
		previewScope: (owner, id, path) => owner === "a" && preview?.id === id && preview.cwd === path ? preview : null,
	};
	const files = createWorkspaceFiles(station, createDownloadTickets(), true);
	function post(input, owner = "a") {
		const body = JSON.stringify({ sessionId: "saved", cwd, action: "list", path: "", ...input });
		return files(new Request("http://localhost/api/files", {
			body, method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) },
		}), "/api/files", owner);
	}
	const get = (url, owner = "a") => files(new Request("http://localhost" + url), url, owner);
	const download = async () => (await (await post({ action: "download", paths: ["笔记 1.txt"] })).json()).url;
	try {
		expect((await post({})).ok).toBe(true);
		expect((await post({}, "b")).status).toBe(409);
		expect((await post({ cwd: join(cwd, "输出") })).status).toBe(409);
		expect((await post({ workspace: join(cwd, "输出") })).status).toBe(403);
		expect((await post({ path: "../" })).status).toBe(403);
		expect(await (await post({ action: "preview", path: "输出/icon.svg" })).text()).toBe("<svg/>");
		const url = await download();
		expect((await get(url, "b")).status).toBe(403);
		expect(await (await get(url)).text()).toBe("hello");
		expect((await get(url)).status).toBe(403);
		const stale = await download();
		preview = { ...preview };
		expect((await get(stale)).status).toBe(409);
		preview = null;
		expect((await post({})).status).toBe(409);
	} finally { files.stop(); }
});
