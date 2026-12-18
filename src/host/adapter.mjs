// Host shape adapter: the single module that reads omp context/session fields.

import { sessionFor, sessionMatchesContext } from "./capture.mjs";

const WRITE_TOOL_NAMES = new Set([
	"write",
	"edit",
	"apply_patch",
	"ast_edit",
	"bash",
	"eval",
	"python",
	"manage_skill",
	"memory_edit",
]);

function isObject(value) {
	return value !== null && (typeof value === "object" || typeof value === "function");
}

export function safeRead(target, key) {
	if (!isObject(target)) return undefined;
	try {
		return target[key];
	} catch {
		return undefined;
	}
}

function agentState(target) {
	return safeRead(safeRead(target, "agent"), "state");
}

export function sessionOf(ctx) {
	try {
		const session = sessionFor(ctx);
		if (sessionMatchesContext(session, ctx)) return session;
	} catch {
		// Fall through to ctx.session.
	}
	const explicit = safeRead(ctx, "session");
	return sessionMatchesContext(explicit, ctx) ? explicit : null;
}

export function managerOf(ctx) {
	return safeRead(ctx, "sessionManager") ?? safeRead(sessionOf(ctx), "sessionManager") ?? null;
}

export function agentIdOf(ctx) {
	const direct = safeRead(safeRead(ctx, "agent"), "id") ?? safeRead(ctx, "agentId");
	if (typeof direct === "string" && direct !== "") return direct;
	const session = sessionOf(ctx);
	try {
		const fromMethod = session?.getAgentId?.();
		if (typeof fromMethod === "string" && fromMethod !== "") return fromMethod;
	} catch {
		// Ignore host getter error.
	}
	const fallback = safeRead(safeRead(session, "agent"), "id");
	return typeof fallback === "string" && fallback !== "" ? fallback : null;
}

export function sessionKeyOf(ctx) {
	return managerOf(ctx) ?? sessionOf(ctx) ?? ctx ?? null;
}

export function modelOf(ctx) {
	const session = sessionOf(ctx);
	return (
		safeRead(session, "model") ??
		safeRead(agentState(session), "model") ??
		safeRead(ctx, "model") ??
		null
	);
}

export function thinkingOf(ctx) {
	const session = sessionOf(ctx);
	const level =
		safeRead(session, "thinkingLevel") ??
		safeRead(agentState(session), "thinkingLevel") ??
		safeRead(ctx, "thinkingLevel") ??
		safeRead(ctx, "thinking");
	return typeof level === "string" && level !== "" ? level : null;
}

export function settingsFor(ctx) {
	const session = sessionOf(ctx);
	return (
		safeRead(safeRead(session, "extensionRunner"), "sessionSettings") ??
		safeRead(session, "settings") ??
		safeRead(ctx, "settings") ??
		null
	);
}

export function messagesOf(ctx) {
	const messages = safeRead(agentState(sessionOf(ctx)), "messages");
	return Array.isArray(messages) ? messages : null;
}

function positiveNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function contextUsageOf(ctx) {
	try {
		const usage = safeRead(ctx, "getContextUsage")?.call?.(ctx);
		if (usage && typeof usage === "object") return usage;
	} catch {
		// Fall through to model window below.
	}
	try {
		const usage = safeRead(sessionOf(ctx), "getContextUsage")?.call?.(sessionOf(ctx));
		if (usage && typeof usage === "object") return usage;
	} catch {
		// Ignore: model window is the fallback below.
	}
	return null;
}

export function contextWindowOf(ctx) {
	const usageWindow = positiveNumber(contextUsageOf(ctx)?.contextWindow);
	if (usageWindow > 0) return usageWindow;
	const model = modelOf(ctx);
	return (
		positiveNumber(safeRead(model, "contextWindow")) ||
		positiveNumber(safeRead(safeRead(model, "limits"), "contextWindow")) ||
		0
	);
}

export function usageTokensOf(ctx) {
	const usage = contextUsageOf(ctx);
	if (!usage || typeof usage !== "object") return 0;
	const total = positiveNumber(usage.tokens) || positiveNumber(usage.totalTokens);
	if (total > 0) return total;
	const prompt =
		positiveNumber(usage.input) +
		positiveNumber(usage.cacheRead ?? usage.cache_read) +
		positiveNumber(usage.cacheWrite ?? usage.cache_write);
	const reply = positiveNumber(usage.output);
	return prompt + reply;
}

export function cwdOf(ctx) {
	try {
		const fromManager = managerOf(ctx)?.getCwd?.();
		if (typeof fromManager === "string" && fromManager !== "") return fromManager;
	} catch {
		// Fall through to session/ctx cwd.
	}
	const session = sessionOf(ctx);
	const cwd = safeRead(session, "cwd") ?? safeRead(agentState(session), "cwd") ?? safeRead(ctx, "cwd");
	return typeof cwd === "string" && cwd !== "" ? cwd : null;
}

export function jsonSchemaOf(tool) {
	let parameters = safeRead(tool, "parameters");
	if (typeof parameters === "function") {
		if (typeof parameters.toJsonSchema !== "function") return null;
		try {
			parameters = parameters.toJsonSchema({
				target: "draft-2020-12",
				fallback: (value) => value.base,
			});
		} catch {
			return null;
		}
	}
	if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return null;
	return parameters;
}

export function isReadOnlySubagent(ctx) {
	const agent = safeRead(ctx, "agent");
	const isSub =
		agent?.kind === "sub" ||
		agent?.kind === "subagent" ||
		(typeof agent?.depth === "number" && agent.depth > 0);
	if (!isSub) return false;
	try {
		const branch = managerOf(ctx)?.getBranch?.();
		if (Array.isArray(branch)) {
			const init = branch.find((entry) => entry?.type === "session_init");
			if (Array.isArray(init?.tools)) {
				return !init.tools.some((name) => WRITE_TOOL_NAMES.has(name));
			}
		}
	} catch {
		// Ignore branch read failure.
	}
	const tools = safeRead(agentState(sessionOf(ctx)), "tools");
	if (Array.isArray(tools) && tools.length > 0) {
		return !tools.some((tool) => WRITE_TOOL_NAMES.has(tool?.name));
	}
	return false;
}
