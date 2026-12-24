// Revisioned shared ledger tree with optimistic CAS and idempotent transactions (#7).
// Reuses v9 ledger-d's state shape ({ '/todo': ..., '/hindsight': ... }).
// A null path opens an independent in-memory tree; a file path uses Bun SQLite
// with BEGIN IMMEDIATE serialization across sessions/processes.

import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { make as makeLedgerState } from "../core/ledger.mjs";

const require = createRequire(import.meta.url);
const jsonClone = (value) => JSON.parse(JSON.stringify(value));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);

function initial() {
	return {
		revision: 0,
		lastReplaceRevision: 0,
		submittedAt: null,
		state: makeLedgerState(),
		history: [],
		source: null,
		call: null,
	};
}

function validateCall(source, call, reducer) {
	if (typeof source !== "string" || !source || typeof call !== "string" || !call) {
		throw new TypeError("Shared ledger transaction requires non-empty source and call identifiers.");
	}
	if (typeof reducer !== "function") {
		throw new TypeError("A synchronous shared ledger reducer is required.");
	}
}

function validateRevision(revision) {
	if (!Number.isSafeInteger(revision) || revision < 0) {
		throw new TypeError("Revision must be a non-negative safe integer.");
	}
}

function computeNextSnapshot(current, source, call, reducer) {
	const next = reducer(jsonClone(current));
	if (!isObject(next) || !isObject(next.state) || !own(next.state, "/todo") || !own(next.state, "/hindsight") || !Array.isArray(next.history)) {
		throw new TypeError("Shared ledger reducer must synchronously return { state, history } containing /todo and /hindsight.");
	}
	const revision = current.revision + 1;
	validateRevision(revision);
	const submittedAt = Date.now();
	const { state, history, notice = null, acceptedReplace = false, outcome = null, ...extras } = next;
	const lastReplaceRevision = acceptedReplace === true ? revision : current.lastReplaceRevision;
	const snapshot = {
		revision,
		lastReplaceRevision,
		submittedAt,
		state: jsonClone(state),
		history: jsonClone(history),
		source,
		call,
	};
	const event = {
		revision,
		submittedAt,
		source,
		call,
		notice: jsonClone(notice),
		acceptedReplace: acceptedReplace === true,
		outcome: jsonClone(outcome),
	};
	return { snapshot, event, extras };
}

function openMemory() {
	let current = initial();
	let closed = false;
	let inTx = false;
	const events = [];
	const seen = new Map();
	const check = () => {
		if (closed) throw new Error("Shared ledger store is closed.");
	};

	const run = (source, call, expectedRevision, reducer) => {
		check();
		validateCall(source, call, reducer);
		if (expectedRevision !== null) validateRevision(expectedRevision);
		if (inTx) throw new Error("Reentrant shared ledger transactions are unsupported.");
		if (seen.get(source)?.has(call)) {
			return { applied: false, conflict: false, duplicate: true, ...jsonClone(current), notice: null };
		}
		if (expectedRevision !== null && current.revision !== expectedRevision) {
			return {
				applied: false,
				conflict: true,
				duplicate: false,
				expectedRevision,
				currentRevision: current.revision,
				...jsonClone(current),
				notice: null,
			};
		}
		inTx = true;
		try {
			const { snapshot, event, extras } = computeNextSnapshot(current, source, call, reducer);
			if (!seen.has(source)) seen.set(source, new Set());
			seen.get(source).add(call);
			current = snapshot;
			events.push(event);
			return { ...extras, applied: true, conflict: false, duplicate: false, ...jsonClone(snapshot), notice: jsonClone(event.notice) };
		} finally {
			inTx = false;
		}
	};

	return {
		read() {
			check();
			return jsonClone(current);
		},
		since(revision) {
			check();
			validateRevision(revision);
			return jsonClone(events.filter((e) => e.revision > revision));
		},
		transact(source, call, reducer) {
			return run(source, call, null, reducer);
		},
		compareAndSwap(expectedRevision, source, call, reducer) {
			return run(source, call, expectedRevision, reducer);
		},
		close() {
			if (inTx) throw new Error("Cannot close a running shared ledger transaction.");
			closed = true;
		},
	};
}

export function openSharedLedger(pathOrNull = null) {
	if (pathOrNull === null) return openMemory();
	if (typeof pathOrNull !== "string" || !pathOrNull || pathOrNull === ":memory:") {
		throw new TypeError("Expected a host-selected database path or null.");
	}
	const { Database } = require("bun:sqlite");
	const db = new Database(pathOrNull, { create: true, strict: true });
	let closed = false;
	let inTx = false;
	const check = () => {
		if (closed) throw new Error("Shared ledger store is closed.");
	};
	try {
		db.exec("PRAGMA busy_timeout = 15000");
		db.transaction(() => {
			db.exec(`
				CREATE TABLE IF NOT EXISTS shared_ledger_head (
					id INTEGER PRIMARY KEY CHECK(id = 1),
					revision INTEGER NOT NULL,
					last_replace_revision INTEGER NOT NULL DEFAULT 0,
					submitted_at INTEGER,
					state_json TEXT NOT NULL,
					history_json TEXT NOT NULL,
					source TEXT,
					call TEXT
				);
				CREATE TABLE IF NOT EXISTS shared_ledger_events (
					revision INTEGER PRIMARY KEY,
					submitted_at INTEGER NOT NULL,
					source TEXT NOT NULL,
					call TEXT NOT NULL,
					notice_json TEXT NOT NULL,
					accepted_replace INTEGER NOT NULL DEFAULT 0,
					outcome_json TEXT,
					UNIQUE(source, call)
				);
			`);
			const first = initial();
			db.query(
				"INSERT OR IGNORE INTO shared_ledger_head (id,revision,last_replace_revision,submitted_at,state_json,history_json,source,call) VALUES (1,0,0,NULL,?,?,NULL,NULL)",
			).run(JSON.stringify(first.state), JSON.stringify(first.history));
		}).immediate();

		const select = db.query("SELECT revision, last_replace_revision, submitted_at, state_json, history_json, source, call FROM shared_ledger_head WHERE id = 1");
		const duplicate = db.query("SELECT revision FROM shared_ledger_events WHERE source = ? AND call = ?");
		const insert = db.query(
			"INSERT INTO shared_ledger_events (revision,submitted_at,source,call,notice_json,accepted_replace,outcome_json) VALUES (?,?,?,?,?,?,?)",
		);
		const update = db.query(
			"UPDATE shared_ledger_head SET revision=?,last_replace_revision=?,submitted_at=?,state_json=?,history_json=?,source=?,call=? WHERE id=1",
		);
		const selectEvents = db.query(
			"SELECT revision,submitted_at,source,call,notice_json,accepted_replace,outcome_json FROM shared_ledger_events WHERE revision > ? ORDER BY revision",
		);

		const read = () => {
			const row = select.get();
			if (!row) throw new Error("Missing shared ledger head.");
			return {
				revision: row.revision,
				lastReplaceRevision: row.last_replace_revision,
				submittedAt: row.submitted_at,
				state: JSON.parse(row.state_json),
				history: JSON.parse(row.history_json),
				source: row.source,
				call: row.call,
			};
		};

		const runTx = db.transaction((source, call, expectedRevision, reducer) => {
			const current = read();
			if (duplicate.get(source, call)) {
				return { applied: false, conflict: false, duplicate: true, ...current, notice: null };
			}
			if (expectedRevision !== null && current.revision !== expectedRevision) {
				return {
					applied: false,
					conflict: true,
					duplicate: false,
					expectedRevision,
					currentRevision: current.revision,
					...current,
					notice: null,
				};
			}
			const { snapshot, event, extras } = computeNextSnapshot(current, source, call, reducer);
			insert.run(
				event.revision,
				event.submittedAt,
				event.source,
				event.call,
				JSON.stringify(event.notice),
				Number(event.acceptedReplace),
				event.outcome === null ? null : JSON.stringify(event.outcome),
			);
			update.run(
				snapshot.revision,
				snapshot.lastReplaceRevision,
				snapshot.submittedAt,
				JSON.stringify(snapshot.state),
				JSON.stringify(snapshot.history),
				source,
				call,
			);
			return { ...extras, applied: true, conflict: false, duplicate: false, ...snapshot, notice: event.notice };
		});

		const execute = (source, call, expectedRevision, reducer) => {
			check();
			validateCall(source, call, reducer);
			if (expectedRevision !== null) validateRevision(expectedRevision);
			if (inTx) throw new Error("Reentrant shared ledger transactions are unsupported.");
			inTx = true;
			try {
				return runTx.immediate(source, call, expectedRevision, reducer);
			} finally {
				inTx = false;
			}
		};

		return {
			read() {
				check();
				return read();
			},
			since(revision) {
				check();
				validateRevision(revision);
				return selectEvents.all(revision).map((row) => ({
					revision: row.revision,
					submittedAt: row.submitted_at,
					source: row.source,
					call: row.call,
					notice: JSON.parse(row.notice_json),
					acceptedReplace: row.accepted_replace === 1,
					outcome: row.outcome_json === null ? null : JSON.parse(row.outcome_json),
				}));
			},
			transact(source, call, reducer) {
				return execute(source, call, null, reducer);
			},
			compareAndSwap(expectedRevision, source, call, reducer) {
				return execute(source, call, expectedRevision, reducer);
			},
			close() {
				if (inTx) throw new Error("Cannot close a running shared ledger transaction.");
				if (!closed) {
					db.close();
					closed = true;
				}
			},
		};
	} catch (error) {
		db.close();
		throw error;
	};
}

// Shared registry mapping parent and child session managers to one ledger tree.
export function sidecarLedgerPath(sessionFile) {
	if (typeof sessionFile !== "string") return null;
	const trimmed = sessionFile.trim();
	return trimmed && isAbsolute(trimmed) ? trimmed + ".herd-work-notes.sqlite" : null;
}

export function createTreeRegistry(openStore = openSharedLedger) {
	const stores = new WeakMap();
	const keys = new Map();
	return {
		get(sessionManager, pathOrNull = null) {
			if (!sessionManager || typeof sessionManager !== "object") return openStore(null);
			const existing = stores.get(sessionManager);
			if (existing) return existing;
			let store = null;
			if (typeof pathOrNull === "string" && pathOrNull) {
				store = keys.get(pathOrNull) ?? openStore(pathOrNull);
				keys.set(pathOrNull, store);
			} else {
				store = openStore(null);
			}
			stores.set(sessionManager, store);
			return store;
		},
		bindChild(parentManager, childManager, pathOrNull = null) {
			if (!parentManager || !childManager) return null;
			const store = this.get(parentManager, pathOrNull);
			stores.set(childManager, store);
			return store;
		},
		has(sessionManager) {
			return Boolean(sessionManager && stores.has(sessionManager));
		},
	};
}
