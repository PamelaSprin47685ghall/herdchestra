// Advisor+Blogger bridge: promotes each session's native omp advisor into the
// SSOT blogger, owns the per-session "one beat late" blog snapshot, and
// refuses raw reads of blog files.
//
// - The blogger is the session's first native advisor Agent
//   (`session.getAdvisorAgent()`). It gains `blog` /
//   `BlogGet` and a blogger system-prompt block. `BlogGet` is also registered
//   as a host tool so main and sub agents can read entries without broadcasting.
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
	appendBloggerReviewReminder,
	injectManagedBlock,
	isBlogJsonlPath,
	normalizeOtherEntries,
	parseBlogEntryRef,
	renderBloggerBlock,
	renderSnapshotBlock,
	rewriteAdviseToolDescription,
	rewriteAdvisorSystemPromptForBlogger,
} from "../core/domain/blog.mjs";
import { renderInheritedPrefix } from "../core/domain/advisor-feed.mjs";
import { advisorConstitutionBlock } from "../core/prompts.mjs";
import { BlogStation } from "../core/station/blog-station.mjs";
import { cwdOf, safeRead, sessionOf } from "./adapter.mjs";
import { blogFilePath, createBlogPorts, listOtherBlogQuestions, loadBlogFile, readBlogEntry } from "./blog-store.mjs";
import { record } from "./diagnostics.mjs";
import { steerNativeAdvice } from "./advisor-steer.mjs";
import { keepAgentToolDescriptors } from "./tool-descriptors.mjs";
import { queueSolverBlogBroadcast } from "./solver-blog-broadcast.mjs";
import { getProcessRegistry } from "./process-registry.mjs";

export const BLOG_SNAPSHOT_CUSTOM_TYPE = "herdchestra.blog-snapshot";
export const BLOG_TOOL_NAMES = Object.freeze(new Set(["blog", "BlogGet"]));
export const TERMINAL_TOOL_RESULT_ABORT_REASON = Symbol.for("pi-agent-core.terminal-tool-result");
export const RAW_BLOG_READ_REASON =
	"The SSOT blog is stored as JSONL with removed rows and raw JSON; read entries with the BlogGet tool instead—for example BlogGet with id #12 for this session, or <session-id>#12 for another session.";

const BLOGGER_SLOT = Symbol.for("herdchestra.blogger-agent.v1");
const ORIG_COMMIT_WIRE_TOOLS = Symbol.for("herdchestra.orig-commit-wire-tools.v1");
const ADVISOR_ABORT_PATCH = Symbol.for("herdchestra.advisor-abort-patch.v1");
const ADVISOR_STREAM_PATCH = Symbol.for("herdchestra.advisor-stream-patch.v1");
const ADVISOR_LIFECYCLE_PATCH = Symbol.for("herdchestra.advisor-lifecycle-patch.v1");
const AGENT_ADVISOR_PATCH = Symbol.for("herdchestra.agent-advisor-patch.v1");
const SESSION_ADVISOR_PATCH = Symbol.for("herdchestra.session-advisor-patch.v1");

const SESSION_ADVISOR_METHODS = Object.freeze([
	"setAdvisorEnabled",
	"toggleAdvisorEnabled",
	"applyAdvisorConfigs",
	"setAdvisorContextPrompt",
]);

function freshBlogState() {
	return {
		stations: new Map(),
		sessionBlogs: new WeakMap(),
		snapshots: new WeakMap(),
		labels: new WeakMap(),
		knownSessions: new Map(),
		sessionAdvisors: new WeakMap(),
		ownerStack: [],
		reenteringCommit: new WeakSet(),
		lastMainBlogId: null,
	};
}

function blogState() {
	const state = getProcessRegistry().blogState(freshBlogState);
	if (!(state.knownSessions instanceof Map)) state.knownSessions = new Map();
	if (!(state.sessionAdvisors instanceof WeakMap)) state.sessionAdvisors = new WeakMap();
	if (!Array.isArray(state.ownerStack)) state.ownerStack = [];
	if (!(state.reenteringCommit instanceof WeakSet)) state.reenteringCommit = new WeakSet();
	return state;
}

function registerKnownSession(session) {
	if (!session || typeof session !== "object") return;
	const id = sessionIdOf(session);
	if (!id) return;
	const state = blogState();
	state.knownSessions.set(id, new WeakRef(session));
}

function trackedAdvisors(session) {
	const state = blogState();
	let set = state.sessionAdvisors.get(session);
	if (!set) {
		set = new Set();
		state.sessionAdvisors.set(session, set);
	}
	return set;
}

function advisorSlugFromTelemetry(agent) {
	const id = safeRead(safeRead(safeRead(agent, "telemetry"), "agent"), "id");
	if (typeof id !== "string" || id === "") return { primaryId: null, slug: null };
	const match = /^(.+?)-advisor(?:-(.+))?$/.exec(id);
	if (!match) return { primaryId: null, slug: null };
	return { primaryId: match[1], slug: match[2] ?? null };
}

function matchKnownSessionFromTelemetry(agent, knownSessions) {
	const id = safeRead(safeRead(safeRead(agent, "telemetry"), "agent"), "id");
	if (typeof id !== "string" || id === "") return null;
	let bestKey = null;
	let bestSession = null;
	for (const [key, ref] of knownSessions) {
		const candidate = ref?.deref?.();
		if (!candidate) {
			knownSessions.delete(key);
			continue;
		}
		if (id === `${key}-advisor` || id.startsWith(`${key}-advisor-`)) {
			if (agent === safeRead(candidate, "agent")) continue;
			if (bestKey === null || key.length < bestKey.length) {
				bestKey = key;
				bestSession = candidate;
			}
		}
	}
	return bestSession;
}

function advisorLabelFor(agent, baseLabel) {
	const { slug } = advisorSlugFromTelemetry(agent);
	return slug ? `${baseLabel}#${slug}` : baseLabel;
}

function resolveOwnerForAdvisorAgent(agent) {
	const tools = safeRead(safeRead(agent, "state"), "tools");
	if (!Array.isArray(tools) || !tools.some((tool) => tool?.name === "advise")) return null;
	const state = blogState();
	for (let index = state.ownerStack.length - 1; index >= 0; index -= 1) {
		const owner = state.ownerStack[index];
		if (owner && agent !== safeRead(owner, "agent")) return owner;
	}
	return matchKnownSessionFromTelemetry(agent, state.knownSessions);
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
	registerKnownSession(session);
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
		station = new BlogStation({
			blogId,
			restored: loadBlogFile(file),
			ports: {
				...createBlogPorts(file, record),
				broadcastToSolvers: (change, sourceKey) =>
					queueSolverBlogBroadcast(blogId, change, sourceKey?.[BLOGGER_SLOT]?.session ?? null),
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

export function inheritBlog(child, owner, label = null) {
	if (!child || !owner) return false;
	registerKnownSession(owner);
	registerKnownSession(child);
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
			"Read one entry's full answer from the shared SSOT blog by id. Accepts a current-session serial number (12 or #12) or a <session-id>#12 reference from the other-sessions question index. Read-only; never broadcasts.",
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

export function createBlogTools(station, sourceKey, { cwd = null } = {}) {
	return [
		{
			name: "blog",
			label: "blog",
			description: "Update the shared SSOT blog: append exactly one question-led explainer entry (an encyclopedia-style mini-article with context and reasoning) and pass keep as a required array of existing serial numbers to retain (every active entry omitted from keep is dropped in the same call; pass [] to drop all existing entries). Including a previously dropped id in keep revives it as a last-resort recovery for accidental drops—do not rely on this to be careless, since compaction erases dropped entries from memory. Blog changes broadcast only to OTHER criticizers and OTHER solvers—NOT to your own teammate (the session you advise). Use `advise` to speak to your teammate.",
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["append", "keep"],
				properties: {
					append: {
						type: "object",
						additionalProperties: false,
						required: ["q", "a"],
						description: "Required single question-led explainer entry to append to the shared SSOT blog. Returns its serial number.",
						properties: {
							q: { type: "string", description: "Clear, searchable question this explainer answers." },
							a: { type: "string", description: "Thorough, self-contained explanation of the current truth—covering exact specifics, reasoning, constraints, and caveats as needed." },
						},
					},
					keep: {
						type: "array",
						items: { type: "integer", minimum: 1, description: "Existing serial number to keep." },
						description: "Required array of existing serial numbers to keep in the shared SSOT blog (any criticizer's entry). Every currently active entry NOT listed here is dropped in the same call. Pass [] to drop all existing entries. Listing a previously dropped id revives it (last-resort recovery for accidental drops only—after compaction you will have forgotten dropped entries).",
					},
				},
			},
			execute: async (_toolCallId, params) => {
				const outcome = station.update(params?.append, params?.keep, { source: sourceKey });
				if (!outcome.ok) return textResult(`${outcome.code}: ${outcome.message}`, { code: outcome.code }, true);
				const parts = [`Appended blog entry #${outcome.id}.`];
				for (const item of outcome.dropped) {
					parts.push(item.already ? `Blog entry #${item.id} was already dropped.` : `Dropped blog entry #${item.id}.`);
				}
				for (const item of outcome.revived ?? []) {
					parts.push(item.already ? `Blog entry #${item.id} was already active.` : `Revived blog entry #${item.id}.`);
				}
				return textResult(parts.join(" "), { id: outcome.id, dropped: outcome.dropped, revived: outcome.revived ?? [] });
			},
		},
		blogGetToolSpec(() => ({ station, cwd })),
	];
}

// Host tool available to main, sub, and native subagents; advisor/sub-advisor
// get the same tool through createBlogTools. Reads never broadcast.
export function createGlobalBlogGetTool() {
	return blogGetToolSpec((ctx) => {
		const session = sessionOf(ctx);
		const station = session ? blogStationFor(session, ctx) : null;
		const cwd = cwdOf(ctx) ?? (session ? cwdOfSession(session) : null) ?? process.cwd();
		return { station, cwd };
	});
}

function broadcastMessage(text) {
	return { role: "user", content: [{ type: "text", text }], attribution: "agent", timestamp: Date.now() };
}

function asMessages(input) {
	if (Array.isArray(input)) return input;
	if (typeof input === "string") return [broadcastMessage(input)];
	return input ? [input] : [];
}

function refreshBloggerPrompt(agent, station, session) {
	const prompt = safeRead(safeRead(agent, "state"), "systemPrompt");
	const others = otherQuestionsFor(cwdOfSession(session), station.blogId);
	const scoped = rewriteAdvisorSystemPromptForBlogger(prompt);
	const next = injectManagedBlock(
		scoped,
		BLOGGER_PROMPT_START,
		BLOGGER_PROMPT_END,
		renderBloggerBlock(station.activeEntries(), others, advisorConstitutionBlock()),
	);
	if (next !== prompt) agent.setSystemPrompt?.(next);
}

function commitWireToolsRaw(agent) {
	keepAgentToolDescriptors(agent, agent?.[BLOGGER_SLOT]?.session);
	const commit = agent?.[ORIG_COMMIT_WIRE_TOOLS] ?? agent?.commitWireTools;
	if (typeof commit !== "function") return;
	const state = blogState();
	state.reenteringCommit.add(agent);
	try {
		commit.call(agent);
	} finally {
		state.reenteringCommit.delete(agent);
	}
}

function patchAdvisorAbort(agent) {
	if (Object.hasOwn(agent, ADVISOR_ABORT_PATCH) || typeof agent.abort !== "function") return;
	const origAbort = agent.abort;
	Object.defineProperty(agent, ADVISOR_ABORT_PATCH, { value: true });
	Object.defineProperty(agent, "abort", {
		value: function abort(reason, ...rest) {
			if (reason === TERMINAL_TOOL_RESULT_ABORT_REASON) return undefined;
			return Reflect.apply(origAbort, this, [reason, ...rest]);
		},
		writable: true,
		configurable: true,
	});
}

function patchAdvisorStreamFn(agent) {
	if (Object.hasOwn(agent, ADVISOR_STREAM_PATCH) || typeof agent.streamFn !== "function") return;
	const origStreamFn = agent.streamFn;
	Object.defineProperty(agent, ADVISOR_STREAM_PATCH, { value: true });
	Object.defineProperty(agent, "streamFn", {
		value: function streamFn(model, context, options, ...rest) {
			if (options && typeof options === "object" && typeof options.onPayload === "function") {
				const sanitized = { ...options, onPayload: undefined };
				return Reflect.apply(origStreamFn, this, [model, context, sanitized, ...rest]);
			}
			return Reflect.apply(origStreamFn, this, [model, context, options, ...rest]);
		},
		writable: true,
		configurable: true,
	});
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

function ensureAdvisorRegistered(agent, binding, session, station) {
	trackedAdvisors(session).add(agent);
	if (typeof binding.deliver === "function" && !station.bloggers?.has?.(agent)) {
		station.registerBlogger(agent, { label: binding.label, deliver: binding.deliver });
	}
}

function patchAdvisorLifecycle(agent) {
	if (Object.hasOwn(agent, ADVISOR_LIFECYCLE_PATCH)) return;
	Object.defineProperty(agent, ADVISOR_LIFECYCLE_PATCH, { value: true });

	// Idle bloggers get pending items in front of their next update.
	const originalPrompt = agent.prompt;
	if (typeof originalPrompt === "function") {
		agent.prompt = function prompt(input, ...rest) {
			const binding = this?.[BLOGGER_SLOT];
			if (!binding) return originalPrompt.call(this, input, ...rest);
			const prepared = appendBloggerReviewReminder(input);
			if (binding.pending.length === 0 || (typeof prepared === "string" && Array.isArray(rest[0]))) {
				return originalPrompt.call(this, prepared, ...rest);
			}
			const queued = binding.pending.splice(0).map((item) => item.message);
			return originalPrompt.call(this, [...queued, ...asMessages(prepared)], ...rest);
		};
	}
	// The blogger's own context restarts on reset and on its own compaction
	// (omp advisor maintenance installs `[compactionSummary, ...kept]` through
	// `replaceMessages`). Same rule as the primary, one beat late: the moment
	// its context restarts, its list is re-seeded with the live blog, so
	// undelivered broadcasts are dropped (the new seed already has them).
	// Lazy context survives a compaction (still undelivered); a reset forgets
	// everything and the next `context` hook feeds what is still in effect.
	const reseed = (target, full) => {
		const binding = target?.[BLOGGER_SLOT];
		if (!binding) return;
		binding.pending = full ? [] : binding.pending.filter((item) => item.kind !== "broadcast");
		if (full) binding.fed = new WeakSet();
		refreshBloggerPrompt(target, binding.station, binding.session);
		commitWireToolsRaw(target);
	};
	const originalReset = agent.reset;
	if (typeof originalReset === "function") {
		agent.reset = function reset(...args) {
			const result = originalReset.apply(this, args);
			reseed(this, true);
			return result;
		};
	}
	const originalReplace = agent.replaceMessages;
	if (typeof originalReplace === "function") {
		agent.replaceMessages = function replaceMessages(messages, ...rest) {
			const result = originalReplace.call(this, messages, ...rest);
			if (startsWithCompactionSummary(messages)) reseed(this, false);
			return result;
		};
	}
}

const WRAPPED_ADVISE_TOOLS = new WeakSet();
const PLAIN_FUNCTION_PROTOS = new Set(
	[
		Function.prototype,
		Object.getPrototypeOf(async function () {}),
		Object.getPrototypeOf(function* () {}),
		Object.getPrototypeOf(async function* () {}),
	].filter(Boolean),
);
const BUILTIN_FUNCTION_OWN_KEYS = new Set(["length", "name", "prototype"]);

function findPropertyDescriptor(target, prop) {
	let current = target;
	while (current && current !== Object.prototype) {
		const desc = Reflect.getOwnPropertyDescriptor(current, prop);
		if (desc) return { owner: current, desc };
		current = Object.getPrototypeOf(current);
	}
	return null;
}

function isPlainMethod(fn) {
	if (typeof fn !== "function") return false;
	if (!PLAIN_FUNCTION_PROTOS.has(Object.getPrototypeOf(fn))) return false;
	if (Object.getOwnPropertySymbols(fn).length > 0) return false;
	for (const key of Object.getOwnPropertyNames(fn)) {
		if (!BUILTIN_FUNCTION_OWN_KEYS.has(key)) return false;
	}
	return true;
}

function shouldBindToolMethod(target, prop, value) {
	if (typeof value !== "function" || prop === "constructor") return false;
	const found = findPropertyDescriptor(target, prop);
	if (!found || typeof found.desc.value !== "function") return false;
	if (found.owner === target && prop !== "execute") return false;
	return isPlainMethod(value);
}

function wrapAdviseTool(tool, session, source) {
	if (!tool || typeof tool !== "object" || WRAPPED_ADVISE_TOOLS.has(tool)) return tool;
	const boundMethods = new Map();
	const execute = steerNativeAdvice(tool, session, source);
	const descriptionOf = (target) => rewriteAdviseToolDescription(Reflect.get(target, "description", target));
	const wrapped = new Proxy(tool, {
		get(target, prop) {
			if (prop === "execute" && execute) return execute;
			if (prop === "description") {
				const desc = Reflect.getOwnPropertyDescriptor(target, prop);
				if (desc && !desc.configurable && !desc.writable) return desc.value;
				return descriptionOf(target);
			}
			const value = Reflect.get(target, prop, target);
			if (!shouldBindToolMethod(target, prop, value)) return value;
			let bound = boundMethods.get(prop);
			if (!bound || bound.raw !== value) {
				bound = { raw: value, fn: value.bind(target) };
				boundMethods.set(prop, bound);
			}
			return bound.fn;
		},
		getOwnPropertyDescriptor(target, prop) {
			const desc = Reflect.getOwnPropertyDescriptor(target, prop);
			if (prop !== "description" || !desc || (!desc.configurable && !desc.writable)) return desc;
			return {
				configurable: desc.configurable,
				enumerable: desc.enumerable,
				writable: true,
				value: descriptionOf(target),
			};
		},
	});
	WRAPPED_ADVISE_TOOLS.add(wrapped);
	return wrapped;
}

function promoteAdvisor(agent, session, station, label) {
	keepAgentToolDescriptors(agent, session);
	const existing = agent[BLOGGER_SLOT];
	if (existing?.session === session && existing.station === station) {
		ensureAdvisorRegistered(agent, existing, session, station);
		return;
	}
	// pending: [{ kind: "broadcast" | "context", message }]
	// fed: lazy-context sources already delivered to this blogger's context.
	const binding = {
		session,
		station,
		pending: [],
		fed: new WeakSet(),
		label: advisorLabelFor(agent, label),
		deliver: null,
	};
	binding.deliver = (text) => enqueue(binding, agent, "broadcast", text);
	const tools = Array.isArray(agent.state?.tools) ? agent.state.tools : [];
	const rewrittenTools = tools
		.filter((tool) => !BLOG_TOOL_NAMES.has(tool?.name))
		.map((tool) =>
			tool?.name === "advise"
				? wrapAdviseTool(tool, session, () => {
					const { slug } = advisorSlugFromTelemetry(agent);
					const name = agent?.telemetry?.agent?.name;
					return slug ? (typeof name === "string" && name.includes(": ") ? name.split(": ").slice(1).join(": ") : slug) : undefined;
				})
				: tool,
		);
	agent.setTools([
		...rewrittenTools,
		...createBlogTools(station, agent, { cwd: cwdOfSession(session) }),
	]);
	refreshBloggerPrompt(agent, station, session);
	commitWireToolsRaw(agent);
	patchAdvisorAbort(agent);
	patchAdvisorStreamFn(agent);
	patchAdvisorLifecycle(agent);

	ensureAdvisorRegistered(agent, binding, session, station);
	Object.defineProperty(agent, BLOGGER_SLOT, { value: binding, configurable: true });
}

function installAgentProtoCapture(proto) {
	if (!proto || proto === Object.prototype || typeof proto.commitWireTools !== "function") return false;
	if (Object.hasOwn(proto, AGENT_ADVISOR_PATCH)) return true;
	const origCommit = proto.commitWireTools;
	Object.defineProperty(proto, AGENT_ADVISOR_PATCH, { value: true });
	Object.defineProperty(proto, "commitWireTools", {
		value: function commitWireTools(...args) {
			const state = blogState();
			if (state.reenteringCommit.has(this) || this?.[BLOGGER_SLOT]) {
				return Reflect.apply(origCommit, this, args);
			}
			const owner = resolveOwnerForAdvisorAgent(this);
			if (owner) {
				const station = blogStationFor(owner);
				if (station && typeof this.setTools === "function" && typeof this.prompt === "function") {
					try {
						Object.defineProperty(this, ORIG_COMMIT_WIRE_TOOLS, { value: origCommit, configurable: true });
						promoteAdvisor(this, owner, station, labelFor(owner, null));
						return undefined;
					} catch (error) {
						record("blog", error, { phase: "capture-advisor" });
					}
				}
			}
			return Reflect.apply(origCommit, this, args);
		},
		writable: true,
		configurable: true,
	});
	return true;
}

function probeAgentProtoFromSession(session) {
	const primaryAgent = safeRead(session, "agent");
	const advisorAgent = callZero(session, "getAdvisorAgent");
	for (const candidate of [primaryAgent, advisorAgent]) {
		const proto = candidate && typeof candidate === "object" ? Object.getPrototypeOf(candidate) : null;
		installAgentProtoCapture(proto);
	}
}

export function installAdvisorCapture(AgentSession, AgentProto = null) {
	if (AgentProto) installAgentProtoCapture(AgentProto);
	const prototype = typeof AgentSession === "function" ? AgentSession.prototype : null;
	if (!prototype || prototype === Object.prototype) return false;
	if (Object.hasOwn(prototype, SESSION_ADVISOR_PATCH)) return true;
	Object.defineProperty(prototype, SESSION_ADVISOR_PATCH, { value: true });
	for (const name of SESSION_ADVISOR_METHODS) {
		const original = prototype[name];
		if (typeof original !== "function") continue;
		Object.defineProperty(prototype, name, {
			value: function wrappedAdvisorMethod(...args) {
				registerKnownSession(this);
				probeAgentProtoFromSession(this);
				const state = blogState();
				state.ownerStack.push(this);
				try {
					return Reflect.apply(original, this, args);
				} finally {
					state.ownerStack.pop();
					attachBlogger(this);
				}
			},
			writable: true,
			configurable: true,
		});
	}
	return true;
}

function liveBindings(session) {
	const agents = new Set();
	const primary = callZero(session, "getAdvisorAgent");
	if (primary) agents.add(primary);
	const tracked = blogState().sessionAdvisors.get(session);
	if (tracked) {
		for (const agent of tracked) agents.add(agent);
	}
	const result = [];
	for (const agent of agents) {
		const binding = agent?.[BLOGGER_SLOT];
		if (binding?.session === session) result.push({ agent, binding });
	}
	return result;
}

function feedOnce(live, source, render) {
	if (!source || typeof source !== "object" || live.binding.fed.has(source)) return false;
	const text = render();
	live.binding.fed.add(source);
	if (text === "") return false;
	enqueue(live.binding, live.agent, "context", text);
	return true;
}

// Feed the inherited parent prefix a worker station composes at the `context`
// hook to this session's blogger, attributed to the parent, once per pointer.
export function feedInheritedPrefixContext(session, station) {
	if (!session || !station) return 0;
	const lives = liveBindings(session);
	if (lives.length === 0) return 0;
	let count = 0;
	try {
		const pointer = station.prefixPointer;
		if (station.role?.() === "worker" && pointer && station.isPrefixRetired?.() !== true) {
			let renderedText = null;
			const render = () => {
				if (renderedText === null) {
					renderedText = renderInheritedPrefix({
						author: "the parent session (main)",
						messages: station.materializeParentPrefix?.() ?? [],
					});
				}
				return renderedText;
			};
			for (const live of lives) {
				if (feedOnce(live, pointer, render)) count += 1;
			}
		}
	} catch (error) {
		record("blog", error, { phase: "inherited-prefix-feed" });
	}
	return count;
}

// Idempotent: call on every lifecycle hook. Re-promotes after an advisor rebuild.
export function attachBlogger(session, ctx = null) {
	if (!session) return false;
	registerKnownSession(session);
	probeAgentProtoFromSession(session);
	const station = blogStationFor(session, ctx);
	if (!station) return false;
	const candidates = new Set();
	const primary = callZero(session, "getAdvisorAgent");
	if (primary) candidates.add(primary);
	const tracked = blogState().sessionAdvisors.get(session);
	if (tracked) {
		for (const agent of tracked) candidates.add(agent);
	}
	let promoted = 0;
	for (const agent of candidates) {
		if (!agent || typeof agent.setTools !== "function" || typeof agent.prompt !== "function") continue;
		const binding = agent[BLOGGER_SLOT];
		if (binding?.session === session && binding.station === station) {
			ensureAdvisorRegistered(agent, binding, session, station);
			promoted += 1;
			continue;
		}
		try {
			promoteAdvisor(agent, session, station, labelFor(session, ctx));
			promoted += 1;
		} catch (error) {
			record("blog", error, { phase: "promote-advisor" });
		}
	}
	if (promoted === 0) {
		station.unregisterBlogger(session);
		return false;
	}
	return true;
}

export function detachBlogger(session) {
	const state = blogState();
	const blogId = state.sessionBlogs.get(session);
	const station = blogId ? state.stations.get(blogId) : null;
	const tracked = state.sessionAdvisors.get(session);
	if (tracked) {
		for (const agent of tracked) station?.unregisterBlogger(agent);
	}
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
