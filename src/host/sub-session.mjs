// Host sub-session helpers: sole-wait loop stop guard, /herd model resolution,
// and AgentProgress telemetry formatters.
// Async subagent creation & lifecycle are delegated to official omp TaskTool.

import { parseModelSpec } from "../core/domain/features.mjs";
import { safeRead } from "./adapter.mjs";
import { record } from "./diagnostics.mjs";

const TERMINAL_RESULT = Symbol.for("pi-agent-core.terminal-tool-result");
const BREAK_STOP_SLOT = Symbol.for("herdchestra.break-stop.v1");
const ownerUIContexts = new WeakMap();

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
 * Resolve a subscope's model & thinking level from user-configured spec
 * (`inherit`, `smol[:thinking]`, `@role[:thinking]`, `pi/role[:thinking]`, or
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
	env = process.env,
	recordFallback = true,
} = {}) {
	const ownerModel = ownerModelOverride ?? readCurrentModel(ownerSession, ownerCtx);
	const rawSpec = modelSpec ?? "@task";
	const parsed = parseModelSpec(typeof rawSpec === "string" ? rawSpec : "@task");
	const requestedThinking =
		isNonEmptyString(thinkingLevel)
			? thinkingLevel.trim().toLowerCase()
			: parsed.ok
				? parsed.thinking
				: null;

	// Default subscope routing: always resolve omp's `task` role model (falling back
	// to the owner model when no `task` role model is configured).
	if (!parsed.ok || parsed.kind === "inherit" || (parsed.kind === "role" && parsed.roleAlias === "task")) {
		const taskRole = resolveOmpRoleModel({ ownerSession, ownerCtx, roleName: "task", env });
		const resolved = isModelObject(taskRole.model) ? taskRole.model : ownerModel;
		const effectiveThinking = requestedThinking ?? taskRole.thinkingLevel ?? null;
		return {
			model: resolved,
			thinkingLevel: effectiveThinking,
			heterogeneous: !sameModelIdentity(ownerModel, resolved),
			fallback: !parsed.ok,
			spec: "@task",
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
			record("model", `Model "${parsed.normalized}" could not be resolved; falling back to owner model.`);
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
	if (result.feature !== "model" || (result.kind !== "set" && result.kind !== "show")) {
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
		env,
		recordFallback: false,
	});
	if (selection.fallback) {
		return {
			message: `${result.message}（未找到该模型配置，将回退使用主会话模型；请检查 provider/model 名称或可用模型）`,
			level: "warning",
		};
	}
	const resolvedLabel = modelLabelOf(selection.model);
	if (!resolvedLabel) return { message: result.message, level: "info" };
	const target = selection.thinkingLevel ? `${resolvedLabel}:${selection.thinkingLevel}` : resolvedLabel;
	return { message: `${result.message} → ${target}`, level: "info" };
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

// Count the whole assistant turn, not the order in which tools finish.
function isSoleWaitToolCall({ assistantMessage, toolCall }) {
	if (toolCall?.name !== "wait" || !isNonEmptyString(toolCall.id)) return false;
	if (!Array.isArray(assistantMessage?.content)) return false;
	let found = false;
	for (const part of assistantMessage.content) {
		if (part?.type !== "toolCall") continue;
		if (found || part.name !== "wait" || part.id !== toolCall.id) return false;
		found = true;
	}
	return found;
}

export function stopAfterBreak(agent, session = null, station = null) {
	if (typeof agent?.abort !== "function") return () => {};
	const existing = agent[BREAK_STOP_SLOT];
	if (existing) {
		existing.session = session;
		existing.station = station;
		return existing.remove;
	}
	const original = agent.afterToolCall;
	const binding = { session, station, remove: null };

	const hook = function afterToolCall(ctx, signal) {
		const after = original?.call(this, ctx, signal);
		const finish = (override) => {
			const details = override?.details ?? ctx?.result?.details;
			const isError = override?.isError ?? ctx?.isError ?? ctx?.result?.isError;
			if (agent.isAborting || signal?.aborted || isError) return override;
			if (details?.stopLoop === true) {
				if (details.result?.delivered === true) clearSessionQueues(binding.session, agent);
				agent.abort(TERMINAL_RESULT);
			} else if (
				details?.noOp === true && details.tool === "wait" && isSoleWaitToolCall(ctx) &&
				!binding.station?.isTurnTerminated?.() && !agent.hasQueuedMessages?.()
			) {
				// Terminal tool results skip session_stop. Reconcile on agent_end;
				// never clear pending input or cancel the owner's background work.
				binding.station?.noteSoleWait?.();
				agent.abort(TERMINAL_RESULT);
			}
			return override;
		};
		return typeof after?.then === "function" ? after.then(finish) : finish(after);
	};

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
