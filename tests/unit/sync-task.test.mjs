// Behavior contract for the clean-break `task({ context, sync, async })`
// protocol: `sync` is one required foreground item in the current session; each
// `async[]` item runs in its own session. Both may be combined in one atomic
// call. Only MAIN may dispatch—workers and an open sync role refuse every
// shape before classification, draining, launching, or native forwarding.

import { describe, expect, test } from "bun:test";
import { classifyTaskCall } from "../../src/core/domain/task-dispatch.mjs";
import { createFlightState, decideStop } from "../../src/core/domain/flight.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { blockFeedback } from "../../src/core/results.mjs";
import { stewardToolPolicy } from "../../src/core/domain/tool-policy.mjs";
import { executeControlTicket, stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { wireExtension } from "../../src/host/wiring.mjs";
import { makeFakeHost, makeEngine } from "../helpers/engine-harness.mjs";


const ROLE_MODES = Object.freeze({
	scout: "INVESTIGATE",
	qa: "QA",
	devops: "DEVOPS",
	side: "SIDE",
});

function item(agent, extra = {}) {
	return { agent, task: `do ${agent} work`, solutionSpace: "narrow", ...extra };
}

function syncTaskArgs(role, extra = {}) {
	return {
		context: "shared background",
		sync: { agent: role, name: "inline", task: `do ${role} work inline`, solutionSpace: "narrow" },
		async: [],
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
	return { data: { outcome: "done" }, error: null, ...extra };
}

// Non-terminal sync exits are asserted from their exact details fields here;
// host-loop behavior (no abort on afterToolCall) is covered through the
// shared host harness in goal-background-suppression.test.mjs.

describe("task classification ({ context, sync, async })", () => {
	test("schema has only context plus required sync and required async, with no mode/tasks fields", () => {
		const params = stewardControlSpecs.task.parameters;
		expect(params.required).toEqual(["context", "sync", "async"]);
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

	test("sync-only, sync with empty async[], and mixed sync+async classify; async-only is invalid", () => {
		const emptyAsync = classifyTaskCall(syncTaskArgs("qa", { async: [] }));
		expect(emptyAsync.kind).toBe("herd");
		expect(emptyAsync.sync.role).toBe("qa");
		expect(emptyAsync.async).toEqual([]);

		const mixed = classifyTaskCall(mixedTaskArgs("devops", [item("qa"), item("side")]));
		expect(mixed.kind).toBe("herd");
		expect(mixed.sync).toEqual({ role: "devops", task: "shared background\n\nforeground work", name: "front" });
		expect(mixed.async.map((entry) => entry.role)).toEqual(["qa", "side"]);

		// Blank shared context is allowed and adds no separator.
		const blank = classifyTaskCall({ context: "  ", sync: item("qa"), async: [] });
		expect(blank.sync.task).toBe("do qa work");
		// Blank solutionSpace is allowed; only its presence/string type is required.
		expect(classifyTaskCall({ context: "", sync: { agent: "qa", task: "t", solutionSpace: "" }, async: [] }).kind).toBe("herd");
		// Missing async is rejected.
		expect(classifyTaskCall({ context: "", sync: { agent: "qa", task: "t", solutionSpace: "" } })).toMatchObject({
			kind: "invalid",
			code: "INVALID_TASK",
		});
		// Pure-async dispatch without the required foreground sync item is rejected.
		expect(classifyTaskCall(asyncTaskArgs([item("scout"), item("qa")]))).toMatchObject({
			kind: "invalid",
			code: "INVALID_TASK",
		});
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
		["async-only missing sync", { context: "c", async: [item("qa")] }],
		["non-string context", { context: 3, sync: item("qa") }],
		["unknown top-level field", { context: "c", sync: item("qa"), extra: true }],
		["old tasks field", { context: "c", tasks: [item("qa")] }],
		["old top-level mode", { context: "c", mode: "sync", sync: item("qa") }],
		["old item mode", { context: "c", sync: item("qa", { mode: "sync" }) }],
		["flat item at top level", item("qa")],
		["role instead of agent", { context: "c", sync: { role: "qa", task: "t", solutionSpace: "narrow" } }],
		["custom sync agent", { context: "c", sync: item("custom-x") }],
		["custom async agent", { context: "c", sync: item("devops"), async: [item("custom-x")] }],
		["banned built-in agent", { context: "c", sync: item("devops"), async: [item("reviewer")] }],
		["sync is null", { context: "c", sync: null }],
		["sync is an array", { context: "c", sync: [item("qa")] }],
		["async is not an array", { context: "c", sync: item("devops"), async: item("qa") }],
		["async is null", { context: "c", sync: item("devops"), async: null }],
		["missing sync with empty async", { context: "c", async: [] }],
		["missing agent", { context: "c", sync: { task: "t", solutionSpace: "narrow" } }],
		["missing solutionSpace", { context: "c", sync: { agent: "qa", task: "t" } }],
		["non-string solutionSpace", { context: "c", sync: { agent: "qa", task: "t", solutionSpace: 3 } }],
		["empty task", { context: "c", sync: { agent: "qa", task: "  ", solutionSpace: "narrow" } }],
		["non-string name", { context: "c", sync: item("qa", { name: 3 }) }],
		["unknown item field", { context: "c", sync: item("devops"), async: [item("qa", { extra: 1 })] }],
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
			{ context: "c", sync: item("qa"), async: [item("devops", { thinking: "high" })] },
		]) {
			expect(classifyTaskCall(args)).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });
		}
	});

	test("model overrides take precedence over unknown fields at any depth", () => {
		expect(classifyTaskCall({
			context: "c",
			extra: true,
			sync: item("devops"),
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
			{ context: "c", sync: item("qa"), async: undefined },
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

		const mixedStation = new StewardStation({ host: makeFakeHost(), onLaunchQa: (spec) => launched.push(spec) });
		const mixedVerdict = mixedStation.beginTask(mixedTaskArgs("devops", [item("qa", { task: "async work" })]), {});
		expect(mixedVerdict.kind).toBe("mixed");
		expect(mixedVerdict.result.details.result).toEqual({
			sync: { role: "devops", sameSession: true, scope: "main" },
			async: [{ scope: mixedVerdict.scopeId, role: "qa", model: "@task" }],
		});
		expect(launched).toHaveLength(1);
		expect(mixedStation.workSummary()).toEqual({ runningCount: 1, readyCount: 0 });
		expect(mixedStation.stewardMode()).toBe("sync");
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
		const first = station.beginTask(mixedTaskArgs("devops", [item("qa", { name: "first" })]), {});
		expect(first.kind).toBe("mixed");
		expect(station.stewardMode()).toBe("sync");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		station.settleQaResult(first.scopeId, { report: "FIRST_REPORT" });
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 1 });

		const invalid = station.beginTask(mixedTaskArgs("devops", [item("custom-x")]), {}, { callId: "bad-mixed" });
		expect(invalid.kind).toBe("error");
		expect(invalid.result.isError).toBe(true);
		expect(station.stewardMode()).toBe("dispatch");
		expect(station.syncScopeRole()).toBeNull();
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 1 });
		expect(launched).toHaveLength(1);

		const next = station.beginTask(mixedTaskArgs("devops", [item("devops", { name: "next" })]), {}, { callId: "next-task" });
		expect(next.kind).toBe("mixed");
		expect(station.stewardMode()).toBe("sync");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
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
			{ context: "c", async: [item("qa")] },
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
		// mixed dispatch and exit sync, then enter sync from that MAIN state.
		expect(station.prepareReceipt(ctx, null, [])?.content?.[0]?.text ?? "").not.toContain("mode: MAIN");
		const mixedVerdict = station.beginTask(mixedTaskArgs("qa", [item("qa", { task: "async first" })]), ctx);
		expect(mixedVerdict.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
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

		const out = await yieldTool.execute("sync-out", validYield(), undefined, undefined, ctx);
		expect(out.isError).toBeUndefined();
		expect(out.details.status).toBe("success");
		expect(out.details.type).toEqual(["herd-sync"]);
		expect(out.details.complete).not.toBe(true);
		expect(out.details.stopLoop).not.toBe(true);
		expect(out.details.result).toEqual({
			sameSession: true,
			exitedScope: true,
			role: "devops",
			scope: "main",
		});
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
				return { content: [{ type: "text", text: "ok" }], details: { status: "success", data: params.data } };
			},
		});
		expect(terminal.details.status).toBe("success");
		expect(terminal.details.data).toEqual(validYield().data);
		expect(worker.hasDelivered()).toBe(true);
		expect(nativeYieldCalls).toHaveLength(1);
	});

	test("invalid yield input is rejected with INVALID_YIELD and never exits sync", async () => {
		const { engine, taskTool, yieldTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		await taskTool.execute("sync-in", syncTaskArgs("qa"), undefined, undefined, ctx);
		const station = engine.station(ctx);

		for (const bad of [
			{ error: 42 },
			{ error: ["not", "a", "string"] },
			"not an object",
			[{ data: {} }],
		]) {
			const res = await yieldTool.execute("sync-bad-yield", bad, undefined, undefined, ctx);
			expect(res.isError).toBe(true);
			expect(res.details.code).toBe("INVALID_YIELD");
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

		const beforeCompact = station.prepareReceipt(ctx, null, []);
		expect(beforeCompact.content[0].text).not.toContain("Compaction reminder");

		// Compaction must not silently drop the overlay; the next receipt explicitly
		// reminds the LLM that it is still inside the sync scope and restates the goal.
		station.onSessionCompact(ctx);
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(ctx).mode).toBe("INVESTIGATE");
		const compacted = station.prepareReceipt(ctx, beforeCompact, []);
		const text = compacted.content[0].text;
		expect(text).toContain("Compaction reminder");
		expect(text).toContain("INSIDE sync Scout");
		expect(text).toContain("role: scout");
		expect(text).toContain("scope: main");
		expect(text).toContain("not MAIN");
		expect(text).toContain("Current scope goal:");
		expect(text).toContain("shared background\n\ndo scout work inline");
		expect(text).toContain("yield({ data } | { error })");

		// The reminder is one-shot; the identical receipt is reused on the next turn.
		expect(station.prepareReceipt(ctx, compacted, [])).toBe(compacted);
	});

	test("compaction reminder is scoped to an open sync task and clears when sync exits or is closed", async () => {
		const { engine, taskTool, makeCtx } = makeEngine();
		const ctx = makeCtx();
		await taskTool.execute("sync-in", syncTaskArgs("devops"), undefined, undefined, ctx);
		const station = engine.station(ctx);

		station.onSessionCompact(ctx);
		const compacted = station.prepareReceipt(ctx, null, []);
		expect(compacted.content[0].text).toContain("INSIDE sync DevOps");
		expect(compacted.content[0].text).toContain("shared background\n\ndo devops work inline");

		const exited = station.commitYield({ data: { done: true } });
		expect(exited.exitedScope).toBe(true);
		station.onSessionCompact(ctx);
		const afterExit = station.prepareReceipt(ctx, null, []);
		expect(afterExit.content[0].text).toContain("mode: MAIN");
		expect(afterExit.content[0].text).not.toContain("Compaction reminder");

		// Compaction with no open sync task never emits a sync reminder.
		const clean = new StewardStation({ host: makeFakeHost() });
		clean.onOfficialGoalUpdated({ id: "g-clean", status: "active" }, { enabled: true });
		clean.onSessionCompact(ctx);
		const cleanReceipt = clean.prepareReceipt(ctx, null, []);
		expect(cleanReceipt.content[0].text).toContain("mode: MAIN");
		expect(cleanReceipt.content[0].text).not.toContain("Compaction reminder");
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

describe("sync scope stop guard (blocking session_stop + sole-wait continuation)", () => {
	test("decideStop blocks idle sync regardless of goal mode, preserves wake/drain/outside-sync rules", () => {
		const disp = createFlightState();
		const rows = [
			{ input: { sync: true, goalActive: false }, action: "block" },
			{ input: { sync: true, goalActive: true }, action: "block" },
			{ input: { sync: true, goalActive: false, runningCount: 1 }, action: "park" },
			{ input: { sync: true, goalActive: true, hostAwaitingAsyncWork: true }, action: "await-host" },
			{ input: { sync: true, goalActive: false, readyCount: 1 }, action: "drain" },
			{ input: { sync: false, goalActive: false }, action: "stop" },
			{ input: { sync: false, goalActive: true }, action: "nudge" },
		];
		for (const row of rows) {
			const res = decideStop(disp, row.input);
			expect(res.action, JSON.stringify(row.input)).toBe(row.action);
			if (row.action === "block") {
				expect(res.reason).toContain("yield");
			}
		}
		expect(blockFeedback("")).toBeUndefined();
		expect(blockFeedback("stay in sync")).toEqual({ decision: "block", reason: "stay in sync" });
	});

	test("onSessionStop blocks repeatedly inside sync (goal on/off), respects abort/error/wake, and allows stopping outside sync", async () => {
		const { engine, taskTool, yieldTool, makeCtx } = makeEngine();
		const ctx = makeCtx();
		const station = engine.station(ctx);

		// Outside sync without Goal -> allowed to stop.
		expect(station.onSessionStop(ctx, { officialGoalActive: false })).toBeUndefined();

		await taskTool.execute("sync-stop-1", syncTaskArgs("devops"), undefined, undefined, ctx);
		expect(station.stewardMode()).toBe("sync");

		// Inside sync without Goal -> explicit blocking refusal every time (beyond advisory cap of 8).
		for (let i = 0; i < 10; i += 1) {
			const res = station.onSessionStop(ctx, { officialGoalActive: false, reason: "stop" });
			expect(res?.decision, `attempt ${i}`).toBe("block");
			expect(typeof res?.reason, `attempt ${i}`).toBe("string");
			expect(res?.continue, `attempt ${i}`).toBeUndefined();
		}

		// Inside sync WITH Goal -> still blocks with sync refusal.
		const withGoal = station.onSessionStop(ctx, { officialGoalActive: true, reason: "stop" });
		expect(withGoal?.decision).toBe("block");
		expect(withGoal?.reason).toContain("yield");

		// Host wake source armed -> allowed to park so host wake resumes sync.
		expect(station.onSessionStop(ctx, { officialGoalActive: false, hostAwaitingAsyncWork: true })).toBeUndefined();

		// Operator abort / error -> always allowed to stop.
		expect(station.onSessionStop(ctx, { signal: { aborted: true } })).toBeUndefined();
		expect(station.onSessionStop(ctx, { reason: "aborted" })).toBeUndefined();
		expect(station.onSessionStop(ctx, { reason: "error" })).toBeUndefined();

		// After exiting sync via yield: no Goal -> allowed to stop.
		station.syncOfficialGoalState(null, false);
		station.goalFinished = true;
		await yieldTool.execute("sync-stop-exit", { data: { ok: true } }, undefined, undefined, ctx);
		expect(station.stewardMode()).not.toBe("sync");
		expect(station.onSessionStop(ctx, { officialGoalActive: false })).toBeUndefined();

		// Outside sync WITH Goal -> preserves advisory Goal nudge.
		station.syncOfficialGoalState("active", true);
		const goalNudge = station.onSessionStop(ctx, { officialGoalActive: true });
		expect(goalNudge?.continue).toBe(true);
		expect(goalNudge?.decision).toBeUndefined();
	});

	test("sole wait inside sync steers hidden continuation via wireExtension regardless of Goal mode", async () => {
		const hooks = new Map();
		const tools = new Map();
		const sentMessages = [];
		const sentUsers = [];
		const manager = {
			getSessionId: () => "sync-wire-sess",
			getCwd: () => "/tmp/herd-sync-stop",
			getBranch: () => [],
			getHeader: () => ({ id: "sync-wire-sess" }),
			appendCustomEntry: () => {},
		};
		const session = {
			sessionManager: manager,
			cwd: "/tmp/herd-sync-stop",
			wakeSources: undefined,
			getAgentId: () => "Main",
			getEnabledToolNames: () => [],
			agent: { id: "Main", kind: "main", depth: 0, state: { messages: [], tools: [] }, abort() {} },
		};
		const ctx = { session, sessionManager: manager, agent: session.agent };
		const pi = {
			on: (name, fn) => hooks.set(name, fn),
			registerTool: (tool) => tools.set(tool.name, tool),
			registerCommand: () => {},
			sendMessage: (message, options) => {
				sentMessages.push({ message, options });
				return Promise.resolve();
			},
			sendUserMessage: (text, options) => {
				sentUsers.push({ text, options });
				return Promise.resolve();
			},
		};

		const engine = wireExtension(pi);
		const station = engine.station(ctx);
		await tools.get("task").execute("t-sync-wire", syncTaskArgs("qa"), undefined, undefined, ctx);
		expect(station.stewardMode()).toBe("sync");
		expect(station.isGoalActiveForParking()).toBe(false);

		// Simulate sole wait bypassing session_stop and landing on agent_end without Goal mode.
		station.noteSoleWait();
		await hooks.get("agent_end")({ messages: [] }, ctx);
		expect(sentMessages).toHaveLength(1);
		expect(sentMessages[0].message).toMatchObject({
			customType: "herdchestra-sync-continuation",
			display: false,
		});
		expect(sentMessages[0].message.content).toContain("yield");
		expect(sentMessages[0].options).toEqual({ deliverAs: "nextTurn", triggerTurn: true });
		expect(sentUsers).toHaveLength(0);

		// With wake source present, sole wait parks without steering.
		session.wakeSources = { jobs: ["bash-1"], agents: [], queued: false };
		station.noteSoleWait();
		await hooks.get("agent_end")({ messages: [] }, ctx);
		expect(sentMessages).toHaveLength(1);
		session.wakeSources = undefined;

		// session_stop hook returns blocking refusal while sync is open (no Goal).
		const stopRes = await hooks.get("session_stop")({ last_assistant_message: { stopReason: "stop" } }, ctx);
		expect(stopRes?.decision).toBe("block");
		expect(stopRes?.reason).toContain("yield");

		// After yield exits sync, session_stop allows stopping cleanly.
		await tools.get("yield").execute("y-wire", { data: { done: true } }, undefined, undefined, ctx);
		const afterStop = await hooks.get("session_stop")({ last_assistant_message: { stopReason: "stop" } }, ctx);
		expect(afterStop).toBeUndefined();
		station.noteSoleWait();
		await hooks.get("agent_end")({ messages: [] }, ctx);
		expect(sentMessages).toHaveLength(1);
	});
});
