import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createTreeRegistry } from "../../src/host/shared-ledger.mjs";
import { hindsightSchema } from "../../src/core/ledger.mjs";
import {
	BROADCAST_MAX_BACKLOG_MS,
	ENTRY_PRIVILEGE_VIEW,
	createHindsightStation,
} from "../../src/host/hindsight-station.mjs";
import { activateHerd } from "../../src/host/activate.mjs";

const tempDirs = [];
const mkTempDir = () => {
	const d = mkdtempSync(join(tmpdir(), "herd-bcast-"));
	tempDirs.push(d);
	return d;
};

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		try { rmSync(d, { recursive: true, force: true }); } catch {}
	}
});

const mkMgr = (id, sessionFile = null, header = {}, initialBranch = []) => {
	const branch = [...initialBranch];
	return {
		getSessionId: () => id,
		getSessionFile: () => sessionFile,
		getHeader: () => header,
		getBranch: () => branch,
		appendCustomEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
	};
};

const mkPi = ({ sendMessage } = {}) => {
	const handlers = new Map();
	const tools = new Map();
	const commands = new Map();
	const sent = [];
	const zod = {
		...z,
		object: (...args) => {
			const attach = (s) => {
				if (typeof s.toJsonSchema !== "function") {
					s.toJsonSchema = () => ({
						type: "object",
						properties: { op: { type: "string" }, axes: { type: "object" } },
						required: ["op", "axes"],
					});
				}
				if (typeof s.strict === "function") {
					const orig = s.strict.bind(s);
					s.strict = () => attach(orig());
				}
				return s;
			};
			return attach(z.object(...args));
		},
	};
	return {
		zod,
		handlers,
		tools,
		commands,
		sent,
		sendMessage: sendMessage ?? ((msg, opts) => { sent.push({ msg, opts }); }),
		on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: (name, def) => commands.set(name, def),
		async emit(name, event, ctx) {
			let out;
			for (const fn of handlers.get(name) ?? []) out = await fn(event, ctx);
			return out;
		},
	};
};

const mkCtx = ({ mgr, idle = true, pending = false, parentSessionManager = null, agentExtra = {} }) => {
	const state = { idle, pending, isStreaming: !idle };
	const writeTool = {
		name: "write",
		parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
		execute: async (_id, args) => ({ content: [{ type: "text", text: "ok:" + args.path }] }),
	};
	const agent = { state: { tools: [writeTool] }, ...agentExtra };
	const session = { agent, sessionManager: mgr, isStreaming: state.isStreaming };
	const ctx = {
		session,
		sessionManager: mgr,
		parentSessionManager,
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		setIdle(v) {
			state.idle = v;
			state.isStreaming = !v;
			session.isStreaming = !v;
		},
		setPending(v) {
			state.pending = v;
		},
	};
	return { ctx, session, agent, writeTool };
};

const createFakeTimers = () => {
	let nextId = 1;
	const active = new Map();
	const origSetTimeout = globalThis.setTimeout;
	const origClearTimeout = globalThis.clearTimeout;
	const setSpy = spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {
		const id = nextId++;
		active.set(id, { id, fn, ms, cleared: false });
		return { id, unref() {} };
	});
	const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
		if (handle && typeof handle === "object" && active.has(handle.id)) {
			active.delete(handle.id);
		}
	});
	return {
		active,
		setSpy,
		clearSpy,
		fireAll() {
			const entries = [...active.values()];
			for (const entry of entries) {
				if (!active.has(entry.id)) continue;
				active.delete(entry.id);
				entry.fn();
			}
		},
		restore() {
			setSpy.mockRestore();
			clearSpy.mockRestore();
			globalThis.setTimeout = origSetTimeout;
			globalThis.clearTimeout = origClearTimeout;
		},
	};
};

describe("hindsightStation broadcast deadline & prompt consumption", () => {
	let nowSpy;
	afterEach(() => {
		nowSpy?.mockRestore?.();
		nowSpy = null;
	});

	test("BROADCAST_MAX_BACKLOG_MS is 30_000 and peekUnseenBroadcasts never advances cursor", () => {
		expect(BROADCAST_MAX_BACKLOG_MS).toBe(30_000);
		let now = 1_000_000;
		nowSpy = spyOn(Date, "now").mockImplementation(() => now);

		const dir = mkTempDir();
		const treePath = join(dir, "ledger.sqlite");
		const trees = createTreeRegistry();
		const station = createHindsightStation({ trees, treePath, hindsight: hindsightSchema(z) });
		const mainMgr = mkMgr("main-1");
		const childMgr = mkMgr("child-1");

		expect(station.peekUnseenBroadcasts(mainMgr, now).count).toBe(0);

		station.recordPrivilegedCall(mainMgr, { toolName: "bash", args: { command: "ls" }, callId: "own-1" });
		expect(station.peekUnseenBroadcasts(mainMgr, now).count).toBe(0);

		station.recordPrivilegedCall(childMgr, { toolName: "bash", args: { command: "echo 1" }, callId: "c-1" });
		now = 1_012_000;
		station.recordPrivilegedCall(childMgr, { toolName: "write", args: { path: "a.txt" }, callId: "c-2" });

		const p1 = station.peekUnseenBroadcasts(mainMgr, 1_015_000);
		expect(p1.count).toBe(2);
		expect(p1.oldestSubmittedAt).toBe(1_000_000);
		expect(p1.dueInMs).toBe(15_000);

		const p2 = station.peekUnseenBroadcasts(mainMgr, 1_029_999);
		expect(p2.count).toBe(2);
		expect(p2.dueInMs).toBe(1);

		const p3 = station.peekUnseenBroadcasts(mainMgr, 1_045_000);
		expect(p3.count).toBe(2);
		expect(p3.dueInMs).toBe(0);
	});

	test("consumeUnseenBroadcastsForPrompt advances cursor, persists text:null marker, and prevents re-emit across reload", () => {
		nowSpy = spyOn(Date, "now").mockImplementation(() => 2_000_000);
		const dir = mkTempDir();
		const treePath = join(dir, "ledger.sqlite");
		const trees = createTreeRegistry();
		const station = createHindsightStation({ trees, treePath, hindsight: hindsightSchema(z) });
		const mainMgr = mkMgr("main-2");
		const childMgr = mkMgr("child-2");

		station.recordPrivilegedCall(childMgr, { toolName: "bash", args: { command: "pwd" }, callId: "p-1" });
		const consumed = station.consumeUnseenBroadcastsForPrompt(mainMgr, 0);
		expect(consumed.count).toBe(1);
		expect(consumed.text).toContain("bash");

		const markers = mainMgr.getBranch().filter((x) => x.type === "custom" && x.customType === ENTRY_PRIVILEGE_VIEW);
		expect(markers).toHaveLength(1);
		expect(markers[0].data.deliveredByPrompt).toBe(true);
		expect(markers[0].data.text).toBeNull();
		expect(markers[0].data.throughRev).toBe(consumed.throughRev);

		expect(station.peekUnseenBroadcasts(mainMgr, 2_050_000).count).toBe(0);
		const drained = station.drainPrivilegedBroadcasts(mainMgr, 5);
		expect(drained.trailingBroadcasts).toHaveLength(0);
		expect(drained.broadcastsByIndex.size).toBe(0);

		const freshStation = createHindsightStation({ trees, treePath, hindsight: hindsightSchema(z) });
		const reloadedMgr = mkMgr("main-2", null, {}, mainMgr.getBranch());
		expect(freshStation.peekUnseenBroadcasts(reloadedMgr, 2_050_000).count).toBe(0);
		const reloadedDrain = freshStation.drainPrivilegedBroadcasts(reloadedMgr, 5);
		expect(reloadedDrain.trailingBroadcasts).toHaveLength(0);

		station.recordPrivilegedCall(childMgr, { toolName: "edit", args: { path: "b.txt" }, callId: "p-2" });
		expect(freshStation.peekUnseenBroadcasts(reloadedMgr, 2_000_000).count).toBe(1);
	});

	test("onBroadcastRecorded fires once per applied call and skips duplicate callId", () => {
		const dir = mkTempDir();
		const treePath = join(dir, "ledger.sqlite");
		const trees = createTreeRegistry();
		const seen = [];
		const station = createHindsightStation({
			trees,
			treePath,
			hindsight: hindsightSchema(z),
			onBroadcastRecorded: (ev) => seen.push(ev),
		});
		const childMgr = mkMgr("child-3");
		station.recordPrivilegedCall(childMgr, { toolName: "bash", args: { command: "id" }, callId: "dup-1" });
		station.recordPrivilegedCall(childMgr, { toolName: "bash", args: { command: "id" }, callId: "dup-1" });
		expect(seen).toHaveLength(1);
	});
});

describe("activateHerd 30s max-backlog hidden-turn flush", () => {
	let timers;
	let nowSpy;

	afterEach(() => {
		timers?.restore?.();
		timers = null;
		nowSpy?.mockRestore?.();
		nowSpy = null;
	});

	const setupMainAndChild = async ({ vibe = true, idle = true, pending = false, now = 5_000_000 } = {}) => {
		nowSpy = spyOn(Date, "now").mockImplementation(() => now);
		timers = createFakeTimers();
		const dir = mkTempDir();
		const treePath = join(dir, "ledger.sqlite");
		const trees = createTreeRegistry();
		const mainPi = mkPi();
		const childPi = mkPi();
		const mainHerd = activateHerd(mainPi, { trees, treePath, status: false });
		const childHerd = activateHerd(childPi, { trees, treePath, status: false });

		const mainFile = join(dir, "main.jsonl");
		const mainMgr = mkMgr("main-h-" + Math.random().toString(36).slice(2, 7), mainFile);
		const childMgr = mkMgr("child-h-" + Math.random().toString(36).slice(2, 7), null, { parentSession: mainFile });

		const main = mkCtx({ mgr: mainMgr, idle, pending });
		const child = mkCtx({
			mgr: childMgr,
			idle: true,
			pending: false,
			parentSessionManager: mainMgr,
			agentExtra: { kind: "sub", parentId: "main" },
		});

		if (vibe) mainHerd.setHerdModeFlag(mainMgr, "vibe", true);
		await mainPi.emit("session_start", {}, main.ctx);
		childHerd.bindChildSession(mainMgr, childMgr, []);
		childHerd.setChildMeta(childMgr, { slug: "w1", role: "devops", origin: "async" });
		if (vibe) childHerd.setHerdModeFlag(childMgr, "vibe", true);
		await childPi.emit("session_start", {}, { ...child.ctx, programmatic: true });

		const triggerChildWrite = async (path = "x.txt") => {
			await child.writeTool.execute("call-" + path, { path, content: "hi" }, undefined, undefined, {
				...child.ctx,
				programmatic: true,
			});
		};

		return {
			setNow: (t) => { now = t; },
			trees,
			mainPi,
			childPi,
			mainHerd,
			childHerd,
			mainMgr,
			childMgr,
			main,
			child,
			triggerChildWrite,
		};
	};

	test("child broadcast in separate closure arms MAIN timer and sends hidden nextTurn prompt once when overdue and idle", async () => {
		const env = await setupMainAndChild({ vibe: true, idle: true, pending: false, now: 5_000_000 });
		await env.triggerChildWrite("a.txt");

		expect(timers.active.size).toBe(1);
		const [armed] = [...timers.active.values()];
		expect(armed.ms).toBe(30_000);
		expect(env.mainPi.sent).toHaveLength(0);

		env.setNow(5_030_000);
		timers.fireAll();

		expect(env.mainPi.sent).toHaveLength(1);
		const { msg, opts } = env.mainPi.sent[0];
		expect(msg.customType).toBe("herd-privilege-broadcast");
		expect(msg.display).toBe(false);
		expect(msg.attribution).toBe("agent");
		expect(typeof msg.content).toBe("string");
		expect(msg.content.length).toBeGreaterThan(0);
		expect(opts).toEqual({ triggerTurn: true, deliverAs: "nextTurn" });

		const ctxOut = await env.mainPi.emit("context", { messages: [{ role: "user", content: "hi" }] }, env.main.ctx);
		const bcasts = (ctxOut?.messages ?? []).filter((m) => m.customType === "herd-privilege-broadcast");
		expect(bcasts).toHaveLength(0);
		await env.mainPi.emit("session_shutdown", {}, env.main.ctx);
	});

	test("defers overdue flush while MAIN is busy or has pending messages until agent_end", async () => {
		const env = await setupMainAndChild({ vibe: true, idle: false, pending: false, now: 6_000_000 });
		await env.triggerChildWrite("busy.txt");
		env.setNow(6_035_000);
		timers.fireAll();
		expect(env.mainPi.sent).toHaveLength(0);

		env.main.ctx.setIdle(true);
		env.main.ctx.setPending(true);
		await env.mainPi.emit("agent_end", {}, env.main.ctx);
		expect(env.mainPi.sent).toHaveLength(0);

		env.main.ctx.setPending(false);
		await env.mainPi.emit("agent_end", {}, env.main.ctx);
		expect(env.mainPi.sent).toHaveLength(1);
		expect(env.mainPi.sent[0].msg.display).toBe(false);
		await env.mainPi.emit("session_shutdown", {}, env.main.ctx);
	});

	test("cancels timer on session_shutdown and session_clear before expiry", async () => {
		const env1 = await setupMainAndChild({ vibe: true, idle: true, pending: false, now: 7_000_000 });
		await env1.triggerChildWrite("s1.txt");
		expect(timers.active.size).toBe(1);
		await env1.mainPi.emit("session_shutdown", {}, env1.main.ctx);
		expect(timers.active.size).toBe(0);
		env1.setNow(7_040_000);
		timers.fireAll();
		expect(env1.mainPi.sent).toHaveLength(0);
		timers.restore();
		nowSpy.mockRestore();

		const env2 = await setupMainAndChild({ vibe: true, idle: true, pending: false, now: 8_000_000 });
		await env2.triggerChildWrite("s2.txt");
		expect(timers.active.size).toBe(1);
		await env2.mainPi.emit("session_clear", {}, env2.main.ctx);
		expect(timers.active.size).toBe(0);
		env2.setNow(8_040_000);
		timers.fireAll();
		expect(env2.mainPi.sent).toHaveLength(0);
		await env2.mainPi.emit("session_shutdown", {}, env2.main.ctx);
	});

	test("does not flush when /herd vibe is off or on child session", async () => {
		const env = await setupMainAndChild({ vibe: false, idle: true, pending: false, now: 9_000_000 });
		await env.triggerChildWrite("off.txt");
		env.setNow(9_040_000);
		timers.fireAll();
		expect(env.mainPi.sent).toHaveLength(0);
		expect(env.childPi.sent).toHaveLength(0);
		await env.mainPi.emit("session_shutdown", {}, env.main.ctx);
	});
});
