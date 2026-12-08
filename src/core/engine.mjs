// Core engine composition root: wires StewardStation, WorkerStation, tools,
// lazy prefix handoff barriers, and fire-and-forget ticket boundaries without
// importing any host module.

import { preloadPrompts } from "./prompts.mjs";
import { StewardStation } from "./station/steward-station.mjs";
import { WorkerStation } from "./station/worker-station.mjs";
import { spawnQaTicket } from "./tickets/spawn-qa-ticket.mjs";
import { createTools } from "./tools/catalog.mjs";

const DEFAULT_KEY = Symbol("default-session");

function createDeferred() {
	let resolve;
	let reject;
	let settled = false;
	const promise = new Promise((res, rej) => {
		resolve = (value) => {
			if (settled) return;
			settled = true;
			res(value);
		};
		reject = (error) => {
			if (settled) return;
			settled = true;
			rej(error);
		};
	});
	// Guard against unhandledRejection if rejected before a consumer attaches.
	promise.catch(() => {});
	return {
		promise,
		resolve,
		reject,
		get settled() {
			return settled;
		},
	};
}

function createSharedWorkerStore() {
	return {
		// scopeId -> WorkerStation (cross-instance for spawned sub-sessions)
		workers: new Map(),
		// scopeId -> { deferred, abortController, ownerStation }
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

export function createEngine({ host = {}, tickets = {}, env = process.env } = {}) {
	const shared = host?.sharedWorkers?.() ?? createSharedWorkerStore();
	const stewards = new Map();

	const detachTicket = (domain, run) => {
		try {
			const pending = run();
			if (pending && typeof pending.catch === "function") {
				pending.catch((error) => host?.report?.record?.(domain, error));
			}
			return pending;
		} catch (error) {
			host?.report?.record?.(domain, error);
			return undefined;
		}
	};

	const scheduleWake = ({ ctx, station }) => {
		queueMicrotask(() => {
			if (!station.flight?.wakePending) return;
			const report = station.peekReadyReportText();
			if (!report || !tickets?.canSteer || typeof tickets?.steer !== "function") {
				station.resumeDispatchFromWake();
				return;
			}
			const accepted = tickets.steer(report, ctx);
			if (accepted !== false) {
				station.drainReadyReports();
			} else {
				station.resumeDispatchFromWake();
			}
		});
	};

	const launchQa = (station, launchSpec, ownerCtx) => {
		const { scopeId, task, birthReceipt, parentCapKeys } = launchSpec;
		const deferred = createDeferred();
		const abortController = new AbortController();
		shared.flights.set(scopeId, { deferred, abortController, ownerStation: station });

		const ports = {
			createSubSession: async ({ prefixPointer, abortSignal }) => {
				const workerStation = new WorkerStation({
					scopeId,
					prefixPointer,
					parentCapKeys,
					host,
					chinese: station.features?.chinese ?? "on",
					materializePrefix: host?.prefix?.materialize ?? null,
				});
				shared.workers.set(scopeId, workerStation);
				if (typeof tickets?.createQaSubSession !== "function") {
					return { ok: false, reason: "createQaSubSession ticket unavailable" };
				}
				const created = await tickets.createQaSubSession({
					scopeId,
					task,
					birthReceipt,
					parentCapKeys,
					prefixPointer,
					workerStation,
					ownerCtx,
					abortSignal,
				});
				if (!created || created.ok !== true) {
					shared.workers.delete(scopeId);
					return created ?? { ok: false, reason: "sub-session creation failed" };
				}
				return { ok: true, session: created.session, workerStation };
			},
			deliverReport: (id, outcome) => {
				station.settleQaResult(id, outcome, ownerCtx);
			},
			abortSubSession: (session) => tickets?.abortSubSession?.(session),
			disposeSubSession: async (session) => {
				try {
					await tickets?.disposeSubSession?.(session);
				} finally {
					shared.workers.delete(scopeId);
					shared.flights.delete(scopeId);
				}
			},
			report: host?.report?.record ?? null,
		};

		return detachTicket("qa", () =>
			spawnQaTicket(
				{
					scopeId,
					task,
					birthReceipt,
					parentCapKeys,
					prefixReady: deferred.promise,
					abortSignal: abortController.signal,
				},
				ports,
			).finally(() => {
				shared.workers.delete(scopeId);
				shared.flights.delete(scopeId);
			}),
		);
	};

	const resolvePrefixCaptures = (captures) => {
		for (const { scopeId, pointer } of captures) {
			const flight = shared.flights.get(scopeId);
			flight?.deferred?.resolve(pointer);
		}
	};

	const abortWorkers = (abortedIds, reason) => {
		const error = new Error(reason || "aborted by user");
		error.code = "USER_ABORT";
		for (const scopeId of abortedIds) {
			const worker = shared.workers.get(scopeId);
			worker?.markAborted?.();
			const flight = shared.flights.get(scopeId);
			if (flight) {
				flight.deferred.reject(error);
				flight.abortController.abort(error);
			}
		}
	};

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
			onLaunchQa: (launchSpec, ownerCtx) => launchQa(station, launchSpec, ownerCtx),
			onPrefixCaptured: resolvePrefixCaptures,
			onWakeSteward: scheduleWake,
			onAbortWorkers: abortWorkers,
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

	const stationFor = (ctx) => workerForContext(ctx) ?? getOrCreateSteward(ctx);

	const peekStation = (ctx) => {
		const worker = workerForContext(ctx);
		if (worker) return worker;
		const key = sessionKeyOf(host, ctx);
		return stewards.get(key) ?? null;
	};

	const hasStation = (ctx) => peekStation(ctx) !== null;

	const resetSession = (ctx) => {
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
		if (current.role() === "worker") {
			const flight = shared.flights.get(current.scopeId());
			return flight?.ownerStation?.onUserAbort(ctx, evidence) ?? null;
		}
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

	const tools = createTools({ stationFor });

	return Object.freeze({
		station: stationFor,
		peekStation,
		hasStation,
		resetSession,
		userAbort,
		isReadOnlySubagent,
		registerWorker,
		unregisterWorker,
		resolvePrefix,
		rejectPrefix,
		tools,
		text: Object.freeze({
			preload: () => preloadPrompts(),
		}),
	});
}
