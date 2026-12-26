import { describe, expect, test } from "bun:test";
import { activateHerd } from "../../src/host/activate.mjs";
import { createTreeRegistry } from "../../src/host/shared-ledger.mjs";
import { createScopeStation } from "../../src/host/scope-station.mjs";
import { workCounts } from "../../src/core/scope-ledger.mjs";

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

function makePi() {
	const handlers = new Map();
	const tools = new Map();
	const commands = new Map();
	return {
		zod: z,
		on(evt, fn) {
			if (!handlers.has(evt)) handlers.set(evt, []);
			handlers.get(evt).push(fn);
		},
		registerTool(def) {
			tools.set(def.name, def);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		async emit(evt, event = {}, ctx = {}) {
			let out;
			for (const fn of handlers.get(evt) ?? []) {
				const r = await fn(event, ctx);
				if (r !== undefined) out = r;
			}
			return out;
		},
		tools,
		commands,
		handlers,
	};
}

function makeMgr(id, file = null) {
	const branch = [];
	return {
		branch,
		getSessionId: () => id,
		getSessionFile: () => file,
		getHeader: () => ({}),
		getBranch: () => branch,
		appendCustomEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
		flushSync: () => {},
	};
}

function planAsyncScopes(station, mgr, slugs) {
	station.setHerdModeFlag(mgr, "vibe", true);
	const result = station.planTaskCall(
		"tc-async",
		{
			context: "ctx",
			sync: { agent: "devops", slug: "sync-scope", task: "sync task" },
			async: slugs.map((slug) => ({ agent: "scout", slug, task: `task ${slug}` })),
		},
		mgr,
	);
	expect(result.block).toBe(false);
}

describe("goal completion delegated settlement", () => {
	test("gateGoalOp settles delegated scopes from branch job_result before checking park", () => {
		const station = createScopeStation({ trees: createTreeRegistry() });
		const mgr = makeMgr("main-goal-branch");
		station.registerSession(mgr);
		planAsyncScopes(station, mgr, ["bg-a", "bg-b"]);
		expect(workCounts(station.getScopeLedger()).delegated).toBe(3);

		mgr.branch.push({
			type: "custom",
			customType: "job_result",
			data: {
				result: {
					details: {
						progress: [
							{ id: "sync-scope", status: "completed" },
							{ id: "bg-a", status: "completed" },
							{ id: "bg-b", status: "aborted" },
						],
					},
				},
			},
		});

		const gate = station.gateGoalOp("complete", mgr, { wakeSources: undefined });
		expect(gate).toEqual({ allowed: true, park: false });
		expect(workCounts(station.getScopeLedger()).delegated).toBe(0);
	});

	test("settleDelegatedByIds settles a killed job immediately", () => {
		const station = createScopeStation({ trees: createTreeRegistry() });
		const mgr = makeMgr("main-goal-kill");
		station.registerSession(mgr);
		planAsyncScopes(station, mgr, ["bg-a", "bg-b"]);
		expect(workCounts(station.getScopeLedger()).delegated).toBe(3);

		expect(station.settleDelegatedByIds(mgr, ["bg-b"])).toEqual(["bg-b"]);
		expect(workCounts(station.getScopeLedger()).delegated).toBe(2);
		expect(workCounts(station.getScopeLedger()).delivered).toBe(1);
	});
});

describe("kill_proc nested wrapper unwrap", () => {
	test("unwraps tool.tool and registeredTool.definition when invoking native write", async () => {
		const pi = makePi();
		activateHerd(pi, { status: false });
		const wrapperCalls = [];
		const innerCalls = [];
		const nativeWrite = {
			name: "write",
			async execute(id, args) {
				innerCalls.push({ id, args });
				return { content: [{ type: "text", text: `ok:${args.path}` }], details: {} };
			},
		};
		const wrappedWrite = {
			name: "write",
			parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
			async execute() {
				wrapperCalls.push("outer");
				return { content: [{ type: "text", text: "outer wrapper ran" }], isError: true };
			},
			tool: {
				name: "write",
				async execute() {
					wrapperCalls.push("inner");
					return { content: [{ type: "text", text: "inner wrapper ran" }], isError: true };
				},
				registeredTool: { definition: nativeWrite },
			},
		};
		const mgr = makeMgr("nested-unwrap");
		const sess = { agent: { state: { tools: [wrappedWrite] } }, cwd: "/tmp" };
		await pi.emit("session_start", {}, { session: sess, sessionManager: mgr });
		const res = await pi.tools
			.get("kill_proc")
			.execute("k-nested", { id: "job-1" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
		expect(res.isError, res.content?.[0]?.text).not.toBe(true);
		expect(wrapperCalls).toEqual([]);
		expect(innerCalls.map((c) => c.args.path)).toEqual(["proc://job-1/kill"]);
	});
});
