import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import {
	defaultFeatures,
	mergeFeatures,
	parseFeatureEnv,
	parseHerdCommand,
	parseModelSpec,
} from "../../src/core/domain/features.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { stewardReceiptGuide } from "../../src/core/domain/guidance.mjs";
import { ROLE_SPECS, ROLES } from "../../src/core/domain/roles.mjs";
import { allocateScopeId } from "../../src/core/domain/scope-id.mjs";
import {
	createScopeLedger,
	drainReadyReports,
	markScopeReady,
	registerScope,
	restoreScopeLedger,
	serializeScopeLedger,
} from "../../src/core/domain/scope-ledger.mjs";
import { stewardToolPolicy } from "../../src/core/domain/tool-policy.mjs";
import { stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { createEngine } from "../../src/core/engine.mjs";
import {
	deriveSubSessionConfig,
	formatModelCommandNotice,
	resolveModelSelection,
} from "../../src/host/sub-session.mjs";
import { createStatusRuntime } from "../../src/host/status.mjs";
import { wireExtension } from "../../src/host/wiring.mjs";
import { applyLedgerTelemetry, createTelemetryState } from "../../src/ui/domain/telemetry.mjs";
import { discoverSessionSubagents } from "../../src/ui/runtime/subagent-reader.mjs";

function makeFakeHost(toolNames = ["read", "write", "edit", "bash", "lsp", "goal"]) {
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

class FakeOwnerSession {
	constructor(ownerModel, extraModels = [], thinkingLevel = "high") {
		this._model = ownerModel;
		this._allModels = [ownerModel, ...extraModels];
		this._thinkingLevel = thinkingLevel;
		this.sessionId = "sess-root-1";
		this.cwd = "/repo";
		this.systemPrompt = ["Static head"];
		this.extensionPaths = ["/ext/herd.mjs"];
		this.sessionManager = {
			getSessionId: () => "sess-root-1",
			getCwd: () => "/repo",
			getHeader: () => ({ id: "sess-root-1", cwd: "/repo" }),
		};
		this.agent = {
			promptCacheKey: "root-cache-key",
			thinkingLevel,
			state: { systemPrompt: ["Static head"] },
		};
	}

	get model() {
		return this._model;
	}

	get thinkingLevel() {
		return this._thinkingLevel;
	}

	get settings() {
		return {
			get(key) {
				if (key === "models.smol") return "openai/gpt-5-mini";
				return undefined;
			},
		};
	}

	get modelRegistry() {
		const allModels = this._allModels;
		return {
			authStorage: {},
			find(provider, id) {
				if (id === undefined) return allModels.find((m) => m.id === provider) ?? null;
				return allModels.find((m) => m.provider === provider && m.id === id) ?? null;
			},
			getAll: () => allModels,
		};
	}

	getEnabledToolNames() {
		return ["read", "bash", "todo", "yield"];
	}

	getActiveToolNames() {
		return ["read", "bash", "todo", "yield"];
	}

	getMountedToolCommandNames() {
		return [];
	}
}

describe("User-only /herd model routing & LLM poka-yoke", () => {
	test("task wrapper exposes disjoint sync/async fields with zero LLM model/thinking controls and optional yield fields", () => {
		const props = stewardControlSpecs.task.parameters.properties;
		expect(Object.hasOwn(props, "model")).toBe(false);
		expect(Object.hasOwn(props, "thinking")).toBe(false);
		expect(stewardControlSpecs.task.parameters.additionalProperties).toBe(false);
		expect(stewardControlSpecs.task.parameters.required).toEqual(["context", "sync"]);
		expect(Object.keys(props).sort()).toEqual(["async", "context", "sync"]);
		for (const itemProps of [props.sync.properties, props.async.items.properties]) {
			expect(itemProps.agent.enum).toEqual(["scout", "qa", "devops", "side"]);
			expect(Object.hasOwn(itemProps, "mode")).toBe(false);
			expect(Object.hasOwn(itemProps, "model")).toBe(false);
			expect(Object.hasOwn(itemProps, "thinking")).toBe(false);
			expect(Object.hasOwn(itemProps, "effort")).toBe(false);
		}
		expect(props.sync.required).toEqual(["agent", "task", "solutionSpace"]);
		expect(props.async.type).toBe("array");
		expect(props.async.items.required).toEqual(["agent", "task", "solutionSpace"]);

		const yieldProps = stewardControlSpecs.yield.parameters.properties;
		expect(stewardControlSpecs.yield.parameters.additionalProperties).toBe(false);
		expect(stewardControlSpecs.yield.parameters.required).toBeUndefined();
		expect(Object.keys(yieldProps).sort()).toEqual(["data", "error"]);
		expect(yieldProps.error.type).toBe("string");
	});

	test("parseModelSpec handles inherit, smol, @role / pi/role aliases, provider/model, thinking suffix, and rejects malformed specs", () => {
		const validCases = [
			["inherit", { kind: "inherit", provider: null, modelId: null, thinking: null, normalized: "inherit" }],
			["smol:low", { kind: "smol", provider: null, modelId: null, thinking: "low", normalized: "smol:low" }],
			["@smol", { kind: "role", roleAlias: "smol", provider: null, modelId: null, thinking: null, normalized: "@smol" }],
			["@slow:high", { kind: "role", roleAlias: "slow", provider: null, modelId: null, thinking: "high", normalized: "@slow:high" }],
			["pi/smol:low", { kind: "role", roleAlias: "smol", provider: null, modelId: null, thinking: "low", normalized: "pi/smol:low" }],
			["openai/gpt-5-mini:medium", { kind: "explicit", provider: "openai", modelId: "gpt-5-mini", thinking: "medium", normalized: "openai/gpt-5-mini:medium" }],
			["kw92/google-antigravity/gemini-3.5-flash-lite:low", { kind: "explicit", provider: "kw92", modelId: "google-antigravity/gemini-3.5-flash-lite", thinking: "low", normalized: "kw92/google-antigravity/gemini-3.5-flash-lite:low" }],
		];
		for (const [input, expected] of validCases) {
			expect(parseModelSpec(input)).toEqual({ ok: true, ...expected });
		}
		for (const bad of ["", "   ", "openai/", "/gpt-5", "smol:turbo", "a b", ":low", "@", "@a/b", "pi/"]) {
			expect(parseModelSpec(bad).ok).toBe(false);
		}
	});

	test("HERD_MODEL_* env vars and /herd model work cleanly with legacy async aliases and without sync keys", () => {
		expect(parseFeatureEnv({ HERD_MODEL: "smol:medium" })).toEqual({
			ok: true,
			values: { chinese: "on", model: "smol:medium" },
			explicit: { model: "smol:medium" },
		});

		// Alias precedence: HERD_MODEL > HERD_MODEL_ASYNC > HERD_ASYNC_MODEL; retired HERD_MODEL_SYNC is ignored.
		const envAlias = parseFeatureEnv({
			HERD_MODEL_SYNC: "smol:minimal",
			HERD_MODEL_ASYNC: "openai/gpt-5-mini:low",
			HERD_ASYNC_MODEL: "inherit:low",
		});
		expect(envAlias.ok).toBe(true);
		expect(envAlias.values).toEqual({
			chinese: "on",
			model: "openai/gpt-5-mini:low",
		});
		const envExactWins = parseFeatureEnv({
			HERD_MODEL: "smol:high",
			HERD_MODEL_ASYNC: "openai/gpt-5-mini:low",
			HERD_ASYNC_MODEL: "inherit:low",
		});
		expect(envExactWins.values.model).toBe("smol:high");
		expect(parseFeatureEnv({ HERD_ASYNC_MODEL: "inherit:low" }).values.model).toBe("inherit:low");
		expect(parseFeatureEnv({ HERD_MODEL_SYNC: "smol:bogus" })).toEqual({
			ok: true,
			values: { chinese: "on", model: "inherit" },
			explicit: {},
		});
		expect(parseFeatureEnv({ HERD_MODEL: "smol:bogus" }).ok).toBe(false);
		expect(parseFeatureEnv({ HERD_MODEL_ASYNC: "smol:bogus" }).ok).toBe(false);

		// Old persisted role keys and retired syncModel are ignored; legacy async keys still migrate.
		expect(
			mergeFeatures(
				{
					chinese: "off",
					stewardModel: "smol",
					qaModel: "smol:low",
					syncModel: "smol:medium",
					asyncModel: "smol:minimal",
					"model.async": "ignored-because-asyncModel-wins",
				},
				{},
			),
		).toEqual({
			chinese: "off",
			model: "smol:minimal",
		});
		expect(mergeFeatures({ "model.async": "smol:minimal" }, {})).toEqual({
			chinese: "on",
			model: "smol:minimal",
		});

		// /herd list, /herd model show & set
		expect(parseHerdCommand("", defaultFeatures())).toEqual({
			kind: "list",
			message: "chinese=on model=inherit",
		});
		const shown = parseHerdCommand("model", defaultFeatures());
		expect(shown.kind).toBe("show");
		expect(shown.feature).toBe("model");
		expect(shown.state).toBe("inherit");
		expect(shown.message).toContain("model=inherit");

		expect(parseHerdCommand("model smol:low 附带消息", defaultFeatures())).toEqual({
			kind: "set",
			feature: "model",
			previous: "inherit",
			state: "smol:low",
			text: "附带消息",
			message: "model=smol:low",
		});

		// Refusals: bad model spec, bad chinese state, retired qa-model.
		expect(parseHerdCommand("model smol:turbo", defaultFeatures()).code).toBe("INVALID_FEATURE_STATE");
		expect(parseHerdCommand("chinese bogus", defaultFeatures()).code).toBe("INVALID_FEATURE_STATE");
		expect(parseHerdCommand("qa-model smol", defaultFeatures()).code).toBe("UNKNOWN_FEATURE");
	});

	test("StewardStation ignores LLM model/thinking args and routes all three roles as async subscopes with one configured model", () => {
		const station = new StewardStation({
			host: makeFakeHost(),
			env: {
				HERD_MODEL: "openai/gpt-5-mini:medium",
			},
		});

		const cases = [
			{ role: "scout", name: "recon", expectedScope: "scout-recon", mode: "SCOUT" },
			{ role: "qa", name: "tests", expectedScope: "qa-tests", mode: "QA" },
			{ role: "devops", name: "impl", expectedScope: "devops-impl", mode: "DEVOPS" },
		];
		for (const c of cases) {
			// Adversarial LLM-supplied model/thinking args are explicitly rejected.
			const rejected = station.beginTask(
				{
					context: "",
					sync: { agent: "side", name: "front", task: "foreground", solutionSpace: "" },
					async: [{
						agent: c.role,
						name: c.name,
						task: `task-${c.role}`,
						solutionSpace: "",
						model: "anthropic/claude-opus-4-6",
						thinking: "max",
					}],
				},
				{},
			);
			expect(rejected.kind).toBe("error");
			expect(rejected.result.details.code).toBe("MODEL_OVERRIDE_FORBIDDEN");

			const verdict = station.beginTask(
				{
					context: "",
					sync: { agent: "side", name: "front", task: "foreground", solutionSpace: "" },
					async: [{
						agent: c.role,
						name: c.name,
						task: `task-${c.role}`,
						solutionSpace: "",
					}],
				},
				{},
			);
			expect(verdict.kind).toBe("mixed");
			expect(verdict.scopeId).toBe(c.expectedScope);
			expect(verdict.launchSpec.role).toBe(c.role);
			expect(verdict.launchSpec.workerModel).toBe("@task");
			expect(verdict.launchSpec.workerThinking).toBeNull();
			expect(verdict.launchSpec.birthReceipt).toContain("You are now in the scope");
			expect(verdict.launchSpec.birthReceipt).toContain(`§Mode: ${c.mode}`);
			expect(station.stewardMode()).toBe("sync");
			const exited = station.commitYield({ data: { done: true } });
			expect(exited.exitedScope).toBe(true);
			expect(station.stewardMode()).toBe("dispatch");
		}

		// Subscope routing is fixed to `@task` regardless of /herd model or env overrides.
		const snap = station.serializeState();
		const restored = new StewardStation({ host: makeFakeHost(), env: {}, restoredState: snap });
		expect(restored.modelSpec()).toBe("@task");
	});
});

describe("Asynchronous worker roles", () => {
	test("table-driven verification of all 3 roles (capabilities, read-only guard, scope ledger, WorkerStation, guides)", () => {
		const hostToolNames = ["read", "write", "edit", "bash", "lsp", "goal"];

		for (const role of ROLES) {
			const spec = ROLE_SPECS[role];
			expect("syncPhase" in spec).toBe(false);

			// Worker projection
			const workerCap = projectCapabilities({
				stewardMode: "worker",
				workerRole: role,
				scopeId: `${spec.scopePrefix}-1`,
				hostToolNames,
			});
			expect(workerCap.mode).toBe(spec.mode);
			expect(workerCap.state.role).toBe(role);
			expect(workerCap.tools.includes("write")).toBe(true);
			expect(workerCap.tools.includes("task")).toBe(false);
			expect(workerCap.tools.includes("yield")).toBe(true);
			expect(workerCap.tools.includes("todo")).toBe(false);

			// Scope ID + ledger persistence
			expect(allocateScopeId([], "slice", 1, role)).toBe(`${spec.scopePrefix}-slice`);
			expect(allocateScopeId([], `${spec.scopePrefix}-slice`, 1, role)).toBe(`${spec.scopePrefix}-slice`);
			const reg = registerScope(createScopeLedger(), { task: `work ${role}`, name: "slice", role });
			expect(reg.ok).toBe(true);
			expect(reg.record.role).toBe(role);
			const restored = restoreScopeLedger(serializeScopeLedger(reg.ledger));
			expect(restored.scopes[reg.scopeId].role).toBe(role);

			// WorkerStation role semantics
			const worker = new WorkerStation({ scopeId: reg.scopeId, workerRole: role, host: makeFakeHost() });
			expect(worker.role()).toBe("worker");
			expect(worker.workerRole()).toBe(role);
			const receipt = worker.prepareReceipt({});
			expect(receipt.content[0].text).toContain(`mode: ${spec.mode}`);
			expect(receipt.content[0].text).toContain(`role: ${role}`);
			expect(receipt.content[0].text).toContain(`§Mode: ${spec.mode === "INVESTIGATE" ? "SCOUT" : spec.mode}`);
			expect(receipt.content[0].text).toContain("强制以简体中文思考");
			const brk = worker.commitBreak({ data: { role } });
			expect(brk.ok).toBe(true);
			expect(brk.result.details.stopLoop).toBe(true);
			expect(brk.result.content[0].text).toContain(`${spec.label} subscope exited: ${reg.scopeId}`);
			expect(brk.result.details.result.role).toBe(role);
		}

		// Outer dispatch and native projections coexist without sync phases.
		const dispatchCap = projectCapabilities({ stewardMode: "dispatch", hostToolNames });
		expect(dispatchCap.mode).toBe("MAIN");
		expect(dispatchCap.state.role).toBe("main");
		expect(dispatchCap.tools).toContain("task");
		expect(dispatchCap.tools).toContain("yield");
		expect(dispatchCap.tools).toContain("write");
		const nativeCap = projectCapabilities({ stewardMode: "native", hostToolNames });
		expect(nativeCap.mode).toBe("NATIVE");
		expect(nativeCap.tools).toContain("task");
		expect(nativeCap.tools).toContain("yield");
		expect(nativeCap.tools).toContain("write");

		// Only MAIN may dispatch task; other worker restrictions stay optimistic.
		for (const [name, args, mode] of [
			["write", {}, "INVESTIGATE"],
			["edit", {}, "INVESTIGATE"],
			["lsp", { action: "rename" }, "INVESTIGATE"],
			["goal", {}, "INVESTIGATE"],
		]) {
			const policy = stewardToolPolicy(name, args, "worker", mode);
			expect(policy.denied).toBe(false);
			expect(policy.warning).toContain(`"${name}"`);
			expect(policy.warning).toContain("do not use");
		}
		for (const mode of ["INVESTIGATE", "QA", "SIDE"]) {
			const policy = stewardToolPolicy("task", {}, "worker", mode);
			expect(policy.denied).toBe(true);
			expect(policy.warning).toContain("task");
			expect(policy.warning).toContain("Only MAIN");
		}
		expect(stewardToolPolicy("lsp", { action: "diagnostics" }, "worker", "INVESTIGATE")).toEqual({ denied: false });
		expect(stewardToolPolicy("write", {}, "worker", "DEVOPS")).toBeNull();
		expect(stewardToolPolicy("write", {}, "worker", "QA")).toBeNull();

		// Per-turn guides are crisp DRY pointers; QA carries Algorithm G, DEVOPS does not.
		expect(stewardReceiptGuide("INVESTIGATE")).toContain("§Mode: SCOUT");
		expect(stewardReceiptGuide("QA")).toContain("§Algorithm G");
		expect(stewardReceiptGuide("DEVOPS")).not.toContain("§Algorithm G");

		// Invalid role and missing task are rejected cleanly.
		const station = new StewardStation({ host: makeFakeHost() });
		const validSync = { agent: "devops", task: "ok", solutionSpace: "" };
		expect(station.beginTask({ context: "", sync: validSync, async: [{ agent: "bogus", task: "x", solutionSpace: "" }] }, {}).kind).toBe("error");
		expect(station.beginTask({ context: "", sync: { agent: "qa", task: "  ", solutionSpace: "" } }, {}).kind).toBe("error");
		expect(station.beginTask({ context: "", async: [{ agent: "qa", task: "x", solutionSpace: "" }] }, {}).kind).toBe("error");
	});

	test("resolveModelSelection + deriveSubSessionConfig isolate promptCacheKey for async workers across all roles", () => {
		const opus = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
		const mini = { provider: "openai", id: "gpt-5-mini", api: "openai-completions" };
		const ownerSession = new FakeOwnerSession(opus, [mini]);
		const childManager = { getSessionId: () => "child-1", getCwd: () => "/repo" };

		for (const role of ROLES) {
			const sel = resolveModelSelection({ ownerSession, modelSpec: "smol:low" });
			expect(sel.model).toBe(mini);
			expect(sel.thinkingLevel).toBe("low");
			expect(sel.heterogeneous).toBe(true);
			const cfg = deriveSubSessionConfig({
				ownerSession,
				childSessionManager: childManager,
				scopeId: `${role}-fast`,
				model: sel.model,
				thinkingLevel: sel.thinkingLevel,
			});
			expect(cfg.ok).toBe(true);
			expect(cfg.config.providerPromptCacheKey).toBe("root-cache-key:async:openai:gpt-5-mini");
			expect(cfg.config.taskPromptCacheKey).toBeUndefined();
		}

		const inheritSel = resolveModelSelection({ ownerSession, modelSpec: "inherit" });
		const inheritCfg = deriveSubSessionConfig({
			ownerSession,
			childSessionManager: childManager,
			scopeId: "steward-same",
			model: inheritSel.model,
		});
		expect(inheritCfg.config.providerPromptCacheKey).toBe("root-cache-key");

		const missingSel = resolveModelSelection({ ownerSession, modelSpec: "anthropic/non-existent" });
		expect(missingSel.model).toBe(opus);
		expect(missingSel.fallback).toBe(true);
	});

	test("resolveModelSelection matches real omp Settings, resolveRoleModelWithThinking, @role/pi/role, auth filtering, and thinking override preservation", async () => {
		const mainModel = { provider: "kw92", id: "lazy/deepseek", api: "openai-completions" };
		const smolModel = { provider: "kw92", id: "muse-code/muse-ember-1.1", api: "openai-completions" };
		const slowModel = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
		const unauthDuplicate = { provider: "openrouter", id: "muse-code/muse-ember-1.1", api: "openai-completions" };

		// Real omp Settings throws on unknown dotted keys like "models.smol" / "modelRoles.smol"
		// and exposes role configs via settings.getModelRole(role) and settings.get("modelRoles").
		const realOmpSettings = {
			get(key) {
				if (key === "modelRoles") {
					return {
						smol: "kw92/muse-code/muse-ember-1.1:max",
						slow: "anthropic/claude-opus-4-6:xhigh",
					};
				}
				throw new TypeError(`undefined is not an object (evaluating 'segment of segments') for ${key}`);
			},
			getModelRole(role) {
				if (role === "smol") return "kw92/muse-code/muse-ember-1.1:max";
				if (role === "slow") return "anthropic/claude-opus-4-6:xhigh";
				return undefined;
			},
		};

		// Real omp ctx.models.resolve requires "@smol" / "pi/smol" — bare "smol" returns undefined!
		const realOmpCtx = {
			model: mainModel,
			models: {
				current: () => mainModel,
				list: () => [mainModel, smolModel, slowModel],
				resolve(spec) {
					if (spec === "@smol" || spec === "pi/smol") return smolModel;
					if (spec === "@slow" || spec === "pi/slow") return slowModel;
					if (spec.toLowerCase() === "kw92/muse-code/muse-ember-1.1") return smolModel;
					if (spec.toLowerCase() === "anthropic/claude-opus-4-6") return slowModel;
					return undefined;
				},
			},
			modelRegistry: {
				hasConfiguredAuth: (m) => m !== unauthDuplicate,
				getAvailable: () => [mainModel, smolModel, slowModel],
				getAll: () => [unauthDuplicate, mainModel, smolModel, slowModel],
				find: (p, id) => [unauthDuplicate, mainModel, smolModel, slowModel].find((m) => m.provider === p && m.id === id),
			},
		};

		const realOmpSession = {
			_model: mainModel,
			_configuredThinking: "auto",
			_effectiveThinking: "medium",
			get model() {
				return this._model;
			},
			get thinkingLevel() {
				return this._effectiveThinking;
			},
			configuredThinkingLevel() {
				return this._configuredThinking;
			},
			settings: realOmpSettings,
			modelRegistry: realOmpCtx.modelRegistry,
			resolveRoleModel(role) {
				return this.resolveRoleModelWithThinking(role).model;
			},
			resolveRoleModelWithThinking(role) {
				if (role === "smol") {
					return { model: smolModel, thinkingLevel: "max", explicitThinkingLevel: true };
				}
				if (role === "slow") {
					return { model: slowModel, thinkingLevel: "xhigh", explicitThinkingLevel: true };
				}
				return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false };
			},
		};

		// 1. Bare `smol` resolves via omp's native role resolver AND inherits role's `:max` thinking
		const smolDefault = resolveModelSelection({
			ownerSession: realOmpSession,
			ownerCtx: realOmpCtx,
			modelSpec: "smol",
		});
		expect(smolDefault.fallback).toBe(false);
		expect(smolDefault.heterogeneous).toBe(true);
		expect(smolDefault.model).toBe(smolModel);
		expect(smolDefault.thinkingLevel).toBe("max");

		// 2. Explicit `:low` overrides role's configured `:max`
		const smolOverride = resolveModelSelection({
			ownerSession: realOmpSession,
			ownerCtx: realOmpCtx,
			modelSpec: "smol:low",
		});
		expect(smolOverride.fallback).toBe(false);
		expect(smolOverride.model).toBe(smolModel);
		expect(smolOverride.thinkingLevel).toBe("low");

		// 3. `@smol`, `pi/smol`, `@slow`, bare configured `slow`, and case-insensitive explicit provider/model all resolve
		for (const [spec, expectedModel, expectedThinking] of [
			["@smol", smolModel, "max"],
			["@smol:minimal", smolModel, "minimal"],
			["pi/smol", smolModel, "max"],
			["pi/smol:low", smolModel, "low"],
			["@slow", slowModel, "xhigh"],
			["slow", slowModel, "xhigh"],
			["KW92/muse-code/muse-ember-1.1:medium", smolModel, "medium"],
		]) {
			const sel = resolveModelSelection({
				ownerSession: realOmpSession,
				ownerCtx: realOmpCtx,
				modelSpec: spec,
			});
			expect(sel.fallback, `spec ${spec} fell back`).toBe(false);
			expect(sel.model, `spec ${spec} wrong model`).toBe(expectedModel);
			expect(sel.thinkingLevel, `spec ${spec} wrong thinking`).toBe(expectedThinking);
		}

		// 4. Settings-only fallback (no resolveRoleModelWithThinking, no ctx.models) still resolves settings.getModelRole("smol")
		const settingsOnlySession = {
			model: mainModel,
			settings: realOmpSettings,
			modelRegistry: realOmpCtx.modelRegistry,
		};
		const fromSettingsOnly = resolveModelSelection({
			ownerSession: settingsOnlySession,
			modelSpec: "smol",
		});
		expect(fromSettingsOnly.fallback).toBe(false);
		expect(fromSettingsOnly.model).toBe(smolModel);
		expect(fromSettingsOnly.thinkingLevel).toBe("max");

		// 5. Comma-separated PI_SMOL_MODEL fallback chain + authenticated-model preference over unauthenticated getAll()
		const envChainSession = {
			model: mainModel,
			settings: { get: () => { throw new TypeError("unknown"); }, getModelRole: () => undefined },
			modelRegistry: realOmpCtx.modelRegistry,
		};
		const fromEnvChain = resolveModelSelection({
			ownerSession: envChainSession,
			modelSpec: "smol",
			env: { PI_SMOL_MODEL: "missing/nope, muse-code/muse-ember-1.1:low" },
		});
		expect(fromEnvChain.fallback).toBe(false);
		expect(fromEnvChain.model).toBe(smolModel);
		expect(fromEnvChain.thinkingLevel).toBe("low");

		// 6. ctx-only `@smol` works even when ownerSession is null
		const ctxOnlySmol = resolveModelSelection({
			ownerSession: null,
			ownerCtx: realOmpCtx,
			modelSpec: "smol:low",
		});
		expect(ctxOnlySmol.fallback).toBe(false);
		expect(ctxOnlySmol.model).toBe(smolModel);
		expect(ctxOnlySmol.thinkingLevel).toBe("low");

		// 7. formatModelCommandNotice previews resolved target (both set and show) and warns on unresolved specs
		const resolvedNotice = formatModelCommandNotice(
			{ ok: true, kind: "set", feature: "model", state: "smol", message: "model=smol" },
			{ ownerSession: realOmpSession, ownerCtx: realOmpCtx },
		);
		expect(resolvedNotice).toEqual({
			message: "model=smol → kw92/muse-code/muse-ember-1.1:max",
			level: "info",
		});
		const shownNotice = formatModelCommandNotice(
			{ ok: true, kind: "show", feature: "model", state: "smol:low", message: "model=smol:low (inherit | smol | <provider/model>[:thinking])" },
			{ ownerSession: realOmpSession, ownerCtx: realOmpCtx },
		);
		expect(shownNotice).toEqual({
			message: "model=smol:low (inherit | smol | <provider/model>[:thinking]) → kw92/muse-code/muse-ember-1.1:low",
			level: "info",
		});
		const unresolvedNotice = formatModelCommandNotice(
			{ ok: true, kind: "set", feature: "model", state: "nope/missing", message: "model=nope/missing" },
			{ ownerSession: realOmpSession, ownerCtx: realOmpCtx },
		);
		expect(unresolvedNotice).toEqual({
			message: "model=nope/missing (unresolved; will fall back to main model)",
			level: "warning",
		});
	});

	test("main model stays untouched by /herd model, async todo launch, yield, and userAbort; sub-session derives its own worker model", async () => {
		const opus = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
		const mini = { provider: "openai", id: "gpt-5-mini", api: "openai-completions" };
		const ownerSession = new FakeOwnerSession(opus, [mini], "high");

		const commands = new Map();
		const registeredTools = new Map();
		const modelCalls = [];
		const thinkingCalls = [];
		const subConfigs = [];
		const makeChildManager = (cwd) => ({
			getSessionId: () => "child-sess",
			getCwd: () => cwd,
			getSessionFile: () => null,
			getLeafId: () => null,
			getHeader: () => ({ id: "child-sess", cwd }),
			getBranch: () => [],
			flushSync: () => {},
			appendMessage: () => {},
			appendCustomEntry: () => {},
			close: () => {},
		});
		const fakePi = {
			on: () => {},
			registerTool: (tool) => registeredTools.set(tool.name, tool),
			registerCommand: (name, spec) => commands.set(name, spec),
			setModel: async (model) => {
				modelCalls.push(model);
				ownerSession._model = model;
				return true;
			},
			setThinkingLevel: (level) => {
				thinkingCalls.push(level);
				ownerSession._thinkingLevel = level;
			},
			getThinkingLevel: () => ownerSession._thinkingLevel,
			pi: {
				SessionManager: {
					inMemory: (cwd) => makeChildManager(cwd),
				},
				createAgentSession: async (config) => {
					subConfigs.push(config);
					const childManager = config.sessionManager ?? makeChildManager(config.cwd ?? "/repo");
					const child = {
						agent: {
							id: config.agentId,
							state: { messages: [], tools: [] },
							addBeforeModelCallHook: () => () => {},
							abort: () => {},
							clearAllQueues: () => {},
						},
						sessionManager: childManager,
						getAgentId: () => config.agentId,
						subscribe: () => () => {},
						prompt: () => new Promise(() => {}),
						dispose: async () => {},
					};
					return { session: child, setToolUIContext: () => {} };
				},
			},
		};

		const engine = wireExtension(fakePi, {});
		const taskTool = registeredTools.get("task");
		const breakTool = registeredTools.get("yield");
		ownerSession.agent.state.tools = [
			taskTool,
			breakTool,
			{ name: "read", execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
		];
		const ctx = {
			session: ownerSession,
			sessionManager: ownerSession.sessionManager,
			agent: { id: "Main" },
			ui: { notify: () => {} },
		};

		// 1. Subscope routing is fixed to `@task`; main model/thinking stay untouched.
		expect(engine.station(ctx).modelSpec()).toBe("@task");
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
		expect(modelCalls).toEqual([]);
		expect(thinkingCalls).toEqual([]);

		// 2. Dispatch every role asynchronously -> each sub-session derives the `task` model
		//    (falling back to owner when no `task` role is configured), while main model/thinking stay untouched.
		for (const role of ROLES) {
			const startRes = await taskTool.execute(
				`enter-${role}`,
				{
					context: "",
					sync: { agent: "side", name: "foreground", task: "foreground work", solutionSpace: "" },
					async: [{ agent: role, name: `slice-${role}`, task: `work ${role}`, solutionSpace: "" }],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(startRes.isError).toBeUndefined();
			const asyncEntry = startRes.details.result.async?.[0];
			expect(asyncEntry?.role).toBe(role);
			expect(asyncEntry?.model).toBe("@task");
			expect(ownerSession.model).toBe(opus);
			expect(ownerSession.thinkingLevel).toBe("high");
			const exited = await breakTool.execute(
				`exit-${role}`,
				{ data: { done: true }, error: null },
				undefined,
				undefined,
				ctx,
			);
			expect(exited.isError).toBeUndefined();
			expect(exited.details.result.exitedScope).toBe(true);
			expect(engine.station(ctx).stewardMode()).toBe("dispatch");
		}
		// Emulate the host context hook capturing the fork-point prefix for all pending scopes.
		engine.station(ctx).capturePendingPrefixesFromHost(ctx);
		// Let the async sub-session factory run.
		for (let i = 0; i < 20 && subConfigs.length < ROLES.length; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(subConfigs).toHaveLength(ROLES.length);
		for (const config of subConfigs) {
			expect(config.model).toBe(opus);
		}
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
		expect(engine.station(ctx).stewardMode()).toBe("dispatch");

		// 3. Outer yield has no sync scope to exit in dispatch: local no-op, no model change.
		const brk = await breakTool.execute(
			"n2",
			{ data: { done: true }, error: null },
			undefined,
			undefined,
			ctx,
		);
		expect(brk.isError).toBeUndefined();
		expect(brk.details.result).toEqual({ exitedScope: false, scope: "main" });
		expect(engine.station(ctx).stewardMode()).toBe("dispatch");
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
		expect(modelCalls).toEqual([]);
		expect(thinkingCalls).toEqual([]);

		// 4. User abort cleans up workers and leaves main model untouched.
		engine.userAbort(ctx, { reason: "cancelled" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
		expect(modelCalls).toEqual([]);
		expect(thinkingCalls).toEqual([]);
	});

	test("status ledger, UI telemetry, and subagent discovery classify root, steward, qa, and devops cleanly", async () => {
		const status = createStatusRuntime();
		status.install({ on: () => {}, events: { emit: () => {} } });

		const bucketsInput = [
			{ ctx: { sessionManager: { getSessionId: () => "root-1", getBranch: () => [] }, model: { provider: "anthropic", id: "claude-opus-4-6" } }, cost: 0.05 },
			{ ctx: { sessionManager: { getSessionId: () => "st-1", getBranch: () => [] }, agent: { id: "scout-recon", kind: "sub", depth: 1, role: "scout" }, model: { provider: "openai", id: "gpt-5-mini" } }, cost: 0.03 },
			{ ctx: { sessionManager: { getSessionId: () => "dv-1", getBranch: () => [] }, agent: { id: "devops-impl", kind: "sub", depth: 1, role: "devops" }, model: { provider: "aistudio2api", id: "gemini-3.8-flash" } }, cost: 0.02 },
			{ ctx: { sessionManager: { getSessionId: () => "qa-1", getBranch: () => [] }, agent: { id: "qa-tests", kind: "sub", depth: 1, role: "qa" }, model: { provider: "openai", id: "gpt-5-mini" } }, cost: 0.01 },
		];
		for (const item of bucketsInput) {
			status.messageEnd({ role: "assistant", usage: { input: 500, output: 100, cost: { total: item.cost } } }, item.ctx);
		}

		const snap = status.ledgerSnapshot();
		expect(snap.buckets.map((b) => b.role)).toEqual(["root", "scout", "devops", "qa"]);
		const uiTelemetry = applyLedgerTelemetry(createTelemetryState(), snap);
		expect(uiTelemetry.ledger.buckets.map((b) => b.role)).toEqual(["root", "scout", "devops", "qa"]);

		const dir = mkdtempSync(join(tmpdir(), "herd-3roles-subagent-"));
		try {
			const parentFile = join(dir, "parent.jsonl");
			const childDir = join(dir, "parent");
			mkdirSync(childDir, { recursive: true });
			writeFileSync(parentFile, `${JSON.stringify({ type: "session", id: "parent", timestamp: "2026-12-09T00:00:00Z" })}\n`);
			for (const [id, banner] of [
				["steward-auth", "You are Steward\nTask: check auth flow"],
				["devops-router", "You are DevOps\nTask: build router"],
				["qa-router", "You are QA\nTask: test router"],
			]) {
				writeFileSync(
					join(childDir, `${id}.jsonl`),
					[
						JSON.stringify({ type: "session", id, parentSession: parentFile, timestamp: "2026-12-09T00:01:00Z" }),
						JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: banner }] } }),
					].join("\n") + "\n",
				);
			}
			const discovered = await discoverSessionSubagents(parentFile);
			const byId = new Map(discovered.map((item) => [item.id, item]));
			expect(byId.get("steward-auth")?.role).toBe("steward");
			expect(byId.get("devops-router")?.role).toBe("devops");
			expect(byId.get("qa-router")?.role).toBe("qa");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Slice 4 — Lossless full async reports & short-window wake coalescing", () => {
	test("4.1 scope-ledger preserves 30k-char worker reports losslessly across serialize/restore/drain", () => {
		let ledger = createScopeLedger();
		const reg = registerScope(ledger, { task: "Deep audit", name: "audit", role: "steward" });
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

	function createControlledEngine(wakeCoalesceMs, env = {}) {
		const steered = [];
		const gates = new Map();
		const observedSpecs = [];
		const engine = createEngine({
			host: makeFakeHost(),
			env,
			wakeCoalesceMs,
			tickets: {
				canSteer: true,
				steer: (text) => {
					steered.push(text);
					return true;
				},
				createWorkerSubSession: async ({ scopeId, role, workerModel, workerThinking }) => {
					observedSpecs.push({ scopeId, role, workerModel, workerThinking });
					const session = {
						agent: { state: { stopReason: "stop", messages: [] } },
						prompt: async () => {
							const report = await new Promise((resolve) => {
								gates.set(scopeId, resolve);
							});
							session.agent.state.messages.push({
								role: "assistant",
								content: [{ type: "text", text: report }],
								stopReason: "stop",
							});
							const brk = engine.tools.find((t) => t.name === "yield");
							await brk.execute(
								"call-brk",
								{ data: { done: true }, error: null },
								undefined,
								undefined,
								{ agent: { id: scopeId } },
							);
						},
					};
					return { ok: true, session };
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

	test("4.2 coalesces concurrent async Steward + QA + DevOps completions into one wake with shared worker model", async () => {
		const { engine, steered, gates, observedSpecs } = createControlledEngine(120);
		const ctx = { sessionManager: { id: "wake-1" }, agent: { id: "Main" } };
		const station = engine.station(ctx);
		expect(station.onHerdCommand("model openai/gpt-5-mini:medium").ok).toBe(true);

		const taskTool = engine.tools.find((t) => t.name === "task");
		const starts = await taskTool.execute(
			"t-batch",
			{
				context: "",
				sync: { agent: "side", name: "foreground", task: "foreground work", solutionSpace: "" },
				async: [
					{ agent: "scout", name: "recon", task: "conclusions only", solutionSpace: "" },
					{ agent: "qa", name: "a", task: "task a", solutionSpace: "" },
					{ agent: "devops", name: "b", task: "task b", solutionSpace: "" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(starts.isError).toBeUndefined();
		const [s0, s1, s2] = starts.details.result.async.map((entry) => entry.scope);
		expect([s0, s1, s2]).toEqual(["scout-recon", "qa-a", "devops-b"]);
		station.commitYield({ data: { done: true } });
		station.onSessionStop(ctx, { officialGoalActive: false });

		const [finish0, finish1, finish2] = await Promise.all([
			waitForGate(gates, s0),
			waitForGate(gates, s1),
			waitForGate(gates, s2),
		]);
		expect(observedSpecs.find((s) => s.scopeId === s0)).toEqual({
			scopeId: s0,
			role: "scout",
			workerModel: "@task",
			workerThinking: null,
		});
		expect(observedSpecs.find((s) => s.scopeId === s1)).toEqual({
			scopeId: s1,
			role: "qa",
			workerModel: "@task",
			workerThinking: null,
		});
		expect(observedSpecs.find((s) => s.scopeId === s2)).toEqual({
			scopeId: s2,
			role: "devops",
			workerModel: "@task",
			workerThinking: null,
		});

		finish0("CONCLUSION_STEWARD");
		finish1("REPORT_QA_ALPHA");
		await new Promise((r) => setTimeout(r, 25));
		expect(steered).toHaveLength(0);

		const tFlushStart = Date.now();
		finish2("REPORT_DEVOPS_BETA");
		await new Promise((r) => setTimeout(r, 20));
		expect(Date.now() - tFlushStart).toBeLessThan(95);
		expect(steered).toHaveLength(1);
		expect(steered[0]).toContain("scout-recon");
		expect(steered[0]).toContain("qa-a");
		expect(steered[0]).toContain("devops-b");
		// Lazy transplant: the wake prompt is the anchor, and the prose reports of all
		// three subscopes splices immediately before it on outbound context.
		const wakeMsg = { role: "user", content: [{ type: "text", text: steered[0] }], timestamp: 901 };
		const wired = station.onContext([wakeMsg], ctx).messages;
		const wiredJson = JSON.stringify(wired);
		expect(wiredJson).toContain("CONCLUSION_STEWARD");
		expect(wiredJson).toContain("REPORT_QA_ALPHA");
		expect(wiredJson).toContain("REPORT_DEVOPS_BETA");
		expect(wired.at(-1)).toBe(wakeMsg);
	});

	test("4.2 wakes on coalescing timer if sibling worker stays slow, and cancels cleanly on user abort", async () => {
		const { engine, steered, gates } = createControlledEngine(35);
		const ctx = { sessionManager: { id: "wake-2" }, agent: { id: "Main" } };
		const ctxStation = engine.station(ctx);
		const taskTool = engine.tools.find((t) => t.name === "task");

		const starts = await taskTool.execute(
			"t-batch",
			{
				context: "",
				sync: { agent: "side", name: "foreground", task: "foreground work", solutionSpace: "" },
				async: [
					{ agent: "scout", name: "fast", task: "fast", solutionSpace: "" },
					{ agent: "devops", name: "slow", task: "slow", solutionSpace: "" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(starts.isError).toBeUndefined();
		const [fastScope, slowScope] = starts.details.result.async.map((entry) => entry.scope);
		ctxStation.commitYield({ data: { done: true } });
		engine.station(ctx).onSessionStop(ctx, { officialGoalActive: false });

		const finishFast = await waitForGate(gates, fastScope);
		await waitForGate(gates, slowScope);

		finishFast("FAST_DONE");
		await new Promise((r) => setTimeout(r, 65));
		expect(steered).toHaveLength(1);
		expect(steered[0]).toContain("scout-fast");
		const wakeMsg = { role: "user", content: [{ type: "text", text: steered[0] }], timestamp: 902 };
		expect(JSON.stringify(ctxStation.onContext([wakeMsg], ctx).messages)).toContain("FAST_DONE");

		const abortHarness = createControlledEngine(55);
		const abortCtx = { sessionManager: { id: "wake-abort" }, agent: { id: "Main" } };
		const abortTask = abortHarness.engine.tools.find((t) => t.name === "task");
		const abortStarts = await abortTask.execute(
			"a-batch",
			{
				context: "",
				sync: { agent: "side", name: "foreground", task: "foreground work", solutionSpace: "" },
				async: [
					{ agent: "qa", name: "x", task: "x", solutionSpace: "" },
					{ agent: "scout", name: "y", task: "y", solutionSpace: "" },
				],
			},
			undefined,
			undefined,
			abortCtx,
		);
		expect(abortStarts.isError).toBeUndefined();
		const [xScope, yScope] = abortStarts.details.result.async.map((entry) => entry.scope);
		const abortStation = abortHarness.engine.station(abortCtx);
		abortStation.commitYield({ data: { done: true } });
		abortStation.onSessionStop(abortCtx, { officialGoalActive: false });

		const finishX = await waitForGate(abortHarness.gates, xScope);
		await waitForGate(abortHarness.gates, yScope);

		finishX("SHOULD_NOT_WAKE");
		await new Promise((r) => setTimeout(r, 15));
		abortHarness.engine.userAbort(abortCtx, { reason: "user cancelled" });
		await new Promise((r) => setTimeout(r, 80));
		expect(abortHarness.steered).toHaveLength(0);
	});
});
