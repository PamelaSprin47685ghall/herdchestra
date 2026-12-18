// Lazy prefix inheritance value objects and pure context composition rules.
//
// An asynchronous subscope stores zero parent history in its own JSONL.
// At fork time the parent records a lightweight DiskPrefixPointer (sessionFile +
// byteOffset + leafId) or a MemoryPrefixPointer fallback (--no-session), along
// with its lazily-transplanted subscope batches (`transplants`). On every child
// LLM request the context hook prepends the materialized prefix.

import { withoutParkedGoal } from "./transcript.mjs";
import { applyLazyTransplants, normalizeTransplants } from "./transplant.mjs";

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

function describeValue(value) {
	if (typeof value === "string") return `string ${JSON.stringify(value)}`;
	if (typeof value === "number") return `number ${String(value)}`;
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

export function createDiskPointer({
	sessionFile,
	byteOffset,
	leafId = null,
	excludeToolCallIds = [],
	trailingMessages = [],
	transplants = [],
} = {}) {
	if (typeof sessionFile !== "string" || sessionFile.trim() === "") {
		throw new TypeError(`Disk prefix pointer requires a non-empty sessionFile; received ${describeValue(sessionFile)}.`);
	}
	if (typeof byteOffset !== "number" || !Number.isSafeInteger(byteOffset) || byteOffset < 0) {
		throw new TypeError(`Disk prefix pointer requires a non-negative integer byteOffset; received ${describeValue(byteOffset)}.`);
	}
	if (leafId !== null && (typeof leafId !== "string" || leafId === "")) {
		throw new TypeError(`Disk prefix pointer leafId must be a non-empty string or null; received ${describeValue(leafId)}.`);
	}
	const trailing = Array.isArray(trailingMessages) ? Object.freeze(trailingMessages.slice()) : Object.freeze([]);
	return Object.freeze({
		kind: "disk",
		sessionFile: sessionFile.trim(),
		byteOffset,
		leafId,
		excludeToolCallIds: normalizeIds(excludeToolCallIds),
		trailingMessages: trailing,
		transplants: normalizeTransplants(transplants),
	});
}

export function createMemoryPointer({
	messages = [],
	excludeToolCallIds = [],
	transplants = [],
} = {}) {
	if (!Array.isArray(messages)) {
		throw new TypeError(`Memory prefix pointer requires a messages array; received ${describeValue(messages)}.`);
	}
	return Object.freeze({
		kind: "memory",
		messages: Object.freeze(messages.slice()),
		excludeToolCallIds: normalizeIds(excludeToolCallIds),
		transplants: normalizeTransplants(transplants),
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

export function hasCompactionBoundary(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return false;
	for (const message of messages) {
		if (message?.role === "compactionSummary" || message?.role === "branchSummary") {
			return true;
		}
	}
	return false;
}

function sameBoundaryMessage(left, right) {
	if (left === right) return true;
	if (!left || !right || left.role !== right.role) return false;
	if (left.timestamp !== right.timestamp) return false;
	if (left.role === "compactionSummary" || left.role === "branchSummary") {
		return left.summary === right.summary;
	}
	if (left.role === "toolResult" && left.toolCallId !== right.toolCallId) return false;
	try {
		return JSON.stringify(left.content) === JSON.stringify(right.content);
	} catch {
		return false;
	}
}

export function startsWithPrefix(messages, prefix) {
	if (!Array.isArray(prefix) || prefix.length === 0) return true;
	if (!Array.isArray(messages) || messages.length < prefix.length) return false;
	return (
		sameBoundaryMessage(messages[0], prefix[0]) &&
		sameBoundaryMessage(messages[prefix.length - 1], prefix[prefix.length - 1])
	);
}

export function composeChildContextMessages(
	prefixMessages,
	childMessages,
	excludeToolCallIds = [],
	transplants = [],
) {
	const basePrefix = Array.isArray(prefixMessages) ? prefixMessages : [];
	const ownMessages = Array.isArray(childMessages) ? childMessages : [];
	const withoutGoal = withoutParkedGoal(basePrefix, excludeToolCallIds);
	const withTransplants = applyLazyTransplants(withoutGoal, transplants);
		if (withTransplants.length === 0) return ownMessages;
	if (startsWithPrefix(ownMessages, withTransplants)) return ownMessages;
	// Once the child session itself has compacted (its own messages carry a
	// compaction/branch summary that did not come from `withTransplants`), that
	// summary already absorbs the inherited prefix semantics—never prepend the
	// stale pre-compaction parent prefix again.
	if (hasCompactionBoundary(ownMessages)) return ownMessages;
	return [...withTransplants, ...ownMessages];
}
