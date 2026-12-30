import { isRealUser } from "../../../src/shared/transcript-groups.mjs";
import type { UiMessage } from "../protocol/types";
import { payloadWeight } from "./weighted-cache";

const sizes = new WeakMap<UiMessage, number>();
export function messageWeight(message: UiMessage) {
	let bytes = sizes.get(message);
	if (bytes === undefined || message.streaming) {
		bytes = payloadWeight(message);
		if (!message.streaming) sizes.set(message, bytes);
	}
	return bytes;
}

// Evict at the far edge, preferably at a prompt boundary. Preserve the
// requested page plus one adjacent turn for the reader's scroll anchor.
export function boundMessages(rows: UiMessage[], keep: "head" | "tail", minimum = 1) {
	let weight = 0;
	let length = 0;
	const head = keep === "head";
	while (length < rows.length) {
		weight += messageWeight(rows[head ? length : rows.length - length - 1]);
		if (length >= minimum && (length >= 120 || weight > 4 * 1024 * 1024)) break;
		length++;
	}
	if (length === rows.length) return { rows, dropped: 0, turns: 0 };
	let aligned = length;
	while (aligned > minimum && !isRealUser(rows[head ? aligned : rows.length - aligned])) aligned--;
	if (aligned > minimum) length = aligned;
	const dropped = head ? 0 : rows.length - length;
	return {
		rows: head ? rows.slice(0, length) : rows.slice(dropped),
		dropped, turns: rows.slice(0, dropped).filter(isRealUser).length,
	};
}
