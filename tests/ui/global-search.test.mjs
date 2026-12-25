import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { createGlobalIndex } from "../../src/ui/runtime/global-search-index.mjs";
import { globalSearchKey, matchingSessions } from "../../web/src/lib/global-search";

const entry = (id, role, content, rest = {}) => ({ type: "message", id, message: { role, content }, ...rest });
const lines = rows => rows.map(row => JSON.stringify(row) + "\n").join("");
const defaults = { role: "all", cwd: "", extras: false, limit: 30 };

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "herd-search-"));
	const path = join(root, "a.jsonl");
	const header = { type: "session", id: "a", cwd: "/one" };
	const rows = [
		header,
		entry("1", "user", "找图标 herd.svg"),
		entry("2", "assistant", [{ type: "thinking", thinking: "秘密图标" }, { type: "text", text: "图标.png 和 图标.SVG" }]),
		entry("3", "toolResult", "工具 foo/bar[0]"),
		entry("4", "assistant", "分支不可见"),
		entry("5", "assistant", "当前路径 foo/bar[0]", { parentId: "3" }),
		{ type: "custom", id: "6", data: { text: "内部数据" } },
	];
	writeFileSync(path, lines(rows));
	const sessions = [{ id: "a", path, cwd: "/one", modified: 1 }, { id: "b", cwd: "/two", modified: 2,
		live: [{ id: "b1", role: "assistant", blocks: [{ type: "text", text: "图标另一个答案" }] }] }];
	return { sessions, path, header, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("global search ranks and groups by session, filters roles, distinguishes hidden parts and keeps the jump occurrence", () => {
	const index = createGlobalIndex();
	const { sessions, cleanup } = fixture();
	const find = (query, filter) => index.search(sessions, { ...defaults, query, ...filter });
	try {
		const icons = find("图标");
		expect(icons.total).toBe(2);
		expect(icons.hits.map(h => h.sessionId)).toEqual(["a", "b"]);
		expect(icons.hits[0].count).toBe(3);
		expect(find("图标", { role: "assistant", cwd: "/one" }).hits[0]).toMatchObject({ count: 2, occurrence: 1, hit: { id: "2", prefix: "" } });
		expect(find("图标", { extras: true }).hits[0].count).toBe(4);
		expect(find("图", { role: "user" }).hits[0].count).toBe(1);
		expect(find(".SVG").hits[0].count).toBe(2);
		expect(find("图标", { limit: 1 }).hits).toHaveLength(1);
		expect(find("秘密").hits).toEqual([]);
		expect(find("工具").hits).toEqual([]);
		expect(find("foo/bar[0]").hits[0].count).toBe(1);
		expect(find("foo/bar[0]", { extras: true }).hits[0].count).toBe(2);
		expect(find("秘密", { extras: true }).hits[0].kind).toBe("thinking");
		expect(find("内部数据", { extras: true }).hits).toEqual([]);
		expect(find("分支不可见").hits).toEqual([]);
	} finally { index.close(); cleanup(); }
});

test("new entries, replaced files and removed catalog sessions cannot leave stale results", () => {
	const { sessions, path, header, cleanup } = fixture();
	const index = createGlobalIndex();
	const find = (query, list = sessions) => index.search(list, { ...defaults, query });
	try {
		expect(find("追加").total).toBe(0);
		appendFileSync(path, lines([entry("7", "assistant", "追加内容")]));
		expect(find("追加").hits[0].hit.id).toBe("7");
		writeFileSync(path, lines([header, entry("rewrite", "assistant", "改写" + "x".repeat(3000))]));
		expect(find("追加").total).toBe(0);
		expect(find("改写").total).toBe(1);
		writeFileSync(path, lines([header, entry("8", "user", "全新内容")]));
		expect(find("追加").total).toBe(0);
		expect(find("全新").total).toBe(1);
		expect(find("全新", []).total).toBe(0);
		expect(find("全新").total).toBe(1);
		writeFileSync(path, lines([{ ...header, id: "other" }, entry("8", "user", "不应泄漏")]));
		expect(find("泄漏")).toMatchObject({ partial: true, total: 0 });
	} finally { index.close(); cleanup(); }
});

test("manager searches a closed session by catalog only without launching a process", async () => {
	const { sessions, cleanup } = fixture();
	let launched = false;
	const server = await createManagerServer({ preferredPort: 0, token: "fixture",
		onListSessions: () => sessions, ensureSession: () => { launched = true; } });
	const endpoint = server.url + "/api/search";
	const post = (data, headers = { Authorization: "Bearer fixture" }) => fetch(endpoint,
		{ method: "POST", headers, body: JSON.stringify(data) });
	try {
		expect((await post({ query: "图标" }, {})).status).toBe(401);
		expect((await fetch(endpoint + "?token=fixture", { method: "POST" })).status).toBe(401);
		expect((await post({ query: " " })).status).toBe(400);
		expect((await post({ query: "hey", limit: -5 })).status).toBe(400);
		const response = await post({ query: "herd.svg", path: "/untrusted" });
		expect(response.headers.get("cache-control")).toBe("no-store");
		const result = await response.json();
		expect(result.hits[0]).toMatchObject({ sessionId: "a", hit: { id: "1", match: "herd.svg" } });
		expect(JSON.stringify(result)).not.toContain(sessions[0].path);
		expect(launched).toBe(false);
	} finally { await server.close(); cleanup(); }
});

test("title, directory and id matching retains recency and Cmd/Ctrl K respects composition", () => {
	const sessions = [{ id: "1", title: "SVG demo", cwd: "/one" }, { id: "2", title: "svg", cwd: "/two" },
		{ id: "svg-history", title: "test", cwd: "/one" }];
	const ids = (q, cwd = "") => matchingSessions(sessions, q, cwd, ["svg-history", "2"]).map(s => s.id);
	expect(ids("svg")).toEqual(["2", "1", "svg-history"]);
	expect(ids("demo one")).toEqual(["1"]);
	expect(ids("one")).toEqual(["1", "svg-history"]);
	expect(ids("svg", "/two")).toEqual(["2"]);
	expect(ids("")).toEqual(["svg-history", "2", "1"]);
	const event = { key: "K", ctrlKey: false, metaKey: true };
	expect(globalSearchKey(event)).toBe(true);
	expect(globalSearchKey({ ...event, ctrlKey: true, metaKey: false })).toBe(true);
	for (const extra of [{ key: "f" }, { shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }]) {
		expect(globalSearchKey({ ...event, ...extra })).toBe(false);
	}
});

test("continuations and a live snapshot do not duplicate a result and a corrupt line is reported", () => {
	const { sessions, path, header, cleanup } = fixture();
	const index = createGlobalIndex();
	try {
		const next = path + ".next.jsonl";
		writeFileSync(next, lines([header, entry("7", "assistant", "图标续篇", { parentId: "6" })]) + "incomplete\n");
		const session = { ...sessions[0], path: next, previousPaths: [path], live: [
			{ id: "7", role: "assistant", blocks: [{ type: "text", text: "图标续篇" }] },
			{ id: "8", role: "assistant", blocks: [{ type: "text", text: "最新图标" }] },
		] };
		const result = index.search([session], { ...defaults, query: "图标" });
		expect(result.partial).toBe(true);
		expect(result.total).toBe(1);
		expect(result.hits[0].count).toBe(5);
		expect(index.search([session], { ...defaults, query: "最新" }).hits[0].hit.id).toBe("8");
	} finally { index.close(); cleanup(); }
});
