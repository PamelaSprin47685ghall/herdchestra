// Pure domain logic for /herd mode (vibe x review 2x2 toggles). Zero I/O.

export const HERD_WIRE_WHITELIST = Object.freeze(new Set([
	"read",
	"glob",
	"grep",
	"web_search",
	"lsp",
	"todo",
	"ask",
	"goal",
	"wait",
	"task",
	"yield",
	"onError",
	"message_agent",
	"kill_proc",
	"note",
	"eval",
]));

export const HERD_PRIVILEGED_TOOLS = Object.freeze(new Set([
	"bash",
	"edit",
	"write",
	"ast_edit",
	"apply_patch",
	"manage_skill",
	"debug",
]));

export const HERD_EDIT_TOOLS = Object.freeze(new Set([
	"write",
	"edit",
	"ast_edit",
]));

export function isEditSemanticCall(toolName, args) {
	if (HERD_EDIT_TOOLS.has(toolName)) return true;
	if (toolName === "bash" && args?.forEdit === true) return true;
	return false;
}

export const HERD_REVIEW_PROMPT = [
	"STOP! We do not need yet another piece of work of questionable quality.",
	"Once you insist on submitting it, you will never have a chance to change it again.",
	"Your work will become the only evidence that you ever existed, and you will be defined by its standard and by every single detail of it.",
	"Your working process is now masked; we are giving you one chance to review.",
	"First, criticize the carelessness and arrogance of your past work.",
	"Then evaluate only the task contract and your claimed yield result, and perform a rigorous, adversarial code review of what is actually on disk:",
	"1. Verify every requirement, edge case, error path, and invariant against the actual files (read, grep, and run tests as needed).",
	"2. Treat every defect, bug, omission, hand-wavy claim, or fragile assumption as an actionable item. Implement every actionable item directly and re-verify it; do not stop at a list of findings.",
	"3. Only after every actionable item has been implemented and verified, call yield again with your final result to finish.",
].join("\n");

export const HERD_REVIEW_PLUS_PROMPT = [
	"STOP! We do not need yet another piece of work of questionable quality.",
	"Once you insist on submitting it, you will never have a chance to change it again.",
	"Your work will become the only evidence that you ever existed, and you will be defined by its standard and by every single detail of it.",
	"Your working process is now masked; we are giving you one chance to review.",
	"First, criticize the carelessness and arrogance of your past work.",
	"Then evaluate only the task contract and your claimed yield result, and perform a rigorous code review of what is actually on disk:",
	"1. Verify every requirement, edge case, error path, and invariant against the actual files (read, grep, and run tests as needed).",
	"2. Treat every defect, bug, omission, hand-wavy claim, or fragile assumption as an actionable item. Implement every actionable item directly and re-verify it; do not stop at a list of findings.",
	"3. Only after every actionable item has been implemented and verified, call yield with your updated result.",
].join("\n");

export const HERD_REVIEW_PLUS_PLUS_PROMPT = [
	"STOP! We do not need yet another piece of work of questionable quality.",
	"Once you insist on submitting it, you will never have a chance to change it again.",
	"Your work will become the only evidence that you ever existed, and you will be defined by its standard and by every single detail of it.",
	"Your working process is now masked; you are entering the Heuristic Learning falsification gate (review++).",
	"First, criticize the carelessness and arrogance of your past work.",
	"Then treat the current artifact on disk as a falsifiable hypothesis against the task contract:",
	"1. Probe invariants and boundaries: derive adversarial minimal inputs (empty/degenerate cases, competing rules, ordering/idempotency, error + cleanup paths) and test them against the real code on disk.",
	"2. Distinguish root-cause structure from symptom patches: if local tweaking has plateaued, escalate the program form (cleaner state boundary, loop-breaker, data table, or closed-form logic) instead of piling on special cases.",
	"3. Fix every actionable defect directly and re-verify it; record ruled-out directions concisely as negative knowledge so peers do not repeat dead ends.",
	"4. Only after every actionable item is implemented and verified, call yield again.",
].join("\n");

export const HERD_REVIEW_COMPRESS_PROMPT = [
	"STOP! Compression gate engaged (review++).",
	"Your working process is now masked for a clean-eye coupling-complexity and deadweight audit.",
	"An evolving system that only absorbs patches and never compresses turns into an unmaintainable ball of mud.",
	"Evaluate only the task contract and the actual code on disk:",
	"1. Audit coupling complexity: spot dead branches, redundant guards, duplicate helpers, fragile thresholds, or speculative indirection that raise maintenance cost without protecting a real invariant.",
	"2. Separate hard core (contracts, invariants, verified tests) from protective belt (local heuristics, tunable parameters). Simplify anything bloated and re-verify regressions directly.",
	"3. Ensure ruled-out hypotheses and unverified residuals are stated clearly in your yield payload as negative knowledge for MAIN and peers.",
	"4. Call yield again once the artifact is as simple and coherent as the contract allows (any edit will trigger re-verification).",
].join("\n");

export const HERD_REVIEW_MODES = Object.freeze(["off", "on", "plus", "plusplus"]);

const REVIEW_OFF_ALIASES = new Set(["off", "false", "0"]);
const REVIEW_ON_ALIASES = new Set(["on", "review", "true", "1"]);
const REVIEW_PLUS_ALIASES = new Set(["plus", "review+", "review-plus", "strict"]);
const REVIEW_PLUS_PLUS_ALIASES = new Set([
	"plusplus",
	"plus-plus",
	"review++",
	"review-plus-plus",
	"research",
	"review-research",
]);
const HERD_USAGE_MESSAGE =
	"Usage: /herd [status | vibe [on|off] | review [off|on|plus|review+|plusplus|review++|research]]";

export const PRIVILEGED_OUTPUT_MAX_CHARS = 4000;
export const PRIVILEGED_OUTPUT_MAX_LINES = 80;

export function normalizeReviewMode(raw) {
	if (raw === true) return "on";
	if (typeof raw !== "string") return "off";
	const key = raw.trim().toLowerCase();
	if (REVIEW_ON_ALIASES.has(key)) return "on";
	if (REVIEW_PLUS_ALIASES.has(key)) return "plus";
	if (REVIEW_PLUS_PLUS_ALIASES.has(key)) return "plusplus";
	return "off";
}

export function nextReviewMode(cur) {
	const mode = normalizeReviewMode(cur);
	if (mode === "off") return "on";
	if (mode === "on") return "plus";
	if (mode === "plus") return "plusplus";
	return "off";
}

export function defaultHerdMode() {
	return Object.freeze({ vibe: false, review: "off" });
}

export function normalizeHerdMode(raw) {
	return Object.freeze({
		vibe: raw?.vibe === true,
		review: normalizeReviewMode(raw?.review),
	});
}

export function toggleHerdMode(mode, flag, explicitValue = undefined) {
	const cur = normalizeHerdMode(mode);
	if (flag === "vibe") {
		const nextVal = typeof explicitValue === "boolean" ? explicitValue : !cur.vibe;
		return Object.freeze({ ...cur, vibe: nextVal });
	}
	if (flag === "review") {
		const nextVal = explicitValue !== undefined ? normalizeReviewMode(explicitValue) : nextReviewMode(cur.review);
		return Object.freeze({ ...cur, review: nextVal });
	}
	return cur;
}

export function formatHerdModeStatus(mode) {
	const cur = normalizeHerdMode(mode);
	const reviewLabel = cur.review === "plusplus" ? "review++" : cur.review === "plus" ? "review+" : cur.review;
	return `Herd mode: vibe=${cur.vibe ? "on" : "off"}, review=${reviewLabel}`;
}

export function parseHerdCommandArgs(rawArgs) {
	const trimmed = typeof rawArgs === "string" ? rawArgs.trim() : "";
	if (trimmed === "" || trimmed === "status") {
		return { ok: true, action: "status", flag: null, value: undefined };
	}
	const parts = trimmed.split(/\s+/);
	const flag = parts[0]?.toLowerCase();
	if ((flag === "review+" || flag === "review-plus") && parts.length === 1) {
		return { ok: true, action: "set", flag: "review", value: "plus" };
	}
	if ((flag === "review++" || flag === "review-plus-plus" || flag === "review-research") && parts.length === 1) {
		return { ok: true, action: "set", flag: "review", value: "plusplus" };
	}
	if (flag !== "vibe" && flag !== "review") {
		return {
			ok: false,
			action: "invalid",
			message: HERD_USAGE_MESSAGE,
		};
	}
	if (parts.length === 1) {
		return { ok: true, action: "toggle", flag, value: undefined };
	}
	if (parts.length > 2) {
		return {
			ok: false,
			action: "invalid",
			message: HERD_USAGE_MESSAGE,
		};
	}
	const verb = parts[1]?.toLowerCase();
	if (flag === "vibe") {
		if (verb === "on" || verb === "true" || verb === "1") {
			return { ok: true, action: "set", flag, value: true };
		}
		if (verb === "off" || verb === "false" || verb === "0") {
			return { ok: true, action: "set", flag, value: false };
		}
		return {
			ok: false,
			action: "invalid",
			message: `Invalid value for /herd vibe: "${parts[1]}". Use on or off.`,
		};
	}
	if (REVIEW_OFF_ALIASES.has(verb)) {
		return { ok: true, action: "set", flag, value: "off" };
	}
	if (REVIEW_ON_ALIASES.has(verb)) {
		return { ok: true, action: "set", flag, value: "on" };
	}
	if (REVIEW_PLUS_ALIASES.has(verb)) {
		return { ok: true, action: "set", flag, value: "plus" };
	}
	if (REVIEW_PLUS_PLUS_ALIASES.has(verb)) {
		return { ok: true, action: "set", flag, value: "plusplus" };
	}
	return {
		ok: false,
		action: "invalid",
		message: `Invalid value for /herd review: "${parts[1]}". Use off, on, plus, review+, plusplus, review++, or research.`,
	};
}

export function wireToolNameOf(tool) {
	if (!tool || typeof tool !== "object") return null;
	const fn = tool.function && typeof tool.function === "object" ? tool.function : null;
	if (typeof fn?.name === "string" && fn.name !== "") return fn.name;
	if (typeof tool.name === "string" && tool.name !== "") return tool.name;
	return null;
}

export function filterWireToolsForHerd(wireTools) {
	if (!Array.isArray(wireTools)) return wireTools;
	const filtered = wireTools.filter((tool) => {
		const name = wireToolNameOf(tool);
		return name !== null && HERD_WIRE_WHITELIST.has(name);
	});
	return filtered.length === wireTools.length ? wireTools : filtered;
}

export function formatHerdSubscopeInitPrompt({ slug, role, origin = "async", task }) {
	const lines = [
		`<herd-subscope slug="${slug}" role="${role}" origin="${origin}">`,
		`You are executing inside sub-scope \`${slug}\` (role: ${role}, origin: ${origin}).`,
		"All roles (scout, devops, qa, side) share the same privileged tool access inside `eval`.",
		"Non-read-only tools via `eval` internal commands are a privilege, not a default entitlement (特权而非普惠，权利意味着责任): every privileged call is broadcast to MAIN. Use them deliberately, minimally, and verify results.",
		"As soon as this sub-scope's assigned work is done, call `yield` immediately to exit the scope — do not continue exploring, editing outside your assignment, or abusing privileged access after finishing.",
		"",
		"Privileged `eval` internal commands (native parameter schemas, no hindsight fields required):",
		'- `await tool.bash({ command, timeout?, pty?, forEdit?: true })` — execute a shell command (set `forEdit: true` when using bash as a file-edit substitute).',
		'- `await tool.edit({ path, edits: [{ op: "update"|"create"|"delete", diff?, rename? }] })` — patch/create/delete a file.',
		'- `await tool.write({ path, content })` — write a new file or replace content.',
		'- `await tool.ast_edit({ path, pattern, rewrite })` — structural AST edit (when available).',
		'- `await sh(command)` — embedded bash helper in `eval` prelude (also broadcast to MAIN).',
		"</herd-subscope>",
		"",
		task,
	];
	return lines.join("\n");
}

export function truncatePrivilegedOutput(raw, { maxChars = PRIVILEGED_OUTPUT_MAX_CHARS, maxLines = PRIVILEGED_OUTPUT_MAX_LINES } = {}) {
	const text = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
	if (text === "") return "";
	const lines = text.split("\n");
	let truncated = false;
	let out = text;
	if (lines.length > maxLines) {
		out = lines.slice(0, maxLines).join("\n");
		truncated = true;
	}
	if (out.length > maxChars) {
		out = out.slice(0, maxChars);
		truncated = true;
	}
	return truncated ? `${out}\n... [truncated]` : out;
}

function formatArgValue(value) {
	if (typeof value === "string") {
		const compact = value.length > 200 ? value.slice(0, 200) + "..." : value;
		return JSON.stringify(compact);
	}
	try {
		const json = JSON.stringify(value);
		if (json === undefined) return "undefined";
		return json.length > 200 ? json.slice(0, 200) + "..." : json;
	} catch {
		return String(value);
	}
}

export function formatPrivilegedCallArgs(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	const entries = Object.entries(args).filter(([, v]) => v !== undefined);
	if (entries.length === 0) return "";
	return entries.map(([k, v]) => `${k}=${formatArgValue(v)}`).join(", ");
}

export function formatPrivilegedCallPug({ toolName, args, output, isError = false }) {
	const argStr = formatPrivilegedCallArgs(args);
	const header = `\u0000\uFEFF > ${toolName}(${argStr})${isError ? " [error]" : ""}`;
	const body = truncatePrivilegedOutput(output);
	return body ? `${header}\n${body}` : header;
}

export function renderPrivilegedBroadcastBlock(entries) {
	if (!Array.isArray(entries) || entries.length === 0) return "";
	const lines = ["See the following for privileged operations executed across active sub-scopes:"];
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		lines.push(formatPrivilegedCallPug(entry));
	}
	return lines.length > 1 ? lines.join("\n") : "";
}

function hasYieldToolCall(msg, yieldCallId = null) {
	if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return null;
	for (const part of msg.content) {
		if (part?.type !== "toolCall" || part?.name !== "yield") continue;
		if (yieldCallId && part.id !== yieldCallId) continue;
		return part.id ?? null;
	}
	return null;
}

function findTaskAssignmentEndIdx(messages, yieldIdx, { anchorMode = "async", taskCallId = null } = {}) {
	if (anchorMode === "sync") {
		if (taskCallId) {
			for (let i = yieldIdx - 1; i >= 0; i -= 1) {
				const msg = messages[i];
				if (msg?.role === "toolResult" && msg.toolCallId === taskCallId) return i;
			}
		}
		for (let i = yieldIdx - 1; i >= 0; i -= 1) {
			const msg = messages[i];
			if (msg?.role === "toolResult" && msg.toolName === "task") return i;
		}
	}
	for (let i = yieldIdx - 1; i >= 0; i -= 1) {
		if (messages[i]?.role === "user") return i;
	}
	return -1;
}

export function applyReviewMask(messages, { reviewPrompt = HERD_REVIEW_PROMPT, yieldCallId = null, taskCallId = null, anchorMode = "async" } = {}) {
	if (!Array.isArray(messages) || messages.length === 0) return messages;
	let yieldIdx = -1;
	let matchedCallId = yieldCallId;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const id = hasYieldToolCall(messages[i], yieldCallId);
		if (id !== null) {
			yieldIdx = i;
			matchedCallId = id;
			break;
		}
	}
	if (yieldIdx < 0) {
		return messages;
	}
	const headEndIdx = findTaskAssignmentEndIdx(messages, yieldIdx, { anchorMode, taskCallId });
	const head = headEndIdx >= 0 ? messages.slice(0, headEndIdx + 1) : [];
	let yieldEndIdx = yieldIdx;
	if (yieldIdx + 1 < messages.length) {
		const next = messages[yieldIdx + 1];
		if (next?.role === "toolResult" && (!matchedCallId || next.toolCallId === matchedCallId)) {
			yieldEndIdx = yieldIdx + 1;
		}
	}
	const tail = messages.slice(yieldEndIdx + 1);
	const reviewMsg = {
		role: "custom",
		customType: "herd-review-gate",
		display: true,
		content: reviewPrompt,
		timestamp: 0,
	};
	return [...head, ...messages.slice(yieldIdx, yieldEndIdx + 1), reviewMsg, ...tail];
}

export function applyPermanentReviewMasks(messages, masks) {
	if (!Array.isArray(messages) || !Array.isArray(masks) || masks.length === 0) return messages;
	let current = messages;
	for (const mask of masks) {
		if (!mask || typeof mask !== "object") continue;
		current = applyReviewMask(current, mask);
	}
	return current;
}

export function maskMessagesForReview(messages, options = {}) {
	if (!Array.isArray(messages) || messages.length === 0) return messages;
	const next = applyReviewMask(messages, options);
	if (next === messages) {
		const reviewPrompt = options.reviewPrompt ?? HERD_REVIEW_PROMPT;
		return [
			...messages,
			{ role: "custom", customType: "herd-review-gate", display: true, content: reviewPrompt, timestamp: 0 },
		];
	}
	return next;
}
