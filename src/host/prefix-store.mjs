// Lazy disk prefix pointer capture & cached read-only byte-slice materializer.
//
// An asynchronous subscope never copies parent history into its own JSONL.
// At the fork point the parent flushes its SessionManager and captures a tiny
// DiskPrefixPointer { sessionFile, byteOffset, leafId, transplants }.
// Every subscope LLM call then materializes [0, byteOffset) from disk (memoized
// per pointer in a WeakMap) and splices lazily transplanted subscope records.

import fs from "node:fs";
import {
	createDiskPointer,
	createMemoryPointer,
	isValidPrefixPointer,
} from "../core/domain/prefix-pointer.mjs";
import { withoutParkedGoal } from "../core/domain/transcript.mjs";
import { applyLazyTransplants } from "../core/domain/transplant.mjs";
import { record } from "./diagnostics.mjs";

const TITLE_SLOT_PREFIX = '{"type":"title_slot"';

function sameLightweightMessage(left, right) {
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

function computeTrailingMessages(diskMessages, liveMessages) {
	if (!Array.isArray(liveMessages) || liveMessages.length === 0) return [];
	if (!Array.isArray(diskMessages) || diskMessages.length === 0) {
		return liveMessages.slice();
	}
	const lastDisk = diskMessages.at(-1);
	let anchor = -1;
	for (let index = liveMessages.length - 1; index >= 0; index -= 1) {
		if (sameLightweightMessage(liveMessages[index], lastDisk)) {
			anchor = index;
			break;
		}
	}
	if (anchor < 0) return [];
	return liveMessages.slice(anchor + 1);
}

/**
 * Capture the parent session's fork-point prefix pointer.
 *
 * Flushes the parent SessionManager to disk first so the recorded byteOffset
 * covers every message persisted up to this boundary. Falls back to an
 * in-memory pointer when running with --no-session or an ephemeral manager.
 */
export function capturePrefixPointer(
	sessionManager,
	liveMessages = null,
	parkedGoalIds = null,
	transplants = null,
) {
	const excludeToolCallIds = parkedGoalIds ? [...parkedGoalIds] : [];
	try {
		sessionManager?.flushSync?.();
	} catch (error) {
		record("prefix", error, { phase: "flushSync" });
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
					transplants,
				});
			}
		} catch (error) {
			record("prefix", error, { phase: "stat", sessionFile });
		}
	}

	let fallbackMessages = Array.isArray(liveMessages) ? liveMessages : null;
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
		transplants,
	});
}

function describeValue(value) {
	if (typeof value === "string") return `string ${JSON.stringify(value)}`;
	if (typeof value === "number") return `number ${String(value)}`;
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/**
 * Read strictly [0, byteOffset) bytes from a JSONL file using an explicit file
 * descriptor so concurrent appends by the parent past byteOffset are never seen.
 */
export function readPrefixSliceFromDisk(sessionFile, byteOffset) {
	if (typeof sessionFile !== "string" || sessionFile.trim() === "") {
		throw new TypeError(`readPrefixSliceFromDisk requires a non-empty sessionFile; received ${describeValue(sessionFile)}.`);
	}
	if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) {
		throw new TypeError(`readPrefixSliceFromDisk requires a non-negative integer byteOffset; received ${describeValue(byteOffset)}.`);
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

function parseJsonlFallback(content) {
	const entries = [];
	const lines = content.split("\n");
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (line === "") continue;
		if (line.startsWith(TITLE_SLOT_PREFIX)) continue;
		try {
			const parsed = JSON.parse(line);
			if (parsed && typeof parsed === "object") entries.push(parsed);
		} catch {
			// Leniently ignore partial/malformed trailing lines.
		}
	}
	return entries;
}

function entryToMessage(entry) {
	if (!entry || typeof entry !== "object") return null;
	if (entry.type === "message" && entry.message && typeof entry.message === "object") {
		return entry.message;
	}
	if (entry.type === "custom_message") {
		return {
			role: "custom",
			customType: entry.customType,
			content: entry.content,
			attribution: entry.attribution,
			synthetic: entry.synthetic,
			excludeFromContext: entry.excludeFromContext,
			timestamp: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : entry.timestamp,
		};
	}
	return null;
}

function fallbackBuildContextFromJsonl(content, leafId = null) {
	const rawEntries = parseJsonlFallback(content);
	const entries = rawEntries.filter((entry) => entry.type !== "session" && entry.type !== "title_slot");
	if (entries.length === 0) return [];

	const byId = new Map();
	let lastIdEntry = null;
	for (const entry of entries) {
		if (typeof entry.id === "string" && entry.id !== "") {
			byId.set(entry.id, entry);
			if (entry.type === "message" || entry.type === "custom_message" || entry.type === "compaction") {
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

	// Honor the last compaction boundary when present.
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
			if (typeof entry.firstKeptEntryId === "string") {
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

const DATE_CWD_REMINDER_CUSTOM_TYPE = "date-cwd-reminder";

/**
 * Extract only the lightweight `date-cwd-reminder` metadata custom entries from
 * the parent's [0, byteOffset) JSONL slice (zero conversation messages). Seeding
 * these into the child SessionManager lets omp replay the exact same historical
 * `<system-reminder>` bytes even across midnight rollover or cwd changes.
 */
export function readDateCwdRemindersFromPointer(pointer) {
	if (!isValidPrefixPointer(pointer) || pointer.kind !== "disk") return [];
	try {
		const rawSlice = readPrefixSliceFromDisk(pointer.sessionFile, pointer.byteOffset);
		if (!rawSlice) return [];
		const entries = parseJsonlFallback(rawSlice);
		const reminders = [];
		for (const entry of entries) {
			if (entry?.type === "custom" && entry.customType === DATE_CWD_REMINDER_CUSTOM_TYPE && entry.data) {
				reminders.push(entry.data);
			}
		}
		return reminders;
	} catch (error) {
		record("prefix", error, { phase: "read-reminders" });
		return [];
	}
}

/**
 * Create a cached materializer for DiskPrefixPointer / MemoryPrefixPointer.
 *
 * Prefers the host's parseSessionContent + buildSessionContext when supplied so
 * compaction, branch summaries, and title slots follow omp's exact semantics;
 * falls back to the built-in JSONL parent-chain builder otherwise.
 */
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
				if (Array.isArray(built?.messages)) {
					messages = built.messages;
				}
			} catch (error) {
				record("prefix", error, { phase: "host-parse-fallback" });
				messages = null;
			}
		}
		if (!messages) {
			messages = fallbackBuildContextFromJsonl(rawSlice, pointer.leafId);
		}
		return messages;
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
				record("prefix", error, { phase: "materialize", sessionFile: pointer.sessionFile });
				baseMessages = [];
			}
			if (pointer.trailingMessages.length > 0) {
				baseMessages = [...baseMessages, ...pointer.trailingMessages];
			}
		}

		const withoutGoal = withoutParkedGoal(baseMessages, pointer.excludeToolCallIds);
		const withTransplants = applyLazyTransplants(withoutGoal, pointer.transplants ?? []);
		const cleaned = Object.freeze(withTransplants);
		cache.set(pointer, cleaned);
		return cleaned;
	}

	return { materialize };
}
