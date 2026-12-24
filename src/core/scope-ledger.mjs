// Minimal immutable ledger tracking async worker scopes and ready reports (#1 + #2).

import { allocateScopeId } from "./scope-id.mjs";
import { normalizeRole, inferRoleFromScopeId } from "./roles.mjs";
import { isValidPrefixPointer } from "./prefix-pointer.mjs";

const freezeRecord = (r) =>
	Object.freeze({
		...r,
		report: r.report ? Object.freeze({ ...r.report, prose: Object.freeze([...(r.report.prose ?? [])]) }) : null,
	});

function build({ seq, readySeq, order, scopes, readyQueue }) {
	return Object.freeze({
		seq,
		readySeq,
		order: Object.freeze([...order]),
		scopes: Object.freeze({ ...scopes }),
		readyQueue: Object.freeze([...readyQueue]),
	});
}

export function createScopeLedger() {
	return build({ seq: 1, readySeq: 1, order: [], scopes: {}, readyQueue: [] });
}

export function registerScope(ledger, { task, name = null, role = "qa", now = Date.now() } = {}) {
	const normalizedRole = normalizeRole(role);
	const scopeId = allocateScopeId(ledger.scopes, name, ledger.seq, normalizedRole);
	const record = freezeRecord({
		id: scopeId,
		role: normalizedRole,
		name: typeof name === "string" && name.trim() ? name.trim() : null,
		task: typeof task === "string" ? task : "",
		status: "running",
		prefixPointer: null,
		report: null,
		error: null,
		createdAt: now,
		updatedAt: now,
		readyOrder: null,
	});
	return {
		scopeId,
		record,
		ledger: build({
			seq: ledger.seq + 1,
			readySeq: ledger.readySeq,
			order: [...ledger.order, scopeId],
			scopes: { ...ledger.scopes, [scopeId]: record },
			readyQueue: ledger.readyQueue,
		}),
	};
}

export function renameScope(ledger, { fromSlug, toSlug, task = null, role = null, now = Date.now() } = {}) {
	const from = typeof fromSlug === "string" ? fromSlug.trim() : "";
	const to = typeof toSlug === "string" ? toSlug.trim() : "";
	if (!from) return { ok: false, error: "moveFrom must be non-empty.", ledger };
	if (!to) return { ok: false, error: "Target slug must be non-empty.", ledger };

	let oldId = null;
	for (let i = ledger.order.length - 1; i >= 0; i -= 1) {
		const id = ledger.order[i];
		const rec = ledger.scopes[id];
		if (rec && (rec.name === from || rec.id === from)) {
			oldId = id;
			break;
		}
	}
	if (!oldId) return { ok: false, error: `Unknown prior subscope "${from}".`, ledger };

	for (const id of ledger.order) {
		if (id === oldId) continue;
		const rec = ledger.scopes[id];
		if (rec && (rec.name === to || rec.id === to)) {
			return { ok: false, error: `Target slug "${to}" already exists.`, ledger };
		}
	}

	const old = ledger.scopes[oldId];
	const normalizedRole = role ? normalizeRole(role) : old.role;
	const otherScopes = { ...ledger.scopes };
	delete otherScopes[oldId];
	const scopeId = allocateScopeId(otherScopes, to, ledger.seq, normalizedRole);
	const record = freezeRecord({
		...old,
		id: scopeId,
		role: normalizedRole,
		name: to,
		movedFrom: oldId,
		task: typeof task === "string" ? task : old.task,
		status: "running",
		report: null,
		error: null,
		updatedAt: now,
		readyOrder: null,
	});
	const nextScopes = { ...otherScopes, [scopeId]: record };
	const nextOrder = ledger.order.map((id) => (id === oldId ? scopeId : id));
	const nextReadyQueue = ledger.readyQueue.filter((id) => id !== oldId);
	return {
		ok: true,
		oldScopeId: oldId,
		scopeId,
		record,
		ledger: build({
			seq: ledger.seq,
			readySeq: ledger.readySeq,
			order: nextOrder,
			scopes: nextScopes,
			readyQueue: nextReadyQueue,
		}),
	};
}

export function attachPrefixPointer(ledger, scopeIds, pointer) {
	if (!isValidPrefixPointer(pointer)) throw new TypeError("Invalid prefix pointer.");
	const ids = Array.isArray(scopeIds) ? scopeIds : [scopeIds];
	const scopes = { ...ledger.scopes };
	let changed = false;
	for (const id of ids) {
		const cur = scopes[id];
		if (!cur) continue;
		scopes[id] = freezeRecord({ ...cur, prefixPointer: pointer });
		changed = true;
	}
	return changed ? build({ ...ledger, scopes }) : ledger;
}

export function markScopeReady(ledger, scopeId, { prose = [], status = "ready", error = null, now = Date.now() } = {}) {
	const cur = ledger.scopes[scopeId];
	if (!cur || cur.status !== "running") return ledger;
	const record = freezeRecord({
		...cur,
		status: status === "error" || status === "aborted" ? status : "ready",
		report: { prose: Array.isArray(prose) ? prose.filter((s) => typeof s === "string" && s.trim()) : [] },
		error: error === null ? null : String(error),
		updatedAt: now,
		readyOrder: ledger.readySeq,
	});
	return build({
		seq: ledger.seq,
		readySeq: ledger.readySeq + 1,
		order: ledger.order,
		scopes: { ...ledger.scopes, [scopeId]: record },
		readyQueue: [...ledger.readyQueue, scopeId],
	});
}

export function drainReadyReports(ledger, { now = Date.now() } = {}) {
	if (ledger.readyQueue.length === 0) return { reports: [], ledger };
	const scopes = { ...ledger.scopes };
	const reports = [];
	for (const id of ledger.readyQueue) {
		const cur = scopes[id];
		if (!cur) continue;
		reports.push(cur);
		scopes[id] = freezeRecord({ ...cur, status: "delivered", updatedAt: now });
	}
	return {
		reports,
		ledger: build({
			seq: ledger.seq,
			readySeq: ledger.readySeq,
			order: ledger.order,
			scopes,
			readyQueue: [],
		}),
	};
}

export function workCounts(ledger) {
	let running = 0;
	let ready = 0;
	let delivered = 0;
	for (const id of ledger.order) {
		const status = ledger.scopes[id]?.status;
		if (status === "running") running += 1;
		else if (status === "ready" || status === "error" || status === "aborted") ready += 1;
		else if (status === "delivered") delivered += 1;
	}
	return { running, ready, delivered, total: ledger.order.length };
}

export function serializeScopeLedger(ledger) {
	return JSON.parse(JSON.stringify({ seq: ledger.seq, readySeq: ledger.readySeq, order: ledger.order, scopes: ledger.scopes, readyQueue: ledger.readyQueue }));
}

export function restoreScopeLedger(raw, { now = Date.now() } = {}) {
	if (!raw || typeof raw !== "object") return createScopeLedger();
	const order = Array.isArray(raw.order) ? raw.order.filter((id) => typeof id === "string" && raw.scopes?.[id]) : [];
	const scopes = {};
	for (const id of order) {
		const cur = raw.scopes[id];
		scopes[id] = freezeRecord({
			...cur,
			id,
			role: normalizeRole(cur.role ?? inferRoleFromScopeId(id)),
			prefixPointer: isValidPrefixPointer(cur.prefixPointer) ? cur.prefixPointer : null,
			updatedAt: cur.updatedAt ?? now,
		});
	}
	const readyQueue = Array.isArray(raw.readyQueue) ? raw.readyQueue.filter((id) => scopes[id]) : [];
	return build({
		seq: Number.isSafeInteger(raw.seq) && raw.seq > 0 ? raw.seq : order.length + 1,
		readySeq: Number.isSafeInteger(raw.readySeq) && raw.readySeq > 0 ? raw.readySeq : readyQueue.length + 1,
		order,
		scopes,
		readyQueue,
		});
}
