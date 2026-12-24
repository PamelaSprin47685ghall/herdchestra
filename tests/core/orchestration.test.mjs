import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskParameters, classifyTaskCall } from "../../src/core/task-dispatch.mjs";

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
import { apply } from "../../src/core/ledger.mjs";

describe("shared ledger tree & CAS (#7)", () => {
	test("detects stale revision conflicts and deduplicates (source, call)", () => {
		const store = openSharedLedger(null);
		const r1 = store.compareAndSwap(0, "parent", "c1", (cur) => {
			const out = apply(cur.state, { op: "PUT", path: "/todo/build/init", body: { text: "init" } });
			return { state: out.state, history: cur.history };
		});
		expect(r1.applied).toBe(true);
		expect(r1.revision).toBe(1);

		// Stale writer sees revision 0 while head is 1 -> conflict, no overwrite.
		const stale = store.compareAndSwap(0, "child", "c2", (cur) => {
			const out = apply(cur.state, { op: "PUT", path: "/todo/build/qa", body: { text: "qa" } });
			return { state: out.state, history: cur.history };
		});
		expect(stale.applied).toBe(false);
		expect(stale.conflict).toBe(true);
		expect(stale.currentRevision).toBe(1);

		// Retry on current revision 1 succeeds and preserves parent's write.
		const retried = store.compareAndSwap(1, "child", "c2", (cur) => {
			const out = apply(cur.state, { op: "PUT", path: "/todo/build/qa", body: { text: "qa" } });
			return { state: out.state, history: cur.history };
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
				const out = apply(cur.state, { op: "PUT", path: "/todo/p/a", body: { text: "A" } });
				return { state: out.state, history: cur.history };
			});
			expect(a.revision).toBe(1);
			const bStale = s2.compareAndSwap(0, "child", "t2", (cur) => ({
				state: apply(cur.state, { op: "PUT", path: "/todo/p/b", body: { text: "B" } }).state,
				history: cur.history,
			}));
			expect(bStale.conflict).toBe(true);
			const bOk = s2.compareAndSwap(1, "child", "t2", (cur) => ({
				state: apply(cur.state, { op: "PUT", path: "/todo/p/b", body: { text: "B" } }).state,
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
			sync: { agent: "qa", task: "verify", solutionSpace: "narrow", model: "cheap" },
			async: [],
		});
		expect(bad.kind).toBe("invalid");
		expect(bad.code).toBe("MODEL_OVERRIDE_FORBIDDEN");

		const ok = classifyTaskCall({
			context: "shared",
			sync: { agent: "qa", task: "check edge cases", solutionSpace: "narrow" },
			async: [{ agent: "scout", name: "ApiMap", task: "map files", solutionSpace: "broad" }],
		});
		expect(ok.kind).toBe("herd");
		expect(ok.async[0].role).toBe("scout");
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
		expect(workCounts(ledger)).toEqual({ running: 1, ready: 0, delivered: 0, total: 1 });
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
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: (t) => registeredTools.push(t.name),
		};
		const trees = createTreeRegistry();
		const api = activateHerd(pi, { trees });

		const parentMgr = { getSessionId: () => "parent" };
		const childMgr = { getSessionId: () => "child" };
		const parentMsgs = [{ role: "user", timestamp: 1, content: "root task" }];
		api.bindChildSession(parentMgr, childMgr, parentMsgs, "You are now in the scope qa-1,");

		// Custom ledger tool is removed so official todo stays unshadowed.
		expect(registeredTools).toEqual([]);

		// Parent writes via shared CAS tree; child immediately sees it.
		api.trees.get(parentMgr).compareAndSwap(0, "parent", "c1", (cur) => ({
			state: apply(cur.state, { op: "PUT", path: "/todo/p/a", body: { text: "from parent" } }).state,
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
		let taskCalls = 0;
		const executeTask = (req) => {
			taskCalls += 1;
			return { dispatched: true, role: req.role };
		};

		expect(() => api.dispatchAsync("nested work", { callerManager: childMgr, executeTask })).toThrow(/outer layer/i);
		expect(taskCalls).toBe(0);
		expect(api.getScopeLedger()).toEqual(beforeLedger);
		expect(api.getFlightState()).toEqual(beforeFlight);

		expect(() => api.dispatchAsync("root work without callback", { callerManager: parentMgr })).toThrow(/executeTask/i);
		expect(taskCalls).toBe(0);
		expect(api.getScopeLedger()).toEqual(beforeLedger);
		expect(api.getFlightState()).toEqual(beforeFlight);

		const blocked = handlers.get("tool_call")({ toolName: "task", toolCallId: "tc1" }, { sessionManager: childMgr });
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toMatch(/official task tool/i);

		const rootAllowed = api.dispatchAsync("root work", { callerManager: parentMgr, executeTask });
		expect(taskCalls).toBe(1);
		expect(rootAllowed.taskResult).toEqual({ dispatched: true, role: "qa" });
		expect(typeof rootAllowed.scopeId).toBe("string");
		expect(workCounts(api.getScopeLedger()).running).toBe(1);
	});

	test("auto-binds child sessions and drives park/drain/stop through official task and agent_end hooks", async () => {
		const handlers = new Map();
		const registeredTools = [];
		const pi = {
			zod: z,
			on: (evt, fn) => handlers.set(evt, fn),
			registerTool: (t) => registeredTools.push(t.name),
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
		expect(registeredTools).toEqual([]);
		api.trees.get(childMgr).compareAndSwap(0, "sub-s", "w1", (cur) => ({
			state: apply(cur.state, { op: "PUT", path: "/todo/p/sub", body: { text: "from auto-bound child" } }).state,
			history: cur.history,
		}));
		expect(api.trees.get(parentMgr).read().state["/todo/p/sub"].text).toBe("from auto-bound child");

		const childCtx = handlers.get("context")({ messages: [{ role: "user", timestamp: 2, content: "child turn" }] }, { sessionManager: childMgr });
		expect(childCtx.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["parent root", "child turn"]);

		// 3. Official task call from child is blocked; from parent is tracked.
		expect(handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-sub" }, { sessionManager: childMgr })?.block).toBe(true);
		handlers.get("tool_call")({ toolName: "task", toolCallId: "tc-root", args: { tasks: [{ name: "Scan", agent: "scout", task: "scan files" }] } }, { sessionManager: parentMgr, settings });
		expect(workCounts(api.getScopeLedger()).running).toBe(1);
		expect(vals.get("features.unexpectedStopDetection")).toBe("none");

		// 4. Async pending result -> agent_end parks and keeps unexpectedStopDetection suppressed.
		handlers.get("tool_result")({ toolName: "task", toolCallId: "tc-root-pending", isPending: true }, { sessionManager: parentMgr, settings });
		handlers.get("agent_end")({}, { sessionManager: parentMgr, settings });
		expect(api.getFlightState().phase).toBe("parked");
		expect(vals.get("features.unexpectedStopDetection")).toBe("none");

		// 5. Official task result arrives -> agent_end drains report and context delivers it to parent.
		handlers.get("tool_result")({ toolName: "task", toolCallId: "tc-root", content: [{ type: "text", text: "All checks passed." }] }, { sessionManager: parentMgr, settings });
		handlers.get("agent_end")({}, { sessionManager: parentMgr, settings });
		expect(workCounts(api.getScopeLedger()).delivered).toBe(1);
		expect(vals.get("features.unexpectedStopDetection")).toBe("smart");

		const wakeCtx = handlers.get("context")({ messages: [{ role: "user", timestamp: 3, content: "continue" }] }, { sessionManager: parentMgr });
		const delivered = wakeCtx.messages.filter((m) => m.customType === "herd-worker-report");
		expect(delivered.length).toBe(1);
		expect(delivered[0].content).toContain("All checks passed.");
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
});
