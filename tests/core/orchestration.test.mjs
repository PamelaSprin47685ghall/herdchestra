import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskParameters, classifyTaskCall, formatSubscopeMovePrompt } from "../../src/core/task-dispatch.mjs";

// Minimal zero-dependency zod stub matching the subset used by schema(z) and hindsightSchema(z).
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
import { extractWorkerProseList, composeWorkerReport } from "../../src/core/worker-report.mjs";
import { createFlightState, claimWake, resumeDispatch, decideStop } from "../../src/core/flight.mjs";
import {
	createScopeLedger,
	registerScope,
	renameScope,
	attachPrefixPointer,
	markScopeReady,
	drainReadyReports,
	workCounts,
	serializeScopeLedger,
	restoreScopeLedger,
} from "../../src/core/scope-ledger.mjs";
import {
	createDiskPointer,
	createMemoryPointer,
	isValidPrefixPointer,
	composeChildContextMessages,
} from "../../src/core/prefix-pointer.mjs";
import { openSharedLedger, createTreeRegistry } from "../../src/host/shared-ledger.mjs";
import { pinAppendOnlyHistory, pinUnexpectedStopDetection } from "../../src/host/cache-policy.mjs";
import { activateHerd } from "../../src/host/activate.mjs";
import { checkNovelCombination } from "../../src/core/ledger.mjs";
import { make, reflect, hindsightSchema } from "../../src/core/ledger.mjs";

describe("shared ledger tree & CAS (#7)", () => {
	test("detects stale revision conflicts and deduplicates (source, call)", () => {
		const store = openSharedLedger(null);
		const r1 = store.compareAndSwap(0, "parent", "c1", (cur) => {
			return { state: { ...cur.state, "/todo/build/init": { text: "init" } }, history: cur.history };
		});
		expect(r1.applied).toBe(true);
		expect(r1.revision).toBe(1);

		// Stale writer sees revision 0 while head is 1 -> conflict, no overwrite.
		const stale = store.compareAndSwap(0, "child", "c2", (cur) => {
			return { state: { ...cur.state, "/todo/build/qa": { text: "qa" } }, history: cur.history };
		});
		expect(stale.applied).toBe(false);
		expect(stale.conflict).toBe(true);
		expect(stale.currentRevision).toBe(1);

		// Retry on current revision 1 succeeds and preserves parent's write.
		const retried = store.compareAndSwap(1, "child", "c2", (cur) => {
			return { state: { ...cur.state, "/todo/build/qa": { text: "qa" } }, history: cur.history };
		});
		expect(retried.applied).toBe(true);
		expect(retried.revision).toBe(2);
		expect(retried.state["/todo/build/init"].text).toBe("init");
		expect(retried.state["/todo/build/qa"].text).toBe("qa");

		// Duplicate call id is a no-op.
		const dup = store.compareAndSwap(2, "child", "c2", (cur) => ({ state: cur.state, history: cur.history }));
		expect(dup.applied).toBe(false);
		expect(dup.duplicate).toBe(true);
		store.close();
	});

	test("persists ordered revisions in SQLite across connections", () => {
		const dir = mkdtempSync(join(tmpdir(), "herd-shared-ledger-"));
		const dbPath = join(dir, "tree.sqlite");
		try {
			const s1 = openSharedLedger(dbPath);
			const s2 = openSharedLedger(dbPath);
			const a = s1.compareAndSwap(0, "parent", "t1", (cur) => {
				return { state: { ...cur.state, "/todo/p/a": { text: "A" } }, history: cur.history };
			});
			expect(a.revision).toBe(1);
			const bStale = s2.compareAndSwap(0, "child", "t2", (cur) => ({
				state: { ...cur.state, "/todo/p/b": { text: "B" } },
				history: cur.history,
			}));
			expect(bStale.conflict).toBe(true);
			const bOk = s2.compareAndSwap(1, "child", "t2", (cur) => ({
				state: { ...cur.state, "/todo/p/b": { text: "B" } },
				history: cur.history,
			}));
			expect(bOk.revision).toBe(2);
			expect(s1.since(0).length).toBe(2);
			s1.close();
			s2.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("subagent orchestration (#1)", () => {
	test("taskParameters is a flat top-level object and rejects model overrides", () => {
		expect(taskParameters.type).toBe("object");
		expect("anyOf" in taskParameters).toBe(false);
		expect("oneOf" in taskParameters).toBe(false);
		expect("allOf" in taskParameters).toBe(false);

		const bad = classifyTaskCall({
			context: "ctx",
			sync: { agent: "qa", slug: "verify", task: "verify", model: "cheap" },
			async: [],
		});
		expect(bad.kind).toBe("invalid");
		expect(bad.code).toBe("MODEL_OVERRIDE_FORBIDDEN");

		const ok = classifyTaskCall({
			context: "shared",
			sync: { agent: "qa", slug: "edge-cases", task: "check edge cases" },
			async: [{ agent: "scout", slug: "api-map", task: "map files" }],
		});
		expect(ok.kind).toBe("herd");
		expect(ok.sync.slug).toBe("edge-cases");
		expect(ok.async[0].slug).toBe("api-map");
		expect(ok.async[0].task).toContain("shared");
	});

	test("strips inherited parent prefix and birth receipt from worker report", () => {
		const parent = [{ role: "user", timestamp: 1, content: "parent prompt" }];
		const child = [
			...parent,
			{ role: "user", timestamp: 2, content: "You are now in the scope scout-1, do work" },
			{ role: "assistant", timestamp: 3, content: [{ type: "text", text: "Found 3 callers." }] },
			{ role: "assistant", timestamp: 4, stopReason: "error", content: [{ type: "text", text: "ignore error" }] },
		];
		const prose = extractWorkerProseList(child, { parentPrefix: parent, scopeId: "scout-1" });
		expect(prose).toEqual(["Found 3 callers."]);
		expect(composeWorkerReport({ prose })).toBe("Prose:\nFound 3 callers.");
	});

	test("flight park/wake/drain state machine guards wake lock", () => {
		let state = createFlightState();
		const parked = decideStop(state, { runningCount: 1 });
		expect(parked.action).toBe("park");
		state = parked.state;

		const w1 = claimWake(state, true);
		expect(w1.ok).toBe(true);
		const w2 = claimWake(w1.state, true);
		expect(w2.ok).toBe(false);

		state = resumeDispatch().state;
		expect(state.phase).toBe("dispatch");
		expect(decideStop(state, { readyCount: 1 }).action).toBe("drain");
	});

	test("scope ledger serializes and restores with prefix pointers", () => {
		let ledger = createScopeLedger();
		const reg = registerScope(ledger, { task: "inspect", name: "Scan", role: "scout" });
		const ptr = createDiskPointer({ sessionFile: "/tmp/p.jsonl", byteOffset: 42 });
		ledger = attachPrefixPointer(reg.ledger, reg.scopeId, ptr);
		expect(workCounts(ledger)).toEqual({ running: 1, delegated: 0, ready: 0, delivered: 0, total: 1 });
		const restored = restoreScopeLedger(serializeScopeLedger(ledger));
		expect(restored.scopes[reg.scopeId].prefixPointer).toEqual(ptr);
		const ready = markScopeReady(restored, reg.scopeId, { prose: ["ok"] });
		const drained = drainReadyReports(ready);
		expect(drained.reports.length).toBe(1);
		expect(workCounts(drained.ledger).delivered).toBe(1);
	});
});

describe("lazy prefix inheritance & cache policy (#2)", () => {
	test("composeChildContextMessages avoids duplication and honors compaction boundary", () => {
		const prefix = [{ role: "user", timestamp: 1, content: "sys" }];
		const child = [{ role: "user", timestamp: 2, content: "child" }];
		expect(isValidPrefixPointer(createMemoryPointer({ messages: prefix }))).toBe(true);
		const once = composeChildContextMessages(prefix, child);
		expect(once.length).toBe(2);
		// Idempotent when prefix already present.
		expect(composeChildContextMessages(prefix, once).length).toBe(2);
		// Compaction boundary suppresses stale pre-compaction prefix.
		const compacted = [{ role: "compactionSummary", timestamp: 3, summary: "summary" }];
		expect(composeChildContextMessages(prefix, compacted)).toEqual(compacted);
	});

	test("pins append-only history and restores unexpectedStopDetection", () => {
		const vals = new Map([["features.unexpectedStopDetection", "smart"]]);
		const settings = {
			rawValue: (s) => vals.get(s.id),
			writeValue: (s, v) => vals.set(s.id, v),
		};
		expect(pinAppendOnlyHistory(settings)).toBe(true);
		expect(vals.get("compaction.supersedeReads")).toBe(false);
		expect(vals.get("compaction.dropUseless")).toBe(false);
		expect(pinUnexpectedStopDetection(settings, true)).toBe(true);
		expect(vals.get("features.unexpectedStopDetection")).toBe("none");
		expect(pinUnexpectedStopDetection(settings, false)).toBe(true);
		expect(vals.get("features.unexpectedStopDetection")).toBe("smart");
	});
});

describe("activateHerd integration (#1 + #2 + #7)", () => {
	test("shares one CAS ledger between parent and child and emits no #3 guidance", async () => {
		const handlers = new Map();
		const registeredTools = [];
		const toolDefs = new Map();
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: (t) => { registeredTools.push(t.name); toolDefs.set(t.name, t); },
		};
		const trees = createTreeRegistry();
		const api = activateHerd(pi, { trees });

		const parentMgr = { getSessionId: () => "parent" };
		const childMgr = { getSessionId: () => "child" };
		const parentMsgs = [{ role: "user", timestamp: 1, content: "root task" }];
		api.bindChildSession(parentMgr, childMgr, parentMsgs, "You are now in the scope qa-1,");

		// Custom ledger tool is removed so official todo stays unshadowed; yield and task are always registered.
		expect(registeredTools).toEqual(["yield", "task", "onError", "message_agent", "kill_proc", "note"]);

		// Parent writes via shared CAS tree; child immediately sees it.
		api.trees.get(parentMgr).compareAndSwap(0, "parent", "c1", (cur) => ({
			state: { ...cur.state, "/todo/p/a": { text: "from parent" } },
			history: cur.history,
		}));
		expect(api.trees.get(childMgr).read().state["/todo/p/a"].text).toBe("from parent");

		// Child inherits parent prefix lazily in context hook without duplicating.
		const ctxRes = handlers.get("context")({ messages: [{ role: "user", timestamp: 2, content: "child turn" }] }, { sessionManager: childMgr });
		const userTexts = ctxRes.messages.filter((m) => m.role === "user").map((m) => m.content);
		expect(userTexts).toEqual(["root task", "child turn"]);
		// No #3 guidance / DIRECT_PRODUCT_HINT messages injected.
		expect(ctxRes.messages.some((m) => String(m.customType ?? "").includes("guidance"))).toBe(false);
	});

	test("rejects nested async dispatch and task tool calls from bound child sessions", () => {
		const handlers = new Map();
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: () => {},
		};
		const api = activateHerd(pi, { trees: createTreeRegistry() });
		const parentMgr = { getSessionId: () => "parent" };
		const childMgr = { getSessionId: () => "child" };
		api.bindChildSession(parentMgr, childMgr, [{ role: "user", timestamp: 1, content: "root" }]);

		const beforeLedger = api.getScopeLedger();
		const beforeFlight = api.getFlightState();

		const blocked = handlers.get("tool_call")({ toolName: "task", toolCallId: "tc1" }, { sessionManager: childMgr });
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toMatch(/official task tool/i);
		expect(api.getScopeLedger()).toEqual(beforeLedger);
		expect(api.getFlightState()).toEqual(beforeFlight);

		const rootAllowed = handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-root-ok", args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [{ agent: "qa", slug: "root-work", task: "root work" }] } }, { sessionManager: parentMgr });
		expect(rootAllowed?.block).toBeUndefined();
		expect(workCounts(api.getScopeLedger()).running).toBe(0);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
	});

	test("auto-binds child sessions and drives park/drain/stop through official task and agent_end hooks", async () => {
		const handlers = new Map();
		const registeredTools = [];
		const toolDefs = new Map();
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: (t) => { registeredTools.push(t.name); toolDefs.set(t.name, t); },
		};
		const api = activateHerd(pi, { trees: createTreeRegistry() });
		const vals = new Map([["features.unexpectedStopDetection", "smart"]]);
		const settings = {
			rawValue: (s) => vals.get(s.id),
			writeValue: (s, v) => vals.set(s.id, v),
		};
		const parentMgr = { getSessionId: () => "root-s" };
		const childMgr = { getSessionId: () => "sub-s" };

		// 1. Parent starts and establishes root prefix.
		handlers.get("session_start")({}, { sessionManager: parentMgr, settings, session: { agent: { state: { tools: [] } } } });
		handlers.get("context")({ messages: [{ role: "user", timestamp: 1, content: "parent root" }] }, { sessionManager: parentMgr, settings });

		// 2. Child starts with parentSessionManager -> auto-binds #2 prefix & #7 shared CAS tree.
		handlers.get("session_start")({}, { sessionManager: childMgr, parentSessionManager: parentMgr, agent: { kind: "subagent" }, settings, session: { agent: { kind: "subagent", state: { tools: [] } } } });
		expect(registeredTools).toEqual(["yield", "task", "onError", "message_agent", "kill_proc", "note"]);
		api.trees.get(childMgr).compareAndSwap(0, "sub-s", "w1", (cur) => ({
			state: { ...cur.state, "/todo/p/sub": { text: "from auto-bound child" } },
			history: cur.history,
		}));
		expect(api.trees.get(parentMgr).read().state["/todo/p/sub"].text).toBe("from auto-bound child");

		const childCtx = handlers.get("context")({ messages: [{ role: "user", timestamp: 2, content: "child turn" }] }, { sessionManager: childMgr });
		expect(childCtx.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["parent root", "child turn"]);

		// 3. Official task call from child is blocked; from parent is tracked.
		expect(handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-sub" }, { sessionManager: childMgr })?.block).toBe(true);
		handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-root", args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [{ slug: "Scan", agent: "scout", task: "scan files" }] } }, { sessionManager: parentMgr, settings });
		expect(workCounts(api.getScopeLedger()).running).toBe(0);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
		expect(vals.get("features.unexpectedStopDetection")).toBe("none");

		// 4. Official spawn receipt omitting isPending does NOT touch delegated scope; host wakeSources drives await-host.
		handlers.get("tool_result")({ toolName: "task", toolCallId: "tc-root", content: [{ type: "text", text: "spawned" }] }, { sessionManager: parentMgr, settings });
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
		expect(workCounts(api.getScopeLedger()).ready).toBe(0);
		handlers.get("session_stop")({}, { sessionManager: parentMgr, settings, session: { wakeSources: {} } });
		expect(vals.get("features.unexpectedStopDetection")).toBe("none");

		// 5. Yield sync role; without host wakeSources, session_stop lifts stop-detection suppression and settles delegated.
		await toolDefs.get("yield").execute("y-fg", { data: "fg done" }, null, null, { sessionManager: parentMgr });
		handlers.get("session_stop")({}, { sessionManager: parentMgr, settings });
		expect(vals.get("features.unexpectedStopDetection")).toBe("smart");
		expect(workCounts(api.getScopeLedger()).delegated).toBe(0);
		expect(workCounts(api.getScopeLedger()).delivered).toBe(1);
	});

	test("attaches projected prefix during child compaction and retires it permanently afterward", () => {
		const handlers = new Map();
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: () => {},
		};
		activateHerd(pi, { trees: createTreeRegistry() });
		const parentMgr = { getSessionId: () => "p-compact" };
		const childMgr = { getSessionId: () => "c-compact" };

		handlers.get("session_start")({}, { sessionManager: parentMgr, session: { agent: { state: { tools: [] } } } });
		handlers.get("context")({ messages: [{ role: "user", timestamp: 1, content: "parent context" }] }, { sessionManager: parentMgr });
		handlers.get("session_start")({}, { sessionManager: childMgr, parentSessionManager: parentMgr, agent: { kind: "subagent" }, session: { agent: { kind: "subagent", state: { tools: [] } } } });

		// Before compaction: prefix is projected lazily.
		const preCtx = handlers.get("context")({ messages: [{ role: "user", timestamp: 2, content: "child turn" }] }, { sessionManager: childMgr });
		expect(preCtx.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["parent context", "child turn"]);

		// During compaction: projected prefix is attached to messagesToSummarize.
		const compactPrep = handlers.get("session_before_compact")({ preparation: { messagesToSummarize: [{ role: "user", timestamp: 2, content: "child turn" }] } }, { sessionManager: childMgr });
		expect(compactPrep.preparation.messagesToSummarize.map((m) => m.content)).toEqual(["parent context", "child turn"]);

		// After compaction completes: prefix pointer is retired and no longer mechanically attached.
		handlers.get("session_compact")({}, { sessionManager: childMgr });
		const postCtx = handlers.get("context")({ messages: [{ role: "user", timestamp: 3, content: "after compact" }] }, { sessionManager: childMgr });
		expect(postCtx.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["after compact"]);
	});

	test("does not falsely retire child prefix when echoed context starts with parent compactionSummary, and clears stale parent cache on parent compact", () => {
		const handlers = new Map();
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: () => {},
		};
		activateHerd(pi, { trees: createTreeRegistry() });
		let parentBuilt = [
			{ role: "compactionSummary", timestamp: 1, summary: "summary-v1" },
			{ role: "user", timestamp: 2, content: "parent-v1" },
		];
		const parentMgr = {
			getSessionId: () => "p-multi",
			buildSessionContext: () => ({ messages: parentBuilt }),
		};
		const childMgr = { getSessionId: () => "c-multi" };

		handlers.get("session_start")({}, { sessionManager: parentMgr, session: { agent: { state: { tools: [] } } } });
		handlers.get("context")({ messages: parentBuilt }, { sessionManager: parentMgr });

		// Parent compacts again to summary-v2; session_compact clears stale parentMessagesByMgr.
		parentBuilt = [
			{ role: "compactionSummary", timestamp: 3, summary: "summary-v2" },
			{ role: "user", timestamp: 4, content: "parent-v2" },
		];
		handlers.get("session_compact")({}, { sessionManager: parentMgr });

		// Child spawned before parent emits its next context event must still get summary-v2.
		handlers.get("session_start")({}, { sessionManager: childMgr, parentSessionManager: parentMgr, agent: { kind: "subagent" }, session: { agent: { kind: "subagent", state: { tools: [] } } } });
		const turn1 = handlers.get("context")({ messages: [{ role: "user", timestamp: 5, content: "child-1" }] }, { sessionManager: childMgr });
		expect(turn1.messages.filter((m) => m.role === "compactionSummary" || m.role === "user").map((m) => m.role === "compactionSummary" ? m.summary : m.content)).toEqual(["summary-v2", "parent-v2", "child-1"]);

		// Turn 2 echoes the composed context including parent's compactionSummary -> must NOT retire prefix.
		const turn2 = handlers.get("context")({ messages: [...parentBuilt, { role: "user", timestamp: 5, content: "child-1" }] }, { sessionManager: childMgr });
		expect(turn2.messages.filter((m) => m.role === "compactionSummary" || m.role === "user").map((m) => m.role === "compactionSummary" ? m.summary : m.content)).toEqual(["summary-v2", "parent-v2", "child-1"]);

		// Turn 3 passes only child's own messages -> inherited parent prefix must still be present.
		const turn3 = handlers.get("context")({ messages: [{ role: "user", timestamp: 6, content: "child-2" }] }, { sessionManager: childMgr });
		expect(turn3.messages.filter((m) => m.role === "compactionSummary" || m.role === "user").map((m) => m.role === "compactionSummary" ? m.summary : m.content)).toEqual(["summary-v2", "parent-v2", "child-2"]);
	});

	test("augments all runtime tools including todo and unknown tools and strips metadata on execute", () => {
		const handlers = new Map();
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: () => {},
		};
		activateHerd(pi, { trees: createTreeRegistry() });
		const seen = [];
		const todoTool = {
			name: "todo",
			parameters: { type: "object", properties: { op: { type: "string" } }, required: ["op"], additionalProperties: false },
			execute: (_id, args) => { seen.push(["todo", args]); return "ok"; },
		};
		const unknownTool = {
			name: "mcp_custom_widget",
			parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
			execute: (_id, args) => { seen.push(["mcp_custom_widget", args]); return "ok"; },
		};
		const mgr = { getSessionId: () => "all-tools" };
		handlers.get("session_start")({}, { sessionManager: mgr, session: { agent: { state: { tools: [todoTool, unknownTool] } } } });

		for (const tool of [todoTool, unknownTool]) {
			expect(tool.parameters.properties.hindsight).toBeDefined();
			expect(tool.parameters.properties.canonicalLinchpinCombination).toBeDefined();
			expect(tool.parameters.properties.linchpinElaboration).toBeDefined();
			expect(tool.parameters.required).toContain("hindsight");
			expect(tool.parameters.required).toContain("canonicalLinchpinCombination");
			expect(tool.parameters.required).toContain("linchpinElaboration");
		}

		todoTool.execute("1", {
			op: "view",
			hindsight: { op: "INTO", axes: {} },
			canonicalLinchpinCombination: [],
			linchpinElaboration: "none",
		});
		unknownTool.execute("2", {
			value: "x",
			hindsight: { op: "INTO", axes: {} },
			canonicalLinchpinCombination: [],
			linchpinElaboration: "none",
		});
		expect(seen).toEqual([
			["todo", { op: "view" }],
			["mcp_custom_widget", { value: "x" }],
		]);
	});

	test("reflect supports orthogonal INTO and REPLACE over axes and rejects legacy PUT", () => {
		expect(() => hindsightSchema(z)).not.toThrow();
		let state = make();
		state = reflect(state, { op: "INTO", axes: { scope: ["a", "b"] } });
		state = reflect(state, { op: "INTO", axes: { scope: ["c"], mode: ["fast"] } });
		expect(state["/hindsight/scope/a"]?.text).toBe("a");
		expect(state["/hindsight/scope/b"]?.text).toBe("b");
		expect(state["/hindsight/scope/c"]?.text).toBe("c");
		expect(state["/hindsight/mode/fast"]?.text).toBe("fast");

		state = reflect(state, { op: "REPLACE", axes: { mode: ["strict"] } });
		expect(state["/hindsight/scope/a"]).toBeUndefined();
		expect(state["/hindsight/mode/fast"]).toBeUndefined();
		expect(state["/hindsight/mode/strict"]?.text).toBe("strict");

		const unchanged = reflect(state, { op: "INTO", axes: {} });
		expect(unchanged).toEqual(state);

		expect(() => reflect(state, "sorry")).toThrow(/Invalid hindsight operation/);
		expect(() => reflect(state, { op: "PUT", path: "/mode/legacy" })).toThrow(/Invalid hindsight operation/);
		expect(() => reflect(state, { op: "INTO", axes: { mode: ["ok"] }, extra: true })).toThrow(/INTO needs axes/);
		expect(() => reflect(state, { op: "INTO", axes: { "BadSlug": ["x"] } })).toThrow(/axis slug/);
	});

	test("moveFrom renames an existing subscope across roles in one flat namespace under steer semantics", () => {
		// 1. Schema / validation checks.
		const valid = classifyTaskCall({
			context: "shared",
			sync: { agent: "qa", slug: "verify", task: "verify" },
			async: [{ agent: "qa", slug: "api-audit", moveFrom: "api-map", task: "audit auth" }],
		});
		expect(valid.kind).toBe("herd");
		expect(valid.async[0].moveFrom).toBe("api-map");

		const sameSlug = classifyTaskCall({
			context: "",
			sync: { agent: "qa", slug: "x", moveFrom: "x", task: "noop" },
			async: [],
		});
		expect(sameSlug.kind).toBe("invalid");
		expect(sameSlug.message).toMatch(/differ from slug/i);

		const emptyMove = classifyTaskCall({
			context: "",
			sync: { agent: "qa", slug: "x", moveFrom: "   ", task: "noop" },
			async: [],
		});
		expect(emptyMove.kind).toBe("invalid");

		// 2. Shared flat namespace (no role prefix) & cross-role rename (scout -> devops).
		let ledger = createScopeLedger();
		const reg = registerScope(ledger, { task: "map", name: "api-map", role: "scout", now: 100 });
		expect(reg.scopeId).toBe("api-map");
		const ptr = createMemoryPointer({ messages: [{ role: "user", content: "root" }] });
		ledger = attachPrefixPointer(reg.ledger, reg.scopeId, ptr);
		ledger = markScopeReady(ledger, reg.scopeId, { prose: ["initial"] });
		// Different role with same slug shares the namespace and deduplicates with suffix.
		const dup = registerScope(ledger, { task: "other", name: "api-map", role: "qa", now: 150 });
		expect(dup.scopeId).toBe("api-map-2");

		const missing = renameScope(ledger, { fromSlug: "nope", toSlug: "new-slug" });
		expect(missing.ok).toBe(false);
		const renamed = renameScope(ledger, { fromSlug: "api-map", toSlug: "api-audit", task: "audit auth", role: "devops", now: 200 });
		expect(renamed.ok).toBe(true);
		expect(renamed.oldScopeId).toBe("api-map");
		expect(renamed.scopeId).toBe("api-audit");
		expect(renamed.record.role).toBe("devops");
		expect(renamed.record.movedFrom).toBe("api-map");
		expect(renamed.record.prefixPointer).toEqual(ptr);
		expect(renamed.record.status).toBe("running");
		expect(renamed.ledger.readyQueue).toEqual([]);
		expect(renamed.ledger.scopes["api-map"]).toBeUndefined();

		// 3. tool_call hook blocks unknown moveFrom and steers known moveFrom across roles.
		const handlers = new Map();
		const pi = { zod: z, on: (evt, fn) => handlers.set(evt, fn), registerTool: () => {} };
		const api = activateHerd(pi, { trees: createTreeRegistry() });
		const rootMgr = { getSessionId: () => "root-move" };
		const firstOk = handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-first", args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [{ agent: "scout", slug: "api-map", task: "map files" }] } }, { sessionManager: rootMgr });
		expect(firstOk?.block).toBeUndefined();
		const blocked = handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-bad", args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [{ agent: "qa", slug: "z", moveFrom: "ghost", task: "t" }] } }, { sessionManager: rootMgr });
		expect(blocked?.block).toBe(true);
		const okMove = handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-ok", args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [{ agent: "qa", slug: "api-final", moveFrom: "api-map", task: "finish" }] } }, { sessionManager: rootMgr });
		expect(okMove?.block).toBeUndefined();
		expect(api.getScopeLedger().scopes["api-map"]).toBeUndefined();
		expect(api.getScopeLedger().scopes["api-final"].role).toBe("qa");
		expect(api.getScopeLedger().scopes["api-final"].status).toBe("delegated");
	});

	test("tool_result appends unseen canonicalLinchpinCombination and linchpinElaboration from other sessions", () => {
		const handlers = new Map();
		const pi = { zod: z, on: (evt, fn) => handlers.set(evt, fn), registerTool: () => {} };
		const api = activateHerd(pi, { trees: createTreeRegistry() });
		const makeSession = (id) => {
			const entries = [];
			const mgr = {
				getSessionId: () => id,
				getBranch: () => entries,
				appendCustomEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
			};
			const agent = {
				state: {
					tools: [{
						name: "read",
						parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
						execute: async () => ({}),
					}],
				},
			};
			const ctx = { sessionManager: mgr, session: { agent, settings: {} } };
			handlers.get("session_start")({}, ctx);
			return { entries, ctx, mgr };
		};
		const runCall = (sess, callId, hindsightArg, combination, elaboration) => {
			handlers.get("assistant_message")({
				message: {
					role: "assistant",
					content: [{
						type: "toolCall",
						id: callId,
						name: "read",
						arguments: {
							path: "a",
							hindsight: hindsightArg,
							canonicalLinchpinCombination: combination,
							linchpinElaboration: elaboration,
						},
					}],
				},
			}, sess.ctx);
			handlers.get("tool_call")({ toolName: "read", toolCallId: callId, args: {} }, sess.ctx);
			handlers.get("tool_result")({ toolName: "read", toolCallId: callId, content: [{ type: "text", text: "ok" }] }, sess.ctx);
			const snaps = sess.entries.filter((x) => x.customType === "herd-snapshot");
			return snaps[snaps.length - 1]?.data?.text ?? "";
		};
		const sessA = makeSession("sess-a");
		const sessB = makeSession("sess-b");
		api.bindChildSession(sessA.mgr, sessB.mgr, []);
		const snapA1 = runCall(sessA, "c-a1", { op: "INTO", axes: { scope: ["alpha"] } }, ["/scope/alpha"], "alpha edge case");
		expect(snapA1).not.toContain("Unseen tricky notes:");
		expect(snapA1).not.toContain("alpha edge case");
		const snapB1 = runCall(sessB, "c-b1", { op: "INTO", axes: { scope: ["beta"] } }, ["/scope/beta"], "beta edge case");
		expect(snapB1).toContain("Unseen tricky notes:");
		expect(snapB1).toContain("[sess-a]");
		expect(snapB1).toContain("/scope/alpha");
		expect(snapB1).toContain("alpha edge case");
		expect(snapB1).not.toContain("beta edge case");
		const snapB2 = runCall(sessB, "c-b2", { op: "INTO", axes: { scope: ["gamma"] } }, ["/scope/gamma"], "gamma edge case");
		expect(snapB2).not.toContain("Unseen tricky notes:");
		expect(snapB2).not.toContain("alpha edge case");
		const snapA2 = runCall(sessA, "c-a2", { op: "INTO", axes: { scope: ["delta"] } }, ["/scope/delta"], "delta edge case");
		expect(snapA2).toContain("Unseen tricky notes:");
		expect(snapA2).toContain("beta edge case");
		expect(snapA2).toContain("gamma edge case");
		expect(snapA2).not.toContain("alpha edge case");
		expect(snapA2).not.toContain("delta edge case");
	});

	test("handles sync-only task, same-callId pending->final, multi-async atomicity, error/empty completion, and normalized duplicate combinations", () => {
		// 1. checkNovelCombination normalizes /axis/value vs /hindsight/axis/value.
		const st = reflect(make(), { op: "INTO", axes: { scope: ["alpha", "beta"] } });
		expect(checkNovelCombination(st, ["/scope/alpha"], [])).toEqual(["/hindsight/scope/alpha"]);
		expect(() => checkNovelCombination(st, ["/hindsight/scope/alpha"], [["/scope/alpha"]])).toThrow(/already considered/i);
		expect(() => checkNovelCombination(st, ["/scope/alpha"], [["/hindsight/scope/alpha"]])).toThrow(/already considered/i);

		// 2. activateHerd task lifecycle regressions.
		const handlers = new Map();
		const pi = { zod: z, on: (evt, fn) => handlers.set(evt, fn), registerTool: () => {} };
		const api = activateHerd(pi, { trees: createTreeRegistry() });
		const vals = new Map([["features.unexpectedStopDetection", "smart"]]);
		const settings = { rawValue: (s) => vals.get(s.id), writeValue: (s, v) => vals.set(s.id, v) };
		const mgr = { getSessionId: () => "sync-audit" };

		// sync-only task does NOT register a running background scope, and agent_end returns block.
		handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-sync-only", args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [] } }, { sessionManager: mgr, settings });
		expect(workCounts(api.getScopeLedger()).running).toBe(0);
		const blockRes = handlers.get("session_stop")({}, { sessionManager: mgr, settings });
		expect(blockRes?.decision).toBe("block");
		expect(vals.get("features.unexpectedStopDetection")).toBe("smart");

		// Multi-async: partial invalid moveFrom rolls back atomically.
		const badMulti = handlers.get("tool_call")({
			toolName: "task",
			toolCallId: "tc-bad-multi",
			args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [{ agent: "scout", slug: "m1", task: "ok" }, { agent: "qa", slug: "m2", moveFrom: "missing", task: "bad" }] },
		}, { sessionManager: mgr, settings });
		expect(badMulti?.block).toBe(true);
		expect(workCounts(api.getScopeLedger()).running).toBe(0);

		// Multi-async: official async scopes are immediately delegated; tool_result never mutates them.
		handlers.get("tool_call")({
			toolName: "task",
			toolCallId: "tc-multi",
			args: { context: "", sync: { agent: "qa", slug: "fg", task: "run fg" }, async: [{ agent: "scout", slug: "a1", task: "one" }, { agent: "qa", slug: "a2", task: "two" }] },
		}, { sessionManager: mgr, settings });
		expect(workCounts(api.getScopeLedger()).running).toBe(0);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(2);
		handlers.get("tool_result")({ toolName: "task", toolCallId: "tc-multi", content: [{ type: "text", text: "spawned" }] }, { sessionManager: mgr, settings });
		handlers.get("tool_result")({ toolName: "task", toolCallId: "tc-multi", isPending: true }, { sessionManager: mgr, settings });
		handlers.get("tool_result")({ toolName: "task", toolCallId: "tc-multi", isError: true, content: [] }, { sessionManager: mgr, settings });
		expect(workCounts(api.getScopeLedger()).running).toBe(0);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(2);
		expect(workCounts(api.getScopeLedger()).ready).toBe(0);
		expect(api.getScopeLedger().scopes["a1"].status).toBe("delegated");
		expect(api.getScopeLedger().scopes["a2"].status).toBe("delegated");
	});

	test("yield tool is always registered and clears sync block and forwards child summary", async () => {
		const handlers = new Map();
		const tools = [];
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: (t) => tools.push(t),
		};
		const api = activateHerd(pi, { trees: createTreeRegistry() });
		const yieldTool = tools.find((t) => t.name === "yield");
		expect(yieldTool).toBeDefined();
		expect(yieldTool.loadMode).toBe("essential");
		expect(tools.some((t) => t.name === "ledger")).toBe(false);

		const parentMgr = { getSessionId: () => "yield-parent" };
		const childMgr = { getSessionId: () => "yield-child" };
		api.bindChildSession(parentMgr, childMgr, []);

		// Sync-only task blocks agent_end until yield clears syncActiveByMgr.
		handlers.get("tool_call")({
			toolName: "task",
			toolCallId: "tc-y-sync",
			args: { context: "", sync: { agent: "qa", slug: "fg", task: "check" }, async: [] },
		}, { sessionManager: parentMgr });
		expect(handlers.get("session_stop")({}, { sessionManager: parentMgr })?.decision).toBe("block");

		const res = await yieldTool.execute("y1", { data: "role done" }, null, null, { sessionManager: parentMgr });
		expect(res.content[0].text).toBe("Yielded: role done");
		expect(res.details).toEqual({ status: "success", type: ["sync-scope"] });
		expect(handlers.get("session_stop")({}, { sessionManager: parentMgr })?.decision).toBeUndefined();

		// Child session can also call yield and deliver its summary to parent context.
		await yieldTool.execute("y2", { data: "child findings" }, null, null, { sessionManager: childMgr });
		const ctxRes = handlers.get("context")({ messages: [{ role: "user", timestamp: 1, content: "hi" }] }, { sessionManager: parentMgr });
		const reports = ctxRes.messages.filter((m) => m.customType === "herd-worker-report");
		expect(reports.length).toBe(1);
		expect(reports[0].content).toContain("child findings");
	});

	test("binds task tool schema to taskParameters (with sync/async) and translates calls to native task", async () => {
		const handlers = new Map();
		const tools = new Map();
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: (t) => tools.set(t.name, t),
		};
		activateHerd(pi, { trees: createTreeRegistry() });
		const seen = [];
		const taskTool = tools.get("task");
		const mgr = { getSessionId: () => "task-schema-root" };
		const toolCtx = {
			sessionManager: mgr,
			invokeTool: (params) => { seen.push(params); return { content: [{ type: "text", text: "spawned" }] }; },
		};
		handlers.get("session_start")({}, { sessionManager: mgr, session: { agent: { state: { tools: [taskTool] } } } });

		expect(taskTool.parameters.properties.sync).toBeDefined();
		expect(taskTool.parameters.properties.async).toBeDefined();
		expect(taskTool.parameters.required).toContain("sync");
		expect(taskTool.parameters.required).toContain("async");
		expect(taskTool.parameters.properties.hindsight).toBeDefined();

		const bad = await taskTool.execute("t0", {
			context: "c",
			sync: { agent: "qa", slug: "fg", task: "run", model: "cheap" },
			async: [],
			hindsight: { op: "INTO", axes: {} },
			canonicalLinchpinCombination: [],
			linchpinElaboration: "none",
		}, null, null, toolCtx);
		expect(bad.isError).toBe(true);
		expect(bad.details.code).toBe("MODEL_OVERRIDE_FORBIDDEN");
		expect(seen.length).toBe(0);

		const syncOnly = await taskTool.execute("t1", {
			context: "c",
			sync: { agent: "qa", slug: "fg", task: "run" },
			async: [],
			hindsight: { op: "INTO", axes: {} },
			canonicalLinchpinCombination: [],
			linchpinElaboration: "none",
		}, null, null, toolCtx);
		expect(syncOnly.content[0].text).toContain("fg");
		expect(seen.length).toBe(0);

		await taskTool.execute("t2", {
			context: "shared",
			sync: { agent: "qa", slug: "fg", task: "verify" },
			async: [{ agent: "scout", slug: "map", task: "map files" }],
			hindsight: { op: "INTO", axes: {} },
			canonicalLinchpinCombination: [],
			linchpinElaboration: "none",
		}, null, null, toolCtx);
		expect(seen.length).toBe(1);
		expect(seen[0].context).toBe("shared");
		expect(seen[0].wake).toBe("all");
		expect(seen[0].tasks).toEqual([{ agent: "task", name: "map", solutionSpace: "standard", outputSchema: {}, task: "shared\n\nmap files" }]);
	});
});
