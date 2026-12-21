// SSOT blog contract: byte-exact JSONL store, shared serial namespace,
// broadcast-except-source, one-beat-late snapshot, blogger re-seed on its own
// compaction/reset, raw-read refusal, and attributed inherited-prefix feeds.

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	BLOG_SNAPSHOT_START,
	BLOGGER_PROMPT_START,
	encodeBlogLine,
	injectManagedBlock,
	isBlogJsonlPath,
	parseBlogEntryRef,
	parseBlogJsonl,
	renderSnapshotBlock,
} from "../../src/core/domain/blog.mjs";
import { renderInheritedPrefix } from "../../src/core/domain/advisor-feed.mjs";
import { BlogStation } from "../../src/core/station/blog-station.mjs";
import { blogFilePath, createBlogPorts, loadBlogFile } from "../../src/host/blog-store.mjs";
import {
	BLOG_SNAPSHOT_CUSTOM_TYPE,
	attachBlogger,
	blockRawBlogRead,
	blogStationFor,
	composeBlogSystemPrompt,
	createGlobalBlogGetTool,
	feedInheritedPrefixContext,
	freezeBlogSnapshot,
	inheritBlog,
	resetBlogSession,
} from "../../src/host/blogger-bridge.mjs";

let seq = 0;
function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "herd-blog-"));
}
function uniqueId(label) {
	seq += 1;
	return `${label}-${process.pid}-${Date.now()}-${seq}`;
}

function fakeAgent() {
	return {
		state: { tools: [{ name: "advise" }], systemPrompt: ["base advisor prompt"], isStreaming: false, messages: [] },
		prompts: [],
		steered: [],
		setTools(tools) {
			this.state.tools = tools;
		},
		setSystemPrompt(prompt) {
			this.state.systemPrompt = prompt;
		},
		commitWireTools() {},
		prompt(input) {
			this.prompts.push(input);
			return Promise.resolve();
		},
		steer(message) {
			this.steered.push(message);
		},
		reset() {
			this.state.messages = [];
		},
		replaceMessages(messages) {
			this.state.messages = messages.slice();
		},
	};
}

function fakeSession({ id, cwd, advisor = null, branch = [] }) {
	const custom = [];
	let enabled = advisor !== null;
	const session = {
		advisor,
		custom,
		sessionManager: {
			getSessionId: () => id,
			getCwd: () => cwd,
			getBranch: () => [...branch, ...custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data }))],
			appendCustomEntry: (type, data) => custom.push({ type, data }),
		},
		getAdvisorAgent: () => session.advisor,
		isAdvisorEnabled: () => enabled,
		setAdvisorEnabled(value) {
			enabled = value;
			if (value && !session.advisor) session.advisor = fakeAgent();
			return enabled;
		},
	};
	return session;
}

function toolByName(agent, name) {
	return agent.state.tools.find((tool) => tool.name === name);
}

function promptText(agent) {
	return agent.state.systemPrompt.join("\n");
}

function textsOf(input) {
	return (Array.isArray(input) ? input : []).map((message) =>
		(message.content ?? []).map((block) => block.text ?? "").join(""),
	);
}

describe("blog domain: canonical lines and parsing", () => {
	test("the removed digit sits at a fixed byte offset, also with multi-byte text", () => {
		const encoded = encodeBlogLine({ id: 7, q: "目标是什么？", a: "替换 relax 协议 ✅" });
		const bytes = Buffer.from(encoded.line, "utf8");
		expect(bytes.length).toBe(encoded.bytes);
		expect(String.fromCharCode(bytes[encoded.removedOffset])).toBe("0");
		expect(encoded.line.endsWith('"removed":0}\n')).toBe(true);
		expect(JSON.parse(encoded.line)).toEqual({ id: 7, q: "目标是什么？", a: "替换 relax 协议 ✅", removed: 0 });
	});

	test("parse: later tombstone wins, garbage skipped, truncated tail flagged, offsets point at the digit", () => {
		const first = encodeBlogLine({ id: 1, q: "q1", a: "a1" }).line;
		const second = encodeBlogLine({ id: 2, q: "问", a: "答" }).line;
		const text = `${first}not json\n${second}${JSON.stringify({ id: 1, q: "q1", a: "a1", removed: 1 })}\n{"id":3,"q":"cut`;
		const parsed = parseBlogJsonl(text);
		expect(parsed.entries.map((entry) => [entry.id, entry.removed])).toEqual([
			[1, true],
			[2, false],
		]);
		expect(parsed.nextId).toBe(3);
		expect(parsed.needsNewline).toBe(true);
		const buffer = Buffer.from(text, "utf8");
		const two = parsed.entries.find((entry) => entry.id === 2);
		expect(String.fromCharCode(buffer[two.offset])).toBe("0");
	});

	test("isBlogJsonlPath matches blog files with read selectors only", () => {
		expect(isBlogJsonlPath(".agents/blog/abc.jsonl")).toBe(true);
		expect(isBlogJsonlPath("/repo/.agents/blog/abc.jsonl:1-20")).toBe(true);
		expect(isBlogJsonlPath(".agents/blog/abc.jsonl:raw")).toBe(true);
		expect(isBlogJsonlPath(".agents/blog")).toBe(false);
		expect(isBlogJsonlPath(".agents/blog/sub/x.jsonl")).toBe(false);
		expect(isBlogJsonlPath("docs/blog.md")).toBe(false);
		expect(isBlogJsonlPath(".agents/notes.md")).toBe(false);
		expect(isBlogJsonlPath("src/blog.jsonl")).toBe(false);
	});

	test("parseBlogEntryRef accepts current serials and qualified session refs, rejecting unsafe ids", () => {
		expect(parseBlogEntryRef(12)).toEqual({ ok: true, blogId: null, id: 12 });
		expect(parseBlogEntryRef("#12")).toEqual({ ok: true, blogId: null, id: 12 });
		expect(parseBlogEntryRef("sess-a#7")).toEqual({ ok: true, blogId: "sess-a", id: 7 });
		expect(parseBlogEntryRef("0").ok).toBe(false);
		expect(parseBlogEntryRef("abc").ok).toBe(false);
		expect(parseBlogEntryRef("../x#1").ok).toBe(false);
		expect(parseBlogEntryRef("sess a#1").ok).toBe(false);
	});

	test("injectManagedBlock appends, replaces in place, and removes for string and array prompts", () => {
		const block = renderSnapshotBlock([{ id: 1, q: "q", a: "a" }]);
		const arr = injectManagedBlock(["sys", "AGENTS.md"], BLOG_SNAPSHOT_START, "<!-- /herdchestra:blog-snapshot -->", block);
		expect(arr).toEqual(["sys", "AGENTS.md", block]);
		const same = injectManagedBlock(arr, BLOG_SNAPSHOT_START, "<!-- /herdchestra:blog-snapshot -->", block);
		expect(same).toBe(arr);
		const next = renderSnapshotBlock([{ id: 2, q: "q2", a: "a2" }]);
		expect(injectManagedBlock(arr, BLOG_SNAPSHOT_START, "<!-- /herdchestra:blog-snapshot -->", next)).toEqual(["sys", "AGENTS.md", next]);
		expect(injectManagedBlock(arr, BLOG_SNAPSHOT_START, "<!-- /herdchestra:blog-snapshot -->", "")).toEqual(["sys", "AGENTS.md"]);
		const str = injectManagedBlock("sys", BLOG_SNAPSHOT_START, "<!-- /herdchestra:blog-snapshot -->", block);
		expect(str).toBe(`sys\n\n${block}`);
		expect(injectManagedBlock(str, BLOG_SNAPSHOT_START, "<!-- /herdchestra:blog-snapshot -->", "")).toBe("sys");
		expect(renderSnapshotBlock([])).toBe("");
	});
});

describe("BlogStation + disk store", () => {
	function makeStation(blogId = uniqueId("blog")) {
		const file = blogFilePath(tmpDir(), blogId);
		const station = new BlogStation({ blogId, restored: loadBlogFile(file), ports: createBlogPorts(file) });
		return { file, station };
	}

	test("append writes canonical lines; drop flips one byte in place and never rewrites the file", () => {
		const { file, station } = makeStation();
		expect(station.append(" Q1 ", " A1 ").id).toBe(1);
		expect(station.append("问题", "回答 ✅").id).toBe(2);
		const before = fs.readFileSync(file);
		const inode = fs.statSync(file).ino;
		expect(station.drop(2).ok).toBe(true);
		const after = fs.readFileSync(file);
		expect(after.length).toBe(before.length);
		expect(fs.statSync(file).ino).toBe(inode);
		const diff = [...after].map((byte, index) => (byte === before[index] ? -1 : index)).filter((index) => index >= 0);
		expect(diff.length).toBe(1);
		expect(String.fromCharCode(before[diff[0]], after[diff[0]])).toBe("01");
		const reparsed = parseBlogJsonl(after.toString("utf8"));
		expect(reparsed.entries.map((entry) => [entry.id, entry.q, entry.removed])).toEqual([
			[1, "Q1", false],
			[2, "问题", true],
		]);
		expect(station.drop(2)).toMatchObject({ ok: true, already: true });
		expect(fs.readFileSync(file).equals(after)).toBe(true);
		expect(station.revive(2)).toMatchObject({ ok: true, id: 2, already: false });
		const revived = fs.readFileSync(file);
		expect(revived.equals(before)).toBe(true);
		expect(station.get(2)).toMatchObject({ id: 2, q: "问题", a: "回答 ✅" });
		expect(station.revive(2)).toMatchObject({ ok: true, id: 2, already: true });
		expect(loadBlogFile(file).entries.map((entry) => [entry.id, entry.removed])).toEqual([
			[1, false],
			[2, false],
		]);
	});

	test("restart continues the serial namespace and can still drop restored entries byte-exactly", () => {
		const { file, station } = makeStation();
		station.append("a", "1");
		station.append("b", "2");
		const restored = new BlogStation({ blogId: station.blogId, restored: loadBlogFile(file), ports: createBlogPorts(file) });
		expect(restored.append("c", "3").id).toBe(3);
		expect(restored.drop(1).ok).toBe(true);
		expect(loadBlogFile(file).entries.map((entry) => [entry.id, entry.removed])).toEqual([
			[1, true],
			[2, false],
			[3, false],
		]);
	});

	test("truncated tail gets a separating newline; a non-canonical line is dropped by tombstone append", () => {
		const blogId = uniqueId("blog");
		const file = blogFilePath(tmpDir(), blogId);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '{"removed":0,"id":5,"q":"hand","a":"edited"}\n{"id":6,"q":"tr');
		const station = new BlogStation({ blogId, restored: loadBlogFile(file), ports: createBlogPorts(file) });
		expect(station.append("next", "line").id).toBe(6);
		expect(station.drop(5).ok).toBe(true);
		const parsed = loadBlogFile(file);
		expect(parsed.entries.map((entry) => [entry.id, entry.removed])).toEqual([
			[5, true],
			[6, false],
		]);
		expect(station.drop(6).ok).toBe(true);
		expect(loadBlogFile(file).entries.find((entry) => entry.id === 6).removed).toBe(true);
	});

	test("invalid input and write failures leave the station untouched", () => {
		const station = new BlogStation({
			blogId: uniqueId("blog"),
			ports: {
				appendText() {
					throw new Error("disk full");
				},
			},
		});
		expect(station.append("", "a")).toMatchObject({ ok: false, code: "INVALID_BLOG_ENTRY" });
		expect(station.append("q", "a")).toMatchObject({ ok: false, code: "BLOG_WRITE_FAILED" });
		expect(station.nextId).toBe(1);
		expect(station.activeEntries()).toEqual([]);
		expect(station.drop(0)).toMatchObject({ ok: false, code: "INVALID_BLOG_ID" });
		expect(station.drop(9)).toMatchObject({ ok: false, code: "UNKNOWN_BLOG_ID" });
		expect(station.get(0)).toBeNull();
		expect(station.get(9)).toBeNull();
	});

	test("changes broadcast to every other blogger with the source label, never back to the source", () => {
		const { station } = makeStation();
		const inbox = { main: [], qa: [], dev: [] };
		for (const key of Object.keys(inbox)) {
			station.registerBlogger(key, { label: key, deliver: (text) => inbox[key].push(text) });
		}
		const { id } = station.append("goal?", "kill relax", { source: "qa" });
		station.drop(id, { source: "main" });
		expect(inbox.qa).toHaveLength(1);
		expect(inbox.main).toHaveLength(1);
		expect(inbox.dev).toHaveLength(2);
		expect(inbox.main[0]).toContain('source="qa" op="append" id="1"');
		expect(inbox.qa[0]).toContain('source="main" op="drop" id="1"');
	});
});

describe("blogger bridge", () => {
	test("promotes the advisor once: blog/BlogGet tools, blogger prompt with the live list", async () => {
		const cwd = tmpDir();
		const agent = fakeAgent();
		const session = fakeSession({ id: uniqueId("main"), cwd, advisor: agent });
		expect(attachBlogger(session, { agent: { id: "Main" } })).toBe(true);
		expect(attachBlogger(session, { agent: { id: "Main" } })).toBe(true);
		expect(agent.state.tools.map((tool) => tool.name)).toEqual(["advise", "blog", "BlogGet"]);
		expect(promptText(agent)).toContain(BLOGGER_PROMPT_START);
		const missingKeep = await toolByName(agent, "blog").execute("c0", { append: { q: "no-keep", a: "nope" } });
		expect(missingKeep.isError).toBe(true);
		expect(missingKeep.details.code).toBe("INVALID_BLOG_ID");
		const appended = await toolByName(agent, "blog").execute("c1", { append: { q: "who", a: "user" }, keep: [] });
		expect(appended.details.id).toBe(1);
		expect(appended.details.dropped).toEqual([]);
		expect(appended.content[0].text).toContain("#1");
		const got = await toolByName(agent, "BlogGet").execute("c3", { id: "1" });
		expect(got.details).toMatchObject({ id: 1, q: "who", a: "user" });
		expect(got.content[0].text).toBe("#### #1 who\nuser");
		const bad = await toolByName(agent, "blog").execute("c2", { append: { q: "bad", a: "bad" }, keep: [42] });
		expect(bad.isError).toBe(true);
		expect(fs.readFileSync(blogFilePath(cwd, session.sessionManager.getSessionId()), "utf8")).toContain('"q":"who"');
		expect(fs.readFileSync(blogFilePath(cwd, session.sessionManager.getSessionId()), "utf8")).not.toContain('"q":"bad"');
	});

	test("subagent shares file, namespace, and snapshot; broadcasts reach idle (prepended) and running (steered) bloggers", async () => {
		const cwd = tmpDir();
		const mainAgent = fakeAgent();
		const main = fakeSession({ id: uniqueId("main"), cwd, advisor: mainAgent });
		attachBlogger(main, { agent: { id: "Main" } });
		await toolByName(mainAgent, "blog").execute("m1", { append: { q: "plan", a: "blogger" }, keep: [] });
		freezeBlogSnapshot(main);

		const child = fakeSession({ id: uniqueId("child"), cwd, advisor: null });
		child.isAdvisorEnabled = () => false;
		let enabled = false;
		child.setAdvisorEnabled = (value) => {
			enabled = value;
			child.advisor = fakeAgent();
			return true;
		};
		inheritBlog(child, main, "qa-1");
		expect(enabled).toBe(true);
		expect(blogStationFor(child)).toBe(blogStationFor(main));
		expect(composeBlogSystemPrompt(child, ["sys"]).at(-1)).toContain("#### #1 plan\nblogger");
		attachBlogger(child, { agent: { id: "qa-1", kind: "sub" } });

		const childAppend = await toolByName(child.advisor, "blog").execute("c1", { append: { q: "found", a: "bug" }, keep: [1] });
		expect(childAppend.details.id).toBe(2);
		expect(child.advisor.state.tools.map((tool) => tool.name)).toEqual(["advise", "blog", "BlogGet"]);
		expect(child.advisor.steered).toHaveLength(0);
		await mainAgent.prompt("delta");
		const delivered = textsOf(mainAgent.prompts.at(-1));
		expect(delivered[0]).toContain('source="qa-1" op="append" id="2"');
		expect(delivered.at(-1)).toBe("delta");

		mainAgent.state.isStreaming = true;
		const childUpdate = await toolByName(child.advisor, "blog").execute("c2", { append: { q: "revised", a: "fixed" }, keep: [2] });
		expect(childUpdate.details).toMatchObject({ id: 3, dropped: [{ id: 1, already: false }] });
		expect(childUpdate.content[0].text).toContain("Dropped blog entry #1.");
		expect(mainAgent.steered.some((msg) => msg.content[0].text.includes('op="drop" id="1"'))).toBe(true);
		expect(mainAgent.steered.some((msg) => msg.content[0].text.includes('op="append" id="3"'))).toBe(true);
		const childRevive = await toolByName(child.advisor, "blog").execute("c3", { append: { q: "keep-all", a: "revived" }, keep: [1, 2, 3] });
		expect(childRevive.details).toMatchObject({ id: 4, dropped: [], revived: [{ id: 1, already: false }] });
		expect(childRevive.content[0].text).toContain("Revived blog entry #1.");
		expect(blogStationFor(main).get(1)).toMatchObject({ id: 1, q: "plan", a: "blogger" });
		expect(loadBlogFile(blogFilePath(cwd, main.sessionManager.getSessionId())).entries.find((e) => e.id === 1)?.removed).toBe(false);
		resetBlogSession(child);
	});

	test("snapshot is one beat late: changes after a compaction stay out until the next compaction, and survive restart", async () => {
		const cwd = tmpDir();
		const id = uniqueId("main");
		const agent = fakeAgent();
		const session = fakeSession({ id, cwd, advisor: agent });
		attachBlogger(session);
		expect(composeBlogSystemPrompt(session, ["sys"])).toEqual(["sys"]);
		await toolByName(agent, "blog").execute("a", { append: { q: "k1", a: "v1" }, keep: [] });
		expect(composeBlogSystemPrompt(session, ["sys"])).toEqual(["sys"]);
		freezeBlogSnapshot(session);
		const frozen = composeBlogSystemPrompt(session, ["sys"]);
		expect(frozen.at(-1)).toContain("#### #1 k1\nv1");
		await toolByName(agent, "blog").execute("b", { append: { q: "k2", a: "v2" }, keep: [1] });
		expect(composeBlogSystemPrompt(session, frozen)).toBe(frozen);
		expect(session.custom.at(-1).type).toBe(BLOG_SNAPSHOT_CUSTOM_TYPE);

		const resumed = fakeSession({
			id: `${id}-resumed`,
			cwd,
			advisor: null,
			branch: session.custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })),
		});
		expect(composeBlogSystemPrompt(resumed, ["sys"])).toEqual(frozen);
	});

	test("other sessions' questions are indexed (Q only) in snapshot and blogger prompt; BlogGet reads answers without broadcasting", async () => {
		const cwd = tmpDir();
		const otherId = uniqueId("other");
		const other = new BlogStation({
			blogId: otherId,
			restored: loadBlogFile(blogFilePath(cwd, otherId)),
			ports: createBlogPorts(blogFilePath(cwd, otherId)),
		});
		other.append("Why is the sky blue?", "Rayleigh scattering favors short wavelengths.");

		const mainId = uniqueId("main");
		const agent = fakeAgent();
		const session = fakeSession({ id: mainId, cwd, advisor: agent });
		attachBlogger(session, { agent: { id: "Main" } });
		await toolByName(agent, "blog").execute("m1", { append: { q: "What is this session about?", a: "Testing cross-session reading." }, keep: [] });
		expect(promptText(agent)).toContain(`\`${otherId}#1\` Why is the sky blue?`);
		expect(promptText(agent)).not.toContain("Rayleigh scattering");

		// Even before the first compaction, the main session immediately sees other sessions' Q index,
		// keeps the prefix stable against later writes from other sessions, and restores identically on resume.
		const initial = composeBlogSystemPrompt(session, ["sys"]);
		expect(initial.at(-1)).toContain(`\`${otherId}#1\` Why is the sky blue?`);
		expect(initial.at(-1)).not.toContain("Rayleigh scattering");
		expect(initial.at(-1)).not.toContain("What is this session about?");
		other.append("Added after main started?", "Must stay out until next compaction.");
		expect(composeBlogSystemPrompt(session, initial)).toBe(initial);
		const resumedInitial = fakeSession({
			id: `${mainId}-resumed-initial`,
			cwd,
			advisor: null,
			branch: session.custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })),
		});
		expect(composeBlogSystemPrompt(resumedInitial, ["sys"])).toEqual(initial);

		freezeBlogSnapshot(session);
		const frozen = composeBlogSystemPrompt(session, ["sys"]);
		expect(frozen.at(-1)).toContain(`\`${otherId}#1\` Why is the sky blue?`);
		expect(frozen.at(-1)).toContain(`\`${otherId}#2\` Added after main started?`);
		expect(frozen.at(-1)).not.toContain("Rayleigh scattering");
		const resumed = fakeSession({
			id: `${mainId}-resumed`,
			cwd,
			advisor: null,
			branch: session.custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })),
		});
		expect(composeBlogSystemPrompt(resumed, ["sys"])).toEqual(frozen);

		const station = blogStationFor(session);
		const inbox = [];
		station.registerBlogger("watch", { label: "watch", deliver: (text) => inbox.push(text) });
		const getTool = createGlobalBlogGetTool();
		const ctx = { session, sessionManager: session.sessionManager };
		const otherAnswer = await getTool.execute("g1", { id: `${otherId}#1` }, null, null, ctx);
		expect(otherAnswer.isError).toBeUndefined();
		expect(otherAnswer.content[0].text).toBe("#### " + otherId + "#1 Why is the sky blue?\nRayleigh scattering favors short wavelengths.");
		expect(otherAnswer.details).toMatchObject({ id: 1, blogId: otherId, a: "Rayleigh scattering favors short wavelengths." });
		const current = await getTool.execute("g2", { id: "1" }, null, null, ctx);
		expect(current.content[0].text).toBe("#### #1 What is this session about?\nTesting cross-session reading.");
		const missing = await getTool.execute("g3", { id: `${otherId}#99` }, null, null, ctx);
		expect(missing.isError).toBe(true);
		expect(missing.details.code).toBe("UNKNOWN_BLOG_ID");
		const invalid = await getTool.execute("g4", { id: "../evil#1" }, null, null, ctx);
		expect(invalid.isError).toBe(true);
		expect(invalid.details.code).toBe("INVALID_BLOG_ID");
		expect(inbox).toEqual([]);
		station.unregisterBlogger("watch");
	});

	test("blogger compaction re-seeds with the live blog and drops stale broadcasts; reset forgets inherited prefix context too", async () => {
		const cwd = tmpDir();
		const agent = fakeAgent();
		const session = fakeSession({ id: uniqueId("main"), cwd, advisor: agent });
		attachBlogger(session);
		const station = blogStationFor(session);
		station.registerBlogger("peer", { label: "peer", deliver: () => {} });
		station.append("peer fact", "x", { source: "peer" });
		expect(promptText(agent)).not.toContain("peer fact");

		const pointer = { kind: "memory" };
		const worker = {
			role: () => "worker",
			prefixPointer: pointer,
			isPrefixRetired: () => false,
			materializeParentPrefix: () => [
				{ role: "user", content: [{ type: "text", text: "inherited parent finding" }] },
			],
		};
		expect(feedInheritedPrefixContext(session, worker)).toBe(1);
		expect(feedInheritedPrefixContext(session, worker)).toBe(0);

		agent.replaceMessages([{ role: "compactionSummary", summary: "s" }]);
		expect(promptText(agent)).toContain("peer fact");
		await agent.prompt("next");
		const afterCompaction = textsOf(agent.prompts.at(-1));
		expect(afterCompaction.some((text) => text.includes("blog-broadcast"))).toBe(false);
		expect(afterCompaction.some((text) => text.includes('kind="inherited-prefix"'))).toBe(true);

		agent.reset();
		expect(feedInheritedPrefixContext(session, worker)).toBe(1);
		station.unregisterBlogger("peer");
	});

	test("worker blogger gets the inherited prefix attributed to the parent, once per pointer, and not after retirement", async () => {
		const cwd = tmpDir();
		const agent = fakeAgent();
		const session = fakeSession({ id: uniqueId("worker"), cwd, advisor: agent });
		attachBlogger(session, { agent: { id: "dev-1", kind: "sub" } });
		let retired = false;
		const pointer = { kind: "memory" };
		const worker = {
			role: () => "worker",
			prefixPointer: pointer,
			isPrefixRetired: () => retired,
			materializeParentPrefix: () => [
				{ role: "user", content: [{ type: "text", text: "build the blogger" }] },
				{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a.mjs" } }] },
				{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(5000) }] },
			],
		};
		expect(feedInheritedPrefixContext(session, worker)).toBe(1);
		await agent.prompt("birth receipt delta");
		const [fed, delta] = textsOf(agent.prompts.at(-1));
		expect(fed).toContain('kind="inherited-prefix" author="the parent session (main)"');
		expect(fed).toContain("[user] build the blogger");
		expect(fed).toContain("chars elided");
		expect(delta).toBe("birth receipt delta");
		retired = true;
		agent.reset();
		expect(feedInheritedPrefixContext(session, worker)).toBe(0);
	});

	test("raw reads of blog files are blocked for any agent; other reads pass", () => {
		expect(blockRawBlogRead({ toolName: "read", input: { path: ".agents/blog/s.jsonl:raw" } })).toMatchObject({ block: true });
		expect(blockRawBlogRead({ toolName: "read", input: { path: "src/a.mjs" } })).toBeUndefined();
		expect(blockRawBlogRead({ toolName: "bash", input: { command: "jq . .agents/blog/s.jsonl" } })).toBeUndefined();
	});
});

describe("inherited prefix rendering", () => {
	test("attributes the author, never emits assistant-role messages, and elides long results", () => {
		const text = renderInheritedPrefix({
			author: "the parent session (main)",
			messages: [
				{ role: "user", content: [{ type: "text", text: "do X" }] },
				{ role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "toolCall", name: "read", arguments: { path: "a" } }] },
				{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "y".repeat(3000) }] },
			],
			cap: 100,
		});
		expect(text).toStartWith('<lazy-context kind="inherited-prefix" author="the parent session (main)">');
		expect(text).toContain("not your agent's work");
		expect(text).toContain("[user] do X");
		expect(text).toContain('[tool call read] {"path":"a"}');
		expect(text).toContain("[2900 chars elided]");
		expect(text).not.toContain("secret");
		expect(renderInheritedPrefix({ author: "x", messages: [] })).toBe("");
	});
});
