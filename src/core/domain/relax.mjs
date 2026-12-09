// Pure synchronous context-relaxation domain module (zero I/O, zero mutation).
//
// Lets the model declare per-tool-call retention levels (`none` | `action` | `full`)
// via a forgiving numbered list `ol`. Entries are aligned against the real visible
// tool-call sequence using minimum edit distance (with ordinal proximity tie-breaking)
// and merged monotonically under the tightest-restriction lattice:
//   none (0) < action (1) < full (2).

import { withoutParkedGoal } from "./transcript.mjs";

export const RELAX_ACTION_TEXT = "Received.";

export const RELAX_LEVEL_RANK = Object.freeze({
	none: 0,
	action: 1,
	full: 2,
});

export const RELAX_LEVELS = Object.freeze(Object.keys(RELAX_LEVEL_RANK));

const RELAX_RANK_TO_LEVEL = Object.freeze(["none", "action", "full"]);

// Separators tried in order when splitting `<tool> <sep> <level> [optional note]`.
const LINE_SPLITTERS = Object.freeze([
	/\s*(?:=>|->|→)\s*/,
	/\s*[,，|]\s*/,
	/\s*[:：]\s*/,
	/\s+[—–-]\s+/,
]);

const LEADING_INDEX_RE = /^\s*(?:(?:#|\[)?(\d+)\s*[.):、\]]\s*|[-*•]\s+)/;
const CODE_FENCE_RE = /^```/;
const COMMENT_LINE_RE = /^(?:\/\/|#\s)/;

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

export function normalizeRelaxLevel(raw) {
	if (typeof raw !== "string") return null;
	const token = raw
		.trim()
		.replace(/^[`"'([{<]+|[`"'.,;!?)\]}>]+$/g, "")
		.toLowerCase();
	return Object.hasOwn(RELAX_LEVEL_RANK, token) ? token : null;
}

export function tightestRelaxLevel(left, right) {
	const a = normalizeRelaxLevel(left) ?? "full";
	const b = normalizeRelaxLevel(right) ?? "full";
	return RELAX_RANK_TO_LEVEL[Math.min(RELAX_LEVEL_RANK[a], RELAX_LEVEL_RANK[b])];
}

export function normalizeRelaxRules(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Object.freeze({});
	const out = {};
	for (const [callId, rawLevel] of Object.entries(raw)) {
		if (typeof callId !== "string" || callId === "") continue;
		const level = normalizeRelaxLevel(rawLevel);
		if (level === "none" || level === "action") {
			out[callId] = level;
		}
	}
	return Object.freeze(out);
}

export function mergeRelaxRules(existing, incoming) {
	const base = normalizeRelaxRules(existing);
	const delta = normalizeRelaxRules(incoming);
	const merged = { ...base };
	for (const [callId, nextLevel] of Object.entries(delta)) {
		const tightest = tightestRelaxLevel(merged[callId], nextLevel);
		if (tightest === "none" || tightest === "action") {
			merged[callId] = tightest;
		}
	}
	return Object.freeze(merged);
}

function parseEntryBody(body) {
	// 1. Try explicit delimiters first: `<tool>, <level> [optional trailing note]`.
	for (const sep of LINE_SPLITTERS) {
		const match = sep.exec(body);
		if (!match) continue;
		const left = body.slice(0, match.index);
		const right = body.slice(match.index + match[0].length).trim();
		if (!right) continue;
		const firstWord = right.split(/[\s,，;；(\[]/, 1)[0] ?? "";
		const level = normalizeRelaxLevel(firstWord);
		const tool = cleanToolName(left);
		if (tool && level) return { tool, rawTool: left.trim(), level };
	}

	// 1b. Handle colon-containing tool names such as `server:tool: action`.
	const lastColon = Math.max(body.lastIndexOf(":"), body.lastIndexOf("："));
	if (lastColon > 0) {
		const left = body.slice(0, lastColon);
		const right = body.slice(lastColon + 1).trim();
		const firstWord = right.split(/[\s,，;；(\[]/, 1)[0] ?? "";
		const level = normalizeRelaxLevel(firstWord);
		const tool = cleanToolName(left);
		if (tool && level) return { tool, rawTool: left.trim(), level };
	}

	// 2. Fallback to whitespace-separated tokens: `<tool> <level> [optional note]`.
	const tokens = body.split(/\s+/).filter(Boolean);
	if (tokens.length >= 2) {
		// Prefer the second token if it is a valid level (e.g. `bash none (noisy)`),
		// otherwise check the final token (e.g. `bash none`).
		const secondLevel = normalizeRelaxLevel(tokens[1]);
		if (secondLevel) {
			const tool = cleanToolName(tokens[0]);
			if (tool) return { tool, rawTool: tokens[0], level: secondLevel };
		}
		const lastLevel = normalizeRelaxLevel(tokens[tokens.length - 1]);
		if (lastLevel && tokens.length === 2) {
			const tool = cleanToolName(tokens[0]);
			if (tool) return { tool, rawTool: tokens[0], level: lastLevel };
		}
	}

	return null;
}

/**
 * Forgivingly parse an LLM-provided numbered tool retention list (`ol`).
 * Expected canonical form:
 *   1. bash, none
 *   2. read, action
 *   3. edit, full
 */
export function parseRelaxList(ol) {
	if (typeof ol !== "string" || ol.trim() === "") {
		return {
			ok: false,
			code: "INVALID_RELAX_LIST",
			message:
				"Provide a non-empty numbered list in `ol`, e.g.:\n1. bash, none\n2. read, action\n3. edit, full",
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
				"No valid `<index>. <tool>, <none|action|full>` entries found in `ol`. Example:\n1. bash, none\n2. read, action",
		};
	}

	return {
		ok: true,
		entries: Object.freeze(entries),
		ignoredLines: Object.freeze(ignoredLines),
	};
}

/**
 * Extract the ordered list of real tool calls currently visible to the model
 * (excluding parked Goal calls, current in-flight call IDs, and calls already
 * hidden with `none` by earlier `relax` invocations).
 */
export function extractVisibleToolCalls(messages, existingRules = {}, excludeCallIds = []) {
	const rules = normalizeRelaxRules(existingRules);
	const excluded = new Set();
	if (excludeCallIds instanceof Set || Array.isArray(excludeCallIds)) {
		for (const id of excludeCallIds) {
			if (typeof id === "string" && id !== "") excluded.add(id);
		}
	}
	const list = withoutParkedGoal(Array.isArray(messages) ? messages : [], excluded);
	const calls = [];
	const seen = new Set();

	for (const message of list) {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part?.type !== "toolCall") continue;
			const id = typeof part.id === "string" ? part.id : "";
			const name = cleanToolName(part.name);
			if (!id || !name || seen.has(id) || excluded.has(id)) continue;
			if (rules[id] === "none") continue;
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
 * Align parsed `(tool, level)` entries onto real visible `(id, name)` tool calls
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
			counts: Object.freeze({ none: 0, action: 0, full: 0 }),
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
			// Candidate 1: skip real call (keep full safely).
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
	const counts = { none: 0, action: 0, full: 0 };
	let matched = 0;
	let i = m;
	let j = n;
	while (i > 0 || j > 0) {
		const step = op[i * cols + j];
		if (step === OP_MATCH) {
			const call = reals[i - 1];
			const level = inputs[j - 1].level;
			matched += 1;
			counts[level] += 1;
			if (level === "none" || level === "action") {
				incoming[call.id] = tightestRelaxLevel(incoming[call.id], level);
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

function hasVisibleAssistantContent(blocks) {
	for (const part of blocks) {
		if (part?.type === "toolCall") return true;
		if (part?.type === "text" && typeof part.text === "string" && part.text.trim() !== "") return true;
	}
	return false;
}

function isAlreadyActionResult(message) {
	return (
		message?.details === undefined &&
		Array.isArray(message?.content) &&
		message.content.length === 1 &&
		message.content[0]?.type === "text" &&
		message.content[0]?.text === RELAX_ACTION_TEXT
	);
}

/**
 * Non-destructively transform a message list according to `relaxRules`:
 * - `none`: remove both the toolCall block and its toolResult message (and drop
 *   any assistant message left with no visible text or remaining tool calls).
 * - `action`: keep the toolCall, replace the toolResult content with "Received.".
 * - `full` / absent: preserve original object reference untouched (KV cache friendly).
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
			const level = id ? rules[id] : undefined;
			if (level === "none") {
				changed = true;
				continue;
			}
			if (level === "action") {
				if (isAlreadyActionResult(message)) {
					out.push(message);
				} else {
					changed = true;
					const { details: _omitted, ...rest } = message;
					out.push({
						...rest,
						content: [{ type: "text", text: RELAX_ACTION_TEXT }],
					});
				}
				continue;
			}
			out.push(message);
			continue;
		}

		if (message?.role === "assistant" && Array.isArray(message.content)) {
			const blocks = message.content.filter(
				(part) => !(part?.type === "toolCall" && typeof part.id === "string" && rules[part.id] === "none"),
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
