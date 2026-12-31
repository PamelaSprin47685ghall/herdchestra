// Lives only in the search worker. The temporary database goes away with
// the manager, independently of the browser login and sidebar databases.
import { Database } from "bun:sqlite";
import { openSync, closeSync, readSync, fstatSync, constants, lstatSync } from "node:fs";
import { isSubagentSession } from "../../shared/session-kind.mjs";
import { uiMessageFromAgentMessage } from "../domain/transcript.mjs";
import { findMessage, literalPattern, messageText } from "../../shared/conversation-search.mjs";
import { isRealUser } from "../../shared/transcript-groups.mjs";

function parts(message, add) {
	const { role } = message;
	if (role === "user" && !isRealUser(message)) return;
	if (role === "assistant" || role === "user") {
		for (const block of message.blocks ?? [{ type: "text", text: message.text }]) {
			if (block.type === "text") add(role, block.text);
			else if (block.type === "thinking") add("thinking", block.text);
			else if (block.type === "toolCall" || block.type === "tool") {
				add("tool", messageText({ blocks: [{ ...block, result: undefined, resultText: undefined }] }));
			}
		}
	} else if (["toolResult", "bashExecution", "pythonExecution"].includes(role)) {
		add("tool", messageText(message));
	}
}

// Decode complete lines only. A concurrent append may split a UTF-8 character.
export function readEntries(fd, size, start, accept) {
	const buffer = Buffer.allocUnsafe(128 * 1024);
	const fragments = [];
	let offset = start;
	while (offset < size) {
		const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
		if (!n) throw new Error("session changed");
		offset += n;
		let from = 0;
		const chunk = buffer.subarray(0, n);
		for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
			if (fragments.length) {
				fragments.push(chunk.subarray(from, end));
				accept(Buffer.concat(fragments).toString("utf8"));
				fragments.length = 0;
			} else accept(chunk.toString("utf8", from, end));
			from = end + 1;
		}
		if (from < n) fragments.push(Buffer.from(chunk.subarray(from)));
	}
	if (fragments.length) accept(Buffer.concat(fragments).toString("utf8"));
	return fragments.length === 0;
}

// An in-place rewrite may grow a file without changing its inode. Check
// the end of the indexed prefix before treating a change as a pure append.
function tailAt(fd, size) {
	const tail = Buffer.alloc(Math.min(4096, size));
	if (readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length) throw new Error("session changed");
	return tail;
}

export function createGlobalIndex() {
	const db = new Database("");
	db.exec(`
		CREATE TABLE blocks (sid TEXT, mid TEXT, role TEXT, kind TEXT, body TEXT);
		CREATE INDEX by_session ON blocks(sid);
		CREATE VIRTUAL TABLE terms USING fts5(body, content='blocks', tokenize='trigram');
		CREATE TRIGGER added AFTER INSERT ON blocks BEGIN
			INSERT INTO terms(rowid,body) VALUES(new.rowid,new.body);
		END;
		CREATE TRIGGER removed AFTER DELETE ON blocks BEGIN
			INSERT INTO terms(terms,rowid,body) VALUES('delete',old.rowid,old.body);
		END;
	`);
	const insert = db.query("INSERT INTO blocks VALUES(?,?,?,?,?)");
	const remove = db.query("DELETE FROM blocks WHERE sid=?");
	const files = new Map();
	const write = db.transaction((session, paths, stamps, prior) => {
		const { id } = session;
		const last = stamps.at(-1);
		let append = prior?.complete && paths.length === 1 && prior.stamps.length === 1 &&
			prior.stamps[0].key === last.key && last.size > prior.stamps[0].size;
		let parents = new Map();
		let leaf = null;
		let partial = false;
		let complete = false;
		let tail;
		for (const [i, path] of paths.entries()) {
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const info = fstatSync(fd);
				if (!info.isFile() || info.ino !== stamps[i].ino || info.size < stamps[i].size) throw new Error("session changed");
				if (append) append = tailAt(fd, prior.stamps[0].size).equals(prior.tail);
				if (append) {
					parents = new Map(prior.parents);
					leaf = prior.leaf;
					partial = prior.partial;
				} else if (i === 0) remove.run(id);
				let header = Boolean(append);
				tail = tailAt(fd, stamps[i].size);
				complete = readEntries(fd, stamps[i].size, append ? prior.stamps[0].size : 0, line => {
					if (!line.trim()) return;
					let entry;
					try { entry = JSON.parse(line); }
					catch { partial = true; return; }
					if (!header) {
						if (entry?.type !== "session") return;
						if (entry.id !== id || isSubagentSession(entry)) throw new Error("unexpected session");
						header = true;
						return;
					}
					if (!entry?.id || typeof entry.id !== "string" || parents.has(entry.id)) return;
					parents.set(entry.id, entry.parentId === undefined ? leaf : entry.parentId);
					leaf = entry.id;
					if (entry.type !== "message" || !entry.message) return;
					try {
						const msg = uiMessageFromAgentMessage(entry.message, entry.id);
						parts(msg, (kind, text) => {
							if (typeof text === "string" && text) insert.run(id, entry.id, msg.role, kind, text);
						});
					} catch { partial = true; }
				});
				if (!header) throw new Error("missing session");
			} finally { closeSync(fd); }
		}
		// A fork may have left older siblings in the same JSONL. Only the
		// current branch is addressable when OMP resumes this conversation.
		const active = new Set();
		for (let node = leaf; node && parents.has(node) && !active.has(node); node = parents.get(node)) {
			active.add(node);
		}
		return { parents, leaf, active, stamps, complete, partial, tail };
	});

	function sync(session) {
		const paths = [...(session.previousPaths ?? []), session.path];
		const stamps = paths.map(path => {
			const info = lstatSync(path);
			if (!info.isFile()) throw new Error("invalid catalog entry");
			return { key: path + ":" + info.dev + ":" + info.ino, size: info.size, time: info.mtimeMs, ino: info.ino };
		});
		const prior = files.get(session.id);
		if (prior && JSON.stringify(stamps) === JSON.stringify(prior.stamps)) return prior;
		const next = write(session, paths, stamps, prior);
		files.set(session.id, next);
		return next;
	}

	const columns = "SELECT sid,mid,role,kind,body FROM blocks";
	const lookup = db.query(columns + " WHERE rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?) ORDER BY rowid");
	// FTS trigrams need three code points. Short Chinese words and punctuation
	// are still literal searches over the projected blocks, never the JSONL.
	const short = db.query(columns + " WHERE instr(body, ?) > 0 ORDER BY rowid");
	const unicode = db.query(columns + " ORDER BY rowid");
	function search(sessions, { query, cwd, role, extras, limit }, cancelled = () => false) {
		const allowed = new Map();
		const catalog = new Set(sessions.map(s => s.id));
		for (const id of files.keys()) {
			if (!catalog.has(id)) { remove.run(id); files.delete(id); }
		}
		let partial = false;
		for (const session of sessions) {
			if (cancelled()) return;
			if (cwd && session.cwd !== cwd) continue;
			if (session.path) {
				try { if (sync(session).partial) partial = true; }
				catch { partial = true; continue; }
			}
			allowed.set(session.id, session);
		}
		const groups = new Map();
		const pattern = literalPattern(query);
		let previousSession, previousMessage, offset;
		function collect(sid, mid, messageRole, kind, body) {
			const session = allowed.get(sid);
			if (!session || (role !== "all" && messageRole !== role)) return;
			const hit = findMessage({ id: mid, role: messageRole, text: body }, pattern);
			if (!hit) return;
			if (previousSession !== sid || previousMessage !== mid) offset = 0;
			previousSession = sid;
			previousMessage = mid;
			const occurrence = offset;
			offset += hit.count;
			const extra = kind === "thinking" || kind === "tool";
			if (extra && !extras) return;
			const score = (extra ? 0 : kind === "user" ? 4 : 3) + (body.trim().length === query.length ? 2 : 0);
			const prior = groups.get(sid);
			const count = (prior?.count ?? 0) + hit.count;
			if (prior && (prior.score > score || (prior.score === score && prior.hit.id === mid))) {
				prior.count = count;
			} else {
				groups.set(sid, { sessionId: sid, hit, occurrence, count, score, kind });
			}
		}
		const rows = [...query].length >= 3 ? lookup.iterate('"' + query.replaceAll('"', '""') + '"') :
			query.toLowerCase() === query.toUpperCase() ? short.iterate(query) : unicode.iterate();
		for (const { sid, mid, role: messageRole, kind, body } of rows) {
			if (cancelled()) return;
			if (allowed.get(sid)?.path && files.get(sid)?.active.has(mid)) collect(sid, mid, messageRole, kind, body);
		}
		for (const session of allowed.values()) {
			for (const msg of session.live ?? []) {
				if (!msg?.id || (session.path && files.get(session.id)?.parents.has(msg.id))) continue;
				parts(msg, (kind, body) => {
					if (typeof body === "string") collect(session.id, msg.id, msg.role, kind, body);
				});
			}
		}
		const sorted = [...groups.values()].sort((a, b) => b.score - a.score ||
			allowed.get(b.sessionId).modified - allowed.get(a.sessionId).modified);
		return { hits: sorted.slice(0, limit).map(({ score, ...item }) => item), total: sorted.length, partial };
	}
	return { search, forget(id) { remove.run(id); files.delete(id); }, close: () => db.close() };
}
