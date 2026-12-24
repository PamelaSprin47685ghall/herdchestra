// Incremental (checkpoint + delta) persistence for Herdchestra v10-alpha state.
// Avoids re-appending full scopeLedger snapshots on every transition.

export const STATE_FORMAT_VERSION = 2;
export const STATE_CHECKPOINT_EVERY = 64;
export const STATE_LEDGER_CHECKPOINT_MAX_SCOPES = 512;

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function diffStateSnapshot(prev, next) {
	const scopeLedgerChanged =
		JSON.stringify(prev?.scopeLedger ?? null) !== JSON.stringify(next?.scopeLedger ?? null);
	const flightChanged =
		JSON.stringify(prev?.flight ?? null) !== JSON.stringify(next?.flight ?? null);

	return {
		...(scopeLedgerChanged
			? { scopeLedger: next?.scopeLedger == null ? null : structuredClone(next.scopeLedger) }
			: {}),
		...(flightChanged
			? { flight: next?.flight == null ? null : structuredClone(next.flight) }
			: {}),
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
	};
	if (!isPlainObject(delta)) return out;
	if (Object.hasOwn(delta, "scopeLedger")) {
		out.scopeLedger = delta.scopeLedger == null ? null : structuredClone(delta.scopeLedger);
	}
	if (Object.hasOwn(delta, "flight")) {
		out.flight = delta.flight == null ? null : structuredClone(delta.flight);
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
			});
		}
	}
	return current;
}

// Prune delivered/aborted scopes to compact tombstones on checkpoints.
function pruneLedgerForCheckpoint(ledger) {
	if (!isPlainObject(ledger) || !isPlainObject(ledger.scopes)) {
		return ledger == null ? null : structuredClone(ledger);
	}
	const scopes = {};
	for (const id of Object.keys(ledger.scopes)) {
		const rec = ledger.scopes[id];
		if (isPlainObject(rec) && (rec.status === "delivered" || rec.status === "aborted")) {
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
