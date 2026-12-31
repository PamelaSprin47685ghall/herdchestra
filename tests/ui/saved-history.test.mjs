import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { savedHistory } from "../../src/ui/runtime/saved-history.mjs";
import { createGlobalSearch } from "../../src/ui/runtime/global-search.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";
import { previewSessionTicket, openSessionTicket } from "../../src/ui/tickets/manager-tickets.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";

test("saved transcripts use the active branch, including previous files, paging and search", async () => {
	const dir = mkdtempSync(join(tmpdir(), "saved-history-"));
	const session = { id: "saved", cwd: "/work", path: join(dir, "last"), previousPaths: [join(dir, "first")] };
	const search = createGlobalSearch({ catalogOptions: () => ({}) }, async () => [session]);
	const message = (id, parentId) => ({ type: "message", id, parentId, message: { role: "user", content: "Question " + id } });
	const write = (path, entries) => writeFileSync(path, [{ type: "session", id: session.id }, ...entries].map(x => JSON.stringify(x)).join("\n"));
	try {
		write(session.previousPaths[0], [message("first", null), message("abandoned", "first")]);
		write(session.path, [message("next", "first"), message("last", "next")]);
		expect(savedHistory(session).messages.length).toBe(3);
		const frame = await search.readSaved("saved");
		expect(frame.readOnlyHistory).toBe(true);
		expect(frame.messages.map(m => m.id)).toEqual(["first", "next", "last"]);
		const state = reduceWebState(createInitialWebState(), frame);
		expect(state.meta.readOnlyHistory).toBe(true);
		expect(reduceWebState(state, { ...frame, readOnlyHistory: undefined }).meta.readOnlyHistory).toBe(false);
		const page = await search.readSaved("saved", { before: "last", limit: 1 });
		expect(page.messages.map(m => m.id)).toEqual(["next"]);
		expect(page.history.hasMore).toBe(true);
		expect((await search.readSaved("saved", { before: "last", search: "first", searchIds: ["first"] })).ok).toBe(true);
		expect(await search.readSaved(session.path)).toBeNull();
		expect(() => savedHistory({ ...session, id: "wrong" })).toThrow();
		symlinkSync(session.path, join(dir, "link"));
		expect(() => savedHistory({ ...session, path: join(dir, "link") })).toThrow();
	} finally {
		search.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rapid preview changes, background registration and explicit promotion preserve ownership", async () => {
	const station = createManagerStation({ send: (ws, frame) => ws.frames.push(frame) });
	const socket = id => ({ data: { id, sessionId: "browser" }, frames: [] });
	const web = socket("web");
	const client = station.openBrowser(web);
	const preview = (sessionId, readSaved) => previewSessionTicket({
		station, client, command: { sessionId, requestId: sessionId }, readSaved,
	});
	const snap = id => ({ type: "snapshot", session: { id, cwd: "/work" }, readOnlyHistory: true });
	const slow = Promise.withResolvers();
	const pending = preview("a", () => slow.promise);
	await preview("b", async () => snap("b"));
	slow.resolve(snap("a"));
	await pending;
	expect(client.preview.id).toBe("b");
	expect(station.previewScope("browser", "b", "/work")).toBeTruthy();
	expect(station.previewScope("another", "b", "/work")).toBeUndefined();
	const active = socket("live");
	station.registerAgent(active, { instanceId: "live", session: { id: "other" } });
	expect(client.selected).toBeNull();
	await openSessionTicket({ station, client, command: { sessionId: "b", requestId: "failed" },
		ensureSession: async () => ({ ok: false, code: "launch_failed" }) });
	expect(client.preview.id).toBe("b");
	const target = socket("b");
	station.registerAgent(target, { instanceId: "b", session: { id: "b" } });
	expect(client.selected).toBeNull();
	await preview("b", () => { throw Error("live instance must be reused"); });
	expect(client.selected).toBe("b");
	expect(client.preview).toBeNull();
	station.clientFrame(station.agentById("b"), { clientId: client.id, generation: client.generation, frame: { type: "snapshot", session: { id: "b" } } });
	expect(web.frames.at(-1).ok).toBe(true);
});

test("selector labels follow the saved branch without leaking other branches or selectable options", () => {
	const dir = mkdtempSync(join(tmpdir(), "saved-selection-"));
	const session = { id: "preview", cwd: "/work", path: join(dir, "tail"), previousPaths: [join(dir, "first")] };
	const write = (path, entries) => writeFileSync(path, [{ type: "session", id: session.id }, ...entries].map(x => JSON.stringify(x)).join("\n"));
	try {
		write(session.previousPaths[0], [
			{ type: "model_change", id: "model", model: "proxy/team/carbon", role: "default", parentId: null },
			{ type: "thinking_level_change", id: "level", thinkingLevel: "high", parentId: "model" },
			{ type: "thinking_level_change", id: "discard", thinkingLevel: "max", parentId: "level" },
			{ type: "model_change", id: "other", model: "proxy/other", parentId: "discard" },
		]);
		write(session.path, [{ type: "model_change", id: "review", role: "reviewer", model: "proxy/reviewer", parentId: "level" }]);
		const previous = reduceWebState(createInitialWebState(), { type: "snapshot", session: { id: "previous" },
			meta: { thinkingLevel: "max", thinkingLevels: ["high", "max"] } });
		const state = reduceWebState(previous, savedHistory(session));
		expect(state.model).toMatchObject({ provider: "proxy", id: "team/carbon" });
		expect(state.thinkingLevel).toBe("high");
		expect(state.thinkingLevels).toEqual([]);
		const live = reduceWebState(state, { type: "snapshot", session, meta: {
			model: { provider: "proxy", id: "updated" }, thinkingLevel: "low", thinkingLevels: ["off", "low"] } });
		expect(live.model.id).toBe("updated");
		expect(live.thinkingLevel).toBe("low");
		expect(live.thinkingLevels).toEqual(["off", "low"]);
		write(session.path, [{ type: "message", id: "old", parentId: null, message: { role: "assistant", provider: "legacy", model: "one", content: "answer" } }]);
		const legacy = reduceWebState(live, savedHistory(session));
		expect(legacy.model.id).toBe("one");
		expect(legacy.thinkingLevel).toBeNull();
		expect(legacy.thinkingLevels).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("saved directory shortcuts use only the current header and reset when unknown", () => {
	const dir = mkdtempSync(join(tmpdir(), "saved-directories-"));
	const session = { id: "saved", cwd: "/work", path: join(dir, "last") };
	function read(previous, additionalDirectories) {
		writeFileSync(session.path, JSON.stringify({ type: "session", id: session.id, additionalDirectories }) + "\n");
		return reduceWebState(previous, savedHistory(session));
	}
	try {
		const saved = read(createInitialWebState(), ["/work", "/data", "/data", "/more"]);
		expect(saved.meta.savedDirectories).toEqual(["/data", "/more"]);
		expect(read(saved, undefined).meta.savedDirectories).toBeUndefined();
		expect(read(saved, []).meta.savedDirectories).toEqual([]);
		expect(read(saved, ["relative"]).meta.savedDirectories).toBeUndefined();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
