import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createSubagentHub, seedSubagentTranscript } from "../../src/ui/runtime/subagent-hub.mjs";
import { createSubagentTickets } from "../../src/ui/tickets/subagent-tickets.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { parseClientCommand, SERVER_FRAMES, toServerFrame } from "../../src/ui/domain/protocol.mjs";
import { applySubagentLifecycle } from "../../src/ui/domain/subagents.mjs";
import { wireUiExtension } from "../../src/ui/wiring.mjs";

const tempDirs = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
});

function fakeLiveSession(overrides = {}) {
	const calls = [];
	const session = {
		messages: [
			{ role: "user", content: "do the thing", timestamp: 10 },
			{
				role: "assistant",
				timestamp: 20,
				content: [
					{ type: "text", text: "working" },
					{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.txt" } },
				],
			},
		],
		agent: { state: { streamMessage: null } },
		isStreaming: false,
		runStartedAt: undefined,
		subscribe(listener) {
			calls.push({ subscribe: true });
			session.listener = listener;
			return () => calls.push({ unsubscribe: true });
		},
		async prompt(text, options) {
			calls.push({ prompt: text, options });
			return overrides.promptResult === undefined ? true : overrides.promptResult;
		},
		async abort(options) {
			calls.push({ abort: options });
		},
		...overrides,
	};
	session.calls = calls;
	return session;
}

describe("ui/runtime/subagent-hub resolves omp sessions and sends messages", () => {
	test("ensureSession uses a live ref, revives a parked ref, and reports missing refs", async () => {
		const live = fakeLiveSession();
		const revived = fakeLiveSession();
		let ensureLiveCalls = 0;
		const registry = {
			get(id) {
				if (id === "live-1") return { id, session: live, sessionFile: "/tmp/live-1.jsonl" };
				if (id === "parked-1") return { id, session: null, sessionFile: "/tmp/parked-1.jsonl" };
				return undefined;
			},
		};
		const hub = createSubagentHub({
			pi: { pi: { AgentRegistry: { global: () => registry } } },
			loadLifecycle: async () => ({
				AgentLifecycleManager: {
					global: () => ({
						ensureLive: async () => {
							ensureLiveCalls += 1;
							return revived;
						},
					}),
				},
			}),
		});

		const direct = await hub.ensureSession("live-1");
		expect(direct.ok).toBe(true);
		expect(direct.session).toBe(live);
		expect(ensureLiveCalls).toBe(0);

		const parked = await hub.ensureSession("parked-1");
		expect(parked.ok).toBe(true);
		expect(parked.session).toBe(revived);
		expect(ensureLiveCalls).toBe(1);
		expect(hub.fileOf(parked.ref)).toBe("/tmp/parked-1.jsonl");

		const missing = await hub.ensureSession("missing");
		expect(missing.ok).toBe(false);
		expect(missing.code).toBe("subagent_not_found");
	});

	test("prompt maps default/steer to steer, preserves aside and followUp, interrupt aborts first, and rejects false", async () => {
		const session = fakeLiveSession();
		const hub = createSubagentHub({});
		const image = { type: "image", mimeType: "image/png", data: "AA==" };

		expect(await hub.prompt(session, "hello", "default", [image])).toEqual({ ok: true });
		expect(session.calls.at(-1)).toEqual({
			prompt: "hello",
			options: { streamingBehavior: "steer", images: [image] },
		});

		expect(await hub.prompt(session, "note", "aside", [image])).toEqual({ ok: true });
		expect(session.calls.at(-1)).toEqual({
			prompt: "note",
			options: { streamingBehavior: "aside", images: [image] },
		});

		expect(await hub.prompt(session, "later", "followUp")).toEqual({ ok: true });
		expect(session.calls.at(-1)).toEqual({
			prompt: "later",
			options: { streamingBehavior: "followUp" },
		});

		expect(await hub.prompt(session, "now", "interrupt")).toEqual({ ok: true });
		expect(session.calls.at(-2)).toEqual({ abort: { reason: "USER_ABORT" } });
		expect(session.calls.at(-1)).toEqual({
			prompt: "now",
			options: { streamingBehavior: "steer" },
		});

		const rejecting = fakeLiveSession({ promptResult: false });
		expect(await hub.prompt(rejecting, "nope", "steer")).toEqual({
			ok: false,
			code: "subagent_prompt_rejected",
		});
	});

	test("seedSubagentTranscript projects live messages, stream message, and busy state", () => {
		const session = fakeLiveSession({
			agent: {
				state: {
					streamMessage: {
						role: "assistant",
						timestamp: 30,
						content: [{ type: "text", text: "partial" }],
					},
				},
			},
			isStreaming: true,
		});
		const seeded = seedSubagentTranscript(session);
		expect(seeded.messages).toHaveLength(2);
		expect(seeded.messages[0].role).toBe("user");
		expect(seeded.messages[0].text).toBe("do the thing");
		expect(seeded.messages[1].blocks).toEqual([
			{ type: "text", text: "working" },
			{ type: "toolCall", id: "t1", name: "read", args: { path: "a.txt" } },
		]);
		expect(seeded.streaming).toMatchObject({ role: "assistant", streaming: true });
		expect(seeded.busy).toBe(true);
	});
});

describe("ui/station subagent transcript view", () => {
	test("emits snapshot and coalesced delta frames, settles on message_end/agent_end", () => {
		const frames = [];
		const schedule = () => 0;
		const station = createUiBridgeStation({
			cwd: "/tmp",
			capabilities: { dispatch: (event) => frames.push(event) },
			schedule,
		});

		station.onSubagentSnapshot("s1", {
			messages: [
				{ id: "m0", role: "user", blocks: [{ type: "text", text: "task" }], text: "task" },
			],
			streaming: null,
			busy: true,
		});
		expect(frames[0].type).toBe("subagent.snapshot");
		expect(frames[0].payload).toMatchObject({
			subagentId: "s1",
			busy: true,
			messages: [{ id: "m0", role: "user", text: "task" }],
			toolExecutions: {},
		});
		expect(SERVER_FRAMES.has("subagent.snapshot")).toBe(true);
		expect(toServerFrame(frames[0])).toMatchObject({
			type: "subagent.snapshot",
			subagentId: "s1",
			busy: true,
		});
		frames.length = 0;

		station.onSubagentAgentEvent("s1", {
			type: "message_start",
			message: { role: "assistant", timestamp: 100 },
		});
		expect(frames.find((frame) => frame.type === "subagent.delta")?.payload).toMatchObject({
			subagentId: "s1",
			kind: "message_start",
		});

		frames.length = 0;
		station.onSubagentAgentEvent("s1", {
			type: "message_update",
			message: { role: "assistant", timestamp: 100 },
			assistantMessageEvent: { type: "text_delta", delta: "Hel" },
		});
		station.onSubagentAgentEvent("s1", {
			type: "message_update",
			message: { role: "assistant", timestamp: 100 },
			assistantMessageEvent: { type: "text_delta", delta: "lo" },
		});
		expect(frames).toHaveLength(0);
		station.flushDeltas();
		const merged = frames.filter((frame) => frame.type === "subagent.delta");
		expect(merged).toHaveLength(1);
		expect(merged[0].payload).toMatchObject({
			subagentId: "s1",
			kind: "text_delta",
			delta: "Hello",
		});
		frames.length = 0;

		station.onSubagentAgentEvent("s1", {
			type: "message_end",
			message: {
				role: "assistant",
				timestamp: 100,
				content: [{ type: "text", text: "Hello" }],
			},
		});
		const snapshot = frames.find((frame) => frame.type === "subagent.snapshot");
		expect(snapshot?.payload.messages.at(-1)).toMatchObject({
			role: "assistant",
			text: "Hello",
		});
		expect(snapshot?.payload.busy).toBe(true);
		frames.length = 0;

		station.onSubagentAgentEvent("s1", {
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "ls" },
		});
		station.onSubagentAgentEvent("s1", { type: "agent_end" });
		const ended = frames.filter((frame) => frame.type === "subagent.snapshot").at(-1);
		expect(ended?.payload.busy).toBe(false);
		expect(ended?.payload.toolExecutions.t1).toMatchObject({
			toolName: "bash",
			status: "completed",
		});

		// Housekeeping frames must not reopen a settled subagent or emit frames.
		const framesBeforeUnrelated = frames.length;
		expect(
			station.onSubagentAgentEvent("s1", { type: "queue_update", steering: [], followUp: [] }),
		).toEqual({ ok: true, ignored: true });
		expect(frames.length).toBe(framesBeforeUnrelated);
		station.onSubagentAgentEvent("s1", { type: "agent_start" });
		expect(frames.at(-1)?.payload.busy).toBe(true);

		station.resetSubagentViews();
		expect(station.onClientCommand("c1", {
			type: "subagent.open",
			subagentId: "s1",
			requestId: "r1",
		})).toBeUndefined();
	});

	test("client commands route to host tickets with client identity and pass protocol parsing", () => {
		const events = [];
		const station = createUiBridgeStation({
			cwd: "/tmp",
			capabilities: { dispatch: (event) => events.push(event) },
		});
		for (const [command, expectedType] of [
			[{ type: "subagent.open", subagentId: "s1", requestId: "r1" }, "openSubagent"],
			[
				{ type: "subagent.submit", subagentId: "s1", text: "hi", requestId: "r2" },
				"submitSubagent",
			],
			[{ type: "subagent.abort", subagentId: "s1", requestId: "r3" }, "abortSubagent"],
		]) {
			expect(parseClientCommand(command).ok).toBe(true);
			station.onClientCommand("c1", command);
			const event = events.find((item) => item.type === expectedType);
			expect(event?.payload).toMatchObject({
				subagentId: "s1",
				clientId: "c1",
				requestId: command.requestId,
			});
		}
		expect(parseClientCommand({ type: "subagent.open" }).ok).toBe(false);
		expect(parseClientCommand({ type: "subagent.submit", subagentId: "s1", text: "" }).ok).toBe(
			false,
		);
	});
});

describe("ui/tickets subagent conversation tickets", () => {
	test("open subscribes once, forwards events, and falls back to reading the session file", async () => {
		const recorded = { snapshots: [], events: [] };
		const station = {
			onSubagentSnapshot: (id, snapshot) => recorded.snapshots.push({ id, snapshot }),
			onSubagentAgentEvent: (id, event) => recorded.events.push({ id, event }),
		};
		const fakeSession = { id: "sess" };
		let subscribeCount = 0;
		let unsubscribeCount = 0;
		let listener = null;
		const hub = {
			ensureSession: async () => ({ ok: true, session: fakeSession }),
			fileOf: () => null,
			seed: () => ({ messages: [{ id: "m1", role: "user", text: "seed" }], streaming: null, busy: true }),
			subscribe: (_session, next) => {
				subscribeCount += 1;
				listener = next;
				return () => {
					unsubscribeCount += 1;
				};
			},
		};
		const tickets = createSubagentTickets({ hub, station, fileForSubagent: () => null });

		const first = await tickets.openSubagentTicket({ subagentId: "s1" });
		expect(first).toEqual({ ok: true });
		const second = await tickets.openSubagentTicket({ subagentId: "s1" });
		expect(second).toEqual({ ok: true });
		expect(subscribeCount).toBe(1);
		expect(recorded.snapshots[0]).toMatchObject({ id: "s1", snapshot: { busy: true } });

		listener({ type: "agent_start" });
		expect(recorded.events).toEqual([{ id: "s1", event: { type: "agent_start" } }]);
		tickets.resetSubagentSubscriptions();
		expect(unsubscribeCount).toBe(1);

		// Fallback when no live registry entry exists but the transcript file does.
		const dir = mkdtempSync(join(tmpdir(), "herd-subagent-ticket-"));
		tempDirs.push(dir);
		const file = join(dir, "sub-1.jsonl");
		writeFileSync(
			file,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "sub-file-1",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd: dir,
				}),
				JSON.stringify({
					type: "message",
					id: "e1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: "user", content: "history from disk", timestamp: 1 },
				}),
				"",
			].join("\n"),
		);
		const fallbackStation = {
			onSubagentSnapshot: (id, snapshot) => recorded.snapshots.push({ id, snapshot }),
			onSubagentAgentEvent: () => {},
		};
		const fallbackTickets = createSubagentTickets({
			hub: {
				ensureSession: async () => ({ ok: false, code: "subagent_not_found", ref: null }),
				fileOf: () => null,
				seed: () => ({ messages: [], streaming: null, busy: false }),
				subscribe: () => null,
			},
			station: fallbackStation,
			fileForSubagent: () => file,
		});
		const fallback = await fallbackTickets.openSubagentTicket({ subagentId: "hist-1" });
		expect(fallback).toEqual({ ok: true });
		const last = recorded.snapshots.at(-1);
		expect(last.id).toBe("hist-1");
		expect(last.snapshot.messages.some((message) => message.text === "history from disk")).toBe(
			true,
		);
	});

	test("submit encodes text attachments and dispatches the mode; abort never revives", async () => {
		const prompts = [];
		const aborts = [];
		let sessionOfResult = null;
		const hub = {
			ensureSession: async () => ({ ok: true, session: { id: "s" } }),
			sessionOf: async () => sessionOfResult,
			subscribe: () => () => {},
			prompt: async (_session, text, mode, images) => {
				prompts.push({ text, mode, images });
				return { ok: true };
			},
			abort: async () => {
				aborts.push(true);
				return { ok: true };
			},
		};
		const tickets = createSubagentTickets({
			hub,
			station: { onSubagentSnapshot: () => {}, onSubagentAgentEvent: () => {} },
		});
		const encodedText = Buffer.from("attached notes", "utf8").toString("base64");
		const result = await tickets.submitSubagentTicket({
			subagentId: "s1",
			text: "please check",
			mode: "followUp",
			attachments: [{ name: "notes.txt", mimeType: "text/plain", data: encodedText }],
		});
		expect(result).toEqual({ ok: true });
		expect(prompts).toEqual([
			{ text: "please check\n\nattached notes", mode: "followUp", images: [] },
		]);

		expect(await tickets.submitSubagentTicket({
			subagentId: "s1", text: "顺带检查", mode: "aside",
		})).toEqual({ ok: true });
		expect(prompts.at(-1)).toEqual({ text: "顺带检查", mode: "aside", images: [] });

		expect(await tickets.abortSubagentTicket({ subagentId: "s1" })).toEqual({ ok: true });
		expect(aborts).toHaveLength(0);
		sessionOfResult = { id: "s" };
		expect(await tickets.abortSubagentTicket({ subagentId: "s1" })).toEqual({ ok: true });
		expect(aborts).toHaveLength(1);
	});
});

describe("web store subagent transcript frames", () => {
	test("barrier snapshots keep same-session views but isolate reused subagent ids", () => {
		const snapshot = (id) => ({
			type: "snapshot", payload: { session: { id }, subagents: [{ id: "qa" }] },
		});
		const initial = reduceWebState(createInitialWebState(), snapshot("A"));
		const loaded = reduceWebState(initial, {
			type: "subagent.snapshot", subagentId: "qa",
			messages: [{ id: "m1", role: "user", text: "session A" }],
		});
		expect(loaded.subagentViews.qa.loaded).toBe(true);
		expect(reduceWebState(loaded, snapshot("A")).subagentViews.qa).toBe(loaded.subagentViews.qa);
		expect(reduceWebState(loaded, snapshot("B")).subagentViews).toEqual({});
		expect(reduceWebState(loaded, { type: "session.switched", session: { id: "B" } }).subagentViews).toEqual({});
	});

	test("snapshot replaces the subagent view and delta reuses transcript semantics", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "subagent.snapshot",
			subagentId: "s1",
			busy: true,
			messages: [
				{ id: "m0", role: "user", blocks: [{ type: "text", text: "task" }], text: "task" },
			],
			toolExecutions: {},
		});
		expect(state.subagentViews.s1?.loaded).toBe(true);
		expect(state.subagentViews.s1?.messages).toHaveLength(1);
		expect(state.subagentViews.s1?.streaming).toBe(true);

		state = reduceWebState(state, {
			type: "subagent.delta",
			subagentId: "s1",
			kind: "message_start",
			message: { id: "a1", role: "assistant", blocks: [], timestamp: 5 },
		});
		expect(state.subagentViews.s1?.messages).toHaveLength(2);
		state = reduceWebState(state, {
			type: "subagent.delta",
			subagentId: "s1",
			kind: "text_delta",
			messageId: "a1",
			blockIndex: 0,
			delta: "hello",
		});
		expect(state.subagentViews.s1?.messages[1].blocks?.[0]).toMatchObject({
			type: "text",
			text: "hello",
		});
		state = reduceWebState(state, {
			type: "subagent.delta",
			subagentId: "s1",
			kind: "tool_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "ls" },
		});
		expect(state.subagentViews.s1?.toolExecutions.t1).toMatchObject({
			name: "bash",
			status: "running",
		});
		state = reduceWebState(state, {
			type: "subagent.snapshot",
			subagentId: "s1",
			busy: false,
			messages: [{ id: "a1", role: "assistant", blocks: [{ type: "text", text: "done" }] }],
			toolExecutions: {},
		});
		expect(state.subagentViews.s1?.busy).toBe(false);
		expect(state.subagentViews.s1?.messages[0].blocks?.[0]).toMatchObject({
			type: "text",
			text: "done",
		});

		state = reduceWebState(state, { type: "session.select", sessionId: "sess-B" });
		expect(state.subagentViews).toEqual({});
	});
});

describe("ui/wiring per-binding runtime isolation", () => {
	test("a subagent binding's session_start never clobbers the main binding's runtime", async () => {
		const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;
		const runtimeDir = mkdtempSync(join(tmpdir(), "herd-wiring-runtime-"));
		tempDirs.push(runtimeDir);
		process.env.XDG_RUNTIME_DIR = runtimeDir;

		const makeBinding = () => {
			const handlers = new Map();
			const commands = new Map();
			const pi = {
				pi: { events: { on: () => () => {} } },
				events: { on: () => () => {} },
				on(event, handler) {
					handlers.set(event, handler);
				},
				registerCommand(name, definition) {
					commands.set(name, definition);
				},
				registerMessageRenderer() {},
			};
			return {
				pi,
				commands,
				emit: (event, payload, ctx) => handlers.get(event)?.(payload, ctx),
			};
		};
		const makeCtx = (kind, id) => ({
			agent: { kind },
			mode: "print",
			hasUI: false,
			cwd: runtimeDir,
			sessionManager: {
				getSessionId: () => id,
				getSessionFile: () => join(runtimeDir, `${id}.jsonl`),
				getBranch: () => [],
				getEntries: () => [],
				getSessionName: () => id,
				getCwd: () => runtimeDir,
				getSessionDir: () => runtimeDir,
				getUsageStatistics: () => ({}),
			},
			models: { list: () => [], current: () => null },
			ui: { notify() {} },
			getContextUsage: () => undefined,
		});
		const env = {
			url: "http://127.0.0.1:9",
			port: 9,
			token: "test-token",
			staticDir: join(runtimeDir, "static"),
			ompPath: "/bin/true",
		};
		const main = makeBinding();
		const sub = makeBinding();
		try {
			wireUiExtension(main.pi, env);
			wireUiExtension(sub.pi, env);
			await main.emit("session_start", {}, makeCtx("main", "main-session"));
			await sub.emit("session_start", {}, makeCtx("sub", "sub-session"));

			const mainMessage = await main.commands.get("web").handler("wan", { ui: { notify() {} } });
			const subMessage = await sub.commands.get("web").handler("wan", { ui: { notify() {} } });
			expect(mainMessage).not.toContain("子代理会话");
			expect(subMessage).toContain("子代理会话");
		} finally {
			await main.emit("session_shutdown", {}, {});
			await sub.emit("session_shutdown", {}, {});
			if (originalRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
			else process.env.XDG_RUNTIME_DIR = originalRuntimeDir;
		}
	});
});

describe("ui/domain subagent parentToolCallId tracking", () => {
	test("lifecycle and progress records retain parentToolCallId for tool-card inspection", () => {
		let list = [];
		const started = applySubagentLifecycle(list, {
			id: "s1",
			agent: "devops",
			status: "started",
			parentToolCallId: "call-42",
			description: "do work",
		});
		list = started.list;
		expect(list[0].parentToolCallId).toBe("call-42");
	});
});
