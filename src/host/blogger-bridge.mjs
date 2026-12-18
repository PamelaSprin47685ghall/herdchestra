// Advisor+Blogger bridge: promotes each session's native omp advisor into the
// SSOT blogger, owns the per-session "one beat late" blog snapshot, and
// refuses raw reads of blog files.
//
// - The blogger is the session's first native advisor Agent
//   (`session.getAdvisorAgent()`). It gains `BlogAppend` / `BlogDrop` and a
//   blogger system-prompt block. No blog-read tool exists by design.
// - One BlogStation per blog id is shared by the main session and every
//   subagent of the process (process registry), so serial numbers share one
//   namespace and changes broadcast to every other blogger.
// - Each session's system prompt carries the blog as frozen at that session's
//   latest compaction (`session_compact`), persisted as a custom session entry
//   so a resumed session rebuilds the identical prefix.

import {
	BLOG_SNAPSHOT_END,
	BLOG_SNAPSHOT_START,
	BLOGGER_PROMPT_END,
	BLOGGER_PROMPT_START,
	activeEntries,
	injectManagedBlock,
	isBlogJsonlPath,
	renderBloggerBlock,
	renderSnapshotBlock,
} from "../core/domain/blog.mjs";
import { renderLazyContext } from "../core/domain/advisor-feed.mjs";
import { BlogStation } from "../core/station/blog-station.mjs";
import { safeRead } from "./adapter.mjs";
import { blogFilePath, createBlogPorts, loadBlogFile } from "./blog-store.mjs";
import { record } from "./diagnostics.mjs";
import { getProcessRegistry } from "./process-registry.mjs";

export const BLOG_SNAPSHOT_CUSTOM_TYPE = "herdchestra.blog-snapshot";
export const BLOG_TOOL_NAMES = Object.freeze(new Set(["BlogAppend", "BlogDrop"]));
export const RAW_BLOG_READ_REASON =
	"Raw read of the SSOT blog is refused: it shows removed rows and JSON noise. Read it with jq as the `blog` skill teaches, e.g. `jq -c 'select(.removed==0) | {id,q,a}' .agents/blog/<id>.jsonl`.";

const BLOGGER_SLOT = Symbol.for("herdchestra.blogger-agent.v1");

function freshBlogState() {
	return {
		stations: new Map(),
		sessionBlogs: new WeakMap(),
		snapshots: new WeakMap(),
		labels: new WeakMap(),
		lastMainBlogId: null,
	};
}

function blogState() {
	return getProcessRegistry().blogState(freshBlogState);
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

function labelFor(session, ctx) {
	const known = blogState().labels.get(session);
	if (known) return known;
	const id = safeRead(safeRead(ctx, "agent"), "id") ?? callZero(session, "getAgentId");
	return typeof id === "string" && id !== "" ? id : "main";
}

export function blogIdFor(session, ctx = null) {
	const state = blogState();
	const mapped = state.sessionBlogs.get(session);
	if (mapped) return mapped;
	// Unmapped subagents (native omp subagents) join the main blog of this
	// process; herd workers are mapped explicitly by `inheritBlog`.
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
		station = new BlogStation({ blogId, restored: loadBlogFile(file), ports: createBlogPorts(file, record) });
	} catch (error) {
		record("blog", error, { phase: "load", blogId });
		return null;
	}
	state.stations.set(blogId, station);
	return station;
}

// -- Snapshot ("one beat late" AGENTS.md appendix) ---------------------------

function readPersistedSnapshot(session) {
	try {
		const branch = callZero(safeRead(session, "sessionManager"), "getBranch");
		if (!Array.isArray(branch)) return null;
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			const entry = branch[index];
			if (entry?.type === "custom" && entry.customType === BLOG_SNAPSHOT_CUSTOM_TYPE) {
				return activeEntries(entry.data?.entries);
			}
		}
	} catch (error) {
		record("blog", error, { phase: "restore-snapshot" });
	}
	return null;
}

export function snapshotOf(session) {
	const state = blogState();
	let snapshot = state.snapshots.get(session);
	if (snapshot) return snapshot;
	snapshot = readPersistedSnapshot(session) ?? Object.freeze([]);
	state.snapshots.set(session, snapshot);
	return snapshot;
}

export function composeBlogSystemPrompt(session, prompt) {
	if (!session) return prompt;
	return injectManagedBlock(prompt, BLOG_SNAPSHOT_START, BLOG_SNAPSHOT_END, renderSnapshotBlock(snapshotOf(session)));
}

// Freeze the live blog as this session's snapshot at its compaction boundary.
export function freezeBlogSnapshot(session, ctx = null) {
	const station = blogStationFor(session, ctx);
	if (!station) return null;
	const entries = station.activeEntries();
	blogState().snapshots.set(session, entries);
	try {
		safeRead(session, "sessionManager")?.appendCustomEntry?.(BLOG_SNAPSHOT_CUSTOM_TYPE, {
			blogId: station.blogId,
			entries: entries.map((entry) => ({ ...entry })),
		});
	} catch (error) {
		record("blog", error, { phase: "persist-snapshot" });
	}
	return entries;
}

// -- Subagent inheritance ----------------------------------------------------

export function inheritBlog(child, owner, label = null) {
	if (!child || !owner) return false;
	const state = blogState();
	const blogId = blogIdFor(owner);
	if (!blogId) return false;
	state.sessionBlogs.set(child, blogId);
	if (typeof label === "string" && label !== "") state.labels.set(child, label);
	// The child's system prompt is copied from the owner, snapshot included.
	state.snapshots.set(child, snapshotOf(owner));
	try {
		if (callZero(owner, "isAdvisorEnabled") === true && callZero(child, "isAdvisorEnabled") !== true) {
			child.setAdvisorEnabled?.(true);
		}
	} catch (error) {
		record("blog", error, { phase: "inherit-advisor" });
	}
	return true;
}

// -- Blogger tools and advisor promotion ---------------------------------------

function textResult(text, details, isError = false) {
	return { ...(isError ? { isError: true } : {}), content: [{ type: "text", text }], details };
}

export function createBlogTools(station, sourceKey) {
	return [
		{
			name: "BlogAppend",
			label: "BlogAppend",
			description: "Append one q&a entry to the end of the shared SSOT blog. Returns its serial number.",
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["q", "a"],
				properties: {
					q: { type: "string", description: "Short, searchable question this entry answers." },
					a: { type: "string", description: "Self-contained, exact current answer." },
				},
			},
			execute: async (_toolCallId, params) => {
				const outcome = station.append(params?.q, params?.a, { source: sourceKey });
				return outcome.ok
					? textResult(`Appended blog entry #${outcome.id}.`, { id: outcome.id })
					: textResult(`${outcome.code}: ${outcome.message}`, { code: outcome.code }, true);
			},
		},
		{
			name: "BlogDrop",
			label: "BlogDrop",
			description: "Drop the shared SSOT blog entry with this serial number (any blogger's entry).",
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["id"],
				properties: { id: { type: "integer", minimum: 1, description: "Serial number to drop." } },
			},
			execute: async (_toolCallId, params) => {
				const outcome = station.drop(params?.id, { source: sourceKey });
				if (!outcome.ok) return textResult(`${outcome.code}: ${outcome.message}`, { code: outcome.code }, true);
				const text = outcome.already ? `Blog entry #${outcome.id} was already dropped.` : `Dropped blog entry #${outcome.id}.`;
				return textResult(text, { id: outcome.id, already: outcome.already });
			},
		},
	];
}

function broadcastMessage(text) {
	return { role: "user", content: [{ type: "text", text }], attribution: "agent", timestamp: Date.now() };
}

function asMessages(input) {
	if (Array.isArray(input)) return input;
	if (typeof input === "string") return [broadcastMessage(input)];
	return input ? [input] : [];
}

function refreshBloggerPrompt(agent, station) {
	const prompt = safeRead(safeRead(agent, "state"), "systemPrompt");
	const next = injectManagedBlock(prompt, BLOGGER_PROMPT_START, BLOGGER_PROMPT_END, renderBloggerBlock(station.activeEntries()));
	if (next !== prompt) agent.setSystemPrompt?.(next);
}

function startsWithCompactionSummary(messages) {
	return Array.isArray(messages) && messages[0]?.role === "compactionSummary";
}

// Queue one user-role text for a blogger: steer a running blogger at once,
// otherwise prepend it to the blogger's next update.
function enqueue(binding, agent, kind, text) {
	const message = broadcastMessage(text);
	if (agent.state?.isStreaming === true && typeof agent.steer === "function") agent.steer(message);
	else binding.pending.push({ kind, message });
}

function promoteAdvisor(agent, session, station, label) {
	// pending: [{ kind: "broadcast" | "context", message }]
	// fed: lazy-context sources already delivered to this blogger's context.
	const binding = { session, station, pending: [], fed: new WeakSet() };
	const tools = Array.isArray(agent.state?.tools) ? agent.state.tools : [];
	agent.setTools([...tools.filter((tool) => !BLOG_TOOL_NAMES.has(tool?.name)), ...createBlogTools(station, session)]);
	refreshBloggerPrompt(agent, station);
	agent.commitWireTools?.();

	// Idle bloggers get pending items in front of their next update.
	const originalPrompt = agent.prompt;
	agent.prompt = function prompt(input, ...rest) {
		if (binding.pending.length === 0 || (typeof input === "string" && Array.isArray(rest[0]))) {
			return originalPrompt.call(this, input, ...rest);
		}
		const queued = binding.pending.splice(0).map((item) => item.message);
		return originalPrompt.call(this, [...queued, ...asMessages(input)], ...rest);
	};
	// The blogger's own context restarts on reset and on its own compaction
	// (omp advisor maintenance installs `[compactionSummary, ...kept]` through
	// `replaceMessages`). Same rule as the primary, one beat late: the moment
	// its context restarts, its list is re-seeded with the live blog, so
	// undelivered broadcasts are dropped (the new seed already has them).
	// Lazy context survives a compaction (still undelivered); a reset forgets
	// everything and the next `context` hook feeds what is still in effect.
	const reseed = (full) => {
		binding.pending = full ? [] : binding.pending.filter((item) => item.kind !== "broadcast");
		if (full) binding.fed = new WeakSet();
		refreshBloggerPrompt(agent, station);
		agent.commitWireTools?.();
	};
	const originalReset = agent.reset;
	agent.reset = function reset(...args) {
		const result = originalReset.apply(this, args);
		reseed(true);
		return result;
	};
	const originalReplace = agent.replaceMessages;
	if (typeof originalReplace === "function") {
		agent.replaceMessages = function replaceMessages(messages, ...rest) {
			const result = originalReplace.call(this, messages, ...rest);
			if (startsWithCompactionSummary(messages)) reseed(false);
			return result;
		};
	}

	station.registerBlogger(session, {
		label,
		deliver: (text) => enqueue(binding, agent, "broadcast", text),
	});
	Object.defineProperty(agent, BLOGGER_SLOT, { value: binding, configurable: true });
}

function liveBinding(session) {
	const agent = callZero(session, "getAdvisorAgent");
	const binding = agent?.[BLOGGER_SLOT];
	return binding?.session === session ? { agent, binding } : null;
}

function feedOnce(live, source, render) {
	if (!source || typeof source !== "object" || live.binding.fed.has(source)) return false;
	const text = render();
	live.binding.fed.add(source);
	if (text === "") return false;
	enqueue(live.binding, live.agent, "context", text);
	return true;
}

// Feed the content a station splices in at the `context` hook to this
// session's blogger, attributed to its real author, once per source object.
export function feedStationLazyContext(session, station) {
	if (!session || !station) return 0;
	const live = liveBinding(session);
	if (!live) return 0;
	let fed = 0;
	try {
		const pointer = station.prefixPointer;
		if (station.role?.() === "worker" && pointer && station.isPrefixRetired?.() !== true) {
			const rendered = feedOnce(live, pointer, () =>
				renderLazyContext({
					kind: "inherited-prefix",
					author: "the parent session (main) and its settled subagents",
					messages: station.materializeParentPrefix?.() ?? [],
				}),
			);
			if (rendered) fed += 1;
		}
		const batches = station.transplantsSnapshot?.() ?? [];
		for (const batch of batches) {
			for (const scope of batch?.scopes ?? []) {
				const rendered = feedOnce(live, scope, () =>
					renderLazyContext({
						kind: "subagent-record",
						author: `subagent ${scope.scopeId} (${scope.role})`,
						messages: scope.messages,
					}),
				);
				if (rendered) fed += 1;
			}
		}
	} catch (error) {
		record("blog", error, { phase: "lazy-context-feed" });
	}
	return fed;
}

// Idempotent: call on every lifecycle hook. Re-promotes after an advisor rebuild.
export function attachBlogger(session, ctx = null) {
	if (!session) return false;
	const station = blogStationFor(session, ctx);
	if (!station) return false;
	const agent = callZero(session, "getAdvisorAgent");
	if (!agent || typeof agent.setTools !== "function" || typeof agent.prompt !== "function") {
		station.unregisterBlogger(session);
		return false;
	}
	const binding = agent[BLOGGER_SLOT];
	if (binding?.session === session && binding.station === station) return true;
	try {
		promoteAdvisor(agent, session, station, labelFor(session, ctx));
		return true;
	} catch (error) {
		record("blog", error, { phase: "promote-advisor" });
		return false;
	}
}

export function detachBlogger(session) {
	const blogId = blogState().sessionBlogs.get(session);
	const station = blogId ? blogState().stations.get(blogId) : null;
	station?.unregisterBlogger(session);
}

// A conversation boundary (/new, /branch, resume) re-keys the session: forget
// its blog id and snapshot so the next hook resolves them afresh.
export function resetBlogSession(session) {
	if (!session) return;
	detachBlogger(session);
	const state = blogState();
	state.sessionBlogs.delete(session);
	state.snapshots.delete(session);
}

// `tool_call` hook: covers main, subagent, and advisor tool calls alike.
export function blockRawBlogRead(event) {
	if (event?.toolName !== "read") return undefined;
	const input = event.input ?? {};
	const paths = [input.path, ...(Array.isArray(input.paths) ? input.paths : [])];
	if (!paths.some((path) => isBlogJsonlPath(path))) return undefined;
	return { block: true, reason: RAW_BLOG_READ_REASON };
}
