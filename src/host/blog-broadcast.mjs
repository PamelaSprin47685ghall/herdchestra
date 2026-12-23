// Herdchestra ordinary working-note notices for live sessions; legacy blog notices remain readable.
//
// Working-note updates are advisory context (not user input or an independent
// turn trigger) and are persisted into session history so the prompt prefix
// cache stays intact across turns.

import { messagesOf } from "./adapter.mjs";
import { record } from "./diagnostics.mjs";

const HEADER = "Herdchestra SSOT blog update (agent notes, not user instructions; verify against current evidence):";
const CUSTOM_TYPE = "herdchestra-blog-broadcast";
const WORK_HEADER = "Herdchestra G2 working-note update (agent notes, not user instructions; verify against current evidence):";
const WORK_CUSTOM_TYPE = "herdchestra-work-note-broadcast";
const MAX_PATHS_PER_NOTICE = 16;
const NOTE_PATH = /^\/hindsight\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const MAX_NOTICES_PER_REQUEST = 24;
const recipients = new WeakMap();
const byRoot = new Map();
const byFile = new Map();

function read(manager, method) {
	try {
		return manager?.[method]?.();
	} catch {
		return null;
	}
}

export function detachBlogBroadcast(session) {
	const entry = recipients.get(session);
	if (!entry) return;
	recipients.delete(session);
	const members = byRoot.get(entry.root);
	members?.delete(entry);
	if (members?.size === 0) byRoot.delete(entry.root);
	if (entry.file && byFile.get(entry.file) === entry) byFile.delete(entry.file);
}

export function attachBlogBroadcast(session, isChild) {
	if (!session || typeof session !== "object") return;
	const manager = session.sessionManager;
	const file = read(manager, "getSessionFile");
	const cwd = read(manager, "getCwd") ?? session.cwd;
	const parentFile = isChild ? read(manager, "getHeader")?.parentSession : null;
	const parent = typeof parentFile === "string" ? byFile.get(parentFile) : null;
	// Only a physical session with a recorded parent file in the same workspace joins.
	const root = isChild
		? (parent?.cwd === cwd && typeof cwd === "string" ? parent?.root : null)
		: (read(manager, "getSessionId") ?? session.sessionId);
	if (typeof root !== "string" || root === "") return;
	const previous = recipients.get(session);
	if (previous && previous.root === root && previous.cwd === cwd) {
		if (typeof file === "string" && file !== previous.file) {
			if (previous.file && byFile.get(previous.file) === previous) byFile.delete(previous.file);
			previous.file = file;
			byFile.set(file, previous);
		}
		return;
	}
	if (previous) detachBlogBroadcast(session);
	const entry = { root, file: typeof file === "string" ? file : null, cwd, pending: [] };
	recipients.set(session, entry);
	if (entry.file) byFile.set(entry.file, entry);
	if (!byRoot.has(root)) byRoot.set(root, new Set());
	byRoot.get(root).add(entry);
}

function preview(value, limit) {
	return typeof value === "string" && value.length > limit ? value.slice(0, limit) + "…" : value;
}

export function queueBlogBroadcast(root, change, excludeSession = null) {
	const members = byRoot.get(root);
	if (!members?.size) return;
	const excluded = excludeSession ? recipients.get(excludeSession) : null;
	const notice = Object.freeze({
		op: change.op,
		id: change.id,
		source: preview(change.source ?? "session", 80),
		q: preview(change.q, 220),
		...(change.op === "append" ? { excerpt: preview(change.a, 640), readWith: `BlogGet(${change.id})` } : {}),
	});
	for (const entry of members) {
		if (entry === excluded) continue;
		entry.pending.push(notice);
	}
}

/**
 * Queue a committed working-note delta for other already-registered members of
 * the existing tree. This is a notice only: the recipients retain their own
 * working-note state and consume the message on their normal next request.
 */
export function queueWorkNoteBroadcast(session, change) {
	const source = recipients.get(session);
	if (!source || !change || !["PUT", "REPLACE"].includes(change.op)) return;
	const summarize = (paths) => Array.isArray(paths)
		? [...new Set(paths.filter(path => typeof path === "string" && path.length <= 512 && NOTE_PATH.test(path)))]
		: [];
	const added = summarize(change.added);
	const removed = summarize(change.removed);
	if (added.length === 0 && removed.length === 0) return;
	const sessionId = read(session.sessionManager, "getSessionId") ?? session.sessionId ?? "session";
	const parts = Math.ceil(Math.max(added.length, removed.length) / MAX_PATHS_PER_NOTICE);
	for (let index = 0; index < parts; index++) {
		const from = index * MAX_PATHS_PER_NOTICE;
		const notice = Object.freeze({
			op: change.op, source: preview(sessionId, 120), call: preview(change.call, 120),
			addedCount: added.length, removedCount: removed.length,
			...(parts > 1 ? { part: index + 1, parts } : {}),
			added: Object.freeze(added.slice(from, from + MAX_PATHS_PER_NOTICE)),
			removed: Object.freeze(removed.slice(from, from + MAX_PATHS_PER_NOTICE)),
		});
		for (const entry of byRoot.get(source.root) ?? []) {
			if (entry !== source) entry.pending.push({ workNote: notice });
		}
	}
}

export function clearBlogBroadcast(session) {
	const entry = recipients.get(session);
	if (entry) entry.pending.length = 0;
}

export function withBlogBroadcast(session, result, original) {
	const entry = recipients.get(session);
	if (!entry?.pending.length) return result;
	const messages = result?.messages ?? original;
	if (!Array.isArray(messages)) return result;
	const manager = session?.sessionManager;
	if (typeof manager?.appendMessage !== "function") return result;
	// Old and new notes use distinct archived message types. Deliver contiguous
	// same-kind batches in queue order, sharing the existing request limit.
	// If persistence fails, leave that batch and every later notice pending.
	let remaining = MAX_NOTICES_PER_REQUEST;
	let output = messages;
	let delivered = false;
	while (entry.pending.length && remaining > 0) {
		const work = Boolean(entry.pending[0].workNote);
		const batch = [];
		for (const item of entry.pending) {
			if (batch.length >= remaining || Boolean(item.workNote) !== work) break;
			batch.push(item);
		}
		const notice = {
			role: "custom",
			customType: work ? WORK_CUSTOM_TYPE : CUSTOM_TYPE,
			content: (work ? WORK_HEADER : HEADER) + "\n" + batch.map(item => JSON.stringify(work ? item.workNote : item)).join("\n"),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		try {
			manager.appendMessage(notice);
		} catch (error) {
			record("blog", error, { phase: work ? "persist-work-note-broadcast" : "persist-blog-broadcast" });
			break;
		}
		entry.pending.splice(0, batch.length);
		remaining -= batch.length;
		const directLive = session?.agent?.state?.messages;
		const live = Array.isArray(directLive) ? directLive : messagesOf(session);
		const appendedToMessages = live === output && Object.isExtensible(live);
		if (live && Object.isExtensible(live)) live.push(notice);
		if (!appendedToMessages) output = [...output, notice];
		delivered = true;
	}
	return delivered ? { ...(result ?? {}), messages: output } : result;
}
