// Pure synchronous worker prose extraction and main-facing report composition
// (zero I/O, zero async/await, zero host imports).
//
// Extracts only prose (`type: "text"` / string content) authored by an async
// worker's own assistant turns—strictly excluding any conversation messages
// inherited from the parent session—and composes the report delivered to the
// main conversation when the worker calls `break({ relax })`.

function samePrefixMessage(left, right) {
	if (left === right) return true;
	if (!left || !right || left.role !== right.role) return false;
	if (left.timestamp !== right.timestamp) return false;
	if (left.role === "toolResult" && left.toolCallId !== right.toolCallId) return false;
	try {
		return JSON.stringify(left.content) === JSON.stringify(right.content);
	} catch {
		return false;
	}
}

function userMessageText(message) {
	if (!message || (message.role !== "user" && message.role !== "developer")) return "";
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";
	const parts = [];
	for (const block of message.content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
			parts.push(block.text.trim());
		}
	}
	return parts.join("\n");
}

function isBirthReceiptMessage(message, normalizedBirth, scopeMarker) {
	if (!message || (message.role !== "user" && message.role !== "developer")) return false;
	const fullText = userMessageText(message);
	if (fullText === "") return false;
	if (normalizedBirth !== "" && (fullText === normalizedBirth || fullText.includes(normalizedBirth))) {
		return true;
	}
	if (scopeMarker !== "" && fullText.startsWith(scopeMarker)) {
		return true;
	}
	if (scopeMarker !== "" && Array.isArray(message.content)) {
		for (const block of message.content) {
			if (block?.type === "text" && typeof block.text === "string" && block.text.trim().startsWith(scopeMarker)) {
				return true;
			}
		}
	}
	return false;
}

function matchesLeadingPrefix(messages, parentPrefix) {
	if (!Array.isArray(parentPrefix) || parentPrefix.length === 0) return false;
	if (!Array.isArray(messages) || messages.length < parentPrefix.length) return false;
	for (let index = 0; index < parentPrefix.length; index += 1) {
		if (!samePrefixMessage(messages[index], parentPrefix[index])) return false;
	}
	return true;
}

/**
 * Strip any inherited parent conversation messages from a worker message list.
 *
 * Defense in depth:
 * 1. If `messages` begins with `parentPrefix`, slice past `parentPrefix.length`.
 * 2. If the worker's unique birth receipt (`You are now in the scope <scopeId>,`)
 *    appears in a `user` message, slice past that birth message so nothing
 *    preceding the worker's start can ever leak—even if inherited history was
 *    transformed or relaxed relative to `parentPrefix`.
 */
export function stripInheritedWorkerPrefix(
	messages,
	{ parentPrefix = [], birthReceipt = "", scopeId = "" } = {},
) {
	const list = Array.isArray(messages) ? messages : [];
	if (list.length === 0) return [];

	let slice = matchesLeadingPrefix(list, parentPrefix)
		? list.slice(parentPrefix.length)
		: list;

	const normalizedBirth = typeof birthReceipt === "string" ? birthReceipt.trim() : "";
	const scopeMarker =
		typeof scopeId === "string" && scopeId.trim() !== ""
			? `You are now in the scope ${scopeId.trim()},`
			: "";

	if (normalizedBirth !== "" || scopeMarker !== "") {
		for (let index = 0; index < slice.length; index += 1) {
			if (isBirthReceiptMessage(slice[index], normalizedBirth, scopeMarker)) {
				slice = slice.slice(index + 1);
				break;
			}
		}
	}

	return slice;
}

/**
 * Extract trimmed prose text from one assistant message, ignoring thinking
 * blocks, tool calls, non-assistant messages, and provider-error turns.
 */
export function extractAssistantProse(message) {
	if (!message || message.role !== "assistant") return "";
	if (message.stopReason === "error") return "";
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";

	const parts = [];
	for (const block of message.content) {
		if (block?.type === "text" && typeof block.text === "string") {
			const trimmed = block.text.trim();
			if (trimmed !== "") parts.push(trimmed);
		}
	}
	return parts.join("\n\n");
}

/**
 * Extract all chronological prose outputs authored by the worker itself
 * (strictly excluding inherited parent messages).
 */
export function extractWorkerProseList(messages, options = {}) {
	const ownMessages = stripInheritedWorkerPrefix(messages, options);
	const prose = [];
	for (const message of ownMessages) {
		const text = extractAssistantProse(message);
		if (text !== "") prose.push(text);
	}
	return Object.freeze(prose);
}

/**
 * Compose the main-conversation report payload from optional explicit report
 * text (legacy callers) and all of the worker's own prose outputs.
 *
 * - No prose: returns `report` verbatim.
 * - Prose only: returns `Prose:\n...`.
 * - Single prose segment identical to `report`: returns `report` without duplication.
 * - Both present: returns clearly separated `Report:` and `Prose:` sections.
 */
export function composeWorkerReport({ prose = [], report = "" } = {}) {
	const reportText = typeof report === "string" ? report.trim() : "";
	const proseList = [];
	for (const item of Array.isArray(prose) ? prose : []) {
		if (typeof item === "string" && item.trim() !== "") {
			proseList.push(item.trim());
		}
	}

	if (proseList.length === 0) return reportText;
	if (reportText === "") return `Prose:\n${proseList.join("\n\n")}`;
	if (proseList.length === 1 && proseList[0] === reportText) return reportText;

	return `Report:\n${reportText}\n\nProse:\n${proseList.join("\n\n")}`;
}
