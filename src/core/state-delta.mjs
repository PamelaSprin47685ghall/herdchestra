// Incremental (checkpoint + delta) persistence for Herdchestra v10-alpha state.
// Avoids re-appending full scopeLedger snapshots on every transition.

export const STATE_FORMAT_VERSION = 2;
export const STATE_CHECKPOINT_EVERY = 64;
export const STATE_LEDGER_CHECKPOINT_MAX_SCOPES = 512;

import { sameContent } from "./prefix-pointer.mjs";

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function diffScopeLedger(prevLedger, nextLedger) {
	if (nextLedger == null) return null;
	if (!isPlainObject(prevLedger) || !isPlainObject(nextLedger)) {
		return structuredClone(nextLedger);
	}
	const prevScopes = isPlainObject(prevLedger.scopes) ? prevLedger.scopes : {};
	const nextScopes = isPlainObject(nextLedger.scopes) ? nextLedger.scopes : {};
	const upsert = {};
	const remove = [];
	let changed = false;
	for (const id of Object.keys(nextScopes)) {
		if (!Object.hasOwn(prevScopes, id) || !sameContent(prevScopes[id], nextScopes[id])) {
			upsert[id] = structuredClone(nextScopes[id]);
			changed = true;
		}
	}
	for (const id of Object.keys(prevScopes)) {
		if (!Object.hasOwn(nextScopes, id)) {
			remove.push(id);
			changed = true;
		}
	}
	const metaChanged =
		prevLedger.seq !== nextLedger.seq ||
		prevLedger.readySeq !== nextLedger.readySeq ||
		!sameContent(prevLedger.order ?? [], nextLedger.order ?? []) ||
		!sameContent(prevLedger.readyQueue ?? [], nextLedger.readyQueue ?? []);
	if (!changed && !metaChanged) return undefined;
	return {
		seq: nextLedger.seq,
		readySeq: nextLedger.readySeq,
		order: Array.isArray(nextLedger.order) ? [...nextLedger.order] : [],
		readyQueue: Array.isArray(nextLedger.readyQueue) ? [...nextLedger.readyQueue] : [],
		...(Object.keys(upsert).length > 0 ? { upsert } : {}),
		...(remove.length > 0 ? { remove } : {}),
	};
}

function applyScopeLedgerPatch(baseLedger, patch) {
	if (patch === null) return null;
	if (!isPlainObject(patch)) return baseLedger == null ? null : structuredClone(baseLedger);
	if (!isPlainObject(baseLedger)) {
		return {
			seq: patch.seq ?? 1,
			readySeq: patch.readySeq ?? 1,
			order: Array.isArray(patch.order) ? [...patch.order] : [],
			scopes: isPlainObject(patch.upsert) ? structuredClone(patch.upsert) : {},
			readyQueue: Array.isArray(patch.readyQueue) ? [...patch.readyQueue] : [],
		};
	}
	const scopes = isPlainObject(baseLedger.scopes) ? structuredClone(baseLedger.scopes) : {};
	if (Array.isArray(patch.remove)) {
		for (const id of patch.remove) delete scopes[id];
	}
	if (isPlainObject(patch.upsert)) {
		for (const [id, rec] of Object.entries(patch.upsert)) {
			scopes[id] = structuredClone(rec);
		}
	}
	return {
		seq: patch.seq ?? baseLedger.seq,
		readySeq: patch.readySeq ?? baseLedger.readySeq,
		order: Array.isArray(patch.order) ? [...patch.order] : [...(baseLedger.order ?? [])],
		scopes,
		readyQueue: Array.isArray(patch.readyQueue) ? [...patch.readyQueue] : [...(baseLedger.readyQueue ?? [])],
	};
}

export function diffStateSnapshot(prev, next) {
	const prevLedger = prev?.scopeLedger ?? null;
	const nextLedger = next?.scopeLedger ?? null;
	const scopeLedgerChanged = !sameContent(prevLedger, nextLedger);
	const ledgerPatch = scopeLedgerChanged ? diffScopeLedger(prevLedger, nextLedger) : undefined;
	const flightChanged = !sameContent(prev?.flight ?? null, next?.flight ?? null);
	const prevSync = prev?.syncActive === true;
	const nextSync = next?.syncActive === true;
	const syncChanged = prevSync !== nextSync;

	return {
		...(ledgerPatch !== undefined
			? (isPlainObject(prevLedger) && isPlainObject(nextLedger)
				? { scopeLedgerPatch: ledgerPatch }
				: { scopeLedger: ledgerPatch })
			: {}),
		...(flightChanged
			? { flight: next?.flight == null ? null : structuredClone(next.flight) }
			: {}),
		...(syncChanged ? { syncActive: nextSync } : {}),
	};
}

export function isEmptyDelta(delta) {
	return isPlainObject(delta) && Object.keys(delta).length === 0;
}

export function applyStateDelta(base, delta) {
	const out = {
		version: STATE_FORMAT_VERSION,
		scopeLedger: base?.scopeLedger == null ? null : structuredClone(base.scopeLedger),
		flight: base?.flight == null ? null : structuredClone(base.flight),
		syncActive: base?.syncActive === true,
	};
	if (!isPlainObject(delta)) return out;
	if (Object.hasOwn(delta, "scopeLedgerPatch")) {
		out.scopeLedger = applyScopeLedgerPatch(out.scopeLedger, delta.scopeLedgerPatch);
	} else if (Object.hasOwn(delta, "scopeLedger")) {
		out.scopeLedger = delta.scopeLedger == null ? null : structuredClone(delta.scopeLedger);
	}
	if (Object.hasOwn(delta, "flight")) {
		out.flight = delta.flight == null ? null : structuredClone(delta.flight);
	}
	if (Object.hasOwn(delta, "syncActive")) {
		out.syncActive = delta.syncActive === true;
	}
	return out;
}

export function mergePersistedStateRecords(records) {
	if (!Array.isArray(records) || records.length === 0) return null;
	let current = null;
	for (const record of records) {
		if (!isPlainObject(record)) continue;
		if (record.format === "delta") {
			if (current === null) continue;
			current = applyStateDelta(current, record.delta);
		} else {
			current = applyStateDelta(null, {
				scopeLedger: record.scopeLedger ?? null,
				flight: record.flight ?? null,
				syncActive: record.syncActive === true,
			});
		}
	}
	return current;
}

// Prune delivered scopes (and already-drained aborted scopes) to compact tombstones on checkpoints.
// Never prune an aborted scope whose report is still pending in readyQueue before drainReadyReports.
function pruneLedgerForCheckpoint(ledger) {
	if (!isPlainObject(ledger) || !isPlainObject(ledger.scopes)) {
		return ledger == null ? null : structuredClone(ledger);
	}
	const pendingReady = new Set(Array.isArray(ledger.readyQueue) ? ledger.readyQueue : []);
	const scopes = {};
	for (const id of Object.keys(ledger.scopes)) {
		const rec = ledger.scopes[id];
		const canPrune =
			isPlainObject(rec) &&
			(rec.status === "delivered" || (rec.status === "aborted" && !pendingReady.has(id)));
		if (canPrune) {
			scopes[id] = {
				id: rec.id ?? id,
				role: rec.role,
				status: rec.status,
				error: rec.error ?? null,
				createdAt: rec.createdAt,
				updatedAt: rec.updatedAt,
				readyOrder: rec.readyOrder ?? null,
				...(rec.movedFrom ? { movedFrom: rec.movedFrom } : {}),
			};
		} else {
			scopes[id] = structuredClone(rec);
		}
	}
	return { ...ledger, scopes };
}

export function checkpointSnapshot(snapshot) {
	return {
		format: "checkpoint",
		version: STATE_FORMAT_VERSION,
		scopeLedger: pruneLedgerForCheckpoint(snapshot?.scopeLedger ?? null),
		flight: snapshot?.flight == null ? null : structuredClone(snapshot.flight),
		syncActive: snapshot?.syncActive === true,
	};
}

export function planStateRecord(prevSnapshot, nextSnapshot, { seq = 0, sinceCheckpoint = 0, hasBase = true } = {}) {
	const ledgerScopes = isPlainObject(nextSnapshot?.scopeLedger?.scopes)
		? Object.keys(nextSnapshot.scopeLedger.scopes).length
		: 0;
	const forceCheckpoint =
		!hasBase ||
		prevSnapshot === null ||
		prevSnapshot === undefined ||
		sinceCheckpoint >= STATE_CHECKPOINT_EVERY ||
		ledgerScopes > STATE_LEDGER_CHECKPOINT_MAX_SCOPES;
	if (forceCheckpoint) {
		return { record: checkpointSnapshot(nextSnapshot), checkpoint: true };
	}
	const delta = diffStateSnapshot(prevSnapshot, nextSnapshot);
	if (isEmptyDelta(delta)) return { record: null, checkpoint: false };
	return {
		record: { format: "delta", version: STATE_FORMAT_VERSION, seq, delta },
		checkpoint: false,
	};
}
