import { describe, expect, test, afterEach } from "bun:test";
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync } from "node:fs";
import { serveFileReader } from "../../src/ui/runtime/file-reader.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inflateRawSync } from "node:zlib";
import { createDownloadTickets } from "../../src/ui/station/download-tickets.mjs";
import { createWorkspaceFiles } from "../../src/ui/runtime/workspace-files.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { createBrowserSessions } from "../../src/ui/station/browser-sessions.mjs";
import { fileMention, relativeFileLink } from "../../web/src/lib/workspace-files";

const fixtures = [];
const readers = [];
afterEach(async () => {
	for (const reader of readers.splice(0)) await reader.stop();
	for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(grants = { browser: ["browse", "preview", "download"], bearer: ["browse", "preview", "download"] }) {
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
	const socket = join(dir, "files.sock");
	readers.push(serveFileReader({ roots: [cwd], socket }));
	const fileEnv = { HERD_OMP_FILE_SOCKET: socket, HERD_OMP_FILE_ACCESS: JSON.stringify({ roots: [cwd], ...grants }) };
	const station = { list: () => [agent], agentById: () => agent };
	const handle = createWorkspaceFiles(station, createDownloadTickets(), fileEnv);
	const post = (params, owner) => {
		const body = JSON.stringify({ sessionId: agent.session.id, cwd, ...params });
		const headers = { "content-length": String(Buffer.byteLength(body)) };
		return handle(new Request("http://localhost/api/files", { headers, method: "POST", body }), "/api/files", owner);
	};
	const get = (path, owner) => handle(new Request("http://localhost" + path), path, owner);
	return { cwd, agent, post, get, fileEnv, station };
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
	test("file operations require explicit grants independently of OMP access", async () => {
		const { post } = fixture({ browser: ["browse"], bearer: ["preview"] });
		const listing = { action: "list", path: "", search: "icon" };
		const preview = { action: "preview", path: "输出/icon.svg" };
		const download = { action: "download", paths: ["输出"] };
		expect((await (await post(listing, "paired")).json()).items).toHaveLength(1);
		expect((await post(preview, "paired")).status).toBe(403);
		expect((await post(download, "paired")).status).toBe(403);
		expect((await post(listing)).status).toBe(403);
		expect(await (await post(preview)).text()).toBe("<svg/>");
		expect((await post(download)).status).toBe(403);
	});

	test("only configured projects and their visible subdirectories are authorized", async () => {
		const { agent, post, cwd } = fixture();
		agent.session.cwd = join(cwd, "输出");
		expect(await (await post({ cwd: agent.session.cwd, action: "preview", path: "icon.svg" })).text()).toBe("<svg/>");
		for (const other of [cwd + "-second"]) {
			mkdirSync(other, { recursive: true });
			agent.session.cwd = other;
			for (const action of ["list", "preview", "download"]) {
				expect((await post({ cwd: other, action, path: "", paths: ["输出"] }, "paired")).status).toBe(403);
			}
		}
	});

	test("invalid policy and unavailable reader never fall back to manager filesystem access", async () => {
		const { station, fileEnv, cwd, agent } = fixture();
		async function request(env) {
			const handle = createWorkspaceFiles(station, createDownloadTickets(), env);
			const body = JSON.stringify({ sessionId: agent.session.id, cwd, action: "list", path: "" });
			return handle(new Request("http://localhost/api/files", {
				method: "POST", body, headers: { "content-length": String(Buffer.byteLength(body)) },
			}), "/api/files", "paired");
		}
		for (const raw of [undefined, "invalid", "{}"]) {
			expect((await request({ ...fileEnv, HERD_OMP_FILE_ACCESS: raw })).status).toBe(403);
		}
		expect((await request({ ...fileEnv, HERD_OMP_FILE_SOCKET: fileEnv.HERD_OMP_FILE_SOCKET + "-offline" })).status).toBe(503);
	});

	test("reader enforces its own operator roots independently of the manager", async () => {
		const { cwd, station, fileEnv, agent } = fixture();
		const sibling = cwd + "-other";
		mkdirSync(sibling);
		agent.session.cwd = sibling;
		const handle = createWorkspaceFiles(station, createDownloadTickets(), {
			...fileEnv, HERD_OMP_FILE_ACCESS: JSON.stringify({ roots: [sibling], browser: ["browse"] }),
		});
		const body = JSON.stringify({ sessionId: agent.session.id, cwd: sibling, action: "list", path: "" });
		const res = await handle(new Request("http://localhost/api/files", {
			method: "POST", body, headers: { "content-length": String(Buffer.byteLength(body)) },
		}), "/api/files", "paired");
		expect(res.status).toBe(403);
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
