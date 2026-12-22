// Core engine composition root: wires StewardStation, WorkerStation, tools,
// and official TaskTool subagent station hydration without importing any host module.

import { normalizeRole } from "./domain/roles.mjs";
import { preloadPrompts } from "./prompts.mjs";
import { isSubagentContext } from "./domain/tool-policy.mjs";
import { StewardStation } from "./station/steward-station.mjs";
import { WorkerStation } from "./station/worker-station.mjs";
import { createTools } from "./tools/catalog.mjs";

const DEFAULT_KEY = Symbol("default-session");

function createSharedWorkerStore() {
	return {
		workers: new Map(),
		flights: new Map(),
	};
}

function agentIdOf(host, ctx) {
	try {
		const fromHost = host?.session?.agentIdOf?.(ctx);
		if (typeof fromHost === "string" && fromHost !== "") return fromHost;
	} catch {
		// Fallback to direct context inspection.
	}
	const id = ctx?.agent?.id ?? ctx?.agentId;
	return typeof id === "string" && id !== "" ? id : null;
}

function sessionKeyOf(host, ctx) {
	try {
		const key = host?.session?.sessionKeyOf?.(ctx);
		if (key !== null && key !== undefined) return key;
	} catch {
		// Fall through to sessionManager identity.
	}
	return ctx?.sessionManager ?? ctx ?? DEFAULT_KEY;
}

export function createEngine({
	host = {},
	tickets = {},
	env = process.env,
} = {}) {
	const shared = host?.sharedWorkers?.() ?? createSharedWorkerStore();
	const stewards = new Map();

	const getOrCreateSteward = (ctx) => {
		const key = sessionKeyOf(host, ctx);
		let station = stewards.get(key);
		if (station) return station;

		let restoredState = null;
		try {
			restoredState = host?.session?.readPersistedState?.(ctx) ?? null;
		} catch (error) {
			host?.report?.record?.("restore", error);
		}

		station = new StewardStation({
			host,
			tickets,
			env,
			restoredState,
			onPersist: (snapshot) => host?.session?.persistState?.(ctx, snapshot),
		});
		stewards.set(key, station);
		return station;
	};

	const workerForContext = (ctx) => {
		const id = agentIdOf(host, ctx);
		if (!id) return null;
		return shared.workers.get(id) ?? null;
	};

	const stationFor = (ctx) => {
		const worker = workerForContext(ctx);
		if (worker) return worker;
		if (isSubagentContext(ctx)) return null;
		return getOrCreateSteward(ctx);
	};

	const peekStation = (ctx) => {
		const worker = workerForContext(ctx);
		if (worker) return worker;
		if (isSubagentContext(ctx)) return null;
		const key = sessionKeyOf(host, ctx);
		return stewards.get(key) ?? null;
	};

	const hasStation = (ctx) => peekStation(ctx) !== null;

	const resetSession = (ctx) => {
		if (isSubagentContext(ctx)) return;
		const key = sessionKeyOf(host, ctx);
		const existing = stewards.get(key);
		if (existing) {
			existing.onUserAbort(ctx, { reason: "session reset" });
			stewards.delete(key);
		}
	};

	const userAbort = (ctx, evidence = null) => {
		const current = peekStation(ctx);
		if (!current) return null;
		return current.onUserAbort(ctx, evidence);
	};

	const isReadOnlySubagent = (ctx) => {
		const current = peekStation(ctx);
		if (!current || current.role() === "worker") return false;
		return current.isReadOnlySubagent(ctx);
	};

	const registerWorker = (scopeId, workerStation) => {
		shared.workers.set(scopeId, workerStation);
		return workerStation;
	};

	const hydrateWorker = (scopeId, {
		workerRole = "qa",
		prefixPointer = null,
		birthReceipt = "",
		parentCapKeys = [],
		chinese = "on",
		replace = false,
		budgetPort = null,
	} = {}) => {
		if (typeof scopeId !== "string" || scopeId.trim() === "") return null;
		const existing = shared.workers.get(scopeId);
		if (existing && !replace) return existing;
		const workerStation = new WorkerStation({
			scopeId,
			workerRole: normalizeRole(workerRole),
			prefixPointer,
			birthReceipt,
			parentCapKeys,
			host,
			chinese,
			materializePrefix: host?.prefix?.materialize ?? null,
			budgetPort,
		});
		shared.workers.set(scopeId, workerStation);
		return workerStation;
	};

	const unregisterWorker = (scopeId) => {
		shared.workers.delete(scopeId);
		shared.flights.delete(scopeId);
	};

	const resolvePrefix = (scopeId, pointer) => {
		const flight = shared.flights.get(scopeId);
		if (!flight || flight.deferred.settled) return false;
		flight.deferred.resolve(pointer);
		return true;
	};

	const rejectPrefix = (scopeId, error) => {
		const flight = shared.flights.get(scopeId);
		if (!flight || flight.deferred.settled) return false;
		flight.deferred.reject(error);
		return true;
	};

	const stewardForSessionFile = (sessionFile) => {
		if (typeof sessionFile !== "string" || sessionFile === "") return null;
		for (const [key, station] of stewards) {
			try {
				const file = key?.getSessionFile?.() ?? key?.sessionManager?.getSessionFile?.();
				if (typeof file === "string" && file === sessionFile) return station;
			} catch {
				// Ignore manager shape differences.
			}
		}
		if (stewards.size === 1) return [...stewards.values()][0];
		return null;
	};

	const tools = createTools({
		stationFor,
		blogFor: typeof host?.blog?.forCtx === "function" ? host.blog.forCtx : null,
		beatFor: typeof host?.tools?.beatFor === "function" ? host.tools.beatFor : null,
	});

	return Object.freeze({
		station: stationFor,
		peekStation,
		hasStation,
		resetSession,
		userAbort,
		isReadOnlySubagent,
		registerWorker,
		unregisterWorker,
		hydrateWorker,
		resolvePrefix,
		rejectPrefix,
		stewardForSessionFile,
		tools,
		text: Object.freeze({
			preload: () => preloadPrompts(),
		}),
	});
}
