// Lazy disk prefix pointer capture & memoized [0, byteOffset) byte-slice reader.
// V9 rewrite: strips v8 blog/work-notes/prompts baggage while preserving zero-copy
// parent history inheritance and explicit-fd byte-bounded reads.

import fs from "node:fs";
import {
	createDiskPointer,
	createMemoryPointer,
	isValidPrefixPointer,
	sameMessage,
} from "../core/prefix-pointer.mjs";
import { recordDiagnostic } from "./diagnostics.mjs";

const TITLE_SLOT_PREFIX = '{"type":"title_slot"';

function computeTrailingMessages(diskMessages, liveMessages) {
	if (!Array.isArray(liveMessages) || liveMessages.length === 0) return [];
	if (!Array.isArray(diskMessages) || diskMessages.length === 0) {
		return liveMessages.slice();
	}
	const lastDisk = diskMessages.at(-1);
	let anchor = -1;
	for (let index = liveMessages.length - 1; index >= 0; index -= 1) {
		if (sameMessage(liveMessages[index], lastDisk)) {
			anchor = index;
			break;
		}
	}
	if (anchor < 0) return [];
	return liveMessages.slice(anchor + 1);
}

export function capturePrefixPointer(sessionManager, liveMessages = null, excludeToolCallIds = []) {
	try {
		sessionManager?.flushSync?.();
	} catch (error) {
		recordDiagnostic("prefix", error, { phase: "flushSync" });
	}

	let sessionFile = null;
	try {
		const raw = sessionManager?.getSessionFile?.();
		if (typeof raw === "string" && raw.trim() !== "") sessionFile = raw.trim();
	} catch {
		sessionFile = null;
	}

	if (sessionFile) {
		try {
			const stat = fs.statSync(sessionFile);
			if (stat.isFile() && stat.size > 0) {
				let leafId = null;
				try {
					const rawLeaf = sessionManager?.getLeafId?.();
					if (typeof rawLeaf === "string" && rawLeaf !== "") leafId = rawLeaf;
				} catch {
					leafId = null;
				}

				let trailingMessages = [];
				if (Array.isArray(liveMessages) && liveMessages.length > 0) {
					let diskMessages = null;
					try {
						const built = sessionManager?.buildSessionContext?.();
						if (Array.isArray(built?.messages)) diskMessages = built.messages;
					} catch {
						diskMessages = null;
					}
					if (diskMessages) {
						trailingMessages = computeTrailingMessages(diskMessages, liveMessages);
					}
				}

				return createDiskPointer({
					sessionFile,
					byteOffset: stat.size,
					leafId,
					excludeToolCallIds,
					trailingMessages,
				});
			}
		} catch (error) {
			recordDiagnostic("prefix", error, { phase: "stat", sessionFile });
		}
	}

	let fallbackMessages = Array.isArray(liveMessages) && liveMessages.length > 0 ? liveMessages : null;
	if (!fallbackMessages) {
		try {
			const built = sessionManager?.buildSessionContext?.();
			if (Array.isArray(built?.messages)) fallbackMessages = built.messages;
		} catch {
			fallbackMessages = null;
		}
	}
	if (!fallbackMessages) {
		try {
			const branch = sessionManager?.getBranch?.();
			if (Array.isArray(branch)) {
				fallbackMessages = branch
					.filter((entry) => entry?.type === "message" && entry.message)
					.map((entry) => entry.message);
			}
		} catch {
			fallbackMessages = [];
		}
	}
	return createMemoryPointer({
		messages: fallbackMessages ?? [],
		excludeToolCallIds,
	});
}

export function readPrefixSliceFromDisk(sessionFile, byteOffset) {
	if (typeof sessionFile !== "string" || sessionFile.trim() === "") {
		throw new TypeError("readPrefixSliceFromDisk requires a non-empty sessionFile.");
	}
	if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) {
		throw new TypeError("readPrefixSliceFromDisk requires a non-negative integer byteOffset.");
	}
	if (byteOffset === 0) return "";

	const fd = fs.openSync(sessionFile, "r");
	try {
		const buffer = Buffer.allocUnsafe(byteOffset);
		let offset = 0;
		while (offset < byteOffset) {
			const bytesRead = fs.readSync(fd, buffer, offset, byteOffset - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		return buffer.subarray(0, offset).toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

function parseJsonlLines(content) {
	const entries = [];
	for (const rawLine of content.split("\n")) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith(TITLE_SLOT_PREFIX)) continue;
		try {
			const parsed = JSON.parse(line);
			if (parsed && typeof parsed === "object") entries.push(parsed);
		} catch {
			// Ignore partial/malformed trailing lines.
		}
	}
	return entries;
}

function entryToMessage(entry) {
	if (!entry || typeof entry !== "object") return null;
	if (entry.type === "message" && entry.message && typeof entry.message === "object") {
		return entry.message;
	}
	if (entry.type === "branch_summary") {
		return {
			role: "branchSummary",
			summary: entry.summary ?? "",
			fromId: entry.fromId,
			timestamp: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : entry.timestamp ?? 0,
		};
	}
	if (entry.type === "custom_message") {
		return {
			role: "custom",
			customType: entry.customType,
			content: entry.content,
			...(entry.display !== undefined ? { display: entry.display } : {}),
			...(entry.details !== undefined ? { details: entry.details } : {}),
			attribution: entry.attribution,
			synthetic: entry.synthetic,
			excludeFromContext: entry.excludeFromContext,
			timestamp: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : entry.timestamp,
		};
	}
	return null;
}

function buildContextFromJsonl(content, leafId = null) {
	const entries = parseJsonlLines(content).filter((entry) => entry.type !== "session" && entry.type !== "title_slot");
	if (entries.length === 0) return [];

	const byId = new Map();
	let lastIdEntry = null;
	for (const entry of entries) {
		if (typeof entry.id === "string" && entry.id !== "") {
			byId.set(entry.id, entry);
			if (entry.type === "message" || entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary") {
				lastIdEntry = entry;
			}
		}
	}

	let ordered;
	if (byId.size > 0) {
		const start = (typeof leafId === "string" && byId.get(leafId)) || lastIdEntry;
		if (!start) return [];
		const chain = [];
		const visited = new Set();
		let cursor = start;
		while (cursor && !visited.has(cursor.id)) {
			visited.add(cursor.id);
			chain.push(cursor);
			cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) ?? null : null;
		}
		chain.reverse();
		ordered = chain;
	} else {
		ordered = entries;
	}

	let startIndex = 0;
	let compactionSummary = null;
	for (let index = ordered.length - 1; index >= 0; index -= 1) {
		const entry = ordered[index];
		if (entry.type === "compaction") {
			if (typeof entry.summary === "string" && entry.summary !== "") {
				compactionSummary = {
					role: "compactionSummary",
					summary: entry.summary,
					tokensBefore: entry.tokensBefore ?? 0,
					timestamp: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : entry.timestamp ?? 0,
				};
			}
			if (typeof entry.firstKeptEntryId === "string" && entry.firstKeptEntryId !== "") {
				const keptIndex = ordered.findIndex((item) => item.id === entry.firstKeptEntryId);
				startIndex = keptIndex >= 0 ? keptIndex : index + 1;
			} else {
				startIndex = index + 1;
			}
			break;
		}
	}

	const messages = [];
	if (compactionSummary) messages.push(compactionSummary);
	for (let index = startIndex; index < ordered.length; index += 1) {
		const message = entryToMessage(ordered[index]);
		if (message) messages.push(message);
	}
	return messages;
}

function stripExcludedToolResults(messages, excludeIds) {
	if (!Array.isArray(excludeIds) || excludeIds.length === 0) return messages;
	const excluded = new Set(excludeIds);
	return messages.filter((msg) => !(msg?.role === "toolResult" && excluded.has(msg.toolCallId)));
}

export function createPrefixMaterializer({ parseSessionContent = null, buildSessionContext = null } = {}) {
	const cache = new WeakMap();

	function materializeFromDisk(pointer) {
		const rawSlice = readPrefixSliceFromDisk(pointer.sessionFile, pointer.byteOffset);
		if (rawSlice === "") return [];

		let messages = null;
		if (typeof parseSessionContent === "function" && typeof buildSessionContext === "function") {
			try {
				const loaded = parseSessionContent(rawSlice);
				const sessionEntries = Array.isArray(loaded?.entries)
					? loaded.entries.filter((entry) => entry?.type !== "session")
					: [];
				const built = buildSessionContext(sessionEntries, pointer.leafId ?? undefined);
				if (Array.isArray(built?.messages)) messages = built.messages;
			} catch (error) {
				recordDiagnostic("prefix", error, { phase: "host-parse-fallback" });
				messages = null;
			}
		}
		return messages ?? buildContextFromJsonl(rawSlice, pointer.leafId);
	}

	function materialize(pointer) {
		if (!isValidPrefixPointer(pointer)) return Object.freeze([]);
		const cached = cache.get(pointer);
		if (cached) return cached;

		let baseMessages;
		if (pointer.kind === "memory") {
			baseMessages = pointer.messages.slice();
		} else {
			try {
				baseMessages = materializeFromDisk(pointer);
			} catch (error) {
				recordDiagnostic("prefix", error, { phase: "materialize", sessionFile: pointer.sessionFile });
				baseMessages = [];
			}
			if (pointer.trailingMessages.length > 0) {
				baseMessages = [...baseMessages, ...pointer.trailingMessages];
			}
		}

		const cleaned = Object.freeze(stripExcludedToolResults(baseMessages, pointer.excludeToolCallIds));
		cache.set(pointer, cleaned);
		return cleaned;
	}

	return { materialize };
}
