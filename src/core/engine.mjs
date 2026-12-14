// Core engine composition root: wires StewardStation, WorkerStation, tools,
// lazy prefix handoff barriers, short-window wake coalescing, and fire-and-forget
// ticket boundaries without importing any host module.

import { normalizeRole } from "./domain/roles.mjs";
import { preloadPrompts } from "./prompts.mjs";
import { StewardStation } from "./station/steward-station.mjs";
import { WorkerStation } from "./station/worker-station.mjs";
import { spawnQaTicket } from "./tickets/spawn-qa-ticket.mjs";
import { createTools } from "./tools/catalog.mjs";

const DEFAULT_KEY = Symbol("default-session");
export const DEFAULT_WAKE_COALESCE_MS = 2000;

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

export function createEngine({
	host = {},
	tickets = {},
	env = process.env,
	wakeCoalesceMs = DEFAULT_WAKE_COALESCE_MS,
} = {}) {
	const shared = host?.sharedWorkers?.() ?? createSharedWorkerStore();
	const stewards = new Map();
	const wakeTimers = new Map();
	const pendingJobReleases = new Map();
	const coalesceWindowMs =
		typeof wakeCoalesceMs === "number" && Number.isFinite(wakeCoalesceMs) && wakeCoalesceMs > 0
			? Math.floor(wakeCoalesceMs)
			: 0;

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

	const queuePendingJobRelease = (station, release) => {
		if (typeof release !== "function") return;
		let bucket = pendingJobReleases.get(station);
		if (!bucket) {
			bucket = new Set();
			pendingJobReleases.set(station, bucket);
		}
		bucket.add(release);
	};

	const flushPendingJobReleases = (station) => {
		const bucket = pendingJobReleases.get(station);
		if (!bucket || bucket.size === 0) return;
		pendingJobReleases.delete(station);
		for (const release of bucket) {
			try {
				release();
			} catch (error) {
				host?.report?.record?.("qa", error);
			}
		}
	};

	const cancelWake = (station) => {
		const pending = wakeTimers.get(station);
		if (!pending) return;
		clearTimeout(pending.timer);
		wakeTimers.delete(station);
	};

	const deliverWakeNow = (station, ctx) => {
		cancelWake(station);
		if (station.flight?.phase !== "parked" || !station.flight?.wakePending) {
			flushPendingJobReleases(station);
			return;
		}
		const report = station.peekReadyReportText();
		if (!report || !tickets?.canSteer || typeof tickets?.steer !== "function") {
			station.resumeDispatchFromWake();
			flushPendingJobReleases(station);
			return;
		}
		const wakeToken = station.beginWakeDelivery();
		let steerResult;
		try {
			steerResult = tickets.steer(report, ctx);
		} catch (error) {
			station.endWakeDelivery(wakeToken);
			station.resumeDispatchFromWake();
			flushPendingJobReleases(station);
			host?.report?.record?.("tickets", error);
			return;
		}
		if (steerResult !== false) {
			station.drainReadyReports();
			Promise.resolve(steerResult)
				.catch((error) => host?.report?.record?.("tickets", error))
				.finally(() => {
					station.endWakeDelivery(wakeToken);
					const stillWaking =
						station.wakeInFlight > 0 ||
						station.flight?.wakePending === true ||
						wakeTimers.has(station);
					if (!stillWaking) flushPendingJobReleases(station);
				});
		} else {
			station.endWakeDelivery(wakeToken);
			station.resumeDispatchFromWake();
			flushPendingJobReleases(station);
		}
	};

	const scheduleWake = ({ ctx, station, runningCount = 0 }) => {
		cancelWake(station);
		const remaining = Number.isInteger(runningCount) ? runningCount : station.workSummary().runningCount;
		if (remaining <= 0 || coalesceWindowMs <= 0) {
			queueMicrotask(() => deliverWakeNow(station, ctx));
			return;
		}
		const timer = setTimeout(() => {
			deliverWakeNow(station, ctx);
		}, coalesceWindowMs);
		timer.unref?.();
		wakeTimers.set(station, { timer, ctx });
	};

	const flushWake = ({ ctx, station }) => {
		const pending = wakeTimers.get(station);
		if (!pending) return;
		const targetCtx = ctx ?? pending.ctx;
		cancelWake(station);
		queueMicrotask(() => deliverWakeNow(station, targetCtx));
	};

	const cancelSingleWorker = (station, scopeId, ownerCtx, reason) => {
		const message =
			typeof reason === "string" && reason.trim() !== ""
				? reason.trim()
				: reason instanceof Error && reason.message
					? reason.message
					: "Cancelled by user.";
		const error = new Error(message);
		error.code = "USER_ABORT";
		const worker = shared.workers.get(scopeId);
		worker?.markAborted?.();
		const flight = shared.flights.get(scopeId);
		if (flight) {
			flight.deferred.reject(error);
			flight.abortController.abort(error);
		}
		station.settleQaResult(scopeId, { report: "", failed: true, reason: message }, ownerCtx);
		try {
			flight?.jobHandle?.release?.();
		} catch (releaseError) {
			host?.report?.record?.("qa", releaseError);
		}
	};

	const launchQa = (station, launchSpec, ownerCtx) => {
		const {
			scopeId,
			role = "qa",
			task,
			birthReceipt,
			parentCapKeys,
			workerModel = launchSpec.qaModel ?? "inherit",
			workerThinking = launchSpec.qaThinking ?? null,
		} = launchSpec;
		const workerRole = normalizeRole(role);
		const deferred = createDeferred();
		const abortController = new AbortController();
		const flightRecord = { deferred, abortController, ownerStation: station, jobHandle: null };
		shared.flights.set(scopeId, flightRecord);
		let jobHandle = null;
		if (typeof tickets?.registerWorkerJob === "function") {
			try {
				jobHandle = tickets.registerWorkerJob({
					scopeId,
					role: workerRole,
					ownerCtx,
					onCancel: (reason) => cancelSingleWorker(station, scopeId, ownerCtx, reason),
				});
			} catch (error) {
				host?.report?.record?.(workerRole, error);
				jobHandle = null;
			}
		}
		flightRecord.jobHandle = jobHandle;
		const hasCompanionJob = Boolean(jobHandle && jobHandle.jobId !== null && jobHandle.jobId !== undefined);

		const ports = {
			createSubSession: async ({ prefixPointer, abortSignal }) => {
				const workerStation = new WorkerStation({
					scopeId,
					workerRole,
					prefixPointer,
					birthReceipt,
					parentCapKeys,
					host,
					chinese: station.features?.chinese ?? "on",
					materializePrefix: host?.prefix?.materialize ?? null,
				});
				shared.workers.set(scopeId, workerStation);
				const factory = tickets?.createWorkerSubSession ?? tickets?.createQaSubSession;
				if (typeof factory !== "function") {
					return { ok: false, reason: "createQaSubSession ticket unavailable" };
				}
				const created = await factory({
					scopeId,
					role: workerRole,
					task,
					birthReceipt,
					parentCapKeys,
					prefixPointer,
					workerStation,
					ownerCtx,
					abortSignal,
					workerModel,
					workerThinking,
					qaModel: workerModel,
					qaThinking: workerThinking,
					hasCompanionJob,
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

		return detachTicket(workerRole, () =>
			spawnQaTicket(
				{
					scopeId,
					role: workerRole,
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
				const releaseJob = () => {
					try {
						jobHandle?.release?.();
					} catch (error) {
						host?.report?.record?.(workerRole, error);
					}
				};
				const wakeActive =
					station.flight?.wakePending === true ||
					wakeTimers.has(station) ||
					station.wakeInFlight > 0;
				if (wakeActive && station.workSummary().runningCount === 0) {
					queuePendingJobRelease(station, releaseJob);
				} else {
					releaseJob();
				}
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
				try {
					flight.jobHandle?.release?.();
				} catch (releaseError) {
					host?.report?.record?.("qa", releaseError);
				}
				flight.deferred.reject(error);
				flight.abortController.abort(error);
			}
		}
	};

	const nudgeSyncScope = ({ ctx: nudgeCtx, reason }) => {
		if (!reason || !tickets?.canSteer || typeof tickets?.steer !== "function") return;
		try {
			const pending = tickets.steer(reason, nudgeCtx);
			if (pending && typeof pending.catch === "function") {
				pending.catch((error) => host?.report?.record?.("tickets", error));
			}
		} catch (error) {
			host?.report?.record?.("tickets", error);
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
			onWakeFlush: flushWake,
			onCancelWake: (st) => {
				cancelWake(st);
				flushPendingJobReleases(st);
			},
			onAbortWorkers: abortWorkers,
			onSyncScopeNudge: nudgeSyncScope,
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
			cancelWake(existing);
			existing.onUserAbort(ctx, { reason: "session reset" });
			stewards.delete(key);
		}
		tickets?.clearSyncScope?.(ctx);
	};

	const userAbort = (ctx, evidence = null) => {
		const current = peekStation(ctx);
		if (!current) return null;
		if (current.role() === "worker") {
			const flight = shared.flights.get(current.scopeId());
			const result = flight?.ownerStation?.onUserAbort(ctx, evidence) ?? null;
			detachTicket("model", () => tickets?.exitSyncScope?.({ reason: "abort" }, ctx));
			return result;
		}
		const result = current.onUserAbort(ctx, evidence);
		detachTicket("model", () => tickets?.exitSyncScope?.({ reason: "abort" }, ctx));
		return result;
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

	const tools = createTools({
		stationFor,
		onEnterSyncScope: (verdict, ctx) => tickets?.enterSyncScope?.(verdict, ctx),
		onExitSyncScope: (verdict, ctx) => tickets?.exitSyncScope?.(verdict, ctx),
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
		resolvePrefix,
		rejectPrefix,
		tools,
		text: Object.freeze({
			preload: () => preloadPrompts(),
		}),
	});
}
