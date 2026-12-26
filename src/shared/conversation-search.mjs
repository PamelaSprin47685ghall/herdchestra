import { stripAnsi } from "./tool-view.mjs";

// Only transcript content is searchable. Never index transport metadata,
// traces, binary attachments or the complete serialized message.
function toolText(value) {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(toolText).join("\n");
	if (!value || typeof value !== "object") return "";
	return toolText(value.text ?? value.content ?? value.output);
}

// Tool output also appears on the originating call. Index it once, on the
// actual result when it is available, and on the call for live previews.
export function resultIds(messages) {
	const ids = new Set();
	for (const message of messages) {
		if (message.role === "toolResult" && message.toolCallId) ids.add(message.toolCallId);
	}
	return ids;
}

export function messageText(message, paired) {
	if (message.role === "bashExecution" || message.role === "pythonExecution") {
		return stripAnsi([message.command ?? message.code, message.output ?? message.text].filter(Boolean).join("\n"));
	}
	if (message.summary) return stripAnsi(message.summary);
	const parts = [];
	for (const block of message.blocks ?? []) {
		if (block.type === "text" || block.type === "thinking") parts.push(block.text);
		if (block.type === "tool" || block.type === "toolCall") {
			parts.push(block.name, block.argsText || JSON.stringify(block.args));
			if (!paired?.has(block.toolCallId ?? block.id)) parts.push(block.resultText || toolText(block.result));
		}
	}
	if (!parts.length) parts.push(message.text);
	parts.push(message.path, message.content);
	return stripAnsi(parts.filter((part) => typeof part === "string" && part).join("\n"));
}

// Literal, case-insensitive matching. Preserve the original offsets even for
// Unicode characters whose lower-case form has a different length.
export function literalPattern(query) {
	return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
}

export function findMessage(message, pattern, paired, occurrence = 0, previewOf) {
	if (!pattern || !message.id) return null;
	const text = messageText(message, paired);
	pattern.lastIndex = 0;
	let match;
	let count = 0;
	for (let found = pattern.exec(text); found?.[0]; found = pattern.exec(text)) {
		if (count++ === occurrence) match = found;
	}
	if (!match) return null;
	const end = match.index + match[0].length;
	// Compare up to the match, not just its offset. A shortened earlier block
	// can move a later match or even create a spurious copy at the same offset.
	const visible = previewOf && messageText(previewOf(message), paired);
	const full = visible !== undefined && visible !== text;
	const excerpt = full && (end > visible.length || visible.slice(0, end) !== text.slice(0, end));
	return {
		id: message.id, role: message.role, count,
		prefix: text.slice(Math.max(0, match.index - (excerpt ? 160 : 32)), match.index),
		match: match[0], suffix: text.slice(end, end + (excerpt ? 160 : 56)),
		...(full ? { full: true, offset: match.index, excerpt } : {}),
	};
}

export function searchPage(page, query, previewOf, occurrence = 0) {
	if (!page.ok) return page;
	if (typeof query !== "string" || !query.trim() || query.length > 512 ||
		!Number.isSafeInteger(occurrence) || occurrence < 0) {
		return { ok: false, code: "invalid_search" };
	}
	const pattern = literalPattern(query);
	const paired = page.resultIndex ?? resultIds(page.messages);
	const hits = page.messages.map((message) => findMessage(message, pattern, paired, occurrence, previewOf)).filter(Boolean);
	return { ok: true, history: page.history, hits };
}
