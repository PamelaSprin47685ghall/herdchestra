// Process-wide shared registry across parent and child activateHerd() closures.
// Each spawned OMP subagent loads a fresh extension closure; this global Symbol
// slot lets parent and child share session capture, file->parent bindings,
// wire-prefix frames, and the default shared-ledger registry.

import { createTreeRegistry } from "./shared-ledger.mjs";

const REGISTRY_KEY = Symbol.for("herdchestra.v10.process-registry");

export function getProcessRegistry() {
	let registry = globalThis[REGISTRY_KEY];
	if (!registry) {
		registry = {
			sessions: new WeakMap(),
			sessionsByFile: new Map(),
			trees: createTreeRegistry(),
			wireParentFrames: new WeakMap(),
			wireChildFrames: new WeakMap(),
			repoRulesByManager: new WeakMap(),
			broadcastListeners: new Set(),
		};
		Object.defineProperty(globalThis, REGISTRY_KEY, {
			value: registry,
			enumerable: false,
			configurable: true,
		});
	}
	if (!registry.repoRulesByManager) registry.repoRulesByManager = new WeakMap();
	if (!registry.broadcastListeners) registry.broadcastListeners = new Set();
	return registry;
}

export function parentSessionFileOf(manager) {
	try {
		const raw = manager?.getHeader?.()?.parentSession;
		if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
	} catch {
		// Ignore malformed headers.
	}
	return null;
}

export function sessionFileOf(manager) {
	try {
		const raw = manager?.getSessionFile?.();
		if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
	} catch {
		// Ignore unavailable file path.
	}
	return null;
}

export function isSubagentContext(ctx, session = null) {
	const a = session?.agent ?? ctx?.agent;
	const m = session?.sessionManager ?? ctx?.sessionManager;
	return Boolean(
		ctx?.agent?.kind === "sub" ||
		ctx?.agent?.kind === "subagent" ||
		a?.kind === "sub" ||
		a?.kind === "subagent" ||
		ctx?.agent?.parentId ||
		a?.parentId ||
		(typeof ctx?.agent?.depth === "number" && ctx.agent.depth > 0) ||
		(typeof a?.depth === "number" && a.depth > 0) ||
		Boolean(parentSessionFileOf(m)) ||
		Boolean(ctx?.parentSessionManager),
	);
}
