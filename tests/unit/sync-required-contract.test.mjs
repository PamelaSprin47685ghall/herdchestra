// Adversarial contract for required `sync` on the Herdchestra `task` tool.
// Every dispatch must carry one `sync` foreground item so MAIN stays on the
// critical path; `async` background items are required (pass `[]` only after careful thought).

import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/core/engine.mjs";
import { classifyTaskCall } from "../../src/core/domain/task-dispatch.mjs";
import { stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";

const ROLES = ["scout", "qa", "devops", "side"];

function makeFakeHost() {
	return {
		tools: {
			listSpecs: () => ["read", "write", "bash", "task", "yield"].map((name) => ({
				name,
				description: `${name} tool`,
				parameters: { type: "object" },
			})),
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
	const taskTool = engine.tools.find((tool) => tool.name === "task");
	const makeCtx = (overrides = {}) => ({
		sessionManager: { id: "required-sync-main" },
		agent: { id: "Main" },
		messages: [],
		invokeTool: async (params, opts) => {
			nativeCalls.push({ params, opts });
			return { content: [{ type: "text", text: "native-ok" }], details: { accepted: true } };
		},
		...overrides,
	});
	return { engine, taskTool, nativeCalls, makeCtx };
}

function item(agent, extra = {}) {
	return { agent, task: `do ${agent} work`, solutionSpace: "narrow", ...extra };
}

function syncOnlyArgs(role = "devops", extra = {}) {
	return {
		context: "shared background",
		sync: { agent: role, name: "front", task: `do ${role} work`, solutionSpace: "narrow" },
		async: [],
		...extra,
	};
}

function mixedArgs(syncRole = "devops", asyncItems = [item("qa", { name: "bg" })]) {
	return {
		context: "shared background",
		sync: { agent: syncRole, name: "front", task: `do ${syncRole} work`, solutionSpace: "narrow" },
		async: asyncItems,
	};
}

describe("required sync schema and classification", () => {
	test("wire schema requires context, sync, and async", () => {
		const params = stewardControlSpecs.task.parameters;
		expect([...params.required].sort()).toEqual(["async", "context", "sync"]);
		expect(params.properties.sync).toBeDefined();
		expect(params.additionalProperties).toBe(false);
	});

	const invalidSyncCases = [
		["async-only", { context: "c", async: [item("qa")] }],
		["missing sync, context only", { context: "c" }],
		["missing sync with empty async", { context: "c", async: [] }],
		["sync is null", { context: "c", sync: null }],
		["sync is an array", { context: "c", sync: [item("qa")] }],
		["sync is a string", { context: "c", sync: "qa" }],
		["sync is an explicit undefined property", { context: "c", sync: undefined }],
	];

	for (const [label, args] of invalidSyncCases) {
		test(`rejects ${label} atomically as INVALID_TASK`, () => {
			const classified = classifyTaskCall(args);
			expect(classified.kind, label).toBe("invalid");
			expect(classified.code, label).toBe("INVALID_TASK");
			expect(typeof classified.message, label).toBe("string");
			expect(classified.message, label).toContain("sync");
			expect(classified.sync, label).toBeUndefined();
			expect(classified.async, label).toBeUndefined();
		});
	}

	test("sync-only classifies every role with shared context and no background work", () => {
		for (const role of ROLES) {
			const classified = classifyTaskCall(syncOnlyArgs(role));
			expect(classified).toEqual({
				kind: "herd",
				sync: {
					role,
					name: "front",
					task: `shared background\n\ndo ${role} work`,
				},
				async: [],
			});
		}
	});

	test("sync with explicit empty async, mixed sync+async, blank context, and blank solutionSpace all classify", () => {
		const emptyAsync = classifyTaskCall(syncOnlyArgs("qa", { async: [] }));
		expect(emptyAsync.kind).toBe("herd");
		expect(emptyAsync.sync.role).toBe("qa");
		expect(emptyAsync.async).toEqual([]);

		const mixed = classifyTaskCall(mixedArgs("devops", [item("qa", { name: "tests" }), item("side")]));
		expect(mixed.kind).toBe("herd");
		expect(mixed.sync).toEqual({
			role: "devops",
			name: "front",
			task: "shared background\n\ndo devops work",
		});
		expect(mixed.async).toEqual([
			{ role: "qa", name: "tests", task: "shared background\n\ndo qa work" },
			{ role: "side", name: null, task: "shared background\n\ndo side work" },
		]);

		const blankContext = classifyTaskCall({
			context: "   ",
			sync: { agent: "qa", task: "t", solutionSpace: "" },
			async: [],
		});
		expect(blankContext).toEqual({
			kind: "herd",
			sync: { role: "qa", name: null, task: "t" },
			async: [],
		});
	});

	test("model/thinking/effort overrides still take precedence even when sync is missing", () => {
		const cases = [
			{ context: "c", async: [item("devops", { thinking: "high" })] },
			{ context: "c", sync: item("qa", { effort: "high" }) },
			{ context: "c", model: "openai/gpt-5", sync: item("qa") },
			{ context: "c", unknown: { nested: { effort: "high" } }, sync: item("qa") },
		];
		for (const args of cases) {
			expect(classifyTaskCall(args)).toMatchObject({
				kind: "invalid",
				code: "MODEL_OVERRIDE_FORBIDDEN",
			});
		}
	});
});

describe("task wrapper and station dispatch enforce required sync", () => {
	test("real task wrapper rejects async-only without native forwarding or state mutation", async () => {
		const { engine, taskTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		const res = await taskTool.execute(
			"bad-async-only",
			{ context: "ctx", async: [item("qa", { name: "orphan-bg" })] },
			undefined,
			undefined,
			ctx,
		);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("INVALID_TASK");
		expect(nativeCalls).toHaveLength(0);

		const station = engine.station(ctx);
		expect(station.stewardMode()).toBe("native");
		expect(station.syncScopeRole()).toBeNull();
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(station.ledger.order).toEqual([]);
	});

	test("real task wrapper accepts sync-only and enters sync overlay", async () => {
		const { engine, taskTool, nativeCalls, makeCtx } = makeEngine();
		const ctx = makeCtx();
		const res = await taskTool.execute("sync-only", syncOnlyArgs("qa"), undefined, undefined, ctx);
		expect(res.isError).toBeUndefined();
		expect(res.details.result).toMatchObject({
			mode: "sync",
			role: "qa",
			sameSession: true,
			scope: "main",
		});
		expect(nativeCalls).toHaveLength(0);
		expect(engine.station(ctx).stewardMode()).toBe("sync");
	});

	test("direct station verdicts: sync-only is sync; mixed launches async and yields back to dispatch while workers run", () => {
		const launchedSync = [];
		const syncStation = new StewardStation({
			host: makeFakeHost(),
			onLaunchQa: (spec) => launchedSync.push(spec),
		});
		const syncVerdict = syncStation.beginTask(syncOnlyArgs("devops"), {});
		expect(syncVerdict.kind).toBe("sync");
		expect(syncVerdict.result.details.result).toMatchObject({
			mode: "sync",
			role: "devops",
			sameSession: true,
			scope: "main",
		});
		expect(launchedSync).toHaveLength(0);
		expect(syncStation.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(syncStation.stewardMode()).toBe("sync");

		const launchedMixed = [];
		const mixedStation = new StewardStation({
			host: makeFakeHost(),
			onLaunchQa: (spec) => launchedMixed.push(spec),
		});
		const mixedVerdict = mixedStation.beginTask(mixedArgs("devops", [item("qa", { name: "bg" })]), {});
		expect(mixedVerdict.kind).toBe("mixed");
		expect(mixedVerdict.launchSpecs).toHaveLength(1);
		expect(launchedMixed).toHaveLength(1);
		expect(mixedVerdict.result.details.result).toEqual({
			sync: { role: "devops", sameSession: true, scope: "main" },
			async: [{ scope: mixedVerdict.scopeId, role: "qa", model: "@task" }],
		});
		expect(mixedStation.workSummary()).toEqual({ runningCount: 1, readyCount: 0 });
		expect(mixedStation.stewardMode()).toBe("sync");

		const exited = mixedStation.commitYield({ data: { ok: true } });
		expect(exited.ok).toBe(true);
		expect(exited.exitedScope).toBe(true);
		expect(mixedStation.stewardMode()).toBe("dispatch");
		expect(mixedStation.syncScopeRole()).toBeNull();
		expect(mixedStation.workSummary()).toEqual({ runningCount: 1, readyCount: 0 });
	});

	test("missing-sync batch fails atomically without disturbing existing ledger, ready reports, or sync state", () => {
		const launched = [];
		const station = new StewardStation({
			host: makeFakeHost(),
			onLaunchQa: (spec) => launched.push(spec),
		});
		const first = station.beginTask(mixedArgs("devops", [item("qa", { name: "keep" })]), {}, { callId: "mixed-keep" });
		expect(first.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		const settled = station.settleQaResult(first.scopeId, { report: "KEEP_READY", failed: false });
		expect(settled.ok).toBe(true);

		const beforeLedger = JSON.stringify(station.ledger);
		const beforeWork = station.workSummary();
		const beforeMode = station.stewardMode();
		const beforeReady = station.peekReadyReportText();
		const beforeLaunched = launched.length;

		const invalid = station.beginTask(
			{ context: "c", async: [item("devops", { name: "bad" })] },
			{},
			{ callId: "bad-missing-sync" },
		);
		expect(invalid.kind).toBe("error");
		expect(invalid.result.isError).toBe(true);
		expect(invalid.result.details.code).toBe("INVALID_TASK");
		expect(JSON.stringify(station.ledger)).toBe(beforeLedger);
		expect(station.workSummary()).toEqual(beforeWork);
		expect(station.stewardMode()).toBe(beforeMode);
		expect(station.syncScopeRole()).toBeNull();
		expect(station.peekReadyReportText()).toBe(beforeReady);
		expect(launched).toHaveLength(beforeLaunched);
	});

	test("worker and orphan subagent contexts still refuse with DISPATCH_OUTSIDE_ONLY before task classification", async () => {
		const worker = new WorkerStation({
			scopeId: "qa-required-sync",
			workerRole: "qa",
			host: makeFakeHost(),
		});
		for (const args of [
			{ context: "c", async: [item("qa")] },
			syncOnlyArgs("devops"),
			mixedArgs("devops"),
		]) {
			const direct = worker.beginTask(args, {});
			expect(direct.kind).toBe("error");
			expect(direct.result.isError).toBe(true);
			expect(direct.result.details.code).toBe("DISPATCH_OUTSIDE_ONLY");
		}

		const { engine, taskTool, nativeCalls } = makeEngine();
		const orphanCtx = {
			sessionManager: { id: "orphan-session" },
			agent: { id: "Orphan", kind: "sub" },
			messages: [],
			invokeTool: async (params, opts) => {
				nativeCalls.push({ params, opts });
				return { content: [{ type: "text", text: "native-ok" }], details: {} };
			},
		};
		for (const args of [
			{ context: "c", async: [item("qa")] },
			syncOnlyArgs("devops"),
			mixedArgs("devops"),
		]) {
			const res = await taskTool.execute("orphan-task", args, undefined, undefined, orphanCtx);
			expect(res.isError).toBe(true);
			expect(res.details.code).toBe("DISPATCH_OUTSIDE_ONLY");
		}
		expect(nativeCalls).toHaveLength(0);
	});
});
