import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { activateHerd, methodology, claudeMethodology } from "../../src/host/activate.mjs";
import { isClaudeModel } from "../../src/core/methodology.mjs";
import { createTreeRegistry } from "../../src/host/shared-ledger.mjs";
import { TERMINAL_RESULT } from "../../src/host/tool-augmentation.mjs";
import { createScopeLedger, registerScope, markScopeReady, drainReadyReports, serializeScopeLedger, workCounts } from "../../src/core/scope-ledger.mjs";
import { checkpointSnapshot } from "../../src/core/state-delta.mjs";

function makePi(extra = {}) {
	const handlers = new Map();
	const tools = new Map();
	return {
		zod: z,
		...extra,
		on(evt, fn) {
			if (!handlers.has(evt)) handlers.set(evt, []);
			handlers.get(evt).push(fn);
		},
		registerTool(def) {
			tools.set(def.name, def);
		},
		emit(evt, event = {}, ctx = {}) {
			let out;
			for (const fn of handlers.get(evt) ?? []) {
				const r = fn(event, ctx);
				if (r !== undefined) out = r;
			}
			return out;
		},
		tools,
		handlers,
	};
}

function makeManager(id, { sessionFile = null, parentSession = null, branch = [] } = {}) {
	const entries = [...branch];
	return {
		entries,
		getSessionId: () => id,
		getSessionFile: () => sessionFile,
		getHeader: () => (parentSession ? { parentSession } : {}),
		getBranch: () => entries,
		appendCustomEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
		flushSync: () => {},
	};
}

function makeSettings() {
	const vals = new Map([["features.unexpectedStopDetection", "smart"]]);
	return {
		vals,
		rawValue: (s) => vals.get(s.id),
		writeValue: (s, v) => vals.set(s.id, v),
	};
}

describe("before_agent_start prompt inheritance", () => {
	for (const viaFile of [true, false]) {
		test(`overwrites child prompt 1:1 via ${viaFile ? "session file" : "parent manager"} across activations`, () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herd-prompt-"));
			try {
				const file = viaFile ? path.join(dir, "parent.jsonl") : null;
				if (file) fs.writeFileSync(file, JSON.stringify({ type: "session", id: "parent" }) + "\n");
				const parent = makePi();
				const child = makePi();
				activateHerd(parent, { status: false });
				activateHerd(child, { status: false });
				const manager = makeManager("parent", { sessionFile: file });
				const main = { sessionManager: manager, session: { agent: { state: { tools: [] } } } };
				const sub = {
					sessionManager: makeManager("child", { parentSession: file }),
					session: { agent: { state: { tools: [] } } },
					...(viaFile ? {} : { parentSessionManager: manager }),
				};
				const start = (blocks) => parent.emit("before_agent_start", { systemPrompt: blocks }, main);
				const inherit = (prompt = ["child"]) => child.emit("before_agent_start", { systemPrompt: prompt }, sub);
				parent.emit("session_start", {}, main);
				const expected = ["base", "<repo-rules>\nwindow hint\n</repo-rules>", "tail"];
				const input = [...expected];
				const parentPrompt = start(input)?.systemPrompt;
				expect(parentPrompt?.[0]).toContain("herdchestra:system-prompt");
				expect(parentPrompt?.slice(1)).toEqual(expected);
				input.push("later parent edit");
				child.emit("session_start", {}, sub);
				const result = inherit()?.systemPrompt;
				expect(result).toEqual(parentPrompt);
				result.push("child edit");
				expect(inherit("child string")?.systemPrompt).toEqual(parentPrompt);
				const emptyParent = start([])?.systemPrompt;
				const afterClear = inherit()?.systemPrompt;
				expect(afterClear).toEqual(emptyParent);
				const stringParent = start("parent string")?.systemPrompt;
				expect(stringParent).toContain("herdchestra:system-prompt");
				expect(inherit(["child"])?.systemPrompt).toBe(stringParent);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

describe("OMP real host contract regressions (all 11 v10-alpha fixes)", () => {
	test("P0 #1: cross-activation parent + child closures bind via parentSession + SQLite sidecar", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herd-p0-1-"));
		const parentFile = path.join(dir, "parent.jsonl");
		fs.writeFileSync(
			parentFile,
			[
				JSON.stringify({ type: "session", id: "parent-s" }),
				JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", timestamp: 1, content: "parent disk prompt" } }),
			].join("\n") + "\n",
			"utf8",
		);

		try {
			// Parent closure (no options.trees, no options.treePath)
			const piParent = makePi();
			activateHerd(piParent, { status: false });
			const parentMgr = makeManager("parent-s", { sessionFile: parentFile });
			const readToolP = {
				name: "read",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			};
			const parentSession = {
				sessionManager: parentMgr,
				agent: { promptCacheKey: "cache-key-parent-1", state: { tools: [readToolP] } },
			};
			const parentCtx = { session: parentSession, sessionManager: parentMgr };
			piParent.emit("session_start", {}, parentCtx);
			piParent.emit("context", { messages: [{ role: "user", timestamp: 1, content: "parent disk prompt" }] }, parentCtx);

			const model = { api: "anthropic-messages", provider: "anthropic", id: "claude-sonnet" };
			const parentWireTools = [
				{ name: "task", description: "parent task", input_schema: { type: "object" } },
				{ name: "yield", description: "parent yield", input_schema: { type: "object" } },
				{ name: "goal", description: "parent goal", input_schema: { type: "object" } },
				{ name: "read", description: "parent read", input_schema: { type: "object" } },
			];
			piParent.emit(
				"before_provider_request",
				{ model, payload: { model: "claude-sonnet", messages: [{ role: "user", content: "hi" }], tools: parentWireTools } },
				parentCtx,
			);

			// Parent commits a hindsight + tricky note to the sidecar SQLite DB
			piParent.emit("assistant_message", {
				message: {
					role: "assistant",
					content: [{
						type: "toolCall",
						id: "p-tc-1",
						name: "read",
						arguments: {
							path: "a.js",
							hindsight: { op: "INTO", axes: { mode: ["disk", "mem"] } },
							canonicalLinchpinCombination: ["/mode/disk"],
							linchpinElaboration: "parent disk edge case",
						},
					}],
				},
			}, parentCtx);
			piParent.emit("tool_call", { toolName: "read", toolCallId: "p-tc-1", args: { path: "a.js" } }, parentCtx);
			piParent.emit("tool_result", { toolName: "read", toolCallId: "p-tc-1", content: [] }, parentCtx);
			expect(fs.existsSync(parentFile + ".herd-work-notes.sqlite")).toBe(true);

			// Brand-new child activateHerd() closure — linked ONLY via parentSession header + depth/parentId
			const piChild = makePi();
			activateHerd(piChild, { status: false });
			const childMgr = makeManager("child-s", { parentSession: parentFile });
			const readToolC = {
				name: "read",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			};
			const childSession = {
				sessionManager: childMgr,
				agent: { parentId: "parent-agent", depth: 1, state: { tools: [readToolC] } },
			};
			const childCtx = { session: childSession, sessionManager: childMgr };
			piChild.emit("session_start", {}, childCtx);

			// 1) promptCacheKey inherited across closures
			expect(childSession.agent.promptCacheKey).toBe("cache-key-parent-1");

			// 2) Lazy prefix inherited from parent disk JSONL across closures
			const childContextOut = piChild.emit(
				"context",
				{ messages: [{ role: "user", timestamp: 2, content: "child task prompt" }] },
				childCtx,
			);
			expect(childContextOut.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
				"parent disk prompt",
				"child task prompt",
			]);

			// 3) Wire-prefix parity across closures (child omits optional goal)
			const childWireOut = piChild.emit(
				"before_provider_request",
				{
					model,
					payload: {
						model: "claude-sonnet",
						messages: [{ role: "user", content: "hi" }],
						tools: [
							{ name: "read", description: "child read", input_schema: { type: "object" } },
							{ name: "task", description: "child task", input_schema: { type: "object" } },
							{ name: "yield", description: "child yield", input_schema: { type: "object" } },
						],
					},
				},
				childCtx,
			);
			expect(childWireOut?.tools.map((t) => t.name)).toEqual(["task", "yield", "goal", "read"]);

			// 4) Nested async task refusal in child closure (both tool_call and task.execute)
			const blocked = piChild.emit("tool_call", {
				toolName: "task",
				toolCallId: "c-task-1",
				args: { context: "", sync: { agent: "qa", slug: "fg", task: "x" }, async: [] },
			}, childCtx);
			expect(blocked?.block).toBe(true);
			const taskExecRes = await piChild.tools.get("task").execute(
				"c-task-1",
				{ context: "", sync: { agent: "qa", slug: "fg", task: "x" }, async: [] },
				null,
				null,
				childCtx,
			);
			expect(taskExecRes.isError).toBe(true);

			// 5) Shared SQLite hindsight & Unseen tricky notes across closures
			piChild.emit("assistant_message", {
				message: {
					role: "assistant",
					content: [{
						type: "toolCall",
						id: "c-tc-1",
						name: "read",
						arguments: {
							path: "b.js",
							hindsight: { op: "INTO", axes: { mode: ["sqlite"] } },
							canonicalLinchpinCombination: ["/mode/sqlite"],
							linchpinElaboration: "child sqlite finding",
						},
					}],
				},
			}, childCtx);
			piChild.emit("tool_call", { toolName: "read", toolCallId: "c-tc-1", args: { path: "b.js" } }, childCtx);
			piChild.emit("tool_result", { toolName: "read", toolCallId: "c-tc-1", content: [] }, childCtx);
			const childSnap = childMgr.entries.filter((e) => e.customType === "herd-snapshot").at(-1)?.data?.text ?? "";
			expect(childSnap).toContain("mode/disk");
			expect(childSnap).toContain("mode/sqlite");
			expect(childSnap).toContain("Unseen tricky notes:");
			expect(childSnap).toContain("parent disk edge case");

			// Parent sees child's tricky note on its next tool_result
			piParent.emit("before_provider_request", { model, payload: { model: "claude-sonnet", messages: [], tools: parentWireTools } }, parentCtx);
			piParent.emit("assistant_message", {
				message: {
					role: "assistant",
					content: [{
						type: "toolCall",
						id: "p-tc-2",
						name: "read",
						arguments: {
							path: "c.js",
							hindsight: { op: "INTO", axes: {} },
							canonicalLinchpinCombination: ["/mode/mem"],
							linchpinElaboration: "parent follow-up",
						},
					}],
				},
			}, parentCtx);
			piParent.emit("tool_call", { toolName: "read", toolCallId: "p-tc-2", args: { path: "c.js" } }, parentCtx);
			piParent.emit("tool_result", { toolName: "read", toolCallId: "p-tc-2", content: [] }, parentCtx);
			const parentSnap2 = parentMgr.entries.filter((e) => e.customType === "herd-snapshot").at(-1)?.data?.text ?? "";
			expect(parentSnap2).toContain("Unseen tricky notes:");
			expect(parentSnap2).toContain("child sqlite finding");

			// 6) Child session_stop is ignored; child yield forwards { data } to ctx.invokeTool
			expect(piChild.emit("session_stop", {}, childCtx)).toBeUndefined();
			const yieldCalls = [];
			const yieldRes = await piChild.tools.get("yield").execute(
				"c-y-1",
				{ data: { findings: 42 }, hindsight: { op: "INTO", axes: {} }, canonicalLinchpinCombination: [], linchpinElaboration: "done" },
				null,
				null,
				{ ...childCtx, invokeTool: (params, opts) => { yieldCalls.push({ params, opts }); return { content: [{ type: "text", text: "native yield ok" }] }; } },
			);
			expect(yieldRes.content[0].text).toBe("native yield ok");
			expect(yieldCalls).toHaveLength(1);
			expect(yieldCalls[0].params).toEqual({ data: { findings: 42 } });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("P0 #2: task & yield shadow tools call ctx.invokeTool with exact OMP payloads and never recurse when wrapped", async () => {
		const pi = makePi();
		activateHerd(pi, { trees: createTreeRegistry(), status: false });
		const taskDef = pi.tools.get("task");
		const yieldDef = pi.tools.get("yield");

		// Simulate OMP wrapping registered shadow tools in runner wrappers inside a.state.tools
		const wrappedTask = {
			...taskDef,
			execute: (id, args, sig, upd, ctx) => taskDef.execute(id, args, sig, upd, ctx),
		};
		const wrappedYield = {
			...yieldDef,
			execute: (id, args, sig, upd, ctx) => yieldDef.execute(id, args, sig, upd, ctx),
		};

		const mgr = makeManager("omp-shadow-root");
		const session = { sessionManager: mgr, agent: { state: { tools: [wrappedTask, wrappedYield] } } };
		pi.emit("session_start", {}, { session, sessionManager: mgr });

		const invoked = [];
		const signal = { aborted: false };
		const onUpdate = () => {};
		const ctx = {
			session,
			sessionManager: mgr,
			invokeTool: (params, opts) => {
				invoked.push({ params, opts });
				return { content: [{ type: "text", text: "ok" }] };
			},
		};

		const res = await wrappedTask.execute(
			"t1",
			{
				context: "shared ctx",
				sync: { agent: "qa", slug: "fg", task: "fg work" },
				async: [{ agent: "scout", slug: "audit", task: "audit repo" }],
				hindsight: { op: "INTO", axes: {} },
				canonicalLinchpinCombination: [],
				linchpinElaboration: "none",
			},
			signal,
			onUpdate,
			ctx,
		);
		expect(res.content[0].text).toBe("ok");
		expect(invoked).toHaveLength(1);
		expect(invoked[0].params).toEqual({
			context: "shared ctx",
			wake: "all",
			tasks: [{
				agent: "task",
				name: "audit",
				solutionSpace: "standard",
				outputSchema: {},
				task: "shared ctx\n\naudit repo",
			}],
		});
		expect(invoked[0].opts).toEqual({ signal, onUpdate });

		// Error yield in child forwards { error } only (never { summary })
		const childMgr = makeManager("omp-shadow-child", { parentSession: "/tmp/nonexistent-parent.jsonl" });
		const childYieldCalls = [];
		await wrappedYield.execute(
			"y-err",
			{ error: "blocked by missing dep", hindsight: { op: "INTO", axes: {} }, canonicalLinchpinCombination: [], linchpinElaboration: "err" },
			signal,
			onUpdate,
			{
				sessionManager: childMgr,
				invokeTool: (params, opts) => {
					childYieldCalls.push({ params, opts });
					return { content: [{ type: "text", text: "yielded error" }] };
				},
			},
		);
		expect(childYieldCalls).toHaveLength(1);
		expect(childYieldCalls[0].params).toEqual({ error: "blocked by missing dep" });
	});

	test("P0 #3: delegated async scope suppresses continuation, lets goal.execute park with stopLoop:true, and aborts with TERMINAL_RESULT", async () => {
		const pi = makePi();
		const api = activateHerd(pi, { trees: createTreeRegistry(), status: false });
		const mgr = makeManager("p0-3-root");
		const aborts = [];
		const goalTool = {
			name: "goal",
			parameters: { type: "object", properties: { op: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "native goal" }] }),
		};
		const waitTool = {
			name: "wait",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "native wait" }] }),
		};
		const agent = {
			state: { tools: [goalTool, waitTool] },
			abort: (reason) => aborts.push(reason),
			hasQueuedMessages: () => false,
		};
		const session = {
			sessionManager: mgr,
			agent,
			goalRuntime: {
				getState: () => ({ goal: { objective: "ship", status: "active" } }),
				buildContinuationPrompt: () => "keep going",
				completeGoalFromTool: async () => { throw new Error("must not complete while delegated async active"); },
			},
		};
		const ctx = { session, sessionManager: mgr };
		pi.emit("session_start", {}, ctx);

		// Dispatch async scope (marked delegated immediately)
		pi.emit("tool_call", {
			toolName: "task",
			toolCallId: "tc-async-1",
			args: {
				context: "",
				sync: { agent: "qa", slug: "fg", task: "fg" },
				async: [{ agent: "scout", slug: "bg1", task: "bg work" }],
			},
		}, ctx);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
		// Clear sync role so goal complete tests async parking rather than sync refusal
		await pi.tools.get("yield").execute("y-fg", {}, null, null, ctx);

		// 1. Continuation suppressed while delegated > 0
		expect(session.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// 2. tool_call on goal({ op: "complete" }) is NOT hard-blocked
		const tcRes = pi.emit("tool_call", { toolName: "goal", toolCallId: "tc-goal-1", args: { op: "complete" } }, ctx);
		expect(tcRes).toBeUndefined();

		// 3. goal.execute parks cleanly with stopLoop: true
		const goalRes = await goalTool.execute("tc-goal-1", { op: "complete" }, null, null, ctx);
		expect(goalRes.details?.stopLoop).toBe(true);
		expect(goalRes.details?.stewardPark).toBe(true);
		expect(api.getFlightState().phase).toBe("parked");

		// 4. afterToolCall aborts with Symbol.for("pi-agent-core.terminal-tool-result") on stopLoop:true
		agent.afterToolCall({ toolCall: { id: "tc-goal-1", name: "goal" }, result: goalRes });
		expect(aborts).toEqual([TERMINAL_RESULT]);
		expect(TERMINAL_RESULT).toBe(Symbol.for("pi-agent-core.terminal-tool-result"));
	});

	test("P0 #4: session_stop uses OMP protocol (block/continue) and resolves session via extensionRunner capture", async () => {
		class MockAgentSession {
			constructor(sessionManager) {
				this.sessionManager = sessionManager;
				this.agent = { state: { tools: [] } };
				this.wakeSources = null;
				this.goalRuntime = { getState: () => ({ goal: { status: "active" } }) };
			}
			get extensionRunner() {
				return { ok: true };
			}
		}

		const pi = makePi({ pi: { AgentSession: MockAgentSession } });
		const api = activateHerd(pi, { trees: createTreeRegistry(), status: false });
		const mgr = makeManager("p0-4-root");
		const settings = makeSettings();
		const session = new MockAgentSession(mgr);
		// Access extensionRunner getter to capture session (just like OMP does)
		void session.extensionRunner;
		pi.emit("session_start", {}, { sessionManager: mgr, settings });

		// Dispatch async + sync
		pi.emit("tool_call", {
			toolName: "task",
			toolCallId: "tc-p0-4",
			args: {
				context: "",
				sync: { agent: "qa", slug: "fg", task: "fg" },
				async: [{ agent: "scout", slug: "bg", task: "bg" }],
			},
		}, { sessionManager: mgr, settings });

		// 1. With wakeSources on captured session (c.session omitted!), session_stop awaits host & does NOT settle delegated
		session.wakeSources = { pending: 1 };
		const awaitRes = pi.emit("session_stop", {}, { sessionManager: mgr, settings });
		expect(awaitRes).toBeUndefined();
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
		expect(settings.vals.get("features.unexpectedStopDetection")).toBe("none");

		// 2. Without wakeSources but sync still active -> { decision: "block", reason }
		session.wakeSources = null;
		const blockRes = pi.emit("session_stop", {}, { sessionManager: mgr, settings });
		expect(blockRes?.decision).toBe("block");
		expect(typeof blockRes?.reason).toBe("string");

		// 3. Yield sync while goal is active -> { continue: true, additionalContext } (nudge!)
		await pi.tools.get("yield").execute("y1", {}, null, null, { sessionManager: mgr });
		const nudgeRes = pi.emit("session_stop", {}, { sessionManager: mgr, settings });
		expect(nudgeRes?.continue).toBe(true);
		expect(nudgeRes?.additionalContext).toMatch(/Keep working or complete the Goal/i);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(0);

		// 4. Aborted stopReason returns undefined
		expect(pi.emit("session_stop", { last_assistant_message: { stopReason: "aborted" } }, { sessionManager: mgr, settings })).toBeUndefined();
	});

	test("goal(complete) settles stale delegated scopes when wakeSources is null instead of deadlocking", async () => {
		let completed = 0;
		const session = {
			agent: { state: { tools: [] } },
			wakeSources: null,
			goalRuntime: {
				getState: () => ({ goal: { objective: "finish", status: completed > 0 ? "complete" : "active", tokensUsed: 1 } }),
				completeGoalFromTool: async () => {
					completed += 1;
					return { goal: { objective: "finish", status: "complete" } };
				},
			},
			setGoalModeState: () => {},
		};
		const goalTool = {
			name: "goal",
			parameters: { type: "object", properties: { op: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "native" }] }),
		};
		session.agent.state.tools.push(goalTool);

		const pi = makePi();
		const api = activateHerd(pi, { trees: createTreeRegistry(), status: false });
		const mgr = makeManager("goal-delegated-settle");
		session.sessionManager = mgr;
		const settings = makeSettings();
		pi.emit("session_start", {}, { sessionManager: mgr, settings, session });

		pi.emit("tool_call", {
			toolName: "task",
			toolCallId: "tc-g1",
			args: {
				context: "",
				sync: { agent: "qa", slug: "fg", task: "fg" },
				async: [{ agent: "scout", slug: "bg", task: "bg" }],
			},
		}, { sessionManager: mgr, settings, session });
		await pi.tools.get("yield").execute("y-g1", {}, null, null, { sessionManager: mgr, session });
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);

		// 1. Live wakeSources: still parks and preserves delegated scope.
		session.wakeSources = { pending: 1 };
		const parked = await goalTool.execute("g-park", { op: "complete" }, null, null, { sessionManager: mgr, session });
		expect(parked.details?.stewardPark).toBe(true);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
		expect(completed).toBe(0);

		// 2. Host wakeSources cleared (no session_stop yet): settles delegated and completes Goal.
		session.wakeSources = null;
		const done = await goalTool.execute("g-done", { op: "complete" }, null, null, { sessionManager: mgr, session });
		expect(done.details?.stewardPark).toBeUndefined();
		expect(completed).toBe(1);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(0);
		expect(workCounts(api.getScopeLedger()).delivered).toBe(1);
	});

	test("context job_result and async-result settle only matching terminal delegated scopes", async () => {
		let completed = 0;
		const session = {
			agent: { state: { tools: [] } },
			goalRuntime: {
				getState: () => ({ goal: { objective: "finish", status: completed > 0 ? "complete" : "active", tokensUsed: 1 } }),
				completeGoalFromTool: async () => {
					completed += 1;
					return { goal: { objective: "finish", status: "complete" } };
				},
			},
			setGoalModeState: () => {},
		};
		const goalTool = {
			name: "goal",
			parameters: { type: "object", properties: { op: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "native" }] }),
		};
		session.agent.state.tools.push(goalTool);

		const pi = makePi();
		const api = activateHerd(pi, { trees: createTreeRegistry(), status: false });
		const mgr = makeManager("goal-delegated-message-settle");
		session.sessionManager = mgr;
		const settings = makeSettings();
		pi.emit("session_start", {}, { sessionManager: mgr, settings, session });

		pi.emit("tool_call", {
			toolName: "task",
			toolCallId: "tc-ms1",
			args: {
				context: "",
				sync: { agent: "qa", slug: "fg", task: "fg" },
				async: [
					{ agent: "scout", slug: "bg-a", task: "a" },
					{ agent: "scout", slug: "bg-b", task: "b" },
				],
			},
		}, { sessionManager: mgr, settings, session });
		await pi.tools.get("yield").execute("y-ms1", {}, null, null, { sessionManager: mgr, session });
		expect(workCounts(api.getScopeLedger()).delegated).toBe(2);

		// Non-terminal job_result must NOT settle either scope.
		pi.emit("context", {
			messages: [{
				role: "custom",
				customType: "job_result",
				data: { result: { details: { progress: [{ id: "bg-a", status: "running" }] } } },
			}],
		}, { sessionManager: mgr, settings, session });
		expect(workCounts(api.getScopeLedger()).delegated).toBe(2);

		// Terminal async-result for bg-a only settles bg-a; bg-b stays delegated so goal still parks.
		pi.emit("context", {
			messages: [{
				role: "custom",
				customType: "async-result",
				content: "<system-notice>\n<task-result id=\"bg-a\" agent=\"task\" status=\"completed\">done</task-result>\n</system-notice>",
			}],
		}, { sessionManager: mgr, settings, session });
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
		expect(workCounts(api.getScopeLedger()).delivered).toBe(1);
		const parked = await goalTool.execute("g-ms-park", { op: "complete" }, null, null, { sessionManager: mgr, session });
		expect(parked.details?.stewardPark).toBe(true);
		expect(completed).toBe(0);

		// Terminal job_result for bg-b settles bg-b even when wakeSources is undefined; goal completes.
		pi.emit("context", {
			messages: [{
				role: "custom",
				customType: "job_result",
				data: { result: { details: { progress: [{ id: "bg-b", status: "completed" }] } } },
			}],
		}, { sessionManager: mgr, settings, session });
		expect(workCounts(api.getScopeLedger()).delegated).toBe(0);
		expect(workCounts(api.getScopeLedger()).delivered).toBe(2);
		const done = await goalTool.execute("g-ms-done", { op: "complete" }, null, null, { sessionManager: mgr, session });
		expect(done.details?.stewardPark).toBeUndefined();
		expect(completed).toBe(1);
	});

	test("P1 #5: shared hindsight CAS rejects stale INTO and REPLACE when baseRevision < head.lastReplaceRevision", () => {
		const pi = makePi();
		const trees = createTreeRegistry();
		activateHerd(pi, { trees, status: false });

		const makeSess = (id) => {
			const mgr = makeManager(id);
			const readTool = {
				name: "read",
				parameters: { type: "object", properties: { path: { type: "string" } } },
				execute: async () => ({}),
			};
			const session = { sessionManager: mgr, agent: { state: { tools: [readTool] } } };
			const ctx = { session, sessionManager: mgr };
			pi.emit("session_start", {}, ctx);
			return { mgr, session, ctx };
		};

		const sessA = makeSess("cas-A");
		const sessB = makeSess("cas-B");
		const sessC = makeSess("cas-C");
		trees.bindChild(sessA.mgr, sessB.mgr);
		trees.bindChild(sessA.mgr, sessC.mgr);

		// All three observe rev 0 before provider request
		pi.emit("before_provider_request", {}, sessA.ctx);
		pi.emit("before_provider_request", {}, sessB.ctx);
		pi.emit("before_provider_request", {}, sessC.ctx);

		const run = (sess, id, hindsight, combo, elab) => {
			pi.emit("assistant_message", {
				message: {
					role: "assistant",
					content: [{
						type: "toolCall",
						id,
						name: "read",
						arguments: { path: "x", hindsight, canonicalLinchpinCombination: combo, linchpinElaboration: elab },
					}],
				},
			}, sess.ctx);
			pi.emit("tool_call", { toolName: "read", toolCallId: id, args: { path: "x" } }, sess.ctx);
			pi.emit("tool_result", { toolName: "read", toolCallId: id, content: [] }, sess.ctx);
			return sess.mgr.entries.filter((e) => e.customType === "herd-snapshot").at(-1)?.data?.text ?? "";
		};

		// A commits REPLACE at rev 1 (lastReplaceRevision = 1)
		run(sessA, "a1", { op: "REPLACE", axes: { mode: ["fresh"] } }, ["/mode/fresh"], "reset by A");
		expect(trees.get(sessA.mgr).read().lastReplaceRevision).toBe(1);

		// B (observed baseRevision = 0 < 1) tries INTO -> superseded!
		const snapB = run(sessB, "b1", { op: "INTO", axes: { mode: ["stale"] } }, ["/mode/stale"], "stale B");
		expect(snapB).toContain("superseded");
		expect(trees.get(sessA.mgr).read().state["/hindsight/mode/stale"]).toBeUndefined();
		expect(trees.get(sessA.mgr).read().state["/hindsight/mode/fresh"]).toBeDefined();

		// C (observed baseRevision = 0 < 1) tries REPLACE -> also superseded!
		const snapC = run(sessC, "c1", { op: "REPLACE", axes: { mode: ["clobber"] } }, ["/mode/clobber"], "stale C");
		expect(snapC).toContain("superseded");
		expect(trees.get(sessA.mgr).read().state["/hindsight/mode/clobber"]).toBeUndefined();
		expect(trees.get(sessA.mgr).read().state["/hindsight/mode/fresh"]).toBeDefined();

		// B observes latest revision and now INTO succeeds
		pi.emit("before_provider_request", {}, sessB.ctx);
		const snapB2 = run(sessB, "b2", { op: "INTO", axes: { mode: ["updated"] } }, ["/mode/updated"], "fresh B");
		expect(snapB2).not.toContain("superseded");
		expect(trees.get(sessA.mgr).read().state["/hindsight/mode/updated"]).toBeDefined();
	});

	test("P1 #6: methodology.mjs has no stale custom ledger ops (GET/PUT/DELETE/DIM/MERGE/SPLIT)", () => {
		for (const stale of ["\bGET\b", "\bPUT\b", "\bDELETE\b", "\bDIM\b", "\bMERGE\b", "\bSPLIT\b"]) {
			expect(methodology).not.toMatch(new RegExp(stale));
		}
		expect(methodology).not.toMatch(/official todo tool/i);
		expect(methodology).toContain("INTO");
		expect(methodology).toContain("REPLACE");
	});

	test("P1 #7: session_switch / session_branch / session_clear reset runtime state (except handoff)", () => {
		const pi = makePi();
		const api = activateHerd(pi, { trees: createTreeRegistry(), status: false });
		const mgr = makeManager("p1-7-root");
		const session = { sessionManager: mgr, agent: { state: { tools: [] } } };
		const ctx = { session, sessionManager: mgr };
		pi.emit("session_start", {}, ctx);

		const seedState = () => {
			pi.emit("tool_call", {
				toolName: "task",
				toolCallId: "tc-seed-" + Math.random(),
				args: {
					context: "",
					sync: { agent: "qa", slug: "fg", task: "fg" },
					async: [{ agent: "scout", slug: "bg", task: "bg" }],
				},
			}, ctx);
			expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
			expect(pi.emit("session_stop", {}, ctx)?.decision).toBe("block");
		};

		// session_clear resets everything
		seedState();
		pi.emit("session_clear", {}, ctx);
		expect(workCounts(api.getScopeLedger()).total).toBe(0);
		expect(pi.emit("session_stop", {}, ctx)).toBeUndefined();

		// session_branch resets everything (new branch has no entries)
		seedState();
		mgr.entries.length = 0;
		pi.emit("session_branch", {}, ctx);
		expect(workCounts(api.getScopeLedger()).total).toBe(0);
		expect(pi.emit("session_stop", {}, ctx)).toBeUndefined();

		// non-handoff session_switch resets everything (new session manager)
		seedState();
		const mgrNew = makeManager("p1-7-new");
		const ctxNew = { session: { sessionManager: mgrNew, agent: { state: { tools: [] } } }, sessionManager: mgrNew };
		pi.emit("session_switch", { reason: "new" }, ctxNew);
		expect(workCounts(api.getScopeLedger()).total).toBe(0);
		expect(pi.emit("session_stop", {}, ctxNew)).toBeUndefined();

		// handoff session_switch preserves state
		seedState();
		pi.emit("session_switch", { reason: "handoff" }, ctx);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(1);
		expect(pi.emit("session_stop", {}, ctx)?.decision).toBe("block");
	});

	test("P1 #8: invalid task calls leave zero ghost scopes and zero syncActive mutations", () => {
		const pi = makePi();
		const api = activateHerd(pi, { trees: createTreeRegistry(), status: false });
		const mgr = makeManager("p1-8-root");
		const ctx = { session: { sessionManager: mgr, agent: { state: { tools: [] } } }, sessionManager: mgr };
		pi.emit("session_start", {}, ctx);

		const invalidCalls = [
			{ async: [{ agent: "scout", slug: "ghost1", task: "missing sync & context" }] },
			{ context: "", sync: { agent: "qa", slug: "fg", task: "t", model: "bad" }, async: [{ agent: "scout", slug: "ghost2", task: "x" }] },
			{ context: "", sync: { agent: "qa", slug: "fg", task: "t" }, async: [{ agent: "invalid-role", slug: "ghost3", task: "x" }] },
			{ context: "", sync: { agent: "qa", slug: "fg", task: "t" }, async: [{ agent: "scout", slug: "ghost4", task: "x", thinking: "high" }] },
		];
		for (let i = 0; i < invalidCalls.length; i += 1) {
			const res = pi.emit("tool_call", { toolName: "task", toolCallId: "bad-" + i, args: invalidCalls[i] }, ctx);
			expect(res?.block).toBe(true);
		}
		expect(api.getScopeLedger().order).toEqual([]);
		expect(workCounts(api.getScopeLedger()).delegated).toBe(0);
		expect(pi.emit("session_stop", {}, ctx)).toBeUndefined();
	});

	test("P2 #9: AgentSession.prototype.extensionRunner patch is idempotent across repeated activateHerd calls", () => {
		let getterCalls = 0;
		class IdempotentSession {
			constructor(mgr) {
				this.sessionManager = mgr;
			}
			get extensionRunner() {
				getterCalls += 1;
				return { id: "runner" };
			}
		}

		activateHerd(makePi({ pi: { AgentSession: IdempotentSession } }), { trees: createTreeRegistry(), status: false });
		const getterAfterFirst = Object.getOwnPropertyDescriptor(IdempotentSession.prototype, "extensionRunner").get;
		activateHerd(makePi({ pi: { AgentSession: IdempotentSession } }), { trees: createTreeRegistry(), status: false });
		activateHerd(makePi({ pi: { AgentSession: IdempotentSession } }), { trees: createTreeRegistry(), status: false });
		const getterAfterThird = Object.getOwnPropertyDescriptor(IdempotentSession.prototype, "extensionRunner").get;

		expect(getterAfterThird).toBe(getterAfterFirst);
		const inst = new IdempotentSession(makeManager("idem-1"));
		void inst.extensionRunner;
		expect(getterCalls).toBe(1);
	});

	test("P2 #10: syncActive persists across restart and undelivered aborted scope report survives checkpoint", () => {
		// 10a: syncActive persistence
		const pi1 = makePi();
		activateHerd(pi1, { trees: createTreeRegistry(), status: false });
		const mgr1 = makeManager("p2-10-sync");
		const ctx1 = { session: { sessionManager: mgr1, agent: { state: { tools: [] } } }, sessionManager: mgr1 };
		pi1.emit("session_start", {}, ctx1);
		pi1.emit("tool_call", {
			toolName: "task",
			toolCallId: "tc-sync-persist",
			args: { context: "", sync: { agent: "qa", slug: "fg", task: "fg work" }, async: [] },
		}, ctx1);

		const pi2 = makePi();
		activateHerd(pi2, { trees: createTreeRegistry(), status: false });
		const mgr2 = makeManager("p2-10-sync", { branch: mgr1.entries });
		const ctx2 = { session: { sessionManager: mgr2, agent: { state: { tools: [] } } }, sessionManager: mgr2 };
		pi2.emit("session_start", {}, ctx2);
		expect(pi2.emit("session_stop", {}, ctx2)?.decision).toBe("block");

		// 10b: aborted scope with undelivered report in readyQueue survives checkpointSnapshot
		let ledger = createScopeLedger();
		const r = registerScope(ledger, { task: "aborted work", name: "ab1", role: "qa" });
		ledger = markScopeReady(r.ledger, r.scopeId, { prose: ["partial findings"], status: "aborted", error: "interrupted" });
		const cpBeforeDrain = checkpointSnapshot({ scopeLedger: serializeScopeLedger(ledger), flight: { phase: "dispatch", wakePending: false } });
		expect(cpBeforeDrain.scopeLedger.scopes[r.scopeId].report).toEqual({ prose: ["partial findings"] });

		const drained = drainReadyReports(ledger);
		const cpAfterDrain = checkpointSnapshot({ scopeLedger: serializeScopeLedger(drained.ledger), flight: { phase: "dispatch", wakePending: false } });
		expect(cpAfterDrain.scopeLedger.scopes[r.scopeId].status).toBe("delivered");
		expect(cpAfterDrain.scopeLedger.scopes[r.scopeId].report).toBeUndefined();
	});

	test("P2 #11: host parsers passed to prefix materializer, settingsOf reads extensionRunner.sessionSettings, bindChild forwards treePath", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herd-p2-11-"));
		const parentFile = path.join(dir, "parent.jsonl");
		fs.writeFileSync(parentFile, JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "raw" } }) + "\n", "utf8");
		const sqlitePath = path.join(dir, "custom-tree.sqlite");

		try {
			// 11a: host parseSessionContent / buildSessionContext passed to prefix materializer
			let parserCalled = 0;
			const pi = makePi({
				pi: {
					parseSessionContent: () => {
						parserCalled += 1;
						return [{ type: "message", id: "m1" }];
					},
					buildSessionContext: () => ({
						messages: [{ role: "user", timestamp: 1, content: "parsed by host" }],
					}),
				},
			});
			const api = activateHerd(pi, { trees: createTreeRegistry(), status: false });
			const parentMgr = makeManager("p11-parent", { sessionFile: parentFile });
			const childMgr = makeManager("p11-child");
			api.bindChildSession(parentMgr, childMgr, []);
			const childCtx = pi.emit("context", { messages: [{ role: "user", timestamp: 2, content: "child" }] }, { sessionManager: childMgr });
			expect(parserCalled).toBeGreaterThan(0);
			expect(childCtx.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["parsed by host", "child"]);

			// 11b: settingsOf falls back to session.extensionRunner.sessionSettings
			const extSettings = makeSettings();
			const sMgr = makeManager("p11-settings");
			const sSession = {
				sessionManager: sMgr,
				agent: { state: { tools: [] } },
				extensionRunner: { sessionSettings: extSettings },
			};
			pi.emit("session_start", {}, { session: sSession, sessionManager: sMgr });
			expect(extSettings.vals.get("compaction.supersedeReads")).toBe(false);
			expect(extSettings.vals.get("task.structured")).toBe(true);

			// 11c: shared-ledger bindChild passes treePath through
			const reg = createTreeRegistry();
			const pMgr = makeManager("p11-tree-p");
			const cMgr = makeManager("p11-tree-c");
			const store = reg.bindChild(pMgr, cMgr, sqlitePath);
			store.transact("p11-tree-p", "c1", (cur) => ({ state: cur.state, history: cur.history }));
			expect(fs.existsSync(sqlitePath)).toBe(true);
			expect(reg.get(cMgr).read().revision).toBe(1);
			store.close();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("claude models disable hindsight augmentation/supervision and emit claudeMethodology", () => {
		expect(isClaudeModel("kiro/claude-opus-5.5")).toBe(true);
		expect(isClaudeModel({ id: "agy-native/claude-opus-5-5" })).toBe(true);
		expect(isClaudeModel({ name: "Claude Sonnet 5.5" })).toBe(true);
		expect(isClaudeModel("gemini-4-carbon")).toBe(false);
		expect(isClaudeModel("openai-codex/gpt-6.3-astra")).toBe(false);
		expect(claudeMethodology).not.toMatch(/official todo tool/i);
		expect(claudeMethodology).not.toContain("canonicalLinchpinCombination");
		expect(claudeMethodology).not.toContain("linchpinElaboration");

		const pi = makePi();
		const trees = createTreeRegistry();
		activateHerd(pi, { trees, status: false });

		const readTool = {
			name: "read",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		const mgr = makeManager("claude-no-hs");
		const session = {
			sessionManager: mgr,
			model: { id: "agy-native/claude-opus-5-5" },
			agent: { state: { tools: [readTool] } },
		};
		const ctx = { session, sessionManager: mgr };
		pi.emit("session_start", {}, ctx);

		expect(readTool.parameters.properties.hindsight).toBeUndefined();
		expect(readTool.parameters.properties.canonicalLinchpinCombination).toBeUndefined();
		expect(readTool.parameters.properties.linchpinElaboration).toBeUndefined();
		expect(readTool.parameters.required).toEqual(["path"]);

		const wire = pi.emit(
			"before_provider_request",
			{
				model: "kiro/claude-opus-5.5",
				payload: {
					tools: [
						{
							type: "function",
							function: {
								name: "task",
								parameters: {
									type: "object",
									properties: {
										context: { type: "string" },
										hindsight: { type: "object" },
										canonicalLinchpinCombination: { type: "array" },
										linchpinElaboration: { type: "string" },
									},
									required: ["context", "hindsight", "canonicalLinchpinCombination", "linchpinElaboration"],
								},
							},
						},
					],
				},
			},
			ctx,
		);
		const taskParams = wire.tools[0].function.parameters;
		expect(Object.keys(taskParams.properties)).toEqual(["context"]);
		expect(taskParams.required).toEqual(["context"]);

		pi.emit("assistant_message", { message: { content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }] } }, ctx);
		pi.emit("tool_call", { toolName: "read", toolCallId: "tc1", args: { path: "a.ts" } }, ctx);
		pi.emit("tool_result", { toolName: "read", toolCallId: "tc1", isError: false }, ctx);

		const out = pi.emit("context", { messages: [{ role: "toolResult", toolCallId: "tc1", content: "ok", timestamp: 1 }] }, ctx);
		const methMsg = out.messages.find((m) => m.customType === "herd-methodology");
		expect(methMsg.content).toBe(claudeMethodology);
		expect(out.messages.filter((m) => m.customType === "herd-view")).toEqual([]);
	});
});
