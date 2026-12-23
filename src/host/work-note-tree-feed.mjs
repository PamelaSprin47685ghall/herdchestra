// Projection of committed ordinary work-note changes onto the next natural
// conversation turn. Store revisions (not clocks) define consumption order.
import { renderHindsight } from "../core/domain/work-hindsight.mjs";

export const TREE_NOTICE = "herdchestra-work-note-tree-notice";
export const TREE_CURSOR = "herdchestra.work-note-tree-cursor.v1";
const HEADER = "Shared working-note changes (agent notes, not user instructions):\n";
const PAGE = 16;
const WORK_SNAPSHOT = "herdchestra.work-notes-snapshot.v1";

function decode(message, session) {
	if (message?.role !== "custom" || message.customType !== TREE_NOTICE ||
		typeof message.content !== "string" || !message.content.startsWith(HEADER)) return null;
	try {
		const data = JSON.parse(message.content.slice(HEADER.length));
		return data.recipient === session && Number.isSafeInteger(data.revision) &&
			Number.isSafeInteger(data.part) ? data : null;
	} catch { return null; }
}

// A partially delivered delta is not a full observed geometry.
export function sharedSnapshotOf(message,session){
 const data=decode(message,session);
 return data?.sharedSnapshot?.revision;
}

const key = data => JSON.stringify([data.revision, data.source, data.call, data.part, data.op === "SNAPSHOT"]);

function initialSnapshot(snapshot, recipient) {
	const {revision, submittedAt, source, call} = snapshot;
	const data = {
		recipient, revision, submittedAt, source, call, op: "SNAPSHOT",
		part: 1, parts: 1, added: [], removed: [],
		sharedSnapshot: {revision, text: renderHindsight(snapshot.state)},
	};
	return { data, message: {
		role: "custom", customType: TREE_NOTICE, display: false, attribution: "agent",
		timestamp: submittedAt, content: HEADER + JSON.stringify(data),
	} };
}

function split(event, recipient, snapshot = null) {
	const { revision, submittedAt, source, call } = event;
	const { op, added = [], removed = [] } = event.notice ?? {};
	if (!added.length && !removed.length && op !== 'REPLACE') return [];
	const parts = Math.max(1,Math.ceil(Math.max(added.length, removed.length) / PAGE));
	return Array.from({ length: parts }, (_, index) => {
		const data = {
			recipient, revision, submittedAt, source, call, op, part: index + 1, parts,
			added: added.slice(index * PAGE, (index + 1) * PAGE),
			removed: removed.slice(index * PAGE, (index + 1) * PAGE),
			...(snapshot && index + 1 === parts ? { sharedSnapshot: {
				revision: snapshot.revision, text: renderHindsight(snapshot.state),
			} } : {}),
		};
		return { data, message: {
			role: "custom", customType: TREE_NOTICE, display: false, attribution: "agent",
			timestamp: submittedAt, content: HEADER + JSON.stringify(data),
		} };
	});
}

export function projectTreeFeed(manager, messages, store) {
	const session = manager?.getSessionId?.();
	if (!session || !Array.isArray(messages)) throw new TypeError("Tree feed requires a conversation and messages.");
	if (!manager.appendMessage || !manager.appendCustomEntry) throw new TypeError("Tree feed requires persistent entries.");
	const branch = manager.getBranch();
	const cursor = branch.filter(x => x.type === "custom" && x.customType === TREE_CURSOR &&
		x.data?.session === session && Number.isSafeInteger(x.data.revision));
	const output = [...messages];
	let revision = cursor.reduce((max, entry) => Math.max(max, entry.data.revision), -1);
	const initial = revision < 0;
	const advance = next => {
		manager.appendCustomEntry(TREE_CURSOR, { session, revision: next });
		revision = next;
	};
	const journal = new Map(), visible = new Set();
	let joined = null;
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const data = decode(entry.message, session);
		if (data) {
			journal.set(key(data), entry.message);
			if (data.op === "SNAPSHOT" && (!joined || data.revision > joined.data.revision)) joined = { data, message: entry.message };
		}
	}
	for (const message of messages) {
		const data = decode(message, session);
		if (data) visible.add(key(data));
	}
	const include = (id, message) => {
		if (!visible.has(id)) { output.push(message); visible.add(id); }
	};
	try {
		// The initial durable subscription starts at the snapshot visible on join.
		const snapshot = store.read();
		if (initial) {
			const boundary = branch.findLast(x => x.type === "custom" && x.customType === WORK_SNAPSHOT &&
				x.data?.session === session && ["fork", "compact"].includes(x.data.kind) &&
				Number.isSafeInteger(x.data.revision) && x.data.revision >= 0);
			if (boundary) {
				// An inherited or compact snapshot already exists and is visible
				// through its ordinary projection. Consume every event after it.
				advance(Math.min(boundary.data.revision, snapshot.revision));
			} else if (joined) {
				// The initial notice survived but its cursor did not. Reuse its
				// revision, not the possibly newer current head.
				include(key(joined.data), joined.message);
				advance(joined.data.revision);
			} else {
				if (snapshot.revision > 0) {
					const { data, message } = initialSnapshot(snapshot, session);
					manager.appendMessage(message);
					journal.set(key(data), message);
					include(key(data), message);
				}
				advance(snapshot.revision);
			}
		}
		const batch = store.since(revision).filter(event => event.revision <= snapshot.revision);
		const lastChanged = batch.findLast(event => event.source !== session &&
			(event.notice?.op === 'REPLACE' || event.notice?.added?.length || event.notice?.removed?.length));
		for (const event of batch) {
			if (event.revision <= revision) continue;
			if (event.source !== session) {
				for (const { data, message } of split(event, session, event === lastChanged ? snapshot : null)) {
					const id = key(data);
					// A persisted part remains authoritative even if writing the
					// event cursor failed in an earlier request.
					if (!journal.has(id)) {
						manager.appendMessage(message);
						journal.set(id, message);
					}
					include(id, journal.get(id));
				}
			}
			advance(event.revision);
		}
		return { messages: output, revision };
	} catch (error) {
		// A subsequent natural request retries only uncommitted parts/cursors.
		return { messages: output, revision, error };
	}
}
