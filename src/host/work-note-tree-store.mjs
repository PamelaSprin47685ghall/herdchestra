// One ordered, ordinary working-note store per conversation tree. This file
// knows nothing about native tool execution or session transcripts. All paths
// are selected by the host; a null path is an independent in-memory store.
import { createRequire } from "node:module";
import { makeHindsight } from "../core/domain/work-hindsight.mjs";

const require = createRequire(import.meta.url);
const initial = () => ({ revision: 0, submittedAt: null, state: makeHindsight(), history: [], source: null, call: null });
const jsonClone = (value) => JSON.parse(JSON.stringify(value));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);

function validateCall(source, call, reducer) {
	if (typeof source !== "string" || !source || typeof call !== "string" || !call) {
		throw new TypeError("Work-note transaction requires non-empty source and call identifiers.");
	}
	if (typeof reducer !== "function") throw new TypeError("A synchronous work-note reducer is required.");
}
function validateRevision(revision) {
	if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError("Revision must be a non-negative safe integer.");
}
function nextSnapshot(current, source, call, reducer) {
	const next = reducer(jsonClone(current));
	if (!isObject(next) || !isObject(next.state) || !own(next.state, "/hindsight") || !Array.isArray(next.history)) {
		throw new TypeError("Work-note reducer must synchronously return {state, history}.");
	}
	const revision = current.revision + 1;
	validateRevision(revision);
	// A genuine wall-clock observation for this transaction; revision, not the
	// physical time reading, is the unique total order even if the clock jumps.
	const submittedAt = Date.now();
	// A reducer may spread its previous snapshot; the store always assigns
	// reserved identity/time/order fields itself, never trusts returned ones.
	const { state, history, notice = null, ...extras } = next;
	const snapshot = { revision, submittedAt, state: jsonClone(state), history: jsonClone(history), source, call };
	const event = { revision, submittedAt, source, call, notice: jsonClone(notice) };
	return { snapshot, event, result: { ...extras, applied: true, ...snapshot, notice: event.notice } };
}

function openMemory() {
	let current = initial(), closed = false, inTx = false;
	const events = [];
	const keys = new Map();
	const check = () => { if (closed) throw new Error("Work-note store is closed."); };
	return {
		read() { check(); return jsonClone(current); },
		since(revision) { check(); validateRevision(revision); return jsonClone(events.filter(e => e.revision > revision)); },
		transact(source, call, reducer) {
			check();
			validateCall(source, call, reducer);
			if (inTx) throw new Error("Reentrant work-note transactions are unsupported.");
			if (keys.get(source)?.has(call)) return { applied: false, ...jsonClone(current), notice: null };
			inTx = true;
			try {
				const { snapshot, event, result } = nextSnapshot(current, source, call, reducer);
				if (!keys.has(source)) keys.set(source, new Set());
				keys.get(source).add(call);
				current = snapshot;
				events.push(event);
				return { ...result, ...jsonClone(snapshot), notice: jsonClone(event.notice) };
			} finally { inTx = false; }
		},
		close() {
			if (inTx) throw new Error("Cannot close a running work-note transaction.");
			closed = true;
		},
	};
}

export function openWorkNoteTree(pathOrNull) {
	if (pathOrNull === null) return openMemory();
	if (typeof pathOrNull !== "string" || !pathOrNull || pathOrNull === ":memory:") {
		throw new TypeError("Expected a host-selected database path or null.");
	}
	// Node tooling can load this module without opening a store. Only Bun's
	// SQLite runtime is needed when a physical working-note database is opened.
	const { Database } = require("bun:sqlite");
	const db = new Database(pathOrNull, { create: true, strict: true });
	let closed = false, inTx = false;
	const check = () => { if (closed) throw new Error("Work-note store is closed."); };
	try {
		db.exec("PRAGMA busy_timeout = 15000");
		db.transaction(() => {
			db.exec(`
				CREATE TABLE IF NOT EXISTS work_note_head (
					id INTEGER PRIMARY KEY CHECK(id = 1),
					revision INTEGER NOT NULL,
					submitted_at INTEGER,
					state_json TEXT NOT NULL,
					history_json TEXT NOT NULL,
					source TEXT,
					call TEXT
				);
				CREATE TABLE IF NOT EXISTS work_note_events (
					revision INTEGER PRIMARY KEY,
					submitted_at INTEGER NOT NULL,
					source TEXT NOT NULL,
					call TEXT NOT NULL,
					notice_json TEXT NOT NULL,
					UNIQUE(source, call)
				);
			`);
			const first = initial();
			db.query("INSERT OR IGNORE INTO work_note_head VALUES (1, 0, NULL, ?, ?, NULL, NULL)")
				.run(JSON.stringify(first.state), JSON.stringify(first.history));
		}).immediate();

		const select = db.query("SELECT revision, submitted_at, state_json, history_json, source, call FROM work_note_head WHERE id = 1");
		const duplicate = db.query("SELECT revision FROM work_note_events WHERE source = ? AND call = ?");
		const insert = db.query("INSERT INTO work_note_events (revision,submitted_at,source,call,notice_json) VALUES (?,?,?,?,?)");
		const update = db.query("UPDATE work_note_head SET revision=?,submitted_at=?,state_json=?,history_json=?,source=?,call=? WHERE id=1");
		const events = db.query("SELECT revision,submitted_at,source,call,notice_json FROM work_note_events WHERE revision > ? ORDER BY revision");
		const read = () => {
			const row = select.get();
			if (!row) throw new Error("Missing work-note head.");
			return {
				revision: row.revision, submittedAt: row.submitted_at,
				state: JSON.parse(row.state_json), history: JSON.parse(row.history_json), source: row.source, call: row.call,
			};
		};
		const transact = db.transaction((source, call, reducer) => {
			// BEGIN IMMEDIATE serializes read -> deduplicate -> reduce -> save.
			// Both state and event become visible atomically at commit.
			const current = read();
			if (duplicate.get(source, call)) return { applied: false, ...current, notice: null };
			const { snapshot, event, result } = nextSnapshot(current, source, call, reducer);
			insert.run(event.revision, event.submittedAt, event.source, event.call, JSON.stringify(event.notice));
			update.run(snapshot.revision, snapshot.submittedAt, JSON.stringify(snapshot.state), JSON.stringify(snapshot.history), source, call);
			return result;
		});
		return {
			read() { check(); return read(); },
			since(revision) {
				check(); validateRevision(revision);
				return events.all(revision).map(row => ({
					revision: row.revision, submittedAt: row.submitted_at, source: row.source, call: row.call, notice: JSON.parse(row.notice_json),
				}));
			},
			transact(source, call, reducer) {
				check(); validateCall(source, call, reducer);
				if (inTx) throw new Error("Reentrant work-note transactions are unsupported.");
				inTx = true;
				try { return transact.immediate(source, call, reducer); }
				finally { inTx = false; }
			},
			close() {
				if (inTx) throw new Error("Cannot close a running work-note transaction.");
				if (!closed) { db.close(); closed = true; }
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}
