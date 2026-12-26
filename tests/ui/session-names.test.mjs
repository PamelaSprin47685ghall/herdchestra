import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suggestedTitle } from "../../src/ui/domain/session-title.mjs";
import { createClientCommandHandler } from "../../src/ui/runtime/client-command.mjs";
import { scanMachineSessions } from "../../src/ui/runtime/machine-catalog.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { renameSessionTicket } from "../../src/ui/tickets/rename-session.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";

const message = (content, extra) => ({ role: "user", content, ...extra });
const entry = (content, extra) => ({ type: "message", message: message(content, extra) });
const history = [
	entry("hidden", { synthetic: true }), entry("agent", { attribution: "agent" }),
	entry("skill", { herdSkill: true }), entry("/model fixture-provider/x"),
	entry([{ type: "image" }, { type: "text", text: "  第一条\n提问  " }]), entry("第二条"),
];

describe("session titles", () => {
	test("opening the sidebar keeps catalog names when project snapshots have no native title", () => {
		const saved = { id: "abc123", title: "第一条提问", modified: 1000, cwd: "/work" };
		const catalog = { type: "manager.sessions", sessions: [saved] };
		const snapshot = { type: "snapshot", session: { id: "other" },
			sessions: [{ id: saved.id, title: null, modified: 1000 }] };
		for (const order of [[catalog, snapshot], [snapshot, catalog]]) {
			let state = order.reduce(reduceWebState, createInitialWebState());
			expect(state.sessions[0].title).toBe(saved.title);
			state = reduceWebState(state, { type: "meta.update", sessions: [{ id: saved.id, title: "  ", modified: 2000 }] });
			expect(state.sessions[0]).toMatchObject({ title: saved.title, cwd: saved.cwd });
			state = reduceWebState(state, { type: "manager.session_renamed", id: saved.id, title: "已重命名" });
			state = reduceWebState(state, { type: "manager.sessions", sessions: [{ id: saved.id, title: null }] });
			expect(state.sessions[0].title).toBe("已重命名");
			state = reduceWebState(state, { type: "manager.sessions", sessions: [] });
			expect(state.sessions).toEqual([]);
		}
	});

	test("an older project list can fill a missing name but cannot replace a newer name", () => {
		const saved = { id: "abc123", modified: 2000 };
		const state = reduceWebState(createInitialWebState(), { type: "manager.sessions", sessions: [saved] });
		const update = title => ({ type: "meta.update", sessions: [{ id: saved.id, title, modified: 1000 }] });
		const named = reduceWebState(state, update("已保存的标题"));
		expect(named.sessions[0].title).toBe("已保存的标题");
		expect(reduceWebState(named, update("过期标题")).sessions[0].title).toBe("已保存的标题");
	});

	test("an actual first question names the session immediately and survives agent_end without a native title", () => {
		const station = createUiBridgeStation({});
		station.onSessionHydrate({ id: "one", title: null }, []);
		station.onAgentEvent({ type: "message_start", message: message("第一条提问") });
		expect(station.snapshot().session.title).toBe("第一条提问");
		station.onSessionInfoUpdate({ id: "one", title: null });
		station.onAgentEvent({ type: "message_end", message: message("第二条") });
		expect(station.snapshot().session.title).toBe("第一条提问");
		station.onSessionInfoUpdate({ title: "OMP 标题" });
		expect(station.snapshot().session.title).toBe("OMP 标题");
		station.onSessionHydrate({ id: "two" }, history);
		expect(station.snapshot().session.title).toBe("第一条 提问");
		station.onSessionHydrate({ id: "three", title: "保留" }, history);
		expect(station.snapshot().session.title).toBe("保留");
		station.onSessionHydrate({ id: "empty" }, []);
		expect(station.snapshot().session.title).toBeNull();
		expect(suggestedTitle(message("🐘".repeat(64)))).toBe("🐘".repeat(59) + "…");
	});

	test("catalog menus use a bounded tail, ignore auxiliary models and tolerate partial writes", async () => {
		const root = mkdtempSync(join(tmpdir(), "herd-models-"));
		try {
			const file = join(root, "test.jsonl");
			const header = { type: "session", id: "old", cwd: "/tmp", title: "old" };
			const large = entry("x".repeat(70000));
			const change = { type: "model_change", model: "proxy/vendor/one" };
			const reply = { type: "message", message: { role: "assistant", provider: "proxy", model: "two" } };
			const model = async (...records) => {
				writeFileSync(file, [header, ...records].map(item => JSON.stringify(item)).join("\n") + '\n{"model":');
				const { sessions } = await scanMachineSessions({ roots: [root] });
				return reduceWebState(createInitialWebState(), { type: "manager.sessions", sessions }).sessions[0].model;
			};
			expect(await model(change, large)).toBeNull();
			expect(await model(large, change, reply, { ...change, role: "small", model: "proxy/other" }))
				.toMatchObject({ provider: "proxy", id: "vendor/one" });
			expect(await model(large, reply)).toMatchObject({ provider: "proxy", id: "two" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("the machine catalog reads legacy messages and prioritizes OMP's mutable title slot", async () => {
		const root = mkdtempSync(join(tmpdir(), "herd-titles-"));
		try {
			const file = join(root, "test.jsonl");
			const header = { type: "session", id: "old", cwd: "/tmp" };
			const write = entries => writeFileSync(file, entries.map(item => JSON.stringify(item)).join("\n") + "\n");
			const read = async () => (await scanMachineSessions({ roots: [root] })).sessions[0].title;
			write([header, ...history]);
			expect(await read()).toBe("第一条 提问");
			write([{ type: "title", source: "user", title: "最新名称" }, { ...header, title: "旧名称" }, ...history]);
			expect(await read()).toBe("最新名称");
			write([header, { type: "session_info", name: "历史名称" }, ...history]);
			expect(await read()).toBe("历史名称");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("active rename requires a matching session and a name OMP actually saved", async () => {
		let saved;
		const station = createUiBridgeStation({});
		station.onSessionHydrate({ id: "live" }, []);
		const deps = {
			ctx: { sessionManager: { getSessionId: () => "live", getSessionName: () => saved } },
			pi: { setSessionName: name => { saved = name; } }, station,
		};
		const rename = (title, sessionId = "live") => renameSessionTicket(deps, { sessionId, title });
		expect((await rename("  ")).code).toBe("invalid_title");
		expect((await rename("a".repeat(121))).code).toBe("invalid_title");
		expect((await rename("wrong", "other")).code).toBe("session_changed");
		expect(saved).toBeUndefined();
		expect(await rename(" 新\n名称 ")).toEqual({ ok: true, title: "新 名称" });
		expect(station.snapshot().session.title).toBe("新 名称");
		deps.pi.setSessionName = () => {};
		expect((await rename("not saved")).code).toBe("rename_failed");
	});

	test("archived rename uses the catalog path and native ownership checks", async () => {
		const calls = [];
		class Manager {
			static renameSessionTitle(...args) { calls.push(args); return null; }
		}
		const result = await renameSessionTicket({
			ctx: { sessionManager: new Manager() },
			listSessions: () => [{ id: "old", path: "/catalog/old.jsonl", cwd: "/project" }],
		}, { sessionId: "old", title: "new", path: "/other", archived: true });
		expect(result.code).toBe("session_in_use");
		expect(calls).toEqual([["/catalog/old.jsonl", "new", { cwd: "/project" }]]);
	});

	test("a background row can be renamed without selecting it and every connected client is updated", async () => {
		const station = createManagerStation({ send: (ws, frame) => ws.frames.push(frame) });
		const socket = id => ({ data: { id }, frames: [] });
		const a = socket("a"), b = socket("b"), web = socket("web"), second = socket("second");
		for (const agent of [a, b]) {
			const id = agent.data.id;
			station.registerAgent(agent, { instanceId: id, session: { id } });
		}
		const client = station.openBrowser(web);
		station.openBrowser(second);
		station.renameSession(client, { requestId: "r", sessionId: "b", title: "新名称", archived: true });
		const cmd = b.frames.at(-1).command;
		expect(cmd.payload.archived).toBe(false);
		const handler = createClientCommandHandler({
			renameSession: ({ title }) => ({ ok: true, title }),
			getServer: () => ({ sendToClient: (clientId, frame) => station.clientFrame(station.agentById("b"), { clientId, frame }) }),
		});
		await handler(cmd, "web");
		expect(client.selected).toBe("a");
		expect(web.frames.at(-1)).toMatchObject({ type: "command.result", requestId: "r", ok: true });
		const update = second.frames.at(-1);
		expect(update).toEqual({ type: "manager.session_renamed", id: "b", title: "新名称" });
		const state = reduceWebState(createInitialWebState(), { type: "snapshot", session: { id: "a" }, sessions: [{ id: "b" }] });
		const next = reduceWebState(state, update);
		expect(next.sessions.find(row => row.id === "b").title).toBe("新名称");
		expect(next.liveSession.session.id).toBe("a");
		station.agentFrame(station.agentById("b"), { frame: { type: "meta.update", title: "终端修改" } });
		expect(station.agentById("b").session.title).toBe("终端修改");
		station.closeAll();
	});
});
