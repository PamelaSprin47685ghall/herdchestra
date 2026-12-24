// Pure synchronous worker prose extraction and report composition (#1).
// Excludes inherited parent messages so yield reports contain only worker output.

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
	if (fullText(message) === "") return false;
	const text = fullText(message);
	if (normalizedBirth !== "" && (text === normalizedBirth || text.includes(normalizedBirth))) return true;
	if (scopeMarker !== "" && text.startsWith(scopeMarker)) return true;
	if (scopeMarker !== "" && Array.isArray(message.content)) {
		for (const block of message.content) {
			if (block?.type === "text" && typeof block.text === "string" && block.text.trim().startsWith(scopeMarker)) {
				return true;
			}
		}
	}
	return false;
}

const fullText = userMessageText;

function matchesLeadingPrefix(messages, parentPrefix) {
	if (!Array.isArray(parentPrefix) || parentPrefix.length === 0) return false;
	if (!Array.isArray(messages) || messages.length < parentPrefix.length) return false;
	for (let index = 0; index < parentPrefix.length; index += 1) {
		if (!samePrefixMessage(messages[index], parentPrefix[index])) return false;
	}
	return true;
}

export function stripInheritedWorkerPrefix(messages, { parentPrefix = [], birthReceipt = "", scopeId = "" } = {}) {
	const list = Array.isArray(messages) ? messages : [];
	if (list.length === 0) return [];

	let slice = matchesLeadingPrefix(list, parentPrefix) ? list.slice(parentPrefix.length) : list;

	const normalizedBirth = typeof birthReceipt === "string" ? birthReceipt.trim() : "";
	const scopeMarker =
		typeof scopeId === "string" && scopeId.trim() !== "" ? `You are now in the scope ${scopeId.trim()},` : "";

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

export function extractAssistantProse(message) {
	if (!message || message.role !== "assistant" || message.stopReason === "error") return "";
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

export function extractWorkerProseList(messages, options = {}) {
	const ownMessages = stripInheritedWorkerPrefix(messages, options);
	const prose = [];
	for (const message of ownMessages) {
		const text = extractAssistantProse(message);
		if (text !== "") prose.push(text);
	}
	return Object.freeze(prose);
}

export function composeWorkerReport({ prose = [] } = {}) {
	const proseList = [];
	for (const item of Array.isArray(prose) ? prose : []) {
		if (typeof item === "string" && item.trim() !== "") proseList.push(item.trim());
	}
	if (proseList.length === 0) return "";
	return `Prose:\n${proseList.join("\n\n")}`;
}
