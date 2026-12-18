// Incremental (delta) persistence for the steward state snapshot.
//
// Why: serializeState() is a *full* snapshot {features, ledger, relax,
// transplants} and every persist() appended one whole copy to the session
// journal. transplants/relax only grow, so a long session accumulated
// O(snaps x state) bytes — a real 28 GiB session file, 99.9% of it stale
// snapshots (the loader only ever reads the newest one).
//
// Scheme: persist() appends either
//   - a checkpoint: the full snapshot, but with already-delivered scopes
//     pruned to tombstones (their reports were drained to the model and live
//     in the transcript; restoreScopeLedger already nulls their payloads), or
//   - a delta: only the slices that changed since the previous record.
// Restore folds branch entries in order: a checkpoint replaces the base,
// deltas apply on top. File growth becomes O(real content) + O(1) checkpoints.
//
// This module is pure (zero I/O, zero mutation): diffing, applying and the
// checkpoint/delta decision all live here; the station owns the seq counter
// and the host owns the append.
import { normalizeRelaxRule, relaxRuleEquals } from "./relax.mjs";

export const STATE_FORMAT_VERSION = 2;
export const STATE_CHECKPOINT_EVERY = 64; // deltas between checkpoints
export const STATE_LEDGER_CHECKPOINT_MAX_SCOPES = 512;

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneTimes(value) {
	return Array.isArray(value) ? value.map((item) => structuredClone(item)) : [];
}

// Append-only slices: `relax` is a monotonic per-call ADT rule map (see
// relax.mjs) and `transplants` only ever grows by appending batches. Both can
// therefore be carried as *changed/new entries only* — except that a slot can
// also move. A changed relax value replaces verbatim (including a
// pre-compaction rollback of `applied`); there is no removal for slots that
// stay. Transplant batches are append-only, so a length prefix suffices.
export function diffStateSnapshot(prev, next) {
	const featuresChanged =
		JSON.stringify(prev?.features ?? null) !== JSON.stringify(next?.features ?? null);
	const ledgerChanged =
		JSON.stringify(prev?.ledger ?? null) !== JSON.stringify(next?.ledger ?? null);

	const prevRelax = isPlainObject(prev?.relax) ? prev.relax : {};
	const nextRelax = isPlainObject(next?.relax) ? next.relax : {};
	const relaxDelta = {};
	for (const [callId, rule] of Object.entries(nextRelax)) {
		if (!relaxRuleEquals(prevRelax[callId], rule)) {
			const normalized = normalizeRelaxRule(rule);
			if (normalized !== null) relaxDelta[callId] = structuredClone(normalized);
		}
	}

	const prevTransplants = Array.isArray(prev?.transplants) ? prev.transplants : [];
	const nextTransplants = Array.isArray(next?.transplants) ? next.transplants : [];
	// Appends are detected by identity of the shared prefix; a shared-prefix
	// mismatch means the list was rebuilt (session switch / handoff reset) and
	// the delta must carry the whole new list.
	let shared = 0;
	const sharedLimit = Math.min(prevTransplants.length, nextTransplants.length);
	while (shared < sharedLimit && prevTransplants[shared] === nextTransplants[shared]) {
		shared += 1;
	}
	const transplantAppend =
		shared === prevTransplants.length
			? nextTransplants.slice(prevTransplants.length).map((batch) => structuredClone(batch))
			: null;

	return {
		...((featuresChanged || ledgerChanged) && isPlainObject(next?.features)
			? { features: structuredClone(next.features) }
			: {}),
		...(ledgerChanged && isPlainObject(next?.ledger) ? { ledger: structuredClone(next.ledger) } : {}),
		...(Object.keys(relaxDelta).length > 0 ? { relax: relaxDelta } : {}),
		...(transplantAppend !== null && transplantAppend.length > 0
			? { transplantAppend }
			: {}),
		...(transplantAppend === null
			? { transplants: nextTransplants.map((batch) => structuredClone(batch)) }
			: {}),
	};
}

export function isEmptyDelta(delta) {
	return isPlainObject(delta) && Object.keys(delta).length === 0;
}

// Fold one delta record onto a base snapshot. Immutable-ish: returns a new
// snapshot object; slice values are cloned so later folding never mutates
// the persisted record objects held by the caller.
export function applyStateDelta(base, delta) {
	const out = {
		version: STATE_FORMAT_VERSION,
		features: isPlainObject(base?.features) ? { ...base.features } : {},
		ledger: base?.ledger ?? null,
		relax: isPlainObject(base?.relax) ? { ...base.relax } : {},
		transplants: isPlainObject(base) && Array.isArray(base.transplants) ? [...base.transplants] : [],
	};
	if (!isPlainObject(delta)) return out;
	if (isPlainObject(delta.features)) out.features = { ...delta.features };
	if (isPlainObject(delta.ledger)) out.ledger = structuredClone(delta.ledger);
	if (isPlainObject(delta.relax)) {
		for (const [callId, rule] of Object.entries(delta.relax)) {
			const normalized = normalizeRelaxRule(rule);
			if (normalized !== null) out.relax[callId] = structuredClone(normalized);
		}
	}
	if (Array.isArray(delta.transplantAppend)) {
		out.transplants = [...out.transplants, ...cloneTimes(delta.transplantAppend)];
	}
	if (Array.isArray(delta.transplants)) {
		out.transplants = cloneTimes(delta.transplants);
	}
	return out;
}

// Restore folds checkpoint records (full snapshots, with or without a
// `format` field) and delta records in order. Returns null when nothing
// usable was found.
export function mergePersistedStateRecords(records) {
	if (!Array.isArray(records) || records.length === 0) return null;
	let current = null;
	for (const record of records) {
		if (!isPlainObject(record)) continue;
		if (record.format === "delta") {
			if (current === null) continue; // delta without a base: unusable
			current = applyStateDelta(current, record.delta);
		} else {
			// checkpoint (full snapshot)
			current = applyStateDelta(null, {
				features: record.features,
				ledger: record.ledger,
				relax: record.relax,
				transplants: record.transplants,
			});
		}
	}
	return current;
}

// Delivered scopes already had their reports drained into the model-visible
// transcript; restoreScopeLedger nulls their report/relax/transplant payloads
// anyway. Serializing them verbatim still costs the task text per scope —
// prune to a tombstone carrying only what restore reads.
function pruneLedgerForCheckpoint(ledger) {
	if (!isPlainObject(ledger) || !isPlainObject(ledger.scopes)) return structuredClone(ledger);
	const scopes = {};
	for (const id of Object.keys(ledger.scopes)) {
		const record = ledger.scopes[id];
		if (isPlainObject(record) && (record.status === "delivered" || record.status === "abandoned")) {
			scopes[id] = {
				scopeId: record.scopeId,
				role: record.role,
				status: record.status,
				failed: record.failed === true,
				reason: record.reason ?? null,
				startedAt: record.startedAt,
				readyAt: record.readyAt,
				readyOrder: record.readyOrder,
				deliveredAt: record.deliveredAt ?? null,
			};
		} else {
			scopes[id] = structuredClone(record);
		}
	}
	return { ...ledger, scopes };
}

export function checkpointSnapshot(snapshot) {
	const relax = {};
	if (isPlainObject(snapshot?.relax)) {
		for (const [callId, rule] of Object.entries(snapshot.relax)) {
			const normalized = normalizeRelaxRule(rule);
			if (normalized !== null) relax[callId] = structuredClone(normalized);
		}
	}
	return {
		format: "checkpoint",
		version: STATE_FORMAT_VERSION,
		features: structuredClone(snapshot?.features ?? {}),
		ledger: pruneLedgerForCheckpoint(snapshot?.ledger ?? null),
		relax,
		transplants: cloneTimes(snapshot?.transplants),
	};
}

// Decide what persist() should append. `state` carries {seq, sinceCheckpoint}.
// A checkpoint is forced when: no previous record (first persist), the ledger
// outgrew the scope cap, or too many deltas accumulated. A legacy base (a
// restored v1 snapshot with no delta history) forces a checkpoint so the
// journal self-heals to v2 on the first persist after upgrade.
export function planStateRecord(prevSnapshot, nextSnapshot, { seq = 0, sinceCheckpoint = 0, hasBase = true } = {}) {
	const ledgerScopes = isPlainObject(nextSnapshot?.ledger?.scopes)
		? Object.keys(nextSnapshot.ledger.scopes).length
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
