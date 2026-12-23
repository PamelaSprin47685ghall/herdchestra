// Lazy disk prefix pointer capture & cached read-only byte-slice materializer.
//
// An asynchronous subscope never copies parent history into its own JSONL.
// At the fork point the parent flushes its SessionManager and captures a tiny
// DiskPrefixPointer { sessionFile, byteOffset, leafId }.
// Every subscope LLM call then materializes [0, byteOffset) from disk (memoized
// per pointer in a WeakMap).

import fs from "node:fs";
import {
	createDiskPointer,
	createMemoryPointer,
	isValidPrefixPointer,
} from "../core/domain/prefix-pointer.mjs";
import {
	BLOG_SNAPSHOT_END,
	BLOG_SNAPSHOT_START,
	activeEntries,
	injectManagedBlock,
	normalizeOtherEntries,
} from "../core/domain/blog.mjs";
import { extractRepoRulesBlock, injectSystemPrompt } from "../core/prompts.mjs";
import { withoutParkedGoal } from "../core/domain/transcript.mjs";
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
const BLOG_SNAPSHOT_CUSTOM_TYPE = "herdchestra.blog-snapshot";

export const HERD_FORK_CUSTOM_TYPE = "herdchestra.fork";
export const HERD_FORK_PENDING_CUSTOM_TYPE = "herdchestra.fork-pending";
const COMMITTED_HEAD_CUSTOM_TYPE = "committed-head";

export function normalizeBlogSnapshot(raw) {
	if (!raw || typeof raw !== "object" || (!Array.isArray(raw.entries) && !Array.isArray(raw.others))) {
		return null;
	}
	return Object.freeze({
		blogId: typeof raw.blogId === "string" && raw.blogId.trim() !== "" ? raw.blogId.trim() : null,
		entries: activeEntries(raw.entries),
		others: normalizeOtherEntries(raw.others),
	});
}

// Only the fork-time ordinary hindsight geometry and tuple history travel here.
function normalizeWorkNotesSnapshot(raw) {
	if (!raw || typeof raw !== "object" || !raw.state || typeof raw.state !== "object" ||
		Array.isArray(raw.state) || !Array.isArray(raw.history)) return null;
	const state = {};
	const pathPattern = /^\/hindsight(?:\/[a-z0-9][a-z0-9-]*){0,2}$/;
	const valuePattern = /^\/hindsight\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
	for (const [path, node] of Object.entries(raw.state)) {
		if (!pathPattern.test(path) || path.length > 512 || !node || typeof node !== "object") return null;
		const text = path === "/hindsight" ? "Hindsight" : path.slice(path.lastIndexOf("/") + 1);
		if (node.text !== text) return null;
		state[path] = Object.freeze({ text });
	}
	const history = [];
	for (const tuple of raw.history) {
		if (!Array.isArray(tuple) || tuple.some(path => typeof path !== "string" ||
			path.length > 512 || !valuePattern.test(path))) return null;
		history.push(Object.freeze([...tuple]));
	}
	return Object.freeze({ state: Object.freeze(state), history: Object.freeze(history) });
}

export function isUnprunedToolFrame(frame) {
	if (!frame || !Array.isArray(frame.tools) || frame.tools.length === 0) return false;
	return frame.tools.every((tool) => {
		const description = tool?.description ?? tool?.function?.description;
		return typeof description === "string" && description.trim() !== "";
	});
}

function sameBlogSnapshot(left, right) {
	if (!left || !right) return false;
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}

function isEmptyBlogSnapshot(snapshot) {
	return Boolean(snapshot && snapshot.entries.length === 0 && snapshot.others.length === 0);
}

function stripBlogSnapshotBlock(prompt) {
	if (typeof prompt === "string") {
		return injectManagedBlock(prompt, BLOG_SNAPSHOT_START, BLOG_SNAPSHOT_END, "");
	}
	if (Array.isArray(prompt)) {
		const stripped = injectManagedBlock(prompt, BLOG_SNAPSHOT_START, BLOG_SNAPSHOT_END, "");
		return Array.isArray(stripped) ? stripped.slice() : stripped;
	}
	return null;
}

function cloneIfDefined(value) {
	if (value === null || value === undefined) return null;
	try {
		return structuredClone(value);
	} catch {
		return value;
	}
}

function matchInMemoryEntry(forkMap, scopeKey) {
	if (!(forkMap instanceof Map) || typeof scopeKey !== "string") return null;
	if (forkMap.has(scopeKey)) return forkMap.get(scopeKey);
	for (const [key, value] of forkMap.entries()) {
		if (scopeKey.startsWith(`${key}-`)) return value;
	}
	return null;
}

export function wireModelKeyOf(model) {
	if (!model || typeof model !== "object" || typeof model.provider !== "string" || typeof model.id !== "string") {
		return null;
	}
	const compat = model.compat && typeof model.compat === "object" ? model.compat : null;
	let pin = typeof model.upstreamPin === "string" && model.upstreamPin !== "" ? model.upstreamPin : undefined;
	if (!pin && compat) {
		const raw = compat.vercelGatewayRouting ?? compat.openRouterRouting;
		if (typeof raw === "string" && raw !== "") {
			pin = raw;
		} else if (
			raw &&
			typeof raw === "object" &&
			Array.isArray(raw.only) &&
			raw.only.length === 1 &&
			typeof raw.only[0] === "string"
		) {
			pin = raw.only[0];
		}
	}
	return `${model.provider}\u0000${model.id}\u0000${pin ?? ""}`;
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function matchForkEntry(forks, scopeKey) {
	if (!Array.isArray(forks) || forks.length === 0) return null;
	if (typeof scopeKey === "string" && scopeKey !== "") {
		for (let i = forks.length - 1; i >= 0; i -= 1) {
			if (forks[i]?.scopeKey === scopeKey) return forks[i];
		}
		// Official TaskTool disambiguates colliding names with `-N` suffixes.
		for (let i = forks.length - 1; i >= 0; i -= 1) {
			const key = forks[i]?.scopeKey;
			if (typeof key === "string" && scopeKey.startsWith(`${key}-`)) return forks[i];
		}
		return null;
	}
	return forks[forks.length - 1];
}

function matchesPendingScope(pendingScopes, scopeKey) {
	if (!Array.isArray(pendingScopes) || pendingScopes.length === 0) return false;
	if (typeof scopeKey !== "string" || scopeKey === "") return true;
	for (const entry of pendingScopes) {
		const key = typeof entry === "string" ? entry : entry?.scopeKey;
		if (key === scopeKey || (typeof key === "string" && scopeKey.startsWith(`${key}-`))) {
			return true;
		}
	}
	return false;
}

export function markOfficialPendingForks(sessionManager, scopes, { inMemoryState = null } = {}) {
	const list = Array.isArray(scopes) ? scopes.filter((s) => typeof s?.scopeKey === "string" && s.scopeKey !== "") : [];
	if (list.length === 0) return false;
	if (inMemoryState?.pending instanceof Set) {
		for (const item of list) inMemoryState.pending.add(item.scopeKey);
	}
	if (typeof sessionManager?.appendCustomEntry === "function") {
		try {
			sessionManager.appendCustomEntry(HERD_FORK_PENDING_CUSTOM_TYPE, {
				scopes: list.map((item) => ({ scopeKey: item.scopeKey, role: item.role ?? "qa" })),
			});
			sessionManager.flushSync?.();
			return true;
		} catch (error) {
			record("prefix", error, { phase: "mark-official-pending" });
		}
	}
	return Boolean(inMemoryState?.pending instanceof Set);
}

export function recordOfficialForks(
	sessionManager,
	forks,
	{ inMemoryStore = null, inMemoryState = null, parentMeta = null } = {},
) {
	const list = Array.isArray(forks) ? forks : [];
	if (list.length === 0) return false;
	const forkMap = inMemoryState?.forks instanceof Map ? inMemoryState.forks : inMemoryStore;
	const pendingSet = inMemoryState?.pending instanceof Set ? inMemoryState.pending : null;
	const sharedWire = cloneIfDefined(parentMeta?.wire ?? null);
	const sharedToolFrame = isUnprunedToolFrame(parentMeta?.stewardToolFrame)
		? cloneIfDefined(parentMeta.stewardToolFrame)
				: null;
	const sharedPersistedSnapshot = normalizeBlogSnapshot(parentMeta?.persistedBlogSnapshot ?? null);
	let wrote = false;
	for (const fork of list) {
		if (!fork || typeof fork.scopeKey !== "string" || fork.scopeKey === "") continue;
		const pointer = fork.pointer;
		const meta = fork.parentMeta ?? parentMeta ?? null;
		const blogSnapshot = normalizeBlogSnapshot(fork.blogSnapshot ?? meta?.blogSnapshot ?? null);
		const workNotesSnapshot = normalizeWorkNotesSnapshot(
			fork.workNotesSnapshot === undefined ? meta?.workNotesSnapshot : fork.workNotesSnapshot,
		);
		const persistedBlogSnapshot =
			meta === parentMeta
				? sharedPersistedSnapshot
				: normalizeBlogSnapshot(meta?.persistedBlogSnapshot ?? null);
		const modelKey = nonEmptyString(fork.modelKey ?? meta?.modelKey);
		const rawSystemPrompt = fork.systemPrompt ?? meta?.systemPrompt ?? null;
		const systemPrompt = stripBlogSnapshotBlock(rawSystemPrompt);
		const hasForkWire = fork.wire !== undefined || (meta !== parentMeta && meta?.wire !== undefined);
		const wire = hasForkWire ? cloneIfDefined(fork.wire ?? meta?.wire ?? null) : sharedWire;
		const promptCacheKey = nonEmptyString(fork.promptCacheKey ?? meta?.promptCacheKey);
		const dateCwdReminders = Array.isArray(fork.dateCwdReminders ?? meta?.dateCwdReminders)
			? (fork.dateCwdReminders ?? meta.dateCwdReminders).map((item) => cloneIfDefined(item))
			: null;
		const hasForkToolFrame =
			fork.stewardToolFrame !== undefined || (meta !== parentMeta && meta?.stewardToolFrame !== undefined);
		const rawToolFrame = hasForkToolFrame
			? (fork.stewardToolFrame ?? meta?.stewardToolFrame ?? null)
			: sharedToolFrame;
		const stewardToolFrame = isUnprunedToolFrame(rawToolFrame)
			? (hasForkToolFrame ? cloneIfDefined(rawToolFrame) : rawToolFrame)
			: null;
		const repoRules =
			nonEmptyString(fork.repoRules ?? meta?.repoRules) ??
			extractRepoRulesBlock(systemPrompt);
		if (pendingSet) pendingSet.delete(fork.scopeKey);
		if (forkMap instanceof Map) {
			forkMap.set(fork.scopeKey, {
				scopeKey: fork.scopeKey,
				role: fork.role ?? "qa",
				birthReceipt: fork.birthReceipt ?? "",
				parentCapKeys: Array.isArray(fork.parentCapKeys) ? [...fork.parentCapKeys] : [],
				pointer,
				blogSnapshot,
				...(workNotesSnapshot ? { workNotesSnapshot } : {}),
				modelKey,
				systemPrompt,
				wire,
				promptCacheKey,
				dateCwdReminders,
				stewardToolFrame,
				repoRules,
			});
			wrote = true;
		}
		if (pointer?.kind === "disk" && typeof sessionManager?.appendCustomEntry === "function") {
			try {
				let diskBlogFields = {};
				if (blogSnapshot && !sameBlogSnapshot(blogSnapshot, persistedBlogSnapshot)) {
					if (isEmptyBlogSnapshot(blogSnapshot) && !persistedBlogSnapshot) {
						diskBlogFields = {
							blogEmpty: true,
							...(blogSnapshot.blogId ? { blogId: blogSnapshot.blogId } : {}),
						};
					} else {
						diskBlogFields = { blogSnapshot };
					}
				}
				sessionManager.appendCustomEntry(HERD_FORK_CUSTOM_TYPE, {
					scopeKey: fork.scopeKey,
					role: fork.role ?? "qa",
					birthReceipt: fork.birthReceipt ?? "",
					parentCapKeys: Array.isArray(fork.parentCapKeys) ? [...fork.parentCapKeys] : [],
					byteOffset: pointer.byteOffset,
					leafId: pointer.leafId ?? null,
					excludeToolCallIds: Array.isArray(pointer.excludeToolCallIds) ? [...pointer.excludeToolCallIds] : [],
					trailingMessages: Array.isArray(pointer.trailingMessages) ? [...pointer.trailingMessages] : [],
					...diskBlogFields,
					...(workNotesSnapshot ? { workNotesSnapshot } : {}),
				});
				wrote = true;
			} catch (error) {
				record("prefix", error, { phase: "record-official-fork", scopeKey: fork.scopeKey });
			}
		}
	}
	if (wrote) {
		try {
			sessionManager?.flushSync?.();
		} catch (error) {
			record("prefix", error, { phase: "flush-official-fork" });
		}
	}
	return wrote;
}

export function lookupInMemoryFork(inMemoryState, inMemoryStore, scopeKey, model = null) {
	const forkMap = inMemoryState?.forks instanceof Map ? inMemoryState.forks : inMemoryStore;
	const entry = matchInMemoryEntry(forkMap, scopeKey);
	if (entry) {
		const targetModelKey = wireModelKeyOf(model);
		const sameModel = Boolean(targetModelKey && entry.modelKey && targetModelKey === entry.modelKey);
		const cleanedPrompt = stripBlogSnapshotBlock(entry.systemPrompt);
		const hasSystemPrompt = Array.isArray(cleanedPrompt) || typeof cleanedPrompt === "string";
		const workNotesSnapshot = normalizeWorkNotesSnapshot(entry.workNotesSnapshot);
		return {
			scopeKey: entry.scopeKey,
			role: entry.role ?? "qa",
			birthReceipt: entry.birthReceipt ?? "",
			parentCapKeys: Array.isArray(entry.parentCapKeys) ? entry.parentCapKeys : [],
			pointer: entry.pointer,
			dateCwdReminders: Array.isArray(entry.dateCwdReminders) ? entry.dateCwdReminders : [],
			blogSnapshot: normalizeBlogSnapshot(entry.blogSnapshot),
			...(workNotesSnapshot ? { workNotesSnapshot } : {}),
			repoRules: nonEmptyString(entry.repoRules) ?? extractRepoRulesBlock(cleanedPrompt),
			systemPrompt: sameModel && hasSystemPrompt ? injectSystemPrompt(cleanedPrompt) : null,
			wire: sameModel ? (entry.wire ?? null) : null,
			promptCacheKey: sameModel ? (entry.promptCacheKey ?? null) : null,
			stewardToolFrame: sameModel && isUnprunedToolFrame(entry.stewardToolFrame) ? entry.stewardToolFrame : null,
		};
	}
	const pendingSet = inMemoryState?.pending instanceof Set ? inMemoryState.pending : null;
	if (pendingSet && typeof scopeKey === "string") {
		if (pendingSet.has(scopeKey)) return { pending: true };
		for (const key of pendingSet) {
			if (scopeKey.startsWith(`${key}-`)) return { pending: true };
		}
	}
	return null;
}

export function readOfficialParentForkContext({
	parentSessionFile = null,
	scopeKey = null,
	model = null,
	inMemoryStore = null,
	inMemoryState = null,
} = {}) {
	if (!nonEmptyString(parentSessionFile)) {
		return lookupInMemoryFork(inMemoryState, inMemoryStore, scopeKey, model);
	}
	let raw;
	try {
		raw = fs.readFileSync(parentSessionFile, "utf8");
	} catch {
		return null;
	}
	const entries = parseJsonlFallback(raw);
	const targetModelKey = wireModelKeyOf(model);

	let header = null;
	let matchedHead = null;
	let latestHead = null;
	const forks = [];
	const pendingScopes = [];

	for (const entry of entries) {
		if (entry.type === "session") {
			header = entry;
			continue;
		}
		if (entry.type === "reset_boundary") {
			matchedHead = null;
			latestHead = null;
			continue;
		}
		if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
		if (entry.customType === COMMITTED_HEAD_CUSTOM_TYPE) {
			if (Array.isArray(entry.data.systemPrompt)) {
				latestHead = entry.data;
				if (targetModelKey && entry.data.modelKey === targetModelKey) {
					matchedHead = entry.data;
				}
			}
		} else if (entry.customType === HERD_FORK_CUSTOM_TYPE) {
			forks.push(entry.data);
		} else if (entry.customType === HERD_FORK_PENDING_CUSTOM_TYPE && Array.isArray(entry.data.scopes)) {
			pendingScopes.push(...entry.data.scopes);
		}
	}

	const fork = matchForkEntry(forks, scopeKey);
	if (!fork || !Number.isSafeInteger(fork.byteOffset) || fork.byteOffset < 0) {
		// Only wait when scopeKey is declared in `herdchestra.fork-pending`;
		// non-Herd native subagents exit immediately with zero polling.
		return matchesPendingScope(pendingScopes, scopeKey) ? { pending: true } : null;
	}

	const pointer = createDiskPointer({
		sessionFile: parentSessionFile,
		byteOffset: fork.byteOffset,
		leafId: typeof fork.leafId === "string" && fork.leafId !== "" ? fork.leafId : null,
		excludeToolCallIds: Array.isArray(fork.excludeToolCallIds) ? fork.excludeToolCallIds : [],
		trailingMessages: Array.isArray(fork.trailingMessages) ? fork.trailingMessages : [],
	});
	const sliceMeta = readPrefixSliceMetadata(pointer);
	const workNotesSnapshot = normalizeWorkNotesSnapshot(fork.workNotesSnapshot);
	const blogSnapshot =
		normalizeBlogSnapshot(fork.blogSnapshot) ??
		(fork.blogEmpty === true
			? Object.freeze({
					blogId: nonEmptyString(fork.blogId) ?? sliceMeta.blogSnapshot?.blogId ?? null,
					entries: Object.freeze([]),
					others: Object.freeze([]),
				})
			: null) ??
		sliceMeta.blogSnapshot;
	const repoRules = extractRepoRulesBlock(matchedHead?.systemPrompt ?? latestHead?.systemPrompt);
	const memForkMap = inMemoryState?.forks instanceof Map ? inMemoryState.forks : inMemoryStore;
	const memEntry = matchInMemoryEntry(memForkMap, fork.scopeKey ?? scopeKey);
	const stewardToolFrame =
		memEntry && targetModelKey && memEntry.modelKey === targetModelKey && isUnprunedToolFrame(memEntry.stewardToolFrame)
			? memEntry.stewardToolFrame
			: null;

	const promptCacheKey = matchedHead
		? nonEmptyString(header?.providerPromptCacheKey) ??
			nonEmptyString(header?.taskPromptCacheKey) ??
			nonEmptyString(header?.id)
		: null;
	const systemPrompt = matchedHead ? injectSystemPrompt(matchedHead.systemPrompt) : null;
	const wire = matchedHead?.wire ?? null;

	return {
		scopeKey: fork.scopeKey,
		role: fork.role ?? "qa",
		birthReceipt: typeof fork.birthReceipt === "string" ? fork.birthReceipt : "",
		parentCapKeys: Array.isArray(fork.parentCapKeys) ? fork.parentCapKeys : [],
		pointer,
		dateCwdReminders: sliceMeta.dateCwdReminders,
		systemPrompt,
		wire,
		promptCacheKey,
		blogSnapshot,
		...(workNotesSnapshot ? { workNotesSnapshot } : {}),
		repoRules,
		stewardToolFrame,
	};
}

export async function waitForOfficialParentForkContext({
	parentSessionFile = null,
	scopeKey = null,
	model = null,
	signal = null,
	timeoutMs = 3_000,
	pollMs = 10,
	inMemoryStore = null,
	inMemoryState = null,
} = {}) {
	const initial = readOfficialParentForkContext({ parentSessionFile, scopeKey, model, inMemoryStore, inMemoryState });
	if (!initial) return null;
	if (!initial.pending) return initial;
	const hasMemoryPending = !nonEmptyString(parentSessionFile) && (inMemoryState?.pending instanceof Set);
	if ((!nonEmptyString(parentSessionFile) && !hasMemoryPending) || timeoutMs <= 0) return null;
	const deadline = Date.now() + Math.max(0, timeoutMs);
	while (Date.now() < deadline) {
		if (signal?.aborted) return null;
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, pollMs);
			timer.unref?.();
		});
		if (signal?.aborted) return null;
		const found = readOfficialParentForkContext({ parentSessionFile, scopeKey, model, inMemoryStore, inMemoryState });
		if (!found) return null;
		if (!found.pending) return found;
	}
	return null;
}

function readPrefixSliceMetadata(pointer) {
	if (!isValidPrefixPointer(pointer) || pointer.kind !== "disk") {
		return { dateCwdReminders: [], blogSnapshot: null };
	}
	try {
		const rawSlice = readPrefixSliceFromDisk(pointer.sessionFile, pointer.byteOffset);
		if (!rawSlice) return { dateCwdReminders: [], blogSnapshot: null };
		const entries = parseJsonlFallback(rawSlice);
		const dateCwdReminders = [];
		let blogSnapshot = null;
		for (const entry of entries) {
			if (entry?.type === "reset_boundary") {
				blogSnapshot = null;
				continue;
			}
			if (entry?.type !== "custom" || !entry.data) continue;
			if (entry.customType === DATE_CWD_REMINDER_CUSTOM_TYPE) {
				dateCwdReminders.push(entry.data);
			} else if (entry.customType === BLOG_SNAPSHOT_CUSTOM_TYPE) {
				blogSnapshot = normalizeBlogSnapshot(entry.data);
			}
		}
		return { dateCwdReminders, blogSnapshot };
	} catch (error) {
		record("prefix", error, { phase: "read-reminders" });
		return { dateCwdReminders: [], blogSnapshot: null };
	}
}

/**
 * Extract only the lightweight `date-cwd-reminder` metadata custom entries from
 * the parent's [0, byteOffset) JSONL slice (zero conversation messages). Seeding
 * these into the child SessionManager lets omp replay the exact same historical
 * `<system-reminder>` bytes even across midnight rollover or cwd changes.
 */
export function readDateCwdRemindersFromPointer(pointer) {
	return readPrefixSliceMetadata(pointer).dateCwdReminders;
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
		const cleaned = Object.freeze(withoutGoal);
		cache.set(pointer, cleaned);
		return cleaned;
	}

	return { materialize };
}
