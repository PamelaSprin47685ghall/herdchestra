import { describe, expect, test } from "bun:test";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import {
	defaultFeatures,
	parseFeatureEnv,
	parseHerdCommand,
	parseQaModelSpec,
} from "../../src/core/domain/features.mjs";
import {
	createScopeLedger,
	drainReadyReports,
	markScopeReady,
	registerScope,
	restoreScopeLedger,
	serializeScopeLedger,
} from "../../src/core/domain/scope-ledger.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { createEngine } from "../../src/core/engine.mjs";
import {
	deriveSubSessionConfig,
	resolveQaModelSelection,
} from "../../src/host/sub-session.mjs";

function makeFakeHost(toolNames = ["read", "write", "bash", "goal"]) {
	return {
		tools: {
			listSpecs: () =>
				toolNames.map((name) => ({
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
		},
		prefix: {
			capture: (_ctx, live, parkedIds) =>
				createMemoryPointer({ messages: live ?? [], excludeToolCallIds: [...(parkedIds ?? [])] }),
			materialize: (pointer) => (pointer?.kind === "memory" ? pointer.messages : []),
		},
		report: { record: () => {} },
	};
}

function makeFakeOwnerSession(ownerModel, extraModels = []) {
	const allModels = [ownerModel, ...extraModels];
	return {
		model: ownerModel,
		sessionId: "sess-root-1",
		cwd: "/repo",
		systemPrompt: ["Static head"],
		extensionPaths: ["/ext/herd.mjs"],
		settings: {
			get(key) {
				if (key === "models.smol") return "openai/gpt-5-mini";
				return undefined;
			},
		},
		modelRegistry: {
			authStorage: {},
			find(provider, id) {
				if (id === undefined) return allModels.find((m) => m.id === provider) ?? null;
				return allModels.find((m) => m.provider === provider && m.id === id) ?? null;
			},
			getAll: () => allModels,
		},
		sessionManager: {
			getSessionId: () => "sess-root-1",
			getCwd: () => "/repo",
			getHeader: () => ({ id: "sess-root-1", cwd: "/repo" }),
		},
		agent: {
			promptCacheKey: "root-cache-key",
			thinkingLevel: "high",
			state: { systemPrompt: ["Static head"] },
		},
		getEnabledToolNames: () => ["read", "bash", "todo", "break"],
		getActiveToolNames: () => ["read", "bash", "todo", "break"],
		getMountedToolCommandNames: () => [],
	};
}

describe("Slice 3 — 90/10 heterogeneous QA model routing", () => {
	test("parseQaModelSpec handles inherit, smol, provider/model, thinking suffix, and rejects malformed specs", () => {
		expect(parseQaModelSpec("inherit")).toEqual({
			ok: true,
			kind: "inherit",
			provider: null,
			modelId: null,
			thinking: null,
			normalized: "inherit",
		});
		expect(parseQaModelSpec("smol:low")).toEqual({
			ok: true,
			kind: "smol",
			provider: null,
			modelId: null,
			thinking: "low",
			normalized: "smol:low",
		});
		expect(parseQaModelSpec("openai/gpt-5-mini:medium")).toEqual({
			ok: true,
			kind: "explicit",
			provider: "openai",
			modelId: "gpt-5-mini",
			thinking: "medium",
			normalized: "openai/gpt-5-mini:medium",
		});
		expect(parseQaModelSpec("claude-haiku-4-5")).toEqual({
			ok: true,
			kind: "explicit",
			provider: null,
			modelId: "claude-haiku-4-5",
			thinking: null,
			normalized: "claude-haiku-4-5",
		});

		for (const bad of ["", "   ", "openai/", "/gpt-5", "smol:turbo", "a b", ":low"]) {
			expect(parseQaModelSpec(bad).ok).toBe(false);
		}
	});

	test("HERD_QA_MODEL and /herd qa-model update features cleanly", () => {
		const envOk = parseFeatureEnv({ HERD_QA_MODEL: "smol:low" });
		expect(envOk.ok).toBe(true);
		expect(envOk.values.qaModel).toBe("smol:low");

		const envBad = parseFeatureEnv({ HERD_QA_MODEL: "smol:bogus" });
		expect(envBad.ok).toBe(false);

		const cmd = parseHerdCommand("qa-model openai/gpt-5-mini:low", defaultFeatures());
		expect(cmd).toEqual({
			kind: "set",
			feature: "qaModel",
			previous: "inherit",
			state: "openai/gpt-5-mini:low",
			text: "",
			message: "qa-model=openai/gpt-5-mini:low",
		});

		const alias = parseHerdCommand("qaModel smol 顺便检查边界", defaultFeatures());
		expect(alias.kind).toBe("set");
		expect(alias.feature).toBe("qaModel");
		expect(alias.state).toBe("smol");
		expect(alias.text).toBe("顺便检查边界");
	});

	test("StewardStation forwards per-todo model/thinking override or feature default into launchSpec", () => {
		const station = new StewardStation({
			host: makeFakeHost(),
			env: { HERD_QA_MODEL: "smol:low" },
		});

		const fromFeature = station.beginTodo({ mode: "async", role: "qa", name: "a", task: "t1" }, {});
		expect(fromFeature.kind).toBe("async");
		expect(fromFeature.launchSpec.qaModel).toBe("smol:low");
		expect(fromFeature.launchSpec.qaThinking).toBe("low");

		const override = station.beginTodo(
			{
				mode: "async",
				role: "qa",
				name: "b",
				task: "t2",
				model: "openai/gpt-5-mini",
				thinking: "minimal",
			},
			{},
		);
		expect(override.kind).toBe("async");
		expect(override.launchSpec.qaModel).toBe("openai/gpt-5-mini");
		expect(override.launchSpec.qaThinking).toBe("minimal");

		const rejected = station.beginTodo(
			{ mode: "async", role: "qa", name: "c", task: "t3", model: "bad:unknown_level" },
			{},
		);
		expect(rejected.kind).toBe("error");
		expect(rejected.result.isError).toBe(true);
	});

	test("resolveQaModelSelection + deriveSubSessionConfig isolate promptCacheKey for heterogeneous QA and preserve it on inherit", () => {
		const opus = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
		const mini = { provider: "openai", id: "gpt-5-mini", api: "openai-completions" };
		const ownerSession = makeFakeOwnerSession(opus, [mini]);
		const childManager = { getSessionId: () => "child-1", getCwd: () => "/repo" };

		// 1. inherit -> same model, exact owner promptCacheKey preserved.
		const inheritSel = resolveQaModelSelection({ ownerSession, qaModel: "inherit" });
		expect(inheritSel.model).toBe(opus);
		expect(inheritSel.heterogeneous).toBe(false);
		const inheritCfg = deriveSubSessionConfig({
			ownerSession,
			childSessionManager: childManager,
			scopeId: "qa-inherit",
			model: inheritSel.model,
		});
		expect(inheritCfg.ok).toBe(true);
		expect(inheritCfg.config.providerPromptCacheKey).toBe("root-cache-key");
		expect(inheritCfg.config.model).toBe(opus);

		// 2. smol:low -> resolves via settings/smol to gpt-5-mini and isolates promptCacheKey.
		const smolSel = resolveQaModelSelection({ ownerSession, qaModel: "smol:low" });
		expect(smolSel.model).toBe(mini);
		expect(smolSel.thinkingLevel).toBe("low");
		expect(smolSel.heterogeneous).toBe(true);
		expect(smolSel.fallback).toBe(false);
		const smolCfg = deriveSubSessionConfig({
			ownerSession,
			childSessionManager: childManager,
			scopeId: "qa-smol",
			model: smolSel.model,
			thinkingLevel: smolSel.thinkingLevel,
		});
		expect(smolCfg.ok).toBe(true);
		expect(smolCfg.config.model).toBe(mini);
		expect(smolCfg.config.thinkingLevel).toBe("low");
		expect(smolCfg.config.providerPromptCacheKey).toBe("root-cache-key:qa:openai:gpt-5-mini");
		expect(smolCfg.config.taskPromptCacheKey).toBeUndefined();

		// 3. Unknown model falls back safely to owner model with fallback=true.
		const missingSel = resolveQaModelSelection({
			ownerSession,
			qaModel: "anthropic/non-existent-model",
		});
		expect(missingSel.model).toBe(opus);
		expect(missingSel.heterogeneous).toBe(false);
		expect(missingSel.fallback).toBe(true);
	});
});

describe("Slice 4 — Lossless full QA reports & short-window wake coalescing", () => {
	test("4.1 scope-ledger preserves 30k-char QA reports losslessly across serialize/restore/drain", () => {
		let ledger = createScopeLedger();
		const reg = registerScope(ledger, { task: "Deep audit", name: "audit" });
		ledger = reg.ledger;
		const fullReport = `BEGIN_AUDIT\n${"DETAIL_LINE_0123456789\n".repeat(1500)}END_AUDIT`;
		expect(fullReport.length).toBeGreaterThan(30_000);

		const settled = markScopeReady(ledger, reg.scopeId, { report: fullReport, failed: false });
		expect(settled.ok).toBe(true);
		expect(settled.record.report).toBe(fullReport);

		const restored = restoreScopeLedger(serializeScopeLedger(settled.ledger));
		const drained = drainReadyReports(restored);
		expect(drained.reports).toHaveLength(1);
		expect(drained.reports[0].report).toBe(fullReport);
	});

	function createControlledEngine(wakeCoalesceMs) {
		const steered = [];
		const gates = new Map();
		const observedSpecs = [];
		const engine = createEngine({
			host: makeFakeHost(),
			wakeCoalesceMs,
			tickets: {
				canSteer: true,
				steer: (text) => {
					steered.push(text);
					return true;
				},
				createQaSubSession: async ({ scopeId, qaModel, qaThinking }) => {
					observedSpecs.push({ scopeId, qaModel, qaThinking });
					return {
						ok: true,
						session: {
							agent: { state: { stopReason: "stop" } },
							prompt: async () => {
								const report = await new Promise((resolve) => {
									gates.set(scopeId, resolve);
								});
								const brk = engine.tools.find((t) => t.name === "break");
								await brk.execute("call-brk", { report }, undefined, undefined, {
									agent: { id: scopeId },
								});
							},
						},
					};
				},
				disposeSubSession: async () => {},
			},
		});
		return { engine, steered, gates, observedSpecs };
	}

	async function waitForGate(gates, scopeId) {
		for (let i = 0; i < 40; i += 1) {
			if (gates.has(scopeId)) return gates.get(scopeId);
			await new Promise((r) => setTimeout(r, 5));
		}
		throw new Error(`gate not registered for ${scopeId}`);
	}

	test("4.2 coalesces concurrent QA completions into one wake and flushes immediately when last QA finishes", async () => {
		const { engine, steered, gates, observedSpecs } = createControlledEngine(120);
		const ctx = { sessionManager: { id: "wake-1" }, agent: { id: "Main" } };
		const todoTool = engine.tools.find((t) => t.name === "todo");

		const r1 = await todoTool.execute(
			"t1",
			{ mode: "async", role: "qa", name: "a", task: "task a", model: "smol:low" },
			undefined,
			undefined,
			ctx,
		);
		const r2 = await todoTool.execute(
			"t2",
			{ mode: "async", role: "qa", name: "b", task: "task b" },
			undefined,
			undefined,
			ctx,
		);
		const s1 = r1.details.result.scope;
		const s2 = r2.details.result.scope;
		engine.station(ctx).onSessionStop(ctx, { officialGoalActive: false });

		const finish1 = await waitForGate(gates, s1);
		const finish2 = await waitForGate(gates, s2);
		expect(observedSpecs.find((s) => s.scopeId === s1)).toEqual({
			scopeId: s1,
			qaModel: "smol:low",
			qaThinking: "low",
		});

		// First QA finishes while second is still running -> held inside 120ms coalescing window.
		finish1("REPORT_ALPHA");
		await new Promise((r) => setTimeout(r, 25));
		expect(steered).toHaveLength(0);

		// Second (last) QA finishes -> flushes immediately without waiting remaining window!
		const tFlushStart = Date.now();
		finish2("REPORT_BETA");
		await new Promise((r) => setTimeout(r, 20));
		const elapsed = Date.now() - tFlushStart;
		expect(steered).toHaveLength(1);
		expect(steered[0]).toContain("REPORT_ALPHA");
		expect(steered[0]).toContain("REPORT_BETA");
		expect(elapsed).toBeLessThan(95);
	});

	test("4.2 wakes on coalescing timer if sibling QA stays slow, and cancels cleanly on user abort", async () => {
		const { engine, steered, gates } = createControlledEngine(35);
		const ctx = { sessionManager: { id: "wake-2" }, agent: { id: "Main" } };
		const todoTool = engine.tools.find((t) => t.name === "todo");

		const r1 = await todoTool.execute("t1", { mode: "async", role: "qa", name: "fast", task: "fast" }, undefined, undefined, ctx);
		const r2 = await todoTool.execute("t2", { mode: "async", role: "qa", name: "slow", task: "slow" }, undefined, undefined, ctx);
		engine.station(ctx).onSessionStop(ctx, { officialGoalActive: false });

		const finishFast = await waitForGate(gates, r1.details.result.scope);
		await waitForGate(gates, r2.details.result.scope);

		// Fast QA finishes; slow QA keeps running -> after 35ms timer fires wake with fast report.
		finishFast("FAST_DONE");
		await new Promise((r) => setTimeout(r, 65));
		expect(steered).toHaveLength(1);
		expect(steered[0]).toContain("FAST_DONE");

		// Abort cancellation: armed coalescing timer must produce zero ghost wakes after user abort.
		const abortHarness = createControlledEngine(55);
		const abortCtx = { sessionManager: { id: "wake-abort" }, agent: { id: "Main" } };
		const abortTodo = abortHarness.engine.tools.find((t) => t.name === "todo");
		const a1 = await abortTodo.execute("a1", { mode: "async", role: "qa", name: "x", task: "x" }, undefined, undefined, abortCtx);
		const a2 = await abortTodo.execute("a2", { mode: "async", role: "qa", name: "y", task: "y" }, undefined, undefined, abortCtx);
		abortHarness.engine.station(abortCtx).onSessionStop(abortCtx, { officialGoalActive: false });

		const finishX = await waitForGate(abortHarness.gates, a1.details.result.scope);
		await waitForGate(abortHarness.gates, a2.details.result.scope);

		finishX("SHOULD_NOT_WAKE");
		await new Promise((r) => setTimeout(r, 15));
		abortHarness.engine.userAbort(abortCtx, { reason: "user cancelled" });
		await new Promise((r) => setTimeout(r, 80));
		expect(abortHarness.steered).toHaveLength(0);
	});
});
