// Lazy prefix inheritance value objects and pure context composition rules (#2).
// Child subscopes store zero parent history in their own transcript. On every
// child LLM request, composeChildContextMessages prepends the inherited prefix
// unless it is already present or the child has crossed a compaction boundary.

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

export function createDiskPointer({ sessionFile, byteOffset, leafId = null, excludeToolCallIds = [], trailingMessages = [] } = {}) {
	if (typeof sessionFile !== "string" || sessionFile.trim() === "") {
		throw new TypeError("Disk prefix pointer requires a non-empty sessionFile.");
	}
	if (typeof byteOffset !== "number" || !Number.isSafeInteger(byteOffset) || byteOffset < 0) {
		throw new TypeError("Disk prefix pointer requires a non-negative integer byteOffset.");
	}
	if (leafId !== null && (typeof leafId !== "string" || leafId === "")) {
		throw new TypeError("Disk prefix pointer leafId must be a non-empty string or null.");
	}
	return Object.freeze({
		kind: "disk",
		sessionFile: sessionFile.trim(),
		byteOffset,
		leafId,
		excludeToolCallIds: normalizeIds(excludeToolCallIds),
		trailingMessages: Array.isArray(trailingMessages) ? Object.freeze(trailingMessages.slice()) : Object.freeze([]),
	});
}

export function createMemoryPointer({ messages = [], excludeToolCallIds = [] } = {}) {
	if (!Array.isArray(messages)) {
		throw new TypeError("Memory prefix pointer requires a messages array.");
	}
	return Object.freeze({
		kind: "memory",
		messages: Object.freeze(messages.slice()),
		excludeToolCallIds: normalizeIds(excludeToolCallIds),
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
		if (message?.role === "compactionSummary" || message?.role === "branchSummary") return true;
	}
	return false;
}

export function sameContent(a, b) {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i += 1) {
			if (!sameContent(a[i], b[i])) return false;
		}
		return true;
	}
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (!Object.hasOwn(b, key) || !sameContent(a[key], b[key])) return false;
	}
	return true;
}

export function sameMessage(left, right) {
	if (left === right) return true;
	if (!left || !right || left.role !== right.role) return false;
	if (left.timestamp !== right.timestamp) return false;
	if (left.role === "compactionSummary" || left.role === "branchSummary") return left.summary === right.summary;
	if (left.role === "toolResult" && left.toolCallId !== right.toolCallId) return false;
	return sameContent(left.content, right.content);
}

export function startsWithPrefix(messages, prefix) {
	if (!Array.isArray(prefix) || prefix.length === 0) return true;
	if (!Array.isArray(messages) || messages.length < prefix.length) return false;
	return (
		sameMessage(messages[0], prefix[0]) &&
		sameMessage(messages[prefix.length - 1], prefix[prefix.length - 1])
	);
}

export function composeChildContextMessages(prefixMessages, childMessages) {
	const basePrefix = Array.isArray(prefixMessages) ? prefixMessages : [];
	const ownMessages = Array.isArray(childMessages) ? childMessages : [];
	if (basePrefix.length === 0) return ownMessages;
	if (startsWithPrefix(ownMessages, basePrefix)) return ownMessages;
	if (hasCompactionBoundary(ownMessages)) return ownMessages;
	return [...basePrefix, ...ownMessages];
}
