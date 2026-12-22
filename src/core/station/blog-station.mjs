// BlogStation: one shared SSOT blog per blog id (root session id).
//
// Ticket Station Method:
// - Strictly synchronous: zero async/await, zero disk I/O of its own.
// - Compute -> Persist (sync port) -> Commit -> Tail Dispatch.
//   The persist port runs before commit, so a failed write leaves the
//   station untouched and the tool reports the error.
// - Every main/sub session of one root session shares this instance, so
//   serial numbers live in one namespace. Each change broadcasts to other
//   sessions through the host broadcast port.

import {
	activeEntries,
	byteLength,
	encodeBlogLine,
	isBlogId,
	normalizeBlogText,
	validateBlogHindsightShape,
} from "../domain/blog.mjs";

function failure(code, message) {
	return Object.freeze({ ok: false, code, message });
}

function sourceLabelOf(sourceKey) {
	if (typeof sourceKey === "string" && sourceKey.trim() !== "") return sourceKey.trim();
	if (sourceKey && typeof sourceKey === "object") {
		const candidate = sourceKey.sessionId ?? sourceKey.label ?? sourceKey.id;
		if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim();
	}
	return "session";
}

export class BlogStation {
	constructor({ blogId, restored = null, ports = {} } = {}) {
		if (typeof blogId !== "string" || blogId === "") {
			throw new TypeError("BlogStation requires a non-empty blogId.");
		}
		this.blogId = blogId;
		this.ports = ports;
		this.entries = new Map();
		for (const entry of restored?.entries ?? []) {
			this.entries.set(entry.id, { ...entry });
		}
		this.nextId = Number.isSafeInteger(restored?.nextId) && restored.nextId > 0 ? restored.nextId : 1;
		this.size = Number.isSafeInteger(restored?.size) && restored.size >= 0 ? restored.size : 0;
		this.needsNewline = restored?.needsNewline === true;
	}

	// -- Queries --------------------------------------------------------------

	activeEntries() {
		return activeEntries([...this.entries.values()].sort((left, right) => left.id - right.id));
	}

	activeDirectory() {
		return Object.freeze(this.activeEntries().map((entry) => Object.freeze({ id: entry.id, q: entry.q })));
	}

	get(id) {
		if (!isBlogId(id)) return null;
		const entry = this.entries.get(id);
		if (!entry || entry.removed === true) return null;
		return Object.freeze({ id: entry.id, q: entry.q, a: entry.a });
	}

	// -- BlogHindsight validation & atomic batch update -----------------------

	validateHindsight(hindsight) {
		const shape = validateBlogHindsightShape(hindsight);
		if (!shape.ok) return shape;
		for (const id of shape.keep) {
			if (!this.entries.has(id)) return failure("UNKNOWN_BLOG_ID", `No blog entry #${id}.`);
		}
		return shape;
	}

	applyHindsight(hindsight, { sourceKey = null } = {}) {
		const validated = this.validateHindsight(hindsight);
		if (!validated.ok) return validated;
		const keepSet = new Set(validated.keep);
		const sorted = [...this.entries.values()].sort((left, right) => left.id - right.id);
		const dropIds = sorted
			.filter((entry) => entry.removed !== true && !keepSet.has(entry.id))
			.map((entry) => entry.id);
		const reviveIds = sorted
			.filter((entry) => entry.removed === true && keepSet.has(entry.id))
			.map((entry) => entry.id);

		// Pre-encode every appended line and write them in one appendText call.
		const appended = [];
		if (validated.append.length > 0) {
			let nextId = this.nextId;
			const prefix = this.needsNewline ? "\n" : "";
			let lineStart = this.size + prefix.length;
			let text = prefix;
			for (const item of validated.append) {
				const id = nextId;
				nextId += 1;
				const encoded = encodeBlogLine({ id, q: item.q, a: item.a });
				appended.push({
					id,
					q: item.q,
					a: item.a,
					offset: lineStart + encoded.removedOffset,
					bytes: encoded.bytes,
					line: encoded.line,
				});
				text += encoded.line;
				lineStart += encoded.bytes;
			}
			try {
				this.ports.appendText?.(text);
			} catch (error) {
				return failure("BLOG_WRITE_FAILED", String(error?.message ?? error));
			}
			for (const entry of appended) {
				this.entries.set(entry.id, {
					id: entry.id,
					q: entry.q,
					a: entry.a,
					removed: false,
					offset: entry.offset,
				});
			}
			this.nextId = nextId;
			this.size = lineStart;
			this.needsNewline = false;
		}

		const dropped = [];
		for (const id of dropIds) {
			const res = this.drop(id, { source: sourceKey });
			if (!res.ok) return res;
			dropped.push(res.id);
		}
		const revived = [];
		for (const id of reviveIds) {
			const res = this.revive(id, { source: sourceKey });
			if (!res.ok) return res;
			revived.push(res.id);
		}
		for (const entry of appended) {
			this.broadcast(sourceKey, { op: "append", id: entry.id, q: entry.q, a: entry.a });
		}
		return Object.freeze({
			ok: true,
			appended: Object.freeze(appended.map((entry) => entry.id)),
			dropped: Object.freeze(dropped),
			revived: Object.freeze(revived),
			active: this.activeDirectory(),
		});
	}

	// -- Commands -------------------------------------------------------------

	append(q, a, { source = null } = {}) {
		const question = normalizeBlogText(q);
		const answer = normalizeBlogText(a);
		if (question === null || answer === null) {
			return failure("INVALID_BLOG_ENTRY", "blog append needs a non-empty q and a non-empty a.");
		}
		const id = this.nextId;
		const encoded = encodeBlogLine({ id, q: question, a: answer });
		const prefix = this.needsNewline ? "\n" : "";
		const lineStart = this.size + prefix.length;
		try {
			this.ports.appendText?.(prefix + encoded.line);
		} catch (error) {
			return failure("BLOG_WRITE_FAILED", String(error?.message ?? error));
		}
		this.entries.set(id, { id, q: question, a: answer, removed: false, offset: lineStart + encoded.removedOffset });
		this.nextId = id + 1;
		this.size = lineStart + encoded.bytes;
		this.needsNewline = false;
		this.broadcast(source, { op: "append", id, q: question, a: answer });
		return Object.freeze({ ok: true, id });
	}

	drop(id, { source = null } = {}) {
		if (!isBlogId(id)) return failure("INVALID_BLOG_ID", "blog drop needs a positive integer id.");
		const entry = this.entries.get(id);
		if (!entry) return failure("UNKNOWN_BLOG_ID", `No blog entry #${id}.`);
		if (entry.removed) return Object.freeze({ ok: true, id, already: true });
		try {
			if (Number.isSafeInteger(entry.offset)) {
				this.ports.patchRemoved?.(entry.offset, true);
			} else {
				// Non-canonical line: append a tombstone instead of patching.
				const prefix = this.needsNewline ? "\n" : "";
				const tombstone = `${JSON.stringify({ id, q: entry.q, a: entry.a, removed: 1 })}\n`;
				this.ports.appendText?.(prefix + tombstone);
				this.size += prefix.length + byteLength(tombstone);
				this.needsNewline = false;
			}
		} catch (error) {
			return failure("BLOG_WRITE_FAILED", String(error?.message ?? error));
		}
		this.entries.set(id, { ...entry, removed: true });
		this.broadcast(source, { op: "drop", id, q: entry.q });
		return Object.freeze({ ok: true, id, already: false });
	}

	revive(id, { source = null } = {}) {
		if (!isBlogId(id)) return failure("INVALID_BLOG_ID", "blog revive needs a positive integer id.");
		const entry = this.entries.get(id);
		if (!entry) return failure("UNKNOWN_BLOG_ID", `No blog entry #${id}.`);
		if (!entry.removed) return Object.freeze({ ok: true, id, already: true });
		let nextOffset = entry.offset;
		try {
			if (Number.isSafeInteger(entry.offset)) {
				this.ports.patchRemoved?.(entry.offset, false);
			} else {
				const encoded = encodeBlogLine({ id, q: entry.q, a: entry.a });
				const prefix = this.needsNewline ? "\n" : "";
				const lineStart = this.size + prefix.length;
				this.ports.appendText?.(prefix + encoded.line);
				this.size = lineStart + encoded.bytes;
				this.needsNewline = false;
				nextOffset = lineStart + encoded.removedOffset;
			}
		} catch (error) {
			return failure("BLOG_WRITE_FAILED", String(error?.message ?? error));
		}
		this.entries.set(id, { ...entry, removed: false, offset: nextOffset });
		this.broadcast(source, { op: "append", id, q: entry.q, a: entry.a });
		return Object.freeze({ ok: true, id, already: false });
	}

	// Legacy single-append helper kept for focused BlogStation unit tests.
	update(appendEntry, keepIds, { source = null } = {}) {
		const question = normalizeBlogText(appendEntry?.q);
		const answer = normalizeBlogText(appendEntry?.a);
		if (question === null || answer === null) {
			return failure("INVALID_BLOG_ENTRY", "blog append needs a non-empty q and a non-empty a.");
		}
		if (!Array.isArray(keepIds)) {
			return failure("INVALID_BLOG_ID", "blog keep is required and must be an array of positive integer ids (use [] to drop all existing entries).");
		}
		for (const id of keepIds) {
			if (!isBlogId(id)) return failure("INVALID_BLOG_ID", "blog keep needs positive integer ids.");
			if (!this.entries.has(id)) return failure("UNKNOWN_BLOG_ID", `No blog entry #${id}.`);
		}
		const keepSet = new Set(keepIds);
		const dropIds = [...this.entries.values()]
			.filter((entry) => entry.removed !== true && !keepSet.has(entry.id))
			.sort((left, right) => left.id - right.id)
			.map((entry) => entry.id);
		const reviveIds = [...this.entries.values()]
			.filter((entry) => entry.removed === true && keepSet.has(entry.id))
			.sort((left, right) => left.id - right.id)
			.map((entry) => entry.id);
		const dropped = [];
		for (const id of dropIds) {
			const res = this.drop(id, { source });
			if (!res.ok) return res;
			dropped.push({ id: res.id, already: res.already });
		}
		const revived = [];
		for (const id of reviveIds) {
			const res = this.revive(id, { source });
			if (!res.ok) return res;
			revived.push({ id: res.id, already: res.already });
		}
		const appended = this.append(question, answer, { source });
		if (!appended.ok) return appended;
		return Object.freeze({ ok: true, id: appended.id, dropped, revived });
	}

	// -- Tail dispatch --------------------------------------------------------

	broadcast(sourceKey, change) {
		const payload = {
			...change,
			...(change.source === undefined ? { source: sourceLabelOf(sourceKey) } : {}),
		};
		try {
			this.ports.broadcastToSolvers?.(payload, sourceKey);
		} catch (error) {
			this.ports.report?.("blog", error, { phase: "broadcast" });
		}
	}
}
