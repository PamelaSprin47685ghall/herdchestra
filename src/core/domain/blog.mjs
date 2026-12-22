// Pure synchronous SSOT blog domain (zero I/O, never mutates its inputs).
//
// The blog is the shared compendium of question-led explainer entries kept by
// the session tree via `todo(..., blogHindsight: { keep, append })`. On disk it
// is `.agents/blog/<id>.jsonl`, one entry per line in canonical key order:
//   {"id":N,"q":"...","a":"...","removed":0}
// A drop flips the single `removed` digit 0 -> 1 in place. Both digits are one
// byte, so the line keeps its length and the file is never rewritten.

export const BLOG_SNAPSHOT_START = "<!-- herdchestra:blog-snapshot v1 -->";
export const BLOG_SNAPSHOT_END = "<!-- /herdchestra:blog-snapshot -->";

const encoder = new TextEncoder();
const BLOG_PATH_RE = /(?:^|[\\/])\.agents[\\/]blog[\\/][^\\/]+\.jsonl(?::[^\\/]*)?$/;

export function byteLength(text) {
	return encoder.encode(String(text)).length;
}

export function normalizeBlogText(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}

export function isBlogId(value) {
	return Number.isSafeInteger(value) && value > 0;
}

const BLOG_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isBlogSessionId(value) {
	return typeof value === "string" && BLOG_SESSION_ID_RE.test(value);
}

const INVALID_BLOG_REF = Object.freeze({ ok: false, blogId: null, id: null });

// Parse a BlogGet id: a current-blog serial (`12`, `#12`) or a qualified
// other-session ref (`<session-id>#12`).
export function parseBlogEntryRef(value) {
	if (typeof value === "number") {
		return isBlogId(value) ? Object.freeze({ ok: true, blogId: null, id: value }) : INVALID_BLOG_REF;
	}
	if (typeof value !== "string") return INVALID_BLOG_REF;
	const text = value.trim();
	const plain = /^#?(\d+)$/.exec(text);
	if (plain) {
		const id = Number(plain[1]);
		return isBlogId(id) ? Object.freeze({ ok: true, blogId: null, id }) : INVALID_BLOG_REF;
	}
	const qualified = /^([^#\s]+)#(\d+)$/.exec(text);
	if (!qualified) return INVALID_BLOG_REF;
	const blogId = qualified[1];
	const id = Number(qualified[2]);
	if (!isBlogSessionId(blogId) || !isBlogId(id)) return INVALID_BLOG_REF;
	return Object.freeze({ ok: true, blogId, id });
}

export function blogFileName(blogId) {
	const safe = String(blogId ?? "")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `${safe || "session"}.jsonl`;
}

// True for any path (optionally carrying a `:range`/`:raw` read selector) that
// names a blog JSONL file. Raw reads of these files are refused: they show
// removed rows and drown the reader in JSON noise; use the BlogGet tool.
export function isBlogJsonlPath(path) {
	if (typeof path !== "string" || path === "") return false;
	return BLOG_PATH_RE.test(path.trim());
}

// Validate the required `todo` parameter shape:
//   { keep: number[], append: Array<{ q, a }> }
// Both fields are required; `append` may be empty and `keep` may be empty.
export function validateBlogHindsightShape(hindsight) {
	if (!hindsight || typeof hindsight !== "object" || Array.isArray(hindsight)) {
		return Object.freeze({ ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight must be an object with keep and append arrays." });
	}
	if (!Object.hasOwn(hindsight, "keep") || !Array.isArray(hindsight.keep)) {
		return Object.freeze({ ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.keep is required and must be an array of positive integer ids." });
	}
	if (!Object.hasOwn(hindsight, "append") || !Array.isArray(hindsight.append)) {
		return Object.freeze({ ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.append is required and must be an array of { q, a } entries." });
	}
	const keep = [];
	for (const id of hindsight.keep) {
		if (!isBlogId(id)) {
			return Object.freeze({ ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.keep needs positive integer ids." });
		}
		keep.push(id);
	}
	const append = [];
	for (const entry of hindsight.append) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return Object.freeze({ ok: false, code: "INVALID_BLOG_ENTRY", message: "blogHindsight.append entries must be { q, a } objects." });
		}
		const q = normalizeBlogText(entry.q);
		const a = normalizeBlogText(entry.a);
		if (q === null || a === null) {
			return Object.freeze({ ok: false, code: "INVALID_BLOG_ENTRY", message: "blogHindsight.append entries need a non-empty q and a non-empty a." });
		}
		append.push(Object.freeze({ q, a }));
	}
	return Object.freeze({ ok: true, keep: Object.freeze(keep), append: Object.freeze(append) });
}

// Encode one canonical line. `removedOffset` is the byte index of the
// `removed` digit relative to the line start: the line always ends `0}\n`.
export function encodeBlogLine({ id, q, a }) {
	const line = `${JSON.stringify({ id, q, a, removed: 0 })}\n`;
	const bytes = byteLength(line);
	return Object.freeze({ line, bytes, removedOffset: bytes - 3 });
}

function canonicalRemovedOffset(rawLine, start) {
	// Only a canonical line ending in `"removed":0}` / `"removed":1}` has a
	// patchable digit; anything hand-edited gets no offset (drop then appends).
	if (!/"removed":[01]\}$/.test(rawLine)) return null;
	return start + byteLength(rawLine) - 2;
}

// Parse a whole blog file. Later lines with the same id override earlier ones;
// a `removed:1` line for an id removes it. Unparseable lines are skipped.
// A later `removed:0` line revives an earlier `removed:1` entry.
export function parseBlogJsonl(text) {
	const source = typeof text === "string" ? text : "";
	const byId = new Map();
	let maxId = 0;
	let offset = 0;
	const lines = source.split("\n");
	for (let index = 0; index < lines.length; index += 1) {
		const rawLine = lines[index];
		const start = offset;
		const isLast = index === lines.length - 1;
		offset += byteLength(rawLine) + (isLast ? 0 : 1);
		if (rawLine.trim() === "") continue;
		let parsed;
		try {
			parsed = JSON.parse(rawLine);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || !isBlogId(parsed.id)) continue;
		maxId = Math.max(maxId, parsed.id);
		const removed = parsed.removed === 1 || parsed.removed === true;
		const previous = byId.get(parsed.id);
		const q = typeof parsed.q === "string" ? parsed.q : previous?.q ?? "";
		const a = typeof parsed.a === "string" ? parsed.a : previous?.a ?? "";
		byId.set(parsed.id, {
			id: parsed.id,
			q,
			a,
			removed,
			offset: canonicalRemovedOffset(rawLine, start),
		});
	}
	const entries = [...byId.values()].sort((left, right) => left.id - right.id).map((entry) => Object.freeze(entry));
	return Object.freeze({
		entries: Object.freeze(entries),
		nextId: maxId + 1,
		size: byteLength(source),
		needsNewline: source !== "" && !source.endsWith("\n"),
	});
}

export function activeEntries(entries) {
	return Object.freeze(
		(Array.isArray(entries) ? entries : [])
			.filter((entry) => entry && entry.removed !== true)
			.map((entry) => Object.freeze({ id: entry.id, q: entry.q, a: entry.a })),
	);
}

export function normalizeOtherEntries(entries) {
	return Object.freeze(
		(Array.isArray(entries) ? entries : [])
			.filter(
				(entry) =>
					entry &&
					isBlogSessionId(entry.blogId) &&
					isBlogId(entry.id) &&
					typeof entry.q === "string" &&
					entry.q.trim() !== "",
			)
			.map((entry) => Object.freeze({ blogId: entry.blogId, id: entry.id, q: entry.q })),
	);
}

export function renderOtherSessions(entries) {
	const list = normalizeOtherEntries(entries);
	if (list.length === 0) return "";
	const lines = ["### Other sessions (questions only — call `BlogGet(id)` for an answer)"];
	for (const entry of list) {
		const question = entry.q.replace(/\s+/g, " ").trim();
		lines.push(`- \`${entry.blogId}#${entry.id}\` ${question}`);
	}
	return lines.join("\n");
}

export function renderBlogEntries(entries) {
	const list = Array.isArray(entries) ? entries : [];
	if (list.length === 0) return "(empty)";
	return list
		.map((entry) => `#### #${entry.id} ${entry.q}\n${entry.a}`)
		.join("\n\n");
}

// The "AGENTS.md appendix" every main/sub session carries. It is always the
// blog as frozen at that session's latest compaction, never the live list.
export function renderSnapshotBlock(entries, others = []) {
	const list = Array.isArray(entries) ? entries : [];
	const otherText = renderOtherSessions(others);
	if (list.length === 0 && otherText === "") return "";
	const lines = [
		BLOG_SNAPSHOT_START,
		"## SSOT blog (snapshot at the latest context compaction)",
		"Maintained via `todo(..., blogHindsight: { keep, append })`; this compendium of question-led explainer entries is the single source of truth of the conversation. It was frozen at the latest compaction and may lag behind later turns; trust newer evidence in the conversation over it. Use `BlogGet(id)` for full/other-session lookups (read-only, never broadcasts); do not raw-read `.agents/blog/*.jsonl`.",
		"",
		renderBlogEntries(list),
	];
	if (otherText !== "") lines.push("", otherText);
	lines.push(BLOG_SNAPSHOT_END);
	return lines.join("\n");
}

function stripBlock(text, start, end) {
	const from = text.indexOf(start);
	if (from < 0) return text;
	const to = text.indexOf(end, from + start.length);
	if (to < 0) return text;
	const before = text.slice(0, from).replace(/\n+$/, "");
	const after = text.slice(to + end.length).replace(/^\n+/, "");
	if (before && after) return `${before}\n\n${after}`;
	return before || after;
}

// Replace (or remove, when `block` is empty) one managed block inside a system
// prompt given as a string or an array of blocks. New blocks go last, after the
// project context files, as their appendix. Returns the same reference when
// nothing changes so callers can detect a no-op.
export function injectManagedBlock(prompt, start, end, block) {
	const text = typeof block === "string" ? block : "";
	if (typeof prompt === "string") {
		const stripped = stripBlock(prompt, start, end);
		const next = text === "" ? stripped : stripped ? `${stripped}\n\n${text}` : text;
		return next === prompt ? prompt : next;
	}
	if (!Array.isArray(prompt)) return prompt;
	const index = prompt.findIndex((item) => typeof item === "string" && item.includes(start));
	if (index < 0) return text === "" ? prompt : [...prompt, text];
	const current = prompt[index];
	const stripped = stripBlock(current, start, end);
	const replacement = text === "" ? stripped : stripped ? `${stripped}\n\n${text}` : text;
	if (replacement === current) return prompt;
	const copy = prompt.slice();
	if (replacement === "") copy.splice(index, 1);
	else copy[index] = replacement;
	return copy;
}
