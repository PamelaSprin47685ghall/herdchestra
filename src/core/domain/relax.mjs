// Pure synchronous context-relaxation domain module (zero I/O, zero mutation).
//
// Lets the model declare per-tool-call retention rules via a single-line-per-entry
// numbered list `ol` covering only tool calls visible before this call (invisible
// calls—earlier `NONE`, compacted away, `excludeFromContext`, parked `goal`, or
// the current turn itself and its same-turn siblings—take no number and do not
// participate in alignment; already-replaced calls stay visible and keep their
// number). Each entry splits at its first delimiter into `<tool>` and `<value>`:
//   - `NONE` (exact uppercase): hide both the tool call and its tool result
//   - `FULL` (exact uppercase): keep the tool call and its current result (never
//     restoring raw output once already replaced)
//   - any other non-empty single-line string: keep the tool call and replace its
//     tool result text with `REPLACED BY RELAX -- <value>`
//
// Entries align against the tool-call sequence visible before this call via
// minimum edit distance (with ordinal proximity tie-breaking) and merge
// monotonically under the restriction lattice:
//   NONE (0) < replacement string (1) < FULL (2)
// where a newer replacement string refines an earlier replacement string without
// ever restoring dropped raw output, and `NONE` never un-hides.

import { withoutParkedGoal } from "./transcript.mjs";

export const RELAX_NONE = "NONE";
export const RELAX_FULL = "FULL";
export const RELAX_REPLACE_PREFIX = "REPLACED BY RELAX -- ";

const LEADING_INDEX_RE = /^\s*(?:(?:#|\[)?(\d+)\s*[.):、\]]\s*|[-*•]\s+)/;
const CODE_FENCE_RE = /^```/;
const COMMENT_LINE_RE = /^(?:\/\/|#\s)/;
const FIRST_SEPARATOR_RE = /\s*(?:=>|->|→|[,，|]|：|:(?=\s))\s*|\s+[—–-]\s+/;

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

/**
 * Normalize one single-line relax rule:
 * - `"NONE"` (exact uppercase) -> `"NONE"`
 * - `"FULL"` (exact uppercase) -> `"FULL"`
 * - any other non-empty single-line string -> trimmed verbatim replacement text
 * - empty, multiline, or non-string -> `null`
 */
export function normalizeRelaxRule(raw) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed === "" || /[\r\n]/.test(trimmed)) return null;
	return trimmed;
}

export function relaxRuleRank(rule) {
	const normalized = normalizeRelaxRule(rule);
	if (normalized === RELAX_NONE) return 0;
	if (normalized === null || normalized === RELAX_FULL) return 2;
	return 1;
}

/**
 * Combine an existing rule and an incoming rule under the monotonic restriction
 * lattice `NONE (0) < replacement string (1) < FULL (2)`.
 * When both are replacement strings (rank 1), the newer incoming string refines
 * the earlier summary without ever restoring dropped raw output.
 */
export function tightestRelaxRule(existing, incoming) {
	const left = normalizeRelaxRule(existing) ?? RELAX_FULL;
	const right = normalizeRelaxRule(incoming) ?? RELAX_FULL;
	const leftRank = relaxRuleRank(left);
	const rightRank = relaxRuleRank(right);
	if (leftRank < rightRank) return left;
	if (rightRank < leftRank) return right;
	return right;
}

export function normalizeRelaxRules(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Object.freeze({});
	const out = {};
	for (const [callId, rawRule] of Object.entries(raw)) {
		if (typeof callId !== "string" || callId === "") continue;
		const rule = normalizeRelaxRule(rawRule);
		if (rule !== null && rule !== RELAX_FULL) {
			out[callId] = rule;
		}
	}
	return Object.freeze(out);
}

export function mergeRelaxRules(existing, incoming) {
	const base = normalizeRelaxRules(existing);
	const delta = normalizeRelaxRules(incoming);
	const merged = { ...base };
	for (const [callId, nextRule] of Object.entries(delta)) {
		const tightest = tightestRelaxRule(merged[callId], nextRule);
		if (tightest !== RELAX_FULL) {
			merged[callId] = tightest;
		}
	}
	return Object.freeze(merged);
}

function makeParsedEntry(rawTool, rawValue) {
	const tool = cleanToolName(rawTool);
	const rule = normalizeRelaxRule(rawValue);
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

	// 3. Space-separated explicit keyword (`5. edit() FULL`, `bash NONE`).
	const wsMatch = /\s+/.exec(body);
	if (wsMatch) {
		const rawLeft = body.slice(0, wsMatch.index).trim();
		const rawRight = body.slice(wsMatch.index + wsMatch[0].length).trim();
		if (rawRight === RELAX_NONE || rawRight === RELAX_FULL) {
			return makeParsedEntry(rawLeft, rawRight);
		}
	}

	return null;
}

/**
 * Parse a single-line-per-entry numbered tool retention list (`ol`).
 * Expected canonical form:
 *   1. bash, NONE
 *   2. read, exports verifyToken(jwt) and throws AuthError
 *   3. edit, FULL
 */
export function parseRelaxList(ol) {
	if (typeof ol !== "string" || ol.trim() === "") {
		return {
			ok: false,
			code: "INVALID_RELAX_LIST",
			message:
				"Provide a non-empty single-line-per-entry numbered list in `ol`, e.g.:\n1. bash, NONE\n2. read, exports verifyToken()\n3. edit, FULL",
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
				"No valid single-line `<index>. <tool>, <NONE|FULL|replacement text>` entries found in `ol`. Example:\n1. bash, NONE\n2. read, summary of file",
		};
	}

	return {
		ok: true,
		entries: Object.freeze(entries),
		ignoredLines: Object.freeze(ignoredLines),
	};
}

function currentCallTargets(currentCallId) {
	const targets = new Set();
	if (typeof currentCallId !== "string" || currentCallId === "") return targets;
	targets.add(currentCallId);
	const hashIdx = currentCallId.indexOf("#");
	if (hashIdx > 0) targets.add(currentCallId.slice(0, hashIdx));
	return targets;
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
 *   `excludeCallIds`, and calls already hidden with `NONE` (calls already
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

	let scoped = Array.isArray(messages) ? messages : [];
	for (let i = scoped.length - 1; i >= 0; i -= 1) {
		if (scoped[i]?.role === "compactionSummary") {
			scoped = scoped.slice(i + 1);
			break;
		}
	}

	const targets = currentCallTargets(currentCallId);
	if (targets.size > 0) {
		let cutIndex = -1;
		for (let i = scoped.length - 1; i >= 0; i -= 1) {
			const message = scoped[i];
			if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
			if (message.content.some((part) => part?.type === "toolCall" && typeof part.id === "string" && targets.has(part.id))) {
				cutIndex = i;
				break;
			}
		}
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
			if (rules[id] === RELAX_NONE) continue;
			seen.add(id);
			calls.push(Object.freeze({ id, name }));
		}
	}
	return Object.freeze(calls);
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
			counts: Object.freeze({ none: 0, replace: 0, full: 0 }),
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
			// Candidate 1: skip real call (keep FULL safely).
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
	const counts = { none: 0, replace: 0, full: 0 };
	let matched = 0;
	let i = m;
	let j = n;
	while (i > 0 || j > 0) {
		const step = op[i * cols + j];
		if (step === OP_MATCH) {
			const call = reals[i - 1];
			const rule = normalizeRelaxRule(inputs[j - 1].rule) ?? RELAX_FULL;
			matched += 1;
			if (rule === RELAX_NONE) counts.none += 1;
			else if (rule === RELAX_FULL) counts.full += 1;
			else counts.replace += 1;
			if (rule !== RELAX_FULL) {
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
	const parsed = parseRelaxList(rawList);
	if (!parsed.ok) {
		return { ok: false, code: parsed.code, message: parsed.message };
	}
	const existing = normalizeRelaxRules(existingRules);
	const visibleCalls = extractVisibleToolCalls(messages, existing, excludeCallIds, { currentCallId });
	const aligned = alignRelaxEntries(visibleCalls, parsed.entries);
	const relaxRules = mergeRelaxRules(existing, aligned.incomingRules);
	let activeNone = 0;
	let activeReplace = 0;
	for (const rule of Object.values(relaxRules)) {
		if (rule === RELAX_NONE) activeNone += 1;
		else activeReplace += 1;
	}
	return {
		ok: true,
		parsed,
		visibleCalls,
		aligned,
		relaxRules,
		active: Object.freeze({ none: activeNone, replace: activeReplace }),
	};
}

export function formatRelaxSummary(plan) {
	const { aligned, parsed, visibleCalls, active } = plan;
	return [
		`Relaxed context view (non-destructive; tightest rules retained): matched ${aligned.matched}/${visibleCalls.length} tool calls visible before this call (edit distance ${aligned.editDistance}).`,
		`Applied from this call: NONE=${aligned.counts.none}, replace=${aligned.counts.replace}, FULL=${aligned.counts.full}` +
			(aligned.droppedEntries > 0 ? `, dropped=${aligned.droppedEntries}` : "") +
			(parsed.ignoredLines.length > 0 ? `, ignored_lines=${parsed.ignoredLines.length}` : "") +
			".",
		`Active restrictions across future context & async sub-sessions: NONE=${active.none}, replace=${active.replace}.`,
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

/**
 * Non-destructively transform a message list according to `relaxRules`:
 * - `NONE`: remove both the toolCall block and its toolResult message (and drop
 *   any assistant message left with no visible text or remaining tool calls).
 * - any other non-empty single-line string: keep the toolCall and replace the
 *   toolResult content with `REPLACED BY RELAX -- <string>` (stripping `details`).
 * - `FULL` / absent: preserve original object reference untouched (KV cache friendly).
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
			if (rule === RELAX_NONE) {
				changed = true;
				continue;
			}
			if (typeof rule === "string") {
				const formatted = formatRelaxReplacement(rule);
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
				(part) => !(part?.type === "toolCall" && typeof part.id === "string" && rules[part.id] === RELAX_NONE),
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
