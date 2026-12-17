import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/core/engine.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { classifyTaskCall } from "../../src/core/domain/task-dispatch.mjs";
import { stewardToolPolicy } from "../../src/core/domain/tool-policy.mjs";
import { formatSubscopeWakePrompt } from "../../src/core/domain/transplant.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { executeControlTicket, sanitizeNativeYieldArgs, stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { createToolGateway, prepareToolWrappers, WAIT_UNAVAILABLE_TEXT } from "../../src/host/tool-gateway.mjs";
import * as toolGatewayModule from "../../src/host/tool-gateway.mjs";
import { injectSystemPrompt } from "../../src/core/prompts.mjs";
import { resolveModelSelection } from "../../src/host/sub-session.mjs";
import { wireExtension } from "../../src/host/wiring.mjs";
import { describeWorkflowCall } from "../../src/shared/tool-view.mjs";

describe("Native omp `task` & `yield` wrappers (zero bespoke tools)", () => {
	test("wireExtension registers only `task` and `yield` wrappers (no `js`, `todo`, or `break`)", () => {
		const registered = new Map();
		const pi = {
			registerTool: (tool) => registered.set(tool.name, tool),
			registerCommand: () => {},
			on: () => {},
		};
		wireExtension(pi, {});
		expect([...registered.keys()].sort()).toEqual(["task", "yield"]);
		expect(registered.has("js")).toBe(false);
		expect(registered.has("todo")).toBe(false);
		expect(registered.has("break")).toBe(false);
	});

	test("task schema mirrors native omp batch `{ context, tasks[] }` with strictly {scout, qa, devops} and no model overrides", () => {
		expect(stewardControlSpecs.task.parameters.required).toEqual(["context", "tasks"]);
		expect(stewardControlSpecs.task.parameters.additionalProperties).toBe(false);
		const itemProps = stewardControlSpecs.task.parameters.properties.tasks.items.properties;
		expect(itemProps.agent.enum).toEqual(["scout", "qa", "devops", "side"]);
		expect(Object.hasOwn(itemProps, "model")).toBe(false);
		expect(Object.hasOwn(itemProps, "thinking")).toBe(false);
		expect(Object.hasOwn(itemProps, "effort")).toBe(false);

		// Batch with {scout, qa, devops, side} prepends shared context.
		const batch = classifyTaskCall({
			context: "Goal: harden parser",
			tasks: [
				{ agent: "scout", name: "recon", task: "map callers", solutionSpace: "open" },
				{ agent: "qa", name: "red", task: "adversarial cases", solutionSpace: "narrow" },
				{ agent: "devops", name: "impl", task: "fix parser", solutionSpace: "one fix" },
				{ agent: "side", name: "docs", task: "independent changelog sweep", solutionSpace: "narrow" },
			],
		});
		expect(batch.kind).toBe("herd");
		expect(batch.nativeArgs).toBeNull();
		expect(batch.items).toEqual([
			{ role: "scout", task: "Goal: harden parser\n\nmap callers", name: "recon" },
			{ role: "qa", task: "Goal: harden parser\n\nadversarial cases", name: "red" },
			{ role: "devops", task: "Goal: harden parser\n\nfix parser", name: "impl" },
			{ role: "side", task: "Goal: harden parser\n\nindependent changelog sweep", name: "docs" },
		]);

		// Other built-in omp agents (reviewer, security-reviewer, sonic, task, legacy steward) are rejected.
		for (const banned of ["reviewer", "security-reviewer", "sonic", "task", "steward"]) {
			expect(
				classifyTaskCall({
					context: "ctx",
					tasks: [{ agent: banned, task: "do work", solutionSpace: "narrow" }],
				}).kind,
			).toBe("invalid");
		}

		// LLM model/thinking/effort overrides are rejected at both top-level and item-level.
		expect(
			classifyTaskCall({
				context: "ctx",
				tasks: [{ agent: "scout", task: "recon", solutionSpace: "open", model: "openai/gpt-5" }],
			}),
		).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });
		expect(
			classifyTaskCall({
				context: "ctx",
				tasks: [{ agent: "qa", task: "test", solutionSpace: "open", effort: "hi" }],
			}),
		).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });

		// Custom non-built-in agents pass through transparently to native `ctx.invokeTool`.
		const custom = classifyTaskCall({
			context: "ctx",
			tasks: [{ agent: "my-custom-agent", task: "do custom", solutionSpace: "narrow" }],
		});
		expect(custom.kind).toBe("native");
	});

	test("custom non-built-in `task` delegates via ctx.invokeTool without engaging Herdchestra, and fails clearly when invokeTool is absent", async () => {
		const engine = createEngine({ host: {}, tickets: {} });
		const taskTool = engine.tools.find((t) => t.name === "task");
		const nativeCalls = [];
		const ctx = {
			sessionManager: { id: "native-pass" },
			agent: { id: "Main" },
			invokeTool: async (params, opts) => {
				nativeCalls.push({ params, opts });
				return {
					content: [{ type: "text", text: "Spawned custom agent" }],
					details: { async: { jobId: "j1", type: "task" } },
				};
			},
		};

		const signal = new AbortController().signal;
		const onUpdate = () => {};
		const res = await taskTool.execute(
			"call-native",
			{ context: "bg", tasks: [{ agent: "custom-analyzer", task: "analyze", solutionSpace: "narrow" }] },
			signal,
			onUpdate,
			ctx,
		);
		expect(res.isError).toBeUndefined();
		expect(res.content[0].text).toContain("Spawned custom agent");
		expect(nativeCalls).toHaveLength(1);
		expect(nativeCalls[0].opts.signal).toBe(signal);
		expect(nativeCalls[0].opts.onUpdate).toBe(onUpdate);
		expect(engine.station(ctx).stewardMode()).toBe("native");

		const noNativeCtx = { sessionManager: { id: "no-native" }, agent: { id: "Main" } };
		const err = await taskTool.execute(
			"call-missing",
			{ context: "bg", tasks: [{ agent: "custom-analyzer", task: "analyze", solutionSpace: "narrow" }] },
			undefined,
			undefined,
			noNativeCtx,
		);
		expect(err.isError).toBe(true);
		expect(err.details.code).toBe("NATIVE_TASK_UNAVAILABLE");
	});

	test("subscopes always resolve omp's `task` role model (never smol/slow) and fall back to owner model", () => {
		const ownerModel = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
		const taskModel = { provider: "openai", id: "gpt-5-task", api: "openai-responses" };
		const ownerSession = {
			model: ownerModel,
			resolveRoleModelWithThinking: (role) =>
				role === "task" ? { model: taskModel, thinkingLevel: "high", explicitThinkingLevel: true } : null,
		};

		const resolved = resolveModelSelection({ ownerSession });
		expect(resolved.model).toBe(taskModel);
		expect(resolved.thinkingLevel).toBe("high");
		expect(resolved.heterogeneous).toBe(true);
		expect(resolved.spec).toBe("@task");

		const fallbackSession = {
			model: ownerModel,
			resolveRoleModelWithThinking: () => null,
		};
		const fallback = resolveModelSelection({ ownerSession: fallbackSession });
		expect(fallback.model).toBe(ownerModel);
		expect(fallback.heterogeneous).toBe(false);
	});

	test("`yield` requires all four fields { data, error, key, relax }, forwards native payload via ctx.invokeTool, and delivers structured yield in final wake prompt after lazy transplant", async () => {
		const engine = createEngine({ host: {}, tickets: {} });
		const yieldTool = engine.tools.find((t) => t.name === "yield");
		const nativeCalls = [];
		const ctx = {
			sessionManager: { id: "yield-native" },
			agent: { id: "Main" },
			invokeTool: async (params, opts) => {
				nativeCalls.push({ params, opts });
				return {
					content: [{ type: "text", text: "Native structured yield accepted" }],
					details: { accepted: true },
				};
			},
		};

		// Missing any of the four required fields is rejected with INVALID_YIELD.
		for (const partial of [
			{ relax: "1. read, FULL" },
			{ data: { ok: true }, error: null, relax: "1. read, FULL" },
			{ data: { ok: true }, error: null, key: null },
		]) {
			const bad = await yieldTool.execute("y-bad", partial, undefined, undefined, ctx);
			expect(bad.isError).toBe(true);
			expect(bad.details.code).toBe("INVALID_YIELD");
		}
		expect(nativeCalls).toHaveLength(0);

		// Complete `{ data, error, key, relax }` applies relax AND forwards sanitized native `{ data }` only.
		const ok = await yieldTool.execute(
			"y-ok",
			{ data: { summary: "done" }, error: null, key: "slice-1", relax: "1. read, FULL" },
			undefined,
			undefined,
			ctx,
		);
		expect(ok.isError).toBeUndefined();
		expect(nativeCalls).toHaveLength(1);
		expect(nativeCalls[0].params).toEqual({ data: { summary: "done" } });
		expect(ok.details.nativeYield).toEqual({ accepted: true });

		// Worker yield captures structured `{ key, data, error }`, and outer Steward splices
		// lazy transplant BEFORE the final wake prompt containing the structured JSON block.
		const station = new StewardStation({ host: {} });
		const started = station.beginTask(
			{ context: "bg", tasks: [{ agent: "scout", name: "auth", task: "trace auth", solutionSpace: "narrow" }] },
			{},
		);
		const worker = new WorkerStation({ scopeId: started.scopeId, workerRole: "scout" });
		const commit = worker.commitYield({
			data: { files: ["src/auth.mjs"] },
			error: null,
			key: "recon-1",
			relax: "1. read, FULL",
		});
		expect(commit.ok).toBe(true);
		expect(worker.yieldPayload()).toEqual({
			key: "recon-1",
			data: { files: ["src/auth.mjs"] },
			error: null,
		});

		const transplantMsg = { role: "assistant", content: [{ type: "text", text: "Found auth contract." }], timestamp: 10 };
		station.settleQaResult(started.scopeId, {
			report: "Found auth contract.",
			relaxRules: worker.relaxRulesSnapshot(),
			transplantMessages: [transplantMsg],
			yieldPayload: worker.yieldPayload(),
			failed: false,
		});
		const wakeText = formatSubscopeWakePrompt([
			{
				scope: started.scopeId,
				role: "scout",
				transplantMessages: [transplantMsg],
				yieldPayload: worker.yieldPayload(),
				failed: false,
			},
		]);
		expect(wakeText).toContain("Structured yield (scout-auth):");
		expect(wakeText).toContain('"key": "recon-1"');
		expect(wakeText).toContain('"src/auth.mjs"');

		station.drainReadyReports({ anchorKind: "user", anchorText: wakeText });
		const wakeUserMsg = { role: "user", content: [{ type: "text", text: wakeText }], timestamp: 20 };
		const wired = station.onContext([wakeUserMsg], {}).messages;
		expect(wired).toHaveLength(2);
		expect(wired[0]).toEqual(transplantMsg); // Lazy transplant sits BEFORE the final structured wake prompt!
		expect(wired[1]).toBe(wakeUserMsg);
	});

	test("nested subagents can dispatch sub-subagents (including `side`), native `todo` stays intact, and workflow cards project all 4 roles", () => {
		const launched = [];
		const worker = new WorkerStation({
			scopeId: "qa-1",
			workerRole: "qa",
			onLaunchQa: (spec) => launched.push(spec),
		});
		const nested = worker.beginTask({
			context: "sub context",
			tasks: [{ agent: "side", name: "helper", task: "independent check", solutionSpace: "narrow" }],
		});
		expect(nested.kind).toBe("async");
		expect(nested.scopeId).toBe("qa-1.side-helper");
		expect(nested.role).toBe("side");
		expect(launched).toHaveLength(1);
		expect(launched[0].scopeId).toBe("qa-1.side-helper");
		expect(launched[0].workerModel).toBe("@task");
		expect(stewardToolPolicy("task", {}, "worker", "QA")).toBeNull();
		expect(stewardToolPolicy("task", {}, "worker", "INVESTIGATE")).toBeNull();
		expect(stewardToolPolicy("task", {}, "worker", "SIDE")).toBeNull();
		expect(projectCapabilities({ stewardMode: "worker", workerRole: "side", hostToolNames: ["read", "write"] }).tools).toContain("task");

		const hostTools = ["read", "write", "bash", "todo", "goal", "task"];
		expect(projectCapabilities({ stewardMode: "native", hostToolNames: hostTools }).tools).toContain("todo");
		expect(projectCapabilities({ stewardMode: "dispatch", hostToolNames: hostTools }).tools).toContain("todo");

		const sideCard = describeWorkflowCall(
			"task",
			{ context: "ctx", tasks: [{ agent: "side", name: "docs", task: "Independent side track", solutionSpace: "open" }] },
			"Side started: side-docs",
		);
		expect(sideCard?.kind).toBe("workflow");
		expect(sideCard?.role).toBe("side");
		expect(sideCard?.title).toBe("SIDE · docs");

		expect(
			describeWorkflowCall(
				"task",
				{ context: "ctx", tasks: [{ agent: "custom-ext", task: "run", solutionSpace: "narrow" }] },
				"Spawned",
			),
		).toBeNull();
	});

	test("unchanged turn receipts skip repeating the full tool probe, keeping only the Simplified Chinese reminder when enabled", () => {
		const station = new StewardStation({ host: {} });
		station.beginTask({ context: "ctx", tasks: [{ agent: "qa", name: "a", task: "test", solutionSpace: "narrow" }] }, {});

		const first = station.prepareReceipt({});
		expect(first.content[0].text).toContain("mode: MAIN");
		expect(first.content[0].text).toContain("强制以简体中文思考");

		// Next turn with identical state (previous is a non-receipt toolResult): only Chinese reminder is sent.
		const nextTurn = station.prepareReceipt({}, { role: "toolResult", content: [{ type: "text", text: "ok" }] });
		expect(nextTurn.content[0].text).toBe("# System Requirement: 强制以简体中文思考，以简体中文词开头，简体中文回答。");
		expect(nextTurn.content[0].text).not.toContain("mode: MAIN");

		// With chinese off, unchanged turn emits null (nothing repeated).
		station.onHerdCommand("chinese off");
		const fullNoCn = station.prepareReceipt({});
		expect(fullNoCn.content[0].text).toContain("mode: MAIN");
		const skipped = station.prepareReceipt({}, { role: "toolResult", content: [{ type: "text", text: "ok" }] });
		expect(skipped).toBeNull();

		// After compaction, full receipt is emitted again.
		station.onSessionCompact({});
		const postCompact = station.prepareReceipt({});
		expect(postCompact.content[0].text).toContain("mode: MAIN");
	});

	test("sanitizeNativeYieldArgs keeps only the native {data} xor {error} contract", () => {
		// data wins; herd-only key/relax and a stray error never cross to native.
		expect(sanitizeNativeYieldArgs({ data: { a: 1 }, error: "boom", key: "k", relax: "r" })).toEqual({ data: { a: 1 } });
		// data=null means "no data" natively; trimmed non-empty error forwards trimmed.
		expect(sanitizeNativeYieldArgs({ data: null, error: "  boom ", key: "k", relax: "r" })).toEqual({ error: "boom" });
		// Both empty must stay {} so the caller can skip native forwarding entirely
		// (native {} would burn the empty-result retry budget and then abort).
		expect(sanitizeNativeYieldArgs({ data: null, error: null, key: "k", relax: "r" })).toEqual({});
		expect(sanitizeNativeYieldArgs({ data: null, error: "   ", key: 1, relax: "r" })).toEqual({});
		expect(sanitizeNativeYieldArgs(null)).toEqual({});
		expect(sanitizeNativeYieldArgs("nope")).toEqual({});
		expect(sanitizeNativeYieldArgs([1, 2])).toEqual({});
	});

	test("worker yield survives native forwarding failure; retry is structured ALREADY_DELIVERED", async () => {
		const worker = new WorkerStation({ scopeId: "qa-yield-fail", workerRole: "qa" });
		const received = [];
		const result = await executeControlTicket(
			worker,
			"yield",
			{ data: { ok: true }, error: null, key: "wk", relax: "1. read, FULL" },
			{
				callId: "y-worker-fail",
				invokeNative: async (params) => {
					received.push(params);
					throw new Error('yield arguments carry unsupported root field(s) "key"');
				},
			},
		);
		// The worker already delivered: native failure is swallowed into
		// details.nativeYieldError and must never flip the result to isError
		// (stopAfterBreak only fires on !isError + stopLoop).
		expect(result.isError).toBeUndefined();
		expect(result.details.stopLoop).toBe(true);
		expect(result.details.nativeYieldError).toContain("unsupported root field");
		expect(worker.hasDelivered()).toBe(true);
		expect(received).toHaveLength(1);
		expect(received[0]).toEqual({ data: { ok: true } });
		expect(Object.hasOwn(received[0], "key")).toBe(false);
		expect(Object.hasOwn(received[0], "relax")).toBe(false);
		expect(Object.hasOwn(received[0], "error")).toBe(false);

		// A retry after delivery is a structured verdict, not a host crash.
		const retry = worker.commitYield({ data: { ok: true }, error: null, key: "wk", relax: "1. read, FULL" });
		expect(retry.ok).toBe(false);
		expect(retry.result?.details?.code).toBe("ALREADY_DELIVERED");
	});

	test("gateway terminated turn blocks other tools but lets yield pierce to its raw execute", async () => {
		const stubStation = { stewardMode: () => "worker", isTurnTerminated: () => true };
		const getEngine = () => ({
			hasStation: () => true,
			peekStation: () => stubStation,
			station: () => stubStation,
		});
		const readTool = {
			name: "read",
			description: "",
			execute: async (callId) => ({ content: [{ type: "text", text: `read-sentinel:${callId}` }] }),
		};
		const yieldTool = {
			name: "yield",
			description: "",
			execute: async (callId) => ({ content: [{ type: "text", text: `yield-sentinel:${callId}` }] }),
		};
		const taskTool = {
			name: "task",
			description: "",
			execute: async (callId) => ({ content: [{ type: "text", text: `task-sentinel:${callId}` }] }),
		};
		const fakeAgent = { state: { tools: [readTool, yieldTool, taskTool] } };
		const ctx = { agent: fakeAgent, sessionManager: { id: "gw-terminated" } };
		prepareToolWrappers(getEngine, ctx);

		const blocked = await readTool.execute("c-read", {}, undefined, undefined, ctx);
		expect(blocked.isError).toBe(true);
		expect(blocked.details.code).toBe("TURN_TERMINATED");

		const pierced = await yieldTool.execute(
			"c-yield",
			{ data: {}, error: null, key: "k", relax: "1. read, FULL" },
			undefined,
			undefined,
			ctx,
		);
		expect(pierced.isError).toBeUndefined();
		expect(pierced.details?.code).not.toBe("TURN_TERMINATED");
		expect(pierced.content[0].text).toBe("yield-sentinel:c-yield");
	});

	test("wait has no tool status: stale direct/gateway calls hard-fail TOOL_UNAVAILABLE in every mode and never reach native wait", async () => {
		expect(WAIT_UNAVAILABLE_TEXT).toBe(
			"There is no `wait` tool. If running/ready subagents, a pending wake, or other host background work can wake you, end your reply and let the host steer-wake you on settlement; do not poll. If an active Goal has no background work, keep working or complete the Goal. Otherwise finish normally.",
		);
		expect(Object.hasOwn(toolGatewayModule, "WAIT_NOOP_TEXT")).toBe(false);
		expect(WAIT_UNAVAILABLE_TEXT.split("").some((ch) => ch.codePointAt(0) >= 0x4e00 && ch.codePointAt(0) <= 0x9fff)).toBe(false);

		const makeSetup = ({ mode = "dispatch", terminated = false } = {}) => {
			let rawCalls = 0;
			let invokeCalls = 0;
			const station = { stewardMode: () => mode, isTurnTerminated: () => terminated };
			const getEngine = () => ({
				hasStation: () => true,
				peekStation: () => station,
				station: () => station,
			});
			const waitTool = {
				name: "wait",
				description: "native wait",
				execute: async (callId) => {
					rawCalls += 1;
					return { content: [{ type: "text", text: `native-wait:${callId}` }] };
				},
			};
			const taskTool = {
				name: "task",
				description: "",
				execute: async () => ({ content: [{ type: "text", text: "task-sentinel" }] }),
			};
			const fakeAgent = { state: { tools: [taskTool, waitTool] } };
			const ctx = {
				agent: fakeAgent,
				sessionManager: { id: `wait-${mode}-${terminated}-${rawCalls}` },
				invokeTool: async () => {
					invokeCalls += 1;
					throw new Error("invokeTool must not be called for wait");
				},
			};
			prepareToolWrappers(getEngine, ctx);
			return { waitTool, ctx, getEngine, rawCalls: () => rawCalls, invokeCalls: () => invokeCalls };
		};

		const expectWaitUnavailable = (res, setup, label) => {
			expect(res.isError, label).toBe(true);
			expect(res.content, label).toEqual([{ type: "text", text: WAIT_UNAVAILABLE_TEXT }]);
			expect(res.details?.code, label).toBe("TOOL_UNAVAILABLE");
			expect(res.details?.tool, label).toBe("wait");
			expect(setup.rawCalls(), label).toBe(0);
			expect(setup.invokeCalls(), label).toBe(0);
		};

		// Direct path hard-fails in every mode, arbitrary args included.
		for (const mode of ["dispatch", "worker", "native"]) {
			for (const args of [{}, { timeout: 5000 }]) {
				const setup = makeSetup({ mode });
				const res = await setup.waitTool.execute(`w-direct-${mode}`, args, undefined, undefined, setup.ctx);
				expectWaitUnavailable(res, setup, `direct:${mode}`);
			}
		}

		// Terminated turn: TOOL_UNAVAILABLE wins over TURN_TERMINATED.
		const terminatedSetup = makeSetup({ terminated: true });
		const terminatedRes = await terminatedSetup.waitTool.execute(
			"w-terminated",
			{},
			undefined,
			undefined,
			terminatedSetup.ctx,
		);
		expectWaitUnavailable(terminatedRes, terminatedSetup, "direct:terminated");

		// listSpecs never advertises wait even when the roster contains it.
		{
			const setup = makeSetup({ mode: "native" });
			const specs = createToolGateway(setup.getEngine).listSpecs(setup.ctx);
			expect(specs.map((s) => s.name)).not.toContain("wait");
		}

		// No station bound: direct wait still hard-fails (Loaded extension = no wait).
		{
			let rawCalls = 0;
			let invokeCalls = 0;
			const noStationEngine = {
				hasStation: () => false,
				peekStation: () => null,
				station: () => null,
			};
			const waitTool = {
				name: "wait",
				description: "native wait",
				execute: async (callId) => {
					rawCalls += 1;
					return { content: [{ type: "text", text: `native-wait:${callId}` }] };
				},
			};
			const fakeAgent = {
				state: {
					tools: [
						{ name: "task", description: "", execute: async () => ({ content: [{ type: "text", text: "task" }] }) },
						waitTool,
					],
				},
			};
			const ctx = {
				agent: fakeAgent,
				sessionManager: { id: "wait-no-station" },
				invokeTool: async () => {
					invokeCalls += 1;
					throw new Error("invokeTool must not be called for wait");
				},
			};
			prepareToolWrappers(() => noStationEngine, ctx);
			const res = await waitTool.execute("w-none", {}, undefined, undefined, ctx);
			expect(res.isError).toBe(true);
			expect(res.content).toEqual([{ type: "text", text: WAIT_UNAVAILABLE_TEXT }]);
			expect(res.details?.code).toBe("TOOL_UNAVAILABLE");
			expect(res.details?.tool).toBe("wait");
			expect(rawCalls).toBe(0);
			expect(invokeCalls).toBe(0);
		}

		// Gateway (eval/tool.*) path hard-fails in every mode, no raw, no invokeTool.
		for (const mode of ["dispatch", "worker", "native"]) {
			const setup = makeSetup({ mode });
			const res = await createToolGateway(setup.getEngine).execute(
				"wait",
				`w-gateway-${mode}`,
				{},
				undefined,
				undefined,
				setup.ctx,
			);
			expectWaitUnavailable(res, setup, `gateway:${mode}`);
		}

		// Gateway with no station bound also hard-fails before any raw/invoke.
		{
			const setup = makeSetup({ mode: "native" });
			const gateway = createToolGateway(() => ({
				hasStation: () => false,
				peekStation: () => null,
				station: () => null,
			}));
			const res = await gateway.execute("wait", "w-gateway-none", {}, undefined, undefined, setup.ctx);
			expect(res.isError).toBe(true);
			expect(res.content).toEqual([{ type: "text", text: WAIT_UNAVAILABLE_TEXT }]);
			expect(res.details?.code).toBe("TOOL_UNAVAILABLE");
			expect(res.details?.tool).toBe("wait");
			expect(setup.rawCalls()).toBe(0);
			expect(setup.invokeCalls()).toBe(0);
		}

		// Steward intro teaches natural stop (only with wakeable background).
		const prompt = injectSystemPrompt("base");
		expect(prompt).toContain("There is no `wait` tool");
		expect(prompt).toContain("If an active Goal has no background work, keep working or complete the Goal");
		expect(prompt).toContain("do not poll");
		expect(prompt).not.toContain("`wait` is a no-op");
		expect(prompt).not.toContain("immediate no-op");
	});
});
