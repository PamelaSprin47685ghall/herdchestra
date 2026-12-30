import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanMachineSessions } from "../../src/ui/runtime/machine-catalog.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { openSessionList } from "../../src/ui/runtime/session-list.mjs";
import { unreadMarkers, folderPreview, groupSessions, normalizeSessionList, sessionLink, syncSessionList } from "../../web/src/lib/session-list";

const rows = ["a", "b", "c", "d"].map(id => ({ id }));
const initial = { pinned: [], archived: [] };
const sync = (pinned = [], archived = []) => ({ type: "manager.sync_session_list", pinned, archived });
const place = (sessionId, placement) => ({ type: "manager.place_session", sessionId, placement });
const cleanups = [];
function store(directory = mkdtempSync(join(tmpdir(), "herd-sidebar-")), managerUrl = "http://localhost:37421") {
	const db = openSessionList({ directory, managerUrl });
	cleanups.push(() => {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	return db;
}
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("sidebar session organization", () => {
	test("resuming and refreshing an older conversation preserves row and folder order until a new message", async () => {
		const root = mkdtempSync(join(tmpdir(), "herd-order-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const file = id => join(root, id + ".jsonl");
		const append = (id, entry) => appendFileSync(file(id), JSON.stringify(entry) + "\n");
		const send = (id, timestamp, content = "question") => append(id, {
			type: "message", message: { role: "user", timestamp, content },
		});
		for (const [id, cwd, time] of [["a", "/one", 1000], ["b", "/one", 2000], ["c", "/two", 3000]]) {
			append(id, { type: "session", id, cwd, timestamp: 100 });
			send(id, time);
		}
		const catalog = async () => ({ type: "manager.sessions", sessions: (await scanMachineSessions({ roots: [root] })).sessions });
		const order = state => groupSessions(state.sessions, initial, new Set()).folders.map(f => f.sessions.map(row => row.id));
		let state = reduceWebState(createInitialWebState(), await catalog());
		const original = [["c"], ["b", "a"]];
		expect(order(state)).toEqual(original);
		const sessions = [{ id: "a", title: "renamed", modified: Date.now() }];
		state = reduceWebState(state, { type: "snapshot", session: { id: "a" }, sessions });
		state = reduceWebState(state, { type: "meta.update", sessions });
		expect(order(state)).toEqual(original);
		append("a", { type: "model_change", model: "host/model" });
		append("a", { type: "custom", data: "x".repeat(70000) });
		append("a", { type: "message", message: { role: "user", synthetic: true, timestamp: 6000 } });
		utimesSync(file("a"), 12345, 12345);
		expect(order(reduceWebState(state, await catalog()))).toEqual(original);
		send("a", 4000, "长".repeat(30000));
		state = reduceWebState(state, await catalog());
		expect(order(state)).toEqual([["a", "b"], ["c"]]);
		append("c", { type: "message", timestamp: new Date(5000).toISOString(),
			message: { role: "assistant", content: "answer" } });
		expect(order(reduceWebState(state, await catalog()))).toEqual([["c"], ["a", "b"]]);
	});

	test("a continuation without new messages keeps its predecessor's activity time", async () => {
		const root = mkdtempSync(join(tmpdir(), "herd-resume-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const first = { type: "session", id: "one", timestamp: 100 };
		writeFileSync(join(root, "first.jsonl"), JSON.stringify(first) + "\n" +
			JSON.stringify({ type: "message", timestamp: 1200, message: { role: "user", content: "one" } }) + "\n");
		writeFileSync(join(root, "second.jsonl"), JSON.stringify({ ...first, continuationOf: "first.jsonl", timestamp: 3500 }) + "\n");
		const { sessions } = await scanMachineSessions({ roots: [root] });
		expect(sessions[0]).toMatchObject({ id: "one", path: join(root, "second.jsonl"), modified: 1200 });
	});

	test("unread survives a restart, is independent of pins and rejects stale read acknowledgements", () => {
		const directory = mkdtempSync(join(tmpdir(), "herd-read-"));
		const db = openSessionList({ directory, managerUrl: "session-test" });
		const set = (unread, revision) => ({ type: "manager.set_unread", sessionId: "a", unread, revision });
		db.apply(place("a", "pinned"));
		db.apply(place("b", "pinned"));
		const first = db.reply("a").list.unread[0];
		expect(first).toMatchObject({ id: "a", manual: false });
		const second = db.reply("a").list.unread[0];
		expect(second.revision).not.toBe(first.revision);
		expect(db.apply(set(false, first.revision)).changed).toBe(false);
		expect(db.apply(set(false, second.revision)).list.unread).toBeUndefined();
		const manual = db.apply(set(true)).list.unread[0];
		expect(manual.manual).toBe(true);
		expect(db.apply(set(false))).toBeNull();
		expect(db.apply(set("yes"))).toBeNull();
		expect(db.reply("")).toBeNull();
		db.close();
		const next = store(directory, "session-test");
		const list = next.apply(sync()).list;
		expect(list.pinned).toEqual(["b", "a"]);
		expect(list.unread).toEqual([manual]);
		expect(next.reply("a").list.unread[0].manual).toBe(true);
		expect(next.apply(set(false, manual.revision)).changed).toBe(false);
	});

	test("folder previews include unread conversations outside the first five", () => {
		const items = Array.from({ length: 8 }, (_, id) => ({ id: String(id) }));
		const unread = unreadMarkers([{ id: "7", revision: "reply" }, {}, null]);
		expect(folderPreview(items, new Set(), null, unread)).toEqual([...items.slice(0, 5), items[7]]);
		expect(unread.size).toBe(1);
	});

	test("pins keep newest-first order across selection, storage and filtering", () => {
		const db = store();
		const first = db.apply(place("b", "pinned")).list;
		const list = db.apply(place("c", "pinned")).list;
		expect(first.pinned).toEqual(["b"]);
		expect(groupSessions(rows, list, new Set(["b", "d"]))).toEqual({
			pinned: [rows[2], rows[1]], archived: [],
			projectLabels: new Map([["", { name: "未指定目录", label: "未指定目录" }]]),
			folders: [{ cwd: "", label: "未指定目录", sessions: rows, starting: [] }],
		});
		expect(groupSessions(rows.slice(1, 2), list, new Set()).pinned).toEqual([rows[1]]);
		expect(db.apply(place("b", "normal")).list.pinned).toEqual(["c"]);
	});

	test("pinning retains a shared chronological row and never promotes an old folder", () => {
		const items = [
			{ id: "recent", cwd: "/a", modified: "2026-05-01" },
			{ id: "older", cwd: "/a", modified: "2026-03-01" },
			{ id: "other", cwd: "/b", modified: "2026-04-01" },
		];
		const list = { pinned: ["older", "other", "recent"], archived: [] };
		const { pinned, folders } = groupSessions(items, list, new Set());
		expect(folders).toEqual(groupSessions(items, initial, new Set()).folders);
		expect(folders[0].sessions[0]).toBe(pinned[2]);
		expect(folders[0].sessions[1]).toBe(pinned[0]);
		expect(folders[1].sessions[0]).toBe(pinned[1]);
	});

	test("archive is reversible and never hides a running task", () => {
		const db = store();
		db.apply(place("a", "pinned"));
		const list = db.apply(place("a", "archived")).list;
		expect(list).toEqual({ pinned: [], archived: ["a"] });
		expect(groupSessions(rows, list, new Set(["a"]))).toEqual({
			pinned: [], archived: [],
			projectLabels: new Map([["", { name: "未指定目录", label: "未指定目录" }]]),
			folders: [{ cwd: "", label: "未指定目录", sessions: rows, starting: [] }],
		});
		expect(groupSessions(rows, list, new Set()).archived).toEqual([rows[0]]);
		expect(db.apply(place("a", "normal")).list).toEqual(initial);
		db.apply(place("a", "archived"));
		expect(db.apply(place("a", "pinned")).list).toEqual({ pinned: ["a"], archived: [] });
	});

	test("empty projects survive a fresh catalog and merge with launches and history by full path", () => {
		const projects = new Set(["/work/empty", "/work/app"]);
		const group = (sessions = [], starting = []) => groupSessions(sessions, initial, new Set(), starting, projects).folders;
		expect(group()).toEqual([
			{ cwd: "/work/empty", label: "empty", sessions: [], starting: [] },
			{ cwd: "/work/app", label: "app", sessions: [], starting: [] },
		]);
		const launch = { instanceId: "pending", cwd: "/work/app" };
		const history = { id: "saved", cwd: "/elsewhere/app" };
		expect(group([history], [launch]).map(folder => folder.label)).toEqual(["/work/app", "/elsewhere/app", "empty"]);
		const first = { id: "first", cwd: launch.cwd };
		expect(group([first]).map(folder => folder.sessions)).toEqual([[first], []]);
		expect(groupSessions([], initial, new Set()).folders).toEqual([]);
	});

	test("projects stay available when all their sessions are pinned or archived", () => {
		const cwd = "/work/project";
		const items = [{ id: "pin", cwd }, { id: "archive", cwd }];
		const list = { pinned: ["pin"], archived: ["archive"] };
		expect(groupSessions(items, list, new Set(), [], [cwd])).toEqual({
			pinned: [items[0]], archived: [items[1]],
			projectLabels: new Map([[cwd, { name: "project", label: "project", destination: cwd }]]),
			folders: [{ cwd, label: "project", sessions: [items[0]], starting: [] }],
		});
	});

	test("pinned and archived chats use the folder name, including renamed and historical projects", () => {
		const cwd = "/work/app";
		const items = [
			{ id: "pin", cwd }, { id: "also", cwd }, { id: "archive", cwd: "/old/app" },
			{ id: "normal", cwd: "/other/app" },
			{ id: "win", cwd: "C:\\src\\demo" },
		];
		const list = { pinned: ["also", "pin"], archived: ["archive", "win"] };
		const group = displayName => groupSessions(items, list, new Set(), [], [cwd].values(),
			new Map([[cwd, { cwd, projectId: "p", archived: true, displayName }]]));
		const { projectLabels, folders } = group("文档");
		expect(projectLabels.get(cwd)).toEqual({ name: "文档", label: "文档", destination: cwd });
		expect(projectLabels.get("/old/app")).toEqual({ name: "app", label: "/old/app" });
		expect(projectLabels.get(items[4].cwd).label).toBe("demo");
		expect(folders.map(folder => folder.label)).toEqual(["文档", "/other/app"]);
		expect(folders[0].sessions).toEqual([items[1], items[0]]);
		expect(group("app").projectLabels.get(cwd)).toEqual({ name: "app", label: "app · /work/app", destination: cwd });
		expect(group(null).projectLabels.get(cwd).label).toBe(cwd);
	});

	test("project jumps only target matching sidebar folders, even with duplicate names or missing paths", () => {
		const items = [
			{ id: "pin", cwd: "/work/app" }, { id: "chat", cwd: "/work/app" },
			{ id: "archive", cwd: "/old/app" }, { id: "unknown" }, { id: "other" },
		];
		const list = { pinned: ["pin", "unknown"], archived: ["archive"] };
		const group = (starting = []) => groupSessions(items, list, new Set(), starting).projectLabels;
		const labels = group();
		expect(labels.get("/work/app").destination).toBe("/work/app");
		expect(labels.get("/old/app").destination).toBeUndefined();
		expect(labels.get("").destination).toBeUndefined();
		expect(group([{ instanceId: "start", cwd: "/old/app" }]).get("/old/app").destination).toBe("/old/app");
	});

	test("folder order follows latest activity, not selection or running status", () => {
		const items = [
			{ id: "old", cwd: "/work/app", modified: "2026-01-01" },
			{ id: "mid", cwd: "/other/app", modified: "2026-03-01" },
			{ id: "new", cwd: "/work/app", modified: "2026-04-01" },
			{ id: "win", cwd: "C:\\src\\demo", modified: "2026-02-01" },
		];
		const busy = new Set(["mid"]);
		const { folders } = groupSessions(items, initial, busy);
		expect(folders.map(group => group.label)).toEqual(["/work/app", "/other/app", "demo"]);
		expect(folders[0].sessions).toEqual([items[2], items[0]]);
		expect(groupSessions([...items].reverse(), initial, new Set()).folders).toEqual(folders);
		const launch = { instanceId: "pending", cwd: "/other/app" };
		expect(groupSessions(items, initial, busy, [launch]).folders[0].starting).toEqual([launch]);
	});

	test("folder previews keep active and busy sessions beyond the first five without duplicates", () => {
		const items = Array.from({ length: 9 }, (_, id) => ({ id: String(id) }));
		expect(folderPreview(items, new Set(["0", "8"]), "6").map(row => row.id))
			.toEqual(["0", "1", "2", "3", "4", "6", "8"]);
	});

	test("a second device can add legacy entries but cannot undo an unpin or restore", () => {
		const db = store();
		db.apply(sync(["a", "b"], ["c", "d"]));
		db.apply(place("b", "normal"));
		db.apply(place("d", "normal"));
		const legacy = sync(["b", "c", "e", "f"], ["a", "d", "g"]);
		const expected = { pinned: ["a", "e", "f"], archived: ["c", "g"] };
		expect(db.apply(legacy)).toEqual({ changed: true, list: expected });
		expect(db.apply(legacy)).toEqual({ changed: false, list: expected });
		expect(db.apply(place("g", "pinned")).list.pinned).toEqual(["g", "a", "e", "f"]);
	});

	test("persists through restarts, keeps managers separate, rejects malformed updates atomically", () => {
		const directory = mkdtempSync(join(tmpdir(), "herd-sidebar-manager-"));
		const first = openSessionList({ directory, managerUrl: "one" });
		first.apply(sync(["a"], ["b"]));
		first.apply(place("c", "normal"));
		first.close();
		const second = store(directory, "one");
		expect(second.apply(place("a", "unknown"))).toBeNull();
		expect(second.apply(place("", "pinned"))).toBeNull();
		expect(second.apply(sync(["d"], [42]))).toBeNull();
		expect(second.apply(sync(["c"])).list).toEqual({ pinned: ["a"], archived: ["b"] });
		const other = openSessionList({ directory, managerUrl: "two" });
		try { expect(other.apply(sync()).list).toEqual(initial); }
		finally { other.close(); }
	});

	test("migration waits for confirmation and protects a newer local edit", async () => {
		let raw = JSON.stringify({ pinned: ["a", "a", 42, null], archived: ["a", "", "b"] });
		const storage = () => ({ getItem: () => raw, removeItem: () => { raw = null; } });
		await expect(syncSessionList(async () => { throw new Error("offline"); }, storage)).rejects.toThrow("offline");
		expect(raw).toBeTruthy();
		await syncSessionList(async list => {
			expect(list).toEqual({ pinned: ["a"], archived: ["b"] });
			raw = JSON.stringify({ pinned: ["c"], archived: [] });
		}, storage);
		expect(raw).toBeTruthy();
		await syncSessionList(async list => { expect(list.pinned).toEqual(["c"]); }, storage);
		expect(raw).toBeNull();
	});

	test("denied or corrupt local storage does not block synchronization", async () => {
		const receive = async list => { expect(list).toEqual(initial); };
		await syncSessionList(receive, () => { throw new Error("denied"); });
		await syncSessionList(receive, () => ({ getItem: () => "{" }));
		expect(normalizeSessionList({ pinned: [null, "a", "a"], archived: ["a", "b"] }))
			.toEqual({ pinned: ["a"], archived: ["b"] });
	});

	test("links use the root and carry only the session id, even from old bookmarks", () => {
		const page = new URL("https://example.test/deerflow/?token=example&session=old#pair=123456");
		const url = new URL(sessionLink(page, "id /?&测试"));
		expect(url.pathname).toBe("/");
		expect([...url.searchParams]).toEqual([["session", "id /?&测试"]]);
		expect(url.hash).toBe("");
	});
});
