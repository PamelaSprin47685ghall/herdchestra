// Flat asynchronous scope ledger: immutable transitions, FIFO completion queue,
// single-direction lifecycle, lossless settled reports + relax rules + cleaned
// transplant messages, and lossless persistence round-trip.

import { normalizeRelaxRules } from "./relax.mjs";
import { stripExitControls } from "./transplant.mjs";
import { normalizeRole } from "./roles.mjs";
import { allocateScopeId } from "./scope-id.mjs";

const INTERRUPTED_REASON = "interrupted by session reload";
const VALID_STATUSES = new Set(["running", "ready", "delivered", "abandoned"]);

function normalizeReport(value) {
	return typeof value === "string" ? value : "";
}

function normalizeYieldPayload(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return Object.freeze({
		key: value.key ?? null,
		data: value.data !== undefined ? structuredClone(value.data) : null,
		error: typeof value.error === "string" && value.error !== "" ? value.error : null,
	});
}

function normalizeMessages(value) {
	if (!Array.isArray(value) || value.length === 0) return Object.freeze([]);
	return Object.freeze(stripExitControls(value.filter((item) => item && typeof item === "object")).map((item) => structuredClone(item)));
}

function freezeRecord(record) {
	return Object.freeze({ ...record });
}

function buildLedger({ seq, readySeq, order, scopes, readyQueue }) {
	return Object.freeze({
		seq,
		readySeq,
		order: Object.freeze(order),
		scopes: Object.freeze(scopes),
		readyQueue: Object.freeze(readyQueue),
	});
}

export function createScopeLedger() {
	return buildLedger({ seq: 0, readySeq: 0, order: [], scopes: {}, readyQueue: [] });
}

export function registerScope(ledger, { task, name = null, role = "qa", now = Date.now() } = {}) {
	const base = ledger ?? createScopeLedger();
	const trimmedTask = typeof task === "string" ? task.trim() : "";
	if (trimmedTask === "") {
		return { ok: false, code: "INVALID_TASK", ledger: base };
	}
	const workerRole = normalizeRole(role);
	const seq = base.seq + 1;
	const scopeId = allocateScopeId(base.scopes, name, seq, workerRole);
	const label = typeof name === "string" && name.trim() !== "" ? name.trim() : null;
	const record = freezeRecord({
		scopeId,
		role: workerRole,
		task: trimmedTask,
		label,
		status: "running",
		prefixState: "pending",
		prefixPointer: null,
		report: null,
		relaxRules: null,
		transplantMessages: null,
		yieldPayload: null,
		failed: false,
		reason: null,
		startedAt: Number.isFinite(now) ? now : Date.now(),
		readyAt: null,
		readyOrder: null,
		deliveredAt: null,
	});
	const nextLedger = buildLedger({
		seq,
		readySeq: base.readySeq,
		order: [...base.order, scopeId],
		scopes: { ...base.scopes, [scopeId]: record },
		readyQueue: [...base.readyQueue],
	});
	return { ok: true, scopeId, record, ledger: nextLedger };
}

export function pendingPrefixScopeIds(ledger) {
	if (!ledger || !Array.isArray(ledger.order)) return [];
	const pending = [];
	for (const id of ledger.order) {
		const record = ledger.scopes?.[id];
		if (record && record.status === "running" && record.prefixState === "pending") {
			pending.push(id);
		}
	}
	return pending;
}

export function attachPrefixPointer(ledger, scopeIds, pointer) {
	const base = ledger ?? createScopeLedger();
	if (!Array.isArray(scopeIds) || scopeIds.length === 0 || !pointer) {
		return { ledger: base, attachedIds: [] };
	}
	const nextScopes = { ...base.scopes };
	const attachedIds = [];
	const seen = new Set();
	for (const id of scopeIds) {
		if (typeof id !== "string" || seen.has(id)) continue;
		seen.add(id);
		const record = nextScopes[id];
		if (!record || record.status !== "running" || record.prefixState !== "pending") continue;
		nextScopes[id] = freezeRecord({
			...record,
			prefixState: "captured",
			prefixPointer: pointer,
		});
		attachedIds.push(id);
	}
	if (attachedIds.length === 0) return { ledger: base, attachedIds: [] };
	const nextLedger = buildLedger({
		seq: base.seq,
		readySeq: base.readySeq,
		order: [...base.order],
		scopes: nextScopes,
		readyQueue: [...base.readyQueue],
	});
	return { ledger: nextLedger, attachedIds };
}

export function markScopeReady(
	ledger,
	scopeId,
	{
		report = "",
		relaxRules = null,
		transplantMessages = null,
		yieldPayload = null,
		failed = false,
		reason = null,
		now = Date.now(),
	} = {},
) {
	const base = ledger ?? createScopeLedger();
	if (typeof scopeId !== "string" || !Object.hasOwn(base.scopes, scopeId)) {
		return { ok: false, code: "UNKNOWN_SCOPE", ledger: base };
	}
	const existing = base.scopes[scopeId];
	if (existing.status !== "running") {
		return { ok: false, code: "SCOPE_NOT_RUNNING", ledger: base };
	}
	const readySeq = base.readySeq + 1;
	const record = freezeRecord({
		...existing,
		status: "ready",
		report: normalizeReport(report),
		relaxRules: normalizeRelaxRules(relaxRules),
		transplantMessages: normalizeMessages(transplantMessages),
		yieldPayload: normalizeYieldPayload(yieldPayload),
		failed: failed === true,
		reason: typeof reason === "string" && reason.trim() !== "" ? reason : null,
		readyAt: Number.isFinite(now) ? now : Date.now(),
		readyOrder: readySeq,
	});
	const nextQueue = base.readyQueue.includes(scopeId)
		? [...base.readyQueue]
		: [...base.readyQueue, scopeId];
	const nextLedger = buildLedger({
		seq: base.seq,
		readySeq,
		order: [...base.order],
		scopes: { ...base.scopes, [scopeId]: record },
		readyQueue: nextQueue,
	});
	return { ok: true, record, ledger: nextLedger };
}

function projectReadyEntry(record) {
	return {
		scope: record.scopeId,
		role: record.role,
		report: typeof record.report === "string" ? record.report : "",
		relaxRules: normalizeRelaxRules(record.relaxRules),
		transplantMessages: Array.isArray(record.transplantMessages) ? record.transplantMessages : Object.freeze([]),
		yieldPayload: normalizeYieldPayload(record.yieldPayload),
		failed: record.failed === true,
		reason: record.reason ?? null,
	};
}

export function peekReadyReports(ledger) {
	if (!ledger || !Array.isArray(ledger.readyQueue)) return [];
	const reports = [];
	for (const id of ledger.readyQueue) {
		const record = ledger.scopes?.[id];
		if (!record || record.status !== "ready") continue;
		reports.push(projectReadyEntry(record));
	}
	return reports;
}

export function drainReadyReports(ledger, { now = Date.now() } = {}) {
	const base = ledger ?? createScopeLedger();
	if (base.readyQueue.length === 0) {
		return { ledger: base, reports: [] };
	}
	const timestamp = Number.isFinite(now) ? now : Date.now();
	const nextScopes = { ...base.scopes };
	const reports = [];
	for (const id of base.readyQueue) {
		const record = nextScopes[id];
		if (!record || record.status !== "ready") continue;
		reports.push(projectReadyEntry(record));
		nextScopes[id] = freezeRecord({
			...record,
			status: "delivered",
			report: null,
			relaxRules: null,
			transplantMessages: null,
			yieldPayload: null,
			deliveredAt: timestamp,
		});
	}
	const nextLedger = buildLedger({
		seq: base.seq,
		readySeq: base.readySeq,
		order: [...base.order],
		scopes: nextScopes,
		readyQueue: [],
	});
	return { ledger: nextLedger, reports };
}

export function abortAllRunning(ledger, reason = "aborted by user", { now = Date.now() } = {}) {
	const base = ledger ?? createScopeLedger();
	const timestamp = Number.isFinite(now) ? now : Date.now();
	const abortReason = typeof reason === "string" && reason.trim() !== "" ? reason : "aborted by user";
	const nextScopes = { ...base.scopes };
	const abortedIds = [];
	for (const id of base.order) {
		const record = nextScopes[id];
		if (!record || record.status !== "running") continue;
		nextScopes[id] = freezeRecord({
			...record,
			status: "abandoned",
			failed: true,
			reason: abortReason,
			readyAt: timestamp,
		});
		abortedIds.push(id);
	}
	if (abortedIds.length === 0) return { ledger: base, abortedIds: [] };
	const nextLedger = buildLedger({
		seq: base.seq,
		readySeq: base.readySeq,
		order: [...base.order],
		scopes: nextScopes,
		readyQueue: [...base.readyQueue],
	});
	return { ledger: nextLedger, abortedIds };
}

export function workCounts(ledger) {
	if (!ledger || !Array.isArray(ledger.order)) {
		return { runningCount: 0, readyCount: 0 };
	}
	let runningCount = 0;
	for (const id of ledger.order) {
		if (ledger.scopes?.[id]?.status === "running") runningCount += 1;
	}
	let readyCount = 0;
	for (const id of Array.isArray(ledger.readyQueue) ? ledger.readyQueue : []) {
		if (ledger.scopes?.[id]?.status === "ready") readyCount += 1;
	}
	return { runningCount, readyCount };
}

export function serializeScopeLedger(ledger) {
	const base = ledger ?? createScopeLedger();
	const scopes = {};
	for (const id of base.order) {
		const record = base.scopes[id];
		if (!record) continue;
		scopes[id] = {
			scopeId: record.scopeId,
			role: record.role,
			task: record.task,
			label: record.label,
			status: record.status,
			prefixState: record.prefixState,
			report: record.status === "ready" ? record.report : null,
			relaxRules: record.status === "ready" ? { ...normalizeRelaxRules(record.relaxRules) } : null,
			transplantMessages:
				record.status === "ready" && Array.isArray(record.transplantMessages)
					? record.transplantMessages.map((m) => structuredClone(m))
					: null,
			yieldPayload:
				record.status === "ready" && record.yieldPayload
					? structuredClone(record.yieldPayload)
					: null,
			failed: record.failed === true,
			reason: record.reason ?? null,
			startedAt: record.startedAt,
			readyAt: record.readyAt,
			readyOrder: record.readyOrder,
			deliveredAt: record.deliveredAt,
		};
	}
	return {
		version: 1,
		seq: base.seq,
		readySeq: base.readySeq,
		order: [...base.order],
		scopes,
		readyQueue: [...base.readyQueue],
	};
}

export function restoreScopeLedger(raw, { now = Date.now() } = {}) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return createScopeLedger();
	}
	if (!Array.isArray(raw.order) || !raw.scopes || typeof raw.scopes !== "object") {
		return createScopeLedger();
	}
	const timestamp = Number.isFinite(now) ? now : Date.now();
	const order = [];
	const seen = new Set();
	const scopes = {};
	let maxReadySeq = Number.isInteger(raw.readySeq) && raw.readySeq >= 0 ? raw.readySeq : 0;

	for (const id of raw.order) {
		if (typeof id !== "string" || id === "" || seen.has(id)) continue;
		const entry = raw.scopes[id];
		if (!entry || typeof entry !== "object") continue;
		if (!VALID_STATUSES.has(entry.status)) continue;
		seen.add(id);
		order.push(id);

		const isInterrupted = entry.status === "running";
		let readyOrder = Number.isInteger(entry.readyOrder) && entry.readyOrder > 0 ? entry.readyOrder : null;
		if (isInterrupted) {
			maxReadySeq += 1;
			readyOrder = maxReadySeq;
		} else if (readyOrder !== null && readyOrder > maxReadySeq) {
			maxReadySeq = readyOrder;
		}

		scopes[id] = freezeRecord({
			scopeId: id,
			role: normalizeRole(entry.role),
			task: typeof entry.task === "string" ? entry.task : "",
			label: typeof entry.label === "string" && entry.label !== "" ? entry.label : null,
			status: isInterrupted ? "ready" : entry.status,
			prefixState: entry.prefixState === "captured" ? "captured" : "pending",
			prefixPointer: null,
			report: isInterrupted
				? ""
				: entry.status === "ready" && typeof entry.report === "string"
					? normalizeReport(entry.report)
					: null,
			relaxRules:
				!isInterrupted && entry.status === "ready"
					? normalizeRelaxRules(entry.relaxRules)
					: null,
			transplantMessages:
				!isInterrupted && entry.status === "ready"
					? normalizeMessages(entry.transplantMessages)
					: null,
			yieldPayload:
				!isInterrupted && entry.status === "ready"
					? normalizeYieldPayload(entry.yieldPayload)
					: null,
			failed: isInterrupted ? true : entry.failed === true,
			reason: isInterrupted
				? INTERRUPTED_REASON
				: typeof entry.reason === "string" && entry.reason !== ""
					? entry.reason
					: null,
			startedAt: Number.isFinite(entry.startedAt) ? entry.startedAt : timestamp,
			readyAt: isInterrupted ? timestamp : Number.isFinite(entry.readyAt) ? entry.readyAt : null,
			readyOrder,
			deliveredAt: Number.isFinite(entry.deliveredAt) ? entry.deliveredAt : null,
		});
	}

	const readyQueue = [];
	const queued = new Set();
	if (Array.isArray(raw.readyQueue)) {
		for (const id of raw.readyQueue) {
			if (typeof id === "string" && !queued.has(id) && scopes[id]?.status === "ready") {
				queued.add(id);
				readyQueue.push(id);
			}
		}
	}
	const extraReady = order
		.filter((id) => !queued.has(id) && scopes[id]?.status === "ready")
		.sort((a, b) => (scopes[a].readyOrder ?? Number.MAX_SAFE_INTEGER) - (scopes[b].readyOrder ?? Number.MAX_SAFE_INTEGER));
	for (const id of extraReady) {
		queued.add(id);
		readyQueue.push(id);
	}

	const seq = Math.max(
		Number.isInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0,
		order.length,
	);
	return buildLedger({
		seq,
		readySeq: maxReadySeq,
		order,
		scopes,
		readyQueue,
	});
}
