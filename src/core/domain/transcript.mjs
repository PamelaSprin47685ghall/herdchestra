// Transcript hygiene transforms: append-only native exit boundary and paired
// parked-goal stripping without mutating the audit history.

export const NATIVE_BOUNDARY_SIG = "steward:native-boundary";

export function nativeStewardBoundary(messages) {
	const list = Array.isArray(messages) ? messages : [];
	let prior = null;
	for (let index = list.length - 1; index >= 0; index -= 1) {
		if (list[index]?.herdSkill === true) {
			prior = list[index];
			break;
		}
	}
	if (!prior || prior.capSig === NATIVE_BOUNDARY_SIG) return null;
	return {
		role: "user",
		content: [
			{
				type: "text",
				text: "mode: NATIVE\nEarlier Herdchestra receipts describe completed work, not the current mode. No scope is open; use normal host tools directly. Start a Herdchestra task only if this request benefits from parallel or isolated roles.",
			},
		],
		attribution: "agent",
		timestamp: Date.now(),
		herdSkill: true,
		capSig: NATIVE_BOUNDARY_SIG,
		capKeys: [],
	};
}

export function withoutParkedGoal(messages, knownIds = new Set()) {
	const list = Array.isArray(messages) ? messages : [];
	const ids = new Set();
	if (knownIds instanceof Set || Array.isArray(knownIds)) {
		for (const id of knownIds) {
			if (typeof id === "string" && id !== "") ids.add(id);
		}
	}
	for (const message of list) {
		if (message?.role === "toolResult" && message.details?.stewardPark === true && message.toolCallId) {
			ids.add(message.toolCallId);
		}
	}
	if (ids.size === 0) return list;

	const out = [];
	for (const message of list) {
		if (message?.role === "toolResult" && ids.has(message.toolCallId)) continue;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) {
			out.push(message);
			continue;
		}
		const blocks = message.content.filter((part) => part?.type !== "toolCall" || !ids.has(part.id));
		if (blocks.length === message.content.length) {
			out.push(message);
			continue;
		}
		if (blocks.some((part) => part?.type === "text" || part?.type === "toolCall")) {
			out.push({ ...message, content: blocks });
		}
	}
	return out;
}
