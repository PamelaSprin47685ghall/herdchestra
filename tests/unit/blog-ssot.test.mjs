// SSOT blog contract: byte-exact JSONL store, shared serial namespace,
// BlogHindsight updates, broadcast port, one-beat-late snapshot, BlogGet,
// raw-read refusal.

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	BLOG_SNAPSHOT_START,
	encodeBlogLine,
	injectManagedBlock,
	isBlogJsonlPath,
	parseBlogEntryRef,
	parseBlogJsonl,
	renderSnapshotBlock,
} from "../../src/core/domain/blog.mjs";
import { BlogStation } from "../../src/core/station/blog-station.mjs";
import { blogFilePath, createBlogPorts, loadBlogFile } from "../../src/host/blog-store.mjs";
import {
	BLOG_SNAPSHOT_CUSTOM_TYPE,
	applyInheritedBlogSnapshot,
	blockRawBlogRead,
	blogStationFor,
	composeBlogSystemPrompt,
	createGlobalBlogGetTool,
	exportBlogSnapshot,
	freezeBlogSnapshot,
	resetBlogSession,
} from "../../src/host/blog-runtime.mjs";

let seq = 0;
function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "herd-blog-"));
}
function uniqueId(label) {
	seq += 1;
	return `${label}-${process.pid}-${Date.now()}-${seq}`;
}

function fakeSession({ id, cwd, branch = [] }) {
	const custom = [];
	const session = {
		custom,
		sessionManager: {
			getSessionId: () => id,
			getCwd: () => cwd,
			getBranch: () => [...branch, ...custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data }))],
			appendCustomEntry: (type, data) => custom.push({ type, data }),
		},
	};
	return session;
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
		const broadcasts = [];
		const station = new BlogStation({
			blogId,
			restored: loadBlogFile(file),
			ports: {
				...createBlogPorts(file),
				broadcastToSolvers: (payload, sourceKey) => broadcasts.push({ payload, sourceKey }),
			},
		});
		return { file, station, broadcasts };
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

	test("changes broadcast through the host port with source labels", () => {
		const { station, broadcasts } = makeStation();
		const { id } = station.append("goal?", "kill relax", { source: "qa" });
		station.drop(id, { source: "main" });
		expect(broadcasts).toHaveLength(2);
		expect(broadcasts[0]).toMatchObject({
			payload: { op: "append", id: 1, q: "goal?", a: "kill relax", source: "qa" },
			sourceKey: "qa",
		});
		expect(broadcasts[1]).toMatchObject({
			payload: { op: "drop", id: 1, q: "goal?", source: "main" },
			sourceKey: "main",
		});
	});

	test("validateHindsight/applyHindsight validate everything before mutating and broadcast each change", () => {
		const { station, broadcasts } = makeStation();
		expect(station.validateHindsight({ keep: [], append: [] })).toMatchObject({ ok: true });
		expect(station.validateHindsight({ keep: [1], append: [] })).toMatchObject({ ok: false });
		expect(station.applyHindsight({ keep: [], append: [{ q: "Q1", a: "A1" }, { q: "Q2", a: "A2" }] }, { sourceKey: "s1" })).toMatchObject({
			ok: true,
			appended: [1, 2],
			dropped: [],
		});
		expect(station.activeDirectory()).toEqual([{ id: 1, q: "Q1" }, { id: 2, q: "Q2" }]);
		const before = broadcasts.length;
		expect(station.applyHindsight({ keep: [1], append: [{ q: "bad", a: "" }] })).toMatchObject({ ok: false });
		expect(station.activeEntries().map((entry) => entry.id)).toEqual([1, 2]);
		expect(broadcasts.length).toBe(before);
		const next = station.applyHindsight({ keep: [2], append: [{ q: "Q3", a: "A3" }] }, { sourceKey: "s2" });
		expect(next).toMatchObject({ ok: true, appended: [3], dropped: [1], active: [{ id: 2, q: "Q2" }, { id: 3, q: "Q3" }] });
		expect(broadcasts.some((item) => item.payload.op === "drop" && item.payload.id === 1 && item.sourceKey === "s2")).toBe(true);
	});
});

describe("blog runtime: snapshots, inheritance, BlogGet, raw read block", () => {
	test("snapshot is one beat late: changes after compaction stay out until next compaction and survive restart", () => {
		const cwd = tmpDir();
		const id = uniqueId("main");
		const session = fakeSession({ id, cwd });
		expect(composeBlogSystemPrompt(session, ["sys"])).toEqual(["sys"]);
		const station = blogStationFor(session);
		station.append("k1", "v1");
		expect(composeBlogSystemPrompt(session, ["sys"])).toEqual(["sys"]);
		expect(freezeBlogSnapshot(session)).toHaveLength(1);
		const frozen = composeBlogSystemPrompt(session, ["sys"]);
		expect(frozen.at(-1)).toContain("#### #1 k1\nv1");
		station.append("k2", "v2");
		expect(composeBlogSystemPrompt(session, frozen)).toBe(frozen);
		expect(session.custom.at(-1).type).toBe(BLOG_SNAPSHOT_CUSTOM_TYPE);

		const resumed = fakeSession({
			id: `${id}-resumed`,
			cwd,
			branch: session.custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })),
		});
		expect(composeBlogSystemPrompt(resumed, ["sys"])).toEqual(frozen);
	});

	test("other sessions' questions are indexed (Q only); BlogGet reads answers without broadcasting", async () => {
		const cwd = tmpDir();
		const otherId = uniqueId("other");
		const otherFile = blogFilePath(cwd, otherId);
		const other = new BlogStation({
			blogId: otherId,
			restored: loadBlogFile(otherFile),
			ports: createBlogPorts(otherFile),
		});
		other.append("Why is the sky blue?", "Rayleigh scattering favors short wavelengths.");

		const mainId = uniqueId("main");
		const session = fakeSession({ id: mainId, cwd });
		const station = blogStationFor(session);
		station.append("What is this session about?", "Testing cross-session reading.");
		const initial = composeBlogSystemPrompt(session, ["sys"]);
		expect(initial.at(-1)).toContain(`\`${otherId}#1\` Why is the sky blue?`);
		expect(initial.at(-1)).not.toContain("Rayleigh scattering");
		expect(initial.at(-1)).not.toContain("What is this session about?");
		other.append("Added after main started?", "Must stay out until next compaction.");
		expect(composeBlogSystemPrompt(session, initial)).toBe(initial);
		const resumedInitial = fakeSession({
			id: `${mainId}-resumed-initial`,
			cwd,
			branch: session.custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })),
		});
		expect(composeBlogSystemPrompt(resumedInitial, ["sys"])).toEqual(initial);

		freezeBlogSnapshot(session);
		const frozen = composeBlogSystemPrompt(session, ["sys"]);
		expect(frozen.at(-1)).toContain(`\`${otherId}#1\` Why is the sky blue?`);
		expect(frozen.at(-1)).toContain(`\`${otherId}#2\` Added after main started?`);
		expect(frozen.at(-1)).not.toContain("Rayleigh scattering");

		const getTool = createGlobalBlogGetTool();
		const ctx = { session, sessionManager: session.sessionManager };
		const otherAnswer = await getTool.execute("g1", { id: `${otherId}#1` }, null, null, ctx);
		expect(otherAnswer.isError).toBeUndefined();
		expect(otherAnswer.content[0].text).toBe(
			`#### ${otherId}#1 Why is the sky blue?\nRayleigh scattering favors short wavelengths.`,
		);
		const current = await getTool.execute("g2", { id: "1" }, null, null, ctx);
		expect(current.content[0].text).toBe("#### #1 What is this session about?\nTesting cross-session reading.");
		const missing = await getTool.execute("g3", { id: `${otherId}#99` }, null, null, ctx);
		expect(missing.isError).toBe(true);
		expect(missing.details.code).toBe("UNKNOWN_BLOG_ID");
		const invalid = await getTool.execute("g4", { id: "../evil#1" }, null, null, ctx);
		expect(invalid.isError).toBe(true);
		expect(invalid.details.code).toBe("INVALID_BLOG_ID");
	});

	test("inherited blog snapshot applies to child session and resetBlogSession forgets it", () => {
		const cwd = tmpDir();
		const main = fakeSession({ id: uniqueId("main"), cwd });
		const station = blogStationFor(main);
		station.append("plan", "blogger");
		freezeBlogSnapshot(main);
		const inherited = exportBlogSnapshot(main);

		const child = fakeSession({ id: uniqueId("child"), cwd });
		expect(applyInheritedBlogSnapshot(child, inherited, { label: "qa-1", persist: false })).toBe(true);
		expect(blogStationFor(child)).toBe(station);
		expect(composeBlogSystemPrompt(child, ["sys"]).at(-1)).toContain("#### #1 plan\nblogger");
		resetBlogSession(child);
		const afterReset = composeBlogSystemPrompt(child, ["sys"]);
		expect(afterReset.at(-1) ?? "").not.toContain("#### #1 plan\nblogger");
	});

	test("raw reads of blog files are blocked for any agent; other reads pass", () => {
		expect(blockRawBlogRead({ toolName: "read", input: { path: ".agents/blog/s.jsonl:raw" } })).toMatchObject({ block: true });
		expect(blockRawBlogRead({ toolName: "read", input: { path: "src/a.mjs" } })).toBeUndefined();
		expect(blockRawBlogRead({ toolName: "bash", input: { command: "jq . .agents/blog/s.jsonl" } })).toBeUndefined();
	});
});
