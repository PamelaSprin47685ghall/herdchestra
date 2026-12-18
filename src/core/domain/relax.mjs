// Pure synchronous context-relaxation domain module (zero I/O, zero mutation).
//
// Lets the model declare per-tool-call retention rules via a single-line-per-entry
// numbered list `ol` covering only tool calls visible before this call (invisible
// calls—earlier `none`, compacted away, `excludeFromContext`, parked `goal`, or
// the current turn itself and its same-turn siblings—take no number and do not
// participate in alignment; already-replaced calls stay visible and keep their
// number). Each entry splits at its first delimiter into `<tool>` and `<value>`:
//   - `none`: hide both the tool call and its tool result immediately
//   - `compact <rank> <note>`: defer replacing the tool result with
//     `REPLACED BY RELAX -- <note>` until pre-compaction preprocessing activates
//     it. Ranks are distinct integers in 1..N (N = visible calls before this
//     call; higher = more important; `none` entries omit their rank), secretly
//     normalized to a 0.0..1.0 importance score for merge/activation ordering.
//
// Entries align against the tool-call sequence visible before this call via
// minimum edit distance (with ordinal proximity tie-breaking) and merge
// monotonically: `none` absorbs every later rule, and between two `compact`
// rules the lower importance and the newer note win without ever restoring
// dropped raw output.

import { withoutParkedGoal } from "./transcript.mjs";

export const RELAX_NONE = Object.freeze({ kind: "none" });
export const RELAX_REPLACE_PREFIX = "REPLACED BY RELAX -- ";
export const RELAX_DEFAULT_COMPACT_IMPORTANCE = 0.5;
export const RELAX_COMPACT_TARGET_FRACTION = 1 / 3;
// Tool-result annotation separator: NUL (U+0000) + BOM (U+FEFF). The pair
// cannot occur in ordinary tool output text, so everything after it in the
// final text block is machine-appended annotation, never tool payload.
export const RELAX_ANNOTATION_SEPARATOR = "\0\uFEFF";
export const RELAX_COUNT_MISMATCH_CODE = "RELAX_COUNT_MISMATCH";
export const RELAX_INVALID_RANK_CODE = "INVALID_RELAX_RANK";

const LEADING_INDEX_RE = /^\s*(?:(?:#|\[)?(\d+)\s*[.):、\]]\s*|[-*•]\s+)/;
const CODE_FENCE_RE = /^```/;
const COMMENT_LINE_RE = /^(?:\/\/|#\s)/;
const FIRST_SEPARATOR_RE = /\s*(?:=>|->|→|[,，|]|：|:(?=\s))\s*|\s+[—–-]\s+/;
const COMPACT_VALUE_RE = /^compact\s+(0(?:\.\d+)?|1(?:\.0+)?|\.\d+)\s+(.+)$/;
const COMPACT_RANK_VALUE_RE = /^compact\s+([1-9]\d*)\s+(.+)$/;
const COMPACT_VALUE_LOOSE_RE = /^compact\s+(\S+)\s+(.+)$/;
const COMPACT_BARE_IMPORTANCE_RE = /^compact\s+(0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/;

function cleanToolName(raw) {
	if (typeof raw !== "string") return "";
	return raw
		.trim()
		.replace(/^[`"'([{<]+|[`"'\]]+$/g, "")
		.replace(/\(\s*\)$/, "")
		.replace(/^[`"'([{<]+|[`"')\]}>]+$/g, "")
		.trim()
		.toLowerCase();
}

export function formatRelaxReplacement(text) {
	return `${RELAX_REPLACE_PREFIX}${text}`;
}

export function formatVisibleCountNote(count) {
	const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
	return `Visible tool calls before a yield: ${n}. Your relax list must contain exactly ${n} entr${n === 1 ? "y" : "ies"}, one per visible tool call in order, each with a semantically accurate rule; never fill mechanically. For compact entries use distinct integer ranks from 1..${n} (higher = more important; none entries omit their rank). Importance is relative only: rank calls against each other, because nothing is absolutely undeletable — under pressure even the most important call can be compacted away.`;
}

// Build the annotation block appended at the end of a tool result: the
// existing advisory warning text (if any) followed by the visible-call
// count note, separated from the payload by NUL+BOM.
export function formatRelaxAnnotation({ warning = null, visibleCount = 0 } = {}) {
	const parts = [];
	if (typeof warning === "string" && warning.trim() !== "") parts.push(warning.trim());
	parts.push(formatVisibleCountNote(visibleCount));
	return `${RELAX_ANNOTATION_SEPARATOR}${parts.join("\n")}`;
}

export function appendRelaxAnnotation(result, { warning = null, visibleCount = 0 } = {}) {
	if (!result || typeof result !== "object") return result;
	const annotation = formatRelaxAnnotation({ warning, visibleCount });
	const content = Array.isArray(result.content) ? result.content : [];
	return {
		...result,
		content: [...content, { type: "text", text: annotation }],
	};
}

export function hasRelaxAnnotation(result) {
	if (!Array.isArray(result?.content)) return false;
	return result.content.some(
		(block) => typeof block?.text === "string" && block.text.startsWith(RELAX_ANNOTATION_SEPARATOR),
	);
}

function isEmptyRelaxList(rawList) {
	return typeof rawList === "string" && rawList.trim() === "";
}

function retryTargetLine(expected, nextExpected) {
	if (nextExpected !== null && nextExpected !== expected) {
		return `The rejected yield call (and its same-turn siblings) becomes visible before your next attempt: the next call needs exactly ${nextExpected} line(s) with rank range 1..${nextExpected} if no other tool calls or context changes occur. Use the latest "Visible tool calls before a yield" count annotated at the end of this tool result as authoritative.`;
	} else if (nextExpected !== null) {
		return `The rejected yield call does not add another numbered call in this context; the next call needs exactly ${nextExpected} line(s) with rank range 1..${nextExpected}. Use the latest "Visible tool calls before a yield" count annotated at the end of this tool result as authoritative.`;
	}
	return `If this rejection came from a yield call, that rejected call becomes visible before your next attempt; recount from the latest "Visible tool calls before a yield" count annotated at the end of the tool result instead of reusing ${expected}.`;
}

function countMismatchMessage(expected, actual, parsedEntries, nextExpected = null) {
	const names = parsedEntries.map((entry) => entry.tool).join(", ");
	return [
		`Relax list rejected: it must contain exactly ${expected} entr${expected === 1 ? "y" : "ies"} (one per tool call visible before this call), but ${actual} valid entr${actual === 1 ? "y was" : "ies were"} provided.`,
		names !== "" ? `Your entries named: ${names}.` : "",
		retryTargetLine(expected, nextExpected),
		`List every visible tool call exactly once, in visible order, with a semantically accurate rule for that call; never fill relax mechanically, reuse placeholder tool names, or copy one rule for every line, e.g.:\n1. <tool>, none\n2. <tool>, compact <rank> <note>`,
	].filter(Boolean).join("\n");
}

function rankMismatchMessage(visibleCount, invalid, nextExpected = null) {
	const entry = invalid.entry;
	const label =
		entry?.ordinal !== null && entry?.ordinal !== undefined
			? `entry ${entry.ordinal} (${entry.tool})`
			: `entry ${entry?.tool ?? "?"}`;
	return [
		`Relax list rejected: compact entries must use distinct integer ranks in 1..${visibleCount} (higher = more important; none entries omit their rank), but rank ${invalid.rank} at ${label} is outside 1..${visibleCount}.`,
		retryTargetLine(visibleCount, nextExpected),
		`List every visible tool call exactly once, in visible order, with semantically accurate rules; never fill relax mechanically, reuse placeholder tool names, or copy one rule for every line, e.g.:\n1. <tool>, none\n2. <tool>, compact <rank> <note>`,
	].join("\n");
}

function cleanImportance(raw) {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
	return Math.min(1, Math.max(0, raw));
}

function cleanNote(raw) {
	if (typeof raw !== "string") return null;
	const note = raw.trim().replace(/\s+/g, " ");
	if (note === "" || /[\r\n]/.test(note)) return null;
	return note;
}

export function noneRule() {
	return Object.freeze({ kind: "none" });
}

export function compactRule(importance, note, applied = false) {
	const imp = cleanImportance(importance);
	const clean = cleanNote(note);
	if (imp === null || clean === null) return null;
	return Object.freeze({ kind: "compact", importance: imp, note: clean, applied: applied === true });
}

function ruleFromString(raw) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed === "" || /[\r\n]/.test(trimmed)) return null;
	if (trimmed.toLowerCase() === "none") return noneRule();
	const strict = COMPACT_VALUE_RE.exec(trimmed);
	if (strict) return compactRule(Number(strict[1]), strict[2]);
	if (COMPACT_BARE_IMPORTANCE_RE.test(trimmed) || COMPACT_VALUE_LOOSE_RE.test(trimmed)) return null;
	return null;
}

function ruleFromObject(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const kind = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
	if (kind === "none") return noneRule();
	if (kind === "compact") return compactRule(raw.importance, raw.note, raw.applied);
	return null;
}

/**
 * Normalize one relax rule to the ADT `{ kind: "none" } |
 * { kind: "compact", importance, note, applied }`, or `null` when invalid.
 * String form accepts `none` and legacy `compact <0..1> <note>` for persisted
 * compatibility; user relax lists are parsed by `parseRelaxList` using ranks.
 */
export function normalizeRelaxRule(raw) {
	if (typeof raw === "string") return ruleFromString(raw);
	return ruleFromObject(raw);
}

export function isNoneRule(rule) {
	return normalizeRelaxRule(rule)?.kind === "none";
}

export function isCompactRule(rule) {
	return normalizeRelaxRule(rule)?.kind === "compact";
}

export function relaxRuleRank(rule) {
	const normalized = normalizeRelaxRule(rule);
	if (normalized?.kind === "none") return 0;
	if (normalized?.kind === "compact") return 1;
	return 2;
}

export function relaxRuleEquals(left, right) {
	const a = normalizeRelaxRule(left);
	const b = normalizeRelaxRule(right);
	if (a === null || b === null) return a === b;
	if (a.kind !== b.kind) return false;
	if (a.kind === "none") return true;
	return a.importance === b.importance && a.note === b.note && a.applied === b.applied;
}

/**
 * Combine an existing rule and an incoming rule monotonically:
 * `none` absorbs everything; between two `compact` rules the lower
 * importance and the newer note win, and an already-applied compact stays
 * applied. A missing/invalid side means "no restriction".
 */
export function tightestRelaxRule(existing, incoming) {
	const left = normalizeRelaxRule(existing);
	const right = normalizeRelaxRule(incoming);
	if (!left) return right;
	if (!right) return left;
	if (left.kind === "none" || right.kind === "none") return noneRule();
	return compactRule(
		Math.min(left.importance, right.importance),
		right.note,
		left.applied || right.applied,
	);
}

export function normalizeRelaxRules(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Object.freeze({});
	const out = {};
	for (const [callId, rawRule] of Object.entries(raw)) {
		if (typeof callId !== "string" || callId === "") continue;
		const rule = normalizeRelaxRule(rawRule);
		if (rule !== null) out[callId] = rule;
	}
	return Object.freeze(out);
}

export function mergeRelaxRules(existing, incoming) {
	const base = normalizeRelaxRules(existing);
	const delta = normalizeRelaxRules(incoming);
	const merged = { ...base };
	for (const [callId, nextRule] of Object.entries(delta)) {
		const tightest = tightestRelaxRule(merged[callId], nextRule);
		if (tightest !== null) merged[callId] = tightest;
	}
	return Object.freeze(merged);
}

export function cloneRelaxRule(rule) {
	const normalized = normalizeRelaxRule(rule);
	if (normalized === null) return null;
	if (normalized.kind === "none") return noneRule();
	return compactRule(normalized.importance, normalized.note, normalized.applied);
}

export function withCompactApplied(rule) {
	const normalized = normalizeRelaxRule(rule);
	if (normalized?.kind !== "compact") return normalized;
	return compactRule(normalized.importance, normalized.note, true);
}

export function withCompactPending(rule) {
	const normalized = normalizeRelaxRule(rule);
	if (normalized?.kind !== "compact") return normalized;
	return compactRule(normalized.importance, normalized.note, false);
}

function parseRelaxValue(raw) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed === "" || /[\r\n]/.test(trimmed)) return null;
	if (trimmed.toLowerCase() === "none") return noneRule();
	const match = COMPACT_RANK_VALUE_RE.exec(trimmed);
	if (match) {
		const rank = Number.parseInt(match[1], 10);
		const note = cleanNote(match[2]);
		if (!Number.isSafeInteger(rank) || rank < 1 || note === null) return null;
		return Object.freeze({ kind: "compact", rank, note });
	}
	// Legacy 0.0..1.0 list strings stay accepted silently for backward
	// compatibility; the public prompt/schema require integer ranks only.
	const legacy = COMPACT_VALUE_RE.exec(trimmed);
	if (legacy) return compactRule(Number(legacy[1]), legacy[2]);
	return null;
}

function makeParsedEntry(rawTool, rawValue) {
	const tool = cleanToolName(rawTool);
	const rule = parseRelaxValue(rawValue);
	if (!tool || rule === null) return null;
	return { tool, rawTool: rawTool.trim(), rule };
}

function parseEntryBody(body) {
	// 1. Split at the first delimiter; everything after it (single line) is verbatim.
	const sepMatch = FIRST_SEPARATOR_RE.exec(body);
	if (sepMatch) {
		const rawLeft = body.slice(0, sepMatch.index).trim();
		const rawRight = body.slice(sepMatch.index + sepMatch[0].length).trim();
		if (rawLeft !== "" && !/\s/.test(rawLeft) && rawRight !== "") {
			return makeParsedEntry(rawLeft, rawRight);
		}
		return null;
	}

	// 2. Whitespace-free token with ASCII colon(s), e.g. `read:NONE` or `server:tool:ok`.
	if (!/\s/.test(body)) {
		const lastColon = body.lastIndexOf(":");
		if (lastColon > 0) {
			return makeParsedEntry(body.slice(0, lastColon), body.slice(lastColon + 1));
		}
		return null;
	}

	// 3. Space-separated explicit rule (`5. edit none`, `bash compact 3 note`).
	const wsMatch = /\s+/.exec(body);
	if (wsMatch) {
		const rawLeft = body.slice(0, wsMatch.index).trim();
		const rawRight = body.slice(wsMatch.index + wsMatch[0].length).trim();
		if (parseRelaxValue(rawRight) !== null) {
			return makeParsedEntry(rawLeft, rawRight);
		}
	}

	return null;
}

/**
 * Parse a single-line-per-entry numbered tool retention list (`ol`).
 * Expected canonical form:
 *   1. bash, none
 *   2. read, compact 2 exports verifyToken(jwt) and throws AuthError
 *   3. edit, compact 1 edited a.mjs line 42
 * Exactly one entry per tool call visible before this call. Compact ranks are
 * distinct integers in 1..N (higher = more important; `none` omits a rank).
 * No brackets, quotes, or escapes.
 */
export function parseRelaxList(ol) {
	if (typeof ol !== "string" || ol.trim() === "") {
		return {
			ok: false,
			code: "INVALID_RELAX_LIST",
			message:
				"Provide a single-line-per-entry numbered list in `ol` with exactly one entry per tool call visible before this call (an empty string is valid only when zero calls are visible), using `none` or `compact <rank> <note>` where ranks are distinct integers in 1..N (higher = more important; `none` entries omit their rank), e.g.:\n1. bash, none\n2. read, compact 2 exports verifyToken()\n3. edit, compact 1 edited a.mjs line 42",
		};
	}

	const entries = [];
	const ignoredLines = [];

	for (const rawLine of ol.replace(/\r\n/g, "\n").split("\n")) {
		const trimmed = rawLine.trim();
		if (trimmed === "" || CODE_FENCE_RE.test(trimmed) || COMMENT_LINE_RE.test(trimmed)) {
			continue;
		}
		let ordinal = null;
		let body = trimmed;
		const idxMatch = LEADING_INDEX_RE.exec(trimmed);
		if (idxMatch) {
			if (idxMatch[1]) {
				const parsedNum = Number.parseInt(idxMatch[1], 10);
				if (Number.isSafeInteger(parsedNum) && parsedNum > 0) ordinal = parsedNum;
			}
			body = trimmed.slice(idxMatch[0].length).trim();
		}
		const parsed = parseEntryBody(body);
		if (parsed) {
			entries.push(Object.freeze({ ordinal, ...parsed }));
		} else {
			ignoredLines.push(trimmed);
		}
	}

	if (entries.length === 0) {
		return {
			ok: false,
			code: "INVALID_RELAX_LIST",
			message:
				"No valid single-line `<index>. <tool>, <none|compact <rank> <note>>` entries found in `ol`. Example:\n1. bash, none\n2. read, compact 1 summary of file\nProvide exactly one entry per tool call visible before this call.",
		};
	}

	return {
		ok: true,
		entries: Object.freeze(entries),
		ignoredLines: Object.freeze(ignoredLines),
	};
}

function rankToImportance(rank, visibleCount) {
	if (visibleCount <= 1) return 1;
	return (rank - 1) / (visibleCount - 1);
}

function prepareRankedEntries(entries, visibleCount) {
	const prepared = [];
	for (const entry of entries) {
		const rule = entry.rule;
		if (!rule || rule.kind !== "compact" || typeof rule.rank !== "number") {
			prepared.push(entry);
			continue;
		}
		const rank = rule.rank;
		if (!Number.isSafeInteger(rank) || rank < 1 || rank > visibleCount) {
			return { ok: false, reason: "range", entry, rank };
		}
		prepared.push({
			...entry,
			rule: compactRule(rankToImportance(rank, visibleCount), rule.note),
		});
	}
	return { ok: true, entries: prepared };
}

function normalizeAlignedRule(rawRule, visibleCount) {
	if (
		rawRule &&
		typeof rawRule === "object" &&
		rawRule.kind === "compact" &&
		typeof rawRule.rank === "number" &&
		!Object.hasOwn(rawRule, "importance")
	) {
		if (!Number.isSafeInteger(rawRule.rank) || rawRule.rank < 1 || rawRule.rank > visibleCount) return null;
		return compactRule(rankToImportance(rawRule.rank, visibleCount), rawRule.note);
	}
	return normalizeRelaxRule(rawRule);
}

function currentCallTargets(currentCallId) {
	const targets = new Set();
	if (typeof currentCallId !== "string" || currentCallId === "") return targets;
	targets.add(currentCallId);
	const hashIdx = currentCallId.indexOf("#");
	if (hashIdx > 0) targets.add(currentCallId.slice(0, hashIdx));
	return targets;
}

function scopeMessagesAfterCompaction(messages) {
	const list = Array.isArray(messages) ? messages : [];
	for (let i = list.length - 1; i >= 0; i -= 1) {
		if (list[i]?.role === "compactionSummary") return list.slice(i + 1);
	}
	return list;
}

function findCurrentCallTurn(scoped, currentCallId) {
	const targets = currentCallTargets(currentCallId);
	if (targets.size === 0) return { targets, cutIndex: -1 };
	for (let i = scoped.length - 1; i >= 0; i -= 1) {
		const message = scoped[i];
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		if (message.content.some((part) => part?.type === "toolCall" && typeof part.id === "string" && targets.has(part.id))) {
			return { targets, cutIndex: i };
		}
	}
	return { targets, cutIndex: -1 };
}

/**
 * Extract the ordered list of real tool calls visible to the model before this
 * call:
 * - starts after the latest `compactionSummary` when present (`branchSummary`
 *   does not truncate parent history),
 * - truncates the entire assistant turn containing `currentCallId` (or its
 *   outer `#` prefix) so the current call and its same-turn siblings never
 *   receive numbers,
 * - skips `excludeFromContext: true` messages, parked `goal` calls, explicit
 *   `excludeCallIds`, and calls already hidden with `none` (calls already
 *   replaced with `REPLACED BY RELAX -- ...` remain visible and keep their slot).
 */
export function extractVisibleToolCalls(
	messages,
	existingRules = {},
	excludeCallIds = [],
	{ currentCallId = null } = {},
) {
	const rules = normalizeRelaxRules(existingRules);
	const excluded = new Set();
	if (excludeCallIds instanceof Set || Array.isArray(excludeCallIds)) {
		for (const id of excludeCallIds) {
			if (typeof id === "string" && id !== "") excluded.add(id);
		}
	}

	let scoped = scopeMessagesAfterCompaction(messages);
	const { targets, cutIndex } = findCurrentCallTurn(scoped, currentCallId);
	if (targets.size > 0) {
		if (cutIndex >= 0) {
			scoped = scoped.slice(0, cutIndex);
		} else {
			for (const id of targets) excluded.add(id);
		}
	}

	const contextMessages = scoped.filter((message) => message?.excludeFromContext !== true);
	const list = withoutParkedGoal(contextMessages, excluded);
	const calls = [];
	const seen = new Set();

	for (const message of list) {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part?.type !== "toolCall") continue;
			const id = typeof part.id === "string" ? part.id : "";
			const name = cleanToolName(part.name);
			if (!id || !name || seen.has(id) || excluded.has(id)) continue;
			if (rules[id]?.kind === "none") continue;
			seen.add(id);
			calls.push(Object.freeze({ id, name }));
		}
	}
	return Object.freeze(calls);
}

function nextVisibleCountAfterRejection(
	messages,
	existingRules,
	excludeCallIds,
	currentCallId,
	visibleCount,
) {
	if (typeof currentCallId !== "string" || currentCallId === "") return null;
	const scoped = scopeMessagesAfterCompaction(messages);
	const { cutIndex } = findCurrentCallTurn(scoped, currentCallId);
	if (cutIndex >= 0) {
		if (scoped[cutIndex]?.excludeFromContext === true) return visibleCount;
		return extractVisibleToolCalls(messages, existingRules, excludeCallIds).length;
	}
	return visibleCount + 1;
}

// Backtrack operation codes for DP alignment.
const OP_SKIP_REAL = 1;
const OP_SKIP_INPUT = 2;
const OP_MATCH = 3;

/**
 * Align parsed `(tool, rule)` entries onto real visible `(id, name)` tool calls
 * by minimum edit distance (indel cost = 1, exact tool-name match cost = 0, no
 * mismatched-tool substitution so a misnamed entry never corrupts another tool).
 * Ties of equal edit distance are broken by ordinal/index proximity so repeated
 * calls to the same tool align deterministically.
 */
export function alignRelaxEntries(realCalls, parsedEntries) {
	const reals = Array.isArray(realCalls) ? realCalls : [];
	const inputs = Array.isArray(parsedEntries) ? parsedEntries : [];
	const m = reals.length;
	const n = inputs.length;

	if (m === 0 || n === 0) {
		return {
			incomingRules: Object.freeze({}),
			matched: 0,
			unmatchedReal: m,
			droppedEntries: n,
			editDistance: m + n,
			counts: Object.freeze({ none: 0, compact: 0, keep: 0 }),
		};
	}

	const cols = n + 1;
	const size = (m + 1) * cols;
	const edit = new Int32Array(size);
	const tie = new Int32Array(size);
	const op = new Uint8Array(size);

	for (let i = 1; i <= m; i += 1) {
		const idx = i * cols;
		edit[idx] = i;
		op[idx] = OP_SKIP_REAL;
	}
	for (let j = 1; j <= n; j += 1) {
		edit[j] = j;
		op[j] = OP_SKIP_INPUT;
	}

	for (let i = 1; i <= m; i += 1) {
		const realName = cleanToolName(reals[i - 1]?.name);
		const row = i * cols;
		const prevRow = (i - 1) * cols;
		for (let j = 1; j <= n; j += 1) {
			const input = inputs[j - 1];
			// Candidate 1: skip real call (keep it safely).
			let bestEdit = edit[prevRow + j] + 1;
			let bestTie = tie[prevRow + j];
			let bestOp = OP_SKIP_REAL;

			// Candidate 2: drop extra/hallucinated input entry.
			const insEdit = edit[row + j - 1] + 1;
			const insTie = tie[row + j - 1];
			if (insEdit < bestEdit || (insEdit === bestEdit && insTie < bestTie)) {
				bestEdit = insEdit;
				bestTie = insTie;
				bestOp = OP_SKIP_INPUT;
			}

			// Candidate 3: exact normalized tool-name match (cost 0).
			if (realName !== "" && realName === input.tool) {
				const expectedIndex = input.ordinal !== null ? input.ordinal - 1 : j - 1;
				const matchEdit = edit[prevRow + j - 1];
				const matchTie = tie[prevRow + j - 1] + Math.abs((i - 1) - expectedIndex);
				if (matchEdit < bestEdit || (matchEdit === bestEdit && matchTie <= bestTie)) {
					bestEdit = matchEdit;
					bestTie = matchTie;
					bestOp = OP_MATCH;
				}
			}

			edit[row + j] = bestEdit;
			tie[row + j] = bestTie;
			op[row + j] = bestOp;
		}
	}

	// Backtrack optimal alignment.
	const incoming = {};
	const counts = { none: 0, compact: 0, keep: 0 };
	let matched = 0;
	let i = m;
	let j = n;
	while (i > 0 || j > 0) {
		const step = op[i * cols + j];
		if (step === OP_MATCH) {
			const call = reals[i - 1];
			const rule = normalizeAlignedRule(inputs[j - 1].rule, m);
			matched += 1;
			if (rule?.kind === "none") counts.none += 1;
			else if (rule?.kind === "compact") counts.compact += 1;
			else counts.keep += 1;
			if (rule !== null) {
				incoming[call.id] = tightestRelaxRule(incoming[call.id], rule);
			}
			i -= 1;
			j -= 1;
		} else if (step === OP_SKIP_REAL) {
			i -= 1;
		} else {
			j -= 1;
		}
	}

	return {
		incomingRules: Object.freeze(incoming),
		matched,
		unmatchedReal: m - matched,
		droppedEntries: n - matched,
		editDistance: edit[m * cols + n],
		counts: Object.freeze(counts),
	};
}

/**
 * Plan one relaxation update without mutating state:
 * parse the numbered list, align entries against tool calls visible before this
 * call, and merge the resulting rules monotonically into `existingRules`.
 */
export function planRelax(
	rawList,
	{ messages = [], existingRules = {}, excludeCallIds = [], currentCallId = null } = {},
) {
	const existing = normalizeRelaxRules(existingRules);
	const visibleCalls = extractVisibleToolCalls(messages, existing, excludeCallIds, { currentCallId });
	const nextExpected = nextVisibleCountAfterRejection(
		messages,
		existing,
		excludeCallIds,
		currentCallId,
		visibleCalls.length,
	);
	if (isEmptyRelaxList(rawList)) {
		if (visibleCalls.length === 0) {
			return {
				ok: true,
				parsed: Object.freeze({ ok: true, entries: Object.freeze([]), ignoredLines: Object.freeze([]) }),
				visibleCalls,
				aligned: alignRelaxEntries(visibleCalls, []),
				relaxRules: existing,
				active: Object.freeze({ none: 0, compact: 0, compactApplied: 0 }),
			};
		}
		return {
			ok: false,
			code: RELAX_COUNT_MISMATCH_CODE,
			message: countMismatchMessage(visibleCalls.length, 0, [], nextExpected),
			expected: visibleCalls.length,
			actual: 0,
			nextExpected,
		};
	}
	const parsed = parseRelaxList(rawList);
	if (!parsed.ok) {
		return { ok: false, code: parsed.code, message: parsed.message };
	}
	if (parsed.entries.length !== visibleCalls.length) {
		return {
			ok: false,
			code: RELAX_COUNT_MISMATCH_CODE,
			message: countMismatchMessage(visibleCalls.length, parsed.entries.length, parsed.entries, nextExpected),
			expected: visibleCalls.length,
			actual: parsed.entries.length,
			nextExpected,
		};
	}
	const prepared = prepareRankedEntries(parsed.entries, visibleCalls.length);
	if (!prepared.ok) {
		return {
			ok: false,
			code: RELAX_INVALID_RANK_CODE,
			message: rankMismatchMessage(visibleCalls.length, prepared, nextExpected),
			expected: visibleCalls.length,
			actual: parsed.entries.length,
			nextExpected,
			rank: prepared.rank,
		};
	}
	const aligned = alignRelaxEntries(visibleCalls, prepared.entries);
	const relaxRules = mergeRelaxRules(existing, aligned.incomingRules);
	let activeNone = 0;
	let activeCompact = 0;
	let activeCompactApplied = 0;
	for (const rule of Object.values(relaxRules)) {
		if (rule.kind === "none") activeNone += 1;
		else if (rule.kind === "compact") {
			activeCompact += 1;
			if (rule.applied) activeCompactApplied += 1;
		}
	}
	return {
		ok: true,
		parsed,
		visibleCalls,
		aligned,
		relaxRules,
		active: Object.freeze({ none: activeNone, compact: activeCompact, compactApplied: activeCompactApplied }),
	};
}

export function formatRelaxSummary(plan) {
	const { aligned, parsed, visibleCalls, active } = plan;
	return [
		`Relaxed context view (non-destructive; tightest rules retained): matched ${aligned.matched}/${visibleCalls.length} tool calls visible before this call (edit distance ${aligned.editDistance}).`,
		`Declared from this call: none=${aligned.counts.none}, compact=${aligned.counts.compact}, keep=${aligned.counts.keep}` +
			(aligned.droppedEntries > 0 ? `, dropped=${aligned.droppedEntries}` : "") +
			(parsed.ignoredLines.length > 0 ? `, ignored_lines=${parsed.ignoredLines.length}` : "") +
			".",
		`Active restrictions across future context & async sub-sessions: none=${active.none}, compact=${active.compact} (applied=${active.compactApplied}).`,
	].join("\n");
}

export function relaxOutcomeDetails(plan) {
	const { aligned, visibleCalls, active } = plan;
	return {
		matched: aligned.matched,
		visibleCalls: visibleCalls.length,
		editDistance: aligned.editDistance,
		droppedEntries: aligned.droppedEntries,
		counts: aligned.counts,
		active,
	};
}

function hasVisibleAssistantContent(blocks) {
	for (const part of blocks) {
		if (part?.type === "toolCall") return true;
		if (part?.type === "text" && typeof part.text === "string" && part.text.trim() !== "") return true;
	}
	return false;
}

function isAlreadyReplacedResult(message, formattedText) {
	return (
		message?.details === undefined &&
		Array.isArray(message?.content) &&
		message.content.length === 1 &&
		message.content[0]?.type === "text" &&
		message.content[0]?.text === formattedText
	);
}

function messageTextSize(value) {
	if (typeof value === "string") return value.length;
	if (!value || typeof value !== "object") return 0;
	if (Array.isArray(value)) return value.reduce((sum, item) => sum + messageTextSize(item), 0);
	let size = 0;
	for (const key of ["text", "thinking", "data", "summary", "content"]) {
		if (typeof value[key] === "string") size += value[key].length;
	}
	if (Array.isArray(value.content)) size += messageTextSize(value.content);
	if (Array.isArray(value.arguments)) size += messageTextSize(value.arguments);
	if (value.arguments && typeof value.arguments === "object") size += messageTextSize(value.arguments);
	return size;
}

function messageChars(message) {
	if (!message || typeof message !== "object") return 0;
	if (typeof message.content === "string") return message.content.length;
	if (Array.isArray(message.content)) return messageTextSize(message.content);
	if (typeof message.summary === "string") return message.summary.length;
	return 0;
}

function lastAssistantUsageTokens(messages) {
	if (!Array.isArray(messages)) return 0;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		const usage = message.usage;
		if (!usage || typeof usage !== "object") continue;
		const total = Number(usage.totalTokens);
		const prompt = Number(usage.input ?? 0) + Number(usage.cacheRead ?? usage.cache_read ?? 0) + Number(usage.cacheWrite ?? usage.cache_write ?? 0);
		const reply = Number(usage.output ?? 0);
		const tokens = Math.max(Number.isFinite(total) ? total : 0, prompt + reply);
		if (tokens > 0) return tokens;
	}
	return 0;
}

export function estimateContextTokens(messages, { contextWindow = 0, usageTokens = 0 } = {}) {
	const list = Array.isArray(messages) ? messages : [];
	let chars = 0;
	for (const message of list) chars += messageChars(message);
	if (chars <= 0) return 0;
	const reported = Number.isFinite(usageTokens) && usageTokens > 0 ? usageTokens : lastAssistantUsageTokens(list);
	const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
	// Calibrate chars/token from the last provider-reported usage when one
	// is available; otherwise use the 4 chars/token fallback. The same
	// calibration is applied to every candidate view so savings stay
	// proportional to the raw size delta.
	const calibratedCharsPerToken = reported > 0 ? Math.max(0.25, chars / reported) : 4;
	const estimate = Math.ceil(chars / calibratedCharsPerToken);
	return window > 0 ? Math.min(window, estimate) : estimate;
}

export function contextWindowOf(ctxLike) {
	if (!ctxLike || typeof ctxLike !== "object") return 0;
	const direct = Number(ctxLike.contextWindow);
	if (Number.isFinite(direct) && direct > 0) return direct;
	const model = ctxLike.model;
	if (model && typeof model === "object") {
		const fromModel = Number(model.contextWindow ?? model.limits?.contextWindow);
		if (Number.isFinite(fromModel) && fromModel > 0) return fromModel;
	}
	return 0;
}

/**
 * Plan pre-compaction activation against the current visible view.
 * `compact` rules activate in ascending importance (oldest first on ties)
 * until the estimated size falls below target; if every pending compact
 * still cannot reach the target, all newly activated rules roll back.
 */
export function planPreCompaction(messages, relaxRules, { contextWindow = 0, usageTokens = 0, targetFraction = RELAX_COMPACT_TARGET_FRACTION } = {}) {
	const list = Array.isArray(messages) ? messages : [];
	const baseRules = normalizeRelaxRules(relaxRules);
	const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : contextWindowOf(messages);
	const view = applyRelax(list, baseRules);
	const beforeTokens = estimateContextTokens(view, { contextWindow: window, usageTokens });
	const targetTokens = window > 0 && Number.isFinite(targetFraction) && targetFraction > 0
		? Math.floor(window * targetFraction)
		: 0;
	const candidates = [];
	for (const [callId, rule] of Object.entries(baseRules)) {
		if (rule.kind === "compact" && !rule.applied) candidates.push({ callId, rule });
	}
	const orderOf = new Map();
	extractVisibleToolCalls(list, Object.freeze({}), [], {}).forEach((call, index) => orderOf.set(call.id, index));
	candidates.sort((a, b) => {
		if (a.rule.importance !== b.rule.importance) return a.rule.importance - b.rule.importance;
		const ao = orderOf.get(a.callId) ?? Number.MAX_SAFE_INTEGER;
		const bo = orderOf.get(b.callId) ?? Number.MAX_SAFE_INTEGER;
		return ao - bo;
	});
	if (window <= 0 || targetTokens <= 0 || beforeTokens < targetTokens) {
		return Object.freeze({
			activated: false,
			rolledBack: false,
			relaxRules: baseRules,
			beforeTokens,
			afterTokens: beforeTokens,
			targetTokens,
			contextWindow: window,
			activatedCallIds: Object.freeze([]),
			pendingCount: candidates.length,
		});
	}
	const working = { ...baseRules };
	const activatedCallIds = [];
	let currentTokens = beforeTokens;
	const resultByCallId = new Map();
	for (const message of list) {
		if (message?.role === "toolResult" && typeof message.toolCallId === "string") resultByCallId.set(message.toolCallId, message);
	}
	for (const { callId, rule } of candidates) {
		if (currentTokens < targetTokens) break;
		const result = resultByCallId.get(callId);
		const currentRule = working[callId];
		if (!result || currentRule?.kind !== "compact" || currentRule.applied) continue;
		const replacedRule = withCompactApplied(currentRule);
		working[callId] = replacedRule;
		activatedCallIds.push(callId);
		currentTokens = estimateContextTokens(applyRelax(list, { ...working }), { contextWindow: window, usageTokens });
		if (currentTokens < targetTokens) break;
	}
	const reached = currentTokens < targetTokens;
	if (!reached) {
		return Object.freeze({
			activated: false,
			rolledBack: activatedCallIds.length > 0,
			relaxRules: baseRules,
			beforeTokens,
			afterTokens: beforeTokens,
			targetTokens,
			contextWindow: window,
			activatedCallIds: Object.freeze([]),
			pendingCount: candidates.length,
		});
	}
	return Object.freeze({
		activated: true,
		rolledBack: false,
		relaxRules: Object.freeze(working),
		beforeTokens,
		afterTokens: currentTokens,
		targetTokens,
		contextWindow: window,
		activatedCallIds: Object.freeze(activatedCallIds),
		pendingCount: candidates.length,
	});
}

/**
 * Non-destructively transform a message list according to `relaxRules`:
 * - `none`: remove both the toolCall block and its toolResult message (and drop
 *   any assistant message left with no visible text or remaining tool calls).
 * - applied `compact`: keep the toolCall and replace the toolResult content
 *   with `REPLACED BY RELAX -- <note>` (stripping `details`).
 * - pending `compact` / absent: preserve original object reference untouched
 *   (KV cache friendly).
 */
export function applyRelax(messages, relaxRules) {
	const list = Array.isArray(messages) ? messages : [];
	if (list.length === 0) return list;
	const rules = normalizeRelaxRules(relaxRules);
	if (Object.keys(rules).length === 0) return list;

	let changed = false;
	const out = [];

	for (const message of list) {
		if (message?.role === "toolResult") {
			const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
			const rule = id ? rules[id] : undefined;
			if (rule?.kind === "none") {
				changed = true;
				continue;
			}
			if (rule?.kind === "compact" && rule.applied) {
				const formatted = formatRelaxReplacement(rule.note);
				if (isAlreadyReplacedResult(message, formatted)) {
					out.push(message);
				} else {
					changed = true;
					const { details: _omitted, ...rest } = message;
					out.push({
						...rest,
						content: [{ type: "text", text: formatted }],
					});
				}
				continue;
			}
			out.push(message);
			continue;
		}

		if (message?.role === "assistant" && Array.isArray(message.content)) {
			const blocks = message.content.filter(
				(part) => !(part?.type === "toolCall" && typeof part.id === "string" && rules[part.id]?.kind === "none"),
			);
			if (blocks.length === message.content.length) {
				out.push(message);
				continue;
			}
			changed = true;
			if (!hasVisibleAssistantContent(blocks)) continue;
			const hasRemainingToolCall = blocks.some((part) => part?.type === "toolCall");
			const nextStopReason =
				!hasRemainingToolCall && message.stopReason === "toolUse"
					? "stop"
					: message.stopReason;
			out.push({
				...message,
				content: blocks,
				...(nextStopReason !== undefined ? { stopReason: nextStopReason } : {}),
			});
			continue;
		}

		out.push(message);
	}

	return changed ? out : list;
}
