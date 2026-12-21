// Adversarial CCT RED tests for:
// 1. Frozen blog-snapshot inheritance across fork (disk JSONL & cross-process)
// 2. --no-session / in-memory fork metadata parity
// 3. Hetero-model & missing-committed-head <repo-rules> fallback
// 4. wire.pruned === true guard & live stewardToolFrame pinning via pinQaToolPrefix
// 5. Prompt guidance for AGENTS.md stripping, <dir-context> compaction loss, and rewrite preservation

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	BLOG_SNAPSHOT_END,
	BLOG_SNAPSHOT_START,
	encodeBlogLine,
} from "../../src/core/domain/blog.mjs";
import { taskParameters } from "../../src/core/domain/task-dispatch.mjs";
import {
	SYSTEM_PROMPT_START,
	extractRepoRulesBlock,
	injectRepoRulesBlock,
	injectSystemPrompt,
} from "../../src/core/prompts.mjs";
import {
	BLOG_SNAPSHOT_CUSTOM_TYPE,
	applyInheritedBlogSnapshot,
	blogIdFor,
	composeBlogSystemPrompt,
	exportBlogSnapshot,
	freezeBlogSnapshot,
	resetBlogSession,
} from "../../src/host/blogger-bridge.mjs";
import {
	HERD_FORK_CUSTOM_TYPE,
	lookupInMemoryFork,
	readOfficialParentForkContext,
	recordOfficialForks,
} from "../../src/host/prefix-store.mjs";
import { getProcessRegistry } from "../../src/host/process-registry.mjs";
import { observeStewardToolPrefix, stewardToolPrefix } from "../../src/host/qa-cache-prefix.mjs";
import { wireExtension } from "../../src/host/wiring.mjs";

const tempDirs = [];
let seq = 0;

function makeTempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herd-prefix-blog-"));
	tempDirs.push(dir);
	return dir;
}

function uniqueId(label) {
	seq += 1;
	return `${label}-${process.pid}-${Date.now()}-${seq}`;
}

function appendJsonl(file, entry) {
	fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
}

function writeOtherBlogEntry(cwd, blogId, { id, q, a }) {
	const dir = path.join(cwd, ".agents", "blog");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${blogId}.jsonl`);
	fs.appendFileSync(file, encodeBlogLine({ id, q, a }).line, "utf8");
}

function makeFakePi() {
	const handlers = new Map();
	const pi = {
		events: { emit() {}, on() {} },
		on(name, handler) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(handler);
		},
		registerTool() {},
		registerCommand() {},
		async fire(name, event, ctx) {
			let result;
			for (const handler of handlers.get(name) ?? []) {
				const out = await handler(event, ctx);
				if (out !== undefined) result = out;
			}
			return result;
		},
	};
	return pi;
}

function makeSessionManager({ id, cwd, sessionFile = null, parentSession = null, branch = [] }) {
	const entries = [...branch];
	const header = {
		type: "session",
		version: 3,
		id,
		cwd,
		...(parentSession ? { parentSession } : {}),
	};
	return {
		entries,
		header,
		getSessionId: () => id,
		getCwd: () => cwd,
		getSessionFile: () => sessionFile,
		getHeader: () => header,
		getBranch: () => entries,
		getLeafId: () => entries.at(-1)?.id ?? null,
		appendCustomEntry(customType, data) {
			const entry = {
				type: "custom",
				id: `c-${entries.length + 1}`,
				parentId: entries.at(-1)?.id ?? null,
				customType,
				data,
			};
			entries.push(entry);
			if (sessionFile) appendJsonl(sessionFile, entry);
			return entry.id;
		},
		appendMessage(message) {
			const entry = {
				type: "message",
				id: `m-${entries.length + 1}`,
				parentId: entries.at(-1)?.id ?? null,
				message,
			};
			entries.push(entry);
			if (sessionFile) appendJsonl(sessionFile, entry);
			return entry.id;
		},
		flushSync() {},
	};
}

function makeSession({ id, cwd, model, systemPrompt, sessionFile = null, parentSession = null, branch = [], agentId = null }) {
	const sessionManager = makeSessionManager({ id, cwd, sessionFile, parentSession, branch });
	const adoptCalls = [];
	const hooks = [];
	const agent = {
		id: agentId ?? id,
		kind: parentSession ? "subagent" : "main",
		depth: parentSession ? 1 : 0,
		state: {
			model,
			systemPrompt,
			tools: [],
			messages: [],
		},
		setSystemPrompt(next) {
			this.state.systemPrompt = next;
		},
		addBeforeModelCallHook(fn) {
			hooks.push(fn);
			return () => {};
		},
		promptCacheKey: null,
	};
	const session = {
		sessionId: id,
		cwd,
		model,
		agent,
		sessionManager,
		adoptCalls,
		getAgentId: () => agent.id,
		adoptWireTools(wire) {
			adoptCalls.push(wire);
			agent.wireTools = wire;
		},
		getAdvisorAgent: () => null,
		isAdvisorEnabled: () => false,
	};
	const ctx = {
		session,
		sessionManager,
		model,
		agent: { id: agent.id, kind: agent.kind, depth: agent.depth },
	};
	return { session, ctx, sessionManager, agent, adoptCalls };
}

function makeWireTool(name, description, properties = {}) {
	return {
		type: "function",
		name,
		description,
		parameters: { type: "object", properties },
	};
}

function makeResponsesPayload(modelId, tools) {
	return {
		model: modelId,
		input: [{ role: "user", content: "hi" }],
		tools,
	};
}

const SAME_MODEL = {
	api: "openai-responses",
	provider: "openai",
	id: "gpt-5.4",
	baseUrl: "https://api.example.test",
};

const HETERO_MODEL = {
	api: "openai-responses",
	provider: "openai",
	id: "gpt-5-mini",
	baseUrl: "https://api.example.test",
};

const REPO_RULES_BLOCK = [
	"<repo-rules>",
	"MUST follow these context files for all tasks:",
	'<file path="/repo/AGENTS.md">',
	"Ticket Station Method: stations stay strictly synchronous.",
	"</file>",
	"</repo-rules>",
].join("\n");

const PARENT_PROJECT_CONTEXT = [
	"<project-context>",
	"<workstation>",
	"- OS: linux",
	"</workstation>",
	REPO_RULES_BLOCK,
	"</project-context>",
].join("\n");

const CHILD_PROJECT_CONTEXT_NO_RULES = [
	"<project-context>",
	"<workstation>",
	"- OS: linux",
	"</workstation>",
	"<dir-context>",
	"- packages/sub/AGENTS.md",
	"</dir-context>",
	"</project-context>",
].join("\n");

function extractSnapshotBlock(systemPrompt) {
	const joined = Array.isArray(systemPrompt) ? systemPrompt.join("\n\n") : String(systemPrompt ?? "");
	const start = joined.indexOf(BLOG_SNAPSHOT_START);
	if (start < 0) return null;
	const end = joined.indexOf(BLOG_SNAPSHOT_END, start);
	if (end < 0) return null;
	return joined.slice(start, end + BLOG_SNAPSHOT_END.length);
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

describe("R1 — Frozen blog-snapshot inheritance across disk forks", () => {
	const snapshotCases = [
		{
			name: "compacted parent with non-empty entries + others survives concurrent writes",
			entries: [{ id: 1, q: "Decision?", a: "Use Ticket Station Method." }],
			initialOthers: 2,
			concurrentOthers: 3,
			expectHasBlock: true,
		},
		{
			name: "uncompacted parent with entries:[] and others:4 (01a29762 regression)",
			entries: [],
			initialOthers: 4,
			concurrentOthers: 4,
			expectHasBlock: true,
		},
		{
			name: "explicit empty parent snapshot (entries:[], others:[]) stays empty under concurrent writes",
			entries: [],
			initialOthers: 0,
			concurrentOthers: 3,
			expectHasBlock: false,
		},
	];

	for (const tc of snapshotCases) {
		test(tc.name, async () => {
			const cwd = makeTempDir();
			const parentId = uniqueId("parent-blog");
			const otherBeforeId = uniqueId("other-before");
			const otherAfterId = uniqueId("other-after");
			const parentFile = path.join(cwd, "parent.jsonl");

			for (let i = 1; i <= tc.initialOthers; i += 1) {
				writeOtherBlogEntry(cwd, otherBeforeId, { id: i, q: `Before ${i}?`, a: `Ans ${i}` });
			}
			appendJsonl(parentFile, { type: "session", version: 3, id: parentId, cwd });

			const parent = makeSession({
				id: parentId,
				cwd,
				model: SAME_MODEL,
				systemPrompt: ["Static head", PARENT_PROJECT_CONTEXT],
				sessionFile: parentFile,
			});
			parent.sessionManager.appendCustomEntry("committed-head", {
				version: "19.8.6",
				modelKey: "openai\u0000gpt-5.4\u0000",
				systemPrompt: ["Static head", PARENT_PROJECT_CONTEXT],
				wire: {
					modelKey: "openai\u0000gpt-5.4\u0000",
					tools: [makeWireTool("read", "Read file")],
					standby: [],
					intentTracing: false,
					pruned: false,
				},
			});

			// Seed parent blog entries if compacted.
			for (const entry of tc.entries) {
				writeOtherBlogEntry(cwd, parentId, entry);
			}
			const parentPi = makeFakePi();
			wireExtension(parentPi);
			// Parent captures initial blog snapshot (via freezeBlogSnapshot after compaction, or snapshotOf via before_agent_start).
			const parentStart = await parentPi.fire("before_agent_start", { systemPrompt: [...parent.agent.state.systemPrompt] }, parent.ctx);
			if (tc.entries.length > 0) {
				freezeBlogSnapshot(parent.session, parent.ctx);
			} else if (parentStart?.systemPrompt) {
				parent.agent.setSystemPrompt(parentStart.systemPrompt);
			}
			const parentSnapshot = exportBlogSnapshot(parent.session, parent.ctx);
			const parentBlock = extractSnapshotBlock(parent.agent.state.systemPrompt);

			const byteOffset = fs.statSync(parentFile).size;
			const childScopeId = uniqueId("qa-child");
			recordOfficialForks(
				parent.sessionManager,
				[
					{
						scopeKey: childScopeId,
						role: "qa",
						birthReceipt: "birth",
						parentCapKeys: ["read"],
						pointer: {
							kind: "disk",
							sessionFile: parentFile,
							byteOffset,
							leafId: parent.sessionManager.getLeafId(),
							excludeToolCallIds: [],
							trailingMessages: [],
						},
						blogSnapshot: parentSnapshot,
					},
				],
			);

			// Concurrent sibling session appends new blog entries AFTER the fork.
			for (let i = 1; i <= tc.concurrentOthers; i += 1) {
				writeOtherBlogEntry(cwd, otherAfterId, { id: i, q: `Concurrent ${i}?`, a: `Late ${i}` });
			}

			// Child runs in a fresh session (simulating cross-process TaskTool child: no inheritBlog call).
			const child = makeSession({
				id: childScopeId,
				cwd,
				model: SAME_MODEL,
				systemPrompt: ["Short worker head", CHILD_PROJECT_CONTEXT_NO_RULES],
				parentSession: parentFile,
				agentId: childScopeId,
			});
			const childPi = makeFakePi();
			wireExtension(childPi);
			const childStart = await childPi.fire(
				"before_agent_start",
				{ systemPrompt: [...child.agent.state.systemPrompt] },
				child.ctx,
			);

			const childBlock = extractSnapshotBlock(childStart?.systemPrompt);
			if (tc.expectHasBlock) {
				expect(childBlock).toBe(parentBlock);
				expect(childBlock).not.toContain(otherAfterId);
				for (const entry of tc.entries) {
					expect(childBlock).toContain(`#### #${entry.id} ${entry.q}`);
				}
			} else {
				expect(childBlock).toBeNull();
			}
			expect(blogIdFor(child.session, child.ctx)).toBe(parentId);
			resetBlogSession(parent.session);
			resetBlogSession(child.session);
		});
	}

	test("legacy fork without fork.blogSnapshot falls back strictly to [0, byteOffset) and honors reset_boundary", () => {
		const cwd = makeTempDir();
		const parentFile = path.join(cwd, "legacy.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: "p-legacy", cwd });
		appendJsonl(parentFile, {
			type: "custom",
			id: "s-pre",
			customType: BLOG_SNAPSHOT_CUSTOM_TYPE,
			data: {
				blogId: "p-legacy",
				entries: [{ id: 1, q: "Pre-fork?", a: "Keep me" }],
				others: [{ blogId: "other-a", id: 2, q: "Other A?" }],
			},
		});
		const forkOffset = fs.statSync(parentFile).size;
		appendJsonl(parentFile, {
			type: "custom",
			id: "f-1",
			customType: HERD_FORK_CUSTOM_TYPE,
			data: { scopeKey: "qa-legacy", role: "qa", byteOffset: forkOffset, leafId: "s-pre" },
		});
		// Post-fork snapshot MUST be ignored.
		appendJsonl(parentFile, {
			type: "custom",
			id: "s-post",
			customType: BLOG_SNAPSHOT_CUSTOM_TYPE,
			data: {
				blogId: "p-legacy",
				entries: [{ id: 9, q: "Post-fork?", a: "Must not leak" }],
				others: [],
			},
		});

		const forkCtx = readOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: "qa-legacy",
			model: SAME_MODEL,
		});
		expect(forkCtx.blogSnapshot).toEqual({
			blogId: "p-legacy",
			entries: [{ id: 1, q: "Pre-fork?", a: "Keep me" }],
			others: [{ blogId: "other-a", id: 2, q: "Other A?" }],
		});

		// reset_boundary after pre-fork snapshot clears it.
		const resetFile = path.join(cwd, "reset.jsonl");
		appendJsonl(resetFile, { type: "session", version: 3, id: "p-reset", cwd });
		appendJsonl(resetFile, {
			type: "custom",
			id: "s-1",
			customType: BLOG_SNAPSHOT_CUSTOM_TYPE,
			data: { blogId: "p-reset", entries: [{ id: 1, q: "Old?", a: "Stale" }], others: [] },
		});
		appendJsonl(resetFile, { type: "reset_boundary", id: "rb-1" });
		const resetOffset = fs.statSync(resetFile).size;
		appendJsonl(resetFile, {
			type: "custom",
			id: "f-2",
			customType: HERD_FORK_CUSTOM_TYPE,
			data: { scopeKey: "qa-reset", role: "qa", byteOffset: resetOffset, leafId: "rb-1" },
		});
		const resetCtx = readOfficialParentForkContext({
			parentSessionFile: resetFile,
			scopeKey: "qa-reset",
			model: SAME_MODEL,
		});
		expect(resetCtx.blogSnapshot).toBeNull();
	});

	test("applyInheritedBlogSnapshot overrides premature EMPTY_SNAPSHOT cache and persists only once", () => {
		const cwd = makeTempDir();
		const childId = uniqueId("child-override");
		const parentBlogId = uniqueId("parent-override");
		const child = makeSession({ id: childId, cwd, model: SAME_MODEL, systemPrompt: ["sys"] });

		// Premature lookup caches empty snapshot (no blog entries exist yet).
		expect(composeBlogSystemPrompt(child.session, ["sys"])).toEqual(["sys"]);

		// Now apply inherited snapshot -> overrides cache and persists once.
		const inherited = {
			blogId: parentBlogId,
			entries: [{ id: 7, q: "Inherited?", a: "Yes" }],
			others: [{ blogId: "sibling-1", id: 3, q: "Sibling Q?" }],
		};
		expect(applyInheritedBlogSnapshot(child.session, inherited)).toBe(true);
		const composed = composeBlogSystemPrompt(child.session, ["sys"]);
		expect(composed.at(-1)).toContain("#### #7 Inherited?\nYes");
		expect(composed.at(-1)).toContain("sibling-1#3");
		expect(blogIdFor(child.session, child.ctx)).toBe(parentBlogId);

		const snapEntries = child.sessionManager.entries.filter((e) => e.customType === BLOG_SNAPSHOT_CUSTOM_TYPE);
		expect(snapEntries).toHaveLength(1);

		// Re-applying does not duplicate the persisted custom entry.
		applyInheritedBlogSnapshot(child.session, inherited);
		expect(child.sessionManager.entries.filter((e) => e.customType === BLOG_SNAPSHOT_CUSTOM_TYPE)).toHaveLength(1);
		resetBlogSession(child.session);
	});
});

describe("R2 — --no-session / in-memory fork metadata parity", () => {
	test("same-model, hetero-model, and legacy callers behave identically to disk JSONL forks", () => {
		const state = { pending: new Set(["qa-mem", "qa-legacy-mem"]), forks: new Map() };
		const pointer = { kind: "memory", messages: [{ role: "user", content: "hi" }], excludeToolCallIds: [] };
		const basePrompt = ["Base block", PARENT_PROJECT_CONTEXT];
		const promptWithManaged = [...injectSystemPrompt(basePrompt), `${BLOG_SNAPSHOT_START}\nstale\n${BLOG_SNAPSHOT_END}`];
		const wire = {
			modelKey: "openai\u0000gpt-5.4\u0000",
			tools: [makeWireTool("read", "Read")],
			standby: [],
			intentTracing: false,
			pruned: false,
		};
		const stewardToolFrame = {
			key: JSON.stringify(["openai-responses", "openai", "gpt-5.4", "https://api.example.test", "gpt-5.4", null, null]),
			tools: [makeWireTool("read", "Parent read"), makeWireTool("yield", "Parent yield")],
		};
		const blogSnapshot = {
			blogId: "mem-blog-1",
			entries: [{ id: 1, q: "Mem?", a: "Preserved" }],
			others: [],
		};
		const dateCwdReminders = [{ date: "2026-12-21", cwd: "/repo" }];

		recordOfficialForks(
			null,
			[{ scopeKey: "qa-mem", role: "qa", birthReceipt: "b1", parentCapKeys: ["read"], pointer }],
			{
				inMemoryState: state,
				parentMeta: {
					modelKey: "openai\u0000gpt-5.4\u0000",
					systemPrompt: promptWithManaged,
					wire,
					promptCacheKey: "sess-mem-root",
					blogSnapshot,
					dateCwdReminders,
					stewardToolFrame,
					repoRules: REPO_RULES_BLOCK,
				},
			},
		);

		// Same-model recovers everything; injected systemPrompt does NOT duplicate blog-snapshot.
		const same = readOfficialParentForkContext({
			parentSessionFile: null,
			scopeKey: "qa-mem",
			model: SAME_MODEL,
			inMemoryState: state,
		});
		expect(same.promptCacheKey).toBe("sess-mem-root");
		expect(same.wire).toEqual(wire);
		expect(same.stewardToolFrame).toEqual(stewardToolFrame);
		expect(same.blogSnapshot).toEqual(blogSnapshot);
		expect(same.dateCwdReminders).toEqual(dateCwdReminders);
		expect(same.repoRules).toBe(REPO_RULES_BLOCK);
		expect(same.systemPrompt.join("\n")).toContain(SYSTEM_PROMPT_START);
		expect(same.systemPrompt.join("\n")).toContain("<repo-rules>");
		expect(same.systemPrompt.join("\n")).not.toContain(BLOG_SNAPSHOT_START);

		// Hetero-model drops cache-coupled fields but keeps semantic metadata.
		const hetero = lookupInMemoryFork(state, null, "qa-mem", HETERO_MODEL);
		expect(hetero.systemPrompt).toBeNull();
		expect(hetero.wire).toBeNull();
		expect(hetero.promptCacheKey).toBeNull();
		expect(hetero.stewardToolFrame).toBeNull();
		expect(hetero.blogSnapshot).toEqual(blogSnapshot);
		expect(hetero.dateCwdReminders).toEqual(dateCwdReminders);
		expect(hetero.repoRules).toBe(REPO_RULES_BLOCK);

		// Legacy caller without parentMeta still resolves cleanly.
		recordOfficialForks(
			null,
			[{ scopeKey: "qa-legacy-mem", role: "scout", birthReceipt: "b2", parentCapKeys: ["read"], pointer }],
			{ inMemoryState: state },
		);
		const legacy = lookupInMemoryFork(state, null, "qa-legacy-mem");
		expect(legacy.scopeKey).toBe("qa-legacy-mem");
		expect(legacy.role).toBe("scout");
		expect(legacy.birthReceipt).toBe("b2");
		expect(legacy.parentCapKeys).toEqual(["read"]);
		expect(legacy.pointer).toEqual(pointer);
	});
});

describe("R3 — Hetero-model & missing-committed-head <repo-rules> fallback", () => {
	test("extractRepoRulesBlock and injectRepoRulesBlock are pure, idempotent, and preserve <project-context>", () => {
		expect(extractRepoRulesBlock(PARENT_PROJECT_CONTEXT)).toBe(REPO_RULES_BLOCK);
		expect(extractRepoRulesBlock(["head", PARENT_PROJECT_CONTEXT])).toBe(REPO_RULES_BLOCK);
		expect(extractRepoRulesBlock(["head", CHILD_PROJECT_CONTEXT_NO_RULES])).toBeNull();

		// Inserts inside <project-context>, keeping <workstation> and <dir-context>.
		const injected = injectRepoRulesBlock(["head", CHILD_PROJECT_CONTEXT_NO_RULES], REPO_RULES_BLOCK);
		expect(injected[1]).toContain("<workstation>");
		expect(injected[1]).toContain("<dir-context>");
		expect(injected[1]).toContain(REPO_RULES_BLOCK);
		expect(injected[1].indexOf(REPO_RULES_BLOCK)).toBeLessThan(injected[1].indexOf("</project-context>"));

		// Idempotent: existing <repo-rules> or null block returns exact same reference.
		expect(injectRepoRulesBlock(injected, REPO_RULES_BLOCK)).toBe(injected);
		const baseArr = ["head", CHILD_PROJECT_CONTEXT_NO_RULES];
		expect(injectRepoRulesBlock(baseArr, null)).toBe(baseArr);

		// Without <project-context>, appends cleanly.
		expect(injectRepoRulesBlock(["plain"], REPO_RULES_BLOCK)).toEqual(["plain", REPO_RULES_BLOCK]);
		expect(injectRepoRulesBlock("plain", REPO_RULES_BLOCK)).toBe(`plain\n\n${REPO_RULES_BLOCK}`);
	});

	test("readOfficialParentForkContext extracts repoRules from last committed-head after reset_boundary for hetero child", () => {
		const cwd = makeTempDir();
		const parentFile = path.join(cwd, "hetero.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: "p-h", cwd });
		appendJsonl(parentFile, {
			type: "custom",
			id: "ch-1",
			customType: "committed-head",
			data: {
				modelKey: "openai\u0000gpt-5.4\u0000",
				systemPrompt: ["Static", PARENT_PROJECT_CONTEXT],
			},
		});
		const offset = fs.statSync(parentFile).size;
		appendJsonl(parentFile, {
			type: "custom",
			id: "f-h",
			customType: HERD_FORK_CUSTOM_TYPE,
			data: { scopeKey: "qa-h", role: "qa", byteOffset: offset, leafId: "ch-1" },
		});

		const heteroCtx = readOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: "qa-h",
			model: HETERO_MODEL,
		});
		expect(heteroCtx.systemPrompt).toBeNull();
		expect(heteroCtx.wire).toBeNull();
		expect(heteroCtx.repoRules).toBe(REPO_RULES_BLOCK);

		// If reset_boundary appears AFTER the head, repoRules is cleared to null.
		appendJsonl(parentFile, { type: "reset_boundary", id: "rb-after" });
		const offset2 = fs.statSync(parentFile).size;
		appendJsonl(parentFile, {
			type: "custom",
			id: "f-h2",
			customType: HERD_FORK_CUSTOM_TYPE,
			data: { scopeKey: "qa-h2", role: "qa", byteOffset: offset2, leafId: "rb-after" },
		});
		const afterReset = readOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: "qa-h2",
			model: HETERO_MODEL,
		});
		expect(afterReset.repoRules).toBeNull();
	});

	test("wireExtension before_agent_start injects parent <repo-rules> on hetero child while leaving non-Herd native subagent untouched", async () => {
		const cwd = makeTempDir();
		const parentFile = path.join(cwd, "hetero-e2e.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: "p-e2e", cwd });
		appendJsonl(parentFile, {
			type: "custom",
			id: "ch-e2e",
			customType: "committed-head",
			data: {
				modelKey: "openai\u0000gpt-5.4\u0000",
				systemPrompt: ["Static", PARENT_PROJECT_CONTEXT],
			},
		});
		const offset = fs.statSync(parentFile).size;
		const scopeId = uniqueId("qa-hetero-e2e");
		appendJsonl(parentFile, {
			type: "custom",
			id: "f-e2e",
			customType: HERD_FORK_CUSTOM_TYPE,
			data: { scopeKey: scopeId, role: "qa", byteOffset: offset, leafId: "ch-e2e" },
		});

		const pi = makeFakePi();
		wireExtension(pi);

		const child = makeSession({
			id: scopeId,
			cwd,
			model: HETERO_MODEL,
			systemPrompt: ["Worker base", CHILD_PROJECT_CONTEXT_NO_RULES],
			parentSession: parentFile,
			agentId: scopeId,
		});
		const childStart = await pi.fire("before_agent_start", { systemPrompt: [...child.agent.state.systemPrompt] }, child.ctx);
		const text = childStart.systemPrompt.join("\n\n");
		expect(text).toContain("<workstation>");
		expect(text).toContain("<dir-context>");
		expect(text).toContain(REPO_RULES_BLOCK);

		// Non-Herd native subagent (no matching fork entry) is untouched with respect to <repo-rules>.
		const nativeSub = makeSession({
			id: uniqueId("native-unmanaged"),
			cwd,
			model: HETERO_MODEL,
			systemPrompt: ["Native base", CHILD_PROJECT_CONTEXT_NO_RULES],
			parentSession: parentFile,
		});
		const nativeStart = await pi.fire("before_agent_start", { systemPrompt: [...nativeSub.agent.state.systemPrompt] }, nativeSub.ctx);
		const nativeText = (nativeStart?.systemPrompt ?? nativeSub.agent.state.systemPrompt).join("\n\n");
		expect(nativeText).not.toContain("<repo-rules>");
		resetBlogSession(child.session);
		resetBlogSession(nativeSub.session);
	});
});

describe("R4 — wire.pruned === true guard & live stewardToolFrame pinning", () => {
	test("skips adoptWireTools when pruned:true, pins unpruned live stewardToolFrame fail-closed, and never pins pruned frame", async () => {
		const cwd = makeTempDir();
		const parentId = uniqueId("parent-wire");
		const parentFile = path.join(cwd, "parent-wire.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: parentId, cwd });

		const parentTools = [
			makeWireTool("read", "Parent read"),
			makeWireTool("todo", "Parent todo"),
			makeWireTool("goal", "Parent goal"),
			makeWireTool("task", "Parent task"),
			makeWireTool("yield", "Parent yield"),
		];
		const parent = makeSession({
			id: parentId,
			cwd,
			model: SAME_MODEL,
			systemPrompt: ["Static", PARENT_PROJECT_CONTEXT],
			sessionFile: parentFile,
		});
		parent.sessionManager.appendCustomEntry("committed-head", {
			modelKey: "openai\u0000gpt-5.4\u0000",
			systemPrompt: ["Static", PARENT_PROJECT_CONTEXT],
			wire: {
				modelKey: "openai\u0000gpt-5.4\u0000",
				tools: [makeWireTool("read", "")],
				standby: [],
				intentTracing: false,
				pruned: true,
			},
		});

		const pi = makeFakePi();
		wireExtension(pi);

		// First observe a PRUNED live payload (empty descriptions) -> must NOT be pinned.
		await pi.fire(
			"before_provider_request",
			{ payload: makeResponsesPayload("gpt-5.4", parentTools.map((t) => ({ ...t, description: "" }))) },
			parent.ctx,
		);
		// Then observe an UNPRUNED live payload -> pins cleanly on steward.
		await pi.fire(
			"before_provider_request",
			{ payload: makeResponsesPayload("gpt-5.4", parentTools) },
			parent.ctx,
		);

		const scopeId = uniqueId("qa-wire");
		const offset = fs.statSync(parentFile).size;
		const liveFrame = stewardToolPrefix(parent.session);
		recordOfficialForks(
			parent.sessionManager,
			[
				{
					scopeKey: scopeId,
					role: "qa",
					birthReceipt: "b-wire",
					parentCapKeys: ["read", "yield"],
					pointer: {
						kind: "disk",
						sessionFile: parentFile,
						byteOffset: offset,
						leafId: parent.sessionManager.getLeafId(),
						excludeToolCallIds: [],
						trailingMessages: [],
					},
				},
			],
			{
				inMemoryState: getProcessRegistry().officialForkState(),
				parentMeta: {
					modelKey: "openai\u0000gpt-5.4\u0000",
					stewardToolFrame: liveFrame,
				},
			},
		);

		// Separately verify a pruned frame (empty descriptions) is never pinned onto a child.
		const prunedOwner = {};
		observeStewardToolPrefix(
			prunedOwner,
			makeResponsesPayload("gpt-5.4", parentTools.map((t) => ({ ...t, description: "" }))),
			SAME_MODEL,
		);
		const prunedScopeId = uniqueId("qa-pruned-frame");
		recordOfficialForks(
			parent.sessionManager,
			[
				{
					scopeKey: prunedScopeId,
					role: "qa",
					birthReceipt: "b-pruned",
					parentCapKeys: ["read", "yield"],
					pointer: {
						kind: "disk",
						sessionFile: parentFile,
						byteOffset: offset,
						leafId: parent.sessionManager.getLeafId(),
						excludeToolCallIds: [],
						trailingMessages: [],
					},
				},
			],
			{
				inMemoryState: getProcessRegistry().officialForkState(),
				parentMeta: {
					modelKey: "openai\u0000gpt-5.4\u0000",
					stewardToolFrame: stewardToolPrefix(prunedOwner),
				},
			},
		);
		const prunedCtx = readOfficialParentForkContext({
			parentSessionFile: parentFile,
			scopeKey: prunedScopeId,
			model: SAME_MODEL,
			inMemoryState: getProcessRegistry().officialForkState(),
		});
		expect(prunedCtx.stewardToolFrame).toBeNull();

		const child = makeSession({
			id: scopeId,
			cwd,
			model: SAME_MODEL,
			systemPrompt: ["Worker base", CHILD_PROJECT_CONTEXT_NO_RULES],
			parentSession: parentFile,
			agentId: scopeId,
		});
		await pi.fire("before_agent_start", { systemPrompt: [...child.agent.state.systemPrompt] }, child.ctx);

		// pruned:true head MUST NOT trigger adoptWireTools.
		expect(child.adoptCalls).toHaveLength(0);

		// Unpruned live stewardToolFrame aligns matching worker tools (allowing stripped goal/todo).
		const matchingWorker = await pi.fire(
			"before_provider_request",
			{
				payload: makeResponsesPayload("gpt-5.4", [
					makeWireTool("yield", "Worker yield"),
					makeWireTool("read", "Worker read"),
					makeWireTool("task", "Worker task"),
				]),
			},
			child.ctx,
		);
		expect(matchingWorker?.tools).toEqual(parentTools);

		// Missing non-goal/todo tool stays fail-closed (returns undefined).
		const missingRead = await pi.fire(
			"before_provider_request",
			{ payload: makeResponsesPayload("gpt-5.4", [makeWireTool("yield", "Worker yield")]) },
			child.ctx,
		);
		expect(missingRead).toBeUndefined();

		resetBlogSession(parent.session);
		resetBlogSession(child.session);
	});
});

describe("R5 — Prompt guidance for AGENTS.md, <dir-context>, and rewrite preservation", () => {
	test("constitution.md and task-dispatch.mjs document all three invariants without banned metaphors", () => {
		const constitution = fs.readFileSync("resources/prompts/constitution.md", "utf8");
		const contextDesc = taskParameters.properties.context.description;
		const combined = `${constitution}\n${contextDesc}`;

		expect(constitution).toMatch(/AGENTS\.md/i);
		expect(constitution).toMatch(/excludeAgentsMd|hetero|fallback/i);
		expect(constitution).toMatch(/<dir-context>/i);
		expect(constitution).toMatch(/compact/i);
		expect(constitution).toMatch(/<project-context>[\s\S]{0,40}<repo-rules>/i);
		expect(contextDesc).toMatch(/AGENTS\.md/i);
		expect(combined).not.toMatch(/chess|knight|heart sutra|wittgenstein|象棋|马走日|心经|维特根斯坦/i);
	});
});

describe("R1b — Tightened disk space complexity for fork & child blog snapshots", () => {
	test("omits blogSnapshot from herdchestra.fork when matching persisted snapshot exists, and writes 0 bytes to child JSONL on hydrate", async () => {
		const cwd = makeTempDir();
		const parentId = uniqueId("parent-compact-disk");
		const parentFile = path.join(cwd, "parent-disk.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: parentId, cwd });
		const parent = makeSession({
			id: parentId,
			cwd,
			model: SAME_MODEL,
			systemPrompt: ["Static head", PARENT_PROJECT_CONTEXT],
			sessionFile: parentFile,
		});
		parent.sessionManager.appendCustomEntry("committed-head", {
			version: "19.8.6",
			modelKey: "openai\u0000gpt-5.4\u0000",
			systemPrompt: ["Static head", PARENT_PROJECT_CONTEXT],
		});
		const snap = {
			blogId: parentId,
			entries: [{ id: 1, q: "Big Q?", a: "A".repeat(400) }],
			others: [{ blogId: "other-1", id: 2, q: "Other Q?" }],
		};
		parent.sessionManager.appendCustomEntry(BLOG_SNAPSHOT_CUSTOM_TYPE, snap);
		const offset = fs.statSync(parentFile).size;
		const scopeId = uniqueId("qa-compact-disk");
		recordOfficialForks(
			parent.sessionManager,
			[
				{
					scopeKey: scopeId,
					role: "qa",
					birthReceipt: "b-disk",
					parentCapKeys: ["read"],
					pointer: { kind: "disk", sessionFile: parentFile, byteOffset: offset, leafId: null, excludeToolCallIds: [], trailingMessages: [] },
				},
			],
			{
				inMemoryState: getProcessRegistry().officialForkState(),
				parentMeta: {
					modelKey: "openai\u0000gpt-5.4\u0000",
					blogSnapshot: snap,
					persistedBlogSnapshot: snap,
				},
			},
		);

		const forkEntry = parent.sessionManager.entries.find((e) => e.customType === HERD_FORK_CUSTOM_TYPE && e.data?.scopeKey === scopeId);
		expect(forkEntry.data.blogSnapshot).toBeUndefined();
		expect(forkEntry.data.blogEmpty).toBeUndefined();

		// Post-fork snapshot appended past byteOffset must be ignored on read.
		parent.sessionManager.appendCustomEntry(BLOG_SNAPSHOT_CUSTOM_TYPE, {
			blogId: parentId,
			entries: [{ id: 9, q: "Post-fork?", a: "Should not leak" }],
			others: [],
		});
		const recovered = readOfficialParentForkContext({ parentSessionFile: parentFile, scopeKey: scopeId, model: SAME_MODEL });
		expect(recovered.blogSnapshot).toEqual(snap);

		// Hydrating child writes ZERO herdchestra.blog-snapshot entries into child JSONL.
		const childFile = path.join(cwd, "child-disk.jsonl");
		appendJsonl(childFile, { type: "session", version: 3, id: scopeId, cwd, parentSession: parentFile });
		const child = makeSession({
			id: scopeId,
			cwd,
			model: SAME_MODEL,
			systemPrompt: ["Worker base", CHILD_PROJECT_CONTEXT_NO_RULES],
			sessionFile: childFile,
			parentSession: parentFile,
			agentId: scopeId,
		});
		const childPi = makeFakePi();
		wireExtension(childPi);
		const start = await childPi.fire("before_agent_start", { systemPrompt: [...child.agent.state.systemPrompt] }, child.ctx);
		expect(extractSnapshotBlock(start.systemPrompt)).toContain("#### #1 Big Q?");
		expect(extractSnapshotBlock(start.systemPrompt)).not.toContain("Post-fork?");
		expect(child.sessionManager.entries.filter((e) => e.customType === BLOG_SNAPSHOT_CUSTOM_TYPE)).toHaveLength(0);
		expect(fs.readFileSync(childFile, "utf8")).not.toContain(BLOG_SNAPSHOT_CUSTOM_TYPE);
		resetBlogSession(parent.session);
		resetBlogSession(child.session);
	});

	test("writes blogEmpty sentinel for unpersisted explicit empty snapshot and inlines mismatched snapshot after reset_boundary", () => {
		const cwd = makeTempDir();
		const parentId = uniqueId("parent-sentinel");
		const parentFile = path.join(cwd, "parent-sentinel.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: parentId, cwd });
		const parent = makeSession({
			id: parentId,
			cwd,
			model: SAME_MODEL,
			systemPrompt: ["Static head", PARENT_PROJECT_CONTEXT],
			sessionFile: parentFile,
		});
		const offset1 = fs.statSync(parentFile).size;
		const emptyScope = uniqueId("qa-empty-sentinel");
		recordOfficialForks(
			parent.sessionManager,
			[
				{
					scopeKey: emptyScope,
					role: "qa",
					birthReceipt: "b-empty",
					parentCapKeys: ["read"],
					pointer: { kind: "disk", sessionFile: parentFile, byteOffset: offset1, leafId: null, excludeToolCallIds: [], trailingMessages: [] },
				},
			],
			{
				parentMeta: {
					blogSnapshot: { blogId: parentId, entries: [], others: [] },
					persistedBlogSnapshot: null,
				},
			},
		);
		const emptyFork = parent.sessionManager.entries.find((e) => e.customType === HERD_FORK_CUSTOM_TYPE && e.data?.scopeKey === emptyScope);
		expect(emptyFork.data.blogEmpty).toBe(true);
		expect(emptyFork.data.blogId).toBe(parentId);
		expect(emptyFork.data.blogSnapshot).toBeUndefined();
		const emptyCtx = readOfficialParentForkContext({ parentSessionFile: parentFile, scopeKey: emptyScope, model: SAME_MODEL });
		expect(emptyCtx.blogSnapshot).toEqual({ blogId: parentId, entries: [], others: [] });

		// Snapshot persisted before reset_boundary is cleared; mismatched live snapshot falls back to inline write.
		const liveSnap = { blogId: parentId, entries: [{ id: 3, q: "After reset?", a: "Keep inline" }], others: [] };
		parent.sessionManager.appendCustomEntry(BLOG_SNAPSHOT_CUSTOM_TYPE, liveSnap);
		parent.sessionManager.entries.push({ type: "reset_boundary", id: "rb-disk" });
		appendJsonl(parentFile, { type: "reset_boundary", id: "rb-disk" });
		const offset2 = fs.statSync(parentFile).size;
		const mismatchScope = uniqueId("qa-mismatch-inline");
		recordOfficialForks(
			parent.sessionManager,
			[
				{
					scopeKey: mismatchScope,
					role: "qa",
					birthReceipt: "b-mismatch",
					parentCapKeys: ["read"],
					pointer: { kind: "disk", sessionFile: parentFile, byteOffset: offset2, leafId: "rb-disk", excludeToolCallIds: [], trailingMessages: [] },
				},
			],
			{
				parentMeta: {
					blogSnapshot: liveSnap,
					persistedBlogSnapshot: null,
				},
			},
		);
		const mismatchFork = parent.sessionManager.entries.find((e) => e.customType === HERD_FORK_CUSTOM_TYPE && e.data?.scopeKey === mismatchScope);
		expect(mismatchFork.data.blogSnapshot).toEqual(liveSnap);
		const mismatchCtx = readOfficialParentForkContext({ parentSessionFile: parentFile, scopeKey: mismatchScope, model: SAME_MODEL });
		expect(mismatchCtx.blogSnapshot).toEqual(liveSnap);
	});

	test("wireExtension captureParentForkMeta omits matching persisted blogSnapshot and clears it after reset_boundary", async () => {
		const cwd = makeTempDir();
		const parentId = uniqueId("parent-cap-meta");
		const parentFile = path.join(cwd, "parent-cap-meta.jsonl");
		appendJsonl(parentFile, { type: "session", version: 3, id: parentId, cwd });
		const parent = makeSession({
			id: parentId,
			cwd,
			model: SAME_MODEL,
			systemPrompt: ["Static head", PARENT_PROJECT_CONTEXT],
			sessionFile: parentFile,
		});
		writeOtherBlogEntry(cwd, parentId, { id: 1, q: "Durable?", a: "Persisted once." });
		const pi = makeFakePi();
		const engine = wireExtension(pi);
		await pi.fire("before_agent_start", { systemPrompt: [...parent.agent.state.systemPrompt] }, parent.ctx);
		freezeBlogSnapshot(parent.session, parent.ctx);

		const offset1 = fs.statSync(parentFile).size;
		const scope1 = uniqueId("qa-cap-omit");
		const station = engine.station(parent.ctx);
		station.host.prefix.recordForks(parent.ctx, [
			{
				scopeKey: scope1,
				role: "qa",
				birthReceipt: "b-1",
				parentCapKeys: ["read"],
				pointer: { kind: "disk", sessionFile: parentFile, byteOffset: offset1, leafId: null, excludeToolCallIds: [], trailingMessages: [] },
			},
		]);
		const fork1 = parent.sessionManager.entries.find((e) => e.customType === HERD_FORK_CUSTOM_TYPE && e.data?.scopeKey === scope1);
		expect(fork1.data.blogSnapshot).toBeUndefined();
		expect(fork1.data.blogEmpty).toBeUndefined();
		expect(readOfficialParentForkContext({ parentSessionFile: parentFile, scopeKey: scope1, model: SAME_MODEL }).blogSnapshot.entries).toEqual([
			{ id: 1, q: "Durable?", a: "Persisted once." },
		]);

		// After reset_boundary, captureParentForkMeta clears persistedBlogSnapshot so live snapshot inlines safely.
		parent.sessionManager.entries.push({ type: "reset_boundary", id: "rb-cap" });
		appendJsonl(parentFile, { type: "reset_boundary", id: "rb-cap" });
		const offset2 = fs.statSync(parentFile).size;
		const scope2 = uniqueId("qa-cap-reset");
		station.host.prefix.recordForks(parent.ctx, [
			{
				scopeKey: scope2,
				role: "qa",
				birthReceipt: "b-2",
				parentCapKeys: ["read"],
				pointer: { kind: "disk", sessionFile: parentFile, byteOffset: offset2, leafId: "rb-cap", excludeToolCallIds: [], trailingMessages: [] },
			},
		]);
		const fork2 = parent.sessionManager.entries.find((e) => e.customType === HERD_FORK_CUSTOM_TYPE && e.data?.scopeKey === scope2);
		expect(fork2.data.blogSnapshot?.entries).toEqual([{ id: 1, q: "Durable?", a: "Persisted once." }]);
		resetBlogSession(parent.session);
	});
});
