import { io } from "socket.io-client";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { openSessionList } from "../../src/ui/runtime/session-list.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";
import { scanMachineSessions } from "../../src/ui/runtime/machine-catalog.mjs";
import { trashIdle, validTrashCommand } from "../../src/ui/domain/session-trash.mjs";
import { sessionRecycler } from "../../src/ui/tickets/session-trash.mjs";
import { offerPath } from "../../src/ui/tickets/history-prediction-cache.mjs";

const rootId = "conversation";
const deletion = { action: "delete", sessionId: rootId, requestId: "q", confirmed: true };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("trash requires confirmation, a paired browser and a stable idle target", () => {
	for (const frame of [{ streaming: true }, { meta: { busy: true } }, { pendingInteractions: [{}] },
		{ queue: { followUp: [{}] } }, { queue: { steering: ["later"] } }, { subagents: [{ status: "running" }] }]) {
		expect(trashIdle(frame)).toBe(false);
	}
	const replies = [];
	const station = createManagerStation({ trashItems: [], send: (_, f) => replies.push(f) });
	const client = station.openBrowser({ data: { id: "b" } });
	const run = () => { throw new Error("must not move"); };
	station.onTrash(client, deletion, run);
	expect(replies.at(-1).ok).toBeFalse();
	client.ws.data.sessionId = "browser";
	station.onTrash(client, { ...deletion, confirmed: false }, run);
	expect(replies.at(-1).ok).toBeFalse();
	const ws = { data: {} };
	station.registerAgent(ws, { instanceId: "a", session: { id: rootId }, snapshot: { streaming: true } });
	station.onTrash(client, deletion, run);
	expect(replies.at(-1).code).toBe("trash_busy");
	station.disconnectAgent(ws);
	let plan;
	station.onTrash(client, deletion, p => { plan = p; });
	expect(station.unavailable(rootId)).toBe(true);
	station.onTrash(client, deletion, run);
	expect(replies.at(-1).code).toBe("trash_busy");
	station.finishTrash(plan);
	station.trackOpening(rootId, Promise.resolve());
	station.onTrash(client, deletion, run);
	expect(replies.at(-1).code).toBe("trash_busy");
	station.closeAll();
});

test("expiry and confirmation are bound to the current deletion, never an earlier incarnation", () => {
	const item = { token: "fresh", expiresAt: 100 };
	const restore = { sessionId: rootId, action: "restore", token: "fresh" };
	expect(validTrashCommand(restore, item, 99)).toBe(true);
	expect(validTrashCommand(restore, item, 100)).toBe(false);
	expect(validTrashCommand({ ...restore, action: "purge" }, item, 0)).toBe(false);
	expect(validTrashCommand({ ...restore, action: "purge", confirmed: true, token: "old" }, item, 0)).toBe(false);
	expect(validTrashCommand({ ...deletion, sessionId: "../history" }, undefined, 0)).toBe(false);
	let time = 99;
	const station = createManagerStation({ trashItems: [{ id: rootId, ...item }], send: () => {}, now: () => time });
	const expired = [];
	station.onTrashExpiry(p => expired.push(p));
	expect(expired).toHaveLength(0);
	time++;
	station.onTrashExpiry(p => expired.push(p));
	station.onTrashExpiry(p => expired.push(p));
	expect(expired).toEqual([{ id: rootId, action: "expire", token: item.token }]);
});

test.skipIf(process.platform === "win32")("two browsers, nested transcripts, recovery, conflicts, expiration and purge", async () => {
	const dir = await mkdtemp(join(tmpdir(), "recycle-"));
	const root = join(dir, "sessions");
	const store = join(root, ".herd-trash");
	const prefix = root + "/";
	const bin = sessionRecycler(root);
	const row = (id, rest = {}) => JSON.stringify({ type: "session", id, cwd: "/work/demo", title: "Test", ...rest }) + "\n";
	const bucket = join(root, "folder");
	const log = join(bucket, "one.jsonl");
	const text = row(rootId) + JSON.stringify({ type: "message", id: "hello", message: { role: "user", content: "winterberry" } }) + "\n";
	const cache = offerPath(log, rootId, "hello");
	const original = "folder/one.jsonl";
	const sources = [prefix + original, prefix + "folder/two.jsonl"];
	const simulation = { id: rootId, action: "delete", title: "Test", cwd: "/work/demo", sources };
	const token = crypto.randomUUID();
	const sockets = [];
	let server, sessionList;
	try {
		await mkdir(store, { recursive: true, mode: 0o700 });
		await mkdir(join(bucket, "one"), { recursive: true });
		await writeFile(log, text);
		await writeFile(cache, '"test"');
		await writeFile(join(bucket, "one", "draft.txt"), "a draft");
		await writeFile(join(bucket, "two.jsonl"), row(rootId, { continuationOf: "one.jsonl" }));
		await writeFile(join(bucket, "child.jsonl"), row("child", { parentSession: prefix + original }));
		await writeFile(join(bucket, "fork.jsonl"), row("fork", { parentSession: prefix + original, forkTrigger: "fork" }));
		await writeFile(join(dir, "outside"), "unchanged");
		await symlink(join(dir, "outside"), join(bucket, "link.jsonl"));
		expect(await bin({ action: "list" })).toEqual({ ok: true, items: [] });
		expect((await bin({ ...simulation, sources: [prefix + "../outside"] })).ok).toBe(false);
		const list = async () => (await scanMachineSessions({ roots: [root] })).sessions;
		sessionList = openSessionList({ directory: dir, managerUrl: "test" });
		server = await createManagerServer({ preferredPort: 0, token, sessionList, onListSessions: list, recycler: bin });
		const origin = server.url;
		async function browser() {
			const login = await fetch(origin + "/api/browser/login", { method: "POST",
				headers: { origin, "x-herd-browser": "1", authorization: "Bearer " + token } });
			const cookie = login.headers.get("set-cookie").split(";")[0];
			const ws = io(origin, { transports: ["polling"], upgrade: false, reconnection: false, forceNew: true, extraHeaders: { origin, cookie, "x-herd-browser": "1" } });
			sockets.push(ws);
			const frames = [];
			ws.on("message", raw => frames.push(JSON.parse(raw)));
			const until = async predicate => {
				for (let i = 0; i < 180; i++) {
					const match = frames.find(predicate);
					if (match) return match;
					await pause(10);
				}
				throw new Error("missing frame");
			};
			await until(f => f.type === "manager.trash");
			return { until, async send(action, item) {
				const requestId = crypto.randomUUID();
				ws.send(JSON.stringify({ type: "manager.recycle", payload: { ...deletion, action, token: item?.token, requestId } }));
				return until(f => f.requestId === requestId);
			} };
		}
		const a = await browser(), b = await browser();
		const sync = { type: "manager.sync_session_list", pinned: [], archived: [] };
		sessionList.apply({ type: "manager.place_session", sessionId: rootId, placement: "pinned" });
		expect((await a.send("delete")).ok).toBe(true);
		const item = (await b.until(f => f.action === "delete")).items[0];
		expect(item.expiresAt - item.deletedAt).toBe(30 * 86400_000);
		expect(await readdir(bucket)).toEqual(expect.arrayContaining(["fork.jsonl", "link.jsonl"]));
		expect((await readdir(bucket)).length).toBe(2);
		expect((await list()).map(s => s.id)).toEqual(["fork"]);
		expect((await bin({ action: "expire", id: rootId, token: item.token })).ok).toBe(false);
		await writeFile(log, row("different"));
		expect((await b.send("restore", item)).ok).toBe(false);
		expect(await readFile(log, "utf8")).toBe(row("different"));
		await rm(log);
		expect((await b.send("restore", item)).ok).toBe(true);
		expect((await a.until(f => f.action === "restore")).items).toHaveLength(0);
		expect(await readFile(log, "utf8")).toBe(text);
		expect(await readFile(cache, "utf8")).toBe('"test"');
		expect(await readFile(join(bucket, "one/draft.txt"), "utf8")).toBe("a draft");
		expect(sessionList.apply(sync).list.pinned).toEqual([rootId]);
		expect((await b.send("delete")).ok).toBe(true);
		expect((await a.send("purge", item)).ok).toBe(false);
		expect((await a.send("purge", (await bin({ action: "list" })).items[0])).ok).toBe(true);
		expect((await b.until(f => f.action === "purge")).items).toHaveLength(0);
		expect(sessionList.apply(sync).list.pinned).toEqual([]);
		expect(await readdir(store)).toHaveLength(0);
		expect(await readFile(join(dir, "outside"), "utf8")).toBe("unchanged");
		// A process interrupted before publishing the manifest rolls back a partial move.
		await writeFile(log, text);
		const move = { ...simulation, sources: [prefix + original] };
		const first = (await bin(move)).item;
		await rename(join(store, first.token), join(store, "take-" + first.token));
		expect((await bin({ action: "list" })).items).toHaveLength(0);
		expect(await readFile(log, "utf8")).toBe(text);
		const aged = (await bin(move)).item;
		const journal = join(store, aged.token, "manifest");
		const manifest = JSON.parse(await readFile(journal, "utf8"));
		manifest.item.expiresAt = Date.now() - 1;
		await writeFile(journal, JSON.stringify(manifest));
		expect((await bin({ action: "restore", id: rootId, token: aged.token })).ok).toBe(false);
		expect((await bin({ action: "expire", id: rootId, token: aged.token })).ok).toBe(true);
		expect(await readdir(store)).toHaveLength(0);
	} finally {
		for (const ws of sockets) ws.close();
		await server?.close();
		sessionList?.close();
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);
