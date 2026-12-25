import { isRealUser } from "../../shared/transcript-groups.mjs";

// A completed response has visible assistant content. Tool-only steps, private
// reasoning, failures and cancellation must not turn a busy spinner into unread.
export function isReply(message) {
	if (message?.role !== "assistant" || message.isError || message.errorMessage || message.synthetic ||
		["toolUse", "error", "aborted"].includes(message.stopReason)) return false;
	const body = message.content;
	if (typeof body === "string") return Boolean(body.trim());
	return Array.isArray(body) && body.some(part => part?.type === "image" ||
		(part?.type === "text" && typeof part.text === "string" && part.text.trim()));
}

export function timestampMs(value) {
	const ms = typeof value === "string" ? Date.parse(value) : value;
	return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : undefined;
}

// A resume may append settings, a generated title or extension state without
// adding a turn. Only activity visible in the conversation counts.
export function messageTime(entry) {
	if (entry?.type !== "message") return undefined;
	if (!isRealUser(entry.message) && !isReply(entry.message)) return undefined;
	return timestampMs(entry.timestamp) ?? timestampMs(entry.message?.timestamp);
}
