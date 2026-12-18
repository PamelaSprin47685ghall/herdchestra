// Behavior contract for the clean-break `task({ context, sync?, async? })`
// protocol: `sync` is one foreground item in the current session; each
// `async[]` item runs in its own session. Both may be combined in one atomic
// call. Only MAIN may dispatch—workers and an open sync role refuse every
// shape before classification, draining, launching, or native forwarding.

import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/core/engine.mjs";
import { classifyTaskCall } from "../../src/core/domain/task-dispatch.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { stewardToolPolicy } from "../../src/core/domain/tool-policy.mjs";
import { executeControlTicket, stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { noneRule } from "../../src/core/domain/relax.mjs";

const ROLE_MODES = Object.freeze({
	scout: "INVESTIGATE",
	qa: "QA",
	devops: "DEVOPS",
	side: "SIDE",
});

function makeFakeHost(toolNames = ["read", "write", "bash", "grep", "glob", "eval", "ask", "goal", "task", "yield"]) {
	return {
		tools: {
			listSpecs: () =>
				toolNames.map((name) => ({ name, description: `${name} tool`, parameters: { type: "object" } })),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
			messagesOf: (ctx) => (Array.isArray(ctx?.messages) ? ctx.messages : []),
		},
		prefix: {
			capture: () => null,
			materialize: () => [],
		},
		report: { record: () => {} },
	};
}

function makeEngine() {
	const nativeCalls = [];
	const engine = createEngine({ host: makeFakeHost(), tickets: {} });
	const taskTool = engine.tools.find((t) => t.name === "task");
	const yieldTool = engine.tools.find((t) => t.name === "yield");
	const makeCtx = (overrides = {}) => ({
		sessionManager: { id: "sync-main" },
		agent: { id: "Main" },
		messages: [],
		invokeTool: async (params, opts) => {
			nativeCalls.push({ params, opts });
			return { content: [{ type: "text", text: "native-ok" }], details: { accepted: true } };
		},
		...overrides,
	});
	return { engine, taskTool, yieldTool, nativeCalls, makeCtx };
}

function item(agent, extra = {}) {
	return { agent, task: `do ${agent} work`, solutionSpace: "narrow", ...extra };
}

function syncTaskArgs(role, extra = {}) {
	return {
		context: "shared background",
		sync: { agent: role, name: "inline", task: `do ${role} work inline`, solutionSpace: "narrow" },
		...extra,
	};
}

function asyncTaskArgs(items = [item("qa", { name: "bg" })], extra = {}) {
	return { context: "shared background", async: items, ...extra };
}

function mixedTaskArgs(syncRole = "devops", asyncItems = [item("qa", { name: "bg" })]) {
	return { context: "shared background", sync: item(syncRole, { name: "front", task: "foreground work" }), async: asyncItems };
}

function validYield(extra = {}) {
	return { data: { outcome: "done" }, error: null, key: "sync-1", relax: "", ...extra };
}

// Non-terminal sync exits are asserted from their exact details fields here;
// host-loop behavior (no abort on afterToolCall) is covered through the
// shared host harness in goal-background-suppression.test.mjs.

describe("task classification ({ context, sync?, async? })", () => {
	test("schema has only context plus optional sync/async, with no mode/tasks fields", () => {
		const params = stewardControlSpecs.task.parameters;
		expect(params.required).toEqual(["context"]);
		expect(params.additionalProperties).toBe(false);
		expect(Object.keys(params.properties).sort()).toEqual(["async", "context", "sync"]);
		expect(params.properties.sync.required).toEqual(["agent", "task", "solutionSpace"]);
		expect(params.properties.sync.properties.agent.enum).toEqual(["scout", "qa", "devops", "side"]);
		expect(params.properties.async.items.properties).toEqual(params.properties.sync.properties);
		expect(Object.hasOwn(params.properties, "mode")).toBe(false);
		expect(Object.hasOwn(params.properties, "tasks")).toBe(false);
		for (const props of [params.properties.sync.properties, params.properties.async.items.properties]) {
			expect(Object.hasOwn(props, "mode")).toBe(false);
			expect(Object.hasOwn(props, "model")).toBe(false);
			expect(Object.hasOwn(props, "thinking")).toBe(false);
			expect(Object.hasOwn(props, "effort")).toBe(false);
		}
		expect(stewardControlSpecs.task.description).toContain("sync");
		expect(stewardControlSpecs.yield.description).toContain("sync");
	});

	test("sync-only classifies each role with shared context applied and no async work", () => {
		for (const role of Object.keys(ROLE_MODES)) {
			const args = syncTaskArgs(role);
			const classified = classifyTaskCall(args);
			expect(classified).toEqual({
				kind: "herd",
				sync: { role, task: "shared background\n\ndo " + role + " work inline", name: "inline" },
				async: [],
			});
		}
	});

	test("async-only, sync with empty async[], and mixed sync+async all classify", () => {
		const background = classifyTaskCall(asyncTaskArgs([item("scout"), item("qa")]));
		expect(background.kind).toBe("herd");
		expect(background.sync).toBeNull();
		expect(background.async.map((entry) => entry.role)).toEqual(["scout", "qa"]);
		expect(background.async[0].task).toBe("shared background\n\ndo scout work");

		const emptyAsync = classifyTaskCall(syncTaskArgs("qa", { async: [] }));
		expect(emptyAsync.kind).toBe("herd");
		expect(emptyAsync.sync.role).toBe("qa");
		expect(emptyAsync.async).toEqual([]);

		const mixed = classifyTaskCall(mixedTaskArgs("devops", [item("qa"), item("side")]));
		expect(mixed.kind).toBe("herd");
		expect(mixed.sync).toEqual({ role: "devops", task: "shared background\n\nforeground work", name: "front" });
		expect(mixed.async.map((entry) => entry.role)).toEqual(["qa", "side"]);

		// Blank shared context is allowed and adds no separator.
		const blank = classifyTaskCall({ context: "  ", sync: item("qa") });
		expect(blank.sync.task).toBe("do qa work");
		// Blank solutionSpace is allowed; only its presence/string type is required.
		expect(classifyTaskCall({ context: "", async: [{ agent: "qa", task: "t", solutionSpace: "" }] }).kind).toBe("herd");
	});

	test("frozen valid mixed input is classified without mutation", () => {
		const source = Object.freeze({
			context: "frozen context",
			sync: Object.freeze(item("devops", { name: "front" })),
			async: Object.freeze([Object.freeze(item("qa", { name: "bg" }))]),
		});
		const before = JSON.stringify(source);
		const classified = classifyTaskCall(source);
		expect(classified.kind).toBe("herd");
		expect(classified.sync.task).toContain("frozen context");
		expect(classified.async[0].task).toContain("frozen context");
		expect(JSON.stringify(source)).toBe(before);
	});

	const invalidCases = [
		["missing context and tasks", {}],
		["non-string context", { context: 3, sync: item("qa") }],
		["unknown top-level field", { context: "c", sync: item("qa"), extra: true }],
		["old tasks field", { context: "c", tasks: [item("qa")] }],
		["old top-level mode", { context: "c", mode: "sync", sync: item("qa") }],
		["old item mode", { context: "c", sync: item("qa", { mode: "sync" }) }],
		["flat item at top level", item("qa")],
		["role instead of agent", { context: "c", sync: { role: "qa", task: "t", solutionSpace: "narrow" } }],
		["custom sync agent", { context: "c", sync: item("custom-x") }],
		["custom async agent", { context: "c", async: [item("custom-x")] }],
		["banned built-in agent", { context: "c", async: [item("reviewer")] }],
		["sync is null", { context: "c", sync: null }],
		["sync is an array", { context: "c", sync: [item("qa")] }],
		["async is not an array", { context: "c", async: item("qa") }],
		["async is null", { context: "c", async: null }],
		["no sync and empty async", { context: "c", async: [] }],
		["missing agent", { context: "c", sync: { task: "t", solutionSpace: "narrow" } }],
		["missing solutionSpace", { context: "c", sync: { agent: "qa", task: "t" } }],
		["non-string solutionSpace", { context: "c", sync: { agent: "qa", task: "t", solutionSpace: 3 } }],
		["empty task", { context: "c", sync: { agent: "qa", task: "  ", solutionSpace: "narrow" } }],
		["non-string name", { context: "c", sync: item("qa", { name: 3 }) }],
		["unknown item field", { context: "c", async: [item("qa", { extra: 1 })] }],
		["second async item invalid", { context: "c", sync: item("devops"), async: [item("qa"), item("custom-x")] }],
		["mixed async item missing task", { context: "c", sync: item("devops"), async: [{ agent: "qa", solutionSpace: "narrow" }] }],
	];
	for (const [label, args] of invalidCases) {
		test(`rejects atomically: ${label}`, () => {
			const classified = classifyTaskCall(args);
			expect(classified.kind, label).toBe("invalid");
			expect(classified.code, label).toBe("INVALID_TASK");
			expect(typeof classified.message, label).toBe("string");
			expect(classified.message, label).not.toBe("");
			expect(classified.sync, label).toBeUndefined();
			expect(classified.async, label).toBeUndefined();
		});
	}

	test("model/thinking/effort overrides stay forbidden at every level", () => {
		for (const args of [
			{ context: "c", model: "openai/gpt-5", sync: item("qa") },
			{ context: "c", sync: item("qa", { effort: "high" }) },
			{ context: "c", async: [item("devops", { thinking: "high" })] },
		]) {
			expect(classifyTaskCall(args)).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });
		}
	});

	test("model overrides take precedence over unknown fields at any depth", () => {
		expect(classifyTaskCall({
			context: "c",
			extra: true,
			async: [item("devops", { thinking: "high" })],
		})).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });
		expect(classifyTaskCall({
			context: "c",
			unknown: { nested: { effort: "high" } },
			sync: item("qa"),
		})).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });
	});

	test("explicit empty lane values and cyclic inputs are invalid", () => {
		for (const args of [
			{ context: "c", sync: undefined },
			{ context: "c", async: undefined },
			{ context: "c", sync: item("qa", { name: undefined }) },
		]) {
			expect(classifyTaskCall(args)).toMatchObject({ kind: "invalid", code: "INVALID_TASK" });
		}
		const cyclic = { context: "c", sync: item("qa") };
		cyclic.self = cyclic;
		expect(classifyTaskCall(cyclic)).toMatchObject({ kind: "invalid", code: "INVALID_TASK" });
	});
});

describe("sync entry through the real task wrapper (same session, no fork)", () => {
	for (const role of Object.keys(ROLE_MODES)) {
		test(`${role}: enters sync in-session with no ledger entry, no launch, and a role projection`, async () => {
			const { engine, taskTool, nativeCalls, makeCtx } = makeEngine();
			const ctx = makeCtx();
			const res = await taskTool.execute("sync-enter", syncTaskArgs(role), undefined, undefined, ctx);
			expect(res.isError).toBeUndefined();
			expect(res.details.result).toMatchObject({ mode: "sync", role, sameSession: true });
			expect(nativeCalls).toHaveLength(0);

			const station = engine.station(ctx);
			expect(station.scopeId()).toBe("main");
			expect(station.role()).toBe("steward");
			expect(station.stewardMode()).toBe("sync");
			// No async scope was registered or launched for the overlay.
			expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });

			const projection = station.projectionFor(ctx);
			expect(projection.mode).toBe(ROLE_MODES[role]);
			expect(projection.state.stewardMode).toBe("sync");
			expect(projection.state.role).toBe(role);
			expect(projection.state.scope).toBe("main");
			expect(projection.tools).toContain("yield");
			expect(projection.tools).not.toContain("task");
			expect(projection.tools).not.toContain("goal");
			expect(projection.tools).not.toContain("ask");
		});
	}

	test("direct station verdicts: sync-only and async-only keep their existing shapes and launch behavior", () => {
		const launched = [];
		const station = new StewardStation({ host: makeFakeHost(), onLaunchQa: (spec) => launched.push(spec) });
		const syncVerdict = station.beginTask(syncTaskArgs("devops"), {});
		expect(syncVerdict.kind).toBe("sync");
		expect(syncVerdict.result.details.result).toMatchObject({ mode: "sync", role: "devops", sameSession: true });
		expect(launched).toHaveLength(0);
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(station.stewardMode()).toBe("sync");

		const asyncStation = new StewardStation({ host: makeFakeHost(), onLaunchQa: (spec) => launched.push(spec) });
		const asyncVerdict = asyncStation.beginTask(asyncTaskArgs([item("qa", { task: "async work" })]), {});
		expect(asyncVerdict.kind).toBe("async");
		expect(asyncVerdict.result.details.result).toMatchObject({ started: true, scope: asyncVerdict.scopeId, role: "qa", model: "@task" });
		expect(launched).toHaveLength(1);
		expect(asyncStation.workSummary()).toEqual({ runningCount: 1, readyCount: 0 });
	});

	test("mixed batch commits sync and async scopes together before tickets launch", () => {
		const launches = [];
		const station = new StewardStation({
			host: makeFakeHost(),
			onLaunchQa: (spec) => launches.push({
				scopeId: spec.scopeId,
				syncRole: station.syncScopeRole(),
				running: station.workSummary().runningCount,
			}),
		});
		const verdict = station.beginTask(mixedTaskArgs("devops", [item("qa", { name: "one" }), item("side", { name: "two" })]), {}, { callId: "mixed-1" });
		expect(verdict.kind).toBe("mixed");
		expect(verdict.launchSpecs).toHaveLength(2);
		expect(launches).toEqual(verdict.launchSpecs.map((spec) => ({ scopeId: spec.scopeId, syncRole: "devops", running: 2 })));
		expect(verdict.result.details.result).toEqual({
			sync: { role: "devops", sameSession: true, scope: "main" },
			async: verdict.launchSpecs.map((spec) => ({ scope: spec.scopeId, role: spec.role, model: "@task" })),
		});
		for (const spec of verdict.launchSpecs) expect(verdict.result.content[0].text).toContain(spec.scopeId);
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor({}).state).toMatchObject({ stewardMode: "sync", role: "devops", running: 2, ready: 0 });
		expect(station.workSummary()).toEqual({ runningCount: 2, readyCount: 0 });
	});

	test("invalid mixed batch mutates nothing and does not consume ready reports; a later valid call still dispatches", () => {
		const launched = [];
		const station = new StewardStation({ host: makeFakeHost(), onLaunchQa: (spec) => launched.push(spec) });
		const first = station.beginTask(asyncTaskArgs([item("qa", { name: "first" })]), {});
		expect(first.kind).toBe("async");
		station.settleQaResult(first.scopeId, { report: "FIRST_REPORT" });
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 1 });

		const invalid = station.beginTask(mixedTaskArgs("devops", [item("custom-x")]), {}, { callId: "bad-mixed" });
		expect(invalid.kind).toBe("error");
		expect(invalid.result.isError).toBe(true);
		expect(station.stewardMode()).toBe("dispatch");
		expect(station.syncScopeRole()).toBeNull();
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 1 });
		expect(launched).toHaveLength(1);

		const next = station.beginTask(asyncTaskArgs([item("devops", { name: "next" })]), {}, { callId: "next-task" });
		expect(next.kind).toBe("async");
		expect(launched).toHaveLength(2);
		expect(station.workSummary()).toEqual({ runningCount: 1, readyCount: 1 });
		expect(station.peekReadyReportText()).toContain("FIRST_REPORT");
		expect(station.drainReadyReports()).toContain("FIRST_REPORT");
		expect(station.workSummary()).toEqual({ runningCount: 1, readyCount: 0 });
	});

	test("invalid calls through the wrapper mutate nothing (atomic)", async () => {
		const { engine, taskTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		for (const args of [
			{ context: "c", async: [item("qa"), item("custom-x")] },
			{ context: "c", mode: "sync", sync: item("qa") },
			{ context: "c", sync: item("custom-x") },
			{ context: "c" },
		]) {
			const res = await taskTool.execute("sync-bad", args, undefined, undefined, ctx);
			expect(res.isError).toBe(true);
			expect(res.details.code).toBe("INVALID_TASK");
		}
		const station = engine.station(ctx);
		expect(station.stewardMode()).toBe("native");
		expect(station.syncScopeRole()).toBeNull();
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(nativeCalls).toHaveLength(0);
	});

	test("nested task dispatch is refused while sync is open; entering a second sync is refused too", async () => {
		const { engine, taskTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		const entered = await taskTool.execute("sync-in", syncTaskArgs("qa"), undefined, undefined, ctx);
		expect(entered.isError).toBeUndefined();
		const station = engine.station(ctx);
		expect(station.stewardMode()).toBe("sync");

		for (const args of [
			syncTaskArgs("devops"),
			asyncTaskArgs([item("devops")]),
			mixedTaskArgs("devops"),
			{ context: "ctx", tasks: [item("devops")] },
			{ context: "ctx", async: [item("custom-x")] },
		]) {
			const refused = await taskTool.execute("sync-nested", args, undefined, undefined, ctx);
			expect(refused.isError).toBe(true);
			expect(refused.details.code).toBe("DISPATCH_OUTSIDE_ONLY");
		}
		expect(nativeCalls).toHaveLength(0);

		// Still in the original sync overlay, nothing launched.
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(ctx).state.role).toBe("qa");
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
	});

	test("receipt flips from engaged MAIN to the sync role immediately (no stale MAIN receipt is replayed)", () => {
		const station = new StewardStation({ host: makeFakeHost() });
		const ctx = { messages: [] };
		// A fresh native station emits no MAIN receipt; engage it first with a
		// real async dispatch, then enter sync from that MAIN state.
		expect(station.prepareReceipt(ctx, null, [])?.content?.[0]?.text ?? "").not.toContain("mode: MAIN");
		const asyncVerdict = station.beginTask(asyncTaskArgs([item("qa", { task: "async first" })]), ctx);
		expect(asyncVerdict.kind).toBe("async");
		const before = station.prepareReceipt(ctx, null, []);
		expect(before.content[0].text).toContain("mode: MAIN");

		const syncVerdict = station.beginTask(syncTaskArgs("scout"), ctx);
		expect(syncVerdict.kind).toBe("sync");
		const during = station.prepareReceipt(ctx, null, []);
		expect(during.content[0].text).toContain("mode: INVESTIGATE");
		expect(during.content[0].text).toContain("stewardMode: sync");
		expect(during.content[0].text).not.toContain("mode: MAIN");
		expect(during.content[0].text).toContain("> delete tool.task");
		expect(during.content[0].text).toContain('> eval("({ tool: Object.keys(tool), ...state })")');
	});

	test("sync projection keeps host tools but drops task/goal/ask; scout sync writes stay restricted", () => {
		const projection = projectCapabilities({
			stewardMode: "sync",
			workerRole: "scout",
			scopeId: "main",
			hostToolNames: ["read", "write", "bash", "ask", "goal", "task", "yield"],
		});
		expect(projection.mode).toBe("INVESTIGATE");
		expect(projection.state).toMatchObject({ stewardMode: "sync", role: "scout", scope: "main" });
		expect(projection.tools).toContain("yield");
		expect(projection.tools).toContain("read");
		for (const denied of ["task", "goal", "ask"]) expect(projection.tools).not.toContain(denied);

		// Optimistic policy: sync scout writes are warned about, not silently allowed.
		const writePolicy = stewardToolPolicy("write", {}, "sync", "INVESTIGATE");
		expect(writePolicy?.warning).toBeTruthy();
		// Sync devops has no main-dispatch write warning.
		expect(stewardToolPolicy("write", {}, "sync", "DEVOPS")).toBeNull();
	});
});

describe("sync exit through yield (local, same session, non-terminal)", () => {
	test("main session: valid yield returns to MAIN in-session, forwards nothing native, and stays non-terminal", async () => {
		const { engine, taskTool, yieldTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		await taskTool.execute("sync-in", syncTaskArgs("devops"), undefined, undefined, ctx);
		const station = engine.station(ctx);
		expect(station.stewardMode()).toBe("sync");

		// Seed a genuinely visible read call so relax aligns with real content
		// instead of succeeding vacuously against an empty transcript.
		ctx.messages = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "sync-read", name: "read", arguments: { path: "src/a.mjs" } }],
			},
			{
				role: "toolResult",
				toolCallId: "sync-read",
				toolName: "read",
				content: [{ type: "text", text: "READ_RAW_SHOULD_RELAX" }],
				timestamp: 1,
			},
		];
		const out = await yieldTool.execute("sync-out", validYield({ relax: "1. read, none" }), undefined, undefined, ctx);
		expect(out.isError).toBeUndefined();
		expect(out.details.status).toBe("success");
		expect(out.details.type).toEqual(["herd-sync"]);
		expect(out.details.complete).not.toBe(true);
		expect(out.details.stopLoop).not.toBe(true);
		expect(out.details.result).toMatchObject({ sameSession: true, exitedScope: true, matched: 1, visibleCalls: 1 });
		expect(out.details.result.counts).toMatchObject({ none: 1 });
		expect(station.relaxRulesSnapshot()["sync-read"]).toEqual(noneRule());
		const afterRelax = station.onContext(ctx.messages, ctx).messages;
		expect(JSON.stringify(afterRelax)).not.toContain("sync-read");
		expect(JSON.stringify(afterRelax)).not.toContain("READ_RAW_SHOULD_RELAX");
		// Sync exit never forwards to native yield (which would end the loop).
		expect(nativeCalls).toHaveLength(0);

		expect(station.stewardMode()).toBe("dispatch");
		expect(station.projectionFor(ctx).mode).toBe("MAIN");
		expect(station.isTurnTerminated()).toBe(false);
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
	});

	test("worker session: every task shape is refused with no side effects; a real worker yield still terminates", async () => {
		const { engine, taskTool, nativeCalls } = makeEngine();
		const worker = new WorkerStation({
			scopeId: "qa-no-dispatch",
			workerRole: "qa",
			host: makeFakeHost(),
		});
		engine.registerWorker("qa-no-dispatch", worker);
		const ctx = {
			agent: { id: "qa-no-dispatch" },
			sessionManager: { id: "worker-session" },
			messages: [],
			invokeTool: async (params, opts) => {
				nativeCalls.push({ params, opts });
				return { content: [{ type: "text", text: "native-ok" }], details: { accepted: true } };
			},
		};
		expect(engine.station(ctx)).toBe(worker);

		// Only the root outer session may dispatch. New sync/async/mixed
		// shapes, custom agents, and every legacy shape are refused.
		const shapes = [
			["sync-only", syncTaskArgs("devops")],
			["async-only", asyncTaskArgs([item("devops")])],
			["mixed", mixedTaskArgs("devops")],
			["custom-async", { context: "ctx", async: [item("custom-x")] }],
			["old-tasks", { context: "ctx", tasks: [item("devops")] }],
			["old-mode", { context: "ctx", mode: "sync", sync: item("devops") }],
			["flat", item("devops")],
			["role-field", { context: "ctx", sync: { role: "devops", task: "nested", solutionSpace: "narrow" } }],
		];
		for (const [label, args] of shapes) {
			const res = await taskTool.execute(`w-refuse-${label}`, args, undefined, undefined, ctx);
			expect(res.isError, label).toBe(true);
			expect(res.details.code, label).toBe("DISPATCH_OUTSIDE_ONLY");
		}

		// Direct station entry refuses sync too, without opening any scope.
		const direct = worker.beginTask(syncTaskArgs("devops"), ctx);
		expect(direct.kind).toBe("error");
		expect(direct.result.isError).toBe(true);

		// Zero side effects: nothing launched, nothing forwarded natively,
		// no ledger entry, and the worker itself is untouched.
		expect(nativeCalls).toHaveLength(0);
		expect(worker.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(worker.hasDelivered()).toBe(false);
		expect(worker.isTurnTerminated()).toBe(false);
		expect(worker.stewardMode()).toBe("worker");
		expect(worker.projectionFor(ctx).mode).toBe("QA");

		// A real worker yield afterwards still terminates the worker scope.
		const nativeYieldCalls = [];
		const terminal = await executeControlTicket(worker, "yield", validYield(), {
			callId: "w-real-yield",
			ctx,
			invokeNative: async (params) => {
				nativeYieldCalls.push(params);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		});
		expect(terminal.details.stopLoop).toBe(true);
		expect(worker.hasDelivered()).toBe(true);
		expect(nativeYieldCalls).toHaveLength(1);
	});

	test("invalid relax or missing fields never exit sync", async () => {
		const { engine, taskTool, yieldTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		await taskTool.execute("sync-in", syncTaskArgs("qa"), undefined, undefined, ctx);
		const station = engine.station(ctx);

		for (const bad of [
			{ data: {}, error: null, key: "k", relax: "not a numbered list" },
			{ data: {}, error: null, key: "k", relax: "1. read, none" },
			{ data: {}, error: null, relax: "1. read, compact 0.9 most important here" },
			{ relax: "1. read, compact 0.9 most important here" },
		]) {
			const res = await yieldTool.execute("sync-bad-yield", bad, undefined, undefined, ctx);
			expect(res.isError).toBe(true);
			expect(station.stewardMode()).toBe("sync");
			expect(station.projectionFor(ctx).state.role).toBe("qa");
		}
		expect(nativeCalls).toHaveLength(0);

		// A well-formed yield still exits cleanly afterwards.
		const good = await yieldTool.execute("sync-good-yield", validYield(), undefined, undefined, ctx);
		expect(good.isError).toBeUndefined();
		expect(station.stewardMode()).toBe("dispatch");
	});

	test("sync remains open across steer, compaction, and user input", async () => {
		const { engine, taskTool, makeCtx } = makeEngine();
		const ctx = makeCtx();
		await taskTool.execute("sync-in", syncTaskArgs("scout"), undefined, undefined, ctx);
		const station = engine.station(ctx);

		// User steering arrives as a normal context/input turn: role persists.
		station.onContext([{ role: "user", content: [{ type: "text", text: "steer: focus on auth" }] }], ctx);
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(ctx).state.role).toBe("scout");

		// Compaction must not silently drop the overlay.
		station.onSessionCompact(ctx);
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(ctx).mode).toBe("INVESTIGATE");
	});

	test("abort and session switch clear the sync overlay", async () => {
		const { engine, taskTool, makeCtx } = makeEngine();
		const ctx = makeCtx();
		await taskTool.execute("sync-in", syncTaskArgs("qa"), undefined, undefined, ctx);
		const station = engine.station(ctx);
		expect(station.stewardMode()).toBe("sync");

		station.onUserAbort(ctx, { reason: "interrupted" });
		expect(station.stewardMode()).not.toBe("sync");

		// Re-enter, then switch sessions: overlay must not leak across sessions.
		const again = await taskTool.execute("sync-in-2", syncTaskArgs("devops"), undefined, undefined, ctx);
		expect(again.isError).toBeUndefined();
		expect(station.stewardMode()).toBe("sync");
		station.onSessionSwitch({ reason: "switch" }, ctx);
		expect(station.stewardMode()).not.toBe("sync");
	});

	test("goal completion is refused inside sync (no completion, no park)", async () => {
		const { engine, taskTool, makeCtx } = makeEngine();
		const ctx = makeCtx();
		const station = engine.station(ctx);
		station.onOfficialGoalUpdated({ id: "g-sync", status: "active" }, { enabled: true, goal: { status: "active", id: "g-sync" } });
		await taskTool.execute("sync-in", syncTaskArgs("devops"), undefined, undefined, ctx);
		expect(station.stewardMode()).toBe("sync");

		const gate = station.checkGoalToolCall("complete", ctx);
		expect(gate.allowed).toBe(false);
		expect(gate.park).not.toBe(true);
		// Still in sync afterwards; the goal was not completed by the gate.
		expect(station.stewardMode()).toBe("sync");
	});
});
