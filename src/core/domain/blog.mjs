// Pure synchronous SSOT blog domain (zero I/O, never mutates its inputs).
//
// The blog is the shared q&a list kept by background bloggers (native omp
// advisors promoted to Advisor+Blogger). On disk it is `.agents/blog/<id>.jsonl`,
// one entry per line in canonical key order:
//   {"id":N,"q":"...","a":"...","removed":0}
// A drop flips the single `removed` digit 0 -> 1 in place. Both digits are one
// byte, so the line keeps its length and the file is never rewritten.

export const BLOG_SNAPSHOT_START = "<!-- herdchestra:blog-snapshot v1 -->";
export const BLOG_SNAPSHOT_END = "<!-- /herdchestra:blog-snapshot -->";
export const BLOGGER_PROMPT_START = "<!-- herdchestra:blogger v1 -->";
export const BLOGGER_PROMPT_END = "<!-- /herdchestra:blogger -->";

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

export function blogFileName(blogId) {
	const safe = String(blogId ?? "")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `${safe || "session"}.jsonl`;
}

// True for any path (optionally carrying a `:range`/`:raw` read selector) that
// names a blog JSONL file. Raw reads of these files are refused: they show
// removed rows and drown the reader in JSON noise; the `blog` skill uses jq.
export function isBlogJsonlPath(path) {
	if (typeof path !== "string" || path === "") return false;
	return BLOG_PATH_RE.test(path.trim());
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
			removed: removed || previous?.removed === true,
			offset: removed ? null : canonicalRemovedOffset(rawLine, start),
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

function indentContinuation(text) {
	return String(text).replace(/\n/g, "\n   ");
}

export function renderBlogEntries(entries) {
	const list = Array.isArray(entries) ? entries : [];
	if (list.length === 0) return "(empty)";
	return list
		.map((entry) => `#${entry.id} Q: ${indentContinuation(entry.q)}\n   A: ${indentContinuation(entry.a)}`)
		.join("\n");
}

// The "AGENTS.md appendix" every main/sub session carries. It is always the
// blog as frozen at that session's latest compaction, never the live list.
export function renderSnapshotBlock(entries) {
	const list = Array.isArray(entries) ? entries : [];
	if (list.length === 0) return "";
	return [
		BLOG_SNAPSHOT_START,
		"## SSOT blog (snapshot at the latest context compaction)",
		"Background bloggers keep this q&a list as the single source of truth of the conversation. It was frozen at the latest compaction and may lag behind later turns; trust newer evidence in the conversation over it.",
		"",
		renderBlogEntries(list),
		BLOG_SNAPSHOT_END,
	].join("\n");
}

function escapeAttribute(value) {
	return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

const BLOGGER_DUTY = [
	"## You are also the SSOT blogger",
	"Besides advising, you keep the shared SSOT blog: a q&a list that must faithfully state the single source of truth of this conversation as of now. Aim at the present, not at the path that led here.",
	"- Tools: `BlogAppend(q, a)` appends one entry at the end and returns its serial number; `BlogDrop(id)` drops any entry by serial number. To revise an entry, drop it and append the new truth.",
	"- Ingest everything that is not transient: what the user says, what the agent does and answers, reserves and pending work, project facts, hints, goals and tasks, valid knowledge, 5W1H, methodology, decisions and their reasons. Drop entries that became false, stale, or superseded.",
	"- Call the tools as many times as each update needs; more calls are encouraged. Blog before you finish a review: a turn that only calls `advise` ends it.",
	"- The main session and its subagents share one blog and one serial-number namespace. Changes by other bloggers reach you as `<blog-broadcast source=… op=… id=…>` steers; your own changes are not echoed back.",
	"- There is no read tool for the blog on purpose. The list below is the blog when your context began; track the current state from it, your own calls, and the broadcasts. Never raw-read `.agents/blog/*.jsonl`; if you must inspect it, use jq as the `blog` skill teaches.",
	"- Keep each q short and searchable and each a self-contained and exact. Advice to the agent still goes through `advise`; blogging never replaces it.",
].join("\n");

// System-prompt block for one blogger: its duties plus the live list at the
// moment its own context (re)starts.
export function renderBloggerBlock(entries) {
	return [
		BLOGGER_PROMPT_START,
		BLOGGER_DUTY,
		"",
		"### Blog when your context began",
		renderBlogEntries(entries),
		BLOGGER_PROMPT_END,
	].join("\n");
}

// Steer text for every blogger except the one that made the change.
export function formatBlogBroadcast({ op, id, q = null, a = null, source = "unknown" }) {
	const head = `<blog-broadcast source="${escapeAttribute(source)}" op="${escapeAttribute(op)}" id="${id}">`;
	const body = op === "append"
		? `Q: ${q ?? ""}\nA: ${a ?? ""}`
		: q !== null
			? `Dropped #${id} (Q: ${q})`
			: `Dropped #${id}`;
	return `${head}\n${body}\n</blog-broadcast>`;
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
