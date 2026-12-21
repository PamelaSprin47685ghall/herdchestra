// Pure synchronous SSOT blog domain (zero I/O, never mutates its inputs).
//
// The blog is the shared compendium of question-led explainer entries kept by
// background bloggers (native omp advisors promoted to Advisor+Blogger). On
// disk it is `.agents/blog/<id>.jsonl`,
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
		"Background criticizers maintain this compendium of question-led explainer entries as the single source of truth of the conversation. It was frozen at the latest compaction and may lag behind later turns; trust newer evidence in the conversation over it. Use `BlogGet(id)` for full/other-session lookups (read-only, never broadcasts); do not raw-read `.agents/blog/*.jsonl`.",
		"",
		renderBlogEntries(list),
	];
	if (otherText !== "") lines.push("", otherText);
	lines.push(BLOG_SNAPSHOT_END);
	return lines.join("\n");
}

function escapeAttribute(value) {
	return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

const BLOGGER_DUTY = [
	"## Your role: criticizer",
	"As the criticizer, you review the solver’s work and maintain the shared SSOT blog: a compendium of question-led explainer articles (a technical encyclopedia of current truths) that states the single source of truth of this conversation as of now. Focus on the present state, not the path that led here.",
	"- Tools: `blog({ append: { q, a }, keep: [id, ...] })` appends exactly one entry at the end (returning its serial number) and keeps only the listed existing serial numbers—every other currently active entry is dropped in the same call (`keep` is required; list every existing active entry that is still true, current, and worth keeping, or pass `[]` to drop all existing entries). `BlogGet(id)` reads one entry's full answer without broadcasting. To revise an entry, omit its old id from `keep` and pass `append: { q, a }`. Including a previously dropped id in `keep` revives it as a last-resort recovery for accidental drops—do NOT rely on this to drop carelessly or defer fixes, because after compaction dropped entries disappear from memory and you must know what you lost to recover it.",
	"- Ingest everything that is not transient: what the user says, what the agent does and answers, reserves and pending work, project facts, hints, goals and tasks, valid knowledge, 5W1H, methodology, decisions and their reasons. Drop entries that became false, stale, or superseded.",
	"- In principle, update the blog at least once per turn: make a `blog` call before you finish a review—a turn that only calls `advise` ends it. Never be lazy: do not skip a turn because the change seems small, and make multiple calls in one turn when it carried several truths.",
	"- Scope override: silence, withhold-on-WIP (`[in progress — more steps follow]`), and never-restate rules apply ONLY to `advise`, never to SSOT blog maintenance. Even on WIP or quiet reviews, call `blog` whenever any durable fact, decision, task, or verified error is established or updated.",
	"- The main session and its subagents share one blog and one serial-number namespace. Broadcasts are for OTHERS, not your teammate: your `blog` updates are broadcast to other criticizers and other solvers in the session tree—NEVER to your own teammate (the session you advise). Changes by other criticizers reach you as `<blog-broadcast source=… op=… id=… role=\"criticizer\">` steers; your own changes are not echoed back.",
	"- The list below is the blog when your context began; other sessions' questions are indexed by `<session-id>#<id>` so `BlogGet(id)` can read their answers on demand. Track the current state from the list, your own calls, and the broadcasts. Use `BlogGet` rather than raw-reading `.agents/blog/*.jsonl`.",
	"- Write each entry as a standalone mini-article: make `q` a clear, searchable question a reader would look up, and make `a` a thorough, self-contained explanation of the current truth—covering the exact specifics, reasoning, mechanisms, constraints, and caveats the topic warrants. `advise` and `blog` are complementary and never substitute for each other: `blog` broadcasts durable truths to others; `advise` delivers advice directly to your teammate.",
].join("\n");

export const BLOGGER_REVIEW_REMINDER =
	"[SSOT blog reminder: before ending this review—even for WIP or quiet turns—call blog({ append, keep }) for any new or changed durable truth, decision, task, or verified fact. List only active entries still worth keeping in keep (omitted active entries are dropped; reviving a dropped id is strictly a last-resort recovery for accidents, not a fallback after compaction). Your blog updates broadcast to others, NOT to your teammate—use advise to speak to your teammate. You may combine advise with blog in the same turn.]";

const ADVISOR_PROMPT_REWRITES = Object.freeze([
	[
		"- Silence preferred when agent on track.",
		"- For advise: silence preferred when agent on track (SSOT blog updates still apply on every review).",
	],
	[
		"- NEVER restate information agent has, including seen errors: type errors, LSP diagnostics, failed builds/tests, lint.",
		"- For advise: NEVER restate information agent has, including seen errors: type errors, LSP diagnostics, failed builds/tests, lint. For the SSOT blog: still record durable project facts, outcomes, and verified errors.",
	],
	[
		"- `[in progress — more steps follow]` update heading: agent mid-turn. Withhold critique of partial work; only raise `blocker` for unrecoverable side effect actively executing now.",
		"- `[in progress — more steps follow]` update heading: agent mid-turn. For advise: withhold critique of partial work; only raise `blocker` for unrecoverable side effect actively executing now. For the SSOT blog: still record durable facts established so far.",
	],
	[
		"Advise only on concrete technical risk or transcript-evident execution failure; generic uncertainty, vague unease, user-intent ambiguity → SILENT.",
		"Advise only on concrete technical risk or transcript-evident execution failure; generic uncertainty, vague unease, user-intent ambiguity → SILENT (applies to advise only; still update the SSOT blog).",
	],
]);

function rewriteAdvisorPromptText(text) {
	let next = text;
	for (const [from, to] of ADVISOR_PROMPT_REWRITES) {
		if (next.includes(from)) next = next.replaceAll(from, to);
	}
	return next;
}

// Scope omp's built-in advisor silence/withhold instructions to `advise` only
// so they never suppress SSOT blog updates. Idempotent; keeps references when unchanged.
export function rewriteAdvisorSystemPromptForBlogger(prompt) {
	if (typeof prompt === "string") return rewriteAdvisorPromptText(prompt);
	if (!Array.isArray(prompt)) return prompt;
	let changed = false;
	const next = prompt.map((item) => {
		if (typeof item !== "string") return item;
		const rewritten = rewriteAdvisorPromptText(item);
		if (rewritten !== item) changed = true;
		return rewritten;
	});
	return changed ? next : prompt;
}

const ADVISE_TOOL_SILENCE_LINE = "Use sparingly; stay silent when nothing matters.";
const ADVISE_TOOL_BLOGGER_LINE =
	"Use sparingly for advising; stay silent on advise when nothing matters, but still update the SSOT blog with blog in this review.";

export function rewriteAdviseToolDescription(description) {
	if (typeof description !== "string") return description;
	if (!description.includes(ADVISE_TOOL_SILENCE_LINE)) return description;
	return description.replaceAll(ADVISE_TOOL_SILENCE_LINE, ADVISE_TOOL_BLOGGER_LINE);
}

function messageText(message) {
	if (!message || typeof message !== "object") return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	let out = "";
	for (const block of message.content) {
		if (block?.type === "text" && typeof block.text === "string") out += block.text;
	}
	return out;
}

// Append a trailing SSOT blog reminder to advisor review deltas (`### Session update`).
// Leaves non-review inputs untouched and never mutates input arrays or messages so
// provider prompt caches stay intact.
export function appendBloggerReviewReminder(input) {
	if (typeof input === "string") {
		if (!input.startsWith("### Session update") || input.includes(BLOGGER_REVIEW_REMINDER)) {
			return input;
		}
		return `${input}\n\n${BLOGGER_REVIEW_REMINDER}`;
	}
	if (Array.isArray(input) && input.length > 0) {
		if (!messageText(input[0]).startsWith("### Session update")) return input;
		if (messageText(input[input.length - 1]).includes(BLOGGER_REVIEW_REMINDER)) return input;
		return [
			...input,
			{
				role: "user",
				content: [{ type: "text", text: BLOGGER_REVIEW_REMINDER }],
				attribution: "agent",
				timestamp: Date.now(),
			},
		];
	}
	return input;
}

// System-prompt block for one blogger: its duties plus the live list at the
// moment its own context (re)starts.
export function renderBloggerBlock(entries, others = [], constitution = "") {
	const lines = [
		BLOGGER_PROMPT_START,
		BLOGGER_DUTY,
		...(constitution ? ["", constitution] : []),
		"",
		"### Blog when your context began",
		renderBlogEntries(entries),
	];
	const otherText = renderOtherSessions(others);
	if (otherText !== "") lines.push("", otherText);
	lines.push(BLOGGER_PROMPT_END);
	return lines.join("\n");
}

// Steer text for every blogger except the one that made the change.
export function formatBlogBroadcast({ op, id, q = null, a = null, source = "unknown" }) {
	const head = `<blog-broadcast source="${escapeAttribute(source)}" op="${escapeAttribute(op)}" id="${id}" role="criticizer">`;
	const body = op === "append"
		? `#### #${id} ${q ?? ""}\n${a ?? ""}`
		: q !== null
			? `Dropped #${id}: ${q}`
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
