// Lazy prefix inheritance value objects and pure context composition rules.
//
// An asynchronous QA sub-session stores zero parent history in its own JSONL.
// At fork time the parent records a lightweight DiskPrefixPointer (sessionFile +
// byteOffset + leafId) or a MemoryPrefixPointer fallback (--no-session). On
// every child LLM request the context hook prepends the materialized prefix.

import { applyRelax, normalizeRelaxRules } from "./relax.mjs";
import { withoutParkedGoal } from "./transcript.mjs";

function normalizeIds(ids) {
	if (!ids) return Object.freeze([]);
	const list = ids instanceof Set ? [...ids] : Array.isArray(ids) ? ids : [];
	const unique = [];
	const seen = new Set();
	for (const id of list) {
		if (typeof id === "string" && id !== "" && !seen.has(id)) {
			seen.add(id);
			unique.push(id);
		}
	}
	return Object.freeze(unique);
}

export function createDiskPointer({
	sessionFile,
	byteOffset,
	leafId = null,
	excludeToolCallIds = [],
	trailingMessages = [],
	relaxRules = {},
} = {}) {
	if (typeof sessionFile !== "string" || sessionFile.trim() === "") {
		throw new TypeError("Disk prefix pointer requires a non-empty sessionFile.");
	}
	if (typeof byteOffset !== "number" || !Number.isSafeInteger(byteOffset) || byteOffset < 0) {
		throw new TypeError("Disk prefix pointer requires a non-negative integer byteOffset.");
	}
	if (leafId !== null && (typeof leafId !== "string" || leafId === "")) {
		throw new TypeError("Disk prefix pointer leafId must be a non-empty string or null.");
	}
	const trailing = Array.isArray(trailingMessages) ? Object.freeze(trailingMessages.slice()) : Object.freeze([]);
	return Object.freeze({
		kind: "disk",
		sessionFile: sessionFile.trim(),
		byteOffset,
		leafId,
		excludeToolCallIds: normalizeIds(excludeToolCallIds),
		trailingMessages: trailing,
		relaxRules: normalizeRelaxRules(relaxRules),
	});
}

export function createMemoryPointer({ messages = [], excludeToolCallIds = [], relaxRules = {} } = {}) {
	if (!Array.isArray(messages)) {
		throw new TypeError("Memory prefix pointer requires a messages array.");
	}
	return Object.freeze({
		kind: "memory",
		messages: Object.freeze(messages.slice()),
		excludeToolCallIds: normalizeIds(excludeToolCallIds),
		relaxRules: normalizeRelaxRules(relaxRules),
	});
}

export function isValidPrefixPointer(pointer) {
	if (!pointer || typeof pointer !== "object") return false;
	if (pointer.kind === "disk") {
		return (
			typeof pointer.sessionFile === "string" &&
			pointer.sessionFile.trim() !== "" &&
			typeof pointer.byteOffset === "number" &&
			Number.isSafeInteger(pointer.byteOffset) &&
			pointer.byteOffset >= 0 &&
			(pointer.leafId === null || (typeof pointer.leafId === "string" && pointer.leafId !== "")) &&
			Array.isArray(pointer.excludeToolCallIds) &&
			Array.isArray(pointer.trailingMessages)
		);
	}
	if (pointer.kind === "memory") {
		return Array.isArray(pointer.messages) && Array.isArray(pointer.excludeToolCallIds);
	}
	return false;
}

export function composeChildContextMessages(
	prefixMessages,
	childMessages,
	excludeToolCallIds = [],
	relaxRules = {},
) {
	const basePrefix = Array.isArray(prefixMessages) ? prefixMessages : [];
	const ownMessages = Array.isArray(childMessages) ? childMessages : [];
	const filteredPrefix = applyRelax(withoutParkedGoal(basePrefix, excludeToolCallIds), relaxRules);
	return [...filteredPrefix, ...ownMessages];
}
