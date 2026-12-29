import { isReply, timestampMs } from "./session-activity.mjs";
import { REPLY_TIMING } from "./reply-timing.mjs";

// Historical messages use the entry id. Live replies can still have a transient
// stream id, so accept a timestamp only when it identifies a single reply.
export function replyLeaf(entries, { messageId, timestamp }) {
	if (typeof messageId !== "string" || !messageId) return;
	const time = timestampMs(timestamp);
	if (timestamp != null && !time) return;
	const at = entry => timestampMs(entry.message?.timestamp ?? entry.timestamp);
	let index = entries.findIndex(entry => entry.id === messageId);
	if (index < 0 && time) {
		for (const [i, entry] of entries.entries()) {
			if (entry.type !== "message" || entry.message?.role !== "assistant" || at(entry) !== time) continue;
			if (index >= 0) return;
			index = i;
		}
	}
	const entry = entries[index];
	if (entry?.type !== "message" || !isReply(entry.message) || (time && time !== at(entry))) return;

	// Include the completion marker without inheriting subsequent prompts.
	for (let i = index + 1; i < entries.length; i++) {
		const next = entries[i];
		if (next.type !== "custom") break;
		if (next.customType !== REPLY_TIMING) continue;
		if (next.data?.role !== "assistant" || !next.data.timestamp || next.data.timestamp !== at(entry)) break;
		return next.data.outcome === "completed" ? next.id : undefined;
	}
	return entry.id;
}
