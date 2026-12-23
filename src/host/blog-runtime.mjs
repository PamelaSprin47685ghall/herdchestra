// Host runtime for the shared SSOT blog: BlogStation storage, persisted
// snapshots, BlogGet, and raw-read blocking. Blog updates happen through
// `todo(..., blogHindsight)`; background advisor-blogger promotion is gone.

import {
	BLOG_SNAPSHOT_END,
	BLOG_SNAPSHOT_START,
	activeEntries,
	injectManagedBlock,
	isBlogJsonlPath,
	normalizeOtherEntries,
	parseBlogEntryRef,
	renderSnapshotBlock,
} from "../core/domain/blog.mjs";
import { BlogStation } from "../core/station/blog-station.mjs";
import { cwdOf, safeRead, sessionOf } from "./adapter.mjs";
import { blogFilePath, createBlogPorts, listOtherBlogQuestions, loadBlogFile, readBlogEntry } from "./blog-store.mjs";
import { queueBlogBroadcast } from "./blog-broadcast.mjs";
import { record } from "./diagnostics.mjs";
import { getProcessRegistry } from "./process-registry.mjs";

export const BLOG_SNAPSHOT_CUSTOM_TYPE = "herdchestra.blog-snapshot";
export const BLOG_TOOL_NAMES = Object.freeze(new Set(["BlogGet"]));
export const RAW_BLOG_READ_REASON =
	"The SSOT blog is stored as JSONL with removed rows and raw JSON; read entries with the BlogGet tool instead—for example BlogGet with id #12 for this session, or <session-id>#12 for another session.";

function freshBlogState() {
	return {
		stations: new Map(),
		sessionBlogs: new WeakMap(),
		snapshots: new WeakMap(),
		labels: new WeakMap(),
		knownSessions: new Map(),
		lastMainBlogId: null,
	};
}

function blogState() {
	const state = getProcessRegistry().blogState(freshBlogState);
	if (!(state.knownSessions instanceof Map)) state.knownSessions = new Map();
	return state;
}

function registerKnownSession(session) {
	if (!session || typeof session !== "object") return;
	const id = sessionIdOf(session);
	if (!id) return;
	blogState().knownSessions.set(id, new WeakRef(session));
}

function callZero(target, name) {
	const fn = safeRead(target, name);
	if (typeof fn !== "function") return undefined;
	try {
		return fn.call(target);
	} catch {
		return undefined;
	}
}

function isSubContext(ctx) {
	const agent = safeRead(ctx, "agent");
	return agent?.kind === "sub" || agent?.kind === "subagent" || (typeof agent?.depth === "number" && agent.depth > 0);
}

function sessionIdOf(session) {
	const manager = safeRead(session, "sessionManager");
	const id = callZero(manager, "getSessionId") ?? safeRead(session, "sessionId");
	return typeof id === "string" && id !== "" ? id : null;
}

function cwdOfSession(session) {
	const manager = safeRead(session, "sessionManager");
	const cwd = callZero(manager, "getCwd") ?? safeRead(session, "cwd");
	return typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
}

export function blogIdFor(session, ctx = null) {
	registerKnownSession(session);
	const state = blogState();
	if (!session || typeof session !== "object") {
		return isSubContext(ctx) && state.lastMainBlogId ? state.lastMainBlogId : null;
	}
	const mapped = state.sessionBlogs.get(session);
	if (mapped) return mapped;
	// Unmapped subagents (native omp subagents) join the main blog of this
	// process; herd workers are mapped explicitly by `applyInheritedBlogSnapshot`.
	const blogId = isSubContext(ctx) && state.lastMainBlogId ? state.lastMainBlogId : sessionIdOf(session);
	if (!blogId) return null;
	if (!isSubContext(ctx)) state.lastMainBlogId = blogId;
	state.sessionBlogs.set(session, blogId);
	return blogId;
}

export function blogStationFor(session, ctx = null) {
	const blogId = blogIdFor(session, ctx);
	if (!blogId) return null;
	const state = blogState();
	let station = state.stations.get(blogId);
	if (station) return station;
	try {
		const file = blogFilePath(cwdOfSession(session), blogId);
		station = new BlogStation({
			blogId,
			restored: loadBlogFile(file),
			ports: {
				...createBlogPorts(file, record),
				broadcastToSolvers: (change, sourceKey) => queueBlogBroadcast(blogId, change, sourceKey ?? null),
			},
		});
	} catch (error) {
		record("blog", error, { phase: "load", blogId });
		return null;
	}
	state.stations.set(blogId, station);
	return station;
}

// -- Snapshot ("one beat late" AGENTS.md appendix) ---------------------------

const EMPTY_SNAPSHOT = Object.freeze({ entries: Object.freeze([]), others: Object.freeze([]) });

function readPersistedSnapshot(session) {
	try {
		const branch = callZero(safeRead(session, "sessionManager"), "getBranch");
		if (!Array.isArray(branch)) return null;
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			const entry = branch[index];
			if (entry?.type === "custom" && entry.customType === BLOG_SNAPSHOT_CUSTOM_TYPE) {
				return Object.freeze({
					entries: activeEntries(entry.data?.entries),
					others: normalizeOtherEntries(entry.data?.others),
				});
			}
		}
	} catch (error) {
		record("blog", error, { phase: "restore-snapshot" });
	}
	return null;
}

function persistSnapshot(session, blogId, entries, others) {
	try {
		safeRead(session, "sessionManager")?.appendCustomEntry?.(BLOG_SNAPSHOT_CUSTOM_TYPE, {
			blogId,
			entries: entries.map((entry) => ({ ...entry })),
			others: others.map((entry) => ({ ...entry })),
		});
	} catch (error) {
		record("blog", error, { phase: "persist-snapshot" });
	}
}

export function snapshotOf(session) {
	const state = blogState();
	let snapshot = state.snapshots.get(session);
	if (snapshot) return snapshot;
	snapshot = readPersistedSnapshot(session);
	if (!snapshot) {
		const blogId = blogIdFor(session);
		const others = blogId ? otherQuestionsFor(cwdOfSession(session), blogId) : Object.freeze([]);
		if (others.length > 0) {
			snapshot = Object.freeze({ entries: EMPTY_SNAPSHOT.entries, others });
			persistSnapshot(session, blogId, snapshot.entries, snapshot.others);
		} else {
			snapshot = EMPTY_SNAPSHOT;
		}
	}
	state.snapshots.set(session, snapshot);
	return snapshot;
}

export function composeBlogSystemPrompt(session, prompt) {
	if (!session) return prompt;
	const snapshot = snapshotOf(session);
	return injectManagedBlock(
		prompt,
		BLOG_SNAPSHOT_START,
		BLOG_SNAPSHOT_END,
		renderSnapshotBlock(snapshot.entries, snapshot.others),
	);
}

function otherQuestionsFor(cwd, blogId) {
	try {
		return listOtherBlogQuestions(cwd, blogId);
	} catch (error) {
		record("blog", error, { phase: "list-other-sessions" });
		return Object.freeze([]);
	}
}

function syncSessionSystemPrompt(session, ctx = null) {
	const agent = safeRead(session, "agent") ?? safeRead(ctx, "agent");
	if (!agent || typeof agent.setSystemPrompt !== "function") return false;
	const prompt = safeRead(safeRead(agent, "state"), "systemPrompt");
	if (typeof prompt !== "string" && !Array.isArray(prompt)) return false;
	const next = composeBlogSystemPrompt(session, prompt);
	if (next === prompt) return false;
	try {
		agent.setSystemPrompt(next);
		return true;
	} catch (error) {
		record("blog", error, { phase: "sync-system-prompt" });
		return false;
	}
}

// Freeze the live blog as this session's snapshot at its compaction boundary.
export function freezeBlogSnapshot(session, ctx = null) {
	const station = blogStationFor(session, ctx);
	if (!station) return null;
	const entries = station.activeEntries();
	const others = otherQuestionsFor(cwdOfSession(session), station.blogId);
	blogState().snapshots.set(session, Object.freeze({ entries, others }));
	persistSnapshot(session, station.blogId, entries, others);
	syncSessionSystemPrompt(session, ctx);
	return entries;
}

// -- Subagent inheritance ----------------------------------------------------

export function exportBlogSnapshot(session, ctx = null) {
	if (!session) return null;
	const blogId = blogIdFor(session, ctx);
	const snapshot = snapshotOf(session);
	return Object.freeze({
		blogId: blogId ?? null,
		entries: Object.freeze(snapshot.entries.map((entry) => Object.freeze({ ...entry }))),
		others: Object.freeze(snapshot.others.map((entry) => Object.freeze({ ...entry }))),
	});
}

export function applyInheritedBlogSnapshot(session, inherited, { label = null, persist = true } = {}) {
	if (!session || !inherited || typeof inherited !== "object") return false;
	registerKnownSession(session);
	const state = blogState();
	const blogId = typeof inherited.blogId === "string" && inherited.blogId.trim() !== "" ? inherited.blogId.trim() : null;
	if (blogId) state.sessionBlogs.set(session, blogId);
	if (typeof label === "string" && label !== "") state.labels.set(session, label);
	const entries = activeEntries(inherited.entries);
	const others = normalizeOtherEntries(inherited.others);
	state.snapshots.set(session, Object.freeze({ entries, others }));
	if (persist && readPersistedSnapshot(session) === null) {
		persistSnapshot(session, blogId ?? sessionIdOf(session) ?? "inherited", entries, others);
	}
	return true;
}

// -- Read-only BlogGet tool --------------------------------------------------

function textResult(text, details, isError = false) {
	return { ...(isError ? { isError: true } : {}), content: [{ type: "text", text }], details };
}

function blogGetOutcome(scope, rawId) {
	const target = parseBlogEntryRef(rawId);
	if (!target.ok) {
		return textResult(
			"INVALID_BLOG_ID: BlogGet needs an entry id like 12, #12, or <session-id>#12.",
			{ code: "INVALID_BLOG_ID" },
			true,
		);
	}
	const station = scope?.station ?? null;
	const cwd = scope?.cwd ?? null;
	let entry = null;
	if (target.blogId === null || (station && target.blogId === station.blogId)) {
		if (station) entry = station.get(target.id);
	} else if (typeof cwd === "string" && cwd !== "") {
		entry = readBlogEntry(cwd, target.blogId, target.id);
	}
	if (!entry) {
		const label = target.blogId === null ? `#${target.id}` : `${target.blogId}#${target.id}`;
		return textResult(`UNKNOWN_BLOG_ID: No active blog entry ${label}.`, { code: "UNKNOWN_BLOG_ID" }, true);
	}
	const blogId = target.blogId ?? station?.blogId ?? null;
	const label = target.blogId === null ? `#${entry.id}` : `${blogId}#${entry.id}`;
	return textResult(`#### ${label} ${entry.q}\n${entry.a}`, {
		id: entry.id,
		blogId,
		q: entry.q,
		a: entry.a,
	});
}

function blogGetToolSpec(resolveScope) {
	return {
		name: "BlogGet",
		label: "BlogGet",
		description:
			"Read one archived entry from the legacy SSOT blog by id. Do not update it as a working notebook. Accepts a current-session serial number (12 or #12) or a <session-id>#12 reference from the other-sessions question index. Read-only; never broadcasts.",
		loadMode: "essential",
		approval: "read",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["id"],
			properties: {
				id: {
					type: "string",
					description:
						'Entry id: "12" / "#12" for this session\'s blog, or "<session-id>#12" for another session\'s entry.',
				},
			},
		},
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => blogGetOutcome(resolveScope(ctx), params?.id),
	};
}

export function createGlobalBlogGetTool() {
	return blogGetToolSpec((ctx) => {
		const session = sessionOf(ctx);
		const station = session ? blogStationFor(session, ctx) : null;
		const cwd = cwdOf(ctx) ?? (session ? cwdOfSession(session) : null) ?? process.cwd();
		return { station, cwd };
	});
}

// A conversation boundary (/new, /branch, resume) re-keys the session: forget
// its blog id and snapshot so the next hook resolves them afresh.
export function resetBlogSession(session) {
	if (!session) return;
	const state = blogState();
	state.sessionBlogs.delete(session);
	state.snapshots.delete(session);
}

// `tool_call` hook: covers main and subagent tool calls alike.
export function blockRawBlogRead(event) {
	if (event?.toolName !== "read") return undefined;
	const input = event.input ?? {};
	const paths = [input.path, ...(Array.isArray(input.paths) ? input.paths : [])];
	if (!paths.some((path) => isBlogJsonlPath(path))) return undefined;
	return { block: true, reason: RAW_BLOG_READ_REASON };
}
