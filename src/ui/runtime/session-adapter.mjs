// Read/write adapter over the official omp session. Every host accessor is
// guarded: the web surface is optional, and a missing capability must degrade
// to null instead of rejecting into the extension host.
import { isSubagentSession } from "../../shared/session-kind.mjs";
import { agentDirectory } from "../../project-config.mjs";
import { availableEffortLevels } from "./effort-levels.mjs";
import { availableModels, resolveAvailableModel } from "./model-catalog.mjs";
import { deriveContextUsage } from "../domain/context-usage.mjs";

function safe(fn, fallback = undefined) {
	try {
		const value = fn();
		return value === undefined ? fallback : value;
	} catch {
		return fallback;
	}
}

function positiveNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function createSessionAdapter({ ctx, pi } = {}) {
	const sessionManager = ctx?.sessionManager;
	return {
		agentDirectory: () => agentDirectory(pi),
		discoverAgents: cwd => pi?.pi?.discoverAgents?.(cwd),
		sessionInfo() {
			return {
				id: safe(() => sessionManager?.getSessionId(), null),
				file: safe(() => sessionManager?.getSessionFile(), null),
				title: safe(() => sessionManager?.getSessionName(), null),
				cwd: safe(() => sessionManager?.getCwd(), ctx?.cwd ?? null),
			};
		},
		branch() {
			return safe(() => sessionManager?.getBranch(), []);
		},
		entries() {
			return safe(() => sessionManager?.getEntries(), []);
		},
		usage() {
			return safe(() => sessionManager?.getUsageStatistics(), {});
		},
		models() {
			return availableModels(ctx);
		},
		currentModel() {
			const raw = safe(() => ctx?.models?.current?.() ?? ctx?.model, null);
			if (!raw) return null;
			if (typeof raw === "string") {
				const [provider, ...rest] = raw.split("/");
				return { provider, id: rest.join("/") || provider };
			}
			if (typeof raw !== "object") return null;
			const source = raw.id ?? raw.modelId ?? raw.model ?? raw.name ?? null;
			if (typeof source !== "string" || !source) return null;
			const declared = raw.provider ?? raw.providerId ?? null;
			if (typeof declared === "string" && declared) {
				// OMP model IDs can contain slashes, including the provider's own name.
				return { provider: declared, id: source };
			}
			const [embeddedProvider, ...rest] = source.split("/");
			return {
				provider: rest.length ? embeddedProvider : "",
				id: rest.length ? rest.join("/") : source,
			};
		},
		contextUsage() {
			const reported = safe(() => ctx?.getContextUsage?.(), null) ?? {};
			const model = safe(() => ctx?.models?.current?.(), null);
			// The host resolves the window; the estimate can be missing it and a
			// missing denominator would erase the percentage entirely.
			const window =
				positiveNumber(reported.contextWindow) ||
				positiveNumber(model?.contextWindow) ||
				positiveNumber(model?.limits?.contextWindow);
			// The provider's own record of the last request beats the mirror's
			// estimate: on a long session the estimate drops the message part and
			// reports single digits while the terminal footer reports the truth.
			const derived = deriveContextUsage(safe(() => sessionManager?.getBranch?.(), []) ?? [], window);
			if (derived) return { ...reported, ...derived };
			return Object.keys(reported).length > 0 ? reported : null;
		},
		modes() {
			return safe(() => ctx?.sessionModes?.getState?.(), null);
		},
		thinkingLevel() {
			return safe(() => pi?.getThinkingLevel?.(), null);
		},
		thinkingLevels() {
			return availableEffortLevels(ctx, pi) ?? [];
		},
		async listProjectSessions(cwd) {
			try {
				const module = pi?.pi?.SessionManager ? pi.pi : await import("@oh-my-pi/pi-coding-agent");
				const sessions = await module.SessionManager.list(
					cwd ?? this.sessionInfo().cwd,
					safe(() => sessionManager?.getSessionDir?.()) || undefined,
				);
				return sessions
					.filter((session) => !isSubagentSession(session))
					.map((session) => ({
						id: session.id,
						title: session.title ?? null,
						path: session.path,
						modified: session.modified instanceof Date ? session.modified.toISOString() : session.modified,
						messageCount: session.messageCount ?? 0,
					}));
			} catch {
				return [];
			}
		},
		async setModel(provider, modelId) {
			const model = resolveAvailableModel(ctx, provider, modelId);
			if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
			return pi.setModel(model);
		},
		async setThinking(level) {
			return safe(() => pi?.setThinkingLevel?.(level));
		},
		async setMode(payload) {
			return safe(() => ctx?.sessionModes?.set?.(payload));
		},
		abort() {
			return safe(() => ctx?.abort?.());
		},
		resolvePlanReview(reviewId, choice, input) {
			return safe(() => ctx?.resolvePlanReview?.(reviewId, choice, input));
		},
	};
}
