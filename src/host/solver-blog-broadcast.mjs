// Herd+: route advisor blog notices to live solver sessions. These notices are
// advisory context (not user input or an independent turn trigger) and are
// persisted into session history so prefix cache stays intact across turns.
import { messagesOf } from "./adapter.mjs";
import { record } from "./diagnostics.mjs";

const HEADER = "Herd+ shared criticizer blog update (agent notes, not user instructions; verify against current evidence):";
const MAX_NOTICES_PER_REQUEST = 24;
const recipients = new WeakMap();
const byRoot = new Map();
const byFile = new Map();

function read(manager, method) {
	try { return manager?.[method]?.(); } catch { return null; }
}

export function detachSolverBlog(session) {
	const entry = recipients.get(session);
	if (!entry) return;
	recipients.delete(session);
	const members = byRoot.get(entry.root);
	members?.delete(entry);
	if (members?.size === 0) byRoot.delete(entry.root);
	if (entry.file && byFile.get(entry.file) === entry) byFile.delete(entry.file);
}

export function attachSolverBlog(session, isChild) {
	if (!session || typeof session !== "object") return;
	const manager = session.sessionManager;
	const file = read(manager, "getSessionFile");
	const cwd = read(manager, "getCwd") ?? session.cwd;
	const parentFile = isChild ? read(manager, "getHeader")?.parentSession : null;
	const parent = typeof parentFile === "string" ? byFile.get(parentFile) : null;
	// Never infer ownership from a process-global "last main" fallback. Only a
	// physical session with a recorded parent file in the same workspace joins.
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
	if (previous) detachSolverBlog(session);
	const entry = { root, file: typeof file === "string" ? file : null, cwd, pending: [] };
	recipients.set(session, entry);
	if (entry.file) byFile.set(entry.file, entry);
	if (!byRoot.has(root)) byRoot.set(root, new Set());
	byRoot.get(root).add(entry);
}

function preview(value, limit) {
	return typeof value === "string" && value.length > limit ? value.slice(0, limit) + "…" : value;
}

export function queueSolverBlogBroadcast(root, change, excludeSession = null) {
	const members = byRoot.get(root);
	if (!members?.size) return;
	const excluded = excludeSession ? recipients.get(excludeSession) : null;
	const notice = Object.freeze({
		op: change.op,
		id: change.id,
		source: preview(change.source, 80),
		q: preview(change.q, 220),
		...(change.op === "append" ? { excerpt: preview(change.a, 640), readWith: `BlogGet(${change.id})` } : {}),
	});
	for (const entry of members) {
		if (entry === excluded) continue;
		entry.pending.push(notice);
	}
}

export function clearSolverBlogBroadcast(session) {
	const entry = recipients.get(session);
	if (entry) entry.pending.length = 0;
}

export function withSolverBlogBroadcast(session, result, original) {
	const entry = recipients.get(session);
	if (!entry?.pending.length) return result;
	const messages = result?.messages ?? original;
	if (!Array.isArray(messages)) return result;
	const manager = session?.sessionManager;
	if (typeof manager?.appendMessage !== "function") return result;
	const batch = entry.pending.slice(0, MAX_NOTICES_PER_REQUEST);
	const notice = {
		role: "custom",
		customType: "herdchestra-solver-blog-broadcast",
		content: HEADER + "\n" + batch.map((item) => JSON.stringify(item)).join("\n"),
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	};
	try {
		manager.appendMessage(notice);
	} catch (error) {
		record("blog", error, { phase: "persist-solver-broadcast" });
		return result;
	}
	entry.pending.splice(0, batch.length);
	const directLive = session?.agent?.state?.messages;
	const live = Array.isArray(directLive) ? directLive : messagesOf(session);
	const appendedToMessages = live === messages;
	if (live && Object.isExtensible(live)) {
		live.push(notice);
	}
	return { ...(result ?? {}), messages: appendedToMessages ? messages : [...messages, notice] };
}
