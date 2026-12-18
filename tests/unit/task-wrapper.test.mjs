import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/core/engine.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { classifyTaskCall } from "../../src/core/domain/task-dispatch.mjs";
import { stewardToolPolicy } from "../../src/core/domain/tool-policy.mjs";
import { formatSubscopeWakePrompt } from "../../src/core/domain/transplant.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { executeControlTicket, sanitizeNativeYieldArgs, stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { createToolGateway, prepareToolWrappers, WAIT_NOOP_TEXT } from "../../src/host/tool-gateway.mjs";
import { injectSystemPrompt } from "../../src/core/prompts.mjs";
import { resolveModelSelection, stopAfterBreak } from "../../src/host/sub-session.mjs";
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

	test("task schema is clean-break `{ context, sync?, async? }` with strictly {scout, qa, devops, side} and no model overrides", () => {
		expect(stewardControlSpecs.task.parameters.required).toEqual(["context"]);
		expect(stewardControlSpecs.task.parameters.additionalProperties).toBe(false);
		expect(Object.keys(stewardControlSpecs.task.parameters.properties).sort()).toEqual(["async", "context", "sync"]);
		for (const itemProps of [stewardControlSpecs.task.parameters.properties.sync.properties, stewardControlSpecs.task.parameters.properties.async.items.properties]) {
			expect(itemProps.agent.enum).toEqual(["scout", "qa", "devops", "side"]);
			expect(Object.hasOwn(itemProps, "mode")).toBe(false);
			expect(Object.hasOwn(itemProps, "model")).toBe(false);
			expect(Object.hasOwn(itemProps, "thinking")).toBe(false);
			expect(Object.hasOwn(itemProps, "effort")).toBe(false);
		}

		// Batch with {scout, qa, devops, side} prepends shared context.
		const batch = classifyTaskCall({
			context: "Goal: harden parser",
			async: [
				{ agent: "scout", name: "recon", task: "map callers", solutionSpace: "open" },
				{ agent: "qa", name: "red", task: "adversarial cases", solutionSpace: "narrow" },
				{ agent: "devops", name: "impl", task: "fix parser", solutionSpace: "one fix" },
				{ agent: "side", name: "docs", task: "independent changelog sweep", solutionSpace: "narrow" },
			],
		});
		expect(batch.kind).toBe("herd");
		expect(batch.sync).toBeNull();
		expect(batch.async).toEqual([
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
					async: [{ agent: banned, task: "do work", solutionSpace: "narrow" }],
				}).kind,
			).toBe("invalid");
		}

		// LLM model/thinking/effort overrides are rejected at both top-level and item-level.
		expect(
			classifyTaskCall({
				context: "ctx",
				async: [{ agent: "scout", task: "recon", solutionSpace: "open", model: "openai/gpt-5" }],
			}),
		).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });
		expect(
			classifyTaskCall({
				context: "ctx",
				async: [{ agent: "qa", task: "test", solutionSpace: "open", effort: "hi" }],
			}),
		).toMatchObject({ kind: "invalid", code: "MODEL_OVERRIDE_FORBIDDEN" });

		// Clean break: custom agents and every legacy shape are rejected, never forwarded.
		for (const custom of [
			classifyTaskCall({ context: "ctx", async: [{ agent: "my-custom-agent", task: "do custom", solutionSpace: "narrow" }] }),
			classifyTaskCall({ context: "ctx", tasks: [{ agent: "qa", task: "old", solutionSpace: "narrow" }] }),
			classifyTaskCall({ context: "ctx", mode: "async", async: [{ agent: "qa", task: "old", solutionSpace: "narrow" }] }),
			classifyTaskCall({ agent: "qa", task: "flat", solutionSpace: "narrow" }),
			classifyTaskCall({ context: "ctx", solutionSpace: "top-level", async: [{ agent: "qa", task: "old", solutionSpace: "narrow" }] }),
		]) {
			expect(custom.kind).toBe("invalid");
		}
	});

	test("custom non-built-in `task` is rejected without engaging Herdchestra or forwarding natively", async () => {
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
			{ context: "bg", async: [{ agent: "custom-analyzer", task: "analyze", solutionSpace: "narrow" }] },
			signal,
			onUpdate,
			ctx,
		);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("INVALID_TASK");
		expect(nativeCalls).toHaveLength(0);
		expect(engine.station(ctx).stewardMode()).toBe("native");

		const noNativeCtx = { sessionManager: { id: "no-native" }, agent: { id: "Main" } };
		const err = await taskTool.execute(
			"call-missing",
			{ context: "bg", async: [{ agent: "custom-analyzer", task: "analyze", solutionSpace: "narrow" }] },
			undefined,
			undefined,
			noNativeCtx,
		);
		expect(err.isError).toBe(true);
		expect(err.details.code).toBe("INVALID_TASK");
		expect(nativeCalls).toHaveLength(0);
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
			{ relax: "1. read, compact 0.9 most important here" },
			{ data: { ok: true }, error: null, relax: "1. read, compact 0.9 most important here" },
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
			{ data: { summary: "done" }, error: null, key: "slice-1", relax: "" },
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
			{ context: "bg", async: [{ agent: "scout", name: "auth", task: "trace auth", solutionSpace: "narrow" }] },
			{},
		);
		const worker = new WorkerStation({ scopeId: started.scopeId, workerRole: "scout" });
		const commit = worker.commitYield({
			data: { files: ["src/auth.mjs"] },
			error: null,
			key: "recon-1",
			relax: "",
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

	test("only root dispatches: nested worker task is rejected, native `todo` stays intact, and workflow cards project all 4 roles", async () => {
		// Station level: a worker must never open a new scope. The refusal happens
		// atomically before any launch callback fires or ledger entry is created.
		const launched = [];
		const worker = new WorkerStation({
			scopeId: "qa-1",
			workerRole: "qa",
			onLaunchQa: (spec) => launched.push(spec),
		});
		for (const args of [
			{ context: "sub context", async: [{ agent: "side", name: "helper", task: "independent check", solutionSpace: "narrow" }] },
			{ context: "sub context", sync: { agent: "side", name: "helper", task: "independent check", solutionSpace: "narrow" } },
			{ context: "sub context", sync: { agent: "devops", task: "front", solutionSpace: "narrow" }, async: [{ agent: "qa", task: "back", solutionSpace: "narrow" }] },
			{ context: "sub context", async: [{ agent: "custom-analyzer", task: "native custom", solutionSpace: "narrow" }] },
			{ context: "sub context", tasks: [{ agent: "side", task: "legacy", solutionSpace: "narrow" }] },
		]) {
			const refused = worker.beginTask(args, {});
			expect(refused.kind, JSON.stringify(args)).toBe("error");
			expect(refused.result?.isError, JSON.stringify(args)).toBe(true);
			expect(typeof refused.result?.details?.code, JSON.stringify(args)).toBe("string");
		}
		expect(launched).toHaveLength(0);
		expect(worker.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });

		for (const mode of ["INVESTIGATE", "QA", "DEVOPS", "SIDE"]) {
			const policy = stewardToolPolicy("task", {}, "worker", mode);
			expect(policy?.denied, mode).toBe(true);
			expect(policy?.warning, mode).toMatch(/Only MAIN may dispatch task/);
			expect(policy?.warning, mode).toMatch(/yield to MAIN first/);
		}
		for (const workerRole of ["scout", "qa", "devops", "side"]) {
			const proj = projectCapabilities({ stewardMode: "worker", workerRole, hostToolNames: ["read", "write", "task", "yield"] });
			expect(proj.tools, workerRole).not.toContain("task");
			expect(proj.tools, workerRole).toContain("yield");
		}
		// Root/native projection keeps task (outer compatibility).
		expect(projectCapabilities({ stewardMode: "dispatch", hostToolNames: ["read", "write"] }).tools).toContain("task");
		expect(projectCapabilities({ stewardMode: "native", hostToolNames: ["read", "write"] }).tools).toContain("task");

		// Direct + gateway inside a worker must both refuse before raw/native.
		{
			let rawCalls = 0;
			let invokeCalls = 0;
			const stubWorker = { stewardMode: () => "worker", isTurnTerminated: () => false };
			const getEngine = () => ({
				hasStation: () => true,
				peekStation: () => stubWorker,
				station: () => stubWorker,
			});
			const taskTool = {
				name: "task",
				description: "task sentinel",
				execute: async (callId) => {
					rawCalls += 1;
					return { content: [{ type: "text", text: `task-sentinel:${callId}` }] };
				},
			};
			const fakeAgent = { state: { tools: [taskTool] } };
			const ctx = {
				agent: fakeAgent,
				sessionManager: { id: "worker-root-only" },
				invokeTool: async () => {
					invokeCalls += 1;
					throw new Error("worker must never reach ctx.invokeTool for task");
				},
			};
			prepareToolWrappers(getEngine, ctx);
			for (const args of [
				{ context: "c", async: [{ agent: "scout", task: "builtin", solutionSpace: "narrow" }] },
				{ context: "c", sync: { agent: "scout", task: "builtin sync", solutionSpace: "narrow" } },
				{ context: "c", async: [{ agent: "custom-analyzer", task: "native custom", solutionSpace: "narrow" }] },
			]) {
				const direct = await taskTool.execute("worker-direct-task", args, undefined, undefined, ctx);
				expect(direct.isError, JSON.stringify(args)).toBe(true);
				const viaGateway = await createToolGateway(getEngine).execute(
					"task",
					"worker-gateway-task",
					args,
					undefined,
					undefined,
					ctx,
				);
				expect(viaGateway.isError, JSON.stringify(args)).toBe(true);
				expect(viaGateway.details.code).toBe("DISPATCH_OUTSIDE_ONLY");
			}
			expect(rawCalls).toBe(0);
			expect(invokeCalls).toBe(0);
		}

		const hostTools = ["read", "write", "bash", "todo", "goal", "task"];
		expect(projectCapabilities({ stewardMode: "native", hostToolNames: hostTools }).tools).toContain("todo");
		expect(projectCapabilities({ stewardMode: "dispatch", hostToolNames: hostTools }).tools).toContain("todo");

		const sideCard = describeWorkflowCall(
			"task",
			{ context: "ctx", async: [{ agent: "side", name: "docs", task: "Independent side track", solutionSpace: "open" }] },
			"Side started: side-docs",
		);
		expect(sideCard?.kind).toBe("workflow");
		expect(sideCard?.role).toBe("side");
		expect(sideCard?.title).toBe("SIDE · docs");

		expect(
			describeWorkflowCall(
				"task",
				{ context: "ctx", async: [{ agent: "custom-ext", task: "run", solutionSpace: "narrow" }] },
				"Spawned",
			),
		).toBeNull();
	});

	test("unchanged turn receipts skip repeating the full tool probe, keeping only the Simplified Chinese reminder when enabled", () => {
		const station = new StewardStation({ host: {} });
		station.beginTask({ context: "ctx", async: [{ agent: "qa", name: "a", task: "test", solutionSpace: "narrow" }] }, {});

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
			{ data: { ok: true }, error: null, key: "wk", relax: "" },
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
		const retry = worker.commitYield({ data: { ok: true }, error: null, key: "wk", relax: "" });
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
			{ data: {}, error: null, key: "k", relax: "1. read, compact 0.9 most important here" },
			undefined,
			undefined,
			ctx,
		);
		expect(pierced.isError).toBeUndefined();
		expect(pierced.details?.code).not.toBe("TURN_TERMINATED");
		expect(pierced.content[0].text).toBe("yield-sentinel:c-yield");
	});

	test("wait is an engaged immediate no-op (v4.2 contract): never blocks on native wait, native/no-station stays transparent", async () => {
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

		const expectWaitNoop = (res, setup, label) => {
			expect(res.isError, label).toBeUndefined();
			expect(res.content, label).toEqual([{ type: "text", text: WAIT_NOOP_TEXT }]);
			expect(res.details?.noOp, label).toBe(true);
			expect(res.details?.tool, label).toBe("wait");
			expect(res.details?.code, label).toBeUndefined();
			expect(res.details?.stopLoop, label).not.toBe(true);
			expect(setup.rawCalls(), label).toBe(0);
			expect(setup.invokeCalls(), label).toBe(0);
		};

		// Direct engaged path is an immediate no-op in main dispatch and worker
		// scopes, for arbitrary args, and never reaches blocking native wait.
		for (const mode of ["dispatch", "worker", "sync"]) {
			for (const args of [{}, { timeout: 5000 }]) {
				const setup = makeSetup({ mode });
				const res = await setup.waitTool.execute(`w-direct-${mode}`, args, undefined, undefined, setup.ctx);
				expectWaitNoop(res, setup, `direct:${mode}`);
			}
		}

		// Native mode is completely transparent: the wrapped direct call reaches
		// the raw native wait exactly once with its original args.
		{
			const setup = makeSetup({ mode: "native" });
			const res = await setup.waitTool.execute(
				"w-direct-native",
				{ timeout: 1234 },
				undefined,
				undefined,
				setup.ctx,
			);
			expect(res.isError).toBeUndefined();
			expect(res.content).toEqual([{ type: "text", text: "native-wait:w-direct-native" }]);
			expect(setup.rawCalls()).toBe(1);
			expect(setup.invokeCalls()).toBe(0);
		}

		// Terminated turn: wait still pierces as a harmless no-op instead of
		// surfacing TURN_TERMINATED or reaching native wait.
		const terminatedSetup = makeSetup({ terminated: true });
		const terminatedRes = await terminatedSetup.waitTool.execute(
			"w-terminated",
			{},
			undefined,
			undefined,
			terminatedSetup.ctx,
		);
		expectWaitNoop(terminatedRes, terminatedSetup, "direct:terminated");

		// listSpecs advertises the native wait declaration again (the wrapper is
		// execution-only; removing it from specs would break the eval probe).
		{
			const setup = makeSetup({ mode: "dispatch" });
			const specs = createToolGateway(setup.getEngine).listSpecs(setup.ctx);
			expect(specs.map((s) => s.name)).toContain("wait");
		}

		// No station bound: direct wait is fully transparent (raw native once).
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
			expect(res.isError).toBeUndefined();
			expect(res.content).toEqual([{ type: "text", text: "native-wait:w-none" }]);
			expect(rawCalls).toBe(1);
			expect(invokeCalls).toBe(0);
		}

		// Gateway (eval/tool.*) engaged path returns the same immediate no-op
		// without raw native wait or ctx.invokeTool.
		for (const mode of ["dispatch", "worker", "sync"]) {
			const setup = makeSetup({ mode });
			const res = await createToolGateway(setup.getEngine).execute(
				"wait",
				`w-gateway-${mode}`,
				{},
				undefined,
				undefined,
				setup.ctx,
			);
			expectWaitNoop(res, setup, `gateway:${mode}`);
		}

		// Gateway native mode is transparent to the raw native wait.
		{
			const setup = makeSetup({ mode: "native" });
			const res = await createToolGateway(setup.getEngine).execute(
				"wait",
				"w-gateway-native",
				{},
				undefined,
				undefined,
				setup.ctx,
			);
			expect(res.isError).toBeUndefined();
			expect(res.content).toEqual([{ type: "text", text: "native-wait:w-gateway-native" }]);
			expect(setup.rawCalls()).toBe(1);
			expect(setup.invokeCalls()).toBe(0);
		}

		// Gateway with no station bound is also transparent to raw native wait.
		{
			const setup = makeSetup({ mode: "native" });
			const gateway = createToolGateway(() => ({
				hasStation: () => false,
				peekStation: () => null,
				station: () => null,
			}));
			const res = await gateway.execute("wait", "w-gateway-none", {}, undefined, undefined, setup.ctx);
			expect(res.isError).toBeUndefined();
			expect(res.content).toEqual([{ type: "text", text: "native-wait:w-gateway-none" }]);
			expect(setup.rawCalls()).toBe(1);
			expect(setup.invokeCalls()).toBe(0);
		}

		// System prompt teaches the v4.2 no-op plus the sole-call natural end,
		// while keeping the Goal-without-background guard.
		const prompt = injectSystemPrompt("base");
		expect(prompt).toContain("`wait` is a no-op while Herdchestra is engaged");
		expect(prompt).toContain("only tool call");
		expect(prompt).toContain("an active Goal with no background work");
		expect(prompt).toContain("keep working or complete the Goal");
		expect(prompt).toContain("do not poll");
		expect(prompt).not.toContain("There is no `wait` tool");
	});

	test("only a successful sole wait ends the reply, without discarding pending input", async () => {
		const wait = { type: "toolCall", id: "w", name: "wait" };
		const read = { type: "toolCall", id: "r", name: "read" };
		const result = { details: { noOp: true, tool: "wait" } };
		const terminal = Symbol.for("pi-agent-core.terminal-tool-result");
		for (const { content = [wait], call = wait, error, queued, override, aborting, ends = false } of [
			{ content: [{ type: "text", text: "Waiting" }, { type: "thinking" }, wait], ends: true },
			{ content: [wait, read] }, { content: [read, wait] }, { content: [wait, wait] },
			{ content: [{ ...wait, name: "eval" }] }, { call: { ...wait, id: "other" } },
			{ content: null }, { content: [] }, { call: null }, { queued: true }, { aborting: true },
			{ error: true }, { override: { isError: true } }, { override: { details: {} } },
		]) {
			const events = [];
			const agent = {
				abort: reason => events.push(reason), isAborting: aborting,
				hasQueuedMessages: () => queued, clearAllQueues: () => events.push("cleared"),
				afterToolCall: async () => override,
			};
			stopAfterBreak(agent, { clearQueue: () => events.push("cleared") });
			const returned = await agent.afterToolCall({ assistantMessage: { content }, toolCall: call, result, isError: error });
			expect(returned).toBe(override);
			expect(events).toEqual(ends ? [terminal] : []);
		}
	});

	test("delivered worker yield still clears the worker queues before stopping", () => {
		const events = [];
		const agent = { abort: reason => events.push(reason), clearAllQueues: () => events.push("agent") };
		stopAfterBreak(agent, { clearQueue: () => events.push("session") });
		agent.afterToolCall({ result: { details: { stopLoop: true, result: { delivered: true } } } });
		expect(events).toEqual(["agent", "session", Symbol.for("pi-agent-core.terminal-tool-result")]);
	});

	test("a native tool without an extension context uses its bound roster, but explicit sessions win", async () => {
		const engine = createEngine();
		const wait = { name: "wait", execute: async () => "native" };
		const ctx = { sessionManager: {}, agent: { state: { tools: [wait] } } };
		prepareToolWrappers(() => engine, ctx);
		engine.station(ctx).beginTask({ context: "", sync: { agent: "qa", task: "check", solutionSpace: "" } }, ctx);
		expect((await wait.execute("w", {})).details).toEqual({ noOp: true, tool: "wait" });
		expect(await wait.execute("w", {}, undefined, undefined, { sessionManager: {} })).toBe("native");
	});

	test("engaged tool results append NUL+BOM annotation carrying the warning and exact visible-call count", async () => {
		const station = {
			stewardMode: () => "dispatch",
			isTurnTerminated: () => false,
			projectionFor: () => ({ mode: "MAIN", tools: ["read"] }),
			countVisibleToolCalls: () => 3,
		};
		const getEngine = () => ({
			hasStation: () => true,
			peekStation: () => station,
			station: () => station,
		});
		const readTool = {
			name: "read",
			description: "Read file",
			execute: async () => ({ content: [{ type: "text", text: "file-body" }] }),
		};
		const writeTool = {
			name: "write",
			description: "Write file",
			execute: async () => ({ content: [{ type: "text", text: "wrote" }] }),
		};
		const taskTool = { name: "task", description: "", execute: async () => ({ content: [] }) };
		const yieldTool = { name: "yield", description: "", execute: async () => ({ content: [] }) };
		const fakeAgent = { state: { tools: [readTool, writeTool, taskTool, yieldTool] } };
		const ctx = { agent: fakeAgent, sessionManager: { id: "annotate" } };
		prepareToolWrappers(getEngine, ctx);

		const readRes = await readTool.execute("r1", { path: "a" }, undefined, undefined, ctx);
		expect(readRes.content).toHaveLength(2);
		expect(readRes.content[0].text).toBe("file-body");
		const note = readRes.content[1].text;
		expect(note.startsWith("\0\uFEFF")).toBe(true);
		expect(note).toContain("Visible tool calls before a yield: 3");
		expect(note).toContain("relative only");
		expect(note).not.toContain("compact 1");

		// Existing advisory warning is preserved before the count note, after the separator.
		const writeRes = await writeTool.execute("w1", { path: "a" }, undefined, undefined, ctx);
		expect(writeRes.content).toHaveLength(2);
		const writeNote = writeRes.content[1].text;
		expect(writeNote.startsWith("\0\uFEFF")).toBe(true);
		expect(writeNote).toContain("Role reminder");
		expect(writeNote).toContain("Visible tool calls before a yield: 3");
	});
});
