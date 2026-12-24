import { describe, test, expect } from "bun:test";
import { createWriteQueue, targetKeys, isWriteTool } from "../../src/host/write-serialization.mjs";
import { activateHerd } from "../../src/host/activate.mjs";
import {
	usageCost,
	usageSnapshot,
	cacheRate,
	usageLine,
	sessionPrefix,
	hostLabel,
	entryUsage,
} from "../../src/host/usage.mjs";
import {
	createSharedStatusState,
	createStatusRuntime,
	TELEMETRY_LEDGER_CHANNEL,
} from "../../src/host/status.mjs";
import {
	checkGoalToolCall,
	executeWrappedGoalTool,
	installGoalContinuationGuard,
	observeOfficialGoalForStop,
} from "../../src/host/goal-adapter.mjs";
import {
	STATE_CHECKPOINT_EVERY,
	planStateRecord,
	mergePersistedStateRecords,
	checkpointSnapshot,
} from "../../src/core/state-delta.mjs";
import {
	createScopeLedger,
	registerScope,
	markScopeReady,
	drainReadyReports,
	serializeScopeLedger,
} from "../../src/core/scope-ledger.mjs";

function makePiMock() {
	const handlers = new Map();
	const tools = new Map();
	function stubSchema(jsonSchema = { type: "object" }) {
		const node = {
			optional: () => node,
			regex: () => node,
			max: () => node,
			min: () => node,
			describe: () => node,
			strict: () => node,
			parse: (v) => v,
			toJsonSchema: () => jsonSchema,
		};
		return node;
	}
	const z = {
		string: () => stubSchema({ type: "string" }),
		enum: (values) => stubSchema({ enum: values }),
		literal: (value) => stubSchema({ const: value }),
		object: () => stubSchema({ type: "object" }),
		array: () => stubSchema({ type: "array" }),
		record: () => stubSchema({ type: "object" }),
		union: () => stubSchema({ anyOf: [] }),
	};
	return {
		zod: z,
		on(evt, fn) {
			if (!handlers.has(evt)) handlers.set(evt, []);
			handlers.get(evt).push(fn);
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		async emit(evt, event, ctx) {
			let out;
			for (const fn of handlers.get(evt) ?? []) {
				const res = await fn(event, ctx);
				if (res !== undefined) out = res;
			}
			return out;
		},
		tools,
	};
}

function makeManager(id = "root", initialBranch = []) {
	const branch = [...initialBranch];
	return {
		branch,
		getSessionId: () => id,
		getBranch: () => branch,
		appendCustomEntry: (customType, data) => {
			branch.push({ type: "custom", customType, data });
		},
	};
}

describe("goal-adapter", () => {
	test("checkGoalToolCall blocks sync complete and parks when async work active", () => {
		expect(checkGoalToolCall("complete", { sync: true })).toEqual({
			allowed: false,
			park: false,
			reason: expect.stringContaining("Sync roles cannot complete a Goal"),
		});
		expect(checkGoalToolCall("complete", { runningCount: 1 })).toEqual({
			allowed: false,
			park: true,
			reason: "Waiting for asynchronous work.",
		});
		expect(checkGoalToolCall("complete", { readyCount: 1 })).toEqual({
			allowed: false,
			park: true,
			reason: "Waiting for asynchronous work.",
		});
		expect(checkGoalToolCall("complete", {})).toEqual({ allowed: true, park: false });
		expect(checkGoalToolCall("get", { sync: true, runningCount: 2 })).toEqual({ allowed: true, park: false });
	});

	test("installGoalContinuationGuard suppresses continuation idempotently", () => {
		let suppressed = true;
		let calls = 0;
		const session = {
			goalRuntime: {
				buildContinuationPrompt() {
					calls += 1;
					return "continue";
				},
			},
		};
		expect(installGoalContinuationGuard(session, () => suppressed)).toBe(true);
		expect(session.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		expect(calls).toBe(0);

		suppressed = false;
		expect(installGoalContinuationGuard(session, () => suppressed)).toBe(true);
		expect(session.goalRuntime.buildContinuationPrompt()).toBe("continue");
		expect(calls).toBe(1);
	});

	test("executeWrappedGoalTool honors park, block, and native complete", async () => {
		let parked = false;
		const parkedRes = await executeWrappedGoalTool(
			{ op: "complete" },
			{},
			{
				checkGoalToolCall: (op) => checkGoalToolCall(op, { runningCount: 1 }),
				onPark: () => {
					parked = true;
				},
			},
		);
		expect(parked).toBe(true);
		expect(parkedRes.details).toEqual({ stopLoop: true, stewardPark: true });

		const blockedRes = await executeWrappedGoalTool(
			{ op: "complete" },
			{},
			{ checkGoalToolCall: (op) => checkGoalToolCall(op, { sync: true }) },
		);
		expect(blockedRes.details).toEqual({ op: "complete", blocked: true });

		let completed = 0;
		const session = {
			goalRuntime: {
				getState: () => ({ goal: { objective: "ship", status: "complete", tokensUsed: 10 } }),
				completeGoalFromTool: async () => {
					completed += 1;
					return { goal: { objective: "ship", status: "complete" } };
				},
			},
			setGoalModeState: () => {},
		};
		const okRes = await executeWrappedGoalTool(
			{ op: "complete" },
			{ session },
			{ checkGoalToolCall: (op) => checkGoalToolCall(op, {}) },
		);
		expect(completed).toBe(1);
		expect(okRes.content[0].text).toContain("Status: complete");
	});

	test("observeOfficialGoalForStop reads active goal and wakeSources", () => {
		const obs = observeOfficialGoalForStop({
			session: {
				goalRuntime: { getState: () => ({ goal: { status: "active" } }) },
				wakeSources: ["async-1"],
			},
		});
		expect(obs).toEqual({ goalActive: true, hostAwaitingAsyncWork: true });
	});
});

describe("state-delta", () => {
	test("planStateRecord emits checkpoint, skips no-op, emits delta, forces periodic checkpoint", () => {
		let ledger = createScopeLedger();
		const s1 = { scopeLedger: serializeScopeLedger(ledger), flight: { phase: "dispatch", wakePending: false } };

		const first = planStateRecord(null, s1, { seq: 0, sinceCheckpoint: 0, hasBase: false });
		expect(first.checkpoint).toBe(true);
		expect(first.record.format).toBe("checkpoint");

		const noop = planStateRecord(s1, s1, { seq: 1, sinceCheckpoint: 1, hasBase: true });
		expect(noop.record).toBeNull();

		ledger = registerScope(ledger, { task: "inspect", name: "scout-a", role: "scout" }).ledger;
		const s2 = { scopeLedger: serializeScopeLedger(ledger), flight: { phase: "dispatch", wakePending: false } };
		const delta = planStateRecord(s1, s2, { seq: 1, sinceCheckpoint: 1, hasBase: true });
		expect(delta.checkpoint).toBe(false);
		expect(delta.record.format).toBe("delta");
		expect(delta.record.delta.scopeLedger).toBeDefined();
		expect(delta.record.delta.flight).toBeUndefined();

		const merged = mergePersistedStateRecords([{ format: "delta", delta: { flight: { phase: "parked" } } }, first.record, delta.record]);
		expect(merged.scopeLedger.order).toEqual(["scout-a"]);
		expect(merged.flight).toEqual({ phase: "dispatch", wakePending: false });

		const periodic = planStateRecord(s1, s2, { seq: 64, sinceCheckpoint: STATE_CHECKPOINT_EVERY, hasBase: true });
		expect(periodic.checkpoint).toBe(true);
		expect(periodic.record.format).toBe("checkpoint");
	});

	test("checkpointSnapshot prunes delivered scopes to compact tombstones", () => {
		const reg = registerScope(createScopeLedger(), { task: "x".repeat(500), name: "done-scope", role: "qa" });
		const ready = markScopeReady(reg.ledger, reg.scopeId, { prose: ["very long report"] });
		const drained = drainReadyReports(ready).ledger;
		const cp = checkpointSnapshot({ scopeLedger: serializeScopeLedger(drained), flight: { phase: "dispatch", wakePending: false } });
		const tombstone = cp.scopeLedger.scopes[reg.scopeId];
		expect(tombstone.status).toBe("delivered");
		expect(tombstone.task).toBeUndefined();
		expect(tombstone.report).toBeUndefined();
	});
});

describe("activateHerd v8 ports integration", () => {
	test("wait is a no-op, goal blocks/parks, state-delta hydrates, and MAIN advisory respects scope", async () => {
		const pi = makePiMock();
		const rootMgr = makeManager("root");
		let waitCalled = 0;
		const waitTool = {
			name: "wait",
			parameters: { type: "object", properties: {} },
			execute: async () => {
				waitCalled += 1;
				return { content: [{ type: "text", text: "real wait" }] };
			},
		};
		const goalTool = {
			name: "goal",
			parameters: { type: "object", properties: { op: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "native goal" }] }),
		};
		const rootSession = {
			agent: { state: { tools: [waitTool, goalTool] } },
			sessionManager: rootMgr,
			goalRuntime: {
				getState: () => ({ goal: { status: "active" } }),
				buildContinuationPrompt: () => "keep going",
			},
		};
		const api = activateHerd(pi);
		const ctx = { session: rootSession, sessionManager: rootMgr };

		await pi.emit("session_start", {}, ctx);

		// 1. wait wrapper returns immediate no-op without calling original.
		const waitRes = await waitTool.execute("w1", {});
		expect(waitCalled).toBe(0);
		expect(waitRes.details).toEqual({ noOp: true, tool: "wait" });

		// 2. Outside-scope hint never breaks head prefix; appended after NUL BOM in tool_result when idle in MAIN.
		const idleCtx = await pi.emit("context", { messages: [{ role: "user", content: "hi" }] }, ctx);
		expect(idleCtx.messages.some((m) => m.customType === "herd-outside-scope-hint")).toBe(false);
		await pi.emit("assistant_message", {
			message: {
				role: "assistant",
				content: [{
					type: "toolCall",
					id: "idle-tc-1",
					name: "wait",
					arguments: { hindsight: { op: "INTO", axes: {} }, trickiestUnconsideredCombination: [], trickiestElaboration: "idle" },
				}],
			},
		}, ctx);
		await pi.emit("tool_call", { toolName: "wait", toolCallId: "idle-tc-1", args: {} }, ctx);
		await pi.emit("tool_result", { toolName: "wait", toolCallId: "idle-tc-1", content: [{ type: "text", text: "ok" }] }, ctx);
		const idleSnap = rootMgr.branch.filter((e) => e.customType === "herd-snapshot").at(-1)?.data?.text ?? "";
		expect(idleSnap.startsWith("\u0000\uFEFF")).toBe(true);
		expect(idleSnap.endsWith("No work scope is currently active in MAIN. Consider dispatching a scoped task (sync or async) before starting substantive work.")).toBe(true);

		// 3. Dispatch async scope -> suppresses goal continuation, hides outside-scope hint, persists checkpoint.
		api.dispatchAsync("run checks", { slug: "checks", role: "qa", callerManager: rootMgr, executeTask: () => ({ ok: true }) });
		expect(rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		const busyCtx = await pi.emit("context", { messages: [{ role: "user", content: "status?" }] }, ctx);
		expect(busyCtx.messages.some((m) => m.customType === "herd-outside-scope-hint")).toBe(false);
		await pi.emit("assistant_message", {
			message: {
				role: "assistant",
				content: [{
					type: "toolCall",
					id: "busy-tc-1",
					name: "wait",
					arguments: { hindsight: { op: "INTO", axes: {} }, trickiestUnconsideredCombination: [], trickiestElaboration: "busy" },
				}],
			},
		}, ctx);
		await pi.emit("tool_call", { toolName: "wait", toolCallId: "busy-tc-1", args: {} }, ctx);
		await pi.emit("tool_result", { toolName: "wait", toolCallId: "busy-tc-1", content: [{ type: "text", text: "ok" }] }, ctx);
		const busySnap = rootMgr.branch.filter((e) => e.customType === "herd-snapshot").at(-1)?.data?.text ?? "";
		expect(busySnap).not.toContain("No work scope is currently active in MAIN");

		// goal({ op: "complete" }) parks via tool_call while async scope runs.
		const goalBlock = await pi.emit("tool_call", { toolName: "goal", toolCallId: "g1", args: { op: "complete" } }, ctx);
		expect(goalBlock?.block).toBe(true);
		expect(api.getFlightState().phase).toBe("parked");

		// 4. Child scope never receives outside-scope hint.
		const childMgr = makeManager("child");
		const childSession = { agent: { kind: "sub", state: { tools: [] } }, sessionManager: childMgr };
		api.bindChildSession(rootMgr, childMgr, []);
		const childCtx = await pi.emit("context", { messages: [{ role: "user", content: "work" }] }, { session: childSession, sessionManager: childMgr });
		expect(childCtx.messages.some((m) => m.customType === "herd-outside-scope-hint")).toBe(false);

		// 5. Hydrate state in a fresh activateHerd instance from persisted delta journal.
		const pi2 = makePiMock();
		const rootMgr2 = makeManager("root", rootMgr.branch);
		const rootSession2 = { agent: { state: { tools: [] } }, sessionManager: rootMgr2 };
		const api2 = activateHerd(pi2);
		await pi2.emit("session_start", {}, { session: rootSession2, sessionManager: rootMgr2 });
		expect(api2.getScopeLedger().order).toEqual(["checks"]);
		expect(api2.getFlightState().phase).toBe("parked");
		expect(rootMgr.branch.some((e) => e.customType === "herd-state" && e.data?.format === "checkpoint")).toBe(true);
		expect(rootMgr.branch.some((e) => e.customType === "herd-state" && e.data?.format === "delta")).toBe(true);

		// 6. Persisted worker reports stay anchored at their original insertion index across turns and reloads.
		api.completeAsync("checks", [{ role: "assistant", content: [{ type: "text", text: "checks green" }] }]);
		await pi.emit("agent_end", {}, ctx);
		const turn1 = await pi.emit("context", { messages: [{ role: "user", content: "u1" }] }, ctx);
		const r1Index = turn1.messages.findIndex((m) => m.customType === "herd-worker-report");
		expect(r1Index).toBe(2);
		const turn2 = await pi.emit("context", {
			messages: [
				{ role: "user", content: "u1" },
				{ role: "assistant", content: "a1" },
				{ role: "user", content: "u2" },
			],
		}, ctx);
		expect(turn2.messages.findIndex((m) => m.customType === "herd-worker-report")).toBe(r1Index);
		expect(rootMgr.branch.some((e) => e.customType === "herd-report" && e.data?.at === 1)).toBe(true);
		const pi3 = makePiMock();
		const rootMgr3 = makeManager("root", rootMgr.branch);
		const rootSession3 = { agent: { state: { tools: [] } }, sessionManager: rootMgr3 };
		activateHerd(pi3);
		await pi3.emit("session_start", {}, { session: rootSession3, sessionManager: rootMgr3 });
		const reloadTurn = await pi3.emit("context", {
			messages: [
				{ role: "user", content: "u1" },
				{ role: "assistant", content: "a1" },
				{ role: "user", content: "u2" },
			],
		}, { session: rootSession3, sessionManager: rootMgr3 });
		expect(reloadTurn.messages.findIndex((m) => m.customType === "herd-worker-report")).toBe(r1Index);
	});
});

describe("write-serialization", () => {
	test("runs disjoint paths concurrently and overlapping paths FIFO", async () => {
		const q = createWriteQueue();
		const events = [];
		let releaseA;
		const gateA = new Promise((r) => { releaseA = r; });

		const p1 = q.serializeWrite("write", { path: "a.txt" }, "/tmp", async () => {
			events.push("a1:start");
			await gateA;
			events.push("a1:end");
		});
		const p2 = q.serializeWrite("write", { path: "b.txt" }, "/tmp", async () => {
			events.push("b1:start");
			events.push("b1:end");
		});
		const p3 = q.serializeWrite("edit", { path: "a.txt", edits: [] }, "/tmp", async () => {
			events.push("a2:start");
			events.push("a2:end");
		});

		await p2;
		expect(events).toEqual(["a1:start", "b1:start", "b1:end"]);
		releaseA();
		await Promise.all([p1, p3]);
		expect(events).toEqual(["a1:start", "b1:start", "b1:end", "a1:end", "a2:start", "a2:end"]);
	});

	test("nested covered writes do not deadlock and aborted queued writes exit immediately", async () => {
		const q = createWriteQueue();
		const nested = await q.serializeWrite("write", { path: "/tmp/nest.txt" }, "/tmp", async () => {
			return q.serializeWrite("edit", { path: "/tmp/nest.txt" }, "/tmp", async () => "ok");
		});
		expect(nested).toBe("ok");
		expect(isWriteTool("edit")).toBe(true);
		expect(targetKeys("manage_skill", {}, "/tmp").exclusive).toBe(true);
		expect(targetKeys("edit", { input: "*** Update File: foo.js\n*** Move to: bar.js" }, "/tmp").keys.length).toBe(2);

		let release;
		const gate = new Promise((r) => { release = r; });
		const ac = new AbortController();
		const order = [];
		const first = q.serializeWrite("write", { path: "/tmp/q.txt" }, "/tmp", async () => {
			order.push("first");
			await gate;
		});
		const second = q.serializeWrite("write", { path: "/tmp/q.txt" }, "/tmp", async () => {
			order.push("second");
		}, ac.signal);
		const third = q.serializeWrite("write", { path: "/tmp/q.txt" }, "/tmp", async () => {
			order.push("third");
		});
		ac.abort();
		await expect(second).rejects.toThrow();
		release();
		await Promise.all([first, third]);
		expect(order).toEqual(["first", "third"]);
	});
});

describe("sole-wait afterToolCall", () => {
	test("aborts only when wait is the sole tool call with no queued messages", async () => {
		const pi = makePiMock();
		const aborts = [];
		let queued = false;
		const agent = {
			state: { tools: [] },
			isAborting: false,
			hasQueuedMessages: () => queued,
			abort: (reason) => aborts.push(reason),
		};
		const mgr = makeManager("sole-wait");
		activateHerd(pi);
		await pi.emit("session_start", {}, { session: { agent }, sessionManager: mgr });

		const soleCtx = {
			toolCall: { id: "w1", name: "wait" },
			assistantMessage: { content: [{ type: "toolCall", id: "w1", name: "wait" }] },
			result: { details: { noOp: true, tool: "wait" } },
		};
		// Paired with another tool call -> no abort.
		agent.afterToolCall({
			...soleCtx,
			assistantMessage: { content: [{ type: "toolCall", id: "w1", name: "wait" }, { type: "toolCall", id: "r1", name: "read" }] },
		});
		expect(aborts).toEqual([]);

		// Queued messages present -> no abort.
		queued = true;
		agent.afterToolCall(soleCtx);
		expect(aborts).toEqual([]);

		// Error result -> no abort.
		queued = false;
		agent.afterToolCall({ ...soleCtx, isError: true });
		expect(aborts).toEqual([]);

		// Sole wait, clean result, no queue -> aborts turn cleanly.
		agent.afterToolCall(soleCtx);
		expect(aborts).toEqual(["herd-sole-wait"]);
	});
});

describe("usage and status widget", () => {
	test("usage helpers normalize shapes and format status line", () => {
		const snap = usageSnapshot({
			prompt_tokens: 2000,
			cache_read_input_tokens: 8000,
			completion_tokens: 500,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.005 },
		});
		expect({ input: snap.input, cacheRead: snap.cacheRead, cacheWrite: snap.cacheWrite, output: snap.output }).toEqual({ input: 2000, cacheRead: 8000, cacheWrite: 0, output: 500 });
		expect(snap.cost).toBeCloseTo(0.035, 6);
		expect(usageCost({ cost: { total_cost: 1.25 } })).toBe(1.25);
		expect(usageCost({ totalCost: 0.5 })).toBe(0.5);
		expect(cacheRate(snap)).toBeCloseTo(80.0, 5);
		expect(usageLine(snap, snap)).toBe("Δ: 10.0k × 80.0% → 0.5k [¥𝟬.𝟬𝟯𝟱]  ───  Σ: 10.0k × 80.0% → 0.5k [¥𝟬.𝟬𝟯𝟱]");
		expect(sessionPrefix("proj QA1: audit something")).toBe("proj QA1");
		expect(hostLabel("alice", "dev.example.com")).toBe("alice@dev");
		expect(entryUsage({ type: "message", message: { role: "assistant", usage: { input: 1 } } })).toEqual({ input: 1 });
		expect(entryUsage({ type: "model_usage", usage: { output: 2 } })).toEqual({ output: 2 });
		expect(entryUsage({ type: "message", message: { role: "user", usage: { input: 9 } } })).toBeUndefined();
	});

	test("status runtime aggregates root and sub-session usage, emits ledger, and handles reset", () => {
		const shared = createSharedStatusState();
		const runtime = createStatusRuntime({ shared });
		const handlers = new Map();
		const emitted = [];
		const widgets = [];
		const pi = {
			on: (event, fn) => handlers.set(event, fn),
			events: { emit: (ch, payload) => emitted.push({ ch, payload }) },
		};
		runtime.install(pi);

		let rootSid = "root-1";
		const rootCtx = {
			hasUI: true,
			ui: {
				setWidget: (name, lines, opts) => widgets.push({ name, lines, opts }),
			},
			sessionManager: {
				getSessionId: () => rootSid,
				getSessionName: () => "herd R1: main",
				getBranch: () => [],
			},
			model: { provider: "anthropic", id: "claude-sonnet" },
		};
		const subCtx = {
			agent: { kind: "sub", id: "qa-worker", role: "qa" },
			sessionManager: {
				getSessionId: () => "sub-1",
				getBranch: () => [],
			},
			model: { provider: "openai", id: "gpt-5" },
		};

		handlers.get("session_start")({}, rootCtx);
		handlers.get("message_end")(
			{ message: { role: "assistant", usage: { input: 1000, cacheRead: 1000, output: 200, cost: 0.1 } } },
			rootCtx,
		);
		handlers.get("message_end")(
			{ message: { role: "assistant", usage: { input: 500, cacheRead: 1500, output: 300, cost: 0.25 } } },
			subCtx,
		);

		const lastWidget = widgets.at(-1);
		expect(lastWidget.name).toBe("herd");
		expect(lastWidget.opts).toEqual({ placement: "aboveEditor" });
		expect(lastWidget.lines[0]).toContain("Δ: 2.0k × 75.0% → 0.3k [¥𝟬.𝟮𝟱𝟬]  ───  Σ: 4.0k × 62.5% → 0.5k [¥𝟬.𝟯𝟱𝟬]");
		expect(lastWidget.lines[0]).not.toContain("herd R1");

		const lastLedger = emitted.filter((e) => e.ch === TELEMETRY_LEDGER_CHANNEL).at(-1);
		expect(lastLedger.payload.total.requests).toBe(2);
		expect(lastLedger.payload.total.cost).toBeCloseTo(0.35, 6);
		expect(lastLedger.payload.buckets.map((b) => b.key)).toEqual([
			"root:anthropic/claude-sonnet",
			"qa:openai/gpt-5",
		]);

		// Handoff switch keeps totals.
		handlers.get("session_switch")({ type: "session_switch", reason: "handoff" }, rootCtx);
		expect(runtime.totalOfAllSessions().cost).toBeCloseTo(0.35, 6);

		// Regular switch resets totals.
		rootSid = "root-2";
		handlers.get("session_switch")({ type: "session_switch", reason: "new" }, rootCtx);
		expect(runtime.totalOfAllSessions().cost).toBe(0);
	});

	test("activateHerd installs status runtime when enabled and respects status: false", () => {
		const events = [];
		const node = () => ({
			regex: () => node(),
			max: () => node(),
			strict: () => node(),
			describe: () => node(),
			optional: () => node(),
			toJsonSchema: () => ({}),
		});
		const mockPi = {
			zod: { union: node, object: node, enum: node, array: node, string: node, literal: node, record: node, strictObject: node, discriminatedUnion: node },
			on: (ev) => events.push(ev),
			registerTool: () => {},
		};
		const enabled = activateHerd(mockPi, { status: { shared: createSharedStatusState() } });
		expect(enabled.status).not.toBeNull();
		expect(events).toContain("message_end");
		const disabled = activateHerd(mockPi, { status: false });
		expect(disabled.status).toBeNull();
	});
});
