// Independent omp sub-session factory for asynchronous worker scopes (steward / qa / devops)
// and synchronous scope model controller for /herd model sync|async.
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
import { isValidRole, roleSpec } from "../core/domain/roles.mjs";
import { safeRead } from "./adapter.mjs";
import { rememberSession, runWithoutUserAbortCapture } from "./capture.mjs";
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

const ROLE_ENV_KEYS = Object.freeze({
	smol: "PI_SMOL_MODEL",
	slow: "PI_SLOW_MODEL",
	plan: "PI_PLAN_MODEL",
});

function providerMatches(actual, expected) {
	if (!expected) return true;
	return isNonEmptyString(actual) && actual.toLowerCase() === expected.toLowerCase();
}

function isAuthenticatedModel(registry, model) {
	if (!isModelObject(model)) return false;
	if (typeof registry?.hasConfiguredAuth !== "function") return true;
	try {
		return registry.hasConfiguredAuth(model) !== false;
	} catch {
		return true;
	}
}

function findInModelList(list, provider, modelId, registry = null) {
	if (!Array.isArray(list)) return null;
	const lowerId = modelId.toLowerCase();
	let ciHit = null;
	for (const item of list) {
		if (!isModelObject(item) || !providerMatches(item.provider, provider)) continue;
		if (!isAuthenticatedModel(registry, item)) continue;
		if (item.id === modelId) return item;
		if (!ciHit && item.id.toLowerCase() === lowerId) ciHit = item;
	}
	return ciHit;
}

function lookupExplicitModel({ ownerSession, ownerCtx, provider, modelId }) {
	const fullSpec = provider ? `${provider}/${modelId}` : modelId;
	const lowerFull = fullSpec.toLowerCase();
	const candidates = provider ? [fullSpec, modelId] : [modelId];
	const ctxModels = safeRead(ownerCtx, "models");
	if (typeof ctxModels?.resolve === "function") {
		for (const spec of candidates) {
			try {
				const found = ctxModels.resolve(spec);
				if (
					isModelObject(found) &&
					(providerMatches(found.provider, provider) ||
						(provider && found.id.toLowerCase() === lowerFull))
				) {
					return found;
				}
			} catch {
				// Try next lookup path.
			}
		}
	}
	const registry = safeRead(ownerSession, "modelRegistry") ?? safeRead(ownerCtx, "modelRegistry");
	const lists = [];
	if (typeof ctxModels?.list === "function") {
		try {
			const listed = ctxModels.list();
			if (Array.isArray(listed)) lists.push(listed);
		} catch {
			// Fall through to modelRegistry.
		}
	}
	const available = callZero(registry, "getAvailable");
	if (Array.isArray(available)) lists.push(available);

	for (const list of lists) {
		const hit = findInModelList(list, provider, modelId, registry);
		if (hit) return hit;
	}
	if (typeof registry?.find === "function") {
		try {
			const found = provider ? registry.find(provider, modelId) : registry.find(modelId);
			if (isModelObject(found) && providerMatches(found.provider, provider) && isAuthenticatedModel(registry, found)) {
				return found;
			}
		} catch {
			// Fall through to registry list.
		}
	}
	const fallbackLists = [];
	for (const method of ["list", "getAll"]) {
		const list = callZero(registry, method);
		if (Array.isArray(list)) fallbackLists.push(list);
	}
	for (const list of fallbackLists) {
		const hit = findInModelList(list, provider, modelId, registry);
		if (hit) return hit;
	}
	// Support bare slash-containing model IDs (e.g. `muse-code/muse-ember-1.1` under provider `kw92`,
	// or `anthropic/claude-sonnet-4` under `openrouter`) when no provider named `provider` matched.
	if (provider) {
		for (const list of [...lists, ...fallbackLists]) {
			const hit = findInModelList(list, null, fullSpec, registry);
			if (hit) return hit;
		}
	}
	return null;
}

function readRoleHint(ownerSession, roleName, env = process.env) {
	const role = isNonEmptyString(roleName) ? roleName.trim().toLowerCase() : "smol";
	if (role === "smol") {
		const direct = safeRead(ownerSession, "smolModel");
		if (isModelObject(direct) || isNonEmptyString(direct)) return direct;
	}
	const settings = safeRead(ownerSession, "settings");
	if (typeof settings?.getModelRole === "function") {
		try {
			const value = settings.getModelRole(role);
			if (isModelObject(value) || isNonEmptyString(value)) return value;
		} catch {
			// Continue probing setting accessors.
		}
	}
	if (typeof settings?.get === "function") {
		try {
			const rolesRecord = settings.get("modelRoles");
			const mapped = rolesRecord && typeof rolesRecord === "object" ? rolesRecord[role] : undefined;
			if (isModelObject(mapped) || isNonEmptyString(mapped)) return mapped;
		} catch {
			// Continue probing legacy setting keys.
		}
		if (role === "smol") {
			for (const key of ["models.smol", "smolModel", "smol"]) {
				try {
					const value = settings.get(key);
					if (isModelObject(value) || isNonEmptyString(value)) return value;
				} catch {
					// Continue probing setting keys.
				}
			}
		}
	}
	const envKey = Object.hasOwn(ROLE_ENV_KEYS, role) ? ROLE_ENV_KEYS[role] : null;
	const envValue = envKey ? env?.[envKey] : null;
	return isNonEmptyString(envValue) ? envValue.trim() : null;
}

function resolveHintPatternList(hint, { ownerSession, ownerCtx, env, visitedRoles }) {
	const entries = String(hint)
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	const ctxModels = safeRead(ownerCtx, "models");
	for (const entry of entries) {
		const entryParsed = parseModelSpec(entry);
		const entryThinking = entryParsed.ok ? entryParsed.thinking : null;
		if (entryParsed.ok && (entryParsed.kind === "smol" || entryParsed.kind === "role")) {
			const nestedRole = entryParsed.kind === "smol" ? "smol" : entryParsed.roleAlias;
			const nested = resolveOmpRoleModel({
				ownerSession,
				ownerCtx,
				roleName: nestedRole,
				env,
				visitedRoles,
			});
			if (isModelObject(nested.model)) {
				return {
					model: nested.model,
					thinkingLevel: entryThinking ?? nested.thinkingLevel,
				};
			}
			continue;
		}
		if (typeof ctxModels?.resolve === "function") {
			try {
				const found = ctxModels.resolve(entry);
				if (isModelObject(found)) {
					return { model: found, thinkingLevel: entryThinking };
				}
			} catch {
				// Fall through to explicit lookup.
			}
		}
		if (entryParsed.ok && entryParsed.kind === "explicit") {
			const found = lookupExplicitModel({
				ownerSession,
				ownerCtx,
				provider: entryParsed.provider,
				modelId: entryParsed.modelId,
			});
			if (isModelObject(found)) {
				return { model: found, thinkingLevel: entryThinking };
			}
		}
	}
	return { model: null, thinkingLevel: null };
}

function resolveOmpRoleModel({
	ownerSession,
	ownerCtx = null,
	roleName,
	env = process.env,
	visitedRoles = new Set(),
	configuredOnly = false,
}) {
	const role = isNonEmptyString(roleName) ? roleName.trim().toLowerCase() : "";
	if (!role || visitedRoles.has(role)) return { model: null, thinkingLevel: null };
	const nextVisited = new Set(visitedRoles);
	nextVisited.add(role);

	// 1. Authoritative omp AgentSession role resolver (preserves configured :thinking).
	if (typeof ownerSession?.resolveRoleModelWithThinking === "function") {
		try {
			const resolved = ownerSession.resolveRoleModelWithThinking(role);
			if (isModelObject(resolved?.model)) {
				const thinkingLevel =
					resolved.explicitThinkingLevel === true && isNonEmptyString(resolved.thinkingLevel)
						? resolved.thinkingLevel.trim().toLowerCase()
						: null;
				return { model: resolved.model, thinkingLevel };
			}
		} catch {
			// Fall through to secondary role lookup paths.
		}
	}
	if (typeof ownerSession?.resolveRoleModel === "function") {
		try {
			const direct = ownerSession.resolveRoleModel(role);
			if (isModelObject(direct)) return { model: direct, thinkingLevel: null };
		} catch {
			// Fall through to settings/env lookup.
		}
	}

	// 2. Explicit settings.getModelRole / settings.get("modelRoles") / PI_*_MODEL env hints.
	const hint = readRoleHint(ownerSession, role, env);
	if (isModelObject(hint)) return { model: hint, thinkingLevel: null };
	if (isNonEmptyString(hint)) {
		const fromHint = resolveHintPatternList(hint, {
			ownerSession,
			ownerCtx,
			env,
			visitedRoles: nextVisited,
		});
		if (isModelObject(fromHint.model)) return fromHint;
	}

	if (configuredOnly) return { model: null, thinkingLevel: null };

	// 3. omp `ctx.models.resolve` requires `@<role>` or `pi/<role>` (bare `"smol"` does not expand roles).
	const ctxModels = safeRead(ownerCtx, "models");
	if (typeof ctxModels?.resolve === "function") {
		for (const alias of [`@${role}`, `pi/${role}`]) {
			try {
				const direct = ctxModels.resolve(alias);
				if (isModelObject(direct)) return { model: direct, thinkingLevel: null };
			} catch {
				// Try next alias syntax.
			}
		}
	}

	return { model: null, thinkingLevel: null };
}

function readCurrentModel(ownerSession, ownerCtx = null) {
	return (
		safeRead(ownerSession, "model") ??
		safeRead(ownerCtx, "model") ??
		callZero(safeRead(ownerCtx, "models"), "current") ??
		null
	);
}

/**
 * Resolve a mode's (`sync` or `async`) model & thinking level from user-configured
 * spec (`inherit`, `smol[:thinking]`, `@role[:thinking]`, `pi/role[:thinking]`, or
 * `[provider/]model[:thinking]`), reusing omp's native role resolver,
 * `ctx.models`, `modelRegistry`, and `--smol` / `PI_SMOL_MODEL`.
 * Unresolvable specs fall back safely to the owner model.
 */
export function resolveModelSelection({
	ownerSession,
	ownerCtx = null,
	ownerModel: ownerModelOverride = null,
	modelSpec = null,
	thinkingLevel = null,
	mode = "async",
	env = process.env,
	recordFallback = true,
} = {}) {
	const ownerModel = ownerModelOverride ?? readCurrentModel(ownerSession, ownerCtx);
	const rawSpec = modelSpec ?? "inherit";
	const parsed = parseModelSpec(typeof rawSpec === "string" ? rawSpec : "inherit");
	const requestedThinking =
		isNonEmptyString(thinkingLevel)
			? thinkingLevel.trim().toLowerCase()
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
	let roleThinking = null;
	if (parsed.kind === "smol" || parsed.kind === "role") {
		const roleName = parsed.kind === "smol" ? "smol" : parsed.roleAlias;
		const roleResult = resolveOmpRoleModel({ ownerSession, ownerCtx, roleName, env });
		resolved = roleResult.model;
		roleThinking = roleResult.thinkingLevel;
	} else if (parsed.kind === "explicit") {
		resolved = lookupExplicitModel({
			ownerSession,
			ownerCtx,
			provider: parsed.provider,
			modelId: parsed.modelId,
		});
		if (!isModelObject(resolved) && !parsed.provider) {
			const configuredRole = resolveOmpRoleModel({
				ownerSession,
				ownerCtx,
				roleName: parsed.modelId,
				env,
				configuredOnly: true,
			});
			resolved = configuredRole.model;
			roleThinking = configuredRole.thinkingLevel;
		}
	}

	if (!isModelObject(resolved)) {
		if (recordFallback !== false) {
			const scopeMode = mode === "sync" ? "sync" : "async";
			record("model", `Model "${parsed.normalized}" (${scopeMode}) could not be resolved; falling back to owner model.`);
		}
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
		thinkingLevel: requestedThinking ?? roleThinking,
		heterogeneous: !sameModelIdentity(ownerModel, resolved),
		fallback: false,
		spec: parsed.normalized,
	};
}

export function formatModelCommandNotice(result, { ownerSession = null, ownerCtx = null, env = process.env } = {}) {
	if (!result || typeof result.message !== "string") return null;
	if (result.ok === false) return { message: result.message, level: "error" };
	if (!result.mode || (result.kind !== "set" && result.kind !== "show")) {
		return { message: result.message, level: "info" };
	}
	const parsed = parseModelSpec(typeof result.state === "string" ? result.state : "inherit");
	if (!parsed.ok || parsed.kind === "inherit") {
		return { message: result.message, level: "info" };
	}
	const selection = resolveModelSelection({
		ownerSession,
		ownerCtx,
		modelSpec: result.state,
		mode: result.mode,
		env,
		recordFallback: false,
	});
	if (selection.fallback) {
		return {
			message: `${result.message} (unresolved; will fall back to main model)`,
			level: "warning",
		};
	}
	const resolvedLabel = modelLabelOf(selection.model);
	if (!resolvedLabel) return { message: result.message, level: "info" };
	const target = selection.thinkingLevel ? `${resolvedLabel}:${selection.thinkingLevel}` : resolvedLabel;
	return { message: `${result.message} → ${target}`, level: "info" };
}

function readSessionThinking(pi, ownerSession, ownerCtx) {
	const configured = callZero(ownerSession, "configuredThinkingLevel");
	if (isNonEmptyString(configured)) return configured.trim();
	try {
		const fromPi = pi?.getThinkingLevel?.();
		if (isNonEmptyString(fromPi)) return fromPi.trim();
	} catch {
		// Fall through to session/context fields.
	}
	const fromSession =
		safeRead(ownerSession, "thinkingLevel") ??
		safeRead(safeRead(ownerSession, "agent"), "thinkingLevel") ??
		safeRead(ownerCtx, "thinkingLevel");
	return isNonEmptyString(fromSession) ? fromSession.trim() : null;
}

/**
 * Switch the live session model/thinking when entering any synchronous
 * scope configured with `/herd model sync <spec>`, and restore the main
 * model/thinking cleanly upon `break` or abort (regardless of role).
 */
export function createSyncModelController(pi) {
	const savedBySession = new WeakMap();

	function sessionKey(ownerSession, ownerCtx) {
		return ownerSession ?? safeRead(ownerCtx, "sessionManager") ?? ownerCtx ?? null;
	}

	async function exit({ ownerSession = null, ownerCtx = null } = {}) {
		const key = sessionKey(ownerSession, ownerCtx);
		if (!key || !savedBySession.has(key)) {
			return { restored: false };
		}
		const saved = savedBySession.get(key);
		savedBySession.delete(key);

		let restored = false;
		const currentModel = readCurrentModel(ownerSession, ownerCtx);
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

		const currentThinking = readSessionThinking(pi, ownerSession, ownerCtx);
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

	async function enter({ ownerSession = null, ownerCtx = null, modelSpec = "inherit", env = process.env } = {}) {
		const key = sessionKey(ownerSession, ownerCtx);
		if (!key) {
			return { switched: false };
		}
		const baseline = savedBySession.get(key) ?? {
			model: readCurrentModel(ownerSession, ownerCtx),
			thinkingLevel: readSessionThinking(pi, ownerSession, ownerCtx),
		};

		const parsed = parseModelSpec(typeof modelSpec === "string" ? modelSpec : "inherit");
		if (!parsed.ok) return { switched: false };

		// Returning to pure `inherit` while inside a switched sync scope restores baseline.
		if (parsed.kind === "inherit" && !parsed.thinking) {
			if (savedBySession.has(key)) {
				await exit({ ownerSession, ownerCtx });
			}
			return { switched: false };
		}

		const selection = resolveModelSelection({
			ownerSession,
			ownerCtx,
			ownerModel: baseline.model ?? readCurrentModel(ownerSession, ownerCtx),
			modelSpec: parsed.normalized,
			mode: "sync",
			env,
		});

		const currentModel = readCurrentModel(ownerSession, ownerCtx);
		const currentThinkingBefore = readSessionThinking(pi, ownerSession, ownerCtx);
		const targetModel = isModelObject(selection.model) ? selection.model : baseline.model;
		const targetThinking = selection.thinkingLevel ?? baseline.thinkingLevel;

		const needModelSwitch =
			isModelObject(targetModel) &&
			!sameModelIdentity(currentModel, targetModel) &&
			typeof pi?.setModel === "function";
		const needThinkingBefore =
			isNonEmptyString(targetThinking) &&
			targetThinking !== currentThinkingBefore &&
			typeof pi?.setThinkingLevel === "function";

		if (!needModelSwitch && !needThinkingBefore) {
			return { switched: false };
		}

		const hadSaved = savedBySession.has(key);
		if (!hadSaved) savedBySession.set(key, baseline);

		let switched = false;
		if (needModelSwitch) {
			try {
				const ok = await pi.setModel(targetModel);
				if (ok !== false) switched = true;
				else record("model", `Host rejected sync model "${modelLabelOf(targetModel)}".`);
			} catch (error) {
				record("model", error, { phase: "sync-enter-model" });
			}
		}
		// Re-read thinking AFTER setModel because omp's setModel reapplies the
		// newly selected model's defaultLevel, which can clobber an explicit target.
		const currentThinkingAfter = readSessionThinking(pi, ownerSession, ownerCtx);
		if (
			isNonEmptyString(targetThinking) &&
			targetThinking !== currentThinkingAfter &&
			typeof pi?.setThinkingLevel === "function"
		) {
			try {
				pi.setThinkingLevel(targetThinking);
				switched = true;
			} catch (error) {
				record("model", error, { phase: "sync-enter-thinking" });
			}
		}
		if (!switched && !hadSaved) {
			savedBySession.delete(key);
		}
		return { switched, model: targetModel, thinkingLevel: targetThinking };
	}

	function clear(ownerSession, ownerCtx = null) {
		const key = sessionKey(ownerSession, ownerCtx);
		if (key) savedBySession.delete(key);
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
		? `${basePromptCacheKey ?? sessionId}:async:${resolvedModel.provider ?? "default"}:${resolvedModel.id}`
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
 * Register a background companion job in ownerSession.asyncJobManager so omp's
 * owner-wake / isRunActive lifecycle observes Herdchestra workers immediately
 * without waiting for async sub-session bootstrap or duplicating completion
 * deliveries (StewardStation delivers settled worker reports).
 */
export function registerWorkerJob({ ownerSession, scopeId, role = "qa", onCancel = null } = {}) {
	const noop = { jobId: null, release: () => {} };
	const asyncJobs = safeRead(ownerSession, "asyncJobManager");
	if (typeof asyncJobs?.register !== "function") return noop;

	const spec = roleSpec(isValidRole(role) ? role : "qa");
	const roleLabel = spec.label;
	const ownerAgentId =
		callZero(ownerSession, "getAgentId") ??
		safeRead(safeRead(ownerSession, "agent"), "id") ??
		"Main";

	try {
		let resolveJob;
		let finished = false;
		let registeredJobId = null;
		const jobDone = new Promise((resolve) => {
			resolveJob = resolve;
		});
		const ack = (id) => {
			if (id === null || id === undefined) return;
			try {
				asyncJobs.acknowledgeDeliveries?.([id]);
			} catch {
				// Ignore if manager already disposed.
			}
		};

		registeredJobId = asyncJobs.register(
			"task",
			`${roleLabel} ${scopeId}`,
			async ({ jobId: callbackJobId, signal } = {}) => {
				const effectiveId = callbackJobId ?? registeredJobId ?? scopeId;
				if (signal && typeof onCancel === "function") {
					const handleAbort = () => {
						if (finished) return;
						finished = true;
						ack(effectiveId);
						try {
							onCancel(signal.reason);
						} catch (error) {
							record(spec.role, error, { scopeId, phase: "async-job-cancel" });
						}
						resolveJob?.();
					};
					if (signal.aborted) {
						handleAbort();
						return "";
					}
					signal.addEventListener("abort", handleAbort, { once: true });
					try {
						await jobDone;
					} finally {
						signal.removeEventListener?.("abort", handleAbort);
					}
					return "";
				}
				await jobDone;
				return "";
			},
			{
				id: scopeId,
				ownerId: ownerAgentId,
				agentId: scopeId,
				admitted: true,
			},
		);

		const release = () => {
			if (finished) return;
			finished = true;
			ack(registeredJobId ?? scopeId);
			resolveJob?.();
		};
		return { jobId: registeredJobId, release };
	} catch (error) {
		record(spec.role, error, { scopeId, phase: "async-job-register" });
		return noop;
	}
}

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
	hasCompanionJob = false,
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

	const selection = resolveModelSelection({
		ownerSession,
		ownerCtx,
		modelSpec: workerModel ?? qaModel,
		thinkingLevel: workerThinking ?? qaThinking,
		mode: "async",
	});

	const derived = deriveSubSessionConfig({
		ownerSession,
		childSessionManager,
		scopeId,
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

	const qaPrefix = selection.heterogeneous ? null : stewardToolPrefix(ownerSession);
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

	// Fallback companion job registration when createQaSubSession is invoked
	// directly without engine.launchQa having pre-registered one.
	const companionJob = hasCompanionJob
		? { jobId: null, release: () => {} }
		: registerWorkerJob({ ownerSession, scopeId, role: workerRole });
	const releaseJob = companionJob.release;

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
		runWithoutUserAbortCapture(session, () => session.abort?.({ reason: "Stopped by parent agent" }));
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
