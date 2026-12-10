// Independent omp sub-session factory for asynchronous worker scopes (qa / devops)
// and synchronous scope model controller for /herd model qa|devops.
//
// Each async worker gets its own SessionManager backed by a dedicated child JSONL
// file (<parentSessionDir>/<scopeId>.jsonl) or SessionManager.inMemory(cwd)
// under --no-session. Zero parent history is copied into the child JSONL;
// WorkerStation.onContext lazily prepends the parent's DiskPrefixPointer slice.
// Supports both same-model KV-cache-shared forks and 90/10 heterogeneous model
// routing (reusing omp's modelRegistry / --smol with isolated promptCacheKey).

import fs from "node:fs";
import path from "node:path";
import { parseModelSpec } from "../core/domain/features.mjs";
import { isValidRole, normalizeRole, roleSpec } from "../core/domain/roles.mjs";
import { safeRead } from "./adapter.mjs";
import { rememberSession } from "./capture.mjs";
import { record } from "./diagnostics.mjs";
import { pinQaToolPrefix, stewardToolPrefix } from "./qa-cache-prefix.mjs";
import { readDateCwdRemindersFromPointer } from "./prefix-store.mjs";
import { installReceiptCommit } from "./receipt-commit.mjs";

const TERMINAL_RESULT = Symbol.for("pi-agent-core.terminal-tool-result");
const BREAK_STOP_SLOT = Symbol.for("herdchestra.break-stop.v1");
const SUB_SESSION_META = Symbol.for("herdchestra.sub-session-meta.v1");

const DEFAULT_LIFECYCLE_CHANNEL = "task:subagent:lifecycle";
const DEFAULT_PROGRESS_CHANNEL = "task:subagent:progress";

const LABELLED_PROMPT_METHODS = new Set(["select", "confirm", "input", "editor"]);
const ownerUIContexts = new WeakMap();
let nextSubagentIndex = 0;

function isNonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "";
}

function callZero(target, methodName) {
	const fn = safeRead(target, methodName);
	if (typeof fn !== "function") return null;
	try {
		const value = fn.call(target);
		return value === undefined ? null : value;
	} catch {
		return null;
	}
}

function isModelObject(value) {
	return Boolean(value && typeof value === "object" && isNonEmptyString(value.id));
}

function sameModelIdentity(left, right) {
	if (!isModelObject(left) || !isModelObject(right)) return true;
	return left.id === right.id && (left.provider ?? null) === (right.provider ?? null);
}

function modelLabelOf(model) {
	if (!isModelObject(model)) return undefined;
	return isNonEmptyString(model.provider) ? `${model.provider}/${model.id}` : model.id;
}

function lookupExplicitModel({ ownerSession, ownerCtx, provider, modelId }) {
	const candidates = provider ? [`${provider}/${modelId}`, modelId] : [modelId];
	const ctxModels = safeRead(ownerCtx, "models");
	if (typeof ctxModels?.resolve === "function") {
		for (const spec of candidates) {
			try {
				const found = ctxModels.resolve(spec);
				if (isModelObject(found) && (!provider || found.provider === provider)) return found;
			} catch {
				// Try next lookup path.
			}
		}
	}
	if (typeof ctxModels?.list === "function") {
		try {
			const list = ctxModels.list();
			if (Array.isArray(list)) {
				const hit = list.find(
					(item) =>
						isModelObject(item) &&
						item.id === modelId &&
						(!provider || item.provider === provider),
				);
				if (hit) return hit;
			}
		} catch {
			// Fall through to modelRegistry.
		}
	}
	const registry = safeRead(ownerSession, "modelRegistry");
	if (typeof registry?.find === "function") {
		try {
			const found = provider ? registry.find(provider, modelId) : registry.find(modelId);
			if (isModelObject(found)) return found;
		} catch {
			// Fall through to registry list.
		}
	}
	for (const method of ["getAll", "list", "getAvailable"]) {
		const list = callZero(registry, method);
		if (!Array.isArray(list)) continue;
		const hit = list.find(
			(item) =>
				isModelObject(item) &&
				item.id === modelId &&
				(!provider || item.provider === provider),
		);
		if (hit) return hit;
	}
	return null;
}

function readSmolHint(ownerSession, env = process.env) {
	const direct = safeRead(ownerSession, "smolModel");
	if (isModelObject(direct) || isNonEmptyString(direct)) return direct;
	const settings = safeRead(ownerSession, "settings");
	if (typeof settings?.get === "function") {
		for (const key of ["models.smol", "modelRoles.smol", "smolModel", "smol"]) {
			try {
				const value = settings.get(key);
				if (isModelObject(value) || isNonEmptyString(value)) return value;
			} catch {
				// Continue probing setting keys.
			}
		}
	}
	const envSmol = env?.PI_SMOL_MODEL;
	return isNonEmptyString(envSmol) ? envSmol.trim() : null;
}

/**
 * Resolve a role's model & thinking level from user-configured spec
 * (`inherit`, `smol[:thinking]`, or `[provider/]model[:thinking]`), reusing
 * omp's `ctx.models` / `ownerSession.modelRegistry` / `--smol` role.
 * Unresolvable specs fall back safely to `ownerSession.model`.
 */
export function resolveWorkerModelSelection({
	ownerSession,
	ownerCtx = null,
	ownerModel: ownerModelOverride = null,
	workerModel = null,
	qaModel = null,
	workerThinking = null,
	qaThinking = null,
	role = "qa",
	env = process.env,
} = {}) {
	const ownerModel = ownerModelOverride ?? safeRead(ownerSession, "model") ?? null;
	const rawSpec = workerModel ?? qaModel ?? "inherit";
	const rawThinking = workerThinking ?? qaThinking ?? null;
	const parsed = parseModelSpec(typeof rawSpec === "string" ? rawSpec : "inherit");
	const requestedThinking =
		isNonEmptyString(rawThinking)
			? rawThinking.trim().toLowerCase()
			: parsed.ok
				? parsed.thinking
				: null;

	if (!parsed.ok || parsed.kind === "inherit") {
		return {
			model: ownerModel,
			thinkingLevel: requestedThinking,
			heterogeneous: false,
			fallback: !parsed.ok,
			spec: parsed.ok ? parsed.normalized : "inherit",
		};
	}

	let resolved = null;
	if (parsed.kind === "smol") {
		const ctxModels = safeRead(ownerCtx, "models");
		if (typeof ctxModels?.resolve === "function") {
			try {
				const direct = ctxModels.resolve("smol");
				if (isModelObject(direct)) resolved = direct;
			} catch {
				// Fall through to settings/env smol lookup.
			}
		}
		if (!resolved) {
			const hint = readSmolHint(ownerSession, env);
			if (isModelObject(hint)) {
				resolved = hint;
			} else if (isNonEmptyString(hint)) {
				const hintParsed = parseModelSpec(hint);
				if (hintParsed.ok && hintParsed.kind === "explicit") {
					resolved = lookupExplicitModel({
						ownerSession,
						ownerCtx,
						provider: hintParsed.provider,
						modelId: hintParsed.modelId,
					});
				}
			}
		}
	} else if (parsed.kind === "explicit") {
		resolved = lookupExplicitModel({
			ownerSession,
			ownerCtx,
			provider: parsed.provider,
			modelId: parsed.modelId,
		});
	}

	if (!isModelObject(resolved)) {
		record(normalizeRole(role), `Model "${parsed.normalized}" could not be resolved; falling back to owner model.`);
		return {
			model: ownerModel,
			thinkingLevel: requestedThinking,
			heterogeneous: false,
			fallback: true,
			spec: parsed.normalized,
		};
	}

	return {
		model: resolved,
		thinkingLevel: requestedThinking,
		heterogeneous: !sameModelIdentity(ownerModel, resolved),
		fallback: false,
		spec: parsed.normalized,
	};
}

export const resolveQaModelSelection = resolveWorkerModelSelection;

function readSessionThinking(pi, ownerSession, ownerCtx) {
	try {
		const fromPi = pi?.getThinkingLevel?.();
		if (isNonEmptyString(fromPi)) return fromPi.trim();
	} catch {
		// Fall through to session/context fields.
	}
	const fromSession =
		callZero(ownerSession, "configuredThinkingLevel") ??
		safeRead(ownerSession, "thinkingLevel") ??
		safeRead(safeRead(ownerSession, "agent"), "thinkingLevel") ??
		safeRead(ownerCtx, "thinkingLevel");
	return isNonEmptyString(fromSession) ? fromSession.trim() : null;
}

/**
 * Switch the live session model/thinking when entering a synchronous qa/devops
 * scope configured with `/herd model <role> <spec>`, and restore the Steward's
 * original model/thinking cleanly upon `break` or abort.
 */
export function createSyncModelController(pi) {
	const savedBySession = new WeakMap();

	async function exit({ ownerSession } = {}) {
		if (!ownerSession || !savedBySession.has(ownerSession)) {
			return { restored: false };
		}
		const saved = savedBySession.get(ownerSession);
		savedBySession.delete(ownerSession);

		let restored = false;
		const currentModel = safeRead(ownerSession, "model") ?? null;
		if (
			isModelObject(saved.model) &&
			!sameModelIdentity(currentModel, saved.model) &&
			typeof pi?.setModel === "function"
		) {
			try {
				const ok = await pi.setModel(saved.model);
				if (ok !== false) restored = true;
			} catch (error) {
				record("model", error, { phase: "sync-restore-model" });
			}
		}

		const currentThinking = readSessionThinking(pi, ownerSession, null);
		if (
			isNonEmptyString(saved.thinkingLevel) &&
			saved.thinkingLevel !== currentThinking &&
			typeof pi?.setThinkingLevel === "function"
		) {
			try {
				pi.setThinkingLevel(saved.thinkingLevel);
				restored = true;
			} catch (error) {
				record("model", error, { phase: "sync-restore-thinking" });
			}
		}
		return { restored };
	}

	async function enter({ ownerSession, ownerCtx = null, role, modelSpec = "inherit", env = process.env } = {}) {
		if (!ownerSession || !isValidRole(role)) {
			return { switched: false };
		}
		const baseline = savedBySession.get(ownerSession) ?? {
			model: safeRead(ownerSession, "model") ?? null,
			thinkingLevel: readSessionThinking(pi, ownerSession, ownerCtx),
		};

		const parsed = parseModelSpec(typeof modelSpec === "string" ? modelSpec : "inherit");
		if (!parsed.ok) return { switched: false };

		// Returning to pure `inherit` while inside a switched sync scope restores baseline.
		if (parsed.kind === "inherit" && !parsed.thinking) {
			if (savedBySession.has(ownerSession)) {
				await exit({ ownerSession });
			}
			return { switched: false };
		}

		const selection = resolveWorkerModelSelection({
			ownerSession,
			ownerCtx,
			ownerModel: baseline.model ?? safeRead(ownerSession, "model"),
			workerModel: parsed.normalized,
			role,
			env,
		});

		const currentModel = safeRead(ownerSession, "model") ?? null;
		const currentThinking = readSessionThinking(pi, ownerSession, ownerCtx);
		const targetModel = isModelObject(selection.model) ? selection.model : baseline.model;
		const targetThinking = selection.thinkingLevel ?? baseline.thinkingLevel;

		const needModelSwitch =
			isModelObject(targetModel) &&
			!sameModelIdentity(currentModel, targetModel) &&
			typeof pi?.setModel === "function";
		const needThinkingSwitch =
			isNonEmptyString(targetThinking) &&
			targetThinking !== currentThinking &&
			typeof pi?.setThinkingLevel === "function";

		if (!needModelSwitch && !needThinkingSwitch) {
			return { switched: false };
		}

		const hadSaved = savedBySession.has(ownerSession);
		if (!hadSaved) savedBySession.set(ownerSession, baseline);

		let switched = false;
		if (needModelSwitch) {
			try {
				const ok = await pi.setModel(targetModel);
				if (ok !== false) switched = true;
				else record("model", `Host rejected sync ${role} model "${modelLabelOf(targetModel)}".`);
			} catch (error) {
				record("model", error, { phase: "sync-enter-model", role });
			}
		}
		if (needThinkingSwitch) {
			try {
				pi.setThinkingLevel(targetThinking);
				switched = true;
			} catch (error) {
				record("model", error, { phase: "sync-enter-thinking", role });
			}
		}
		if (!switched && !hadSaved) {
			savedBySession.delete(ownerSession);
		}
		return { switched, model: targetModel, thinkingLevel: targetThinking };
	}

	function clear(ownerSession) {
		if (ownerSession) savedBySession.delete(ownerSession);
	}

	return { enter, exit, clear };
}

export function clearSessionQueues(session, agent = session?.agent) {
	try {
		agent?.clearAllQueues?.();
	} catch (error) {
		record("hooks", error, { phase: "clear-queues" });
	}
	try {
		session?.clearQueue?.();
	} catch (error) {
		record("hooks", error, { phase: "clear-queues" });
	}
}

/**
 * Stop the agent loop cleanly at the host's native terminal-result seam when a
 * tool returns `details.stopLoop === true` (QA break or Steward park).
 */
export function stopAfterBreak(agent, session = null) {
	if (typeof agent?.abort !== "function") return () => {};
	const existing = agent[BREAK_STOP_SLOT];
	if (existing) {
		if (session) existing.session = session;
		return existing.remove;
	}
	const original = agent.afterToolCall;
	const binding = { session, hook: null, remove: null };

	const hook = function afterToolCall(ctx, signal) {
		const after = original?.call(this, ctx, signal);
		const finish = (override) => {
			const details = override?.details ?? ctx?.result?.details;
			const isError = override?.isError ?? ctx?.isError;
			if (!agent.isAborting && !isError && details?.stopLoop === true) {
				if (details?.result?.delivered === true) {
					clearSessionQueues(binding.session, agent);
				}
				agent.abort(TERMINAL_RESULT);
			}
			return override;
		};
		return typeof after?.then === "function" ? after.then(finish) : finish(after);
	};

	binding.hook = hook;
	binding.remove = () => {
		if (agent[BREAK_STOP_SLOT] !== binding) return;
		if (agent.afterToolCall === hook) agent.afterToolCall = original;
		delete agent[BREAK_STOP_SLOT];
	};
	agent.afterToolCall = hook;
	Object.defineProperty(agent, BREAK_STOP_SLOT, { value: binding, configurable: true });
	return binding.remove;
}

export function registerOwnerUI(ownerSession, ui) {
	if (!ownerSession || (typeof ownerSession !== "object" && typeof ownerSession !== "function")) {
		return false;
	}
	if (!ui || typeof ui !== "object") return false;
	ownerUIContexts.set(ownerSession, ui);
	return true;
}

function labelText(text, label) {
	if (typeof text !== "string" || text === "") return `QA ${label}`;
	return `QA ${label}\n${text}`;
}

export function labelledUIContext(ui, label, headless = {}) {
	if (!ui || typeof ui !== "object") return null;
	const name = isNonEmptyString(label) ? label : "qa";
	return new Proxy(ui, {
		get(target, property) {
			if (property !== "approve" && !LABELLED_PROMPT_METHODS.has(property)) {
				const local = headless?.[property];
				return typeof local === "function" ? local.bind(headless) : local;
			}
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			if (property === "approve") {
				return (prompt, options) => {
					if (!prompt || typeof prompt !== "object") return value.call(target, prompt, options);
					const decorated = { ...prompt };
					if (typeof decorated.full === "string") decorated.full = labelText(decorated.full, name);
					if (typeof decorated.compact === "string") decorated.compact = labelText(decorated.compact, name);
					return value.call(target, decorated, options);
				};
			}
			return (first, ...rest) => {
				const shown = typeof first === "string" ? labelText(first, name) : first;
				return value.call(target, shown, ...rest);
			};
		},
	});
}

/**
 * Compute an isolated child JSONL path under `<parentSessionWithoutExt>/<scopeId>.jsonl`.
 * Returns null when the parent session has no on-disk file (--no-session).
 */
export function computeSubSessionFile(parentSessionFile, scopeId) {
	if (!isNonEmptyString(parentSessionFile)) return null;
	const baseDir = parentSessionFile.replace(/\.jsonl$/i, "");
	const safeScope = String(scopeId || "qa")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "") || "qa";
	fs.mkdirSync(baseDir, { recursive: true });
	return path.join(baseDir, `${safeScope}.jsonl`);
}

function mountedToolView(owner) {
	const current = callZero(owner, "getMountedToolCommandNames");
	if (Array.isArray(current)) return current;
	const legacy = callZero(owner, "getMountedXdevToolNames");
	return Array.isArray(legacy) ? legacy : [];
}

function ownerCacheRoute(owner, model, legacyTaskKey) {
	const pinned = safeRead(safeRead(owner, "agent"), "promptCacheKey");
	if (isNonEmptyString(pinned)) return { key: pinned, legacyHeader: false };
	const resolve = safeRead(owner, "getPromptCacheKeyForModel");
	if (typeof resolve === "function") {
		try {
			const key = resolve.call(owner, model);
			return { key: isNonEmptyString(key) ? key : undefined, legacyHeader: false };
		} catch {
			// Fall back to legacy header key.
		}
	}
	return { key: isNonEmptyString(legacyTaskKey) ? legacyTaskKey : undefined, legacyHeader: true };
}

let sdkPromise = null;

function loadSdkModule() {
	sdkPromise ??= import("@oh-my-pi/pi-coding-agent").catch(() => null);
	return sdkPromise;
}

async function resolveHostSdk(pi) {
	const direct = pi?.pi ?? null;
	if (typeof direct?.createAgentSession === "function") return direct;
	const loaded = await loadSdkModule();
	return loaded ?? direct ?? {};
}

function emitOnBuses(buses, channel, payload) {
	for (const bus of buses) {
		if (!bus || typeof bus.emit !== "function") continue;
		try {
			bus.emit(channel, payload);
		} catch {
			// Telemetry must never disrupt QA execution.
		}
	}
}

/**
 * Derive a faithful createAgentSession config for an independent QA sub-session.
 */
export function deriveSubSessionConfig({
	ownerSession,
	childSessionManager,
	scopeId,
	workerRole = "qa",
	model = null,
	thinkingLevel = null,
	cwd = null,
	agentRegistry = null,
	eventBus = null,
	subagentEventBus = null,
	settings = null,
} = {}) {
	if (!ownerSession || typeof ownerSession !== "object") {
		return { ok: false, reason: "Owner AgentSession is unavailable." };
	}
	if (!childSessionManager || typeof childSessionManager !== "object") {
		return { ok: false, reason: "Child SessionManager is unavailable." };
	}
	if (!isNonEmptyString(scopeId)) {
		return { ok: false, reason: "Worker scopeId is required." };
	}

	const normalizedRole = normalizeRole(workerRole);
	const ownerModel = safeRead(ownerSession, "model");
	const resolvedModel = model ?? ownerModel;
	if (!resolvedModel) return { ok: false, reason: "Owner model is unavailable." };
	const heterogeneousModel = !sameModelIdentity(ownerModel, resolvedModel);

	const modelRegistry = safeRead(ownerSession, "modelRegistry");
	const authStorage = safeRead(modelRegistry, "authStorage");
	if (!modelRegistry || authStorage === undefined || authStorage === null) {
		return { ok: false, reason: "Owner modelRegistry/authStorage is unavailable." };
	}

	const ownerManager = safeRead(ownerSession, "sessionManager");
	const sessionId = safeRead(ownerSession, "sessionId") ?? callZero(ownerManager, "getSessionId");
	if (!isNonEmptyString(sessionId)) return { ok: false, reason: "Owner sessionId is unavailable." };

	const resolvedSettings = settings ?? safeRead(ownerSession, "settings");
	if (!resolvedSettings) return { ok: false, reason: "Owner settings are unavailable." };

	const resolvedCwd = cwd ?? callZero(ownerManager, "getCwd") ?? safeRead(ownerSession, "cwd");
	if (!isNonEmptyString(resolvedCwd)) return { ok: false, reason: "Owner cwd is unavailable." };

	const livePrompt = safeRead(safeRead(safeRead(ownerSession, "agent"), "state"), "systemPrompt");
	const prompt = Array.isArray(livePrompt) ? livePrompt : safeRead(ownerSession, "systemPrompt");
	if (!Array.isArray(prompt)) return { ok: false, reason: "Owner systemPrompt array is unavailable." };

	const toolNames = callZero(ownerSession, "getEnabledToolNames");
	const activeToolNames = callZero(ownerSession, "getActiveToolNames");
	const mountedToolNames = mountedToolView(ownerSession);
	if (!Array.isArray(toolNames) || !Array.isArray(activeToolNames)) {
		return { ok: false, reason: "Owner tool roster is unavailable." };
	}

	const prepared = safeRead(ownerSession, "preparedExtensions");
	const paths = safeRead(ownerSession, "extensionPaths");
	const preparedSeed = Array.isArray(prepared) && prepared.length > 0 ? prepared : undefined;
	const pathSeed = Array.isArray(paths) && paths.length > 0 ? [...paths] : undefined;
	if (!preparedSeed && !pathSeed) {
		return { ok: false, reason: "Owner extension seed is unavailable." };
	}

	const roots = safeRead(ownerSession, "effectiveExtensionRoots");
	const extensionRoots = roots === undefined ? undefined : () => roots;

	const ownerHeader = callZero(ownerManager, "getHeader");
	const taskPromptCacheKey =
		ownerHeader && typeof ownerHeader === "object" ? ownerHeader.taskPromptCacheKey : undefined;
	const cacheRoute = ownerCacheRoute(ownerSession, resolvedModel, taskPromptCacheKey);
	const basePromptCacheKey = cacheRoute.legacyHeader && cacheRoute.key
		? undefined
		: cacheRoute.key ?? sessionId;
	// Isolate promptCacheKey when an async worker routes to a different model so
	// upstream cache affinity never collides with the parent's flagship route.
	const promptCacheKey = heterogeneousModel
		? `${basePromptCacheKey ?? sessionId}:${normalizedRole}:${resolvedModel.provider ?? "default"}:${resolvedModel.id}`
		: basePromptCacheKey;

	const configuredThinking =
		callZero(ownerSession, "configuredThinkingLevel") ??
		safeRead(ownerSession, "thinkingLevel") ??
		safeRead(safeRead(ownerSession, "agent"), "thinkingLevel");
	const resolvedThinking =
		thinkingLevel ?? (typeof configuredThinking === "string" ? configuredThinking : undefined);

	const ownerAgentId =
		callZero(ownerSession, "getAgentId") ??
		safeRead(safeRead(ownerSession, "agent"), "id") ??
		"Main";

	const artifactsDir = callZero(ownerManager, "getArtifactsDir");
	const localSessionId = callZero(ownerManager, "getSessionId");
	const localProtocolOptions =
		artifactsDir !== null && isNonEmptyString(localSessionId)
			? {
					getArtifactsDir: () => ownerManager.getArtifactsDir(),
					getSessionId: () => localSessionId,
				}
			: undefined;

	const parentMnemopiSessionState = callZero(ownerSession, "getMnemopiSessionState");
	const ownerMcpManager = safeRead(ownerSession, "mcpManager");
	const ownerMcpTools = safeRead(ownerSession, "mcpTools");
	const ownerMcpScope = safeRead(ownerSession, "mcpToolScope");
	const enableLsp = safeRead(ownerSession, "enableLsp") === true;
	const enableMCP = ownerMcpManager !== undefined && ownerMcpManager !== null;

	const config = {
		cwd: resolvedCwd,
		costGate: safeRead(ownerSession, "costGate"),
		sessionManager: childSessionManager,
		model: resolvedModel,
		thinkingLevel: resolvedThinking,
		systemPrompt: [...prompt],
		toolNames: [...toolNames],
		mountedToolNames: [...mountedToolNames],
		advertiseHeadlessAsk: activeToolNames.includes("ask"),
		providerSessionId: sessionId,
		providerPromptCacheKey: promptCacheKey,
		taskPromptCacheKey: heterogeneousModel ? undefined : taskPromptCacheKey,
		modelRegistry,
		authStorage,
		settings: resolvedSettings,
		hasUI: false,
		enableMCP,
		mcpManager: ownerMcpManager,
		mcpTools: ownerMcpTools,
		mcpToolScope: ownerMcpScope,
		enableLsp,
		bindProcessState: false,
		autoTitle: false,
		parentAgentId: ownerAgentId,
		agentId: scopeId,
		agentDisplayName: scopeId,
		asyncJobManager: safeRead(ownerSession, "asyncJobManager"),
		agentRegistry: agentRegistry ?? undefined,
		eventBus: eventBus ?? undefined,
		subagentEventBus: subagentEventBus ?? undefined,
		disableExtensionDiscovery: true,
		preloadedPreparedExtensions: preparedSeed,
		preloadedExtensionPaths: pathSeed,
		extensionRoots,
		localProtocolOptions,
		parentMnemopiSessionState: parentMnemopiSessionState ?? undefined,
	};

	return { ok: true, config };
}

/**
 * Create and wire one independent omp async worker sub-session (qa or devops).
 */
export async function createQaSubSession({
	pi,
	ownerSession,
	ownerCtx,
	scopeId,
	role = "qa",
	task,
	workerStation,
	abortSignal = null,
	workerModel = null,
	workerThinking = null,
	qaModel = "inherit",
	qaThinking = null,
	createAgentSessionOverride = null,
} = {}) {
	if (!ownerSession || typeof ownerSession !== "object") {
		return { ok: false, reason: "Owner AgentSession is unavailable." };
	}

	const spec = roleSpec(isValidRole(role) ? role : workerStation?.workerRole?.() ?? "qa");
	const workerRole = spec.role;
	const roleLabel = spec.label;

	const sdk = await resolveHostSdk(pi);
	const factory = createAgentSessionOverride ?? sdk?.createAgentSession;
	if (typeof factory !== "function") {
		return { ok: false, reason: "Host createAgentSession factory is unavailable." };
	}

	const SessionManager = sdk?.SessionManager;
	const ownerManager = safeRead(ownerSession, "sessionManager");
	const cwd = callZero(ownerManager, "getCwd") ?? safeRead(ownerSession, "cwd") ?? process.cwd();
	const parentSessionFile = callZero(ownerManager, "getSessionFile");

	let subSessionFile = null;
	let childSessionManager = null;
	try {
		subSessionFile = computeSubSessionFile(parentSessionFile, scopeId);
		if (subSessionFile && typeof SessionManager?.open === "function") {
			childSessionManager = await SessionManager.open(subSessionFile, undefined, undefined, {
				initialCwd: cwd,
				parentSession: parentSessionFile ?? undefined,
				suppressBreadcrumb: true,
			});
		} else if (typeof SessionManager?.inMemory === "function") {
			childSessionManager = SessionManager.inMemory(cwd);
		} else {
			return { ok: false, reason: "Host SessionManager constructor is unavailable." };
		}
	} catch (error) {
		record(workerRole, error, { scopeId, phase: "session-manager" });
		return { ok: false, reason: `Failed to initialize ${roleLabel} SessionManager: ${String(error?.message ?? error)}` };
	}

	let agentRegistry = null;
	try {
		agentRegistry = sdk?.AgentRegistry?.global?.() ?? null;
	} catch {
		agentRegistry = null;
	}

	const lifecycleChannel = sdk?.TASK_SUBAGENT_LIFECYCLE_CHANNEL ?? DEFAULT_LIFECYCLE_CHANNEL;
	const progressChannel = sdk?.TASK_SUBAGENT_PROGRESS_CHANNEL ?? DEFAULT_PROGRESS_CHANNEL;
	const eventBus = pi?.events ?? safeRead(ownerSession, "eventBus") ?? null;
	const subagentEventBus = safeRead(ownerSession, "subagentEventBus") ?? null;
	const telemetryBuses = [eventBus, subagentEventBus].filter(
		(bus, idx, arr) => bus && arr.indexOf(bus) === idx,
	);

	const selection = resolveWorkerModelSelection({
		ownerSession,
		ownerCtx,
		workerModel: workerModel ?? qaModel,
		workerThinking: workerThinking ?? qaThinking,
		role: workerRole,
	});

	const derived = deriveSubSessionConfig({
		ownerSession,
		childSessionManager,
		scopeId,
		workerRole,
		model: selection.model,
		thinkingLevel: selection.thinkingLevel,
		cwd,
		agentRegistry,
		eventBus,
		subagentEventBus,
	});
	if (!derived.ok) {
		try {
			await childSessionManager?.close?.();
		} catch {
			// Ignore close error on failed derivation.
		}
		return derived;
	}

	// Seed parent's tiny `date-cwd-reminder` metadata entries (zero conversation
	// messages) so omp's DateCwdReminderInjector replays the exact historical
	// reminder bytes on the inherited first user turn even across day/cwd changes.
	const parentReminders = readDateCwdRemindersFromPointer(workerStation?.prefixPointer);
	if (parentReminders.length > 0 && typeof childSessionManager?.appendCustomEntry === "function") {
		for (const reminder of parentReminders) {
			try {
				childSessionManager.appendCustomEntry("date-cwd-reminder", reminder);
			} catch {
				// Best-effort metadata seed.
			}
		}
	}

	const qaPrefix = workerRole === "steward" || selection.heterogeneous ? null : stewardToolPrefix(ownerSession);
	let created;
	try {
		created = await factory(derived.config);
	} catch (error) {
		record(workerRole, error, { scopeId, phase: "createAgentSession" });
		try {
			await childSessionManager?.close?.();
		} catch {
			// Ignore close error on failed creation.
		}
		return { ok: false, reason: `createAgentSession failed: ${String(error?.message ?? error)}`, error };
	}

	const session = created?.session;
	if (!session || typeof session !== "object") {
		return { ok: false, reason: "createAgentSession returned no session." };
	}

	rememberSession(session);
	if (qaPrefix) pinQaToolPrefix(session, qaPrefix);
	stopAfterBreak(session.agent, session);

	// Bind receipt commit explicitly so the very first prompt gets a worker receipt
	// even if the sub-session has not fired session_start yet.
	const baseCtx = session.extensionRunner?.createContext?.() ?? {
		sessionManager: childSessionManager,
		session,
		agent: { id: scopeId, kind: "sub", depth: 1, role: workerRole },
	};
	const childCtx = {
		...baseCtx,
		session,
		sessionManager: childSessionManager,
		agent: { ...(baseCtx.agent ?? {}), id: scopeId, kind: "sub", depth: 1, role: workerRole },
	};
	installReceiptCommit(session, { station: workerStation, ctx: childCtx });

	// Route tool approvals to the owner UI with a clear scope label.
	const ownerUI = ownerCtx?.ui ?? ownerUIContexts.get(ownerSession) ?? null;
	if (ownerUI && typeof created.setToolUIContext === "function") {
		try {
			const headless = baseCtx?.ui;
			created.setToolUIContext(labelledUIContext(ownerUI, scopeId, headless), true);
		} catch (error) {
			record(workerRole, error, { scopeId, phase: "tool-ui" });
		}
	}

	// Register a foreground companion job in owner.asyncJobManager so omp's
	// native runtime / TUI job monitor tracks this worker without emitting a
	// duplicate completion delivery (StewardStation handles report delivery).
	let releaseJob = () => {};
	const asyncJobs = safeRead(ownerSession, "asyncJobManager");
	if (typeof asyncJobs?.register === "function") {
		try {
			let resolveJob;
			const jobDone = new Promise((resolve) => {
				resolveJob = resolve;
			});
			const ownerAgentId = derived.config.parentAgentId;
			const jobId = asyncJobs.register(
				"task",
				`${roleLabel} ${scopeId}`,
				async () => {
					await jobDone;
					return "";
				},
				{
					id: scopeId,
					ownerId: ownerAgentId,
					agentId: scopeId,
					foreground: true,
				},
			);
			let finished = false;
			releaseJob = () => {
				if (finished) return;
				finished = true;
				try {
					asyncJobs.acknowledgeDeliveries?.([jobId]);
				} catch {
					// Ignore if manager already disposed.
				}
				resolveJob?.();
			};
		} catch (error) {
			record(workerRole, error, { scopeId, phase: "async-job-register" });
		}
	}

	// Emit native omp TASK_SUBAGENT_* lifecycle and progress events so Agent Hub
	// and SubagentHud observe worker sub-sessions out of the box.
	const index = nextSubagentIndex;
	nextSubagentIndex += 1;
	const startedAt = Date.now();
	const modelLabel = modelLabelOf(derived.config.model);
	const resolvedThinkingLevel =
		typeof derived.config.thinkingLevel === "string" && derived.config.thinkingLevel.trim()
			? derived.config.thinkingLevel.trim()
			: undefined;
	const taskText = typeof task === "string" ? task : scopeId;
	const taskDescription = taskText.slice(0, 120);
	let toolCount = 0;
	let requests = 0;
	let totalTokens = 0;
	let totalCost = 0;
	let currentTool = undefined;
	let currentToolStartMs = undefined;
	let recentTools = [];
	const toolEndTimes = new Map();

	emitOnBuses(telemetryBuses, lifecycleChannel, {
		id: scopeId,
		agent: workerRole,
		agentSource: "bundled",
		description: taskDescription,
		status: "started",
		sessionFile: subSessionFile ?? undefined,
		model: modelLabel,
		index,
		detached: true,
	});

	let unsubscribe = null;
	if (typeof session.subscribe === "function") {
		try {
			unsubscribe = session.subscribe((event) => {
				const now = Date.now();
				if (event?.type === "tool_execution_start") {
					const toolName =
						typeof event.toolName === "string" && event.toolName.trim()
							? event.toolName.trim()
							: undefined;
					toolCount += 1;
					currentTool = toolName;
					currentToolStartMs = toolName ? now : undefined;
					if (toolName) {
						recentTools = recordRecentTool(recentTools, {
							id: event.toolCallId,
							name: toolName,
							status: "running",
						});
					}
				} else if (event?.type === "tool_execution_end") {
					const toolName =
						typeof event.toolName === "string" && event.toolName.trim()
							? event.toolName.trim()
							: currentTool;
					currentTool = undefined;
					currentToolStartMs = undefined;
					if (toolName) {
						if (typeof event.toolCallId === "string" && event.toolCallId.trim()) {
							toolEndTimes.set(event.toolCallId.trim(), now);
						}
						recentTools = recordRecentTool(recentTools, {
							id: event.toolCallId,
							name: toolName,
							status: event.isError ? "failed" : "completed",
						});
					}
				} else if (event?.type === "message_end") {
					workerStation?.onMessageEnd?.(event);
					requests += 1;
					totalTokens += accumulateUsageTokens(event?.message?.usage);
					const turnCost = event?.message?.usage?.cost?.total;
					if (typeof turnCost === "number" && Number.isFinite(turnCost) && turnCost > 0) {
						totalCost += turnCost;
					}
				} else {
					return;
				}
				emitOnBuses(telemetryBuses, progressChannel, {
					index,
					agent: workerRole,
					agentSource: "bundled",
					task: taskText,
					sessionFile: subSessionFile ?? undefined,
					model: modelLabel,
					detached: true,
					progress: {
						index,
						id: scopeId,
						agent: workerRole,
						agentSource: "bundled",
						status: "running",
						task: taskText,
						description: taskDescription,
						model: modelLabel,
						resolvedModel: modelLabel,
						resolvedModelIdentity: modelLabel,
						resolvedThinkingLevel,
						currentTool,
						currentToolStartMs,
						recentTools: toProgressRecentTools(recentTools, now, toolEndTimes),
						recentOutput: [],
						toolCount,
						requests,
						tokens: totalTokens,
						cost: totalCost,
						durationMs: now - startedAt,
					},
				});
			});
		} catch {
			unsubscribe = null;
		}
	}

	const finalizeTelemetry = () => {
		try {
			unsubscribe?.();
		} catch {
			// Ignore unsubscribe failure.
		}
		unsubscribe = null;
		const status = workerStation?.isAborted?.() || abortSignal?.aborted
			? "aborted"
			: workerStation?.hasDelivered?.()
				? "completed"
				: "failed";
		emitOnBuses(telemetryBuses, lifecycleChannel, {
			id: scopeId,
			agent: workerRole,
			agentSource: "bundled",
			description: typeof task === "string" ? task.slice(0, 120) : scopeId,
			status,
			sessionFile: subSessionFile ?? undefined,
			model: modelLabel,
			index,
			detached: true,
		});
		releaseJob();
	};

	Object.defineProperty(session, SUB_SESSION_META, {
		value: { scopeId, role: workerRole, subSessionFile, finalizeTelemetry },
		configurable: true,
	});

	return {
		ok: true,
		session,
		workerStation,
		subSessionFile,
		config: derived.config,
	};
}

export const createWorkerSubSession = createQaSubSession;

export function abortSubSession(session) {
	if (!session || typeof session !== "object") return;
	clearSessionQueues(session, session.agent);
	try {
		session.abort?.({ reason: "Stopped by parent agent" });
	} catch {
		try {
			session.agent?.abort?.();
		} catch {
			// Ignore secondary abort failure.
		}
	}
}

export async function disposeSubSession(session) {
	if (!session || typeof session !== "object") return;
	const meta = session[SUB_SESSION_META];
	try {
		meta?.finalizeTelemetry?.();
	} catch (error) {
		record("qa", error, { phase: "finalize-telemetry" });
	}
	clearSessionQueues(session, session.agent);
	try {
		if (typeof session.dispose === "function") {
			await session.dispose();
		}
	} catch (error) {
		record("qa", error, { phase: "dispose" });
	}
}

export function accumulateUsageTokens(usage) {
	if (!usage || typeof usage !== "object") return 0;
	const positiveInt = (value) =>
		typeof value === "number" && Number.isFinite(value) && value > 0
			? Math.floor(value)
			: 0;
	const total = positiveInt(usage.totalTokens);
	if (total > 0) return total;
	return (
		positiveInt(usage.input) +
		positiveInt(usage.output) +
		positiveInt(usage.cacheRead) +
		positiveInt(usage.cacheWrite)
	);
}

export function recordRecentTool(list, entry, max = 6) {
	const current = Array.isArray(list) ? list : [];
	const limit = typeof max === "number" && Number.isFinite(max) && max > 0 ? Math.floor(max) : 6;
	if (!entry || typeof entry !== "object") return [...current].slice(-limit);
	const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "";
	if (!name) return [...current].slice(-limit);
	const status =
		entry.status === "failed" || entry.status === "completed" ? entry.status : "running";
	const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : undefined;
	const normalized = id ? { id, name, status } : { name, status };

	const next = [...current];
	if (id) {
		const idx = next.findIndex((item) => item?.id === id);
		if (idx >= 0) {
			next[idx] = { ...next[idx], ...normalized };
			return next.slice(-limit);
		}
	}
	next.push(normalized);
	return next.slice(-limit);
}

/**
 * Format recorded tools into omp's `AgentProgress.recentTools` contract
 * (newest-first with mandatory string `tool`, `args`, `isError`, and numeric
 * `endMs`), while preserving `{ name, status }` for Herdchestra's Web UI.
 */
export function toProgressRecentTools(list, fallbackEndMs = Date.now(), endTimes = null) {
	if (!Array.isArray(list)) return [];
	const fallback =
		typeof fallbackEndMs === "number" && Number.isFinite(fallbackEndMs)
			? Math.floor(fallbackEndMs)
			: Date.now();
	const out = [];
	for (let i = list.length - 1; i >= 0; i -= 1) {
		const item = list[i];
		if (!item || typeof item !== "object") continue;
		const tool =
			typeof item.tool === "string" && item.tool.trim()
				? item.tool.trim()
				: typeof item.name === "string" && item.name.trim()
					? item.name.trim()
					: "";
		if (!tool) continue;
		const status =
			item.status === "failed" || item.status === "completed"
				? item.status
				: item.isError === true
					? "failed"
					: "running";
		const mappedEnd =
			endTimes && typeof item.id === "string" ? endTimes.get(item.id) : undefined;
		const endMs =
			typeof item.endMs === "number" && Number.isFinite(item.endMs)
				? Math.floor(item.endMs)
				: typeof mappedEnd === "number" && Number.isFinite(mappedEnd)
					? Math.floor(mappedEnd)
					: fallback;
		out.push({
			tool,
			args: typeof item.args === "string" ? item.args : "",
			isError: status === "failed" || item.isError === true,
			endMs,
			name: tool,
			status,
		});
	}
	return out;
}
