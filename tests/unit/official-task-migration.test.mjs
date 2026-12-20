// Adversarial CCT RED tests for migrating Herdchestra async sub-sessions to
// official oh-my-pi TaskTool delegation + official parent JSONL cross-thread
// 0-miss KV-cache sharing.

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../../src/core/engine.mjs";
import { injectSystemPrompt } from "../../src/core/prompts.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { executeControlTicket } from "../../src/core/tickets/control-ticket.mjs";
import {
	createPrefixMaterializer,
	markOfficialPendingForks,
	readOfficialParentForkContext,
	recordOfficialForks,
	waitForOfficialParentForkContext,
} from "../../src/host/prefix-store.mjs";
import { applyQaToolPrefix, pinQaToolPrefix } from "../../src/host/qa-cache-prefix.mjs";
import { makeFakeHost } from "../helpers/engine-harness.mjs";

const tempDirs = [];

function makeTempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herd-official-task-"));
	tempDirs.push(dir);
	return dir;
}

function appendJsonl(file, entry) {
	fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

describe("CCT — Official TaskTool delegation & yield wrapper parity", () => {
	// Requirement vector:
	// R1: sync-only stays in-session without invoking native TaskTool
	// R2: sync+async commits sync overlay AND invokes native TaskTool via ctx.invokeTool with agent:"task", outputSchema:{}
	// R3: batch mode (task.batch !== false) uses { context, wake:"all", tasks:[...] }; non-batch falls back per-item flat
	// R4: forbidden model/thinking/effort still rejected before any dispatch or native call
	// R5: yield in sync exits overlay non-terminally without calling native yield; yield in worker returns top-level YieldDetails; yield in MAIN forwards to native yield
	const taskCases = [
		{
			name: "sync-only stays in-session, never invokes native task",
			batchEnabled: true,
			args: {
				context: "Harden parser",
				sync: { agent: "scout", name: "Inspect", task: "Read parser", solutionSpace: "narrow" },
				async: [],
			},
			reqs: ["R1"],
			expected: { invokeCount: 0, stewardMode: "sync", isError: false },
		},
		{
			name: "sync+async batch delegates via ctx.invokeTool with agent:task, outputSchema:{}, wake:all",
			batchEnabled: true,
			args: {
				context: "Harden parser",
				sync: { agent: "devops", name: "Lead", task: "Implement fix", solutionSpace: "narrow" },
				async: [
					{ agent: "scout", name: "Map", task: "Map callers", solutionSpace: "open" },
					{ agent: "qa", name: "Verify", task: "Write RED tests", solutionSpace: "narrow" },
				],
			},
			reqs: ["R2", "R3"],
			expected: {
				invokeCount: 1,
				stewardMode: "sync",
				isError: false,
				wake: "all",
				taskCount: 2,
				agentAllTask: true,
				emptyOutputSchema: true,
			},
		},
		{
			name: "sync+async non-batch (task.batch=false) falls back to per-item flat native calls",
			batchEnabled: false,
			args: {
				context: "Harden parser",
				sync: { agent: "devops", task: "Implement fix", solutionSpace: "narrow" },
				async: [
					{ agent: "scout", name: "Map", task: "Map callers", solutionSpace: "open" },
					{ agent: "qa", name: "Verify", task: "Write RED tests", solutionSpace: "narrow" },
				],
			},
			reqs: ["R2", "R3"],
			expected: {
				invokeCount: 2,
				stewardMode: "sync",
				isError: false,
				agentAllTask: true,
				emptyOutputSchema: true,
			},
		},
		{
			name: "forbidden model override rejected cleanly before native invokeTool",
			batchEnabled: true,
			args: {
				context: "Harden parser",
				sync: { agent: "devops", task: "Implement", solutionSpace: "narrow" },
				async: [{ agent: "qa", task: "Test", solutionSpace: "narrow", model: "openai/gpt-5" }],
			},
			reqs: ["R4"],
			expected: { invokeCount: 0, stewardMode: "native", isError: true, code: "MODEL_OVERRIDE_FORBIDDEN" },
		},
	];

	test.each(taskCases)("$name", async ({ batchEnabled, args, expected }) => {
		const appendedCustom = [];
		const engine = createEngine({
			host: makeFakeHost({
				session: {
					settingsOf: () => ({
						get: (key) => (key === "task.batch" ? batchEnabled : undefined),
					}),
				},
			}),
			tickets: {},
		});
		const taskTool = engine.tools.find((t) => t.name === "task");
		const nativeCalls = [];
		const ctx = {
			sessionManager: {
				id: "main-sess",
				getSessionFile: () => null,
				appendCustomEntry: (customType, data) => appendedCustom.push({ customType, data }),
			},
			agent: { id: "Main" },
			messages: [{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 }],
			invokeTool: async (params, opts) => {
				nativeCalls.push({ params, opts });
				return {
					content: [{ type: "text", text: "Spawned background task(s)." }],
					details: { async: { state: "running", jobId: "j-1", type: "task" } },
				};
			},
		};

		const result = await taskTool.execute("call-1", args, undefined, undefined, ctx);
		expect(Boolean(result.isError)).toBe(expected.isError);
		if (expected.code) expect(result.details?.code).toBe(expected.code);
		expect(nativeCalls).toHaveLength(expected.invokeCount);
		expect(engine.station(ctx).stewardMode()).toBe(expected.stewardMode);

		if (expected.invokeCount === 1 && batchEnabled) {
			const call = nativeCalls[0].params;
			expect(call.wake).toBe("all");
			expect(Array.isArray(call.tasks)).toBe(true);
			expect(call.tasks).toHaveLength(expected.taskCount);
			for (const item of call.tasks) {
				expect(item.agent).toBe("task");
				expect(item.outputSchema).toEqual({});
				expect(typeof item.name).toBe("string");
				expect(item.name.length).toBeGreaterThan(0);
			}
		} else if (expected.invokeCount > 0 && !batchEnabled) {
			for (const call of nativeCalls) {
				expect(call.params.agent).toBe("task");
				expect(call.params.outputSchema).toEqual({});
				expect(call.params.tasks).toBeUndefined();
			}
		}
	});

	test("R5: yield in TaskTool worker forwards native YieldDetails at top level (status/data/error/type) without nesting", async () => {
		const station = new StewardStation({ host: makeFakeHost(), tickets: {} });
		// Enter sync, then yield in sync must NOT call native yield.
		await executeControlTicket(station, "task", {
			context: "Work",
			sync: { agent: "scout", task: "Check", solutionSpace: "narrow" },
			async: [],
		});
		const syncNative = [];
		const syncYield = await executeControlTicket(
			station,
			"yield",
			{ data: { ok: true } },
			{
				ctx: {
					invokeTool: async (params) => {
						syncNative.push(params);
						return { content: [], details: {} };
					},
				},
			},
		);
		expect(syncNative).toHaveLength(0);
		expect(syncYield.details?.result?.exitedScope).toBe(true);

		// Subagent context (official TaskTool child without custom WorkerStation) must forward
		// native YieldDetails top-level fields so TaskTool yieldItem() latches settlement.
		const childNative = [];
		const childRes = await executeControlTicket(
			null,
			"yield",
			{ data: { answer: 42 } },
			{
				ctx: {
					agent: { id: "qa-1", kind: "sub", depth: 1 },
					invokeTool: async (params) => {
						childNative.push(params);
						return {
							content: [{ type: "text", text: "Yielded" }],
							details: {
								status: "success",
								data: params.data,
								type: "final",
							},
						};
					},
				},
			},
		);
		expect(childNative).toHaveLength(1);
		expect(childRes.details?.status).toBe("success");
		expect(childRes.details?.data).toEqual({ answer: 42 });
		expect(childRes.details?.type).toBe("final");
		expect(childRes.details?.nativeYield).toBeUndefined();
	});
});

describe("CCT — Cross-thread 0-miss parent JSONL KV-cache recovery", () => {
	test("reads committed-head, promptCacheKey, herdchestra.fork PrefixPointer, and date-cwd-reminder directly from parent JSONL without separate snapshot files", () => {
		const dir = makeTempDir();
		const parentFile = path.join(dir, "main.jsonl");
		const basePrompt = ["Base system block"];
		const matchingModel = { provider: "anthropic", id: "claude-sonnet-4-6" };
		const otherModel = { provider: "openai", id: "gpt-5-mini" };
		const wireTools = {
			modelKey: "anthropic\u0000claude-sonnet-4-6\u0000",
			tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
			standby: [],
			dialect: undefined,
			intentTracing: false,
			pruned: false,
		};

		appendJsonl(parentFile, { type: "session", version: 3, id: "sess-root-99", cwd: dir });
		appendJsonl(parentFile, {
			type: "custom",
			id: "c-dcw",
			parentId: null,
			customType: "date-cwd-reminder",
			data: { date: "2026-12-19", cwd: dir },
		});
		appendJsonl(parentFile, {
			type: "custom",
			id: "c-head",
			parentId: "c-dcw",
			customType: "committed-head",
			data: {
				version: "19.8.2",
				modelKey: "anthropic\u0000claude-sonnet-4-6\u0000",
				systemPrompt: basePrompt,
				wire: wireTools,
				parameterHashes: { read: "h1" },
			},
		});
		appendJsonl(parentFile, {
			type: "message",
			id: "m-1",
			parentId: "c-head",
			message: { role: "user", content: [{ type: "text", text: "PARENT-TURN-1" }], timestamp: 10 },
		});

		const forkByteOffset = fs.statSync(parentFile).size;
		appendJsonl(parentFile, {
			type: "custom",
			id: "c-fork",
			parentId: "m-1",
			customType: "herdchestra.fork",
			data: {
				scopeKey: "qa-1",
				role: "qa",
				byteOffset: forkByteOffset,
				leafId: "m-1",
				excludeToolCallIds: ["park-1"],
			},
		});
		// Parent appends more work after fork; child must NEVER see it.
		appendJsonl(parentFile, {
			type: "message",
			id: "m-2",
			parentId: "c-fork",
			message: { role: "assistant", content: [{ type: "text", text: "POST-FORK-PARENT-ONLY" }], timestamp: 20 },
		});

		// Same-model child: recovers matching committed-head, effective systemPrompt, promptCacheKey, and fork pointer.
		const sameRoute = readOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: "qa-1",
			model: matchingModel,
		});
		expect(sameRoute.role).toBe("qa");
		expect(sameRoute.promptCacheKey).toBe("sess-root-99");
		expect(sameRoute.systemPrompt).toEqual(injectSystemPrompt(basePrompt));
		expect(sameRoute.wire).toEqual(wireTools);
		expect(sameRoute.pointer.byteOffset).toBe(forkByteOffset);
		expect(sameRoute.dateCwdReminders).toEqual([{ date: "2026-12-19", cwd: dir }]);

		const materialized = createPrefixMaterializer().materialize(sameRoute.pointer);
		expect(materialized).toHaveLength(1);
		expect(materialized[0].content[0].text).toBe("PARENT-TURN-1");

		// Heterogeneous-model child (@smol): does NOT inherit parent's promptCacheKey or wireTools.
		const heteroRoute = readOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: "qa-1",
			model: otherModel,
		});
		expect(heteroRoute.wire).toBeNull();
		expect(heteroRoute.promptCacheKey).toBeNull();
		expect(heteroRoute.pointer.byteOffset).toBe(forkByteOffset);
	});

	test("applyQaToolPrefix allows both `goal` and `todo` stripped from TaskTool children while keeping exact parent wire order", () => {
		const model = {
			api: "openai-responses",
			provider: "openai",
			id: "gpt-5",
			baseUrl: "https://api.openai.com/v1",
		};
		const parentTools = [
			{ type: "function", name: "read", description: "read", parameters: { type: "object" } },
			{ type: "function", name: "todo", description: "todo", parameters: { type: "object" } },
			{ type: "function", name: "goal", description: "goal", parameters: { type: "object" } },
			{ type: "function", name: "yield", description: "yield", parameters: { type: "object" } },
		];
		const key = JSON.stringify([
			"openai-responses",
			"openai",
			"gpt-5",
			"https://api.openai.com/v1",
			"gpt-5",
			"sess-1",
			null,
		]);
		const childSession = {};
		pinQaToolPrefix(childSession, { key, tools: parentTools });

		const rewritten = applyQaToolPrefix(
			childSession,
			{
				model: "gpt-5",
				prompt_cache_key: "sess-1",
				input: [],
				tools: [
					{ type: "function", name: "yield", description: "yield", parameters: { type: "object" } },
					{ type: "function", name: "read", description: "read", parameters: { type: "object" } },
				],
			},
			model,
		);
		expect(rewritten).toBeDefined();
		expect(rewritten.tools.map((t) => t.name)).toEqual(["read", "todo", "goal", "yield"]);
	});

	test("StewardStation awaits host wake source without custom runningCount or wakeTimers", () => {
		const station = new StewardStation({
			host: makeFakeHost({
				session: { hasWakeSource: () => true },
			}),
			tickets: {},
		});
		station.onTaskDispatched();
		const decision = station.stopDecision({ runningCount: 0, readyCount: 0 }, true);
		expect(decision.action).toBe("await-host");
	});

	test("non-Herd native subagents (not in herdchestra.fork-pending) exit hydration in 0ms without polling", async () => {
		const dir = makeTempDir();
		const parentFile = path.join(dir, "main.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: "sess-native", cwd: dir });
		appendJsonl(parentFile, {
			type: "custom",
			id: "c-pend",
			parentId: null,
			customType: "herdchestra.fork-pending",
			data: { scopes: [{ scopeKey: "qa-herd", role: "qa" }] },
		});

		// Unrelated native subagent scope: must return null immediately, never poll.
		const started = Date.now();
		const nativeResult = await waitForOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: "native-reviewer",
			model: null,
			timeoutMs: 2000,
		});
		expect(nativeResult).toBeNull();
		expect(Date.now() - started).toBeLessThan(100);

		// Herd scope registered in pending: wait resolves as soon as its fork lands.
		const waitPromise = waitForOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: "qa-herd",
			timeoutMs: 1000,
			pollMs: 5,
		});
		setTimeout(() => {
			appendJsonl(parentFile, {
				type: "custom",
				id: "c-fork",
				parentId: "c-pend",
				customType: "herdchestra.fork",
				data: {
					scopeKey: "qa-herd",
					role: "qa",
					byteOffset: fs.statSync(parentFile).size,
					leafId: null,
					excludeToolCallIds: [],
				},
			});
		}, 10);
		const herdResult = await waitPromise;
		expect(herdResult?.role).toBe("qa");
		expect(herdResult?.pointer?.kind).toBe("disk");
	});

	test("--no-session in-memory pending/fork wait resolves cleanly", async () => {
		const state = { pending: new Set(), forks: new Map() };
		const scopes = [{ scopeKey: "qa-mem", role: "qa" }];
		expect(markOfficialPendingForks(null, scopes, { inMemoryState: state })).toBe(true);

		// Immediately pending, not yet a fork.
		expect(readOfficialParentForkContext({ parentSessionFile: null, scopeKey: "qa-mem", inMemoryState: state })).toEqual({ pending: true });

		const waitPromise = waitForOfficialParentForkContext({
			parentSessionFile: null,
			scopeKey: "qa-mem",
			inMemoryState: state,
			timeoutMs: 1000,
			pollMs: 5,
		});
		const { createMemoryPointer } = await import("../../src/core/domain/prefix-pointer.mjs");
		setTimeout(() => {
			recordOfficialForks(
				null,
				[
					{
						scopeKey: "qa-mem",
						role: "qa",
						birthReceipt: "You are now in scope qa-mem",
						parentCapKeys: ["read"],
						pointer: createMemoryPointer({ messages: [{ role: "user", content: [{ type: "text", text: "mem" }] }] }),
					},
				],
				{ inMemoryState: state },
			);
		}, 10);
		const resolved = await waitPromise;
		expect(resolved?.scopeKey).toBe("qa-mem");
		expect(resolved?.birthReceipt).toContain("qa-mem");
		expect(resolved?.pointer?.kind).toBe("memory");
		expect(state.pending.has("qa-mem")).toBe(false);
	});
});
