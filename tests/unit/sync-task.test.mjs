// Behavior contract for same-session `sync` tasks (task mode defaults to
// async; a single built-in item with mode "sync" continues in the current
// session under a role overlay and exits with a local, non-terminal yield).
//
// Only the root outer session may dispatch: workers refuse every task shape
// (sync, async, custom-native; batch and flat) with no side effects, and an
// open sync scope refuses nested dispatch too.
//
// Driven through the real `task`/`yield` wrappers (engine tools and the
// control ticket) plus direct Station entry points where the verdict shape
// itself is the contract. Legacy `todo`/`break` shapes are not used here.

import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/core/engine.mjs";
import { classifyTaskCall, isHerdTaskArgs } from "../../src/core/domain/task-dispatch.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { stewardToolPolicy } from "../../src/core/domain/tool-policy.mjs";
import { executeControlTicket, stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";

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

function syncTaskArgs(role, extra = {}) {
	return {
		context: "shared background",
		tasks: [{ agent: role, name: "inline", task: `do ${role} work inline`, solutionSpace: "narrow" }],
		mode: "sync",
		...extra,
	};
}

function validYield(extra = {}) {
	return { data: { outcome: "done" }, error: null, key: "sync-1", relax: "1. read, FULL", ...extra };
}

// Non-terminal sync exits are asserted from their exact details fields here;
// host-loop behavior (no abort on afterToolCall) is covered through the
// shared host harness in goal-background-suppression.test.mjs.

describe("sync task classification (mode resolution & atomic rejection)", () => {
	test("schema exposes optional top-level and per-item `mode` without making it required", () => {
		const params = stewardControlSpecs.task.parameters;
		expect(params.required).toEqual(["context", "tasks"]);
		expect(params.properties.mode.enum).toEqual(["async", "sync"]);
		const itemProps = params.properties.tasks.items.properties;
		expect(itemProps.mode.enum).toEqual(["async", "sync"]);
		expect(params.properties.tasks.items.required).not.toContain("mode");
		expect(stewardControlSpecs.task.description).toContain("sync");
		expect(stewardControlSpecs.yield.description).toContain("sync");
	});

	test("top-level, per-item, and flat sync each classify as one sync item with shared context applied", () => {
		for (const role of Object.keys(ROLE_MODES)) {
			const top = classifyTaskCall(syncTaskArgs(role));
			expect(top.kind).toBe("sync");
			expect(top.item).toEqual({ role, task: "shared background\n\ndo " + role + " work inline", name: "inline" });
			expect(isHerdTaskArgs(syncTaskArgs(role))).toBe(true);

			const perItem = classifyTaskCall({
				context: "ctx",
				tasks: [{ agent: role, task: "inline work", solutionSpace: "narrow", mode: "sync" }],
			});
			expect(perItem.kind).toBe("sync");
			expect(perItem.item.role).toBe(role);
			expect(perItem.item.task).toContain("inline work");

			const flat = classifyTaskCall({ agent: role, task: "flat inline", solutionSpace: "narrow", mode: "sync" });
			expect(flat.kind).toBe("sync");
			expect(flat.item).toEqual({ role, task: "flat inline", name: null });
		}
	});

	test("agreeing top-level and item modes are accepted; defaults stay async herd/native", () => {
		const agree = classifyTaskCall({
			mode: "sync",
			tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow", mode: "sync" }],
		});
		expect(agree.kind).toBe("sync");

		const noMode = classifyTaskCall({
			context: "ctx",
			tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow" }],
		});
		expect(noMode.kind).toBe("herd");
		expect(noMode.items).toHaveLength(1);

		const explicitAsync = classifyTaskCall({
			mode: "async",
			tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow", mode: "async" }],
		});
		expect(explicitAsync.kind).toBe("herd");

		// Custom agents stay native and never see the herd-only `mode` field.
		const custom = classifyTaskCall({
			mode: "async",
			tasks: [{ agent: "my-custom-agent", task: "run", solutionSpace: "narrow" }],
		});
		expect(custom.kind).toBe("native");
		expect(Object.hasOwn(custom.nativeArgs, "mode")).toBe(false);
		expect(isHerdTaskArgs({ tasks: [{ agent: "my-custom-agent", task: "run", solutionSpace: "narrow" }] })).toBe(false);
	});

	test("frozen item-only async custom mode is stripped only in copies (source and forwarding stay mode-free)", async () => {
		const source = Object.freeze({
			context: "frozen context",
			tasks: Object.freeze([
				Object.freeze({ agent: "custom-x", mode: "async", task: "run frozen custom", solutionSpace: "narrow" }),
			]),
		});
		const before = JSON.stringify(source);

		const classified = classifyTaskCall(source);
		expect(classified.kind).toBe("native");
		expect(classified.nativeArgs).not.toBe(source);
		expect(classified.nativeArgs.tasks).not.toBe(source.tasks);
		expect(classified.nativeArgs.tasks[0]).not.toBe(source.tasks[0]);
		expect(Object.hasOwn(classified.nativeArgs, "mode")).toBe(false);
		expect(Object.hasOwn(classified.nativeArgs.tasks[0], "mode")).toBe(false);
		expect(JSON.stringify(classified.nativeArgs)).not.toContain('"mode"');
		expect(JSON.stringify(source)).toBe(before);
		expect(source.tasks[0].mode).toBe("async");

		const { taskTool, nativeCalls, makeCtx } = makeEngine();
		const forwarded = await taskTool.execute("frozen-custom", source, undefined, undefined, makeCtx());
		expect(forwarded.isError).toBeUndefined();
		expect(nativeCalls).toHaveLength(1);
		expect(nativeCalls[0].params).toEqual(classified.nativeArgs);
		expect(JSON.stringify(nativeCalls[0].params)).not.toContain('"mode"');
		expect(JSON.stringify(source)).toBe(before);
	});

	test("mixed native+herd batches forward only the custom native task and never rewrite source (both orders, no mode and item-only mode)", async () => {
		const cases = [
			{ label: "native-first / no mode", nativeFirst: true, itemMode: false },
			{ label: "herd-first / no mode", nativeFirst: false, itemMode: false },
			{ label: "native-first / item-only mode", nativeFirst: true, itemMode: true },
			{ label: "herd-first / item-only mode", nativeFirst: false, itemMode: true },
		];
		for (const { label, nativeFirst, itemMode } of cases) {
			const custom = Object.freeze({
				agent: "custom-x",
				task: "native custom work",
				solutionSpace: "narrow",
				...(itemMode ? { mode: "async" } : {}),
			});
			const herd = Object.freeze({
				agent: "qa",
				name: "inline",
				task: "herd work",
				solutionSpace: "narrow",
			});
			const source = Object.freeze({
				context: "mixed ctx",
				tasks: Object.freeze(nativeFirst ? [custom, herd] : [herd, custom]),
			});
			const before = JSON.stringify(source);

			const classified = classifyTaskCall(source);
			expect(classified.kind, label).toBe("herd");
			expect(classified.items, label).toEqual([
				{ role: "qa", task: "mixed ctx\n\nherd work", name: "inline" },
			]);
			expect(classified.nativeArgs?.tasks, label).toHaveLength(1);
			expect(classified.nativeArgs.tasks[0], label).toMatchObject({
				agent: "custom-x",
				task: "native custom work",
				solutionSpace: "narrow",
			});
			expect(JSON.stringify(classified.nativeArgs), label).not.toContain('"mode"');
			if (itemMode) {
				expect(classified.nativeArgs.tasks[0], label).not.toBe(custom);
			} else {
				expect(classified.nativeArgs.tasks[0], label).toBe(custom);
			}
			expect(JSON.stringify(source), label).toBe(before);

			const { taskTool, nativeCalls, makeCtx } = makeEngine();
			const forwarded = await taskTool.execute(`mixed-${label}`, source, undefined, undefined, makeCtx());
			expect(forwarded.isError, label).toBeUndefined();
			expect(nativeCalls, label).toHaveLength(1);
			expect(nativeCalls[0].params, label).toEqual(classified.nativeArgs);
			expect(nativeCalls[0].params.tasks, label).toHaveLength(1);
			expect(JSON.stringify(nativeCalls[0].params), label).not.toContain('"mode"');
			expect(JSON.stringify(source), label).toBe(before);
		}
	});

	const invalidCases = [
		["conflicting top sync / item async", { mode: "sync", tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow", mode: "async" }] }],
		["conflicting top async / item sync", { mode: "async", tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow", mode: "sync" }] }],
		["invalid top mode", { mode: "sideways", tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow" }] }],
		["invalid item mode", { tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow", mode: "later" }] }],
		["invalid flat mode", { agent: "qa", task: "t", solutionSpace: "narrow", mode: "eventually" }],
		[
			"sync mixed with an async item",
			{
				tasks: [
					{ agent: "qa", task: "a", solutionSpace: "narrow", mode: "sync" },
					{ agent: "devops", task: "b", solutionSpace: "narrow" },
				],
			},
		],
		[
			"two sync items",
			{
				mode: "sync",
				tasks: [
					{ agent: "qa", task: "a", solutionSpace: "narrow" },
					{ agent: "devops", task: "b", solutionSpace: "narrow" },
				],
			},
		],
		["custom agent with item sync", { tasks: [{ agent: "custom-x", task: "t", solutionSpace: "narrow", mode: "sync" }] }],
		["custom agent with top sync", { mode: "sync", tasks: [{ agent: "custom-x", task: "t", solutionSpace: "narrow" }] }],
		["custom agent flat sync", { agent: "custom-x", task: "t", solutionSpace: "narrow", mode: "sync" }],
		["builtin sync with empty task", { mode: "sync", tasks: [{ agent: "qa", task: "  ", solutionSpace: "narrow" }] }],
	];
	for (const [label, args] of invalidCases) {
		test(`rejects atomically: ${label}`, () => {
			const classified = classifyTaskCall(args);
			expect(classified.kind).toBe("invalid");
			expect(typeof classified.message).toBe("string");
			expect(classified.message).not.toBe("");
		});
	}

	test("model/thinking/effort overrides stay forbidden in sync mode (top and item)", () => {
		for (const args of [
			{ mode: "sync", model: "openai/gpt-5", tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow" }] },
			{ tasks: [{ agent: "qa", task: "t", solutionSpace: "narrow", mode: "sync", effort: "high" }] },
			{ agent: "devops", task: "t", solutionSpace: "narrow", mode: "sync", thinking: "high" },
		]) {
			expect(classifyTaskCall(args)).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });
		}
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

	test("direct station verdict for sync carries mode/role/sameSession and launches nothing", () => {
		const launched = [];
		const station = new StewardStation({ host: makeFakeHost(), onLaunchQa: (spec) => launched.push(spec) });
		const verdict = station.beginTask(syncTaskArgs("devops"), {});
		expect(verdict.kind).toBe("sync");
		expect(verdict.result.details.result).toMatchObject({ mode: "sync", role: "devops", sameSession: true });
		expect(launched).toHaveLength(0);
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(station.stewardMode()).toBe("sync");

		// Default (no mode) still dispatches async through the same entry point.
		const asyncStation = new StewardStation({ host: makeFakeHost(), onLaunchQa: (spec) => launched.push(spec) });
		const asyncVerdict = asyncStation.beginTask({
			context: "ctx",
			tasks: [{ agent: "qa", task: "async work", solutionSpace: "narrow" }],
		}, {});
		expect(asyncVerdict.kind).toBe("async");
		expect(launched).toHaveLength(1);
	});

	test("invalid sync calls through the wrapper mutate nothing (atomic)", async () => {
		const { engine, taskTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		for (const args of [
			{ mode: "sync", tasks: [
				{ agent: "qa", task: "a", solutionSpace: "narrow" },
				{ agent: "devops", task: "b", solutionSpace: "narrow" },
			] },
			{ mode: "bogus", tasks: [{ agent: "qa", task: "a", solutionSpace: "narrow" }] },
			{ tasks: [{ agent: "custom-x", task: "t", solutionSpace: "narrow", mode: "sync" }] },
		]) {
			const res = await taskTool.execute("sync-bad", args, undefined, undefined, ctx);
			expect(res.isError).toBe(true);
		}
		const station = engine.station(ctx);
		expect(station.stewardMode()).toBe("native");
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

		const nestedAsync = await taskTool.execute("sync-nested", {
			context: "ctx",
			tasks: [{ agent: "devops", task: "spawn", solutionSpace: "narrow" }],
		}, undefined, undefined, ctx);
		expect(nestedAsync.isError).toBe(true);

		const nestedSync = await taskTool.execute("sync-again", syncTaskArgs("devops"), undefined, undefined, ctx);
		expect(nestedSync.isError).toBe(true);

		// Custom native dispatch is refused inside sync too (no native forward).
		const nestedCustom = await taskTool.execute("sync-nested-custom", {
			context: "ctx",
			tasks: [{ agent: "custom-x", task: "run native", solutionSpace: "narrow" }],
		}, undefined, undefined, ctx);
		expect(nestedCustom.isError).toBe(true);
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
		const asyncVerdict = station.beginTask({
			context: "ctx",
			tasks: [{ agent: "qa", task: "async first", solutionSpace: "narrow" }],
		}, ctx);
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
		const out = await yieldTool.execute("sync-out", validYield({ relax: "1. read, NONE" }), undefined, undefined, ctx);
		expect(out.isError).toBeUndefined();
		expect(out.details.status).toBe("success");
		expect(out.details.type).toEqual(["herd-sync"]);
		expect(out.details.complete).not.toBe(true);
		expect(out.details.stopLoop).not.toBe(true);
		expect(out.details.result).toMatchObject({ sameSession: true, exitedScope: true, matched: 1, visibleCalls: 1 });
		expect(out.details.result.counts).toMatchObject({ none: 1 });
		expect(station.relaxRulesSnapshot()["sync-read"]).toBe("NONE");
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

		// Only the root outer session may dispatch. Sync, async, and custom
		// native tasks — batch or flat — are all refused by a worker.
		const shapes = [
			["batch-sync", { context: "ctx", mode: "sync", tasks: [{ agent: "devops", task: "nested", solutionSpace: "narrow" }] }],
			["batch-item-sync", { context: "ctx", tasks: [{ agent: "devops", task: "nested", solutionSpace: "narrow", mode: "sync" }] }],
			["batch-async", { context: "ctx", tasks: [{ agent: "devops", task: "nested", solutionSpace: "narrow" }] }],
			["batch-custom", { context: "ctx", tasks: [{ agent: "custom-x", task: "nested", solutionSpace: "narrow" }] }],
			["flat-sync", { agent: "devops", task: "nested", solutionSpace: "narrow", mode: "sync" }],
			["flat-async", { agent: "devops", task: "nested", solutionSpace: "narrow" }],
			["flat-custom", { agent: "custom-x", task: "nested", solutionSpace: "narrow" }],
		];
		for (const [label, args] of shapes) {
			const res = await taskTool.execute(`w-refuse-${label}`, args, undefined, undefined, ctx);
			expect(res.isError).toBe(true);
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
			{ data: {}, error: null, key: "k", relax: "" },
			{ data: {}, error: null, relax: "1. read, FULL" },
			{ relax: "1. read, FULL" },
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
