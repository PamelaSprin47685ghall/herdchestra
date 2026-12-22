import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { executeTodoTicket } from "../../src/core/tickets/todo-ticket.mjs";
import { injectTodoAttributionSchema } from "../../src/host/attribution-schema.mjs";
import { createToolGateway, prepareToolWrappers } from "../../src/host/tool-gateway.mjs";
import { makeFakeHost } from "../helpers/engine-harness.mjs";

const HINDSIGHT = Object.freeze({ keep: [], append: [] });

function makeStation() {
	return new StewardStation({ host: makeFakeHost(), env: {}, restoredState: null });
}

function phaseSnapshot(content, status = "in_progress", phase = "P1") {
	return [{ name: phase, tasks: [{ content, status }] }];
}

function startItem(station, { content = "Edit src/x.mjs to add persistence", budget = 4, status = "in_progress", phase = "P1", beatKey = null } = {}) {
	const prep = station.prepareTodoCall(
		{
			op: "init",
			list: [{ phase, items: [{ content, budget }] }],
			blogHindsight: HINDSIGHT,
		},
		{},
	);
	expect(prep.ok).toBe(true);
	const committed = station.commitTodoCall(prep.prepared, phaseSnapshot(content, status, phase), { beatKey });
	expect(committed.ok).toBe(true);
	return { prep, committed, content };
}

describe("exp-A todo budget acceptance: beat isolation and attribution", () => {
	test("a todo created in a beat is not a valid target for sibling calls in that same beat", () => {
		const station = makeStation();
		const content = "Edit src/x.mjs to add persistence";
		startItem(station, { content, beatKey: "beat-a" });

		// The model could not know T1 yet when issuing a sibling call in the same beat.
		const sameBeat = station.admitToolAction({
			callId: "same-1",
			toolName: "read",
			args: { path: "src/x.mjs" },
			shareCp: 100,
			beatKey: "beat-a",
		});
		expect(sameBeat).toMatchObject({ allowed: false, code: "TODO_ATTRIBUTION_REQUIRED" });
		for (const target of ["T1", "none"]) {
			expect(station.admitToolAction({
				callId: "same-target",
				toolName: "read",
				args: { path: "src/x.mjs", for: target },
				beatKey: "beat-a",
			})).toMatchObject({ allowed: false, code: "INVALID_TODO_TARGET" });
		}
		expect(station.todoBudgetSnapshot().items[0]).toMatchObject({ spent: 0, remaining: 4 });

		// In a later beat the open todo requires attribution.
		const nextBeatMiss = station.admitToolAction({
			callId: "next-1",
			toolName: "read",
			args: { path: "src/x.mjs" },
			shareCp: 100,
			beatKey: "beat-b",
		});
		expect(nextBeatMiss).toMatchObject({ allowed: false, code: "TODO_ATTRIBUTION_REQUIRED" });

		const attributed = station.admitToolAction({
			callId: "next-2",
			toolName: "read",
			args: { path: "src/x.mjs", for: "T1" },
			shareCp: 100,
			beatKey: "beat-b",
		});
		expect(attributed).toMatchObject({ allowed: true, charged: true, todoId: "T1" });
		expect(station.todoBudgetSnapshot().items[0]).toMatchObject({ spent: 1, remaining: 3 });
	});

	test("with an existing open todo, a same-beat appended todo cannot be targeted until a later beat", () => {
		const station = makeStation();
		const first = "Edit src/x.mjs to add persistence";
		const second = "Fix parser guard in src/y.mjs";
		startItem(station, { content: first, beatKey: "beat-0" });

		const append = station.prepareTodoCall(
			{
				op: "append",
				items: [{ content: second, budget: 2 }],
				blogHindsight: HINDSIGHT,
			},
			{},
		);
		expect(append.ok).toBe(true);
		const committed = station.commitTodoCall(
			append.prepared,
			[
				{
					name: "P1",
					tasks: [
						{ content: first, status: "in_progress" },
						{ content: second, status: "pending" },
					],
				},
			],
			{ beatKey: "beat-1" },
		);
		expect(committed.ok).toBe(true);

		const missing = station.admitToolAction({
			callId: "miss",
			toolName: "read",
			args: { path: "src/x.mjs" },
			shareCp: 100,
			beatKey: "beat-1",
		});
		expect(missing).toMatchObject({ allowed: false, code: "TODO_ATTRIBUTION_REQUIRED" });

		const newTarget = station.admitToolAction({
			callId: "new-target",
			toolName: "read",
			args: { path: "src/x.mjs", for: "T2" },
			shareCp: 100,
			beatKey: "beat-1",
		});
		expect(newTarget).toMatchObject({ allowed: false, code: "INVALID_TODO_TARGET" });

		const oldTarget = station.admitToolAction({
			callId: "old-target",
			toolName: "read",
			args: { path: "src/x.mjs", for: "T1" },
			shareCp: 100,
			beatKey: "beat-1",
		});
		expect(oldTarget).toMatchObject({ allowed: true, charged: true, todoId: "T1" });
		expect(station.todoBudgetSnapshot().items.find((item) => item.id === "T2").spent).toBe(0);
	});
});

describe("exp-A todo budget acceptance: todo ticket preflight and BlogHindsight", () => {
	test("BlogHindsight preflight failure blocks native invocation and leaves commit/apply untouched", async () => {
		let validateCalls = 0;
		let applyCalls = 0;
		let invokeCalls = 0;
		let commitCalls = 0;
		let validateResult = { ok: false, code: "UNKNOWN_BLOG_ID", message: "No blog entry #9." };
		const snapshot = {
			items: [
				{
					id: "T1",
					phase: "P1",
					content: "Fix parser guard in src/y.mjs",
					status: "pending",
					budget: 1,
					spent: 0,
					remaining: 1,
					overdraft: 0,
				},
			],
			sunk: { spent: 0, overdraft: 0 },
		};
		const station = {
			prepareTodoCall(args) {
				return {
					ok: true,
					prepared: {
						op: args.op,
						canonicalArgs: { op: "append", items: ["Fix parser guard in src/y.mjs"] },
						additions: [{ phase: null, content: "Fix parser guard in src/y.mjs", budgetCp: 100 }],
						blogHindsight: args.blogHindsight,
					},
				};
			},
			commitTodoCall() {
				commitCalls += 1;
				return { ok: true, snapshot };
			},
			todoBudgetSnapshot() {
				return snapshot;
			},
		};
		const blogStation = {
			validateHindsight() {
				validateCalls += 1;
				return validateResult;
			},
			applyHindsight(hindsight, options) {
				applyCalls += 1;
				expect(hindsight).toEqual({ keep: [1], append: [{ q: "Q?", a: "A." }] });
				expect(options.sourceKey).toBe("session-a");
				return {
					ok: true,
					appended: [7],
					dropped: [],
					revived: [],
					active: [{ id: 7, q: "Q?" }],
				};
			},
		};
		const blogFor = () => ({ station: blogStation, sourceKey: "session-a" });
		const ctx = {
			invokeTool: async () => {
				invokeCalls += 1;
				return {
					content: [{ type: "text", text: "native todo ok" }],
					details: {
						op: "append",
						phases: [{ name: "P1", tasks: [{ content: "Fix parser guard in src/y.mjs", status: "pending" }] }],
					},
				};
			},
		};
		const args = {
			op: "append",
			items: [{ content: "Fix parser guard in src/y.mjs", budget: 1 }],
			blogHindsight: { keep: [1], append: [{ q: "Q?", a: "A." }] },
		};

		const rejected = await executeTodoTicket({
			station,
			blogFor,
			args,
			ctx,
			callId: "todo-bad",
			beatKey: "beat-1",
		});
		expect(rejected.isError).toBe(true);
		expect(rejected.details?.code).toBe("UNKNOWN_BLOG_ID");
		expect(validateCalls).toBe(1);
		expect(invokeCalls).toBe(0);
		expect(commitCalls).toBe(0);
		expect(applyCalls).toBe(0);

		validateResult = { ok: true };
		const ok = await executeTodoTicket({
			station,
			blogFor,
			args,
			ctx,
			callId: "todo-good",
			beatKey: "beat-1",
		});
		expect(ok.isError).not.toBe(true);
		expect(ok.details.todoBudget).toEqual(snapshot);
		expect(ok.content.at(-1).text).toContain("T1 pending 1/1 Fix parser guard");
		expect(ok.details.blogHindsight).toEqual({
			appended: [7],
			dropped: [],
			revived: [],
			active: [{ id: 7, q: "Q?" }],
		});
		expect(validateCalls).toBe(2);
		expect(invokeCalls).toBe(1);
		expect(commitCalls).toBe(1);
		expect(applyCalls).toBe(1);
	});
});

describe("exp-A todo budget acceptance: static attribution schema injection", () => {
	test("shadows getter-only parameters with a fresh schema object and preserves the prototype getter", () => {
		const original = {
			type: "object",
			additionalProperties: false,
			properties: { path: { type: "string" } },
			required: ["path"],
		};
		function HostTool() {}
		Object.defineProperty(HostTool.prototype, "parameters", {
			get() {
				return original;
			},
			configurable: true,
		});
		const tool = new HostTool();
		expect(injectTodoAttributionSchema(tool)).toBe(true);
		expect(tool.parameters).not.toBe(original);
		expect(Object.hasOwn(tool, "parameters")).toBe(true);
		expect(tool.parameters.properties.for?.type).toBe("string");
		expect(typeof tool.parameters.properties.for?.description).toBe("string");
		expect(tool.parameters.required).toEqual(["path", "for"]);
		expect(tool.parameters.properties.path).toEqual({ type: "string" });
		expect(original.properties.for).toBeUndefined();

		// Shadowing one instance must not mutate the prototype or other instances.
		const second = new HostTool();
		expect(second.parameters).toBe(original);
	});

	test("falls back to lenient root validation when parameters cannot be shadowed", () => {
		const original = { type: "object", properties: { path: { type: "string" } } };
		const tool = {};
		Object.defineProperty(tool, "parameters", {
			get() {
				return original;
			},
			configurable: false,
		});
		expect(injectTodoAttributionSchema(tool)).toBe(false);
		expect(tool.lenientArgValidation).toBe(true);
		expect(tool.parameters).toBe(original);
		expect(original.properties.for).toBeUndefined();
	});
});

function makeGatewayHarness(admitResult) {
	const calls = { admit: [], raw: [] };
	const station = {
		stewardMode: () => "native",
		admitToolAction: (spec) => {
			calls.admit.push(spec);
			return typeof admitResult === "function" ? admitResult(spec) : admitResult;
		},
	};
	const engine = { peekStation: () => station };
	const agent = { id: "main", state: { tools: [] } };
	const ctx = { agent };
	const taskTool = {
		name: "task",
		description: "task",
		parameters: { type: "object", additionalProperties: false, properties: {} },
		execute: () => ({ content: [] }),
	};
	const originalSchema = {
		type: "object",
		additionalProperties: false,
		properties: { path: { type: "string" } },
		required: ["path"],
	};
	const readTool = {
		name: "read",
		description: "read",
		parameters: originalSchema,
		execute: (toolCallId, args) => {
			calls.raw.push({ toolCallId, args });
			return { content: [{ type: "text", text: `read:${args.path}` }], details: {} };
		},
	};
	agent.state.tools = [taskTool, readTool];
	prepareToolWrappers(() => engine, ctx);
	return { calls, ctx, readTool, originalSchema, station };
}

describe("exp-A todo budget acceptance: gateway admission and eval nesting", () => {
	test("strips for before executing a chargeable tool and injects it into the static schema", async () => {
		const harness = makeGatewayHarness({ allowed: true, charged: true, todoId: "T1", amountCp: 100 });
		expect(harness.readTool.parameters).not.toBe(harness.originalSchema);
		expect(harness.readTool.parameters.properties.for?.type).toBe("string");
		expect(harness.originalSchema.properties.for).toBeUndefined();

		const result = await harness.readTool.execute(
			"call-1",
			{ path: "src/x.mjs", for: "T1" },
			undefined,
			undefined,
			harness.ctx,
		);
		expect(result.isError).not.toBe(true);
		expect(harness.calls.admit).toHaveLength(1);
		expect(harness.calls.admit[0]).toMatchObject({
			callId: "call-1",
			toolName: "read",
			shareCp: 100,
		});
		expect(harness.calls.admit[0].args.for).toBe("T1");
		expect(harness.calls.raw).toHaveLength(1);
		expect(harness.calls.raw[0].args).toEqual({ path: "src/x.mjs" });
		expect(Object.hasOwn(harness.calls.raw[0].args, "for")).toBe(false);
	});

	test("rejects at the boundary without charging or executing the raw tool", async () => {
		const harness = makeGatewayHarness({
			allowed: false,
			code: "TODO_BUDGET_EXHAUSTED",
			message: "Todo T1 is over budget.",
		});
		const result = await harness.readTool.execute(
			"call-reject",
			{ path: "src/x.mjs", for: "T1" },
			undefined,
			undefined,
			harness.ctx,
		);
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("TODO_BUDGET_EXHAUSTED");
		expect(harness.calls.admit).toHaveLength(1);
		expect(harness.calls.raw).toHaveLength(0);
	});

	test("eval-bridge nested calls carrying parentToolCallId skip admission and charging", async () => {
		const harness = makeGatewayHarness({ allowed: true, charged: true, todoId: "T1", amountCp: 100 });
		const nestedCtx = { ...harness.ctx, parentToolCallId: "parent-1" };
		const result = await harness.readTool.execute(
			"nested-1",
			{ path: "src/x.mjs", for: "T99" },
			undefined,
			undefined,
			nestedCtx,
		);
		expect(result.isError).not.toBe(true);
		expect(harness.calls.admit).toHaveLength(0);
		expect(harness.calls.raw).toHaveLength(1);
		expect(harness.calls.raw[0].args).toEqual({ path: "src/x.mjs" });
	});
});

describe("exp-A todo budget acceptance: worker budget port and old chain removal", () => {
	test("WorkerStation delegates budget operations through its port without owning a ledger", () => {
		const calls = [];
		const snapshot = {
			items: [
				{
					id: "T1",
					phase: "P1",
					content: "Edit src/x.mjs to add persistence",
					status: "in_progress",
					budget: 4,
					spent: 1,
					remaining: 3,
					overdraft: 0,
				},
			],
			sunk: { spent: 0, overdraft: 0 },
		};
		const port = {
			admitToolAction: (spec) => {
				calls.push(["admit", spec]);
				return { allowed: true, charged: true, todoId: "T1", amountCp: 100 };
			},
			todoBudgetSnapshot: () => {
				calls.push(["snapshot"]);
				return snapshot;
			},
			prepareTodoCall: (args, ctx) => {
				calls.push(["prepare", args, ctx]);
				return {
					ok: true,
					prepared: {
						op: "append",
						canonicalArgs: { op: "append", items: ["Fix x"] },
						additions: [],
						blogHindsight: HINDSIGHT,
					},
				};
			},
			commitTodoCall: (prepared, phases, options) => {
				calls.push(["commit", prepared, phases, options]);
				return { ok: true, snapshot };
			},
		};
		const worker = new WorkerStation({ scopeId: "worker-1", workerRole: "qa", host: {}, budgetPort: port });
		expect(worker.todoLedger).toBeUndefined();

		const admitted = worker.admitToolAction({
			callId: "c1",
			toolName: "read",
			args: { path: "src/x.mjs", for: "T1" },
			shareCp: 100,
		});
		expect(admitted).toMatchObject({ allowed: true, charged: true, todoId: "T1" });
		expect(worker.todoBudgetSnapshot()).toEqual(snapshot);

		const projection = worker.projectionFor({});
		expect(projection.state.todo_budget?.[0]).toContain("T1 in_progress 3/4 Edit src/x.mjs to add persistence");

		const prepared = worker.prepareTodoCall({ op: "append" }, {});
		expect(prepared.ok).toBe(true);
		expect(worker.commitTodoCall(prepared.prepared, [], { beatKey: "b1" }).ok).toBe(true);
		expect(calls.map((entry) => entry[0])).toEqual(["admit", "snapshot", "snapshot", "prepare", "commit"]);
	});

	test("old advisor→blogger write chain files and symbols are removed from src", () => {
		const srcRoot = path.resolve(import.meta.dir, "../..", "src");
		const forbiddenFiles = [
			"core/domain/advisor-feed.mjs",
			"core/domain/advisor-constitution.mjs",
			"host/blogger-bridge.mjs",
			"host/advisor-steer.mjs",
			"host/solver-blog-broadcast.mjs",
		];
		for (const rel of forbiddenFiles) {
			expect(fs.existsSync(path.join(srcRoot, rel)), `${rel} must stay deleted`).toBe(false);
		}
		const forbiddenTokens = [
			"attachBlogger",
			"feedInheritedPrefixContext",
			"attachSolverBlog",
			"detachSolverBlog",
			"withSolverBlogBroadcast",
			"clearSolverBlogBroadcast",
			"installAdvisorCapture",
			"advisorConstitutionBlock",
			"blogger-bridge",
			"advisor-steer",
			"solver-blog-broadcast",
			"advisor-feed",
			"advisor-constitution",
		];
		const files = [];
		const walk = (dir) => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) files.push(full);
			}
		};
		walk(srcRoot);
		for (const file of files) {
			const source = fs.readFileSync(file, "utf8");
			for (const token of forbiddenTokens) {
				expect(source.includes(token), `${path.relative(srcRoot, file)} still contains ${token}`).toBe(false);
			}
		}
	});
});

describe("for budget metadata at the tool entry point", () => {
	test("injects required for in closed union branches without mutating native parameters", () => {
		const branches = ["first", "second"].map((kind) => ({
			type: "object",
			properties: { kind: { const: kind } },
			required: ["kind"],
			additionalProperties: false,
		}));
		const tool = { name: "test_tool", parameters: { oneOf: branches } };
		expect(injectTodoAttributionSchema(tool)).toBe(true);
		const patched = tool.parameters;
		expect(injectTodoAttributionSchema(tool)).toBe(true);
		expect(tool.parameters).toBe(patched);
		for (const branch of patched.oneOf) {
			expect(branch.required).toEqual(["kind", "for"]);
			expect(branch.properties.for).toMatchObject({ type: "string", minLength: 1 });
			expect(branch.additionalProperties).toBe(false);
		}
		expect(branches[0].required).toEqual(["kind"]);
	});

	test("enforces for and splits a worker beat across two real root-ledger targets", async () => {
		const station = makeStation();
		const prepared = station.prepareTodoCall({
			op: "init",
			list: [{ phase: "P1", items: [
				{ content: "Edit src/a.mjs", budget: 2 },
				{ content: "Edit src/b.mjs", budget: 2 },
			] }],
			blogHindsight: HINDSIGHT,
		}, {});
		expect(prepared.ok).toBe(true);
		expect(station.commitTodoCall(prepared.prepared, [{ name: "P1", tasks: [
			{ content: "Edit src/a.mjs", status: "pending" },
			{ content: "Edit src/b.mjs", status: "pending" },
		] }]).ok).toBe(true);

		const seen = [];
		const readTool = {
			name: "read",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			execute: (_id, args) => { seen.push(args); return { content: [] }; },
		};
		const nativeTool = {
			name: "native_tool",
			parameters: { type: "object", properties: { for: { type: "string" } }, required: ["for"] },
			execute: (_id, args) => { seen.push(args); return { content: [] }; },
		};
		const tools = [readTool, nativeTool]; // No task/yield controls in this roster.
		const free = { path: "skill://fork-join" };
		const argsA = { path: "src/a.mjs", for: "T1" };
		const argsB = { path: "src/b.mjs", for: "T2" };
		const ctx = {
			agent: { id: "worker", state: { tools } },
			messages: [{ role: "assistant", content: [
				{ type: "toolCall", id: "a", name: "read", arguments: argsA },
				{ type: "toolCall", id: "b", name: "read", arguments: argsB },
				{ type: "toolCall", id: "free", name: "read", arguments: free },
			] }],
		};
		const worker = {
			stewardMode: () => "native",
			admitToolAction: (spec) => station.admitToolAction(spec),
		};
		const engine = () => ({ peekStation: () => worker });
		const call = (id, args) => readTool.execute(id, args, undefined, undefined, ctx);
		prepareToolWrappers(engine, ctx);
		expect(readTool.parameters.required).toEqual(["path"]);
		expect(readTool.parameters.properties.for).toBeDefined();
		expect((await call("no", { path: "src/a.mjs" })).details.code).toBe("TODO_ATTRIBUTION_REQUIRED");
		for (const target of ["none", "T99"]) {
			expect((await call("bad", { path: "src/a.mjs", for: target })).details.code).toBe("INVALID_TODO_TARGET");
		}
		expect((await nativeTool.execute("collision", { for: "T1" }, undefined, undefined, ctx)).details.code)
			.toBe("TODO_ATTRIBUTION_UNAVAILABLE");
		expect(seen).toEqual([]);
		const gateway = createToolGateway(engine);
		await gateway.execute("read", "a", argsA, undefined, undefined, ctx);
		await call("b", argsB);
		await call("free", free);
		expect(seen).toEqual([{ path: "src/a.mjs" }, { path: "src/b.mjs" }, free]);
		expect(argsA.for).toBe("T1");
		expect(argsB.for).toBe("T2");
		expect(station.todoBudgetSnapshot().items.map(({ id, spent }) => [id, spent]))
			.toEqual([["T1", 0.5], ["T2", 0.5]]);
	});
});
