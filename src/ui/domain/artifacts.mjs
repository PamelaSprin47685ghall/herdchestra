// Whole-branch artifact projection in bounded contiguous runs.
// Fixes the multi-toolCall-per-message bug by collecting every toolCall block
// in each candidate assistant message (including nested `js` innerCalls).

import { createArtifactCollector } from "./tool-artistry.mjs";
import { reconstructRange } from "./transcript.mjs";

export const HYDRATE_ARTIFACT_CHUNK = 256;

export function mayCarryToolCall(entry) {
	const message = entry?.message;
	if (!message) return false;
	const role = message.role;
	if (role === "bashExecution" || role === "pythonExecution" || role === "fileMention") return false;
	const content = message.content;
	if (!Array.isArray(content)) return false;
	for (const block of content) {
		if (block?.type === "toolCall") return true;
	}
	return false;
}

function pairsFromMessages(messages) {
	const pairs = [];
	for (const message of messages) {
		if (!Array.isArray(message?.blocks)) continue;
		for (const block of message.blocks) {
			if (block?.type !== "toolCall") continue;
			pairs.push({
				toolCall: block,
				toolResult: {
					content: block.result ?? (block.resultText ? [{ type: "text", text: block.resultText }] : []),
					isError: Boolean(block.isError),
					...(block.details ? { details: block.details } : {}),
				},
			});
		}
	}
	return pairs;
}

export function collectArtifacts({ entries, index, chunk = HYDRATE_ARTIFACT_CHUNK }) {
	const collector = createArtifactCollector();
	const list = entries ?? [];
	const total = index ? index.entryOfMessage.length : 0;
	let runStart = -1;
	const projectRun = (end) => {
		const built = reconstructRange(list, runStart, end, index);
		collector.add(pairsFromMessages(built));
		runStart = -1;
	};
	for (let ordinal = 0; ordinal < total; ordinal += 1) {
		if (!mayCarryToolCall(list[index.entryOfMessage[ordinal]])) {
			if (runStart >= 0) projectRun(ordinal);
			continue;
		}
		if (runStart >= 0 && ordinal - runStart >= chunk) projectRun(ordinal);
		if (runStart < 0) runStart = ordinal;
	}
	if (runStart >= 0) projectRun(total);
	return collector.list();
}

export function mergeLiveArtifact(existing, toolCall, toolResult, limit = 64) {
	const base = Array.isArray(existing) ? existing : [];
	if (!toolCall) return base;
	const collector = createArtifactCollector();
	collector.add([{ toolCall, toolResult }]);
	const fresh = collector.list();
	if (fresh.length === 0) return base;
	const byPath = new Map();
	for (const item of base) {
		if (item?.path) byPath.set(item.path, item);
	}
	let changed = false;
	for (const item of fresh) {
		const prev = byPath.get(item.path);
		if (!prev) {
			byPath.set(item.path, item);
			changed = true;
		} else if (item.kind === "edit" || item.kind === "write") {
			// A newer write/edit replaces an earlier read or older edit so the
			// workbench always shows the freshest diff and content.
			byPath.set(item.path, item);
			changed = true;
		}
	}
	if (!changed) return base;
	const list = [...byPath.values()];
	return list.length > limit ? list.slice(-limit) : list;
}
