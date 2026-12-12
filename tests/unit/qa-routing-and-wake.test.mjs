import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import {
	MODEL_MODES,
	MODEL_MODE_SPECS,
	defaultFeatures,
	mergeFeatures,
	parseFeatureEnv,
	parseHerdCommand,
	parseModelSpec,
} from "../../src/core/domain/features.mjs";
import {
	enterSyncScope,
	isSyncPhase,
	syncRoleForPhase,
} from "../../src/core/domain/flight.mjs";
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
	createSyncModelController,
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
		return ["read", "bash", "todo", "break"];
	}

	getActiveToolNames() {
		return ["read", "bash", "todo", "break"];
	}

	getMountedToolCommandNames() {
		return [];
	}
}

describe("User-only /herd model sync|async routing & LLM poka-yoke", () => {
	test("todo and break tool schemas expose zero LLM model or thinking controls", () => {
		const props = stewardControlSpecs.todo.parameters.properties;
		expect(Object.hasOwn(props, "model")).toBe(false);
		expect(Object.hasOwn(props, "thinking")).toBe(false);
		expect(stewardControlSpecs.todo.parameters.additionalProperties).toBe(false);
		expect(Object.keys(props).sort()).toEqual(["mode", "name", "role", "task"]);

		const breakProps = stewardControlSpecs.break.parameters.properties;
		expect(stewardControlSpecs.break.parameters.additionalProperties).toBe(false);
		expect(Object.keys(breakProps).sort()).toEqual(["next", "report"]);
		expect(breakProps.next.additionalProperties).toBe(false);
		expect(Object.keys(breakProps.next.properties).sort()).toEqual(["role", "task"]);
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

	test("HERD_MODEL_* env vars and /herd model sync|async work cleanly regardless of role", () => {
		const envAll = parseFeatureEnv({
			HERD_MODEL_SYNC: "smol:medium",
			HERD_MODEL_ASYNC: "openai/gpt-5-mini:low",
		});
		expect(envAll.ok).toBe(true);
		expect(envAll.values).toEqual({
			chinese: "on",
			syncModel: "smol:medium",
			asyncModel: "openai/gpt-5-mini:low",
		});

		// Alias env precedence (HERD_MODEL_* wins over HERD_*_MODEL)
		const envAlias = parseFeatureEnv({
			HERD_SYNC_MODEL: "inherit:low",
			HERD_ASYNC_MODEL: "smol",
			HERD_MODEL_ASYNC: "openai/gpt-5-mini",
		});
		expect(envAlias.ok).toBe(true);
		expect(envAlias.values.syncModel).toBe("inherit:low");
		expect(envAlias.values.asyncModel).toBe("openai/gpt-5-mini");

		expect(parseFeatureEnv({ HERD_MODEL_SYNC: "smol:bogus" }).ok).toBe(false);
		expect(parseFeatureEnv({ HERD_MODEL_ASYNC: "smol:bogus" }).ok).toBe(false);

		// Old persisted role keys are cleanly ignored on restore without breaking chinese or sync/async keys
		expect(
			mergeFeatures(
				{ chinese: "off", stewardModel: "smol", qaModel: "smol:low", "model.async": "smol:minimal" },
				{},
			),
		).toEqual({
			chinese: "off",
			syncModel: "inherit",
			asyncModel: "smol:minimal",
		});

		// /herd list & /herd model list
		expect(parseHerdCommand("", defaultFeatures()).message).toBe(
			"chinese=on model.sync=inherit model.async=inherit",
		);
		expect(parseHerdCommand("model", defaultFeatures()).message).toBe(
			"model.sync=inherit model.async=inherit",
		);

		// Table-driven /herd model <mode> show & set
		for (const mode of MODEL_MODES) {
			const spec = MODEL_MODE_SPECS[mode];
			const shown = parseHerdCommand(`model ${mode.toUpperCase()}`, defaultFeatures());
			expect(shown.kind).toBe("show");
			expect(shown.feature).toBe(spec.feature);
			expect(shown.mode).toBe(mode);
			expect(shown.message).toContain(`${spec.cliName}=inherit`);

			const set = parseHerdCommand(`model ${mode} smol:low 附带消息`, defaultFeatures());
			expect(set).toEqual({
				kind: "set",
				feature: spec.feature,
				mode,
				previous: "inherit",
				state: "smol:low",
				text: "附带消息",
				message: `${spec.cliName}=smol:low`,
			});
		}

		// Refusals: old role names, unknown mode, bad spec, retired qa-model
		for (const badMode of ["steward", "qa", "devops", "unknown"]) {
			const refused = parseHerdCommand(`model ${badMode} smol`, defaultFeatures());
			expect(refused.kind).toBe("refuse");
			expect(refused.code).toBe("UNKNOWN_MODEL_MODE");
			expect(refused.available).toEqual(["sync", "async"]);
		}
		expect(parseHerdCommand("model sync smol:turbo", defaultFeatures()).code).toBe("INVALID_FEATURE_STATE");
		expect(parseHerdCommand("qa-model smol", defaultFeatures()).code).toBe("UNKNOWN_FEATURE");
	});

	test("StewardStation ignores LLM model/thinking args and routes strictly by sync vs async regardless of role", () => {
		const station = new StewardStation({
			host: makeFakeHost(),
			env: {
				HERD_MODEL_SYNC: "smol:minimal",
				HERD_MODEL_ASYNC: "openai/gpt-5-mini:medium",
			},
		});

		const asyncCases = [
			{ role: "steward", name: "recon", expectedScope: "steward-recon", banner: "You are Steward" },
			{ role: "qa", name: "tests", expectedScope: "qa-tests", banner: "You are QA" },
			{ role: "devops", name: "impl", expectedScope: "devops-impl", banner: "You are DevOps" },
		];
		for (const c of asyncCases) {
			const verdict = station.beginTodo(
				{
					mode: "async",
					role: c.role,
					name: c.name,
					task: `task-${c.role}`,
					model: "anthropic/claude-opus-4-6",
					thinking: "max",
				},
				{},
			);
			expect(verdict.kind).toBe("async");
			expect(verdict.scopeId).toBe(c.expectedScope);
			expect(verdict.launchSpec.role).toBe(c.role);
			expect(verdict.launchSpec.workerModel).toBe("openai/gpt-5-mini:medium");
			expect(verdict.launchSpec.workerThinking).toBe("medium");
			expect(verdict.launchSpec.birthReceipt).toContain(c.banner);
		}

		for (const role of ROLES) {
			const enter = station.beginTodo(
				{
					mode: "sync",
					role,
					task: `sync-${role}`,
					model: "anthropic/claude-opus-4-6",
					thinking: "max",
				},
				{},
			);
			expect(enter.kind).toBe("sync");
			expect(enter.role).toBe(role);
			expect(enter.modelSpec).toBe("smol:minimal");
			expect(station.commitBreak({ report: "done" }).ok).toBe(true);
		}

		// Persistence roundtrip preserves syncModel & asyncModel, while explicit env overrides persisted state
		expect(station.onHerdCommand("model sync inherit:low").ok).toBe(true);
		expect(station.onHerdCommand("model async smol:high").ok).toBe(true);
		const snap = station.serializeState();
		const restored = new StewardStation({ host: makeFakeHost(), env: {}, restoredState: snap });
		expect(restored.modelSpecForMode("sync")).toBe("inherit:low");
		expect(restored.modelSpecForMode("async")).toBe("smol:high");
		const overridden = new StewardStation({
			host: makeFakeHost(),
			env: { HERD_MODEL_SYNC: "smol:medium" },
			restoredState: snap,
		});
		expect(overridden.modelSpecForMode("sync")).toBe("smol:medium");
		expect(overridden.modelSpecForMode("async")).toBe("smol:high");
	});
});

describe("Orthogonal 3x2 {steward, qa, devops} x {sync, async} scopes", () => {
	test("table-driven verification of all 6 combinations (flight, capabilities, read-only guard, scope ledger, WorkerStation, guides)", () => {
		const hostToolNames = ["read", "write", "edit", "bash", "lsp", "goal"];

		// Verify all 3 roles in both sync and async modes
		for (const role of ROLES) {
			const spec = ROLE_SPECS[role];
			expect(isSyncPhase(spec.syncPhase)).toBe(true);
			expect(syncRoleForPhase(spec.syncPhase)).toBe(role);
			expect(enterSyncScope(undefined, role)).toEqual({
				ok: true,
				state: { phase: spec.syncPhase, wakePending: false },
			});

			// Sync projection
			const syncCap = projectCapabilities({ stewardMode: spec.syncPhase, hostToolNames });
			expect(syncCap.mode).toBe(spec.mode);
			expect(syncCap.state.role).toBe(role);
			expect(syncCap.tools.includes("write")).toBe(!spec.readOnly);
			expect(syncCap.tools.includes("break")).toBe(true);
			expect(syncCap.tools.includes("todo")).toBe(false);

			// Async projection
			const asyncCap = projectCapabilities({
				stewardMode: "worker",
				workerRole: role,
				scopeId: `${spec.scopePrefix}-1`,
				hostToolNames,
			});
			expect(asyncCap.mode).toBe(spec.mode);
			expect(asyncCap.state.role).toBe(role);
			expect(asyncCap.tools.includes("write")).toBe(!spec.readOnly);
			expect(asyncCap.tools.includes("break")).toBe(true);
			expect(asyncCap.tools.includes("todo")).toBe(false);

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
			const brk = worker.commitBreak({ report: `done ${role}` });
			expect(brk.ok).toBe(true);
			expect(brk.result.content[0].text).toContain(`${spec.label} report delivered for ${reg.scopeId}`);
			expect(brk.result.details.result.role).toBe(role);
		}

		// Async steward worker must enforce strict read-only policy (including mutating LSP)
		expect(stewardToolPolicy("write", {}, "worker", "INVESTIGATE")).toEqual({ denied: true });
		expect(stewardToolPolicy("edit", {}, "worker", "INVESTIGATE")).toEqual({ denied: true });
		expect(stewardToolPolicy("lsp", { action: "rename" }, "worker", "INVESTIGATE")).toEqual({ denied: true });
		expect(stewardToolPolicy("lsp", { action: "diagnostics" }, "worker", "INVESTIGATE")).toEqual({ denied: false });
		expect(stewardToolPolicy("todo", {}, "worker", "INVESTIGATE")).toEqual({ denied: true });
		expect(stewardToolPolicy("write", {}, "worker", "DEVOPS")).toBeNull();
		expect(stewardToolPolicy("write", {}, "worker", "QA")).toBeNull();

		// Guides explicitly distinguish sync steward (full reference text for upcoming edits)
		// vs async steward (distilled conclusions only, no transcript merged)
		expect(stewardReceiptGuide("INVESTIGATE", { async: false })).toContain("shared transcript prefix for upcoming edits");
		expect(stewardReceiptGuide("INVESTIGATE", { async: true })).toContain("only wants your distilled conclusions");

		// Invalid role is rejected in both sync and async
		const station = new StewardStation({ host: makeFakeHost() });
		expect(station.beginTodo({ mode: "sync", role: "bogus", task: "x" }, {}).kind).toBe("error");
		expect(station.beginTodo({ mode: "async", role: "bogus", task: "x" }, {}).kind).toBe("error");
	});

	test("resolveModelSelection + deriveSubSessionConfig isolate promptCacheKey for async workers across all roles", () => {
		const opus = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
		const mini = { provider: "openai", id: "gpt-5-mini", api: "openai-completions" };
		const ownerSession = new FakeOwnerSession(opus, [mini]);
		const childManager = { getSessionId: () => "child-1", getCwd: () => "/repo" };

		for (const role of ROLES) {
			const sel = resolveModelSelection({ ownerSession, modelSpec: "smol:low", mode: "async" });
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

		const inheritSel = resolveModelSelection({ ownerSession, modelSpec: "inherit", mode: "async" });
		const inheritCfg = deriveSubSessionConfig({
			ownerSession,
			childSessionManager: childManager,
			scopeId: "steward-same",
			model: inheritSel.model,
		});
		expect(inheritCfg.config.providerPromptCacheKey).toBe("root-cache-key");

		const missingSel = resolveModelSelection({ ownerSession, modelSpec: "anthropic/non-existent", mode: "async" });
		expect(missingSel.model).toBe(opus);
		expect(missingSel.fallback).toBe(true);
	});

	test("resolveModelSelection matches real omp Settings, resolveRoleModelWithThinking, @role/pi/role, auth filtering, and sync thinking preservation", async () => {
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
			mode: "async",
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
			mode: "sync",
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
				mode: "sync",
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
			mode: "async",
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
			mode: "async",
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
			mode: "sync",
		});
		expect(ctxOnlySmol.fallback).toBe(false);
		expect(ctxOnlySmol.model).toBe(smolModel);
		expect(ctxOnlySmol.thinkingLevel).toBe("low");

		// 7. formatModelCommandNotice previews resolved target (both set and show) and warns on unresolved specs
		const resolvedNotice = formatModelCommandNotice(
			{ ok: true, kind: "set", mode: "async", state: "smol", message: "model.async=smol" },
			{ ownerSession: realOmpSession, ownerCtx: realOmpCtx },
		);
		expect(resolvedNotice).toEqual({
			message: "model.async=smol → kw92/muse-code/muse-ember-1.1:max",
			level: "info",
		});
		const shownNotice = formatModelCommandNotice(
			{ ok: true, kind: "show", mode: "sync", state: "smol:low", message: "model.sync=smol:low (inherit | smol | <provider/model>[:thinking])" },
			{ ownerSession: realOmpSession, ownerCtx: realOmpCtx },
		);
		expect(shownNotice).toEqual({
			message: "model.sync=smol:low (inherit | smol | <provider/model>[:thinking]) → kw92/muse-code/muse-ember-1.1:low",
			level: "info",
		});
		const unresolvedNotice = formatModelCommandNotice(
			{ ok: true, kind: "set", mode: "sync", state: "nope/missing", message: "model.sync=nope/missing" },
			{ ownerSession: realOmpSession, ownerCtx: realOmpCtx },
		);
		expect(unresolvedNotice).toEqual({
			message: "model.sync=nope/missing (unresolved; will fall back to main model)",
			level: "warning",
		});

		// 8. createSyncModelController preserves `auto` thinking AND re-applies target thinking after omp setModel resets to defaultLevel
		const fakePi = {
			setModel: async (model) => {
				realOmpSession._model = model;
				// Simulate omp ModelControls.setModel reapplying model.thinking.defaultLevel ("medium")
				realOmpSession._configuredThinking = "medium";
				realOmpSession._effectiveThinking = "medium";
				return true;
			},
			getThinkingLevel: () => realOmpSession._effectiveThinking,
			setThinkingLevel: (level) => {
				realOmpSession._configuredThinking = level;
				realOmpSession._effectiveThinking = level === "auto" ? "medium" : level;
			},
		};
		const controller = createSyncModelController(fakePi);
		const entered = await controller.enter({
			ownerSession: realOmpSession,
			ownerCtx: realOmpCtx,
			modelSpec: "smol",
		});
		expect(entered.switched).toBe(true);
		expect(realOmpSession.model).toBe(smolModel);
		// Must apply role's `:max` even though setModel reset thinking to `"medium"`!
		expect(realOmpSession.configuredThinkingLevel()).toBe("max");

		const exited = await controller.exit({ ownerSession: realOmpSession, ownerCtx: realOmpCtx });
		expect(exited.restored).toBe(true);
		expect(realOmpSession.model).toBe(mainModel);
		// Must restore `"auto"`, NOT the concrete `"medium"` that pi.getThinkingLevel() returned!
		expect(realOmpSession.configuredThinkingLevel()).toBe("auto");
	});

	test("out-of-scope always follows main model; sync scopes switch to configured sync model regardless of role and restore main model on break/abort", async () => {
		const opus = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
		const mini = { provider: "openai", id: "gpt-5-mini", api: "openai-completions" };
		const ownerSession = new FakeOwnerSession(opus, [mini], "high");

		const commands = new Map();
		const registeredTools = new Map();
		const fakePi = {
			on: () => {},
			registerTool: (tool) => registeredTools.set(tool.name, tool),
			registerCommand: (name, spec) => commands.set(name, spec),
			setModel: async (model) => {
				ownerSession._model = model;
				return true;
			},
			setThinkingLevel: (level) => {
				ownerSession._thinkingLevel = level;
			},
			getThinkingLevel: () => ownerSession._thinkingLevel,
		};

		const engine = wireExtension(fakePi, {});
		const todoTool = registeredTools.get("todo");
		const breakTool = registeredTools.get("break");
		const herdCmd = commands.get("herd");
		ownerSession.agent.state.tools = [
			todoTool,
			breakTool,
			registeredTools.get("js"),
			{ name: "read", execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
		];
		const ctx = {
			session: ownerSession,
			sessionManager: ownerSession.sessionManager,
			agent: { id: "Main" },
			ui: { notify: () => {} },
		};

		// 1. Configure /herd model sync & async while OUT OF SCOPE -> main model MUST NOT change!
		expect(herdCmd.handler("model sync smol:low", ctx).ok).toBe(true);
		expect(herdCmd.handler("model async smol:minimal", ctx).ok).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");

		// 2. Entering ANY sync role (steward, qa, devops) switches to syncModel (mini/low) and restores opus/high on break
		for (const role of ROLES) {
			const enterRes = await todoTool.execute(
				`enter-${role}`,
				{ mode: "sync", role, task: `sync ${role}` },
				undefined,
				undefined,
				ctx,
			);
			expect(enterRes.isError).toBeUndefined();
			expect(ownerSession.model).toBe(mini);
			expect(ownerSession.thinkingLevel).toBe("low");

			const exitRes = await breakTool.execute(`exit-${role}`, { report: `${role} done` }, undefined, undefined, ctx);
			expect(exitRes.isError).toBeUndefined();
			expect(ownerSession.model).toBe(opus);
			expect(ownerSession.thinkingLevel).toBe("high");
		}

		// 3. Live /herd model sync inside active sync scope switches immediately (and async does NOT disturb live sync model)
		await todoTool.execute("c3", { mode: "sync", role: "devops", task: "edit" }, undefined, undefined, ctx);
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("low");
		expect(herdCmd.handler("model async openai/gpt-5-mini:high", ctx).ok).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ownerSession.thinkingLevel).toBe("low");
		expect(herdCmd.handler("model sync smol:minimal", ctx).ok).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("minimal");
		// Setting sync to inherit inside an active sync scope restores baseline immediately
		expect(herdCmd.handler("model sync inherit", ctx).ok).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
		await breakTool.execute("c4", { report: "edited" }, undefined, undefined, ctx);
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");

		// 4. Sync QA blocks nested todo and restores main model on userAbort
		expect(herdCmd.handler("model sync openai/gpt-5-mini:low", ctx).ok).toBe(true);
		await todoTool.execute("c5", { mode: "sync", role: "qa", task: "verify" }, undefined, undefined, ctx);
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("low");
		const nested = await todoTool.execute("c6", { mode: "async", role: "steward", task: "nested" }, undefined, undefined, ctx);
		expect(nested.isError).toBe(true);
		engine.userAbort(ctx, { reason: "cancelled" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");

		// 5. Direct createSyncModelController unit check: inherit restores baseline cleanly, inherit:low preserves model & adjusts thinking
		const controller = createSyncModelController(fakePi);
		await controller.enter({ ownerSession, modelSpec: "smol:low" });
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("low");
		await controller.enter({ ownerSession, modelSpec: "inherit" });
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
		await controller.enter({ ownerSession, modelSpec: "inherit:minimal" });
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("minimal");
		await controller.exit({ ownerSession });
		expect(ownerSession.thinkingLevel).toBe("high");

		// 6. Chained atomic break({ report, next }) stays on syncModel across role-to-role switches while preserving
		//    the original Steward baseline (opus/high), and restores main model when ready reports
		//    cause `next` to fall back to outer dispatch without error!
		expect(herdCmd.handler("model sync smol:low", ctx).ok).toBe(true);

		await todoTool.execute("n1", { mode: "sync", role: "steward", task: "recon" }, undefined, undefined, ctx);
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("low");

		const jumpDev = await breakTool.execute(
			"n2",
			{ report: "recon done", next: { role: "devops", task: "implement" } },
			undefined,
			undefined,
			ctx,
		);
		expect(jumpDev.isError).toBeUndefined();
		expect(jumpDev.details.result.transitioned).toBe(true);
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("low");
		expect(engine.station(ctx).stewardMode()).toBe("develop");

		const jumpQa = await breakTool.execute(
			"n3",
			{ report: "impl done", next: { role: "qa", task: "verify" } },
			undefined,
			undefined,
			ctx,
		);
		expect(jumpQa.isError).toBeUndefined();
		expect(jumpQa.details.result.transitioned).toBe(true);
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("low");
		expect(engine.station(ctx).stewardMode()).toBe("verify");

		// Exit briefly to register a running async worker, re-enter sync steward, then settle it.
		await breakTool.execute("n5", { report: "pause" }, undefined, undefined, ctx);
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
		const asyncReg = await todoTool.execute("n6", { mode: "async", role: "qa", name: "bg", task: "bg check" }, undefined, undefined, ctx);
		const bgScope = asyncReg.details.result.scope;
		await todoTool.execute("n7", { mode: "sync", role: "steward", task: "recon 2" }, undefined, undefined, ctx);
		expect(ownerSession.model).toBe(mini);
		expect(ownerSession.thinkingLevel).toBe("low");
		engine.station(ctx).settleQaResult(bgScope, { report: "BG_REPORT_READY", failed: false });

		const skipped = await breakTool.execute(
			"n8",
			{ report: "recon 2 done", next: { role: "devops", task: "should skip" } },
			undefined,
			undefined,
			ctx,
		);
		expect(skipped.isError).toBeUndefined();
		expect(skipped.details.result.nextSkipped).toBe(true);
		expect(skipped.content.some((b) => b.text.includes("BG_REPORT_READY"))).toBe(true);
		expect(engine.station(ctx).stewardMode()).toBe("dispatch");
		expect(ownerSession.model).toBe(opus);
		expect(ownerSession.thinkingLevel).toBe("high");
	});

	test("status ledger, UI telemetry, and subagent discovery classify root, steward, qa, and devops cleanly", async () => {
		const status = createStatusRuntime();
		status.install({ on: () => {}, events: { emit: () => {} } });

		const bucketsInput = [
			{ ctx: { sessionManager: { getSessionId: () => "root-1", getBranch: () => [] }, model: { provider: "anthropic", id: "claude-opus-4-6" } }, cost: 0.05 },
			{ ctx: { sessionManager: { getSessionId: () => "st-1", getBranch: () => [] }, agent: { id: "steward-recon", kind: "sub", depth: 1, role: "steward" }, model: { provider: "openai", id: "gpt-5-mini" } }, cost: 0.03 },
			{ ctx: { sessionManager: { getSessionId: () => "dv-1", getBranch: () => [] }, agent: { id: "devops-impl", kind: "sub", depth: 1, role: "devops" }, model: { provider: "aistudio2api", id: "gemini-3.8-flash" } }, cost: 0.02 },
			{ ctx: { sessionManager: { getSessionId: () => "qa-1", getBranch: () => [] }, agent: { id: "qa-tests", kind: "sub", depth: 1, role: "qa" }, model: { provider: "openai", id: "gpt-5-mini" } }, cost: 0.01 },
		];
		for (const item of bucketsInput) {
			status.messageEnd({ role: "assistant", usage: { input: 500, output: 100, cost: { total: item.cost } } }, item.ctx);
		}

		const snap = status.ledgerSnapshot();
		expect(snap.buckets.map((b) => b.role)).toEqual(["root", "steward", "devops", "qa"]);
		const uiTelemetry = applyLedgerTelemetry(createTelemetryState(), snap);
		expect(uiTelemetry.ledger.buckets.map((b) => b.role)).toEqual(["root", "steward", "devops", "qa"]);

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

	test("4.2 coalesces concurrent async Steward + QA + DevOps completions into one wake with shared async model", async () => {
		const { engine, steered, gates, observedSpecs } = createControlledEngine(120);
		const ctx = { sessionManager: { id: "wake-1" }, agent: { id: "Main" } };
		const station = engine.station(ctx);
		expect(station.onHerdCommand("model sync smol:minimal").ok).toBe(true);
		expect(station.onHerdCommand("model async openai/gpt-5-mini:medium").ok).toBe(true);

		const todoTool = engine.tools.find((t) => t.name === "todo");
		const r0 = await todoTool.execute("t0", { mode: "async", role: "steward", name: "recon", task: "conclusions only" }, undefined, undefined, ctx);
		const r1 = await todoTool.execute("t1", { mode: "async", role: "qa", name: "a", task: "task a" }, undefined, undefined, ctx);
		const r2 = await todoTool.execute("t2", { mode: "async", role: "devops", name: "b", task: "task b" }, undefined, undefined, ctx);
		const [s0, s1, s2] = [r0, r1, r2].map((r) => r.details.result.scope);
		expect([s0, s1, s2]).toEqual(["steward-recon", "qa-a", "devops-b"]);
		station.onSessionStop(ctx, { officialGoalActive: false });

		const [finish0, finish1, finish2] = await Promise.all([
			waitForGate(gates, s0),
			waitForGate(gates, s1),
			waitForGate(gates, s2),
		]);
		expect(observedSpecs.find((s) => s.scopeId === s0)).toEqual({
			scopeId: s0,
			role: "steward",
			workerModel: "openai/gpt-5-mini:medium",
			workerThinking: "medium",
		});
		expect(observedSpecs.find((s) => s.scopeId === s1)).toEqual({
			scopeId: s1,
			role: "qa",
			workerModel: "openai/gpt-5-mini:medium",
			workerThinking: "medium",
		});
		expect(observedSpecs.find((s) => s.scopeId === s2)).toEqual({
			scopeId: s2,
			role: "devops",
			workerModel: "openai/gpt-5-mini:medium",
			workerThinking: "medium",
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
		expect(steered[0]).toContain("CONCLUSION_STEWARD");
		expect(steered[0]).toContain("REPORT_QA_ALPHA");
		expect(steered[0]).toContain("REPORT_DEVOPS_BETA");
	});

	test("4.2 wakes on coalescing timer if sibling worker stays slow, and cancels cleanly on user abort", async () => {
		const { engine, steered, gates } = createControlledEngine(35);
		const ctx = { sessionManager: { id: "wake-2" }, agent: { id: "Main" } };
		const todoTool = engine.tools.find((t) => t.name === "todo");

		const r1 = await todoTool.execute("t1", { mode: "async", role: "steward", name: "fast", task: "fast" }, undefined, undefined, ctx);
		const r2 = await todoTool.execute("t2", { mode: "async", role: "devops", name: "slow", task: "slow" }, undefined, undefined, ctx);
		engine.station(ctx).onSessionStop(ctx, { officialGoalActive: false });

		const finishFast = await waitForGate(gates, r1.details.result.scope);
		await waitForGate(gates, r2.details.result.scope);

		finishFast("FAST_DONE");
		await new Promise((r) => setTimeout(r, 65));
		expect(steered).toHaveLength(1);
		expect(steered[0]).toContain("FAST_DONE");

		const abortHarness = createControlledEngine(55);
		const abortCtx = { sessionManager: { id: "wake-abort" }, agent: { id: "Main" } };
		const abortTodo = abortHarness.engine.tools.find((t) => t.name === "todo");
		const a1 = await abortTodo.execute("a1", { mode: "async", role: "qa", name: "x", task: "x" }, undefined, undefined, abortCtx);
		const a2 = await abortTodo.execute("a2", { mode: "async", role: "steward", name: "y", task: "y" }, undefined, undefined, abortCtx);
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
